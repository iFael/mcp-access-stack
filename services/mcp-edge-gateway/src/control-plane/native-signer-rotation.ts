import {readVm2LaunchBootBinding,type Vm2LaunchBootIntent,type Vm2LaunchBootAuthority} from
  "@vs-code-gpt/shared/browser-only-launch-contract";
import type {AccountStorage} from "./account-store.js";
import type {BrowserOnlyInitialEnrollmentPolicy} from "./runtime.js";
import {readCurrentObservedBrowserOnlyEnrollment} from "./browser-only-pending-enrollment.js";
import {readCurrentNativeBrowserProviderConsent,readNativeBrowserProviderAuthority,readNativeProviderReleasePlacement,
  type NativeBrowserProviderConsent} from "./native-browser-provider-authority.js";
import {exactVm2Keys,readNativeSignerRotationRequest,type NativeSignerRotationRequest} from "./vm2-launch-authority-protocol.js";
type Binding=Vm2LaunchBootIntent["binding"];
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const digest=/^[a-f0-9]{64}$/u;
const stable=(b:Binding)=>Object.fromEntries(Object.entries(b).filter(([k])=>!["sourceCommit","archiveSha256","unitSha256"].includes(k)));
const key=(id:string)=>"account:vm2-native-signer-lineage:v1:"+id;
const placementKey=(b:Binding)=>key(b.registrationId)+":"+b.sourceCommit+":"+b.archiveSha256;
type Lineage=Readonly<{version:1;genesis:Binding;current:Binding;prior:Binding;policyRevision:number;notBeforeAtMs:number;
  consentOperationId:string;consentRevision:number;sequence:number;priorIntentSha256:string;priorGeneration:number;
  stageWitnessSha256:string;candidateVersionId:string;observedAtMs:number}>;
async function sha(x:unknown){return [...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(x))))]
  .map(v=>v.toString(16).padStart(2,"0")).join("");}
function valid(row:unknown,consent:NativeBrowserProviderConsent):row is Lineage{
  if(!exactVm2Keys(row,["version","genesis","current","prior","policyRevision","notBeforeAtMs","consentOperationId","consentRevision",
    "sequence","priorIntentSha256","priorGeneration","stageWitnessSha256","candidateVersionId","observedAtMs"]))return false;
  const g=readVm2LaunchBootBinding(row.genesis),c=readVm2LaunchBootBinding(row.current),p=readVm2LaunchBootBinding(row.prior);
  return !!g&&!!c&&!!p&&row.version===1&&row.policyRevision===consent.facts.policyRevision&&
    row.notBeforeAtMs===consent.observedAtMs&&row.consentOperationId===consent.operationId&&row.consentRevision===consent.revision&&
    same(stable(g),stable(c))&&same(stable(g),stable(p))&&
    p.sourceCommit!==c.sourceCommit&&p.archiveSha256!==c.archiveSha256&&
    typeof row.sequence==="number"&&Number.isSafeInteger(row.sequence)&&row.sequence>0&&
    typeof row.priorGeneration==="number"&&Number.isSafeInteger(row.priorGeneration)&&row.priorGeneration>0&&
    typeof row.priorIntentSha256==="string"&&digest.test(row.priorIntentSha256)&&
    typeof row.stageWitnessSha256==="string"&&digest.test(row.stageWitnessSha256)&&
    typeof row.candidateVersionId==="string"&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(row.candidateVersionId)&&
    typeof row.observedAtMs==="number"&&Number.isSafeInteger(row.observedAtMs)&&row.observedAtMs>=consent.observedAtMs!&&row.observedAtMs<=Date.now();
}
/** Called ONLY within the protected activate transaction after root settled
 * verification and exact stage anchor equality. Prior is loaded from terminal
 * signed launch journal, never proposed by publisher. Immutable row + CAS head. */
export async function recordNativeSignerRotation(tx:AccountStorage,consent:NativeBrowserProviderConsent,
  prior:Vm2LaunchBootIntent,priorIntentSha256:string,priorGeneration:number,next:Binding,
  stageWitnessSha256:string,candidateVersionId:string):Promise<boolean>{
  const old=prior.binding,id=old.registrationId,raw=await tx.get(key(id)),at=Date.now();
  if(consent.observedAtMs===null||prior.policyRevision!==consent.facts.policyRevision||
    prior.priorGeneration+1!==priorGeneration||!same(stable(old),stable(next))||
    old.sourceCommit===next.sourceCommit||old.archiveSha256===next.archiveSha256||
    await tx.get(placementKey(next))!==undefined)return false;
  let genesis=old,sequence=1;
  if(raw!==undefined){
    if(!valid(raw,consent)||!same(raw.current,old)||!same(await tx.get(placementKey(old)),raw)||
      raw.priorGeneration>=priorGeneration||raw.sequence>=Number.MAX_SAFE_INTEGER)return false;
    genesis=raw.genesis;sequence=raw.sequence+1;
  }
  const row:Lineage={version:1,genesis,current:next,prior:old,policyRevision:prior.policyRevision,
    notBeforeAtMs:consent.observedAtMs,consentOperationId:consent.operationId,consentRevision:consent.revision,
    sequence,priorIntentSha256,priorGeneration,stageWitnessSha256,candidateVersionId,observedAtMs:at};
  if(!valid(row,consent))return false;
  await tx.put(placementKey(next),row);await tx.put(key(id),row);
  return true;
}
/** Read-only proof for the independent signer. The currently deployed protected
 * native policy and actual verified placement/admission must agree with the
 * immutable activation row. Caller genesis is compared, never stored. */
export async function readNativeSignerRotation(tx:Pick<AccountStorage,"get">,policy:BrowserOnlyInitialEnrollmentPolicy,
  boot:Vm2LaunchBootAuthority,request:NativeSignerRotationRequest):Promise<string|null>{
  const r=readNativeSignerRotationRequest(request);
  if(!r||!policy.nativeProvider?.stillConfigured()||!policy.deploymentIngress?.stillConfigured()||
    !same(boot.binding,r.targetBinding)||boot.policyRevision!==r.policyRevision||boot.notBeforeMs!==r.notBeforeAtMs)return null;
  const pending=await readCurrentObservedBrowserOnlyEnrollment(tx,policy);
  if(!pending)return null;
  const consent=await readCurrentNativeBrowserProviderConsent(tx,policy,pending);
  if(!consent)return null;
  const row=await tx.get(key(boot.binding.registrationId));
  if(!valid(row,consent)||!same(row.genesis,r.genesisBinding)||!same(row.current,r.targetBinding)||
    !same(await tx.get(placementKey(boot.binding)),row))return null;
  const durable=await readNativeBrowserProviderAuthority(tx,policy,pending);
  const placement=durable?null:await readNativeProviderReleasePlacement(tx,policy,pending);
  if(durable?durable.connectionGeneration<=row.priorGeneration:
    (!placement||placement.priorGeneration!==row.priorGeneration||placement.priorBootIntentSha256!==row.priorIntentSha256||
      !same(placement.binding,row.current)))return null;
  return policy.nativeProvider.stillConfigured()&&policy.deploymentIngress.stillConfigured()?sha(row):null;
}
