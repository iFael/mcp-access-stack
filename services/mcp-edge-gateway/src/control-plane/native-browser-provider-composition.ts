import { vm2LaunchDiagnostic, type Vm2LaunchDiagnosticStage } from "./vm2-launch-diagnostics.js";
import { readVm2LaunchBootAuthority, readVm2RecoveryLaunchIntent, type Vm2LaunchBootAuthority, type Vm2LaunchBootIntent, type Vm2NativeLaunchIntent,vm2RecoveryLaunchIntentSha256,vm2FailedBeforePeerTerminalSha256 } from
  "@vs-code-gpt/shared/browser-only-launch-contract";
import type { AuthenticatedEdgePrincipal } from "@mcp-access-stack/edge-protocol";
import type { AccountStorage } from "./account-store.js";
import type { BrowserOnlyNativeProviderPort } from "./browser-only-connector.js";
import { nativeRecoveryOpenBlocker, type NativeOpenReport, type NativePeerStage } from "./browser-native-provider.js";
import { BrowserOnlyLaunchRelay, type LaunchRelayReleaseQuery } from "./browser-only-launch-relay.js";
import { createNativeOffInstallController, type NativeOffInstallApprovedSource } from "./native-off-install-controller.js";
import { signVm2OffInstallThroughBinding, signVm2OffAcquireThroughBinding,
  signVm2OffPrepareThroughBinding,signVm2RecoveryLaunchThroughBinding } from "./vm2-launch-authority-protocol.js";
import { createNativeOffAcquireController } from "./native-off-acquire-controller.js";
import { readNativeSignerRotation } from "./native-signer-rotation.js";
import type { NativeSignerRotationRequest,Vm2RecoverySignerPlacementRequest } from "./vm2-launch-authority-protocol.js";
import { readNativeRotationReceiptOnce } from "./native-browser-rotation-authority.js";
import {isVerifiedNativeRecoveryMetadataAuthorization,type NativeRecoveryMetadataAuthorization,type NativeRotationReceiptAuthorization,type NativeRotationReceiptRequest,type NativeArtifactAcquireAuthorization} from "./native-browser-rotation-receipt.js";
import {
  cancelVm2NativeLaunchBeforeDispatch, markVm2LaunchUnconfirmed, readVm2LaunchSlotCursorInTransaction,
  readCurrentVm2NativeOffIntentInTransaction,
  readVm2NativeAnyBootWitnessInTransaction, recordVm2NativeAnyLaunchReceipt, recordVm2NativeAnyPeerReadyInTransaction,
  reserveVm2NativeLaunch, reserveVm2RecoveryLaunch,recordVm2RecoveryLaunchReceipt,readVm2FailedLaunchSnapshot,
  reconcileVm2FailedBeforePeer, verifyRecoveryGenesisBinding,recordVm2RecoveryPlacement,readCurrentVm2RecoveryReservation, type VerifyNativeLaunchReleasePlacement, type Vm2LaunchStorage,
} from "./browser-only-launch-intent.js";
import { launchVm2AndOpenOnce, matchesVm2HostOff, sameVm2LaunchBinding, signVm2LaunchThroughBinding,
  type Vm2LaunchOffSelector } from "./browser-only-launch-orchestration.js";
import type { BrowserOnlyAttachDiagnostic } from "./browser-only-attach-diagnostic.js";
import { type BrowserOnlyInitialProofChallenge, readCurrentObservedBrowserOnlyEnrollment, readBrowserOnlyLaunchProofCursor,readHistoricalVm2RecoveryEnrollment,readVm2FailedProofCursor } from
  "./browser-only-pending-enrollment.js";
import { readVerifiedRecoveryPlacementContext,verifiedRecoveryPlacementApproval,matchesVm2RecoveryPlacementWitness,verifyFailedRecoveryPlacementLineage } from "./native-recovery-placement.js";
import { readFirstAdmissionRecoveryGrant,reserveFirstAdmissionRecoveryGrant,readReservedFirstAdmissionRecoveryGrant,firstAdmissionRecoveryGrantSha256 } from "./browser-only-first-admission-recovery-consent.js";
import type { TimelyBrowserOnlyBinding } from "./browser-only-proof-verifier.js";
import {
  acknowledgeNativeBrowserProviderPeer, readCurrentNativeBrowserProviderConsent, readNativeBrowserProviderAuthority,
  readNativeLaunchAuthority, readNativeProviderReleasePlacement, renewNativeBrowserProviderPeer,
  readNativeRotationPreinstallAuthorization,
} from "./native-browser-provider-authority.js";
import { readBrowserOnlyNativeEnrollmentPolicy, type EdgeControlPlaneEnv } from "./runtime.js";

type Storage = AccountStorage & Vm2LaunchStorage;
type Verify = Parameters<BrowserOnlyNativeProviderPort["start"]>[4];
type Configuration = EdgeControlPlaneEnv & {
  MCP_VM2_LAUNCH_RELAY_ENABLED?: string;
  MCP_VM2_NATIVE_RECOVERY_ENABLED?: string;
  MCP_VM2_HOST_LAUNCH_POLICY?: string;
  MCP_VM2_OFF_INSTALL_AUTOMATION_ENABLED?: string;
  MCP_VM2_NATIVE_ARTIFACT_ACQUIRE_ENABLED?: string;
  MCP_VM2_LAUNCH_SIGNER_TOKEN?: string;
  MCP_VM2_LAUNCH_SIGNER?: {fetch(input: string, init: RequestInit): Promise<Response>};
};
type Attempt = {
  id: string;
  runtimeId: string;
  signal: AbortSignal;
  principal: AuthenticatedEdgePrincipal;
  verify: Verify;
  intent?: Vm2NativeLaunchIntent;
  intentSha256?: string;
  checkOff?: (tx: Pick<AccountStorage, "get">) => Promise<boolean>;
  submitted: boolean;
  hostClaimed: boolean;
  trace?: {
    attemptId?: string;
    progress?: BrowserOnlyAttachDiagnostic["progress"];
    observed?: TimelyBrowserOnlyBinding;
    stage?: NativePeerStage;
  };
};

function same(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b); }
function cooldown(until: number, signal: AbortSignal): Promise<boolean> {
  const ms = until - Date.now();
  if (signal.aborted || !Number.isSafeInteger(ms) || ms > 60_000) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise(resolve => {
    const stop = () => finish(false);
    const timer = setTimeout(() => finish(!signal.aborted && Date.now() >= until), ms);
    function finish(ok: boolean) {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      resolve(ok);
    }
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
}

/** Concrete private provider port. It uses the existing B connection,
 * independently pinned boot signer/relay and native opener, not a new public
 * route or a caller-provided host capability. */
export function createNativeBrowserProviderComposition(storage: Storage, env: Configuration,
  relay: BrowserOnlyLaunchRelay, catalogRevision: () => string | null, quiescent:()=>boolean=()=>false) {
  let active: Attempt | undefined;
  let recoveryObservation=false;
  let failedObservationAttempted:{digest:string;attempts:number;nextAt:number}|undefined;
  let placementObservationAttempted:{digest:string;attempts:number;nextAt:number}|undefined;
  let reportedFailedRecovery:string|undefined;
  // At most one retry, only of the authenticated readback, after the old
  // job's 30s window and 5s retention. Never retry launch submission.
  const readbackAttempt=(prior:typeof failedObservationAttempted,digest:string)=>!prior||prior.digest!==digest?
    {digest,attempts:1,nextAt:Date.now()+35_000}:prior.attempts<2&&Date.now()>=prior.nextAt?
    {digest,attempts:prior.attempts+1,nextAt:Date.now()+35_000}:null;
  let rotation: NativeRotationReceiptAuthorization | NativeRecoveryMetadataAuthorization | undefined;
  let observation: Readonly<{ request: NativeRotationReceiptRequest; query: LaunchRelayReleaseQuery;
    expiresAtMs: number; current(): boolean }> | undefined;
  const policyNow = () => readBrowserOnlyNativeEnrollmentPolicy(env);
  const expectedBoot = (): Vm2LaunchBootAuthority | null => {
    const raw = env.MCP_VM2_HOST_LAUNCH_POLICY;
    if (env.MCP_EDGE_ENABLED !== "true" || env.MCP_VM2_LAUNCH_RELAY_ENABLED !== "true" ||
        !env.MCP_VM2_LAUNCH_SIGNER || !raw || raw.length > 8192) return null;
    try { return readVm2LaunchBootAuthority(JSON.parse(raw)); } catch { return null; }
  };
  const activeCatalogRevision = () => {
    const policy = policyNow();
    const expected = policy?.nativeProvider?.catalogContractRevision;
    return expected && expected === catalogRevision() ? expected : null;
  };
  const offInstall = createNativeOffInstallController(storage, relay, policyNow,
    (body,signal) => signVm2OffInstallThroughBinding(env.MCP_VM2_LAUNCH_SIGNER,env.MCP_VM2_LAUNCH_SIGNER_TOKEN,body,signal),
    () => env.MCP_VM2_OFF_INSTALL_AUTOMATION_ENABLED === "true" && !!expectedBoot() && activeCatalogRevision() !== null,
    (body,signal) => signVm2OffPrepareThroughBinding(env.MCP_VM2_LAUNCH_SIGNER,env.MCP_VM2_LAUNCH_SIGNER_TOKEN,body,signal));
  const acquire = createNativeOffAcquireController(storage,relay,policyNow,
    () => env.MCP_VM2_NATIVE_ARTIFACT_ACQUIRE_ENABLED === "true" && !!expectedBoot() && activeCatalogRevision() !== null,
    offInstall.ensureNativeOffPredecessor, offInstall.allowsAcquisition,
    (body,signal) => signVm2OffAcquireThroughBinding(env.MCP_VM2_LAUNCH_SIGNER,env.MCP_VM2_LAUNCH_SIGNER_TOKEN,body,signal));
  const ownsAttempt = (a: Attempt, bounded?: AbortSignal) => active === a && !a.signal.aborted && !bounded?.aborted &&
    !offInstall.isActive() && !acquire.isActive() &&
    (!a.intent || Date.now() < a.intent.expiresAtMs && (a.intent.version!==3||env.MCP_VM2_NATIVE_RECOVERY_ENABLED==="true")) && activeCatalogRevision() !== null;

  const recoveryEnabled=()=>env.MCP_VM2_NATIVE_RECOVERY_ENABLED==="true"&&quiescent();
  async function actorFacts(tx: Pick<AccountStorage, "get">, runtimeId: string, principal: AuthenticatedEdgePrincipal,
    verify: Verify, report?: NativeOpenReport) {
    const policy = policyNow(), boot = expectedBoot(), revision = activeCatalogRevision();
    report?.("boot-policy");
    if (!policy?.nativeProvider || !boot || !revision || principal.ownerScope !== "owner" ||
        principal.userId !== policy.slot.ownerUserId || runtimeId !== policy.slot.runtimeId ||
        boot.binding.runtimeId !== runtimeId || Date.now() < boot.notBeforeMs) return null;
    const failed=recoveryEnabled()?await readVm2FailedLaunchSnapshot(tx):null;
    const reservedRecovery=recoveryEnabled()?await readCurrentVm2RecoveryReservation(tx):null;
    const current=reservedRecovery&&(reservedRecovery.phase==="reserved"||reservedRecovery.phase==="host-claimed")?reservedRecovery:null;
    const recovery=failed?.terminal??current?.terminal??null;
    const enrollment = await (failed||current?readHistoricalVm2RecoveryEnrollment(tx,policy):readCurrentObservedBrowserOnlyEnrollment(tx,policy));
    if (!enrollment) {
      report?.(env.MCP_VM2_NATIVE_RECOVERY_ENABLED==="true"&&!quiescent() ? "quiescence" : "enrollment");
      return null;
    }
    report?.("consent");
    const consent = await readCurrentNativeBrowserProviderConsent(tx, policy, enrollment);
    if (!consent || consent.observedAtMs === null || consent.observedAtMs !== boot.notBeforeMs) return null;
    report?.("oauth");
    const actor = await verify(tx, { ...consent.facts, notBeforeMs: consent.observedAtMs });
    if (!actor || actor.subject !== principal.subject || actor.ownerUserId !== principal.userId ||
        actor.clientId !== boot.binding.mcpClientId || Date.now() >= actor.expiresAtMs) return null;
    report?.("boot-policy");
    const durable = await readNativeBrowserProviderAuthority(tx, policy, enrollment);
    const placement = durable ? null : await readNativeProviderReleasePlacement(tx, policy, enrollment);
    // An official observed OFF placement authorizes a replacement boot under
    // the same owner approval, not a live lease or a reset of the journal.
    if (placement && !sameVm2LaunchBinding(boot.binding, placement.binding)) return null;
    if (!failed&&!current&&!await offInstall.allowsNativeBoot(tx,boot.binding.sourceCommit,boot.binding.archiveSha256,!!(durable||placement)) ||
        !failed&&!current&&!await acquire.allowsNativeBoot(tx,boot.binding.sourceCommit,boot.binding.archiveSha256,!!(durable||placement))) return null;
    const context=recovery?await readVerifiedRecoveryPlacementContext(tx,policy,recovery,boot.binding):null;
    const grant=context&&await readFirstAdmissionRecoveryGrant(tx,policy,enrollment,context);
    const expiresAtMs = failed||current ? Math.min(actor.expiresAtMs,grant?.expiresAtMs??actor.expiresAtMs):
      durable || placement ? actor.expiresAtMs : Math.min(actor.expiresAtMs, Date.parse(policy.expiresAt));
    if (!Number.isSafeInteger(expiresAtMs) || Date.now() >= expiresAtMs) {
      report?.("launch-deadline");
      return null;
    }
    if (!same(boot, expectedBoot()) || activeCatalogRevision() !== revision) return null;
    return { policy, boot, expiresAtMs, revision, placement,failed,current,context,grant,enrollment };
  }
  const readLaunchAuthority = async (tx: Pick<AccountStorage,"get">, intent: Vm2NativeLaunchIntent,
    report?: NativeOpenReport) => {
    const a = active;
    if (!a || !ownsAttempt(a) || !same(a.intent, intent)) return null;
    const facts = await actorFacts(tx, a.runtimeId, a.principal, a.verify);
    if(intent.version===3){
      // Once dispatch starts, a legitimate attach may be in progress; the
      // original exact grant is still required rather than a quiescence claim.
      const policy=policyNow(),boot=expectedBoot();
      if(!policy||!boot||env.MCP_VM2_NATIVE_RECOVERY_ENABLED!=="true"||!ownsAttempt(a))return null;
      const e=await readHistoricalVm2RecoveryEnrollment(tx,policy);
      if(!e){report?.("enrollment");return null;}
      const consent=await readCurrentNativeBrowserProviderConsent(tx,policy,e);
      if(!consent?.observedAtMs){report?.("consent");return null;}
      const actor=await a.verify(tx,{...consent.facts,notBeforeMs:consent.observedAtMs});
      if(!actor||actor.subject!==a.principal.subject||actor.ownerUserId!==a.principal.userId||
        actor.clientId!==intent.binding.mcpClientId||actor.expiresAtMs<intent.expiresAtMs){report?.("oauth");return null;}
      return readNativeLaunchAuthority(tx,policy,intent,boot,!a.intentSha256,report);
    }
    return facts && intent.expiresAtMs <= facts.expiresAtMs && ownsAttempt(a)
      ? readNativeLaunchAuthority(tx, facts.policy, intent, facts.boot) : null;
  };
  const renew: BrowserOnlyNativeProviderPort["renew"] = async (tx, observed) => {
    const policy = policyNow(), revision = activeCatalogRevision();
    return !!policy && !!revision && await renewNativeBrowserProviderPeer(tx, policy, observed, revision) &&
      activeCatalogRevision() === revision;
  };

  // The POST is authenticated by the issuer and the GET by the ingress
  // gate. Correlate only inside the exact, submitted owner recovery.
  const peerTrace = {
    issued(challenge: BrowserOnlyInitialProofChallenge) {
      const a = active, intent = a?.intent, trace = a?.trace;
      if (!a || !trace || trace.attemptId || !a.submitted || intent?.version !== 3 || a.signal.aborted) return;
      const pin = intent.binding;
      if (challenge.runtimeId === pin.runtimeId && challenge.ownerUserId === pin.ownerUserId &&
          challenge.registrationId === pin.registrationId && challenge.slotRevision === pin.slotRevision &&
          challenge.keyFingerprint === pin.keyFingerprint && challenge.connectionGeneration === intent.priorGeneration + 1 &&
          challenge.issuedAtMs >= intent.issuedAtMs && challenge.issuedAtMs < intent.expiresAtMs)
        trace.attemptId = challenge.attemptId;
    },
    attaching(attemptId: string, progress: BrowserOnlyAttachDiagnostic["progress"]) {
      const trace = active?.trace;
      if (trace && trace.attemptId === attemptId && !trace.progress && progress.last === "credential")
        trace.progress = progress;
    },
  };

  const port: BrowserOnlyNativeProviderPort = {
    catalogContractRevision: activeCatalogRevision,
    // Local to this recovery call. A socket accepted by the DO does not prove
    // that the host received the upgrade or published its native scope.
    observePeer(observed, stage) {
      const a = active, intent = a?.intent, trace = a?.trace;
      if (!a || !trace || intent?.version !== 3 || !a.submitted || !ownsAttempt(a)) return;
      if (stage === "peer-socket-accepted") {
        const b = observed.binding;
        if (trace.observed || trace.attemptId !== b.attemptId || b.connectionGeneration !== intent.priorGeneration + 1) return;
        trace.observed = observed;
      }
      if (trace.observed === observed) trace.stage = stage;
    },
    renew,
    readLaunchAuthority,
    async authenticate(tx, observed, principal, verify) {
      return await renew(tx, observed) && await actorFacts(tx, observed.binding.runtimeId, principal, verify) !== null;
    },
    async canStart(runtimeId, principal, verify, report) {
      if (active || recoveryObservation || rotation || offInstall.isActive() || acquire.isActive()) {
        report?.(recoveryObservation ? "recovery-observation-active" : "provider-busy");
        return false;
      }
      try {
        const facts=await storage.transaction(tx => actorFacts(tx, runtimeId, principal, verify, report));
        if (!facts) return false;
        const blocker=nativeRecoveryOpenBlocker(facts);
        if (!blocker) return true;
        report?.(blocker);
        return false;
      }
      catch { report?.("provider-storage"); return false; }
    },
    async confirmLaunchReservation(tx, intent, digest) {
      const a = active;
      return !!a && ownsAttempt(a) && same(a.intent, intent) && a.intentSha256 === digest &&
        !a.hostClaimed && !!a.checkOff && await a.checkOff(tx) && ownsAttempt(a);
    },
    async acknowledgePeer(tx, observed) {
      const a = active, intent = a?.intent, digest = a?.intentSha256, b = observed.binding;
      if (!a || !intent || !digest || !ownsAttempt(a) || !a.submitted ||
          b.runtimeId !== intent.binding.runtimeId || b.ownerUserId !== intent.binding.ownerUserId ||
          b.registrationId !== intent.binding.registrationId || b.slotRevision !== intent.binding.slotRevision ||
          b.keyFingerprint !== intent.binding.keyFingerprint || b.connectionGeneration !== intent.priorGeneration + 1 ||
          b.issuedAtMs < intent.issuedAtMs || !await readLaunchAuthority(tx, intent)) return "denied";
      if (!a.hostClaimed) return "await-host-claim";
      const observedAtMs = Date.now(), leaseExpiresAtMs = Math.min(intent.expiresAtMs, b.reservedUntilMs);
      if (!ownsAttempt(a) || observedAtMs >= leaseExpiresAtMs) return "denied";
      const witness = await recordVm2NativeAnyPeerReadyInTransaction(tx, { version: 1, kind: "peer-ready", operationId: intent.operationId,
        intentSha256: digest, observedAtMs, leaseExpiresAtMs, attemptId: b.attemptId,
        browserEpoch: b.browserEpoch, connectionGeneration: b.connectionGeneration }, {
        readAuthority: readLaunchAuthority,
        verifyReceipt: async (_tx, pinned, receipt) => ownsAttempt(a) && same(pinned, intent) &&
          receipt.kind === "peer-ready" && receipt.attemptId === b.attemptId && receipt.browserEpoch === b.browserEpoch,
      });
      if (!witness) return "denied";
      const policy = policyNow();
      if (!policy || !ownsAttempt(a) || !await acknowledgeNativeBrowserProviderPeer(tx, policy, observed, witness) || !ownsAttempt(a))
        throw new Error("Native VM2 proof authority ended before admission");
      return "ready";
    },
    async start(operationId, runtimeId, signal, principal, verify, waitForLeasedPeer, resumeAdmission, report) {
      report?.(signal.aborted ? "launch-deadline" : recoveryObservation ? "recovery-observation-active" : "provider-busy",
        "not-reserved");
      if (active || recoveryObservation || rotation || offInstall.isActive() || acquire.isActive() || signal.aborted) return false;
      const a: Attempt = { id: operationId, runtimeId, signal, principal, verify, submitted: false, hostClaimed: false };
      if (report && principal.ownerScope === "owner") a.trace = {};
      let waitingForPeer = false;
      active = a;
      const verifyReleasePlacement: VerifyNativeLaunchReleasePlacement = async (tx, prior, next) => {
        if (!ownsAttempt(a) || !same(a.intent, next)) return false;
        const facts = await actorFacts(tx, a.runtimeId, a.principal, a.verify);
        const placement = facts?.placement;
        return !!placement && placement.priorBootIntentSha256 === prior.intentSha256 &&
          placement.priorGeneration === prior.off.connectionGeneration &&
          placement.priorGeneration === next.priorGeneration && placement.priorSourceCommit === prior.intent.binding.sourceCommit &&
          placement.priorArchiveSha256 === prior.intent.binding.archiveSha256 &&
          placement.observedAtMs <= next.issuedAtMs && sameVm2LaunchBinding(next.binding, placement.binding) && ownsAttempt(a);
      };
      try {
        const result = await launchVm2AndOpenOnce<boolean, boolean, Vm2NativeLaunchIntent>(signal, {
          reserve: async () => {
            report?.("provider-storage");
            const recoveryFacts=await storage.transaction(tx=>actorFacts(tx,runtimeId,principal,verify,report))
              .catch(error=>{report?.("provider-storage");throw error;});
            const failed=recoveryFacts?.failed;
            if(recoveryFacts&&failed){
              report?.("quiescence");
              if(!recoveryEnabled()||!ownsAttempt(a))return {kind:"denied"};
              let terminal=failed.terminal;
              if(!terminal){
                report?.("recovery-terminal");
                const w=await relay.inspectFailedQuiescent({intent:failed.intent,intentSha256:failed.intentSha256,
                  connectionGeneration:failed.intent.priorGeneration+1},signal);
                terminal=w?await reconcileVm2FailedBeforePeer(storage,failed,w.receipt,{readbackObservedAtMs:w.readbackObservedAtMs,verifyQuiescent:async tx=>{
                  if(!recoveryEnabled()||!ownsAttempt(a))return null;
                  const proof=await readVm2FailedProofCursor(tx,recoveryFacts.policy,w.receipt.connectionGeneration);
                  return proof?.sha256??null;
                }} )??undefined:undefined;
                // First observation is not admission. A separate authenticated
                // owner grant and official placement are required before reserve.
                return {kind:"denied"};
              }
              const fresh=await storage.transaction(tx=>actorFacts(tx,runtimeId,principal,verify,report))
                .catch(error=>{report?.("provider-storage");throw error;});
              if (!fresh) return {kind:"denied"};
              report?.("recovery-terminal");
              if (!same(fresh.failed?.terminal,terminal)) return {kind:"denied"};
              const blocker=nativeRecoveryOpenBlocker(fresh);
              if (blocker) {
                report?.(blocker);
                return {kind:"denied"};
              }
              report?.("reservation-intent");
              const terminalSha256=await vm2FailedBeforePeerTerminalSha256(terminal),now=Date.now();
              if(!terminalSha256)return {kind:"denied"};
              if(now>=fresh.expiresAtMs){report?.("launch-deadline");return {kind:"denied"};}
              // The authority compares the in-memory intent with the ledger's
              // normalized value. Use the same field order and validation.
              const intent=readVm2RecoveryLaunchIntent({version:3,kind:"recovery-relaunch",operationId:a.id,policyRevision:fresh.boot.policyRevision,
                binding:fresh.boot.binding,priorGeneration:terminal.connectionGeneration,predecessor:{kind:"failed-before-peer",operationId:terminal.operationId,
                intentSha256:terminal.intentSha256,hostQuiescentSha256:terminal.hostQuiescentSha256,terminalSha256},
                issuedAtMs:now,expiresAtMs:Math.min(now+60_000,fresh.expiresAtMs)});
              if(!intent)return {kind:"denied"};
              a.intent=intent;
              a.checkOff=async tx=>{
                const r=await readCurrentVm2RecoveryReservation(tx);
                const ctx=r&&await readVerifiedRecoveryPlacementContext(tx,fresh.policy,r.terminal,intent.binding);
                const e=ctx&&await readHistoricalVm2RecoveryEnrollment(tx,fresh.policy);
                const g=e&&ctx&&await readReservedFirstAdmissionRecoveryGrant(tx,fresh.policy,e,ctx,intent.operationId,r.intentSha256);
                const p=await readVm2FailedProofCursor(tx,fresh.policy,terminal.connectionGeneration);
                return !!r&&r.intent.operationId===intent.operationId&&!!g&&recoveryEnabled()&&ownsAttempt(a)&&p?.sha256===terminal.proofCursorSha256;
              };
              const reserved=await reserveVm2RecoveryLaunch(storage,intent,{
                readAuthority:readLaunchAuthority,...(report?{report}:{}),
                verifyAndReserveGrant:async (tx,proposed,t)=>{
                  const p=await readVm2FailedProofCursor(tx,fresh.policy,t.connectionGeneration);
                  const ctx=await readVerifiedRecoveryPlacementContext(tx,fresh.policy,t,proposed.binding);
                  const digest=await vm2RecoveryLaunchIntentSha256(proposed);
                  return !!digest&&!!ctx&&same(ctx,fresh.context)&&p?.sha256===t.proofCursorSha256&&recoveryEnabled()&&ownsAttempt(a)&&
                    await reserveFirstAdmissionRecoveryGrant(tx,fresh.policy,fresh.enrollment,ctx,proposed.operationId,digest,proposed.expiresAtMs);
                }});
              if(reserved.kind==="reserved")a.intentSha256=reserved.intentSha256;
              return reserved;
            }
            const readInitial = () => storage.transaction(async tx => {
              const facts = await actorFacts(tx, runtimeId, principal, verify, report);
              if (!facts || !ownsAttempt(a)) return null;
              report?.("enrollment");
              const proof = await readBrowserOnlyLaunchProofCursor(tx, facts.policy);
              const cursor = await readVm2LaunchSlotCursorInTransaction(tx);
              if (!proof) return null;
              if (proof.connectionGeneration === 0 && cursor.kind === "empty") {
                return { facts, proof, selector: null as Vm2LaunchOffSelector, recordOff: false };
              }
              if (proof.connectionGeneration === 0 || cursor.kind !== "observed" ||
                  !["peer-ready", "slot-off"].includes(cursor.state.phase)) {
                if (facts.current) report?.("provider-busy");
                return null;
              }
              const selector: Vm2LaunchOffSelector = { operationId: cursor.state.operationId,
                intentSha256: cursor.state.intentSha256, connectionGeneration: proof.connectionGeneration };
              return { facts, proof, selector, recordOff: cursor.state.phase === "peer-ready" };
            });
            let prior = await readInitial();
            if (!prior || !ownsAttempt(a)) {
              vm2LaunchDiagnostic("boot-owner-or-proof-denied");
              return { kind: "denied" };
            }
            if (Date.now() < prior.proof.challengeExpiresAtMs) {
              if (prior.proof.challengeExpiresAtMs >= prior.facts.expiresAtMs ||
                  !await cooldown(prior.proof.challengeExpiresAtMs, signal)) {
                if (prior.selector === null) vm2LaunchDiagnostic("boot-cooldown-denied");
                return { kind: "denied" };
              }
              const reread = await readInitial();
              if (!reread || !same(prior.proof, reread.proof) || !same(prior.selector, reread.selector) ||
                  !same(prior.facts.boot, reread.facts.boot)) return { kind: "denied" };
              prior = reread;
            }
            const snapshot = prior;
            const trace = (stage: Vm2LaunchDiagnosticStage) => {
              if (snapshot.selector === null) vm2LaunchDiagnostic(stage);
            };
            const off = await relay.inspectOff(snapshot.selector, signal, 2);
            const offCurrent = () => matchesVm2HostOff(snapshot.facts.boot.binding,
              snapshot.facts.boot.policyRevision, snapshot.selector, off);
            if (!ownsAttempt(a)) {
              trace("boot-post-off-authority-ended");
              return { kind: "denied" };
            }
            if (!offCurrent()) {
              trace("boot-host-proof-mismatch");
              return { kind: "denied" };
            }
            const verifyPrevious = async (tx: Pick<AccountStorage, "get">) => {
              const policy = policyNow();
              const proof = policy && await readBrowserOnlyLaunchProofCursor(tx, policy);
              return ownsAttempt(a) && !!proof && same(proof, snapshot.proof) &&
                Date.now() >= snapshot.proof.challengeExpiresAtMs && offCurrent();
            };
            const priorSelector = snapshot.selector;
            if (snapshot.recordOff && priorSelector && off) {
              const value = await recordVm2NativeAnyLaunchReceipt(storage, {
                version: 1, kind: "slot-off", ...priorSelector, observedAtMs: off.observedAtMs,
                attemptId: snapshot.proof.attemptId, browserEpoch: snapshot.proof.browserEpoch,
                challengeExpiresAtMs: snapshot.proof.challengeExpiresAtMs,
              }, {
                // OFF is a verified fact about the previous operation, not
                // permission to sign or reuse that operation or the next.
                readAuthority: async () => null,
                verifyReceipt: async (tx, predecessor, receipt) => receipt.kind === "slot-off" &&
                  predecessor.operationId === priorSelector.operationId &&
                  receipt.intentSha256 === priorSelector.intentSha256 &&
                  predecessor.priorGeneration + 1 === snapshot.proof.connectionGeneration &&
                  await verifyPrevious(tx),
              });
              if ((value.kind !== "recorded" && value.kind !== "observed") || value.state.phase !== "slot-off")
                return { kind: "denied" };
            }
            const now = Date.now(), deadline = Math.min(snapshot.facts.expiresAtMs, now + 60_000);
            if (!ownsAttempt(a) || now >= deadline) {
              report?.("launch-deadline");
              trace("boot-reservation-window-ended");
              return { kind: "denied" };
            }
            const intent: Vm2LaunchBootIntent = {
              version: 2, operationId: a.id, kind: snapshot.proof.connectionGeneration === 0 ? "start" : "relaunch",
              policyRevision: snapshot.facts.boot.policyRevision, binding: snapshot.facts.boot.binding,
              priorGeneration: snapshot.proof.connectionGeneration, priorChallengeExpiresAtMs: snapshot.proof.challengeExpiresAtMs,
              issuedAtMs: now, expiresAtMs: deadline,
            };
            a.intent = intent;
            a.checkOff = verifyPrevious;
            report?.("reservation-storage", "indeterminate");
            const reserved = await reserveVm2NativeLaunch(storage, intent, {
              readAuthority: readLaunchAuthority, verifyPriorOff: verifyPrevious, verifyReleasePlacement,
            });
            report?.("reservation-storage", reserved.kind === "reserved" ? "reserved" :
              reserved.kind === "unconfirmed" ? "indeterminate" : "not-reserved");
            if (reserved.kind === "reserved") a.intentSha256 = reserved.intentSha256;
            return reserved;
          },
          dispatchOnce: async (prepared, bounded) => {
            report?.("signer");
            const signature = prepared.intent.version===3 ? await signVm2RecoveryLaunchThroughBinding(env.MCP_VM2_LAUNCH_SIGNER,
              env.MCP_VM2_LAUNCH_SIGNER_TOKEN,{intent:prepared.intent,intentSha256:prepared.intentSha256},bounded):
              await signVm2LaunchThroughBinding(env.MCP_VM2_LAUNCH_SIGNER,env.MCP_VM2_LAUNCH_SIGNER_TOKEN,
                {...prepared,intent:prepared.intent},bounded);
            if (!signature || !ownsAttempt(a, bounded) || a.submitted) {
              if (prepared.intent.kind === "start") vm2LaunchDiagnostic("boot-submit-denied");
              return null;
            }
            a.submitted = true;
            report?.("relay");
            return relay.submitLaunch({ intent: prepared.intent, signature }, bounded);
          },
          recordHostClaim: async (prepared, raw, bounded) => {
            report?.("host-receipt");
            if (!ownsAttempt(a, bounded) || a.hostClaimed) return false;
            const record=prepared.intent.version===3?recordVm2RecoveryLaunchReceipt:recordVm2NativeAnyLaunchReceipt;
            const result = await record(storage, raw, { readAuthority: readLaunchAuthority,
              verifyReceipt: async (_tx, pinned, receipt) => ownsAttempt(a, bounded) && same(pinned, prepared.intent) &&
                receipt.kind === "host-claimed" && receipt.intentSha256 === prepared.intentSha256,
            });
            if ((result.kind !== "observed" && result.kind !== "recorded") || result.state.phase !== "host-claimed" ||
                !ownsAttempt(a, bounded)) return false;
            a.hostClaimed = true;
            await resumeAdmission();
            return ownsAttempt(a, bounded);
          },
          waitForPeer: async (prepared, bounded) => {
            waitingForPeer = true;
            report?.("peer");
            return await waitForLeasedPeer(prepared.intent, bounded) ? true : null;
          },
          recordPeerReady: async (prepared, _peer, bounded) => ownsAttempt(a, bounded) &&
            await storage.transaction(tx => readVm2NativeAnyBootWitnessInTransaction(tx, prepared.intent.operationId,
              prepared.intentSha256)) !== null && ownsAttempt(a, bounded),
          openOnPeer: async (_peer, bounded) => ownsAttempt(a, bounded) ? true : null,
          cancelNeverSubmitted: prepared => prepared.intent.version===3?Promise.resolve(false):cancelVm2NativeLaunchBeforeDispatch(storage, prepared.intent.operationId,
            prepared.intentSha256, async (_tx, intent) => active === a && !a.submitted && same(intent, a.intent), verifyReleasePlacement),
          markUnconfirmed: prepared => markVm2LaunchUnconfirmed(storage, prepared.intent.operationId, prepared.intentSha256),
        });
        if (result !== true && waitingForPeer && a.trace?.attemptId) {
          // A completed check is a milestone, never proof that it succeeded.
          const last = a.trace.progress?.last;
          report?.(a.trace.stage ?? (last ? `peer-do-${last}` : "peer-challenge-issued"));
        }
        return result === true;
      } finally {
        if (active === a) active = undefined;
      }
    },
  };
  async function readRotationPredecessor(tx: AccountStorage, request: NativeRotationReceiptRequest,
    digest: string, generation: number): Promise<Vm2LaunchBootIntent | null> {
    const policy = policyNow();
    if (!policy?.nativeProvider?.stillConfigured() || !policy.deploymentIngress?.stillConfigured()) return null;
    const pending = await readCurrentObservedBrowserOnlyEnrollment(tx, policy);
    const pre = pending && await readNativeRotationPreinstallAuthorization(tx, policy, pending, request);
    if (!pre || pre.prior.bootIntentSha256 !== digest || pre.prior.connectionGeneration !== generation) return null;
    const intent = await readCurrentVm2NativeOffIntentInTransaction(tx, digest, generation);
    return intent && intent.operationId === pre.prior.bootOperationId ? intent : null;
  }

  async function authorizeReleaseObservation(query: LaunchRelayReleaseQuery, tx: AccountStorage,
    phase: "settled" | "preinstall" = "settled"): Promise<boolean> {
    const selected = observation;
    if (phase !== "settled" || !selected || rotation?.request !== selected.request || !selected.current() ||
        Date.now() >= selected.expiresAtMs || !same(query, selected.query)) return false;
    const prior = await readRotationPredecessor(tx, selected.request, query.priorIntentSha256, query.priorGeneration);
    return !!prior && same(prior, query.priorIntent) && selected.current() && observation === selected;
  }

  async function readRotationOnce(auth: NativeRotationReceiptAuthorization, signal: AbortSignal,
    quiescent: () => boolean): Promise<unknown> {
    if (active || rotation || offInstall.isActive() || acquire.isActive() || signal.aborted || !quiescent()) return null;
    rotation = auth;
    const current = () => rotation === auth && !active && !signal.aborted && quiescent() &&
      Date.now() < auth.authorization.expiresAtMs;
    try {
      return await readNativeRotationReceiptOnce(storage, auth, signal, {
        policyNow,
        quiescent: current,
        async observeSettled(request, digest, generation, expiresAtMs, bounded) {
          if (request !== auth.request || observation || !current() || bounded.aborted) return null;
          const prior = await storage.transaction(tx => readRotationPredecessor(tx, request, digest, generation));
          if (!prior || observation || !current() || bounded.aborted) return null;
          const query: LaunchRelayReleaseQuery = { nonce: request.nonce, priorIntent: prior,
            priorIntentSha256: digest, priorGeneration: generation };
          const owned = { request, query, expiresAtMs, current };
          observation = owned;
          try { return await relay.inspectReleaseTransition(query, expiresAtMs, bounded); }
          finally { if (observation === owned) observation = undefined; }
        },
      });
    } finally { if (rotation === auth) rotation = undefined; }
  }

  let pollWork=false,lastPollWork=0;
  async function wakeVerifiedNativeMaintenance(quiescent:()=>boolean):Promise<void>{
    // Waking is safe from an authenticated relay poll but none of its fields
    // are authority, selectors or URLs. Only stored exact verified candidate,
    // current owner and sealed independent root preparation permit the next stage.
    const canRun=()=>env.MCP_VM2_OFF_INSTALL_AUTOMATION_ENABLED==="true"&&!active&&!rotation&&!acquire.isActive()&&quiescent();
    if(!canRun()||offInstall.isActive()||pollWork||Date.now()<lastPollWork)return;
    pollWork=true;
    let wait=15_000;
    try{
      const source=acquire.approvedInstallSource(canRun);
      if(!await storage.transaction(tx=>source.readCurrent(tx))||!canRun())return;
      const outcome=await offInstall.run(source,AbortSignal.timeout(300_000),canRun);
      if(outcome==="installed-off")wait=60_000;
    }catch{ /* Preserve persisted claim/locks; never auto-repeat mutation. */ }
    finally{lastPollWork=Date.now()+wait;pollWork=false;}
  }

  async function readSignerRotation(q:NativeSignerRotationRequest):Promise<string|null>{
    try{return await storage.transaction(async tx=>{
      const policy=policyNow(),boot=expectedBoot();
      if(!policy||!boot||activeCatalogRevision()===null)return null;
      const evidence=await readNativeSignerRotation(tx,policy,boot,q);
      return evidence&&same(expectedBoot(),boot)&&activeCatalogRevision()!==null?evidence:null;
    });}catch{return null;}
  }

  async function readVerifiedFailedRecovery(tx:Pick<AccountStorage,"get">,current:()=>boolean,
    activePlacement:string|undefined){
    if(!current())return null;
    const policy=policyNow(),boot=expectedBoot(),old=await readVm2FailedLaunchSnapshot(tx),t=old?.terminal;
    if(!policy||!boot||!old||!t||!same(old.intent.binding,boot.binding)||old.intent.policyRevision!==boot.policyRevision||
      t.intentSha256!==old.intentSha256||t.operationId!==old.intent.operationId||t.connectionGeneration!==old.intent.priorGeneration+1)return null;
    const enrollment=await readHistoricalVm2RecoveryEnrollment(tx,policy);
    const consent=enrollment&&await readCurrentNativeBrowserProviderConsent(tx,policy,enrollment);
    if(!enrollment||!consent||consent.observedAtMs!==boot.notBeforeMs||await readNativeBrowserProviderAuthority(tx,policy,enrollment))return null;
    if(activePlacement!==undefined&&!await verifyFailedRecoveryPlacementLineage(tx,policy,enrollment,old,t))return null;
    const proof=await readVm2FailedProofCursor(tx,policy,t.connectionGeneration);
    if(!proof||proof.sha256!==t.proofCursorSha256||!current()||!same(boot,expectedBoot())||
      !policy.nativeProvider?.stillConfigured()||!policy.deploymentIngress?.stillConfigured())return null;
    return {old,terminal:t,boot,consent};
  }

  async function wakeFailedRecoveryObservation(){
    if(!recoveryEnabled()||active||rotation||recoveryObservation||offInstall.isActive()||acquire.isActive())return;
    recoveryObservation=true;
    try{
      const policy=policyNow(),boot=expectedBoot();
      const old=policy&&boot&&await storage.transaction(tx=>readVm2FailedLaunchSnapshot(tx));

      if(!old||!policy||!boot||!recoveryEnabled()||active||activeCatalogRevision()===null)return;
      if(old.terminal){
        const t=old.terminal;
        const approval=await verifiedRecoveryPlacementApproval(policy.recoveryPlacementApproval,policy,t,boot.binding);
        if(!approval||await storage.transaction(tx=>readVerifiedRecoveryPlacementContext(tx,policy,t,boot.binding))){
          if(reportedFailedRecovery===old.intentSha256)return;
          const placement=env.MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY,revision=activeCatalogRevision();
          const current=()=>!active&&!rotation&&!offInstall.isActive()&&!acquire.isActive()&&recoveryEnabled()&&
            revision!==null&&activeCatalogRevision()===revision&&env.MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY===placement;
          const observed=await storage.transaction(tx=>readVerifiedFailedRecovery(tx,current,placement));
          // Only the authenticated relay's normal poll reaches this observer.
          // The persisted terminal is re-read even after an isolate restart.
          if(observed&&same(observed.terminal,t)&&current()&&same(observed.boot,expectedBoot())){
            console.info("VM2_RECOVERY_TERMINAL_VERIFIED generation="+observed.terminal.connectionGeneration);
            reportedFailedRecovery=old.intentSha256;
          }
          return;
        }
        const attempt=readbackAttempt(placementObservationAttempted,approval.approvedMigrationSha256);
        if(!attempt)return;placementObservationAttempted=attempt;
        const witness=await relay.inspectRecoveryPlacement(approval,AbortSignal.timeout(30_000));
        if(!witness||!matchesVm2RecoveryPlacementWitness(witness,approval)||!recoveryEnabled()||active)return;
        await recordVm2RecoveryPlacement(storage,witness,async(tx,p)=>{
          const currentPolicy=policyNow(),currentBoot=expectedBoot(),oldNow=await readVm2FailedLaunchSnapshot(tx);
          if(!currentPolicy||!currentBoot||!oldNow?.terminal||!same(oldNow.terminal,t)||!same(currentBoot,boot)||!recoveryEnabled()||active||
             activeCatalogRevision()===null)return false;
          const currentApproval=await verifiedRecoveryPlacementApproval(currentPolicy.recoveryPlacementApproval,currentPolicy,t,currentBoot.binding);
          const proof=await readVm2FailedProofCursor(tx,currentPolicy,t.connectionGeneration);
          return !!currentApproval&&same(currentApproval,approval)&&matchesVm2RecoveryPlacementWitness(p,currentApproval)&&
            proof?.sha256===t.proofCursorSha256;
        });
        return;
      }
      const attempt=readbackAttempt(failedObservationAttempted,old.intentSha256);
      if(!attempt)return;failedObservationAttempted=attempt;
      const w=await relay.inspectFailedQuiescent({intent:old.intent,intentSha256:old.intentSha256,
        connectionGeneration:old.intent.priorGeneration+1},AbortSignal.timeout(30_000));
      if(!w||!recoveryEnabled()||active)return;
      await reconcileVm2FailedBeforePeer(storage,old,w.receipt,{readbackObservedAtMs:w.readbackObservedAtMs,verifyQuiescent:async tx=>{
        if(!recoveryEnabled()||active||!same(boot,expectedBoot())||!policy.nativeProvider?.stillConfigured()||
          !policy.deploymentIngress?.stillConfigured())return null;
        const e=await readHistoricalVm2RecoveryEnrollment(tx,policy);
        if(!e||!await readCurrentNativeBrowserProviderConsent(tx,policy,e))return null;
        return (await readVm2FailedProofCursor(tx,policy,w.receipt.connectionGeneration))?.sha256??null;
      }});
    }catch{/* no dispatch and fail closed */}finally{recoveryObservation=false;}
  }
  async function readRecoveryContext(tx:Pick<AccountStorage,"get">,policy:NonNullable<ReturnType<typeof policyNow>>){
    if(!recoveryEnabled()||active||recoveryObservation||rotation||offInstall.isActive()||acquire.isActive()||policy!==policyNow()&& !policy.nativeProvider?.stillConfigured())return null;
    const old=await readVm2FailedLaunchSnapshot(tx),boot=expectedBoot();
    const p=old?.terminal&&await readVm2FailedProofCursor(tx,policy,old.terminal.connectionGeneration);
    return old?.terminal&&boot&&p?.sha256===old.terminal.proofCursorSha256?readVerifiedRecoveryPlacementContext(tx,policy,old.terminal,boot.binding):null;
  }
  async function readRecoverySignerPlacement(q:Vm2RecoverySignerPlacementRequest){
    if(!recoveryEnabled()||!active?.intent||active.intent.version!==3||!same(active.intent,q.request.intent)||
      active.intentSha256!==q.request.intentSha256)return null;
    return storage.transaction(async tx=>{
      const r=await readCurrentVm2RecoveryReservation(tx),policy=policyNow(),boot=expectedBoot();
      if(!r||!policy||!boot||r.intentSha256!==q.request.intentSha256||boot.notBeforeMs!==q.policyNotBeforeAtMs||
        !await readLaunchAuthority(tx,r.intent))return null;
      const ctx=await readVerifiedRecoveryPlacementContext(tx,policy,r.terminal,r.intent.binding);
      const e=ctx&&await readHistoricalVm2RecoveryEnrollment(tx,policy);
      const grant=ctx&&e&&await readReservedFirstAdmissionRecoveryGrant(tx,policy,e,ctx,r.intent.operationId,r.intentSha256);
      if(!ctx||!grant||ctx.issuerSpkiSha256!==q.issuerSpkiSha256||
        !await verifyRecoveryGenesisBinding(tx,r.terminal,q.genesisBinding))return null;
      const grantSha256=await firstAdmissionRecoveryGrantSha256(grant);
      if(!grantSha256)return null;
      return {placementSha256:ctx.placementSha256,grantSha256};
    });
  }
  /** Protected publisher read only. Preserve the exact active placement, if
   * present, until a separately approved deployment. */
  async function readRecoveryMetadataOnce(auth:NativeRecoveryMetadataAuthorization,signal:AbortSignal,externalQuiescent:()=>boolean):Promise<unknown>{
    if(!isVerifiedNativeRecoveryMetadataAuthorization(auth)||rotation||active||recoveryObservation||offInstall.isActive()||acquire.isActive()||
      signal.aborted||!externalQuiescent()||!recoveryEnabled())return null;
    const activePlacement=env.MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY;
    rotation=auth;const q=auth.request,r=q.receipt;
    const current=()=>rotation===auth&&!active&&!recoveryObservation&&!offInstall.isActive()&&!acquire.isActive()&&
      !signal.aborted&&externalQuiescent()&&recoveryEnabled()&&env.MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY===activePlacement&&
      activeCatalogRevision()===q.catalogContractRevision&&Date.now()<auth.authorization.expiresAtMs;
    const stable=(b:Vm2LaunchBootIntent["binding"])=>Object.fromEntries(Object.entries(b).filter(([k])=>!["sourceCommit","archiveSha256","unitSha256"].includes(k)));
    async function snapshot(tx:Pick<AccountStorage,"get">){
      const observed=await readVerifiedFailedRecovery(tx,current,activePlacement);
      if(!observed)return null;
      const {old,terminal:t,boot,consent}=observed;
      const a=q.approval;
      if(q.kind==="placement"&&(!a||a.operationId!==t.operationId||a.intentSha256!==t.intentSha256||
        a.hostQuiescentSha256!==t.hostQuiescentSha256||a.terminalSha256!==await vm2FailedBeforePeerTerminalSha256(t)||
        !same(stable(boot.binding),stable(a.binding))||a.binding.sourceCommit===boot.binding.sourceCommit||
        a.binding.archiveSha256===boot.binding.archiveSha256||a.binding.sourceCommit!==q.artifactSourceCommit))return null;
      return {activeDeploymentId:r.activeDeploymentId,activeVersionId:r.activeVersionId,catalogContractRevision:q.catalogContractRevision,
        priorIntent:old.intent,priorIntentSha256:old.intentSha256,terminal:t,consent};
    }
    let timer:ReturnType<typeof setTimeout>|undefined;
    const bounded=new AbortController(),abort=()=>bounded.abort();
    try{
      const jtiSha=[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(auth.authorization.jti)))]
        .map(n=>n.toString(16).padStart(2,"0")).join("");
      const nonceKey="account:vm2-recovery-metadata-nonce:v1:"+r.nonce,jtiKey="account:vm2-recovery-metadata-jti:v1:"+jtiSha;
      const before=await storage.transaction(async tx=>{
        const s=await snapshot(tx);
        if(!s||await tx.get(nonceKey)!==undefined||await tx.get(jtiKey)!==undefined||!current())return null;
        const receipt={version:1,expiresAtMs:auth.authorization.expiresAtMs,runId:auth.authorization.runId,
          audience:auth.authorization.audience,terminalOperationId:s.terminal.operationId};
        await tx.put(nonceKey,receipt);await tx.put(jtiKey,receipt);return s;
      });
      if(!before||!current())return null;
      let placementWitness=null;
      if(q.kind==="placement"&&q.approval){
        signal.addEventListener("abort",abort,{once:true});
        timer=setTimeout(abort,Math.min(30000,Math.max(0,auth.authorization.expiresAtMs-Date.now())));
        if(signal.aborted)abort();
        placementWitness=await relay.inspectRecoveryPlacement(q.approval,bounded.signal);
        // The relay verifies a fresh authenticated outer readback and returns
        // the same immutable inner root witness, including exact artifact pin.
        if(!placementWitness||!matchesVm2RecoveryPlacementWitness(placementWitness,q.approval)||bounded.signal.aborted||!current())return null;
      }
      const after=await storage.transaction(tx=>snapshot(tx));
      return after&&same(before,after)&&current()?{...after,placementWitness}:null;
    }catch{return null;}
    finally{clearTimeout(timer);signal.removeEventListener("abort",abort);bounded.abort();if(rotation===auth)rotation=undefined;}
  }
  return { port, peerTrace, readRecoveryMetadataOnce, readRecoveryContext, wakeFailedRecoveryObservation, readRecoverySignerPlacement, readRotationOnce, authorizeReleaseObservation, wakeVerifiedNativeMaintenance,readSignerRotation,
    authorizeOffInstallRelay: offInstall.authorizeRelay, readReservedOffInstall: offInstall.readReserved,
    readReservedOffPrepare: offInstall.readReservedOffPrepare,
    authorizeAcquireRelay: acquire.authorizeRelay, readReservedOffAcquire: acquire.readReserved,
    readNativeAcquireOnce(auth:NativeArtifactAcquireAuthorization,signal:AbortSignal,quiescent:()=>boolean) {
      return acquire.readAcquireOnce(auth,signal,()=>!active&&!rotation&&!offInstall.isActive()&&quiescent());
    },
    // Only the independently verified VM1 plan channel may call this from
    // the existing authority lane. It is not exposed by the public Worker,
    // browser RPCs or the read-only publisher OIDC receipt.
    runNativeOffInstallFromApprovedPlan(source:NativeOffInstallApprovedSource,signal:AbortSignal,quiescent:()=>boolean) {
      return offInstall.run(source,signal,()=>!active&&!rotation&&!acquire.isActive()&&quiescent());
    },
    reconcileNativeOffInstallFromApprovedPlan(source:NativeOffInstallApprovedSource,signal:AbortSignal,quiescent:()=>boolean) {
      return offInstall.reconcile(source,signal,()=>!active&&!rotation&&!acquire.isActive()&&quiescent());
    },
    canIssueNative: () => !rotation && !offInstall.isActive() && !acquire.isActive() && !!active?.submitted && !!active.intent && ownsAttempt(active) };
}
