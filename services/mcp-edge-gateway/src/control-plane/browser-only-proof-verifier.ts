import { jwtVerify } from "edge-browser-jose";
import type { EdgeAccountStore } from "./account-store.js";
import { BROWSER_ONLY_PROOF_MAX_AGE_SECONDS as maximumProofAgeSeconds } from "./browser-only-pending-enrollment.js";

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
    const { payload, protectedHeader } = await jwtVerify(proof, publicKey, {
      algorithms: [algorithm], typ: proofType, issuer, subject, audience,
      requiredClaims: [...requiredClaims], currentDate: new Date(startedAtMs),
      maxTokenAge: maximumProofAgeSeconds, clockTolerance: 0,
    });

    // JOSE's typ match normalizes media types; its aud match accepts an array. This profile does neither.
    if (Object.keys(protectedHeader).length !== 2 ||
        protectedHeader.alg !== algorithm || protectedHeader.typ !== proofType ||
        Object.keys(payload).length !== requiredClaims.length ||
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
