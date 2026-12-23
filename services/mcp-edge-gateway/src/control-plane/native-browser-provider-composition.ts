import { vm2LaunchDiagnostic, type Vm2LaunchDiagnosticStage } from "./vm2-launch-diagnostics.js";
import { readVm2LaunchBootAuthority, type Vm2LaunchBootAuthority, type Vm2LaunchBootIntent } from
  "@vs-code-gpt/shared/browser-only-launch-contract";
import type { AuthenticatedEdgePrincipal } from "@mcp-access-stack/edge-protocol";
import type { AccountStorage } from "./account-store.js";
import type { BrowserOnlyNativeProviderPort } from "./browser-only-connector.js";
import { BrowserOnlyLaunchRelay, type LaunchRelayReleaseQuery } from "./browser-only-launch-relay.js";
import { createNativeOffInstallController, type NativeOffInstallApprovedSource } from "./native-off-install-controller.js";
import { signVm2OffInstallThroughBinding, signVm2OffAcquireThroughBinding,
  signVm2OffPrepareThroughBinding } from "./vm2-launch-authority-protocol.js";
import { createNativeOffAcquireController } from "./native-off-acquire-controller.js";
import { readNativeSignerRotation } from "./native-signer-rotation.js";
import type { NativeSignerRotationRequest } from "./vm2-launch-authority-protocol.js";
import { readNativeRotationReceiptOnce } from "./native-browser-rotation-authority.js";
import type { NativeRotationReceiptAuthorization, NativeRotationReceiptRequest, NativeArtifactAcquireAuthorization } from "./native-browser-rotation-receipt.js";
import {
  cancelVm2NativeLaunchBeforeDispatch, markVm2LaunchUnconfirmed, readVm2LaunchSlotCursorInTransaction,
  readCurrentVm2NativeOffIntentInTransaction,
  readVm2NativeBootWitnessInTransaction, recordVm2NativeLaunchReceipt, recordVm2NativePeerReadyInTransaction,
  reserveVm2NativeLaunch, type VerifyNativeLaunchReleasePlacement, type Vm2LaunchStorage,
} from "./browser-only-launch-intent.js";
import { launchVm2AndOpenOnce, matchesVm2HostOff, sameVm2LaunchBinding, signVm2LaunchThroughBinding,
  type Vm2LaunchOffSelector } from "./browser-only-launch-orchestration.js";
import { readCurrentObservedBrowserOnlyEnrollment, readBrowserOnlyLaunchProofCursor } from
  "./browser-only-pending-enrollment.js";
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
  intent?: Vm2LaunchBootIntent;
  intentSha256?: string;
  checkOff?: (tx: Pick<AccountStorage, "get">) => Promise<boolean>;
  submitted: boolean;
  hostClaimed: boolean;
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
  relay: BrowserOnlyLaunchRelay, catalogRevision: () => string | null) {
  let active: Attempt | undefined;
  let rotation: NativeRotationReceiptAuthorization | undefined;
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
    (!a.intent || Date.now() < a.intent.expiresAtMs) && activeCatalogRevision() !== null;

  async function actorFacts(tx: Pick<AccountStorage, "get">, runtimeId: string, principal: AuthenticatedEdgePrincipal,
    verify: Verify) {
    const policy = policyNow(), boot = expectedBoot(), revision = activeCatalogRevision();
    if (!policy?.nativeProvider || !boot || !revision || principal.ownerScope !== "owner" ||
        principal.userId !== policy.slot.ownerUserId || runtimeId !== policy.slot.runtimeId ||
        boot.binding.runtimeId !== runtimeId || Date.now() < boot.notBeforeMs) return null;
    const enrollment = await readCurrentObservedBrowserOnlyEnrollment(tx, policy);
    if (!enrollment) return null;
    const consent = await readCurrentNativeBrowserProviderConsent(tx, policy, enrollment);
    if (!consent || consent.observedAtMs === null || consent.observedAtMs !== boot.notBeforeMs) return null;
    const actor = await verify(tx, { ...consent.facts, notBeforeMs: consent.observedAtMs });
    if (!actor || actor.subject !== principal.subject || actor.ownerUserId !== principal.userId ||
        actor.clientId !== boot.binding.mcpClientId || Date.now() >= actor.expiresAtMs) return null;
    const durable = await readNativeBrowserProviderAuthority(tx, policy, enrollment);
    const placement = durable ? null : await readNativeProviderReleasePlacement(tx, policy, enrollment);
    // An official observed OFF placement authorizes a replacement boot under
    // the same owner approval, not a live lease or a reset of the journal.
    if (placement && !sameVm2LaunchBinding(boot.binding, placement.binding)) return null;
    if (!await offInstall.allowsNativeBoot(tx,boot.binding.sourceCommit,boot.binding.archiveSha256,!!(durable||placement)) ||
        !await acquire.allowsNativeBoot(tx,boot.binding.sourceCommit,boot.binding.archiveSha256,!!(durable||placement))) return null;
    const expiresAtMs = durable || placement ? actor.expiresAtMs : Math.min(actor.expiresAtMs, Date.parse(policy.expiresAt));
    if (!Number.isSafeInteger(expiresAtMs) || Date.now() >= expiresAtMs ||
        !same(boot, expectedBoot()) || activeCatalogRevision() !== revision) return null;
    return { policy, boot, expiresAtMs, revision, placement };
  }
  const readLaunchAuthority: BrowserOnlyNativeProviderPort["readLaunchAuthority"] = async (tx, intent) => {
    const a = active;
    if (!a || !ownsAttempt(a) || !same(a.intent, intent)) return null;
    const facts = await actorFacts(tx, a.runtimeId, a.principal, a.verify);
    return facts && intent.expiresAtMs <= facts.expiresAtMs && ownsAttempt(a)
      ? readNativeLaunchAuthority(tx, facts.policy, intent, facts.boot) : null;
  };
  const renew: BrowserOnlyNativeProviderPort["renew"] = async (tx, observed) => {
    const policy = policyNow(), revision = activeCatalogRevision();
    return !!policy && !!revision && await renewNativeBrowserProviderPeer(tx, policy, observed, revision) &&
      activeCatalogRevision() === revision;
  };

  const port: BrowserOnlyNativeProviderPort = {
    catalogContractRevision: activeCatalogRevision,
    renew,
    readLaunchAuthority,
    async authenticate(tx, observed, principal, verify) {
      return await renew(tx, observed) && await actorFacts(tx, observed.binding.runtimeId, principal, verify) !== null;
    },
    async canStart(runtimeId, principal, verify) {
      if (active || rotation || offInstall.isActive() || acquire.isActive()) return false;
      try { return await storage.transaction(tx => actorFacts(tx, runtimeId, principal, verify)) !== null; }
      catch { return false; }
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
      const witness = await recordVm2NativePeerReadyInTransaction(tx, { version: 1, kind: "peer-ready", operationId: intent.operationId,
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
    async start(operationId, runtimeId, signal, principal, verify, waitForLeasedPeer, resumeAdmission) {
      if (active || rotation || offInstall.isActive() || acquire.isActive() || signal.aborted) return false;
      const a: Attempt = { id: operationId, runtimeId, signal, principal, verify, submitted: false, hostClaimed: false };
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
        const result = await launchVm2AndOpenOnce<boolean, boolean, Vm2LaunchBootIntent>(signal, {
          reserve: async () => {
            const readInitial = () => storage.transaction(async tx => {
              const facts = await actorFacts(tx, runtimeId, principal, verify);
              if (!facts || !ownsAttempt(a)) return null;
              const proof = await readBrowserOnlyLaunchProofCursor(tx, facts.policy);
              const cursor = await readVm2LaunchSlotCursorInTransaction(tx);
              if (!proof) return null;
              if (proof.connectionGeneration === 0 && cursor.kind === "empty") {
                return { facts, proof, selector: null as Vm2LaunchOffSelector, recordOff: false };
              }
              if (proof.connectionGeneration === 0 || cursor.kind !== "observed" ||
                  !["peer-ready", "slot-off"].includes(cursor.state.phase)) return null;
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
              const value = await recordVm2NativeLaunchReceipt(storage, {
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
            const reserved = await reserveVm2NativeLaunch(storage, intent, {
              readAuthority: readLaunchAuthority, verifyPriorOff: verifyPrevious, verifyReleasePlacement,
            });
            if (reserved.kind === "reserved") a.intentSha256 = reserved.intentSha256;
            return reserved;
          },
          dispatchOnce: async (prepared, bounded) => {
            const signature = await signVm2LaunchThroughBinding(env.MCP_VM2_LAUNCH_SIGNER,
              env.MCP_VM2_LAUNCH_SIGNER_TOKEN, prepared, bounded);
            if (!signature || !ownsAttempt(a, bounded) || a.submitted) {
              if (prepared.intent.kind === "start") vm2LaunchDiagnostic("boot-submit-denied");
              return null;
            }
            a.submitted = true;
            return relay.submitLaunch({ intent: prepared.intent, signature }, bounded);
          },
          recordHostClaim: async (prepared, raw, bounded) => {
            if (!ownsAttempt(a, bounded) || a.hostClaimed) return false;
            const result = await recordVm2NativeLaunchReceipt(storage, raw, { readAuthority: readLaunchAuthority,
              verifyReceipt: async (_tx, pinned, receipt) => ownsAttempt(a, bounded) && same(pinned, prepared.intent) &&
                receipt.kind === "host-claimed" && receipt.intentSha256 === prepared.intentSha256,
            });
            if ((result.kind !== "observed" && result.kind !== "recorded") || result.state.phase !== "host-claimed" ||
                !ownsAttempt(a, bounded)) return false;
            a.hostClaimed = true;
            await resumeAdmission();
            return ownsAttempt(a, bounded);
          },
          waitForPeer: async (prepared, bounded) => await waitForLeasedPeer(prepared.intent, bounded) ? true : null,
          recordPeerReady: async (prepared, _peer, bounded) => ownsAttempt(a, bounded) &&
            await storage.transaction(tx => readVm2NativeBootWitnessInTransaction(tx, prepared.intent.operationId,
              prepared.intentSha256)) !== null && ownsAttempt(a, bounded),
          openOnPeer: async (_peer, bounded) => ownsAttempt(a, bounded) ? true : null,
          cancelNeverSubmitted: prepared => cancelVm2NativeLaunchBeforeDispatch(storage, prepared.intent.operationId,
            prepared.intentSha256, async (_tx, intent) => active === a && !a.submitted && same(intent, a.intent), verifyReleasePlacement),
          markUnconfirmed: prepared => markVm2LaunchUnconfirmed(storage, prepared.intent.operationId, prepared.intentSha256),
        });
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
  return { port, readRotationOnce, authorizeReleaseObservation, wakeVerifiedNativeMaintenance,readSignerRotation,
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
