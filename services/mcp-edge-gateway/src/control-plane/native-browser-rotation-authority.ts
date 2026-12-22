import { readCurrentVm2NativeOffIntentInTransaction } from "./browser-only-launch-intent.js";
import { recordNativeSignerRotation } from "./native-signer-rotation.js";
import type { AccountStorage } from "./account-store.js";
import type { BrowserOnlyInitialEnrollmentPolicy } from "./runtime.js";
import { readCurrentObservedBrowserOnlyEnrollment } from "./browser-only-pending-enrollment.js";
import { readNativeRotationPreinstallAuthorization,verifyNativeRotationOffPlacement } from "./native-browser-provider-authority.js";
import { isVerifiedNativeRotationReceiptAuthorization,type NativeRotationReceiptAuthorization,type NativeRotationReceiptRequest } from "./native-browser-rotation-receipt.js";

type Store = AccountStorage & {transaction<T>(f:(tx:AccountStorage)=>Promise<T>):Promise<T>};
type Pin = Readonly<{activeDeploymentId:string;activeVersionId:string;candidateVersionId:string|null}>;
type RotationPorts = Readonly<{
  policyNow:()=>BrowserOnlyInitialEnrollmentPolicy|null;
  // Existing root broker mailbox only; claim/finish authorization rechecks exact
  // prior signed journal and live lane during the serialized handoff.
  observeSettled:(request:NativeRotationReceiptRequest,priorIntentSha256:string,priorGeneration:number,
    expiresAtMs:number,signal:AbortSignal)=>Promise<unknown>;
  // Must check actual current in-memory socket/provisional admission and live
  // lease under existing authority serialization, not account rows alone.
  quiescent:()=>boolean;
}>;
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
export function matchesNativeRotationDeployment(request:NativeRotationReceiptRequest,pin:Pin|null):boolean{
  return !!pin&&request.activeDeploymentId===pin.activeDeploymentId&&request.activeVersionId===pin.activeVersionId&&
    (request.phase==="stage"?pin.candidateVersionId===null:pin.candidateVersionId===request.candidateVersionId&&
      pin.candidateVersionId!==pin.activeVersionId);
}
function canonical(value:unknown):unknown{
  if(Array.isArray(value))return value.map(canonical);
  if(value&&typeof value==="object")return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0)
    .map(([k,v])=>[k,canonical(v)]));
  return value;
}
async function sha(value:unknown):Promise<string>{
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(canonical(value)))))]
    .map(x=>x.toString(16).padStart(2,"0")).join("");
}
const stageKey=(r:NativeRotationReceiptRequest)=>"account:vm2-native-stage-receipt:v1:"+r.stageRunId+":"+r.stageOperationId;
const nonceKey=(r:NativeRotationReceiptRequest)=>"account:vm2-native-rotation-nonce:v1:"+r.nonce;
const jtiKey=(digest:string)=>"account:vm2-native-rotation-jti:v1:"+digest;
const stageIdentity=(r:NativeRotationReceiptRequest)=>({sourceCommit:r.sourceCommit,stageRunId:r.stageRunId,stageOperationId:r.stageOperationId,
  runId:r.runId,artifactId:r.artifactId,activeDeploymentId:r.activeDeploymentId,activeVersionId:r.activeVersionId});

/** Compose only inside the actual DO. Authentication is performed independently
 * by serveNativeVm2RotationReceipt; this transaction grants no installer, host
 * launch or publication capability. Missing actual deployment or stage proof
 * is a hard refusal. The fixed protected workflow verifies actual CF/GitHub API
 * observations immediately before issuing the exact body-bound OIDC token.
 * Current deployment CAS is independently rechecked by the existing publisher
 * immediately before its eventual deploy; this endpoint cannot deploy. */
export async function readNativeRotationReceiptOnce(storage:Store,a:NativeRotationReceiptAuthorization,signal:AbortSignal,
  ports:RotationPorts):Promise<unknown>{
  const {request:r,authorization}=a;
  const live=()=>!signal.aborted&&Date.now()<authorization.expiresAtMs&&ports.quiescent();
  if(!isVerifiedNativeRotationReceiptAuthorization(a)||!live()||!matchesNativeRotationDeployment(r,r.deploymentObservation))return null;
  const bounded=new AbortController(),stop=()=>bounded.abort();
  signal.addEventListener("abort",stop,{once:true});
  const timer=setTimeout(stop,Math.max(1,authorization.expiresAtMs-Date.now()));
  const current=()=>live()&&!bounded.signal.aborted;
  try{
    // Root settled query gets exact prior digest/generation from existing
    // pre-install pin and authority, never a locator supplied by publisher.
    const snapshot=await storage.transaction(async tx=>{
      const policy=ports.policyNow();if(!policy||!current())return null;
      const pending=await readCurrentObservedBrowserOnlyEnrollment(tx,policy);
      if(!pending)return null;
      const pre=await readNativeRotationPreinstallAuthorization(tx,policy,pending,r);
      if(!pre||!current())return null;
      return {digest:pre.prior.bootIntentSha256,generation:pre.prior.connectionGeneration};
    });
    if(!snapshot||!current())return null;
    const first=r.deploymentObservation;
    if(!matchesNativeRotationDeployment(r,first)||!current())return null;
    const physical=await ports.observeSettled(r,snapshot.digest,snapshot.generation,authorization.expiresAtMs,bounded.signal);
    if(!physical||!current())return null;
    const tokenKey=jtiKey(await sha(authorization.jti));
    return await storage.transaction(async tx=>{
      if(!current()||await tx.get(nonceKey(r))!==undefined||await tx.get(tokenKey)!==undefined)return null;
      const policy=ports.policyNow();if(!policy)return null;
      const pending=await readCurrentObservedBrowserOnlyEnrollment(tx,policy);
      if(!pending)return null;
      const pre=await readNativeRotationPreinstallAuthorization(tx,policy,pending,r);
      if(!pre||pre.prior.bootIntentSha256!==snapshot.digest||pre.prior.connectionGeneration!==snapshot.generation||!current())return null;
      const anchor=await tx.get(stageKey(r));
      if(r.phase==="stage"&&anchor!==undefined||r.phase==="activate"&&anchor===undefined)return null;
      const cp=first;
      if(!matchesNativeRotationDeployment(r,cp)||!current())return null;
      const witness=await verifyNativeRotationOffPlacement(tx,policy,pending,r,r.nonce,physical,r.phase,()=>current());
      if(!witness)return null;
      const result=Object.freeze({...witness,activeDeploymentId:cp!.activeDeploymentId,activeVersionId:cp!.activeVersionId});
      const witnessSha256=await sha(result),identity=stageIdentity(r);
      const expectedAnchor={version:1,identity,witnessSha256};
      if(r.phase==="stage"){
        await tx.put(stageKey(r),expectedAnchor);
      }else if(await sha(anchor)!==await sha(expectedAnchor)||r.stageProof.witnessSha256!==witnessSha256){
        // verifyNativeRotationOffPlacement does not write in activate, but
        // rollback on any uncertainty keeps all future changes atomic.
        throw new Error("native_rotation_stage_proof_changed");
      }
      if(r.phase==="activate"){
        const priorIntent=await readCurrentVm2NativeOffIntentInTransaction(tx,pre.prior.bootIntentSha256,pre.prior.connectionGeneration);
        if(!priorIntent||!await recordNativeSignerRotation(tx,witness.consent,priorIntent,pre.prior.bootIntentSha256,
          pre.prior.connectionGeneration,witness.installedBinding,witnessSha256,r.candidateVersionId))
          throw new Error("native_signer_rotation_unconfirmed");
      }
      await tx.put(nonceKey(r),{version:1,phase:r.phase,runId:authorization.runId,expiresAtMs:authorization.expiresAtMs,
        verifiedDeploymentEvidenceSha256:r.deploymentObservation.apiEvidenceSha256,
        ...(r.phase==="activate"?{verifiedStageProofSha256:r.stageProof.stageProofSha256}:{} )});
      await tx.put(tokenKey,{version:1,nonce:r.nonce,expiresAtMs:authorization.expiresAtMs});
      const afterPolicy=ports.policyNow();
      if(!current()||!afterPolicy||!policy.nativeProvider?.stillConfigured()||!policy.deploymentIngress?.stillConfigured())
        throw new Error("native_rotation_authority_drift");
      const after=await readCurrentObservedBrowserOnlyEnrollment(tx,afterPolicy);
      const again=after&&await readNativeRotationPreinstallAuthorization(tx,afterPolicy,after,r);
      if(!again||again.prior.bootIntentSha256!==snapshot.digest||again.prior.connectionGeneration!==snapshot.generation||
        !same(again.consent,witness.consent)||!current())throw new Error("native_rotation_consent_changed");
      return result;
    });
  }catch{return null;}finally{clearTimeout(timer);signal.removeEventListener("abort",stop);stop();}
}
