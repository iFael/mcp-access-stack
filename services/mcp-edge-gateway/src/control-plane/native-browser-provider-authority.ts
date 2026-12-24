import { readVm2NativeLaunchIntent,vm2NativeLaunchIntentSha256,type Vm2NativeLaunchIntent, readVm2AnyLaunchIntent, readVm2LaunchBootBinding, readVm2LaunchReceipt, vm2LaunchIntentSha256,readVm2OffInstallIntent,vm2OffInstallIntentSha256,readVm2OffAcquirePlan,vm2OffAcquirePlanSha256,
  type Vm2LaunchBootIntent,type Vm2OffInstallIntent,type Vm2OffAcquirePlan, type Vm2LaunchBootAuthority, type Vm2LaunchHostClaim, type Vm2LaunchPeerReady } from "@vs-code-gpt/shared/browser-only-launch-contract";
import { hasPinnedBrowserOnlyOAuthClient, readPinnedOwnerCredentialVersion } from "@mcp-access-stack/mcp-owner-auth";
import { EdgeAccountStore, pendingBrowserOnlyEnrollmentKey, type AccountStorage } from "./account-store.js";
import { matchesDurableBrowserOnlySlotAuthority, readNativeApprovedArtifact, type BrowserOnlyInitialEnrollmentPolicy, type NativeApprovedArtifact } from "./runtime.js";
import { readCurrentVm2RecoveryReservation, readVm2FailedLaunchSnapshot,readRecoveryGenesisBinding,readHistoricalFailedIntent } from "./browser-only-launch-intent.js";
import { recordNativeSignerRecoveryLineage } from "./native-signer-rotation.js";
import { readVerifiedRecoveryPlacementContext } from "./native-recovery-placement.js";
import { consumeFirstAdmissionRecoveryGrant,readReservedFirstAdmissionRecoveryGrant,readFirstAdmissionRecoveryGrant,firstAdmissionRecoveryGrantSha256 } from "./browser-only-first-admission-recovery-consent.js";
import type { NativeOpenReport } from "./browser-native-provider.js";
import { recoveryProofAdmission, readHistoricalVm2RecoveryEnrollment, browserOnlyAuthenticatedProofChallengeKey,browserOnlyChallengeRequestLedgerKey,readCurrentObservedBrowserOnlyEnrollment,
  readPendingBrowserOnlyEnrollment,type PendingBrowserOnlyEnrollment } from "./browser-only-pending-enrollment.js";
import type { TimelyBrowserOnlyBinding } from "./browser-only-proof-verifier.js";
import { isVerifiedNativeArtifactAcquireAuthorization,type NativeArtifactAcquireAuthorization } from "./native-browser-rotation-receipt.js";

export const NATIVE_BROWSER_PROVIDER_CONSENT_KEY = "account:browser-only-native-consent:v1:auxiliary";
export const nativeBrowserProviderAuthorityKey=(registrationId:string)=>"account:browser-only-native-authority:v1:"+registrationId;

type StableConsentFacts = Readonly<{
  ownerUserId:string;registrationId:string;runtimeId:string;slotRevision:number;
  keyFingerprint:string;enrollmentOperationId:string;credentialVersion:string;
  clientId:string;redirectUri:string;profileId:string;scope:"personal-public-https-v1";policyRevision:number;
}>;
export type NativeBrowserProviderConsent = Readonly<{
  version:1;state:"approved"|"revoked";operationId:string;revision:number;
  facts:StableConsentFacts;decidedAtMs:number;observedAtMs:number|null;
}>;
type NativeAuthority = Readonly<{
  version:1;state:"admitted";consentOperationId:string;consentRevision:number;
  facts:StableConsentFacts;sourceCommit:string;archiveSha256:string;catalogContractRevision:string;
  firstObservedAtMs:number;lastObservedAtMs:number;connectionGeneration:number;attemptId:string;browserEpoch:string;
  bootOperationId:string;bootIntentSha256:string;
}>;
function exact(row:unknown,keys:readonly string[]):row is Record<string,unknown>{
  return !!row&&typeof row==="object"&&!Array.isArray(row)&&Object.keys(row).length===keys.length&&
    keys.every(k=>Object.hasOwn(row,k));
}
function positive(x:unknown):x is number{return typeof x==="number"&&Number.isSafeInteger(x)&&x>0;}
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
function same(row:unknown,want:Record<string,unknown>):boolean{
  return exact(row,Object.keys(want))&&Object.keys(want).every(k=>row[k]===want[k]);
}
export async function nativeProviderConsentFacts(tx:Pick<AccountStorage,"get">,
  policy:BrowserOnlyInitialEnrollmentPolicy, enrollment:PendingBrowserOnlyEnrollment):Promise<StableConsentFacts|null>{
  const n=policy.nativeProvider, ingress=policy.deploymentIngress,s=policy.slot;
  const observed=enrollment.commitObservation;
  const live=await readPendingBrowserOnlyEnrollment(await tx.get(pendingBrowserOnlyEnrollmentKey(s.registrationId)),s);
  if(!live||!observed||!live.commitObservation||!same(live.commitObservation,observed)||
     live.operationId!==enrollment.operationId||live.recordedAtMs!==enrollment.recordedAtMs||
     live.confirmationExpiresAtMs!==enrollment.confirmationExpiresAtMs||!same(live.binding,enrollment.binding)||
     !same(live.grant,enrollment.grant)||live.pin.keyVersion!==enrollment.pin.keyVersion||
     live.pin.keyFingerprint!==enrollment.pin.keyFingerprint||
     !live.pin.publicKeySpkiDer.every((byte,i)=>byte===enrollment.pin.publicKeySpkiDer[i]))return null;
  if(!n?.stillConfigured()||!ingress?.stillConfigured()||!observed||
     !(await matchesDurableBrowserOnlySlotAuthority(tx,s))||
     !same(enrollment.binding,{ownerUserId:s.ownerUserId,slotId:"auxiliary",slotRevision:s.revision,
       registrationId:s.registrationId,runtimeId:s.runtimeId,audience:s.audience,purpose:"browser-only"})||
     enrollment.grant.expiresAt!==policy.expiresAt||ingress.enrollmentOperationId!==enrollment.operationId||
     ingress.keyFingerprint!==enrollment.pin.keyFingerprint||ingress.keyVersion!==enrollment.pin.keyVersion||
     !(await hasPinnedBrowserOnlyOAuthClient(tx,n))||
     (await EdgeAccountStore.readUser(tx,s.ownerUserId))?.id!==s.ownerUserId||
     await readPinnedOwnerCredentialVersion(tx,s.ownerUserId)!==observed.credentialVersion||
     !n.stillConfigured()||!ingress.stillConfigured())return null;
  return {ownerUserId:s.ownerUserId,registrationId:s.registrationId,runtimeId:s.runtimeId,slotRevision:s.revision,
    keyFingerprint:enrollment.pin.keyFingerprint,enrollmentOperationId:enrollment.operationId,credentialVersion:observed.credentialVersion,
    clientId:n.clientId,redirectUri:n.redirectUri,profileId:n.profileId,scope:n.scope,policyRevision:n.revision};
}
export function readNativeConsentRow(raw:unknown,facts:StableConsentFacts):NativeBrowserProviderConsent|null{
  if(!exact(raw,["version","state","operationId","revision","facts","decidedAtMs","observedAtMs"])||
    raw.version!==1||(raw.state!=="approved"&&raw.state!=="revoked")||typeof raw.operationId!=="string"||!uuid.test(raw.operationId)||
    !positive(raw.revision)||!same(raw.facts,facts)||!positive(raw.decidedAtMs)||
    (raw.observedAtMs!==null&&(!positive(raw.observedAtMs)||raw.observedAtMs<raw.decidedAtMs)))return null;
  return raw as NativeBrowserProviderConsent;
}
export async function readCurrentNativeBrowserProviderConsent(tx:Pick<AccountStorage,"get">,policy:BrowserOnlyInitialEnrollmentPolicy,
  enrollment:PendingBrowserOnlyEnrollment):Promise<NativeBrowserProviderConsent|null>{
  try{
    const facts=await nativeProviderConsentFacts(tx,policy,enrollment);
    if(!facts)return null;
    const row=readNativeConsentRow(await tx.get(NATIVE_BROWSER_PROVIDER_CONSENT_KEY),facts);
    return row?.state==="approved"&&row.observedAtMs!==null&&row.observedAtMs<=Date.now()&&
      row.observedAtMs>=enrollment.commitObservation!.observedAtMs?row:null;
  }catch{return null;}
}
function readHistoricalAuthority(raw:unknown,consent:NativeBrowserProviderConsent):NativeAuthority|null{
  if(!exact(raw,["version","state","consentOperationId","consentRevision","facts","sourceCommit","archiveSha256","catalogContractRevision",
      "firstObservedAtMs","lastObservedAtMs","connectionGeneration","attemptId","browserEpoch","bootOperationId","bootIntentSha256"])||raw.version!==1||raw.state!=="admitted"||
    raw.consentOperationId!==consent.operationId||raw.consentRevision!==consent.revision||!same(raw.facts,consent.facts)||
    typeof raw.sourceCommit!=="string"||!/^[a-f0-9]{40}$/u.test(raw.sourceCommit)||
    typeof raw.archiveSha256!=="string"||!/^[a-f0-9]{64}$/u.test(raw.archiveSha256)||
    typeof raw.catalogContractRevision!=="string"||!/^[a-f0-9]{64}$/u.test(raw.catalogContractRevision)||
    !positive(raw.firstObservedAtMs)||raw.firstObservedAtMs<consent.observedAtMs!||
    !positive(raw.lastObservedAtMs)||raw.lastObservedAtMs<raw.firstObservedAtMs||raw.lastObservedAtMs>Date.now()||
    !positive(raw.connectionGeneration)||typeof raw.attemptId!=="string"||!raw.attemptId.startsWith("bca_")||
    !uuid.test(raw.attemptId.slice(4))||typeof raw.browserEpoch!=="string"||!uuid.test(raw.browserEpoch)||
    typeof raw.bootOperationId!=="string"||!uuid.test(raw.bootOperationId)||typeof raw.bootIntentSha256!=="string"||
    !/^[a-f0-9]{64}$/u.test(raw.bootIntentSha256))return null;
  return raw as NativeAuthority;
}
function readAuthority(raw:unknown,consent:NativeBrowserProviderConsent,policy:BrowserOnlyInitialEnrollmentPolicy):NativeAuthority|null{
  const n=policy.nativeProvider!,row=readHistoricalAuthority(raw,consent);
  return row&&row.sourceCommit===n.sourceCommit&&row.archiveSha256===n.archiveSha256&&
    row.catalogContractRevision===n.catalogContractRevision?row:null;
}
/** Read-only authority. Not a peer lease. Release change requires separately verified
 * transition CAS; routine release does not alter the owner's stable consent row. */
export async function readNativeBrowserProviderAuthority(tx:Pick<AccountStorage,"get">,policy:BrowserOnlyInitialEnrollmentPolicy,
  enrollment:PendingBrowserOnlyEnrollment):Promise<NativeAuthority|null>{
  try{
    const consent=await readCurrentNativeBrowserProviderConsent(tx,policy,enrollment);
    return consent?readAuthority(await tx.get(nativeBrowserProviderAuthorityKey(enrollment.binding.registrationId)),consent,policy):null;
  }catch{return null;}
}
/** Invoked only from the exact socket's authenticated scope-ready transaction.
 * A historical pending pin, a readback or a caller-supplied proof is insufficient.
 * Caller must independently verify current exact socket/lease/catalog before using
 * this port, in the same transaction. */
export type NativeBootWitness = Readonly<{
  intent:Vm2NativeLaunchIntent; intentSha256:string; hostClaimed:Vm2LaunchHostClaim; peerReady:Vm2LaunchPeerReady;
}>;
export async function acknowledgeNativeBrowserProviderPeer(tx:AccountStorage,policy:BrowserOnlyInitialEnrollmentPolicy,
  observation:TimelyBrowserOnlyBinding,witness:NativeBootWitness):Promise<boolean>{
  try{
    const {binding,enrollment,challengeStorageKey,acknowledgedAtMs}=observation,now=Date.now(),n=policy.nativeProvider;
    if(!n||!positive(acknowledgedAtMs)||acknowledgedAtMs<binding.boundAtMs||now<acknowledgedAtMs||now>=binding.reservedUntilMs||
       binding.state!=="bound-inactive"||!same(await tx.get(challengeStorageKey),binding)||
       binding.ownerUserId!==enrollment.binding.ownerUserId||binding.registrationId!==enrollment.binding.registrationId||
       binding.runtimeId!==enrollment.binding.runtimeId||binding.slotRevision!==enrollment.binding.slotRevision||
       binding.keyFingerprint!==enrollment.pin.keyFingerprint||binding.enrollmentOperationId!==enrollment.operationId)return false;
    const consent=await readCurrentNativeBrowserProviderConsent(tx,policy,enrollment);
    if(!consent)return false;
    // Caller must load these receipts from the independently current launch CAS,
    // not from the peer or a reconstructed readback. Check all signed bindings here.
    const intent=readVm2NativeLaunchIntent(witness?.intent),host=readVm2LaunchReceipt(witness?.hostClaimed),
      peer=readVm2LaunchReceipt(witness?.peerReady),digest=witness?.intentSha256;
    if(!intent||host?.kind!=="host-claimed"||peer?.kind!=="peer-ready"||
      digest!==await vm2NativeLaunchIntentSha256(intent)||host.intentSha256!==digest||peer.intentSha256!==digest||
      host.operationId!==intent.operationId||peer.operationId!==intent.operationId||
      host.observedAtMs<intent.issuedAtMs||peer.observedAtMs<host.observedAtMs||peer.observedAtMs>now||
      peer.leaseExpiresAtMs>intent.expiresAtMs||peer.leaseExpiresAtMs>binding.reservedUntilMs||now>=peer.leaseExpiresAtMs||
      peer.attemptId!==binding.attemptId||peer.browserEpoch!==binding.browserEpoch||
      peer.connectionGeneration!==binding.connectionGeneration||intent.priorGeneration+1!==binding.connectionGeneration||
      intent.binding.ownerUserId!==consent.facts.ownerUserId||intent.binding.registrationId!==consent.facts.registrationId||
      intent.binding.runtimeId!==consent.facts.runtimeId||intent.binding.slotRevision!==consent.facts.slotRevision||
      intent.binding.keyFingerprint!==consent.facts.keyFingerprint||intent.binding.mcpClientId!==consent.facts.clientId||
      intent.binding.profileId!==consent.facts.profileId||intent.binding.browserProfile!==n.scope||
      intent.binding.sourceCommit!==n.sourceCommit||intent.binding.archiveSha256!==n.archiveSha256)return false;
    const key=nativeBrowserProviderAuthorityKey(binding.registrationId),raw=await tx.get<unknown>(key);
    let prior=readAuthority(raw,consent,policy);
    if(raw!==undefined&&!prior){
      const placement=await readNativeProviderReleasePlacement(tx,policy,enrollment);
      if(!placement||!same(intent.binding,placement.binding)||intent.priorGeneration!==placement.priorGeneration)return false;
      prior=readHistoricalAuthority(raw,consent);
      if(!prior)return false;
    }
    if(prior?binding.connectionGeneration<=prior.connectionGeneration:intent.version!==3&&now>=Date.parse(policy.expiresAt))return false;
    if(intent.version===3){
      if(prior||!recoveryProofAdmission(enrollment))return false;
      const recovery=await readCurrentVm2RecoveryReservation(tx);
      const ctx=recovery&&await readVerifiedRecoveryPlacementContext(tx,policy,recovery.terminal,intent.binding);
      if(!ctx||!recovery||recovery.phase!=="peer-ready"||recovery.intentSha256!==digest)return false;
      const grant=await readReservedFirstAdmissionRecoveryGrant(tx,policy,enrollment,ctx,intent.operationId,digest);
      const grantSha256=grant&&await firstAdmissionRecoveryGrantSha256(grant);
      const genesis=await readRecoveryGenesisBinding(tx,recovery.terminal);
      const priorIntent=await readHistoricalFailedIntent(tx,recovery.terminal);
      if(!grantSha256||!genesis||!priorIntent)return false;
      if(!await recordNativeSignerRecoveryLineage(tx,consent,genesis,priorIntent.binding,intent,digest,ctx.placementSha256,grantSha256,peer))
        throw Error("VM2 recovery signer lineage not recorded");
      if(!await consumeFirstAdmissionRecoveryGrant(tx,policy,enrollment,ctx,intent.operationId,digest))
        throw Error("VM2 recovery grant not consumed");
    }
    const record:NativeAuthority={version:1,state:"admitted",consentOperationId:consent.operationId,consentRevision:consent.revision,
      facts:consent.facts,sourceCommit:n.sourceCommit,archiveSha256:n.archiveSha256,catalogContractRevision:n.catalogContractRevision,
      firstObservedAtMs:prior?.firstObservedAtMs??now,lastObservedAtMs:now,connectionGeneration:binding.connectionGeneration,
      attemptId:binding.attemptId,browserEpoch:binding.browserEpoch,bootOperationId:intent.operationId,bootIntentSha256:digest};
    if(!n.stillConfigured()||!policy.deploymentIngress?.stillConfigured()||Date.now()>=binding.reservedUntilMs)return false;
    await tx.put(key,record);
    if(Date.now()>=binding.reservedUntilMs||!n.stillConfigured()||!policy.deploymentIngress?.stillConfigured())throw new Error("native_peer_observation_expired");
    return true;
  }catch(e){
    // Caller transaction must roll back if the record write was attempted.
    throw e;
  }
}

/** Native launch admission must be called inside the existing signer/relay CAS.
 * The independently protected boot authority includes exact launcher/unit digests;
 * they cannot be constructed from requested browser data. */
export async function readNativeLaunchAuthority(tx:Pick<AccountStorage,"get">, policy:BrowserOnlyInitialEnrollmentPolicy,
  intent:Vm2NativeLaunchIntent, expectedBoot:Vm2LaunchBootAuthority, allowApprovedRecovery=false,
  report?:NativeOpenReport):Promise<Vm2LaunchBootAuthority|null>{
  const pending=await (intent.version===3?readHistoricalVm2RecoveryEnrollment(tx,policy):readCurrentObservedBrowserOnlyEnrollment(tx,policy));
  if(!pending||!policy.nativeProvider){report?.("enrollment");return null;}
  const consent=await readCurrentNativeBrowserProviderConsent(tx,policy,pending);
  if(!consent){report?.("consent");return null;}
  const durable=await readNativeBrowserProviderAuthority(tx,policy,pending),f=consent.facts,b=intent.binding,n=policy.nativeProvider;
  const placement=durable?null:await readNativeProviderReleasePlacement(tx,policy,pending);
  const now=Date.now();
  if(!same(b,expectedBoot.binding)||expectedBoot.version!==2||expectedBoot.enabled!==true||
     expectedBoot.policyRevision!==intent.policyRevision||expectedBoot.notBeforeMs!==consent.observedAtMs||
     intent.issuedAtMs<expectedBoot.notBeforeMs||now<intent.issuedAtMs||now>=intent.expiresAtMs||
     (intent.version!==3&&!durable&&!placement&&intent.expiresAtMs>Date.parse(policy.expiresAt))||
     (placement&&(!same(placement.binding,b)||intent.priorGeneration!==placement.priorGeneration))||
     b.ownerUserId!==f.ownerUserId||b.registrationId!==f.registrationId||b.runtimeId!==f.runtimeId||
     b.slotRevision!==f.slotRevision||b.keyFingerprint!==f.keyFingerprint||b.mcpClientId!==f.clientId||
     b.profileId!==f.profileId||b.browserProfile!==f.scope||b.sourceCommit!==n.sourceCommit||
     b.archiveSha256!==n.archiveSha256||!n.stillConfigured()||!policy.deploymentIngress?.stillConfigured())return null;
  if(intent.version===3){
    if(durable||placement)return null;
    const current=await readCurrentVm2RecoveryReservation(tx);
    const terminal=current&&current.intent.operationId===intent.operationId?current.terminal:
      allowApprovedRecovery?(await readVm2FailedLaunchSnapshot(tx))?.terminal:null;
    if(!terminal || terminal.operationId!==intent.predecessor.operationId||terminal.intentSha256!==intent.predecessor.intentSha256){
      report?.("recovery-terminal");return null;
    }
    const ctx=await readVerifiedRecoveryPlacementContext(tx,policy,terminal,intent.binding);
    if(!ctx){report?.("recovery-placement");return null;}
    const grant=current?await readReservedFirstAdmissionRecoveryGrant(tx,policy,pending,ctx,intent.operationId,current.intentSha256):
      allowApprovedRecovery?await readFirstAdmissionRecoveryGrant(tx,policy,pending,ctx):null;
    if(!grant||!current&&grant.state!=="approved"||intent.expiresAtMs>grant.expiresAtMs){
      report?.("recovery-grant");return null;
    }
  }
  return expectedBoot;
}

/** Called only for the same currently attached native socket inside its lease
 * renewal transaction. This checks authority, not the transport's time budget. */
export async function renewNativeBrowserProviderPeer(tx:Pick<AccountStorage,"get">,
  policy:BrowserOnlyInitialEnrollmentPolicy,observed:TimelyBrowserOnlyBinding,expectedCatalogRevision:string):Promise<boolean>{
  const pending=await readCurrentObservedBrowserOnlyEnrollment(tx,policy);
  if(!pending)return false;
  const authority=await readNativeBrowserProviderAuthority(tx,policy,pending);
  return !!authority&&authority.catalogContractRevision===expectedCatalogRevision&&
    authority.connectionGeneration===observed.binding.connectionGeneration&&authority.attemptId===observed.binding.attemptId&&
    authority.browserEpoch===observed.binding.browserEpoch&&authority.facts.slotRevision===observed.binding.slotRevision&&
    authority.facts.keyFingerprint===observed.binding.keyFingerprint&&authority.facts.registrationId===observed.binding.registrationId&&
    authority.facts.runtimeId===observed.binding.runtimeId&&authority.facts.ownerUserId===observed.binding.ownerUserId;
}

type NativeReleasePlacement = Readonly<{
  version:1;state:"verified-off-placement";nonce:string;priorBootIntentSha256:string;priorGeneration:number;
  consentOperationId:string;consentRevision:number;priorSourceCommit:string;priorArchiveSha256:string;
  binding:Vm2LaunchBootIntent["binding"];artifact:NativeApprovedArtifact;installGrantSha256:string;
  settledSha256:string;catalogContractRevision:string;observedAtMs:number;
}>;
function placementKey(registrationId:string,artifact:NativeApprovedArtifact):string{
  return "account:native-browser-release-placement:v1:"+registrationId+":"+artifact.sourceCommit+":"+artifact.archiveSha256;
}
function sameArtifact(a:unknown,b:NativeApprovedArtifact):boolean{return same(a,b);}
function currentReleasePlacement(raw:unknown,policy:BrowserOnlyInitialEnrollmentPolicy,consent:NativeBrowserProviderConsent,
  prior:NativeAuthority):NativeReleasePlacement|null{
  const n=policy.nativeProvider,artifact=n?.approvedArtifact,grant=n?.installGrantSha256;
  if(!n||!artifact||!grant||!exact(raw,["version","state","nonce","priorBootIntentSha256","priorGeneration",
    "consentOperationId","consentRevision","priorSourceCommit","priorArchiveSha256","binding","artifact",
    "installGrantSha256","settledSha256","catalogContractRevision","observedAtMs"])||
    raw.version!==1||raw.state!=="verified-off-placement"||typeof raw.nonce!=="string"||!uuid.test(raw.nonce)||
    raw.priorBootIntentSha256!==prior.bootIntentSha256||raw.priorGeneration!==prior.connectionGeneration||
    raw.consentOperationId!==consent.operationId||raw.consentRevision!==consent.revision||
    raw.priorSourceCommit!==prior.sourceCommit||raw.priorArchiveSha256!==prior.archiveSha256||
    raw.installGrantSha256!==grant||!sameArtifact(raw.artifact,artifact)||
    raw.catalogContractRevision!==n.catalogContractRevision||!positive(raw.observedAtMs)||
    raw.observedAtMs<prior.lastObservedAtMs||raw.observedAtMs>Date.now()||
    typeof raw.settledSha256!=="string"||!/^[a-f0-9]{64}$/u.test(raw.settledSha256))return null;
  const b=readVm2LaunchBootBinding(raw.binding),f=consent.facts;
  if(!b||b.ownerUserId!==f.ownerUserId||b.registrationId!==f.registrationId||b.runtimeId!==f.runtimeId||
    b.slotRevision!==f.slotRevision||b.keyFingerprint!==f.keyFingerprint||b.mcpClientId!==f.clientId||
    b.profileId!==f.profileId||b.browserProfile!==f.scope||b.sourceCommit!==n.sourceCommit||
    b.archiveSha256!==n.archiveSha256)return null;
  return raw as NativeReleasePlacement;
}
/** Read the exact native OFF placement certified by a previously observed transition
 * transaction. It is permission to reissue proof for the official new release, NOT
 * a live lease. Existing durable owner scope/key approval remains unchanged. */
export async function readNativeProviderReleasePlacement(tx:Pick<AccountStorage,"get">,policy:BrowserOnlyInitialEnrollmentPolicy,
  pending:PendingBrowserOnlyEnrollment):Promise<NativeReleasePlacement|null>{
  const n=policy.nativeProvider,artifact=n?.approvedArtifact;
  if(!n||!artifact)return null;
  const consent=await readCurrentNativeBrowserProviderConsent(tx,policy,pending);
  if(!consent)return null;
  const prior=readHistoricalAuthority(await tx.get(nativeBrowserProviderAuthorityKey(pending.binding.registrationId)),consent);
  if(!prior||prior.sourceCommit===n.sourceCommit||prior.archiveSha256===n.archiveSha256)return null;
  return currentReleasePlacement(await tx.get(placementKey(pending.binding.registrationId,artifact)),policy,consent,prior);
}
type ReleaseTransitionExpectation = Readonly<{
  nonce:string;issuedAtMs:number;expiresAtMs:number;priorIntent:Vm2LaunchBootIntent;priorIntentSha256:string;
  expectedBoot:Vm2LaunchBootAuthority;
}>;
type NativePreinstallGrant = Readonly<{
  version:1;state:"approved-off-grant";nonce:string;priorBootIntentSha256:string;priorGeneration:number;
  consentOperationId:string;consentRevision:number;priorSourceCommit:string;priorArchiveSha256:string;
  binding:Vm2LaunchBootIntent["binding"];artifact:NativeApprovedArtifact;installGrantSha256:string;
  grantExpiresAtMs:number;observedAtMs:number;catalogContractRevision:string;grantState:"prepared"|"published";candidateKey:string|null;
}>;
function preinstallGrantKey(registrationId:string,artifact:NativeApprovedArtifact):string{
  return "account:native-browser-preinstall-grant:v1:"+registrationId+":"+artifact.sourceCommit+":"+artifact.archiveSha256;
}
function preinstallSourceKey(registrationId:string,sourceCommit:string):string{
  return "account:native-browser-preinstall-source:v1:"+registrationId+":"+sourceCommit;
}
type PreinstallGrantExpectation = ReleaseTransitionExpectation & Readonly<{artifact:NativeApprovedArtifact;catalogContractRevision:string}>;
function matchesPreinstallGrant(raw:unknown,consent:NativeBrowserProviderConsent,prior:NativeAuthority,
  artifact:NativeApprovedArtifact,grant:string,binding:Vm2LaunchBootIntent["binding"]):raw is NativePreinstallGrant{
  return exact(raw,["version","state","nonce","priorBootIntentSha256","priorGeneration","consentOperationId","consentRevision",
    "priorSourceCommit","priorArchiveSha256","binding","artifact","installGrantSha256","grantExpiresAtMs","observedAtMs","catalogContractRevision","grantState","candidateKey"])&&
    raw.version===1&&raw.state==="approved-off-grant"&&typeof raw.nonce==="string"&&uuid.test(raw.nonce)&&
    raw.priorBootIntentSha256===prior.bootIntentSha256&&raw.priorGeneration===prior.connectionGeneration&&
    raw.consentOperationId===consent.operationId&&raw.consentRevision===consent.revision&&
    raw.priorSourceCommit===prior.sourceCommit&&raw.priorArchiveSha256===prior.archiveSha256&&
    same(raw.binding,binding)&&sameArtifact(raw.artifact,artifact)&&raw.installGrantSha256===grant&&
    positive(raw.observedAtMs)&&raw.observedAtMs>=prior.lastObservedAtMs&&positive(raw.grantExpiresAtMs)&&
    raw.grantExpiresAtMs>raw.observedAtMs&&
    (raw.grantState==="prepared"?typeof raw.candidateKey==="string"&&/^[a-f0-9]{64}$/u.test(raw.candidateKey):raw.grantState==="published"&&raw.candidateKey===null)&&typeof raw.catalogContractRevision==="string"&&/^[a-f0-9]{64}$/u.test(raw.catalogContractRevision);
}
/** Existing independently authorized installer publication must be observed
 * before install. Caller owns the existing lane transaction and independently
 * verified signed final artifact/new boot plan. Neither comes from this broker
 * response. Do not start installer unless this exact durable pin was confirmed. */
export async function recordNativeProviderPreinstallGrant(tx:AccountStorage,policy:BrowserOnlyInitialEnrollmentPolicy,
  pending:PendingBrowserOnlyEnrollment,expected:PreinstallGrantExpectation,witness:unknown,quiescent:()=>boolean):Promise<boolean>{
  const n=policy.nativeProvider,now=Date.now(),b=readVm2LaunchBootBinding(expected.expectedBoot.binding),
    artifact=b&&readNativeApprovedArtifact(expected.artifact,b.sourceCommit,b.archiveSha256);
  if(!n||!b||!artifact||!/^[a-f0-9]{64}$/u.test(expected.catalogContractRevision)||!quiescent()||!uuid.test(expected.nonce)||!positive(expected.issuedAtMs)||
    !positive(expected.expiresAtMs)||expected.expiresAtMs-expected.issuedAtMs>60_000||now<expected.issuedAtMs||now>=expected.expiresAtMs||
    !exact(witness,[...["version","kind","nonce","priorIntentSha256","priorGeneration","priorBinding","artifact","grantSha256","grantExpiresAtMs","observedAtMs"],
      ...((witness as {kind?:unknown}|null)?.kind==="prepared-release-off-grant"?["candidateKey"]:[])])||
    witness.version!==1||(witness.kind!=="approved-release-off-grant"&&witness.kind!=="prepared-release-off-grant")||
    (witness.kind==="prepared-release-off-grant"&&(typeof witness.candidateKey!=="string"||!/^[a-f0-9]{64}$/u.test(witness.candidateKey)))||witness.nonce!==expected.nonce||
    witness.priorIntentSha256!==expected.priorIntentSha256||!sameArtifact(witness.artifact,artifact)||
    typeof witness.grantSha256!=="string"||!/^[a-f0-9]{64}$/u.test(witness.grantSha256)||
    !positive(witness.grantExpiresAtMs)||witness.grantExpiresAtMs<=now||witness.grantExpiresAtMs>now+600_000||
    !positive(witness.observedAtMs)||witness.observedAtMs<expected.issuedAtMs||witness.observedAtMs>now)return false;
  const previous=readVm2AnyLaunchIntent(expected.priorIntent);
  if(previous?.version!==2||await vm2LaunchIntentSha256(previous)!==expected.priorIntentSha256||
    !same(witness.priorBinding,previous.binding)||expected.expectedBoot.version!==2||expected.expectedBoot.enabled!==true||
    previous.binding.sourceCommit!==n.sourceCommit||previous.binding.archiveSha256!==n.archiveSha256||
    b.sourceCommit===n.sourceCommit||b.archiveSha256===n.archiveSha256)return false;
  const consent=await readCurrentNativeBrowserProviderConsent(tx,policy,pending);
  if(!consent||expected.expectedBoot.notBeforeMs!==consent.observedAtMs||
    expected.expectedBoot.policyRevision!==n.revision)return false;
  const prior=await readNativeBrowserProviderAuthority(tx,policy,pending);
  if(!prior||prior.bootOperationId!==previous.operationId||prior.bootIntentSha256!==expected.priorIntentSha256||
    witness.priorGeneration!==prior.connectionGeneration||previous.priorGeneration+1!==prior.connectionGeneration)return false;
  const drift=["sourceCommit","archiveSha256","launcherSha256","unitSha256"];
  if(Object.keys(b).some(k=>!drift.includes(k)&&b[k as keyof typeof b]!==previous.binding[k as keyof typeof b]))return false;
  const id=pending.binding.registrationId;
  const [ledger,terminal]=await Promise.all([tx.get<Record<string,unknown>>(browserOnlyChallengeRequestLedgerKey(id)),
    tx.get<Record<string,unknown>>(browserOnlyAuthenticatedProofChallengeKey(id))]);
  if(ledger?.currentGeneration!==prior.connectionGeneration||ledger.currentAttemptId!==prior.attemptId||
    terminal?.state!=="bound-inactive"||terminal.connectionGeneration!==prior.connectionGeneration||
    terminal.attemptId!==prior.attemptId||terminal.browserEpoch!==prior.browserEpoch)return false;
  const row:NativePreinstallGrant={version:1,state:"approved-off-grant",nonce:expected.nonce,
    priorBootIntentSha256:prior.bootIntentSha256,priorGeneration:prior.connectionGeneration,
    consentOperationId:consent.operationId,consentRevision:consent.revision,priorSourceCommit:prior.sourceCommit,
    priorArchiveSha256:prior.archiveSha256,binding:b,artifact,installGrantSha256:witness.grantSha256,
    grantExpiresAtMs:witness.grantExpiresAtMs,observedAtMs:witness.observedAtMs,catalogContractRevision:expected.catalogContractRevision,
    grantState:witness.kind==="prepared-release-off-grant"?"prepared":"published",candidateKey:witness.kind==="prepared-release-off-grant"?witness.candidateKey as string:null};
  const key=preinstallGrantKey(id,artifact),index=preinstallSourceKey(id,artifact.sourceCommit);
  if(!matchesPreinstallGrant(row,consent,prior,artifact,row.installGrantSha256,b)||!quiescent()||
    !n.stillConfigured()||!policy.deploymentIngress?.stillConfigured()||Date.now()>=Math.min(expected.expiresAtMs,row.grantExpiresAtMs)||
    (await tx.get(key)!==undefined||await tx.get(index)!==undefined))return false;
  await tx.put(key,row);
  await tx.put(index,{version:1,key,archiveSha256:artifact.archiveSha256});
  if(!quiescent()||!n.stillConfigured()||!policy.deploymentIngress?.stillConfigured()||
    Date.now()>=Math.min(expected.expiresAtMs,row.grantExpiresAtMs))throw new Error("native_preinstall_grant_expired");
  return true;
}

/** Only in existing authenticated owner/launch authority lane. Locate the
 * previously verified pre-install approval from exact official artifact
 * locators, never from a caller's proposed grant/hash. */
export async function readNativeRotationPreinstallAuthorization(tx:Pick<AccountStorage,"get">,
  policy:BrowserOnlyInitialEnrollmentPolicy,pending:PendingBrowserOnlyEnrollment,
  locator:Readonly<{sourceCommit:string;runId:string;artifactId:string}>){
  const n=policy.nativeProvider;
  if(!n||!/^[a-f0-9]{40}$/u.test(locator.sourceCommit)||locator.sourceCommit===n.sourceCommit)return null;
  const id=pending.binding.registrationId,idx=await tx.get(preinstallSourceKey(id,locator.sourceCommit));
  if(!exact(idx,["version","key","archiveSha256"])||idx.version!==1||typeof idx.archiveSha256!=="string"||
    !/^[a-f0-9]{64}$/u.test(idx.archiveSha256)||idx.key!=="account:native-browser-preinstall-grant:v1:"+id+":"+locator.sourceCommit+":"+idx.archiveSha256)return null;
  const raw=await tx.get(idx.key as string);
  if(!raw||typeof raw!=="object"||Array.isArray(raw))return null;
  const r=raw as Record<string,unknown>,artifact=readNativeApprovedArtifact(r.artifact,locator.sourceCommit,idx.archiveSha256),
    b=readVm2LaunchBootBinding(r.binding);
  if(!artifact||!b||artifact.runId!==locator.runId||artifact.artifactId!==locator.artifactId||
    typeof r.installGrantSha256!=="string"||!/^[a-f0-9]{64}$/u.test(r.installGrantSha256))return null;
  const consent=await readCurrentNativeBrowserProviderConsent(tx,policy,pending),prior=await readNativeBrowserProviderAuthority(tx,policy,pending);
  if(!consent||!prior||!matchesPreinstallGrant(r,consent,prior,artifact,r.installGrantSha256,b))return null;
  const [ledger,terminal]=await Promise.all([tx.get<Record<string,unknown>>(browserOnlyChallengeRequestLedgerKey(id)),
    tx.get<Record<string,unknown>>(browserOnlyAuthenticatedProofChallengeKey(id))]);
  if(ledger?.currentGeneration!==prior.connectionGeneration||ledger.currentAttemptId!==prior.attemptId||
    terminal?.state!=="bound-inactive"||terminal.connectionGeneration!==prior.connectionGeneration||
    terminal.attemptId!==prior.attemptId||terminal.browserEpoch!==prior.browserEpoch)return null;
  return Object.freeze({pin:r as NativePreinstallGrant,consent,prior});
}

/** Record/read OFF placement proof while the OLD deployment still owns consent.
 * Activation rechecks a fresh physical witness but cannot overwrite the prior
 * stage placement. New deployment can consume this immutable row only when
 * protected policy/boot/catalog/owner facts exactly match. */
export async function verifyNativeRotationOffPlacement(tx:AccountStorage,policy:BrowserOnlyInitialEnrollmentPolicy,
  pending:PendingBrowserOnlyEnrollment,locator:Readonly<{sourceCommit:string;runId:string;artifactId:string}>,
  nonce:string,physical:unknown,phase:"stage"|"activate",quiescent:()=>boolean){
  const now=Date.now(),n=policy.nativeProvider;
  if(!n||!quiescent()||!uuid.test(nonce)||!exact(physical,["version","kind","nonce","priorIntentSha256",
    "priorGeneration","binding","artifact","grantSha256","settledSha256","observedAtMs"])||physical.version!==1||
    physical.kind!=="installed-release-off"||physical.nonce!==nonce||!positive(physical.observedAtMs)||
    physical.observedAtMs>now||physical.observedAtMs<now-60_000)return null;
  const old=await readNativeRotationPreinstallAuthorization(tx,policy,pending,locator);
  if(!old)return null;
  const {pin,consent,prior}=old;
  if(pin.grantState==="prepared"&&!await confirmedNativeOffInstall(tx,pin,pending.binding.registrationId))return null;
  if(nonce===pin.nonce||physical.priorIntentSha256!==pin.priorBootIntentSha256||physical.priorGeneration!==pin.priorGeneration||
    !same(physical.binding,pin.binding)||!sameArtifact(physical.artifact,pin.artifact)||physical.grantSha256!==pin.installGrantSha256||
    physical.observedAtMs<pin.observedAtMs)return null;
  const record={schemaVersion:1,sourceCommit:pin.artifact.sourceCommit,archiveLength:pin.artifact.archiveLength,archiveSha256:pin.artifact.archiveSha256};
  const digest=[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(record))))].map(x=>x.toString(16).padStart(2,"0")).join("");
  if(physical.settledSha256!==digest||!quiescent()||!n.stillConfigured()||!policy.deploymentIngress?.stillConfigured())return null;
  const key=placementKey(pending.binding.registrationId,pin.artifact);
  const row:NativeReleasePlacement={version:1,state:"verified-off-placement",nonce,
    priorBootIntentSha256:prior.bootIntentSha256,priorGeneration:prior.connectionGeneration,
    consentOperationId:consent.operationId,consentRevision:consent.revision,
    priorSourceCommit:prior.sourceCommit,priorArchiveSha256:prior.archiveSha256,binding:pin.binding,artifact:pin.artifact,
    installGrantSha256:pin.installGrantSha256,settledSha256:digest,catalogContractRevision:pin.catalogContractRevision,
    observedAtMs:physical.observedAtMs};
  const existing=await tx.get<NativeReleasePlacement>(key);
  if(phase==="stage"){
    if(existing!==undefined)return null;
    await tx.put(key,row);
  }else{
    if(!existing||existing.nonce===nonce||existing.observedAtMs>physical.observedAtMs||
      JSON.stringify({...existing,nonce,observedAtMs:row.observedAtMs})!==JSON.stringify(row))return null;
  }
  if(!quiescent()||!n.stillConfigured()||!policy.deploymentIngress?.stillConfigured())
    throw new Error("native_rotation_placement_drift");
  return Object.freeze({approvedArtifact:pin.artifact,installGrantSha256:pin.installGrantSha256,
    catalogContractRevision:pin.catalogContractRevision,installedBinding:pin.binding,consent});
}

type OffInstallReservation=Readonly<{version:1;state:"reserved"|"submitted"|"installed-off";operationId:string;intentSha256:string;
  intent:Vm2OffInstallIntent;registrationId:string;consentOperationId:string;consentRevision:number;observedAtMs:number|null}>;
const offInstallKey=(registrationId:string,pin:NativePreinstallGrant)=>"account:vm2-native-off-install:v1:"+registrationId+":"+pin.artifact.sourceCommit+":"+pin.artifact.archiveSha256;
async function confirmedNativeOffInstall(tx:Pick<AccountStorage,"get">,pin:NativePreinstallGrant,id:string):Promise<boolean>{
  const raw=await tx.get<OffInstallReservation>(offInstallKey(id,pin));
  return !!raw&&raw.version===1&&raw.state==="installed-off"&&raw.registrationId===id&&raw.consentOperationId===pin.consentOperationId&&
    raw.consentRevision===pin.consentRevision&&raw.intent.candidateKey===pin.candidateKey&&raw.intent.grantSha256===pin.installGrantSha256&&
    raw.intent.priorIntentSha256===pin.priorBootIntentSha256&&raw.intent.priorGeneration===pin.priorGeneration&&
    sameArtifact(raw.intent.artifact,pin.artifact)&&await vm2OffInstallIntentSha256(raw.intent)===raw.intentSha256&&
    positive(raw.observedAtMs);
}
type InstallAuthority = Readonly<{policy:BrowserOnlyInitialEnrollmentPolicy;pending:PendingBrowserOnlyEnrollment;
  quiescent:()=>boolean;verifyPriorOff:(tx:Pick<AccountStorage,"get">,intent:Vm2OffInstallIntent)=>Promise<boolean>}>;
async function currentOffInstall(tx:Pick<AccountStorage,"get">,a:InstallAuthority,intent:Vm2OffInstallIntent,digest:string,requireLive:boolean){
  if(!a.quiescent()||!a.policy.nativeProvider?.stillConfigured()||!a.policy.deploymentIngress?.stillConfigured()||
    (requireLive&&(Date.now()<intent.issuedAtMs||Date.now()>=intent.expiresAtMs))||
    await vm2OffInstallIntentSha256(intent)!==digest)return null;
  const current=await readNativeRotationPreinstallAuthorization(tx,a.policy,a.pending,intent.artifact);
  if(!current||current.pin.grantState!=="prepared"||current.pin.candidateKey!==intent.candidateKey||
    current.pin.installGrantSha256!==intent.grantSha256||current.pin.priorBootIntentSha256!==intent.priorIntentSha256||
    current.pin.priorGeneration!==intent.priorGeneration||intent.expiresAtMs>current.pin.grantExpiresAtMs||
    intent.policyRevision!==a.policy.nativeProvider.revision||!sameArtifact(intent.artifact,current.pin.artifact)||
    !await a.verifyPriorOff(tx,intent)||!a.quiescent())return null;
  return {current,key:offInstallKey(a.pending.binding.registrationId,current.pin)};
}
/** The real existing authority lane owns this transaction and checks the
 * physical prior slot-off journal. A read-only OIDC publisher cannot reserve. */
export async function reserveNativeOffInstall(tx:AccountStorage,a:InstallAuthority,raw:unknown,digest:string):Promise<boolean>{
  const intent=readVm2OffInstallIntent(raw);
  if(!intent)return false;
  const match=await currentOffInstall(tx,a,intent,digest,true);
  if(!match||await tx.get(match.key)!==undefined||!a.quiescent())return false;
  const row:OffInstallReservation={version:1,state:"reserved",operationId:intent.operationId,intentSha256:digest,intent,
    registrationId:a.pending.binding.registrationId,consentOperationId:match.current.consent.operationId,
    consentRevision:match.current.consent.revision,observedAtMs:null};
  await tx.put(match.key,row);
  if(!await currentOffInstall(tx,a,intent,digest,true))throw new Error("native_off_install_reserve_drift");
  return true;
}
/** Same existing signer authority binding invokes this twice around signing. */
export async function readReservedNativeOffInstall(tx:Pick<AccountStorage,"get">,a:InstallAuthority,intent:Vm2OffInstallIntent,digest:string):Promise<boolean>{
  const match=await currentOffInstall(tx,a,intent,digest,true);
  if(!match)return false;
  const row=await tx.get<OffInstallReservation>(match.key);
  return !!row&&row.version===1&&row.state==="reserved"&&row.operationId===intent.operationId&&row.intentSha256===digest&&
    row.registrationId===a.pending.binding.registrationId&&row.consentOperationId===match.current.consent.operationId&&
    row.consentRevision===match.current.consent.revision&&JSON.stringify(row.intent)===JSON.stringify(intent)&&row.observedAtMs===null;
}
/** Relay claims exactly once immediately before sending one authenticated
 * signed operation to the fixed root broker; failure/expiry does not reset it. */
export async function claimNativeOffInstallDispatch(tx:AccountStorage,a:InstallAuthority,intent:Vm2OffInstallIntent,digest:string):Promise<boolean>{
  if(!await readReservedNativeOffInstall(tx,a,intent,digest))return false;
  const match=await currentOffInstall(tx,a,intent,digest,true);
  if(!match)return false;
  const row=await tx.get<OffInstallReservation>(match.key);
  if(!row||row.state!=="reserved")return false;
  await tx.put(match.key,{...row,state:"submitted"});
  if(!await currentOffInstall(tx,a,intent,digest,true))throw new Error("native_off_install_claim_drift");
  return true;
}
/** Submitted signed install may complete after the issue window, but cannot
 * be repeated. The root service has a separate 240s completion deadline after
 * its claim, which must begin before the permit expires. This outer bound is
 * exact and permits only status/terminal evidence, never a new side effect. */
export async function readClaimedNativeOffInstall(tx:Pick<AccountStorage,"get">,a:InstallAuthority,intent:Vm2OffInstallIntent,digest:string):Promise<boolean>{
  const completionDeadline=intent.expiresAtMs+240_000,now=Date.now();
  if(!Number.isSafeInteger(completionDeadline)||now<intent.issuedAtMs||now>=completionDeadline)return false;
  const match=await currentOffInstall(tx,a,intent,digest,false);
  if(!match)return false;
  const row=await tx.get<OffInstallReservation>(match.key);
  return !!row&&row.version===1&&row.state==="submitted"&&row.operationId===intent.operationId&&row.intentSha256===digest&&
    row.registrationId===a.pending.binding.registrationId&&row.consentOperationId===match.current.consent.operationId&&
    row.consentRevision===match.current.consent.revision&&JSON.stringify(row.intent)===JSON.stringify(intent)&&
    row.observedAtMs===null&&a.quiescent()&&Date.now()<completionDeadline;
}
/** Recover only the exact durable signed install already claimed by the
 * protected controller. No caller-supplied permit and no preflight rerun.
 * A submitted operation has a finite readback window; a sealed installed-off
 * result remains historical proof while the same old authority is current. */
export async function readNativeOffInstallClaimFromPlan(tx:Pick<AccountStorage,"get">,a:InstallAuthority,
  locator:Readonly<{sourceCommit:string;runId:string;artifactId:string}>):Promise<{state:"submitted"|"installed-off";intent:Vm2OffInstallIntent;intentSha256:string}|null>{
  if(!a.quiescent())return null;
  const prior=await readNativeRotationPreinstallAuthorization(tx,a.policy,a.pending,locator);
  if(!prior||prior.pin.grantState!=="prepared")return null;
  const row=await tx.get<OffInstallReservation>(offInstallKey(a.pending.binding.registrationId,prior.pin));
  if(!row||row.version!==1||(row.state!=="submitted"&&row.state!=="installed-off")||
    row.registrationId!==a.pending.binding.registrationId||row.consentOperationId!==prior.consent.operationId||
    row.consentRevision!==prior.consent.revision)return null;
  const intent=readVm2OffInstallIntent(row.intent),digest=row.intentSha256;
  if(!intent||row.operationId!==intent.operationId||await vm2OffInstallIntentSha256(intent)!==digest||
    !sameArtifact(intent.artifact,prior.pin.artifact)||intent.candidateKey!==prior.pin.candidateKey||
    intent.grantSha256!==prior.pin.installGrantSha256||intent.priorIntentSha256!==prior.pin.priorBootIntentSha256||
    intent.priorGeneration!==prior.pin.priorGeneration||!a.quiescent())return null;
  if(row.state==="submitted"){
    if(!await readClaimedNativeOffInstall(tx,a,intent,digest))return null;
  }else if(!await confirmedNativeOffInstall(tx,prior.pin,a.pending.binding.registrationId)||
    !await currentOffInstall(tx,a,intent,digest,false))return null;
  return a.quiescent()?{state:row.state,intent,intentSha256:digest}:null;
}

/** Only authenticated broker relay result, after physical root installer
 * readback. Permit expiry is not a license to repeat an already begun install. */
export async function recordNativeOffInstallResult(tx:AccountStorage,a:InstallAuthority,intent:Vm2OffInstallIntent,digest:string,result:unknown):Promise<boolean>{
  if(!await readClaimedNativeOffInstall(tx,a,intent,digest))return false;
  const match=await currentOffInstall(tx,a,intent,digest,false);
  if(!match||!exact(result,["version","status","operationId","intentSha256","candidateKey","grantSha256"])||
    result.version!==1||result.status!=="installed-off"||result.operationId!==intent.operationId||result.intentSha256!==digest||
    result.candidateKey!==intent.candidateKey||result.grantSha256!==intent.grantSha256)return false;
  const row=await tx.get<OffInstallReservation>(match.key);
  if(!row||row.state!=="submitted"||row.operationId!==intent.operationId||row.intentSha256!==digest||
    row.registrationId!==a.pending.binding.registrationId||JSON.stringify(row.intent)!==JSON.stringify(intent)||!a.quiescent())return false;
  await tx.put(match.key,{...row,state:"installed-off",observedAtMs:Date.now()});
  if(!a.quiescent()||!a.policy.nativeProvider?.stillConfigured()||!a.policy.deploymentIngress?.stillConfigured()||Date.now()>=intent.expiresAtMs+240_000)
    throw new Error("native_off_install_result_drift");
  return true;
}

/** Call only in the exact protected relay completion transaction. The expectation
 * comes from the previously claimed one-use read-only request, verified current
 * deployment and existing independent VM1 signed package/install-grant pipeline.
 * A broker-echoed artifact is never allowed to supply that expected evidence. */
export async function prepareNativeProviderReleaseTransition(tx:AccountStorage,policy:BrowserOnlyInitialEnrollmentPolicy,
  pending:PendingBrowserOnlyEnrollment,expected:ReleaseTransitionExpectation,witness:unknown,quiescent:()=>boolean):Promise<boolean>{
  const n=policy.nativeProvider,artifact=n?.approvedArtifact,grant=n?.installGrantSha256,now=Date.now();
  if(!n||!artifact||!grant||!quiescent()||!uuid.test(expected.nonce)||!positive(expected.issuedAtMs)||!positive(expected.expiresAtMs)||
    expected.expiresAtMs-expected.issuedAtMs>60_000||now<expected.issuedAtMs||now>=expected.expiresAtMs||
    !exact(witness,["version","kind","nonce","priorIntentSha256","priorGeneration","binding","artifact","grantSha256","settledSha256","observedAtMs"])||
    witness.version!==1||witness.kind!=="installed-release-off"||witness.nonce!==expected.nonce||
    witness.priorIntentSha256!==expected.priorIntentSha256||witness.grantSha256!==grant||
    !sameArtifact(witness.artifact,artifact)||!positive(witness.observedAtMs)||
    witness.observedAtMs<expected.issuedAtMs||witness.observedAtMs>now||
    typeof witness.settledSha256!=="string"||!/^[a-f0-9]{64}$/u.test(witness.settledSha256))return false;
  const previous=readVm2AnyLaunchIntent(expected.priorIntent),b=readVm2LaunchBootBinding(witness.binding);
  if(previous?.version!==2||await vm2LaunchIntentSha256(previous)!==expected.priorIntentSha256||
    !b||!same(b,expected.expectedBoot.binding)||expected.expectedBoot.version!==2||expected.expectedBoot.enabled!==true||
    b.sourceCommit!==n.sourceCommit||b.archiveSha256!==n.archiveSha256)return false;
  const consent=await readCurrentNativeBrowserProviderConsent(tx,policy,pending);
  if(!consent)return false;
  const prior=readHistoricalAuthority(await tx.get(nativeBrowserProviderAuthorityKey(pending.binding.registrationId)),consent);
  if(!prior||prior.bootOperationId!==previous.operationId||prior.bootIntentSha256!==expected.priorIntentSha256||
    witness.priorGeneration!==prior.connectionGeneration||previous.priorGeneration+1!==prior.connectionGeneration||
    previous.binding.sourceCommit!==prior.sourceCommit||previous.binding.archiveSha256!==prior.archiveSha256)return false;
  // No younger authenticated challenge may have advanced the browser generation
  // while the official OFF placement was being reconciled.
  const id=pending.binding.registrationId;
  const [ledger,terminal]=await Promise.all([tx.get<Record<string,unknown>>(browserOnlyChallengeRequestLedgerKey(id)),
    tx.get<Record<string,unknown>>(browserOnlyAuthenticatedProofChallengeKey(id))]);
  if(ledger?.currentGeneration!==prior.connectionGeneration||ledger.currentAttemptId!==prior.attemptId||
    terminal?.state!=="bound-inactive"||terminal.connectionGeneration!==prior.connectionGeneration||
    terminal.attemptId!==prior.attemptId||terminal.browserEpoch!==prior.browserEpoch)return false;
  const drift=["sourceCommit","archiveSha256","launcherSha256","unitSha256"];
  if(Object.keys(b).some(k=>!drift.includes(k)&&b[k as keyof typeof b]!==previous.binding[k as keyof typeof b]))return false;
  const pin=await tx.get(preinstallGrantKey(id,artifact));
  if(!matchesPreinstallGrant(pin,consent,prior,artifact,grant,b)||pin.nonce===expected.nonce||
    pin.observedAtMs>witness.observedAtMs||pin.catalogContractRevision!==n.catalogContractRevision||!quiescent()||
    (pin.grantState==="prepared"&&!await confirmedNativeOffInstall(tx,pin,id)))return false;
  const expectedRecord={schemaVersion:1,sourceCommit:n.sourceCommit,archiveLength:artifact.archiveLength,archiveSha256:n.archiveSha256};
  const settledDigest=[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(expectedRecord))))].map(x=>x.toString(16).padStart(2,"0")).join("");
  if(witness.settledSha256!==settledDigest)return false;
  const row:NativeReleasePlacement={version:1,state:"verified-off-placement",nonce:expected.nonce,priorBootIntentSha256:prior.bootIntentSha256,
    priorGeneration:prior.connectionGeneration,consentOperationId:consent.operationId,consentRevision:consent.revision,
    priorSourceCommit:prior.sourceCommit,priorArchiveSha256:prior.archiveSha256,binding:b,artifact,
    installGrantSha256:grant,settledSha256:settledDigest,catalogContractRevision:n.catalogContractRevision,observedAtMs:witness.observedAtMs};
  if(!currentReleasePlacement(row,policy,consent,prior)||!quiescent()||!n.stillConfigured()||!policy.deploymentIngress?.stillConfigured()||
    Date.now()>=expected.expiresAtMs)return false;
  const key=placementKey(pending.binding.registrationId,artifact);
  if(await tx.get(key)!==undefined)return false; // no replay, overwrite, or old grant revival
  await tx.put(key,row);
  if(!quiescent()||!n.stillConfigured()||!policy.deploymentIngress?.stillConfigured()||Date.now()>=expected.expiresAtMs)
    throw new Error("native_release_transition_expired");
  return true;
}

export type AcquireAuthority=Readonly<{policy:BrowserOnlyInitialEnrollmentPolicy;pending:PendingBrowserOnlyEnrollment;quiescent:()=>boolean;
  verifyPriorOff:(tx:Pick<AccountStorage,"get">,plan:Vm2OffAcquirePlan)=>Promise<boolean>}>;
type AcquireReservation=Readonly<{version:1;state:"reserved"|"submitted"|"candidate-verified-off";plan:Vm2OffAcquirePlan;planSha256:string;
  registrationId:string;consentOperationId:string;consentRevision:number;producerRunId:string;producerOperationId:string;producerJtiSha256:string;
  candidate:string|null}>;
const acquireKey=(id:string,p:Vm2OffAcquirePlan)=>"account:vm2-native-off-acquire:v1:"+id+":"+p.artifact.sourceCommit+":"+p.artifact.archiveSha256;
const acquisitionNonceKey=(nonce:string)=>"account:vm2-native-off-acquire-nonce:v1:"+nonce;
const acquisitionJtiKey=(digest:string)=>"account:vm2-native-off-acquire-jti:v1:"+digest;
async function currentAcquire(tx:Pick<AccountStorage,"get">,a:AcquireAuthority,plan:Vm2OffAcquirePlan,digest:string,live:boolean){
  if(!a.quiescent()||!a.policy.nativeProvider?.stillConfigured()||!a.policy.deploymentIngress?.stillConfigured()||
    (live&&(Date.now()<plan.issuedAtMs||Date.now()>=plan.expiresAtMs))||await vm2OffAcquirePlanSha256(plan)!==digest)return null;
  const c=await readCurrentNativeBrowserProviderConsent(tx,a.policy,a.pending),prior=await readNativeBrowserProviderAuthority(tx,a.policy,a.pending);
  if(!c||!prior||plan.policyRevision!==a.policy.nativeProvider.revision||plan.priorIntent.policyRevision!==plan.policyRevision||
    prior.bootOperationId!==plan.priorIntent.operationId||prior.bootIntentSha256!==plan.priorIntentSha256||
    prior.connectionGeneration!==plan.priorGeneration||plan.priorIntent.binding.sourceCommit!==prior.sourceCommit||
    plan.priorIntent.binding.archiveSha256!==prior.archiveSha256||!await a.verifyPriorOff(tx,plan)||!a.quiescent())return null;
  const id=a.pending.binding.registrationId;
  const [ledger,terminal]=await Promise.all([tx.get<Record<string,unknown>>(browserOnlyChallengeRequestLedgerKey(id)),
    tx.get<Record<string,unknown>>(browserOnlyAuthenticatedProofChallengeKey(id))]);
  if(ledger?.currentGeneration!==prior.connectionGeneration||ledger.currentAttemptId!==prior.attemptId||
    terminal?.state!=="bound-inactive"||terminal.connectionGeneration!==prior.connectionGeneration||
    terminal.attemptId!==prior.attemptId||terminal.browserEpoch!==prior.browserEpoch)return null;
  return {c,prior,key:acquireKey(id,plan)};
}
function exactAcquireRow(row:AcquireReservation|undefined,a:AcquireAuthority,plan:Vm2OffAcquirePlan,digest:string,consent:NativeBrowserProviderConsent):row is AcquireReservation{
  return !!row&&row.version===1&&row.registrationId===a.pending.binding.registrationId&&row.consentOperationId===consent.operationId&&
    row.consentRevision===consent.revision&&row.planSha256===digest&&JSON.stringify(row.plan)===JSON.stringify(plan);
}
/** Acquisition-only OIDC authenticated protected producer; no install permission.
 * Only hashes and canonical plan enter storage, never presigned URL or token. */
export async function reserveNativeOffAcquire(tx:AccountStorage,a:AcquireAuthority,auth:NativeArtifactAcquireAuthorization,raw:unknown,digest:string):Promise<boolean>{
  if(!isVerifiedNativeArtifactAcquireAuthorization(auth)||Date.now()>=auth.authorization.expiresAtMs)return false;
  const plan=readVm2OffAcquirePlan(raw),r=auth.request;
  if(!plan||plan.operationId!==r.nonce||!sameArtifact(plan.artifact,r.approvedArtifact)||
    plan.catalogContractRevision!==r.catalogContractRevision||plan.zipLength!==r.zipLength||plan.zipSha256!==r.zipSha256||plan.urlSha256!==r.urlSha256||
    plan.issuedAtMs<r.issuedAtMs||plan.expiresAtMs>auth.authorization.expiresAtMs)return false;
  const match=await currentAcquire(tx,a,plan,digest,true);
  if(!match)return false;
  const jtiSha=[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(auth.authorization.jti)))].map(x=>x.toString(16).padStart(2,"0")).join("");
  if(await tx.get(match.key)!==undefined||await tx.get(acquisitionNonceKey(plan.operationId))!==undefined||
    await tx.get(acquisitionJtiKey(jtiSha))!==undefined||!a.quiescent())return false;
  const row:AcquireReservation={version:1,state:"reserved",plan,planSha256:digest,registrationId:a.pending.binding.registrationId,
    consentOperationId:match.c.operationId,consentRevision:match.c.revision,producerRunId:r.stageRunId,
    producerOperationId:r.stageOperationId,producerJtiSha256:jtiSha,candidate:null};
  await tx.put(match.key,row);
  await tx.put(acquisitionNonceKey(plan.operationId),{version:1,planSha256:digest});
  await tx.put(acquisitionJtiKey(jtiSha),{version:1,planSha256:digest});
  if(!await currentAcquire(tx,a,plan,digest,true))throw new Error("native_acquisition_authority_drift");
  return true;
}
export async function readReservedNativeOffAcquire(tx:Pick<AccountStorage,"get">,a:AcquireAuthority,plan:Vm2OffAcquirePlan,digest:string):Promise<boolean>{
  const m=await currentAcquire(tx,a,plan,digest,true);if(!m)return false;
  const row=await tx.get<AcquireReservation>(m.key);
  return exactAcquireRow(row,a,plan,digest,m.c)&&row.state==="reserved"&&row.candidate===null;
}
export async function claimNativeOffAcquireDispatch(tx:AccountStorage,a:AcquireAuthority,plan:Vm2OffAcquirePlan,digest:string):Promise<boolean>{
  if(!await readReservedNativeOffAcquire(tx,a,plan,digest))return false;
  const m=await currentAcquire(tx,a,plan,digest,true);if(!m)return false;
  const row=await tx.get<AcquireReservation>(m.key);
  if(!row||row.state!=="reserved")return false;
  await tx.put(m.key,{...row,state:"submitted"});
  if(!await currentAcquire(tx,a,plan,digest,true))throw new Error("native_acquisition_claim_drift");
  return true;
}
export async function readClaimedNativeOffAcquire(tx:Pick<AccountStorage,"get">,a:AcquireAuthority,plan:Vm2OffAcquirePlan,digest:string):Promise<boolean>{
  const m=await currentAcquire(tx,a,plan,digest,true);if(!m)return false;
  const row=await tx.get<AcquireReservation>(m.key);
  return exactAcquireRow(row,a,plan,digest,m.c)&&row.state==="submitted"&&row.candidate===null;
}
export async function recordNativeOffAcquireResult(tx:AccountStorage,a:AcquireAuthority,plan:Vm2OffAcquirePlan,digest:string,result:unknown):Promise<boolean>{
  if(!await readClaimedNativeOffAcquire(tx,a,plan,digest)||!exact(result,["version","status","operationId","planSha256","artifact","catalogContractRevision","candidate"])||
    result.version!==1||result.status!=="candidate-verified-off"||result.operationId!==plan.operationId||result.planSha256!==digest||
    !sameArtifact(result.artifact,plan.artifact)||result.catalogContractRevision!==plan.catalogContractRevision||result.candidate!=="candidate-"+plan.artifact.sourceCommit+"-"+plan.artifact.archiveSha256.slice(0,16))return false;
  const m=await currentAcquire(tx,a,plan,digest,true);if(!m)return false;
  const row=await tx.get<AcquireReservation>(m.key);
  if(!row||row.state!=="submitted")return false;
  await tx.put(m.key,{...row,state:"candidate-verified-off",candidate:result.candidate});
  if(!await currentAcquire(tx,a,plan,digest,true))throw new Error("native_acquisition_result_drift");
  return true;
}
export async function readNativeOffAcquireCandidate(tx:Pick<AccountStorage,"get">,a:AcquireAuthority,plan:Vm2OffAcquirePlan,digest:string){
  const m=await currentAcquire(tx,a,plan,digest,false);if(!m)return null;
  const row=await tx.get<AcquireReservation>(m.key);
  return exactAcquireRow(row,a,plan,digest,m.c)&&row.state==="candidate-verified-off"&&row.candidate!==null?
    Object.freeze({artifact:row.plan.artifact,catalogContractRevision:row.plan.catalogContractRevision,candidate:row.candidate,planSha256:row.planSha256}):null;
}
