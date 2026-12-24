import { readVerifiedRecoveryPlacementContext,historicalRecoveryProofCeiling } from "./native-recovery-placement.js";
import { readCurrentVm2RecoveryReservation,readRecoveryHistoricalProofCeiling } from "./browser-only-launch-intent.js";
import { readReservedFirstAdmissionRecoveryGrant } from "./browser-only-first-admission-recovery-consent.js";
import { readNativeBrowserProviderAuthority, readCurrentNativeBrowserProviderConsent, readNativeProviderReleasePlacement } from "./native-browser-provider-authority.js";
import { readPinnedOwnerCredentialVersion } from "@mcp-access-stack/mcp-owner-auth";
import { EdgeAccountStore, pendingBrowserOnlyEnrollmentKey, type AccountStorage } from "./account-store.js";
import { validateCanonicalBrowserOnlyPublicKey } from "./browser-only-public-pin.js";
import { isCurrentBrowserOnlyInitialEnrollmentPolicy, matchesDurableBrowserOnlySlotAuthority,
  type BrowserOnlyEnrollmentSlotPolicy, type BrowserOnlyInitialEnrollmentPolicy } from "./runtime.js";

export const BROWSER_ONLY_PROOF_MAX_AGE_SECONDS = 60;
// Never serialized: only a transaction that read the durable provider authority
// can mark this exact validated snapshot eligible for post-bootstrap challenge.
const recoveryAdmissions = new WeakMap<PendingBrowserOnlyEnrollment,{identity:string;deadline:number;generation:number;priorGeneration:number}>();
export function recoveryProofAdmission(e:PendingBrowserOnlyEnrollment){return recoveryAdmissions.get(e)??null;}
const verifiedNativeAdmissions = new WeakMap<PendingBrowserOnlyEnrollment,string>();
export function hasVerifiedNativeAdmission(enrollment:PendingBrowserOnlyEnrollment):boolean{
  return verifiedNativeAdmissions.has(enrollment);
}
export function capBrowserOnlyProofDeadline(enrollment:PendingBrowserOnlyEnrollment,deadline:number):number{
  const recovery=recoveryAdmissions.get(enrollment);
  return hasVerifiedNativeAdmission(enrollment)?deadline:Math.min(deadline,recovery?.deadline??Date.parse(enrollment.grant.expiresAt));
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export type PendingBrowserOnlyEnrollment = Readonly<{
  version: 2;
  state: "pending-possession";
  operationId: string;
  recordedAtMs: number;
  confirmationExpiresAtMs: number;
  binding: Readonly<{
    ownerUserId: string;
    slotId: "auxiliary";
    slotRevision: number;
    registrationId: string;
    runtimeId: string;
    audience: string;
    purpose: "browser-only";
  }>;
  grant: Readonly<{ routeClass: "browser-only"; expiresAt: string }>;
  pin: Readonly<{ keyVersion: 1; keyFingerprint: string; publicKeySpkiDer: Uint8Array<ArrayBuffer> }>;
  commitObservation?: Readonly<{ observedAtMs: number; credentialVersion: string }>;
}>;

export type BrowserOnlyInitialProofChallenge = Readonly<{
  version: 2;
  state: "pending-proof";
  enrollmentOperationId: string;
  attemptId: string;
  nonce: string;
  ownerUserId: string;
  registrationId: string;
  runtimeId: string;
  audience: string;
  purpose: "browser-only";
  slotRevision: number;
  keyVersion: 1;
  keyFingerprint: string;
  browserEpoch: string;
  connectionGeneration: number;
  issuedAtMs: number;
  expiresAtMs: number;
}>;

export type BrowserOnlyInitialProofReservation = Readonly<Omit<BrowserOnlyInitialProofChallenge, "state"> & {
  state: "reserved-unattached";
  reservationId: string;
  consumedAtMs: number;
  signedDeadlineMs: number;
  reservedUntilMs: number;
}>;

export function browserOnlyInitialProofChallengeKey(registrationId: string): string {
  return `account:browser-only-initial-challenge:v2:${registrationId}`;
}

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function sameExact(actual: unknown, expected: Record<string, unknown>): boolean {
  return exact(actual, Object.keys(expected)) && Object.keys(expected).every(key => actual[key] === expected[key]);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function canonicalDate(value: unknown): number | null {
  if (typeof value !== "string" || value.length !== 24) return null;
  const ms = Date.parse(value);
  return positiveInteger(ms) && new Date(ms).toISOString() === value ? ms : null;
}

/** Strict scoped decoding; possession and live slot authority are separate. */
export async function readPendingBrowserOnlyEnrollment(
  value: unknown, slot: BrowserOnlyEnrollmentSlotPolicy,
): Promise<PendingBrowserOnlyEnrollment | null> {
  if (value === null || typeof value !== "object") return null;
  const fields = ["version", "state", "operationId", "recordedAtMs", "confirmationExpiresAtMs", "binding", "grant", "pin"];
  const observed = Object.hasOwn(value, "commitObservation");
  if (observed) fields.push("commitObservation");
  if (!exact(value, fields)) return null;
  const record = value as PendingBrowserOnlyEnrollment;
  if (record.version !== 2 || record.state !== "pending-possession" ||
      typeof record.operationId !== "string" || !uuid.test(record.operationId) ||
      !positiveInteger(record.recordedAtMs) || !positiveInteger(record.confirmationExpiresAtMs) ||
      record.confirmationExpiresAtMs <= record.recordedAtMs ||
      !exact(record.binding, ["ownerUserId", "slotId", "slotRevision", "registrationId", "runtimeId", "audience", "purpose"]) ||
      !positiveInteger(record.binding.slotRevision) || !sameExact(record.binding, {
        ownerUserId: slot.ownerUserId, slotId: slot.slotId, slotRevision: record.binding.slotRevision,
        registrationId: slot.registrationId, runtimeId: slot.runtimeId, audience: slot.audience, purpose: slot.purpose,
      }) || !exact(record.grant, ["routeClass", "expiresAt"]) || record.grant.routeClass !== "browser-only" ||
      !exact(record.pin, ["keyVersion", "keyFingerprint", "publicKeySpkiDer"]) || record.pin.keyVersion !== 1) return null;

  const expiry = canonicalDate(record.grant.expiresAt);
  if (expiry === null || expiry < record.confirmationExpiresAtMs) return null;
  const observation = record.commitObservation;
  if (observed && (!observation || !exact(observation, ["observedAtMs", "credentialVersion"]) ||
      !positiveInteger(observation.observedAtMs) || observation.observedAtMs < record.recordedAtMs ||
      observation.observedAtMs >= record.confirmationExpiresAtMs || typeof observation.credentialVersion !== "string" ||
      !uuid.test(observation.credentialVersion))) return null;
  const spki = await validateCanonicalBrowserOnlyPublicKey(record.pin.publicKeySpkiDer, record.pin.keyFingerprint);
  return spki ? { ...record, pin: { ...record.pin, publicKeySpkiDer: spki } } : null;
}

export function sameUnobservedBrowserOnlyEnrollment(
  current: PendingBrowserOnlyEnrollment, expected: PendingBrowserOnlyEnrollment,
): boolean {
  return !current.commitObservation && !expected.commitObservation &&
    current.operationId === expected.operationId && current.recordedAtMs === expected.recordedAtMs &&
    current.confirmationExpiresAtMs === expected.confirmationExpiresAtMs &&
    sameExact(current.binding, expected.binding) && sameExact(current.grant, expected.grant) &&
    current.pin.keyVersion === expected.pin.keyVersion && current.pin.keyFingerprint === expected.pin.keyFingerprint &&
    current.pin.publicKeySpkiDer.every((byte, index) => expected.pin.publicKeySpkiDer[index] === byte);
}

function initialProofBinding(record: PendingBrowserOnlyEnrollment) {
  const { ownerUserId, registrationId, runtimeId, audience, purpose, slotRevision } = record.binding;
  const { keyVersion, keyFingerprint } = record.pin;
  return { version: 2 as const, state: "pending-proof" as const, enrollmentOperationId: record.operationId,
    ownerUserId, registrationId, runtimeId, audience, purpose, slotRevision, keyVersion, keyFingerprint };
}

export function isBrowserOnlyInitialProofAttemptId(id: unknown): id is string {
  return typeof id === "string" && id.length === 40 && id.startsWith("bca_") && uuid.test(id.slice(4));
}

function readBrowserOnlyInitialProofChallenge(
  value: unknown, record: PendingBrowserOnlyEnrollment,historicalCeiling?:number,
): BrowserOnlyInitialProofChallenge | null {
  if (value === null || typeof value !== "object") return null;
  const prior = value as BrowserOnlyInitialProofChallenge;
  return sameExact(prior, { ...initialProofBinding(record), attemptId: prior.attemptId, nonce: prior.nonce,
    browserEpoch: prior.browserEpoch, connectionGeneration: prior.connectionGeneration,
    issuedAtMs: prior.issuedAtMs, expiresAtMs: prior.expiresAtMs }) &&
    isBrowserOnlyInitialProofAttemptId(prior.attemptId) &&
    typeof prior.nonce === "string" && prior.nonce.length === 40 && prior.nonce.startsWith("bcn_") &&
    uuid.test(prior.nonce.slice(4)) && prior.nonce.slice(4) !== prior.attemptId.slice(4) &&
    typeof prior.browserEpoch === "string" && uuid.test(prior.browserEpoch) &&
    positiveInteger(prior.connectionGeneration) && positiveInteger(prior.issuedAtMs) &&
    positiveInteger(prior.expiresAtMs) && prior.issuedAtMs < prior.expiresAtMs &&
    prior.expiresAtMs - prior.issuedAtMs <= BROWSER_ONLY_PROOF_MAX_AGE_SECONDS * 1000 &&
    prior.expiresAtMs <= (historicalCeiling??capBrowserOnlyProofDeadline(record,prior.expiresAtMs)) &&
    record.commitObservation !== undefined && prior.issuedAtMs >= record.commitObservation.observedAtMs ? prior : null;
}

export const BROWSER_ONLY_CHALLENGE_REQUEST_MAX_LIVE_JTIS = 10;

export type BrowserOnlyChallengeRequestLedger = Readonly<{
  version: 2;
  slotRevision: number;
  enrollmentOperationId: string;
  currentGeneration: number;
  currentAttemptId: string;
  uses: readonly Readonly<{ requestId: string; expiresAtMs: number }>[];
}>;

export function browserOnlyAuthenticatedProofChallengeKey(registrationId: string): string {
  return `account:browser-only-authenticated-challenge:v2:${registrationId}`;
}

export function browserOnlyChallengeRequestLedgerKey(registrationId: string): string {
  return `account:browser-only-challenge-request-ledger:v2:${registrationId}`;
}

export function isBrowserOnlyChallengeRequestId(id: unknown): id is string {
  return typeof id === "string" && id.length === 40 && id.startsWith("bcr_") && uuid.test(id.slice(4));
}

export function readBrowserOnlyChallengeRequestLedger(
  value: unknown, enrollment: PendingBrowserOnlyEnrollment, historicalCeiling?: number,
): BrowserOnlyChallengeRequestLedger | null {
  if (!exact(value, ["version", "slotRevision", "enrollmentOperationId", "currentGeneration", "currentAttemptId", "uses"]) ||
      value.version !== 2 || value.slotRevision !== enrollment.binding.slotRevision ||
      value.enrollmentOperationId !== enrollment.operationId || !positiveInteger(value.currentGeneration) ||
      !isBrowserOnlyInitialProofAttemptId(value.currentAttemptId) || !Array.isArray(value.uses) ||
      value.uses.length === 0 || value.uses.length > BROWSER_ONLY_CHALLENGE_REQUEST_MAX_LIVE_JTIS) return null;
  const known = new Set<string>();
  const ceiling = historicalCeiling ?? capBrowserOnlyProofDeadline(enrollment, Number.MAX_SAFE_INTEGER);
  for (const use of value.uses) {
    if (!exact(use, ["requestId", "expiresAtMs"]) || !isBrowserOnlyChallengeRequestId(use.requestId) ||
        !positiveInteger(use.expiresAtMs) || use.expiresAtMs > ceiling ||
        known.has(use.requestId)) return null;
    known.add(use.requestId);
  }
  return value as BrowserOnlyChallengeRequestLedger;
}

export function matchesBrowserOnlyChallengeRequestCursor(ledger: BrowserOnlyChallengeRequestLedger, challenge: {
  attemptId: string; connectionGeneration: number;
}): boolean {
  return ledger.currentAttemptId === challenge.attemptId && ledger.currentGeneration === challenge.connectionGeneration;
}

export type BrowserOnlyInitialProofContext = Readonly<{
  enrollment: PendingBrowserOnlyEnrollment;
  challenge: BrowserOnlyInitialProofChallenge;
  challengeStorageKey: string;
}>;

/** Common recheck for proof and reservation transactions. The current canonical
 * owner and exact approved slot are required before loading public key material. */
async function readObservedEnrollment(
  storage: Pick<AccountStorage, "get">, policy: BrowserOnlyInitialEnrollmentPolicy | null,
  historicalRecoveryOnly:boolean,
): Promise<PendingBrowserOnlyEnrollment | null> {
  const nativeConfigured=policy?.nativeProvider?.stillConfigured()&&policy.deploymentIngress?.stillConfigured();
  const bootstrapCurrent:boolean=isCurrentBrowserOnlyInitialEnrollmentPolicy(policy);
  if (!policy || (!bootstrapCurrent&&!nativeConfigured)) return null;
  try {
    const { slot } = policy;
    if (!(await matchesDurableBrowserOnlySlotAuthority(storage, slot))) return null;
    const credentialVersion = await readPinnedOwnerCredentialVersion(storage, slot.ownerUserId);
    if (typeof credentialVersion !== "string" || (await EdgeAccountStore.readUser(storage, slot.ownerUserId))?.id !== slot.ownerUserId) return null;
    const raw = await storage.get<unknown>(pendingBrowserOnlyEnrollmentKey(slot.registrationId));
    if (raw === null || typeof raw !== "object" ||
        (raw as Partial<PendingBrowserOnlyEnrollment>).commitObservation?.credentialVersion !== credentialVersion) return null;
    const enrollment = await readPendingBrowserOnlyEnrollment(raw, slot);
    const ingress = policy.deploymentIngress;
    if (!enrollment?.commitObservation || enrollment.binding.slotRevision!==slot.revision ||
        enrollment.grant.expiresAt!==policy.expiresAt ||
        (ingress && !(ingress.enrollmentOperationId===enrollment.operationId&&ingress.keyVersion===enrollment.pin.keyVersion&&
          ingress.keyFingerprint===enrollment.pin.keyFingerprint))) return null;
    if (policy.nativeProvider) {
      if (!policy.nativeProvider.stillConfigured()||!ingress?.stillConfigured())return null;
      const authority=await readNativeBrowserProviderAuthority(storage,policy,enrollment);
      const placement=authority?null:await readNativeProviderReleasePlacement(storage,policy,enrollment);
      if(authority)verifiedNativeAdmissions.set(enrollment,JSON.stringify({consentOperationId:authority.consentOperationId,
        consentRevision:authority.consentRevision,facts:authority.facts,sourceCommit:authority.sourceCommit,
        archiveSha256:authority.archiveSha256,catalogContractRevision:authority.catalogContractRevision,
        firstObservedAtMs:authority.firstObservedAtMs}));
      else if(placement)verifiedNativeAdmissions.set(enrollment,JSON.stringify({placement}));
      if(!authority&&!placement){
        if(historicalRecoveryOnly)return enrollment;
        const reserved=policy.nativeRecoveryEnabled?.()===true?await readCurrentVm2RecoveryReservation(storage):null;
        if(reserved && (reserved.phase==="reserved" || reserved.phase==="host-claimed")){
          // No peer admission is inferred. The challenge endpoint separately
          // requires the same in-memory active submitted attempt; attach waits
          // for the authenticated host claim receipt before recording peer.
          const context=await readVerifiedRecoveryPlacementContext(storage,policy,reserved.terminal,reserved.intent.binding);
          const grant=context&&await readReservedFirstAdmissionRecoveryGrant(storage,policy,enrollment,context,reserved.intent.operationId,reserved.intentSha256);
          if(grant&&Date.now()<reserved.intent.expiresAtMs&&reserved.intent.expiresAtMs<=grant.expiresAtMs){
            recoveryAdmissions.set(enrollment,{identity:JSON.stringify([grant.grantId,reserved.intent.operationId,reserved.intent.predecessor.terminalSha256]),
              deadline:reserved.intent.expiresAtMs,generation:reserved.intent.priorGeneration+1,priorGeneration:reserved.intent.priorGeneration});
            return enrollment;
          }
        }
        if(!isCurrentBrowserOnlyInitialEnrollmentPolicy(policy))return null;
      }
      return enrollment;
    }
    return isCurrentBrowserOnlyInitialEnrollmentPolicy(policy)?enrollment:null;
  } catch { return null; }
}

export function readCurrentObservedBrowserOnlyEnrollment(storage:Pick<AccountStorage,"get">,policy:BrowserOnlyInitialEnrollmentPolicy|null){
 return readObservedEnrollment(storage,policy,false);
}
/** Historical identity only; callers must independently verify exact failed terminal and fresh owner grant. Never authorize proof using this object. */
export function readHistoricalVm2RecoveryEnrollment(storage:Pick<AccountStorage,"get">,policy:BrowserOnlyInitialEnrollmentPolicy|null){
 return readObservedEnrollment(storage,policy,true);
}

/** Server-side snapshot only. */
export async function readCurrentBrowserOnlyInitialProofContext(
  storage: AccountStorage, policy: BrowserOnlyInitialEnrollmentPolicy | null, attemptId: unknown,
): Promise<BrowserOnlyInitialProofContext | null> {
  if (!isBrowserOnlyInitialProofAttemptId(attemptId)) return null;
  try {
    const enrollment = await readCurrentObservedBrowserOnlyEnrollment(storage, policy);
    if (!enrollment || (policy?.nativeProvider && !await readCurrentNativeBrowserProviderConsent(storage,policy,enrollment))) return null;
    const { registrationId } = enrollment.binding;
    const hostKey = browserOnlyAuthenticatedProofChallengeKey(registrationId);
    const hostRow = await storage.get<unknown>(hostKey);
    const rawLedger = await storage.get<unknown>(browserOnlyChallengeRequestLedgerKey(registrationId));
    const hostSelected = hostRow !== undefined || rawLedger !== undefined;
    const challengeStorageKey = hostSelected ? hostKey : browserOnlyInitialProofChallengeKey(registrationId);
    const challenge = readBrowserOnlyInitialProofChallenge(
      hostSelected ? hostRow : await storage.get<unknown>(challengeStorageKey), enrollment);
    if (challenge?.attemptId !== attemptId) return null;
    if (hostSelected) {
      const ledger = readBrowserOnlyChallengeRequestLedger(rawLedger, enrollment);
      if (!ledger || !matchesBrowserOnlyChallengeRequestCursor(ledger, challenge)) return null;
    }
    const now = Date.now();
    return positiveInteger(now) && challenge.issuedAtMs <= now && now < challenge.expiresAtMs
      ? { enrollment, challenge, challengeStorageKey } : null;
  } catch { return null; }
}

export function sameObservedBrowserOnlyEnrollment(
  current: PendingBrowserOnlyEnrollment, expected: PendingBrowserOnlyEnrollment,
): boolean {
  const { commitObservation: currentObservation, ...currentUnobserved } = current;
  const { commitObservation: expectedObservation, ...expectedUnobserved } = expected;
  return currentObservation !== undefined && expectedObservation !== undefined &&
    sameExact(currentObservation, expectedObservation) &&
    sameUnobservedBrowserOnlyEnrollment(currentUnobserved, expectedUnobserved);
}

/** Strict admission equality for proof transaction CAS; live peer-ready can
 * promote a previously verified pending proof in its own exact transaction. */
export function sameNativeProofAdmission(a:PendingBrowserOnlyEnrollment,b:PendingBrowserOnlyEnrollment):boolean{
  return verifiedNativeAdmissions.get(a)===verifiedNativeAdmissions.get(b) &&
    JSON.stringify(recoveryAdmissions.get(a)??null)===JSON.stringify(recoveryAdmissions.get(b)??null);
}
export function sameBrowserOnlyInitialProofContext(
  current: BrowserOnlyInitialProofContext, expected: BrowserOnlyInitialProofContext,
): boolean {
  return current.challengeStorageKey === expected.challengeStorageKey &&
    sameObservedBrowserOnlyEnrollment(current.enrollment, expected.enrollment) &&
    sameNativeProofAdmission(current.enrollment, expected.enrollment) && sameExact(current.challenge, expected.challenge);
}

/** Proposes one inert replacement after verification and the caller's current
 * transactional recheck. This record cannot be used to recreate a witness. */
export function planBrowserOnlyUnattachedReservation(
  context: Pick<BrowserOnlyInitialProofContext, "enrollment" | "challenge">,
  signedDeadlineMs: number, lastVerifierSampleMs: number, now: number,
): BrowserOnlyInitialProofReservation | null {
  const challenge = readBrowserOnlyInitialProofChallenge(context.challenge, context.enrollment);
  if (!challenge || !positiveInteger(signedDeadlineMs) || !positiveInteger(lastVerifierSampleMs) ||
      !positiveInteger(now) || now < lastVerifierSampleMs || now < challenge.issuedAtMs) return null;
  const reservedUntilMs = capBrowserOnlyProofDeadline(context.enrollment,Math.min(signedDeadlineMs, challenge.expiresAtMs));
  if (!positiveInteger(reservedUntilMs) || now >= reservedUntilMs) return null;
  return Object.freeze({ ...challenge, state: "reserved-unattached", reservationId: `blr_${crypto.randomUUID()}`,
    consumedAtMs: now, signedDeadlineMs, reservedUntilMs });
}

export type BrowserOnlyInitialProofInactiveBinding = Readonly<Omit<BrowserOnlyInitialProofReservation, "state"> & {
  state: "bound-inactive";
  boundAtMs: number;
}>;

export function matchesBrowserOnlyInactiveBinding(current: unknown, expected: BrowserOnlyInitialProofInactiveBinding): boolean {
  return sameExact(current, expected);
}

/** CAS proposal only. The expected snapshot comes from the original one-use
 * witness, not from persisted data or the peer. It has no operational reader. */
export function planBrowserOnlyInactiveBinding(
  current: unknown, expected: BrowserOnlyInitialProofReservation, takenAtMs: number, now: number,
): BrowserOnlyInitialProofInactiveBinding | null {
  if (expected.state !== "reserved-unattached" || !sameExact(current, expected) ||
      !positiveInteger(takenAtMs) || !positiveInteger(now) || takenAtMs < expected.consumedAtMs ||
      now < takenAtMs || now >= expected.reservedUntilMs) return null;
  return Object.freeze({ ...expected, state: "bound-inactive", boundAtMs: now });
}

/** Issues only a new pending challenge. The caller must recheck current owner
 * and slot inside its transaction; this proposal never verifies or admits a VM. */
export function planBrowserOnlyInitialProofChallenge(
  record: PendingBrowserOnlyEnrollment, previous: unknown, now: number, latestExpiry: number,
): BrowserOnlyInitialProofChallenge | null {
  if (!record.commitObservation || !positiveInteger(now) || !positiveInteger(latestExpiry) ||
      now < record.commitObservation.observedAtMs) return null;
  const expiry = capBrowserOnlyProofDeadline(record,Math.min(now + BROWSER_ONLY_PROOF_MAX_AGE_SECONDS * 1000, latestExpiry));
  if (!positiveInteger(expiry) || Math.floor(expiry / 1000) <= Math.floor(now / 1000)) return null;
  let connectionGeneration = 1;
  if (previous !== undefined) {
    const prior = readBrowserOnlyInitialProofChallenge(previous, record);
    if (!prior || prior.connectionGeneration >= Number.MAX_SAFE_INTEGER || now < prior.expiresAtMs) return null;
    connectionGeneration = prior.connectionGeneration + 1;
  }
  const recovery=recoveryAdmissions.get(record);
  if(recovery){
    if(connectionGeneration>recovery.generation || (previous!==undefined && connectionGeneration-1>recovery.priorGeneration))return null;
    connectionGeneration=recovery.generation;
  }
  const attemptUuid = crypto.randomUUID();
  const nonceUuid = crypto.randomUUID();
  if (nonceUuid === attemptUuid) return null;
  return { ...initialProofBinding(record), attemptId: `bca_${attemptUuid}`, nonce: `bcn_${nonceUuid}`,
    browserEpoch: crypto.randomUUID(), connectionGeneration, issuedAtMs: now, expiresAtMs: expiry };
}

/**
 * Authenticated host reissue only. A previous terminal row must decode
 * completely as that enrollment's proof. Wait for the original challenge
 * expiry, which is also an upper bound on any lease from that challenge.
 */
export function planBrowserOnlyAuthenticatedProofChallenge(
  enrollment: PendingBrowserOnlyEnrollment, previous: unknown, now: number, latestExpiry: number,
): BrowserOnlyInitialProofChallenge | null {
  if (previous === undefined || (previous !== null && typeof previous === "object" &&
      (previous as { state?: unknown }).state === "pending-proof")) {
    return planBrowserOnlyInitialProofChallenge(enrollment, previous, now, latestExpiry);
  }
  const base = readBrowserOnlyTerminalAuthenticatedChallenge(previous, enrollment);
  return base ? planBrowserOnlyInitialProofChallenge(enrollment, base, now, latestExpiry) : null;
}

function readBrowserOnlyTerminalAuthenticatedChallenge(previous: unknown,
  enrollment: PendingBrowserOnlyEnrollment,historicalCeiling?:number): BrowserOnlyInitialProofChallenge | null {
  if (previous === null || typeof previous !== "object" || Array.isArray(previous)) return null;
  const { state, reservationId, consumedAtMs, signedDeadlineMs, reservedUntilMs, boundAtMs, ...fields } =
    previous as Omit<BrowserOnlyInitialProofReservation, "state"> & { state: unknown; boundAtMs?: unknown };
  const base = readBrowserOnlyInitialProofChallenge({ ...fields, state: "pending-proof" }, enrollment,historicalCeiling);
  // Validate the terminal row, not just its generation field.
  if (!base || (state !== "reserved-unattached" && state !== "bound-inactive") ||
      typeof reservationId !== "string" || reservationId.length !== 40 || !reservationId.startsWith("blr_") ||
      !uuid.test(reservationId.slice(4)) || !positiveInteger(consumedAtMs) || consumedAtMs < base.issuedAtMs ||
      !positiveInteger(signedDeadlineMs) || signedDeadlineMs > base.expiresAtMs ||
      !positiveInteger(reservedUntilMs) || reservedUntilMs !== (historicalCeiling===undefined?capBrowserOnlyProofDeadline(enrollment,Math.min(signedDeadlineMs, base.expiresAtMs)):Math.min(historicalCeiling,signedDeadlineMs,base.expiresAtMs)) ||
      consumedAtMs >= reservedUntilMs ||
      (state === "reserved-unattached" && Object.hasOwn(previous, "boundAtMs")) ||
      (state === "bound-inactive" && (!positiveInteger(boundAtMs) || boundAtMs < consumedAtMs || boundAtMs >= reservedUntilMs))) return null;
  return base;
}

export type BrowserOnlyLaunchProofCursor = Readonly<{
  connectionGeneration: number;
  challengeExpiresAtMs: number;
  attemptId: string | null;
  browserEpoch: string | null;
}>;

/** A genuine authenticated proof cursor, not a declaration of host OFF. */
export async function readBrowserOnlyLaunchProofCursor(storage: Pick<AccountStorage, "get">,
  policy: BrowserOnlyInitialEnrollmentPolicy): Promise<BrowserOnlyLaunchProofCursor | null> {
  const enrollment = await readCurrentObservedBrowserOnlyEnrollment(storage, policy);
  if (!enrollment || !policy.deploymentIngress?.stillConfigured()) return null;
  const id = enrollment.binding.registrationId;
  const [ledgerRaw, challengeRaw, legacyRaw] = await Promise.all([
    storage.get<unknown>(browserOnlyChallengeRequestLedgerKey(id)),
    storage.get<unknown>(browserOnlyAuthenticatedProofChallengeKey(id)),
    storage.get<unknown>(browserOnlyInitialProofChallengeKey(id)),
  ]);
  if (ledgerRaw === undefined && challengeRaw === undefined) {
    // A prior legacy challenge can advance the generation used by issuance.
    // It needs an explicit OFF adoption, not a fabricated genesis cursor.
    if (legacyRaw !== undefined) return null;
    return { connectionGeneration: 0, challengeExpiresAtMs: 0, attemptId: null, browserEpoch: null };
  }
  const ledger = readBrowserOnlyChallengeRequestLedger(ledgerRaw, enrollment);
  const proof = readBrowserOnlyTerminalAuthenticatedChallenge(challengeRaw, enrollment);
  if (!ledger || !proof || !matchesBrowserOnlyChallengeRequestCursor(ledger, proof)) return null;
  return { connectionGeneration: proof.connectionGeneration, challengeExpiresAtMs: proof.expiresAtMs,
    attemptId: proof.attemptId, browserEpoch: proof.browserEpoch };
}

/** A historical, expired, genuine proof cursor is a fact, not permission to
 * reuse the generation. Require terminal / expired challenge and no lease in
 * caller's serialized slot lane. Zero remains zero when no proof was issued. */
export async function readVm2FailedProofCursor(storage:Pick<AccountStorage,"get">,
  policy:BrowserOnlyInitialEnrollmentPolicy,spent:number, now=Date.now()):Promise<{cursor:BrowserOnlyLaunchProofCursor;sha256:string}|null>{
  const e=await readHistoricalVm2RecoveryEnrollment(storage,policy);
  if(!e||!positiveInteger(spent)||!positiveInteger(now))return null;
  const id=e.binding.registrationId;
  const [l,h,legacy]=await Promise.all([storage.get<unknown>(browserOnlyChallengeRequestLedgerKey(id)),
    storage.get<unknown>(browserOnlyAuthenticatedProofChallengeKey(id)),storage.get<unknown>(browserOnlyInitialProofChallengeKey(id))]);
  let cursor:BrowserOnlyLaunchProofCursor;
  if(l===undefined&&h===undefined){
    if(legacy!==undefined)return null;
    cursor={connectionGeneration:0,challengeExpiresAtMs:0,attemptId:null,browserEpoch:null};
  }else{
    // Use the untrusted generation only to locate its signed historical deadline.
    // Both rows must then validate against that deadline and the exact cursor.
    const generation=(l as Partial<BrowserOnlyChallengeRequestLedger>|null|undefined)?.currentGeneration;
    const history=positiveInteger(generation)&&generation<=spent?await readRecoveryHistoricalProofCeiling(storage,spent,generation,now):null;
    const historicalCeiling=history?await historicalRecoveryProofCeiling(storage,policy,e,history):null;
    if(history&&!historicalCeiling)return null;
    const ledger=readBrowserOnlyChallengeRequestLedger(l,e,historicalCeiling??undefined);
    const proof=readBrowserOnlyInitialProofChallenge(h,e,historicalCeiling??undefined)??readBrowserOnlyTerminalAuthenticatedChallenge(h,e,historicalCeiling??undefined);
    if(!ledger||!proof||!matchesBrowserOnlyChallengeRequestCursor(ledger,proof)||now<proof.expiresAtMs||
      proof.connectionGeneration>spent)return null;
    // The current incident cannot have an admitted peer. Terminal proof alone
    // is insufficient to establish that; caller must check admission/lease.
    cursor={connectionGeneration:proof.connectionGeneration,challengeExpiresAtMs:proof.expiresAtMs,
      attemptId:proof.attemptId,browserEpoch:proof.browserEpoch};
  }
  const sha256=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(
    "mcp-vm2-failed-proof-cursor/v1\n"+JSON.stringify(cursor)))),x=>x.toString(16).padStart(2,"0")).join("");
  return {cursor,sha256};
}
