import {readVm2LaunchBootBinding,readVm2RecoveryLaunchIntent,vm2RecoveryLaunchIntentSha256,readVm2LaunchReceipt,
  type Vm2LaunchBootIntent,type Vm2LaunchBootAuthority,type Vm2RecoveryLaunchIntent,type Vm2LaunchPeerReady} from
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

const recoveryKey=(id:string)=>"account:vm2-native-signer-recovery-lineage:v1:"+id;
const recoveryPlacementKey=(b:Binding)=>recoveryKey(b.registrationId)+":"+b.sourceCommit+":"+b.archiveSha256;
type RecoveryLineage=Readonly<{
  version:1;kind:"recovery-peer";genesis:Binding;current:Binding;prior:Binding;
  policyRevision:number;notBeforeAtMs:number;consentOperationId:string;consentRevision:number;
  sequence:number;priorIntentSha256:string;priorGeneration:number;
  intent:Vm2RecoveryLaunchIntent;intentSha256:string;placementSha256:string;grantSha256:string;
  peer:Vm2LaunchPeerReady;observedAtMs:number;
}>;
const positive=(x:unknown):x is number=>typeof x==="number"&&Number.isSafeInteger(x)&&x>0;
const realDigest=(x:unknown):x is string=>typeof x==="string"&&digest.test(x)&&x!=="0".repeat(64);
function recoveryIdentity(b:Binding,consent:NativeBrowserProviderConsent):boolean{
  const f=consent.facts;
  return b.ownerUserId===f.ownerUserId&&b.registrationId===f.registrationId&&b.runtimeId===f.runtimeId&&
    b.slotRevision===f.slotRevision&&b.keyFingerprint===f.keyFingerprint&&b.mcpClientId===f.clientId&&b.profileId===f.profileId&&
    b.browserProfile===f.scope;
}
async function validRecovery(row:unknown,consent:NativeBrowserProviderConsent):Promise<boolean>{
  if(!exactVm2Keys(row,["version","kind","genesis","current","prior","policyRevision","notBeforeAtMs","consentOperationId",
    "consentRevision","sequence","priorIntentSha256","priorGeneration","intent","intentSha256","placementSha256","grantSha256","peer","observedAtMs"]))return false;
  const g=readVm2LaunchBootBinding(row.genesis),c=readVm2LaunchBootBinding(row.current),p=readVm2LaunchBootBinding(row.prior);
  const intent=readVm2RecoveryLaunchIntent(row.intent),peer=readVm2LaunchReceipt(row.peer);
  return !!g&&!!c&&!!p&&!!intent&&peer?.kind==="peer-ready"&&row.version===1&&row.kind==="recovery-peer"&&
    consent.state==="approved"&&positive(consent.observedAtMs)&&row.policyRevision===consent.facts.policyRevision&&
    row.notBeforeAtMs===consent.observedAtMs&&row.consentOperationId===consent.operationId&&row.consentRevision===consent.revision&&
    recoveryIdentity(g,consent)&&same(stable(g),stable(c))&&same(stable(g),stable(p))&&
    p.sourceCommit!==c.sourceCommit&&p.archiveSha256!==c.archiveSha256&&positive(row.sequence)&&positive(row.priorGeneration)&&
    same(intent.binding,c)&&intent.policyRevision===row.policyRevision&&intent.priorGeneration===row.priorGeneration&&
    intent.predecessor.intentSha256===row.priorIntentSha256&&row.intentSha256===await vm2RecoveryLaunchIntentSha256(intent)&&
    realDigest(row.intentSha256)&&realDigest(row.priorIntentSha256)&&realDigest(row.placementSha256)&&realDigest(row.grantSha256)&&
    peer.operationId===intent.operationId&&peer.intentSha256===row.intentSha256&&peer.connectionGeneration===row.priorGeneration+1&&
    peer.observedAtMs>=intent.issuedAtMs&&peer.leaseExpiresAtMs<=intent.expiresAtMs&&positive(row.observedAtMs)&&
    row.observedAtMs>=peer.observedAtMs&&row.observedAtMs>=consent.observedAtMs&&row.observedAtMs<peer.leaseExpiresAtMs&&
    row.observedAtMs<=Date.now();
}
type EffectiveLineage=Readonly<{kind:"ordinary";row:Lineage}|{kind:"recovery";row:RecoveryLineage}>;
/** Undefined is genuinely absent. Null means inconsistent and must fail closed.
 * Historical rows in the two separate namespaces remain immutable. **/
async function effectiveLineage(tx:Pick<AccountStorage,"get">,id:string,consent:NativeBrowserProviderConsent):Promise<EffectiveLineage|null|undefined>{
  const ordinary=await tx.get(key(id)),recovery=await tx.get(recoveryKey(id));
  let a:EffectiveLineage|undefined,b:EffectiveLineage|undefined;
  if(ordinary!==undefined){
    if(!valid(ordinary,consent)||ordinary.current.registrationId!==id||!same(await tx.get(placementKey(ordinary.current)),ordinary))return null;
    a={kind:"ordinary",row:ordinary};
  }
  if(recovery!==undefined){
    if(!await validRecovery(recovery,consent))return null;
    const r=recovery as RecoveryLineage;
    if(r.current.registrationId!==id||!same(await tx.get(recoveryPlacementKey(r.current)),r))return null;
    b={kind:"recovery",row:r};
  }
  if(!a||!b)return a??b;
  if(!same(a.row.genesis,b.row.genesis)||a.row.sequence===b.row.sequence)return null;
  const newer=a.row.sequence>b.row.sequence?a:b,older=newer===a?b:a;
  if(newer.row.priorGeneration<=older.row.priorGeneration||
    (newer.row.sequence===older.row.sequence+1&&!same(newer.row.prior,older.row.current)))return null;
  return newer;
}
/** Only the genuine recovered peer's already authenticated admission transaction may call this.
 * Genesis/prior come from deployment approval + signed failed predecessor; hashes come
 * from the independently verified immutable OFF placement and reserved fresh owner grant.
 * An ordinary stage/candidate witness is never manufactured from recovery metadata. */
export async function recordNativeSignerRecoveryLineage(tx:AccountStorage,consent:NativeBrowserProviderConsent,
  genesis:Binding,prior:Binding,intent:Vm2RecoveryLaunchIntent,intentSha256:string,placementSha256:string,grantSha256:string,
  peer:Vm2LaunchPeerReady):Promise<boolean>{
  const i=readVm2RecoveryLaunchIntent(intent),p=readVm2LaunchReceipt(peer),now=Date.now();
  if(!i||p?.kind!=="peer-ready"||!readVm2LaunchBootBinding(genesis)||!readVm2LaunchBootBinding(prior)||
    consent.state!=="approved"||!positive(consent.observedAtMs)||!recoveryIdentity(genesis,consent)||
    !same(stable(genesis),stable(prior))||!same(stable(genesis),stable(i.binding))||
    i.policyRevision!==consent.facts.policyRevision||intentSha256!==await vm2RecoveryLaunchIntentSha256(i)||
    !realDigest(intentSha256)||!realDigest(placementSha256)||!realDigest(grantSha256)||
    p.operationId!==i.operationId||p.intentSha256!==intentSha256||p.connectionGeneration!==i.priorGeneration+1||
    p.observedAtMs<i.issuedAtMs||p.observedAtMs>now||p.leaseExpiresAtMs>i.expiresAtMs||now>=p.leaseExpiresAtMs)return false;
  const head=await effectiveLineage(tx,prior.registrationId,consent);
  if(head===null||(head?(!same(head.row.genesis,genesis)||!same(head.row.current,prior)||
      head.row.priorGeneration>=i.priorGeneration||head.row.sequence>=Number.MAX_SAFE_INTEGER):!same(genesis,prior)))return false;
  // A recovery retry within the exact already-proved release does not change signer lineage.
  if(same(prior,i.binding))return true;
  if(same(genesis,i.binding)||prior.sourceCommit===i.binding.sourceCommit||prior.archiveSha256===i.binding.archiveSha256||
    await tx.get(placementKey(i.binding))!==undefined||await tx.get(recoveryPlacementKey(i.binding))!==undefined)return false;
  const row:RecoveryLineage={version:1,kind:"recovery-peer",genesis,current:i.binding,prior,policyRevision:i.policyRevision,
    notBeforeAtMs:consent.observedAtMs,consentOperationId:consent.operationId,consentRevision:consent.revision,
    sequence:head?head.row.sequence+1:1,priorIntentSha256:i.predecessor.intentSha256,priorGeneration:i.priorGeneration,
    intent:i,intentSha256,placementSha256,grantSha256,peer:p,observedAtMs:now};
  if(!await validRecovery(row,consent))return false;
  await tx.put(recoveryPlacementKey(i.binding),row);await tx.put(recoveryKey(prior.registrationId),row);
  return true;
}
/** Called ONLY within the protected activate transaction after root settled
 * verification and exact stage anchor equality. Prior is loaded from terminal
 * signed launch journal, never proposed by publisher. Immutable row + CAS head. */
export async function recordNativeSignerRotation(tx:AccountStorage,consent:NativeBrowserProviderConsent,
  prior:Vm2LaunchBootIntent,priorIntentSha256:string,priorGeneration:number,next:Binding,
  stageWitnessSha256:string,candidateVersionId:string):Promise<boolean>{
  const old=prior.binding,id=old.registrationId,head=await effectiveLineage(tx,id,consent),at=Date.now();
  if(consent.observedAtMs===null||prior.policyRevision!==consent.facts.policyRevision||
    prior.priorGeneration+1!==priorGeneration||!same(stable(old),stable(next))||
    old.sourceCommit===next.sourceCommit||old.archiveSha256===next.archiveSha256||
    head===null||await tx.get(placementKey(next))!==undefined||await tx.get(recoveryPlacementKey(next))!==undefined)return false;
  let genesis=old,sequence=1;
  if(head){
    if(!same(head.row.current,old)||head.row.priorGeneration>=priorGeneration||head.row.sequence>=Number.MAX_SAFE_INTEGER)return false;
    genesis=head.row.genesis;sequence=head.row.sequence+1;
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
  const durable=await readNativeBrowserProviderAuthority(tx,policy,pending);
  const placement=durable?null:await readNativeProviderReleasePlacement(tx,policy,pending);
  const proof=await readNativeSignerLineageProof(tx,consent,boot,r,durable,placement);
  return policy.nativeProvider.stillConfigured()&&policy.deploymentIngress.stillConfigured()?proof:null;
}

/** Pure read after the wrapper authenticates current policy, consent and durable
 * provider authority. Recovery rows are never usable for a pre-peer OFF placement. */
export async function readNativeSignerLineageProof(tx:Pick<AccountStorage,"get">,consent:NativeBrowserProviderConsent,
  boot:Vm2LaunchBootAuthority,r:NativeSignerRotationRequest,
  durable:Awaited<ReturnType<typeof readNativeBrowserProviderAuthority>>,
  placement:Awaited<ReturnType<typeof readNativeProviderReleasePlacement>>):Promise<string|null>{
  if(!same(boot.binding,r.targetBinding)||boot.policyRevision!==r.policyRevision||boot.notBeforeMs!==r.notBeforeAtMs)return null;
  const head=await effectiveLineage(tx,boot.binding.registrationId,consent);
  if(!head||!same(head.row.genesis,r.genesisBinding)||!same(head.row.current,r.targetBinding))return null;
  if(head.kind==="recovery"){
    const row=head.row;
    if(!durable||durable.consentOperationId!==consent.operationId||durable.consentRevision!==consent.revision||
      !same(durable.facts,consent.facts)||durable.sourceCommit!==row.current.sourceCommit||durable.archiveSha256!==row.current.archiveSha256||
      durable.lastObservedAtMs<row.peer.observedAtMs||durable.connectionGeneration<row.peer.connectionGeneration||
      (durable.connectionGeneration===row.peer.connectionGeneration&&
        (durable.bootOperationId!==row.peer.operationId||durable.bootIntentSha256!==row.intentSha256||
          durable.attemptId!==row.peer.attemptId||durable.browserEpoch!==row.peer.browserEpoch)))return null;
    return sha(["mcp-vm2-recovery-signer-lineage/v1",row]);
  }
  const row=head.row;
  if(durable?durable.connectionGeneration<=row.priorGeneration:
    (!placement||placement.priorGeneration!==row.priorGeneration||placement.priorBootIntentSha256!==row.priorIntentSha256||
      !same(placement.binding,row.current)))return null;
  return sha(row);
}
