import { isVm2LaunchDigest,isVm2LaunchOperationId,readVm2LaunchBootBinding,vm2FailedBeforePeerTerminalSha256,
  type Vm2LaunchBootBinding,type Vm2FailedBeforePeerTerminal,type Vm2RecoveryLaunchIntent } from "@vs-code-gpt/shared/browser-only-launch-contract";
import { firstAdmissionRecoveryGrantSha256,type FirstAdmissionRecoveryGrant } from "./browser-only-first-admission-recovery-consent.js";
import { readCurrentNativeBrowserProviderConsent } from "./native-browser-provider-authority.js";
import type { PendingBrowserOnlyEnrollment } from "./browser-only-pending-enrollment.js";
import { readNativeApprovedArtifact,type NativeApprovedArtifact,type BrowserOnlyInitialEnrollmentPolicy } from "./runtime.js";
import { readRecoveryHistoricalProofCeiling,readVm2RecoveryPlacementContext,
 type Vm2FailedLaunchSnapshot,type Vm2LaunchReadTransaction,type Vm2RecoveryPlacement } from "./browser-only-launch-intent.js";
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
function exact(raw:unknown,keys:readonly string[]):raw is Record<string,unknown>{
  return !!raw&&typeof raw==="object"&&!Array.isArray(raw)&&Object.keys(raw).length===keys.length&&keys.every(k=>Object.hasOwn(raw,k));
}
/** Deployment-owned approved exact migration, distinct from the root relay's
 * physical witness. Defining this plan is not proof that installation happened.
 * No public API accepts this policy or grants the owner a new privilege. */
export type Vm2RecoveryPlacementApproval=Readonly<{
  version:1;kind:"approved-recovery-placement";
  operationId:string;intentSha256:string;hostQuiescentSha256:string;terminalSha256:string;
  binding:Vm2LaunchBootBinding;issuerSpkiSha256:string;artifact:NativeApprovedArtifact;approvedMigrationSha256:string;
}>;
export function readVm2RecoveryPlacementApproval(raw:unknown):Vm2RecoveryPlacementApproval|null{
 if(!exact(raw,["version","kind","operationId","intentSha256","hostQuiescentSha256","terminalSha256","binding",
  "issuerSpkiSha256","artifact","approvedMigrationSha256"])||raw.version!==1||raw.kind!=="approved-recovery-placement"||
  !isVm2LaunchOperationId(raw.operationId)||!isVm2LaunchDigest(raw.intentSha256)||!isVm2LaunchDigest(raw.hostQuiescentSha256)||
  !isVm2LaunchDigest(raw.terminalSha256)||!isVm2LaunchDigest(raw.issuerSpkiSha256)||!isVm2LaunchDigest(raw.approvedMigrationSha256))return null;
 const binding=readVm2LaunchBootBinding(raw.binding);
 const artifact=binding&&readNativeApprovedArtifact(raw.artifact,binding.sourceCommit,binding.archiveSha256);
 return binding&&artifact?Object.freeze({version:1,kind:"approved-recovery-placement",operationId:raw.operationId,
  intentSha256:raw.intentSha256,hostQuiescentSha256:raw.hostQuiescentSha256,terminalSha256:raw.terminalSha256,
  binding,issuerSpkiSha256:raw.issuerSpkiSha256,artifact,approvedMigrationSha256:raw.approvedMigrationSha256}):null;
}
export async function verifiedRecoveryPlacementApproval(raw:string|undefined,policy:BrowserOnlyInitialEnrollmentPolicy,
  terminal:Vm2FailedBeforePeerTerminal,boot:Vm2LaunchBootBinding):Promise<Vm2RecoveryPlacementApproval|null>{
 try{
  if(!raw||raw.length>8192||policy.nativeRecoveryEnabled?.()!==true||policy.recoveryPlacementStillConfigured?.()!==true||!policy.nativeProvider?.stillConfigured()||
    !policy.deploymentIngress?.stillConfigured())return null;
  const a=readVm2RecoveryPlacementApproval(JSON.parse(raw));
  if(!a||JSON.stringify(a)!==raw||a.operationId!==terminal.operationId||a.intentSha256!==terminal.intentSha256||
    a.hostQuiescentSha256!==terminal.hostQuiescentSha256||a.terminalSha256!==await vm2FailedBeforePeerTerminalSha256(terminal)||
    !same(a.binding,boot)||a.artifact.sourceCommit!==policy.nativeProvider.sourceCommit||
    a.artifact.archiveSha256!==policy.nativeProvider.archiveSha256)return null;
  // An existing independent artifact pin, when configured, must agree exactly.
  if(policy.nativeProvider.approvedArtifact&&!same(policy.nativeProvider.approvedArtifact,a.artifact))return null;
  return a;
 }catch{return null;}
}
export function matchesVm2RecoveryPlacementWitness(raw:unknown,a:Vm2RecoveryPlacementApproval):raw is Vm2RecoveryPlacement{
 if(!exact(raw,["version","kind","operationId","intentSha256","hostQuiescentSha256","terminalSha256","binding",
  "issuerSpkiSha256","artifactAttestationSha256","approvedMigrationSha256","observedAtMs"])||
  raw.version!==1||raw.kind!=="recovery-placement-off"||raw.operationId!==a.operationId||raw.intentSha256!==a.intentSha256||
  raw.hostQuiescentSha256!==a.hostQuiescentSha256||raw.terminalSha256!==a.terminalSha256||
  raw.issuerSpkiSha256!==a.issuerSpkiSha256||raw.approvedMigrationSha256!==a.approvedMigrationSha256||
  raw.artifactAttestationSha256!==a.artifact.bundleSha256||!same(readVm2LaunchBootBinding(raw.binding),a.binding)||
  typeof raw.observedAtMs!=="number"||!Number.isSafeInteger(raw.observedAtMs)||raw.observedAtMs<=0)return false;
 return true;
}

/** Every privileged consumer independently revalidates the current immutable
 * deployment plan against the stored authenticated placement witness. */
export async function readVerifiedRecoveryPlacementContext(tx:Vm2LaunchReadTransaction,policy:BrowserOnlyInitialEnrollmentPolicy,
  t:Vm2FailedBeforePeerTerminal,b:Vm2LaunchBootBinding){
 const approval=await verifiedRecoveryPlacementApproval(policy.recoveryPlacementApproval,policy,t,b);
 return approval?readVm2RecoveryPlacementContext(tx,t,b,witness=>matchesVm2RecoveryPlacementWitness(witness,approval)):null;
}

/** Decode only historical proof validity. The expired/consumed reservation is
 * never returned as authority and cannot be reserved again. */
export async function historicalRecoveryProofCeiling(tx:Vm2LaunchReadTransaction,policy:BrowserOnlyInitialEnrollmentPolicy,
  e:PendingBrowserOnlyEnrollment,h:{intent:Vm2RecoveryLaunchIntent;intentSha256:string;terminal:Vm2FailedBeforePeerTerminal}):Promise<number|null>{
 try{
  const i=h.intent,t=h.terminal,p=await readVm2RecoveryPlacementContext(tx,t,i.binding);
  const consent=await readCurrentNativeBrowserProviderConsent(tx,policy,e);
  if(!p||!consent||!e.commitObservation)return null;
  const raw=await tx.get<unknown>("account:vm2-first-admission-recovery-grant:v1:"+i.binding.registrationId+":"+i.predecessor.operationId);
  if(!raw||typeof raw!=="object")return null;
  const row=raw as FirstAdmissionRecoveryGrant,f=row.facts;
  if(!f||typeof f!=="object"||!await firstAdmissionRecoveryGrantSha256(row)||row.state!=="reserved"||
    row.reservedOperationId!==i.operationId||row.reservedIntentSha256!==h.intentSha256||row.reservedExpiresAtMs!==i.expiresAtMs||
    row.observedAtMs===null||row.observedAtMs>i.issuedAtMs||i.expiresAtMs>row.expiresAtMs||
    f.enrollmentOperationId!==e.operationId||f.originalGrantExpiresAt!==e.grant.expiresAt||f.ownerUserId!==e.binding.ownerUserId||
    f.registrationId!==e.binding.registrationId||f.credentialVersion!==e.commitObservation.credentialVersion||
    f.nativeConsentOperationId!==consent.operationId||f.nativeConsentRevision!==consent.revision||
    f.oldOperationId!==i.predecessor.operationId||f.oldIntentSha256!==i.predecessor.intentSha256||
    f.hostQuiescentSha256!==i.predecessor.hostQuiescentSha256||f.terminalSha256!==i.predecessor.terminalSha256||
    f.priorGeneration!==i.priorGeneration||!same(f.binding,i.binding)||f.issuerSpkiSha256!==p.issuerSpkiSha256||
    f.placementSha256!==p.placementSha256||f.ingressSha256!==policy.deploymentIngress?.ingressSha256)return null;
  return i.expiresAtMs;
 }catch{return null;}
}

/** A publisher may observe a failed recovery while its predecessor placement
 * is still active. Prove that exact placement and spent grant from the journal. */
export async function verifyFailedRecoveryPlacementLineage(tx:Vm2LaunchReadTransaction,policy:BrowserOnlyInitialEnrollmentPolicy,
  enrollment:PendingBrowserOnlyEnrollment,failed:Vm2FailedLaunchSnapshot,terminal:Vm2FailedBeforePeerTerminal):Promise<boolean>{
  if(failed.intent.version!==3)return false;
  const generation=terminal.connectionGeneration;
  const history=await readRecoveryHistoricalProofCeiling(tx,generation,generation,Date.now());
  return !!history&&history.intentSha256===failed.intentSha256&&same(history.intent,failed.intent)&&
    !!await readVerifiedRecoveryPlacementContext(tx,policy,history.terminal,failed.intent.binding)&&
    await historicalRecoveryProofCeiling(tx,policy,enrollment,history)===failed.intent.expiresAtMs;
}
