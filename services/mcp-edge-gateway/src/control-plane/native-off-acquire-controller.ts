import {readVm2OffAcquirePlan, vm2OffAcquirePlanSha256, type Vm2OffAcquirePlan} from
  "@vs-code-gpt/shared/browser-only-launch-contract";
import type {AccountStorage} from "./account-store.js";
import {readCurrentVm2NativeOffIntentInTransaction} from "./browser-only-launch-intent.js";
import type {BrowserOnlyLaunchRelay} from "./browser-only-launch-relay.js";
import {isVerifiedNativeArtifactAcquireAuthorization,type NativeArtifactAcquireAuthorization} from "./native-browser-rotation-receipt.js";
import type {OffAcquireReceipt,OffAcquireStateAuthority} from "./native-off-acquire-ephemeral-relay.js";
import {readCurrentObservedBrowserOnlyEnrollment} from "./browser-only-pending-enrollment.js";
import {
  readNativeBrowserProviderAuthority,reserveNativeOffAcquire,readReservedNativeOffAcquire,
  claimNativeOffAcquireDispatch,recordNativeOffAcquireResult,readNativeOffAcquireCandidate,
  readCurrentNativeBrowserProviderConsent,
} from "./native-browser-provider-authority.js";
import type {BrowserOnlyInitialEnrollmentPolicy} from "./runtime.js";
import type {NativeOffInstallApprovedSource} from "./native-off-install-controller.js";

type Read = Pick<AccountStorage,"get">;
type Store = AccountStorage & {transaction<T>(work:(tx:AccountStorage)=>Promise<T>):Promise<T>};
type Selected = Readonly<{plan:Vm2OffAcquirePlan;digest:string;signal:AbortSignal;quiescent():boolean}>;
type Hold = Readonly<{ version:1; phase:"reserved"|"submitted"|"candidate"; operationId:string;
  planSha256:string; sourceCommit:string; archiveSha256:string }>;
const HOLD="account:vm2-native-off-acquire-active:v1:auxiliary";
const CANDIDATE_HANDOFF="account:vm2-native-off-acquire-candidate-handoff:v1:auxiliary";
type CandidateHandoff = Readonly<{ version:1;plan:Vm2OffAcquirePlan;planSha256:string;candidate:string;verifiedAtMs:number;expiresAtMs:number }>;
const MAX_HANDOFF_MS=600_000;
const H64=/^[a-f0-9]{64}$/u,H40=/^[a-f0-9]{40}$/u,UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
async function readHold(tx:Read):Promise<Hold|undefined|null>{
  const x=await tx.get<Hold>(HOLD);
  if(x===undefined)return undefined;
  if(!x||typeof x!=="object"||Object.keys(x).sort().join(",")!=="archiveSha256,operationId,phase,planSha256,sourceCommit,version"||
    x.version!==1||!UUID.test(x.operationId)||!H64.test(x.planSha256)||!H40.test(x.sourceCommit)||!H64.test(x.archiveSha256)||
    (x.phase!=="reserved"&&x.phase!=="submitted"&&x.phase!=="candidate"))return null;
  return x;
}
function holdFor(s:Selected,phase:Hold["phase"]):Hold{
  return {version:1,phase,operationId:s.plan.operationId,planSha256:s.digest,sourceCommit:s.plan.artifact.sourceCommit,
    archiveSha256:s.plan.artifact.archiveSha256};
}

export function createNativeOffAcquireController(storage:Store,relay:BrowserOnlyLaunchRelay,
  policyNow:()=>BrowserOnlyInitialEnrollmentPolicy|null,enabled:()=>boolean,
  ensureNativeOffPredecessor:(digest:string,generation:number,signal:AbortSignal,quiescent:()=>boolean,
    canObserve:(tx:Read)=>Promise<boolean>)=>Promise<Vm2OffAcquirePlan["priorIntent"]|null>,
  allowsAcquisition:(tx:Read,prior:Vm2OffAcquirePlan["priorIntent"])=>Promise<boolean>,
  sign:(body:Readonly<{plan:Vm2OffAcquirePlan;planSha256:string}>,signal:AbortSignal)=>Promise<string|null>){
  let active:Selected|undefined,busy=false;
  const live=(s:Selected)=>active===s&&enabled()&&!s.signal.aborted&&s.quiescent()&&
    Date.now()>=s.plan.issuedAtMs&&Date.now()<s.plan.expiresAtMs;

  async function oldAuthority(tx:Read,s:Selected){
    if(!live(s))return null;
    const policy=policyNow(), pending=policy&&await readCurrentObservedBrowserOnlyEnrollment(tx,policy);
    if(!policy?.nativeProvider||!pending||!live(s)||!await relay.canReserveAcquisition(tx)||
      !await allowsAcquisition(tx,s.plan.priorIntent))return null;
    const prior=await readNativeBrowserProviderAuthority(tx,policy,pending);
    if(!prior||prior.bootIntentSha256!==s.plan.priorIntentSha256||prior.connectionGeneration!==s.plan.priorGeneration||
      prior.bootOperationId!==s.plan.priorIntent.operationId||!same(await readCurrentVm2NativeOffIntentInTransaction(tx,
        prior.bootIntentSha256,prior.connectionGeneration),s.plan.priorIntent)||!live(s))return null;
    return {policy,pending,quiescent:()=>live(s),verifyPriorOff:async (view:Read,plan:Vm2OffAcquirePlan)=>
      live(s)&&same(plan,s.plan)&&same(await readCurrentVm2NativeOffIntentInTransaction(view,
        plan.priorIntentSha256,plan.priorGeneration),plan.priorIntent)&&live(s)};
  }

  const authorizeRelay:OffAcquireStateAuthority=async(tx,plan,digest,step,result)=>{
    const s=active;
    if(!s||s.digest!==digest||!same(s.plan,plan))return false;
    const authority=await oldAuthority(tx,s);
    if(!authority)return false;
    const hold=await readHold(tx);
    if(step==="enqueue")return same(hold,holdFor(s,"reserved"))&&await readReservedNativeOffAcquire(tx,authority,plan,digest);
    if(step==="claim"){
      if(!same(hold,holdFor(s,"reserved"))||!await claimNativeOffAcquireDispatch(tx,authority,plan,digest))return false;
      await tx.put(HOLD,holdFor(s,"submitted"));
    }else{
      if(!result||result.catalogContractRevision!==s.plan.catalogContractRevision||!same(hold,holdFor(s,"submitted"))||
        !await recordNativeOffAcquireResult(tx,authority,plan,digest,result))return false;
      // Historical candidate bytes and official catalog are whole signed
      // plan metadata. No raw artifact Location, JWT or App token is written.
      const verifiedAtMs=Date.now();
      await tx.put(CANDIDATE_HANDOFF,{version:1,plan:s.plan,planSha256:s.digest,candidate:result.candidate,
        verifiedAtMs,expiresAtMs:verifiedAtMs+MAX_HANDOFF_MS} satisfies CandidateHandoff);
      await tx.put(HOLD,holdFor(s,"candidate"));
    }
    if(!live(s))throw Error("VM2 artifact acquisition lost authority");
    return true;
  };

  async function readReserved(plan:Vm2OffAcquirePlan,digest:string):Promise<boolean>{
    const s=active;
    if(!s||s.digest!==digest||!same(s.plan,plan))return false;
    try{
      return storage.transaction(async tx=>{
        const authority=await oldAuthority(tx,s);
        return !!authority&&same(await readHold(tx),holdFor(s,"reserved"))&&
          await readReservedNativeOffAcquire(tx,authority,plan,digest);
      });
    }catch{return false;}
  }

  /** OIDC verifies a separate artifact-only audience/identity. It can request a
   * pinned download into root quarantine; it cannot prepare an install grant,
   * install, unmask, start native browser, or set deploy/catalog policy. */
  async function readAcquireOnce(auth:NativeArtifactAcquireAuthorization,signal:AbortSignal,quiescent:()=>boolean):
    Promise<OffAcquireReceipt|null>{
    if(busy||!enabled()||signal.aborted||!quiescent()||!isVerifiedNativeArtifactAcquireAuthorization(auth))return null;
    busy=true;
    try{
      const current=()=>enabled()&&!signal.aborted&&quiescent()&&Date.now()<auth.authorization.expiresAtMs;
      const oldNow=async(tx:Read)=>{
        const p=policyNow(),pending=p&&await readCurrentObservedBrowserOnlyEnrollment(tx,p);
        return current()&&p&&pending?readNativeBrowserProviderAuthority(tx,p,pending):null;
      };
      const old=await storage.transaction(oldNow);
      if(!old||!current())return null;
      const prior=await ensureNativeOffPredecessor(old.bootIntentSha256,old.connectionGeneration,signal,current,
        async tx=>current()&&same(await oldNow(tx),old)&&current());
      if(!prior||prior.operationId!==old.bootOperationId||!current())return null;
      const snapshot=await storage.transaction(async tx=>{
        if(!current()||!same(await oldNow(tx),old)||!same(await readCurrentVm2NativeOffIntentInTransaction(tx,
          old.bootIntentSha256,old.connectionGeneration),prior)||!await relay.canReserveAcquisition(tx)||
          !await allowsAcquisition(tx,prior))return null;
        const hold=await readHold(tx);
        if(hold===null||hold&&(hold.phase!=="candidate"||hold.sourceCommit!==prior.binding.sourceCommit||
          hold.archiveSha256!==prior.binding.archiveSha256))return null;
        return {old,prior,hold};
      });
      if(!snapshot||!quiescent()||signal.aborted)return null;
      const r=auth.request, issuedAtMs=Date.now();
      const expiresAtMs=Math.min(issuedAtMs+60_000,auth.authorization.expiresAtMs,r.expiresAtMs);
      if(expiresAtMs-issuedAtMs<15_000)return null;
      const plan=readVm2OffAcquirePlan({version:1,kind:"acquire-off-artifact",operationId:r.nonce,
        policyRevision:snapshot.prior.policyRevision,priorIntent:snapshot.prior,priorIntentSha256:snapshot.old.bootIntentSha256,
        priorGeneration:snapshot.old.connectionGeneration,artifact:r.approvedArtifact,catalogContractRevision:r.catalogContractRevision,
        zipLength:r.zipLength,zipSha256:r.zipSha256,
        urlSha256:r.urlSha256,issuedAtMs,expiresAtMs});
      const digest=plan&&await vm2OffAcquirePlanSha256(plan);
      if(!plan||!digest||!quiescent()||signal.aborted)return null;
      const s:Selected={plan,digest,signal,quiescent};active=s;
      const reserved=await storage.transaction(async tx=>{
        const authority=await oldAuthority(tx,s);
        if(!authority||!same(await readHold(tx),snapshot.hold)||
          !await reserveNativeOffAcquire(tx,authority,auth,plan,digest))return false;
        await tx.put(HOLD,holdFor(s,"reserved"));
        if(!live(s))throw Error("VM2 artifact acquisition lost authority before reservation");
        return true;
      });
      if(!reserved||!live(s))return null;
      const signed=await sign({plan,planSha256:digest},signal);
      if(!signed||!live(s))return null;
      return await relay.acquireOfficialOffArtifact(plan,signed,auth.downloadUrl,signal);
    }catch{return null;}
    finally{active=undefined;busy=false;}
  }

  /** Standalone authenticated root candidate read. The completed acquisition
   * is historical provenance (not a renewable OIDC or installer grant). The
   * independent next authority must revalidate current consent and the exact
   * pending-only root grant before it can reserve an install. */
  function approvedInstallSource(quiescent:()=>boolean):NativeOffInstallApprovedSource{
    return Object.freeze({async readCurrent(tx:Read){
      if(!quiescent())return null;
      const raw=await tx.get<CandidateHandoff>(CANDIDATE_HANDOFF),hold=await readHold(tx);
      if(!raw||raw.version!==1||Object.keys(raw).sort().join(",")!=="candidate,expiresAtMs,plan,planSha256,verifiedAtMs,version"||
        !Number.isSafeInteger(raw.verifiedAtMs)||raw.verifiedAtMs>Date.now()||raw.expiresAtMs!==raw.verifiedAtMs+MAX_HANDOFF_MS||
        raw.expiresAtMs<=Date.now()||hold?.phase!=="candidate")return null;
      const plan=readVm2OffAcquirePlan(raw.plan);
      if(!plan||hold.operationId!==plan.operationId||hold.planSha256!==raw.planSha256||
        raw.planSha256!==await vm2OffAcquirePlanSha256(plan)||!H64.test(plan.catalogContractRevision)||
        hold.sourceCommit!==plan.artifact.sourceCommit||hold.archiveSha256!==plan.artifact.archiveSha256||
        raw.candidate!=="candidate-"+plan.artifact.sourceCommit+"-"+plan.artifact.archiveSha256.slice(0,16))return null;
      const policy=policyNow(),pending=policy&&await readCurrentObservedBrowserOnlyEnrollment(tx,policy);
      if(!policy?.nativeProvider||!pending||!quiescent())return null;
      const consent=await readCurrentNativeBrowserProviderConsent(tx,policy,pending);
      if(!consent||consent.observedAtMs===null||policy.nativeProvider.revision!==plan.policyRevision)return null;
      const off=async(view:Read)=>quiescent()&&same(await readCurrentVm2NativeOffIntentInTransaction(view,
        plan.priorIntentSha256,plan.priorGeneration),plan.priorIntent);
      if(!await off(tx))return null;
      const candidate=await readNativeOffAcquireCandidate(tx,{policy,pending,quiescent,verifyPriorOff:off},plan,raw.planSha256);
      if(!candidate||candidate.candidate!==raw.candidate||candidate.planSha256!==raw.planSha256||
        !same(candidate.artifact,plan.artifact)||!quiescent())return null;
      return Object.freeze({artifact:plan.artifact,expectedBoot:{version:2 as const,enabled:true as const,
        policyRevision:plan.policyRevision,binding:{...plan.priorIntent.binding,sourceCommit:plan.artifact.sourceCommit,
          archiveSha256:plan.artifact.archiveSha256},notBeforeMs:consent.observedAtMs},catalogContractRevision:plan.catalogContractRevision,
        priorIntentSha256:plan.priorIntentSha256,priorGeneration:plan.priorGeneration,expiresAtMs:raw.expiresAtMs,
        acquisition:Object.freeze({plan,planSha256:raw.planSha256,candidate:raw.candidate})});
    }});
  }

  async function allowsNativeBoot(tx:Read,sourceCommit:string,archiveSha256:string,independentPlacement:boolean){
    const hold=await readHold(tx);
    // Even after an isolate restart, an authenticated dispatch with an
    // ambiguous outcome or merely staged candidate cannot reopen old release.
    return hold===undefined||hold?.phase==="candidate"&&independentPlacement&&
      hold.sourceCommit===sourceCommit&&hold.archiveSha256===archiveSha256;
  }
  return Object.freeze({readAcquireOnce,authorizeRelay,readReserved,allowsNativeBoot,approvedInstallSource,isActive:()=>busy});
}
