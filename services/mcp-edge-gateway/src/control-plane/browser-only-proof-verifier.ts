import { readCurrentNativeBrowserProviderConsent } from "./native-browser-provider-authority.js";
import { jwtVerify } from "edge-browser-jose";
import type { AccountStorage, EdgeAccountStore } from "./account-store.js";
import {
  BROWSER_ONLY_PROOF_MAX_AGE_SECONDS as maximumProofAgeSeconds, browserOnlyAuthenticatedProofChallengeKey,
  browserOnlyChallengeRequestLedgerKey, matchesBrowserOnlyChallengeRequestCursor, readBrowserOnlyChallengeRequestLedger,
  isBrowserOnlyInitialProofAttemptId, planBrowserOnlyInactiveBinding, planBrowserOnlyUnattachedReservation,
  readCurrentBrowserOnlyInitialProofContext, readCurrentObservedBrowserOnlyEnrollment, sameBrowserOnlyInitialProofContext,
  sameObservedBrowserOnlyEnrollment, sameNativeProofAdmission, type BrowserOnlyInitialProofContext, type BrowserOnlyInitialProofInactiveBinding,
  type BrowserOnlyInitialProofReservation, type PendingBrowserOnlyEnrollment,
} from "./browser-only-pending-enrollment.js";
import type { BrowserOnlyInitialEnrollmentPolicy } from "./runtime.js";
import type { BrowserOnlyAttachDiagnostic } from "./browser-only-attach-diagnostic.js";

const algorithm = "Ed25519";
const proofType = "mcp-browser-only-proof+jwt";
const maximumProofLength = 4096;
const maximumDateMs = 8_640_000_000_000_000;
const requiredClaims = [
  "iss", "sub", "aud", "jti", "iat", "exp", "ownerUserId", "registrationId",
  "runtimeId", "browserEpoch", "connectionGeneration", "purpose", "keyFingerprint", "keyVersion",
] as const;

type VerifiedBrowserOnlyChallenge = NonNullable<Parameters<EdgeAccountStore["consumeVerifiedBrowserOnlyChallenge"]>[1]>;

export type BrowserOnlyProofExpectation = Readonly<{
  binding: Omit<VerifiedBrowserOnlyChallenge, "state">;
  issuer: string;
  subject: string;
  // Server-bound challenge start, and the earliest server deadline from the challenge, grant and pin.
  windowStartsAtMs: number;
  windowExpiresAtMs: number;
  publicKeySpkiDer: Uint8Array<ArrayBuffer>;
}>;

type BrowserOnlyProofVerification = Readonly<{
  attestation: Readonly<VerifiedBrowserOnlyChallenge>;
  validUntilMs: number;
}>;

function isEpochMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximumDateMs;
}

function numericDateMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return null;
  const millis = value * 1000;
  return isEpochMs(millis) ? millis : null;
}

function boundedText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}

/**
 * Internal verification only. The expectation and public SPKI come from trusted
 * server state, never the proof, a request DTO or the connecting peer.
 * Verification does not consume, enroll, route, dispatch or reserve a deadline;
 * any later consumer must enforce validUntilMs with its own authority checks.
 */
export async function verifyBrowserOnlyProof(
  proof: unknown,
  expected: BrowserOnlyProofExpectation,
  now: () => number = Date.now,
): Promise<BrowserOnlyProofVerification | null> {
  return verifyBrowserOnlyProofForProfile(proof, expected, now, proofType, {});
}

async function verifyBrowserOnlyProofForProfile(
  proof: unknown, expected: BrowserOnlyProofExpectation, now: () => number, type: string,
  extra: Readonly<Record<string, string | number>>,
): Promise<BrowserOnlyProofVerification | null> {
  if (typeof proof !== "string" || proof.length === 0 || proof.length > maximumProofLength) return null;

  try {
    const { binding, issuer, subject, windowStartsAtMs, windowExpiresAtMs, publicKeySpkiDer } = expected;
    const {
      attemptId, ownerUserId, registrationId, runtimeId, browserEpoch, connectionGeneration,
      purpose, audience, keyFingerprint, keyVersion,
    } = binding;
    const startedAtMs = now();
    if (![attemptId, ownerUserId, registrationId, runtimeId, browserEpoch, audience, issuer, subject].every(boundedText) ||
        purpose !== "browser-only" || !Number.isSafeInteger(connectionGeneration) || connectionGeneration < 1 ||
        !Number.isSafeInteger(keyVersion) || keyVersion < 1 ||
        typeof keyFingerprint !== "string" || !/^[0-9a-f]{64}$/u.test(keyFingerprint) ||
        !isEpochMs(windowStartsAtMs) || !isEpochMs(windowExpiresAtMs) || !isEpochMs(startedAtMs) ||
        startedAtMs < windowStartsAtMs || startedAtMs >= windowExpiresAtMs ||
        !(publicKeySpkiDer instanceof Uint8Array) || publicKeySpkiDer.length === 0 || publicKeySpkiDer.length > 128) {
      return null;
    }

    // Copy the public bytes before the first await, so the digest and import use the same snapshot.
    const publicKeyBytes = new Uint8Array(publicKeySpkiDer);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", publicKeyBytes));
    const fingerprint = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
    if (fingerprint !== keyFingerprint) return null;
    const publicKey = await crypto.subtle.importKey("spki", publicKeyBytes, algorithm, false, ["verify"]);

    // Pass a single, local public key. A resolver accepting protected-header hints is not used.
    const claims = [...requiredClaims, ...Object.keys(extra)];
    const { payload, protectedHeader } = await jwtVerify(proof, publicKey, {
      algorithms: [algorithm], typ: type, issuer, subject, audience,
      requiredClaims: claims, currentDate: new Date(startedAtMs),
      maxTokenAge: maximumProofAgeSeconds, clockTolerance: 0,
    });

    // JOSE's typ match normalizes media types; its aud match accepts an array. This profile does neither.
    if (Object.keys(protectedHeader).length !== 2 ||
        protectedHeader.alg !== algorithm || protectedHeader.typ !== type ||
        Object.keys(payload).length !== claims.length || Object.entries(extra).some(([key, value]) => payload[key] !== value) ||
        payload.iss !== issuer || payload.sub !== subject || payload.aud !== audience ||
        payload.jti !== attemptId || payload.ownerUserId !== ownerUserId || payload.registrationId !== registrationId ||
        payload.runtimeId !== runtimeId || payload.browserEpoch !== browserEpoch ||
        payload.connectionGeneration !== connectionGeneration || payload.purpose !== purpose ||
        payload.keyFingerprint !== keyFingerprint || payload.keyVersion !== keyVersion) return null;

    const signedStartMs = numericDateMs(payload.iat);
    const validUntilMs = numericDateMs(payload.exp);
    const finishedAtMs = now();
    // JWT NumericDate has whole seconds in this profile; floor only the start, not the expiry.
    if (signedStartMs === null || validUntilMs === null || !isEpochMs(finishedAtMs) || finishedAtMs < startedAtMs ||
        signedStartMs < Math.floor(windowStartsAtMs / 1000) * 1000 || signedStartMs > startedAtMs ||
        validUntilMs <= signedStartMs || validUntilMs - signedStartMs > maximumProofAgeSeconds * 1000 ||
        validUntilMs > windowExpiresAtMs || finishedAtMs >= validUntilMs) return null;

    return Object.freeze({
      attestation: Object.freeze({
        state: "verified", attemptId, ownerUserId, registrationId, runtimeId, browserEpoch, connectionGeneration,
        purpose, audience, keyFingerprint, keyVersion,
      }),
      validUntilMs,
    });
  } catch {
    // JWTs and verification errors may contain peer-controlled or sensitive data.
    return null;
  }
}

/**
 * Internal composition only. The principal, pinned public key and challenge
 * expectation are server-owned. The store rechecks the current grant and pin
 * together with the signed deadline. True records consumption, never admission.
 */
export async function verifyAndConsumeBrowserOnlyProof(
  accounts: EdgeAccountStore,
  principal: Parameters<EdgeAccountStore["consumeVerifiedBrowserOnlyChallenge"]>[0],
  proof: unknown,
  expected: BrowserOnlyProofExpectation,
): Promise<boolean> {
  try {
    const { userId, ownerScope } = principal;
    if (ownerScope !== "owner" || userId !== expected.binding.ownerUserId) return false;
    const verification = await verifyBrowserOnlyProof(proof, expected);
    if (!verification || verification.attestation.ownerUserId !== userId) return false;
    return await accounts.consumeVerifiedBrowserOnlyChallenge(
      { userId, ownerScope }, verification.attestation, verification.validUntilMs,
    );
  } catch {
    return false;
  }
}

type InitialProofStorage = AccountStorage & {
  transaction<T>(action: (tx: AccountStorage) => Promise<T>): Promise<T>;
};

const browserOnlyReservationWitness = Symbol("browser-only-unattached-reservation-witness");
export type BrowserOnlyUnattachedReservationWitness = Readonly<{ [browserOnlyReservationWitness]: true }>;
type ObservedReservation = Readonly<{
  storage: InitialProofStorage;
  expected: BrowserOnlyInitialProofContext;
  reservation: BrowserOnlyInitialProofReservation;
  acknowledgement: number;
}>;

const observedReservations = new WeakMap<BrowserOnlyUnattachedReservationWitness, ObservedReservation>();

function takeObservedReservation(candidate: unknown): (ObservedReservation & { takenAtMs: number }) | null {
  if (candidate === null || typeof candidate !== "object") return null;
  const witness = candidate as BrowserOnlyUnattachedReservationWitness;
  const observed = observedReservations.get(witness);
  if (!observed) return null;
  observedReservations.delete(witness);
  const takenAtMs = Date.now();
  return isEpochMs(takenAtMs) && takenAtMs >= observed.acknowledgement && takenAtMs < observed.reservation.reservedUntilMs
    ? { ...observed, takenAtMs } : null;
}

/** Read the same one-use in-process witness. This only returns the inert
 * reservation; no row, serialized data or lost ACK can recreate the witness. */
export function takeBrowserOnlyUnattachedReservationWitness(candidate: unknown): BrowserOnlyInitialProofReservation | null {
  return takeObservedReservation(candidate)?.reservation ?? null;
}

type InitialProofResult = Readonly<
  { kind: "denied" } |
  { kind: "reserved-unattached"; attemptId: string; slotRevision: number; reservationId: string;
    witness: BrowserOnlyUnattachedReservationWitness } |
  { kind: "unconfirmed"; attemptId: string }
>;

/** Internal only: the peer's attempt ID and JWT are selectors, never authority.
 * Only an inert reservation is recorded. No route, active lease, socket,
 * signer, fallback or browser effect is produced here. */
export async function verifyAndConsumeBrowserOnlyInitialProof(
  storage: InitialProofStorage, policy: BrowserOnlyInitialEnrollmentPolicy | null, attemptId: unknown, proof: unknown,
  requireAuthenticatedHost = false, signal?: AbortSignal, trace?: BrowserOnlyAttachDiagnostic,
): Promise<InitialProofResult> {
  if (signal?.aborted || !isBrowserOnlyInitialProofAttemptId(attemptId) || typeof proof !== "string" ||
      !proof.length || proof.length > maximumProofLength || typeof storage?.transaction !== "function") return { kind: "denied" };
  let attempted = false;
  try {
    const expected = await storage.transaction(tx => readCurrentBrowserOnlyInitialProofContext(tx, policy, attemptId));
    trace?.mark("proof-read");
    if (signal?.aborted || !expected || (requireAuthenticatedHost &&
        expected.challengeStorageKey !== browserOnlyAuthenticatedProofChallengeKey(expected.challenge.registrationId))) {
      return { kind: "denied" };
    }
    const { enrollment, challenge } = expected;
    const {
      ownerUserId, registrationId, runtimeId, audience, purpose, keyFingerprint, keyVersion, browserEpoch,
      connectionGeneration, issuedAtMs, expiresAtMs, nonce, slotRevision,
    } = challenge;
    let lastVerifierSampleMs = -1;
    const verified = await verifyBrowserOnlyProofForProfile(proof, {
      binding: { attemptId, ownerUserId, registrationId, runtimeId, audience, purpose, keyFingerprint,
        keyVersion, browserEpoch, connectionGeneration },
      issuer: registrationId, subject: runtimeId, publicKeySpkiDer: enrollment.pin.publicKeySpkiDer,
      windowStartsAtMs: issuedAtMs, windowExpiresAtMs: expiresAtMs,
    }, () => { lastVerifierSampleMs = Date.now(); return lastVerifierSampleMs; },
    "mcp-browser-only-initial-proof-v2+jwt", { nonce, slotRevision });
    trace?.mark("signature");
    if (signal?.aborted || !verified || !isEpochMs(lastVerifierSampleMs)) return { kind: "denied" };

    const decision = await storage.transaction(async tx => {
      const current = await readCurrentBrowserOnlyInitialProofContext(tx, policy, attemptId);
      if (signal?.aborted || !current || !sameBrowserOnlyInitialProofContext(current, expected)) return null;
      const reservation = planBrowserOnlyUnattachedReservation(current, verified.validUntilMs, lastVerifierSampleMs, Date.now());
      if (!reservation) return null;
      attempted = true;
      await tx.put(current.challengeStorageKey, reservation);
      signal?.throwIfAborted();
      const afterWrite = Date.now();
      if (!isEpochMs(afterWrite) || afterWrite < reservation.consumedAtMs || afterWrite >= reservation.reservedUntilMs) {
        throw new Error("Initial browser reservation expired before the transaction decision");
      }
      return { afterWrite, reservation };
    });
    trace?.mark("reservation");
    if (!decision) return { kind: "denied" };
    const acknowledgement = Date.now();
    if (signal?.aborted || !isEpochMs(acknowledgement) || acknowledgement < decision.afterWrite ||
        acknowledgement >= decision.reservation.reservedUntilMs) return { kind: "unconfirmed", attemptId };
    const witness = Object.freeze({ [browserOnlyReservationWitness]: true as const });
    observedReservations.set(witness, { storage, expected, reservation: decision.reservation, acknowledgement });
    return { kind: "reserved-unattached", attemptId, slotRevision, reservationId: decision.reservation.reservationId, witness };
  } catch { return attempted ? { kind: "unconfirmed", attemptId } : { kind: "denied" }; }
}

type InitialProofBindingResult = Readonly<
  { kind: "denied" } |
  { kind: "bound-inactive"; attemptId: string; slotRevision: number; reservationId: string } |
  { kind: "unconfirmed"; attemptId: string; phase: "reserve" | "bind" }
>;

export type TimelyBrowserOnlyBinding = Readonly<{
  binding: BrowserOnlyInitialProofInactiveBinding;
  challengeStorageKey: string;
  enrollment: PendingBrowserOnlyEnrollment;
  acknowledgedAtMs: number;
}>;

/** Compose verify, reserve and bind in one call against the same storage. A
 * handler must not supply a persisted reservation or a witness. The committed
 * marker is inert: not a lease, socket attachment or dispatch authorization. */
export async function verifyAndBindBrowserOnlyInitialProof(
  storage: InitialProofStorage, policy: BrowserOnlyInitialEnrollmentPolicy | null, attemptId: unknown, proof: unknown,
  // Optional internal continuation of this invocation, never a readback or RPC.
  onBound?: (observation: TimelyBrowserOnlyBinding) => Promise<void>,
  requireAuthenticatedHost = false, signal?: AbortSignal, trace?: BrowserOnlyAttachDiagnostic,
): Promise<InitialProofBindingResult> {
  const reserved = await verifyAndConsumeBrowserOnlyInitialProof(storage, policy, attemptId, proof, requireAuthenticatedHost, signal, trace);
  if (reserved.kind === "denied") return reserved;
  if (reserved.kind === "unconfirmed") return { ...reserved, phase: "reserve" };
  if (signal?.aborted) return { kind: "unconfirmed", attemptId: reserved.attemptId, phase: "reserve" };

  // Take the witness in this invocation, synchronously before any additional I/O.
  const observed = takeObservedReservation(reserved.witness);
  if (!observed || observed.storage !== storage) return { kind: "denied" };
  const { reservation, expected, takenAtMs } = observed;
  const rowKey = expected.challengeStorageKey;
  let attempted = false;
  try {
    const decision = await storage.transaction(async tx => {
      const enrollment = await readCurrentObservedBrowserOnlyEnrollment(tx, policy);
      if (!enrollment || !sameObservedBrowserOnlyEnrollment(enrollment, expected.enrollment) ||
          !sameNativeProofAdmission(enrollment,expected.enrollment) ||
          (policy?.nativeProvider && !await readCurrentNativeBrowserProviderConsent(tx,policy,enrollment))) return null;
      if (rowKey === browserOnlyAuthenticatedProofChallengeKey(reservation.registrationId)) {
        const ledger = readBrowserOnlyChallengeRequestLedger(
          await tx.get<unknown>(browserOnlyChallengeRequestLedgerKey(reservation.registrationId)), enrollment);
        if (!ledger || !matchesBrowserOnlyChallengeRequestCursor(ledger, reservation)) return null;
      }
      const row = await tx.get<unknown>(rowKey);
      if (signal?.aborted) return null;
      const binding = planBrowserOnlyInactiveBinding(row, reservation, takenAtMs, Date.now());
      if (!binding) return null;
      attempted = true;
      await tx.put(rowKey, binding);
      signal?.throwIfAborted();
      const afterWrite = Date.now();
      if (!isEpochMs(afterWrite) || afterWrite < binding.boundAtMs || afterWrite >= binding.reservedUntilMs) {
        throw new Error("Initial browser binding expired before the transaction decision");
      }
      return { binding, afterWrite };
    });
    trace?.mark("binding");
    if (signal?.aborted) return { kind: "unconfirmed", attemptId: reserved.attemptId, phase: "bind" };
    if (!decision) return { kind: "denied" };
    const acknowledgement = Date.now();
    if (!isEpochMs(acknowledgement) || acknowledgement < decision.afterWrite ||
        acknowledgement >= decision.binding.reservedUntilMs) {
      return { kind: "unconfirmed", attemptId: reserved.attemptId, phase: "bind" };
    }
    if (onBound) await onBound({ binding: decision.binding, challengeStorageKey: rowKey,
      enrollment: expected.enrollment, acknowledgedAtMs: acknowledgement });
    return { kind: "bound-inactive", attemptId: reserved.attemptId,
      slotRevision: reservation.slotRevision, reservationId: reservation.reservationId };
  } catch {
    return attempted ? { kind: "unconfirmed", attemptId: reserved.attemptId, phase: "bind" } : { kind: "denied" };
  }
}
