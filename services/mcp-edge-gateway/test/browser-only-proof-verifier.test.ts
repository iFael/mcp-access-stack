import { beforeAll, describe, expect, it, jest } from "@jest/globals";
import { SignJWT } from "edge-browser-jose";
import { pendingBrowserOnlyEnrollmentKey } from "../src/control-plane/account-store.js";
import { EdgeOwnerOAuth } from "../src/control-plane/owner-oauth.js";
import { readBrowserOnlyInitialEnrollmentPolicy, AUXILIARY_SLOT_AUTHORITY_KEY } from "../src/control-plane/runtime.js";
import { browserOnlyInitialProofChallengeKey, planBrowserOnlyInitialProofChallenge,
  type PendingBrowserOnlyEnrollment } from "../src/control-plane/browser-only-pending-enrollment.js";
import { EdgeAccountStore, type AccountStorage } from "../src/control-plane/account-store.js";
import {
  takeBrowserOnlyUnattachedReservationWitness,
  verifyAndBindBrowserOnlyInitialProof,
  verifyAndConsumeBrowserOnlyInitialProof,
  verifyAndConsumeBrowserOnlyProof,
  verifyBrowserOnlyProof,
  type BrowserOnlyProofExpectation,
} from "../src/control-plane/browser-only-proof-verifier.js";

const proofType = "mcp-browser-only-proof+jwt";
const issuedAt = 1_750_000_000;
const observedAt = (issuedAt + 5) * 1000;
const expires = issuedAt + 30;
const attemptId = "bca_10000000-2000-4000-8000-100000000003";
let fixtureKey: CryptoKey;
let expectation: BrowserOnlyProofExpectation;
let baseClaims: Record<string, unknown>;

type Header = Parameters<SignJWT["setProtectedHeader"]>[0];

function signProof(
  overrides: Record<string, unknown> = {},
  header: Header = { alg: "Ed25519", typ: proofType },
  key = fixtureKey,
): Promise<string> {
  return new SignJWT({ ...baseClaims, ...overrides }).setProtectedHeader(header).sign(key);
}

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as CryptoKeyPair;
  fixtureKey = pair.privateKey;
  expect(fixtureKey.extractable).toBe(false);
  const publicKeySpkiDer = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", publicKeySpkiDer));
  const keyFingerprint = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  expectation = {
    binding: {
      attemptId,
      ownerUserId: "usr_10000000-2000-4000-8000-100000000001",
      registrationId: "brg_10000000-2000-4000-8000-100000000002",
      runtimeId: "rt_10000000-2000-4000-8000-100000000004",
      browserEpoch: "10000000-2000-4000-8000-100000000005",
      connectionGeneration: 3,
      purpose: "browser-only",
      audience: "https://edge.example.test/browser-proof",
      keyFingerprint,
      keyVersion: 2,
    },
    issuer: "urn:example:fixture-browser-identity",
    subject: "urn:example:fixture-browser-subject",
    windowStartsAtMs: issuedAt * 1000,
    windowExpiresAtMs: (issuedAt + 90) * 1000,
    publicKeySpkiDer,
  };
  const { attemptId: jti, audience: aud, ...bindingClaims } = expectation.binding;
  baseClaims = {
    ...bindingClaims, jti, aud, iss: expectation.issuer, sub: expectation.subject,
    iat: issuedAt, exp: expires,
  };
});

describe("isolated browser-only JOSE proof", () => {
  it("returns only the expected binding and the checked signed deadline", async () => {
    await expect(verifyBrowserOnlyProof(await signProof(), expectation, () => observedAt)).resolves.toEqual({
      attestation: { ...expectation.binding, state: "verified" },
      validUntilMs: expires * 1000,
    });
  });

  it("denies a signature from another key or a mismatched server pin", async () => {
    const otherPair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as CryptoKeyPair;
    expect(otherPair.privateKey.extractable).toBe(false);
    const otherSignature = await signProof({}, { alg: "Ed25519", typ: proofType }, otherPair.privateKey);
    await expect(verifyBrowserOnlyProof(otherSignature, expectation, () => observedAt)).resolves.toBeNull();
    const wrongPin = {
      ...expectation, binding: { ...expectation.binding, keyFingerprint: "0".repeat(64) },
    };
    await expect(verifyBrowserOnlyProof(await signProof(), wrongPin, () => observedAt)).resolves.toBeNull();
  });

  it.each([
    { alg: "EdDSA", typ: proofType },
    { alg: "Ed25519", typ: "application/mcp-browser-only-proof+jwt" },
    { alg: "Ed25519", typ: "MCP-BROWSER-ONLY-PROOF+JWT" },
    { alg: "Ed25519", typ: "JWT" },
    { alg: "Ed25519" },
    { alg: "Ed25519", typ: proofType, kid: "peer-key-label" },
    { alg: "Ed25519", typ: proofType, jku: "https://keys.example.test/" },
    { alg: "Ed25519", typ: proofType, jwk: { kty: "OKP", crv: "Ed25519" } },
  ] satisfies Header[])("denies a disallowed protected header %j", async header => {
    await expect(verifyBrowserOnlyProof(await signProof({}, header), expectation, () => observedAt)).resolves.toBeNull();
  });

  it.each([
    ["iss", "urn:example:different-issuer"],
    ["sub", "urn:example:different-subject"],
    ["aud", "https://edge.example.test/browser-proof/"],
    ["aud", ["https://edge.example.test/browser-proof"]],
    ["ownerUserId", "usr_10000000-2000-4000-8000-100000000011"],
    ["registrationId", "brg_10000000-2000-4000-8000-100000000012"],
    ["jti", "bca_10000000-2000-4000-8000-100000000013"],
    ["runtimeId", "rt_10000000-2000-4000-8000-100000000014"],
    ["browserEpoch", "10000000-2000-4000-8000-100000000015"],
    ["connectionGeneration", 4],
    ["purpose", "primary"],
    ["keyFingerprint", "0".repeat(64)],
    ["keyVersion", 3],
    ["runtimeId", undefined],
    ["exp", undefined],
    ["nbf", issuedAt],
  ] as const)("denies a correctly signed but wrong or missing %s", async (claim, value) => {
    await expect(verifyBrowserOnlyProof(await signProof({ [claim]: value }), expectation, () => observedAt)).resolves.toBeNull();
  });

  it.each([
    { iat: issuedAt - 1 },
    { iat: issuedAt + 6 },
    { iat: issuedAt + 0.5 },
    { exp: expires + 0.5 },
    { exp: issuedAt + 5 },
    { exp: issuedAt + 61 },
  ])("denies a signed but out-of-policy timestamp %j", async timestamps => {
    await expect(verifyBrowserOnlyProof(await signProof(timestamps), expectation, () => observedAt)).resolves.toBeNull();
  });

  it("does not accept a signed expiry outside the trusted window", async () => {
    const earlierDeadline = { ...expectation, windowExpiresAtMs: (issuedAt + 20) * 1000 };
    await expect(verifyBrowserOnlyProof(await signProof(), earlierDeadline, () => observedAt)).resolves.toBeNull();
  });

  it("denies a proof that expires while verification is pending", async () => {
    let reads = 0;
    const clock = () => reads++ === 0 ? observedAt : expires * 1000;
    await expect(verifyBrowserOnlyProof(await signProof(), expectation, clock)).resolves.toBeNull();
    expect(reads).toBe(2);
  });

  it("denies oversized, malformed, and non-string proof input", async () => {
    for (const input of ["x".repeat(4097), "not-a-jwt", undefined]) {
      await expect(verifyBrowserOnlyProof(input, expectation, () => observedAt)).resolves.toBeNull();
    }
  });
});

// Serial test storage for integration with the real EdgeAccountStore. The
// separate store suite covers failed commits and deadline crossings.
function serialStorage() {
  const rows = new Map<string, unknown>();
  let tail: Promise<unknown> = Promise.resolve();
  const storage = {
    async get<T>(key: string) { return rows.get(key) as T | undefined; },
    async put<T>(key: string, value: T) { rows.set(key, structuredClone(value)); },
    async delete(key: string) { return rows.delete(key); },
    transaction<T>(apply: (transaction: AccountStorage) => Promise<T>): Promise<T> {
      const pending = tail.then(() => apply(storage));
      tail = pending.then(() => undefined, () => undefined);
      return pending;
    },
  };
  return storage;
}

async function consumptionFixture() {
  const storage = serialStorage();
  const accounts = new EdgeAccountStore(storage);
  const owner = await accounts.createSingleUserIdentity("Synthetic browser proof owner");
  const principal = { userId: owner.id, ownerScope: "owner" } as const;
  const binding = { ...expectation.binding, ownerUserId: principal.userId };
  const trusted = { ...expectation, binding };
  const expiry = new Date(trusted.windowExpiresAtMs).toISOString();
  const issuedAt = new Date(trusted.windowStartsAtMs).toISOString();
  const pending = { version: 1, ...binding, issuedAt, expiresAt: expiry };
  const pin = {
    version: 1, registrationId: binding.registrationId, ownerUserId: binding.ownerUserId,
    purpose: binding.purpose, keyFingerprint: binding.keyFingerprint, keyVersion: binding.keyVersion,
    audience: binding.audience, expiresAt: expiry,
  };
  const challengeKey = `account:browser-only-challenge:v1:${binding.attemptId}`;
  const pinKey = `account:browser-only-pin:v1:${binding.registrationId}`;
  await storage.put(`account:browser-only-registration:v1:${binding.registrationId}`, {
    version: 1, id: binding.registrationId, ownerUserId: binding.ownerUserId, routeClass: "browser-only", expiresAt: expiry,
  });
  await storage.put(challengeKey, pending);
  await storage.put(pinKey, pin);
  const proof = await signProof({ ownerUserId: principal.userId });
  return { storage, accounts, principal, trusted, challengeKey, pinKey, pin, pending, proof };
}

describe("internal JOSE proof consumption (no admission or dispatch)", () => {
  it("passes the signed deadline and consumes one of several concurrent valid proofs", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const { accounts, storage, principal, trusted, proof, challengeKey, pending } = await consumptionFixture();
      const consume = jest.spyOn(accounts, "consumeVerifiedBrowserOnlyChallenge");
      const useProof = () => verifyAndConsumeBrowserOnlyProof(accounts, principal, proof, trusted);
      const outcomes = await Promise.all([useProof(), useProof(), useProof()]);
      expect(outcomes.filter(Boolean)).toEqual([true]);
      expect(consume).toHaveBeenCalledTimes(3);
      expect(consume).toHaveBeenCalledWith(principal, { ...trusted.binding, state: "verified" }, expires * 1000);
      expect(await storage.get(challengeKey)).toEqual({ ...pending, consumedAt: new Date(observedAt).toISOString() });
      await expect(useProof()).resolves.toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it("denies a different signed owner or a non-owner before consuming", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const { accounts, storage, principal, trusted, proof, challengeKey, pending } = await consumptionFixture();
      const consume = jest.spyOn(accounts, "consumeVerifiedBrowserOnlyChallenge");
      await expect(verifyAndConsumeBrowserOnlyProof(accounts, principal, await signProof(), trusted)).resolves.toBe(false);
      await expect(verifyAndConsumeBrowserOnlyProof(accounts, { userId: principal.userId }, proof, trusted)).resolves.toBe(false);
      expect(consume).not.toHaveBeenCalled();
      expect(await storage.get(challengeKey)).toEqual(pending);
    } finally {
      jest.useRealTimers();
    }
  });

  it("denies a valid signature under a pin version no longer current in the transaction", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const { accounts, storage, principal, trusted, proof, pin, pinKey, challengeKey, pending } = await consumptionFixture();
      await storage.put(pinKey, { ...pin, keyVersion: pin.keyVersion + 1 });
      const consume = jest.spyOn(accounts, "consumeVerifiedBrowserOnlyChallenge");
      await expect(verifyAndConsumeBrowserOnlyProof(accounts, principal, proof, trusted)).resolves.toBe(false);
      expect(consume).toHaveBeenCalledTimes(1);
      expect(await storage.get(challengeKey)).toEqual(pending);
    } finally {
      jest.useRealTimers();
    }
  });
});

const v2ProofType = "mcp-browser-only-initial-proof-v2+jwt";

// Serialize the fixture's transactions and commit their staged rows only when
// their callbacks resolve. This models callback rollback, not a real DO.
function stagedV2Storage() {
  let rows = new Map<string, unknown>();
  let tail: Promise<unknown> = Promise.resolve();
  let afterStagedPut: ((key: string, value: unknown) => void) | undefined;
  const clone = <T>(value: T) => structuredClone(value);
  return {
    get: async <T>(key: string) => clone(rows.get(key)) as T | undefined,
    put: async <T>(key: string, value: T) => { rows.set(key, clone(value)); },
    delete: async (key: string) => rows.delete(key),
    onStagedPut(hook: (key: string, value: unknown) => void) { afterStagedPut = hook; },
    transaction<T>(apply: (transaction: AccountStorage) => Promise<T>): Promise<T> {
      const pending = tail.then(async () => {
        const staged = clone(rows);
        const result = await apply({
          get: async <T>(key: string) => clone(staged.get(key)) as T | undefined,
          put: async <T>(key: string, value: T) => {
            staged.set(key, clone(value));
            afterStagedPut?.(key, clone(value));
          },
          delete: async (key: string) => staged.delete(key),
        });
        rows = staged;
        return result;
      });
      tail = pending.then(() => undefined, () => undefined);
      return pending;
    },
  };
}

async function initialV2Exchange() {
  const storage = stagedV2Storage();
  const accounts = new EdgeAccountStore(storage);
  const owner = await accounts.createSingleUserIdentity("Synthetic v2 proof owner");
  const origin = "https://edge.example.test";
  const oauth = new EdgeOwnerOAuth(storage, {
    ownerSecret: "fixture password for canonical v2 proof owner", publicBaseUrl: new URL(origin), mcpPath: "/mcp",
    scopes: ["workspaces:read"], accessTokenTtlSeconds: 60, refreshTokenTtlSeconds: 600, resourceName: "V2 fixture",
  });
  await oauth.activateSingleUser(owner.id);
  const deadline = new Date(observedAt + 120_000).toISOString();
  const settings = { version: 1, revision: 4, ownerUserId: owner.id,
    registrationId: "brg_10000000-2000-4000-8000-100000000002",
    runtimeId: "rt_10000000-2000-4000-8000-100000000003" };
  const policy = readBrowserOnlyInitialEnrollmentPolicy({
    MCP_PUBLIC_BASE_URL: origin, MCP_BROWSER_ONLY_AUX_SLOT: JSON.stringify(settings),
    MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT: deadline,
  });
  if (!policy) throw new Error("expected trusted enrollment test policy");
  const { slot } = policy;
  const slotRow = { ...settings, state: "approved", slotId: slot.slotId, purpose: slot.purpose, audience: slot.audience };
  await storage.put(AUXILIARY_SLOT_AUTHORITY_KEY, slotRow);
  const pending: PendingBrowserOnlyEnrollment = {
    version: 2, state: "pending-possession", operationId: crypto.randomUUID(), recordedAtMs: observedAt - 25,
    confirmationExpiresAtMs: observedAt + 1000,
    binding: { ownerUserId: owner.id, slotId: slot.slotId, slotRevision: slot.revision, registrationId: slot.registrationId,
      runtimeId: slot.runtimeId, audience: slot.audience, purpose: slot.purpose },
    grant: { routeClass: "browser-only", expiresAt: deadline },
    pin: { keyVersion: 1, keyFingerprint: expectation.binding.keyFingerprint, publicKeySpkiDer: expectation.publicKeySpkiDer },
    commitObservation: { observedAtMs: observedAt - 10, credentialVersion: await oauth.viewerCredentialVersion() },
  };
  const initial = planBrowserOnlyInitialProofChallenge(pending, undefined, observedAt, Date.parse(deadline));
  if (!initial) throw new Error("expected server-derived v2 challenge");
  const pendingKey = pendingBrowserOnlyEnrollmentKey(slot.registrationId);
  const challengeKey = browserOnlyInitialProofChallengeKey(slot.registrationId);
  await storage.put(pendingKey, pending);
  await storage.put(challengeKey, initial);
  const signedUntil = observedAt + 30_000;
  const claims = {
    iss: slot.registrationId, sub: slot.runtimeId, aud: slot.audience, jti: initial.attemptId, nonce: initial.nonce,
    iat: observedAt / 1000, exp: signedUntil / 1000, ownerUserId: owner.id, registrationId: slot.registrationId,
    runtimeId: slot.runtimeId, browserEpoch: initial.browserEpoch, connectionGeneration: initial.connectionGeneration,
    purpose: slot.purpose, keyFingerprint: pending.pin.keyFingerprint, keyVersion: pending.pin.keyVersion,
    slotRevision: slot.revision,
  };
  const sign = (override: Record<string, unknown> = {}, typ = v2ProofType) =>
    new SignJWT({ ...claims, ...override }).setProtectedHeader({ typ, alg: "Ed25519" }).sign(fixtureKey);
  return { storage, slotRow, policy, challengeKey, initial, claims, sign, signedUntil,
    consume: (proof: unknown) => verifyAndConsumeBrowserOnlyInitialProof(storage, policy, initial.attemptId, proof),
    bind: (proof: unknown) => verifyAndBindBrowserOnlyInitialProof(storage, policy, initial.attemptId, proof) };
}

describe("v2 browser-only proof with real JOSE, no admission or lease", () => {
  it("reserves at most once and only the timely caller receives an opaque one-use witness", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await initialV2Exchange();
      const signed = await f.sign();
      const outcomes = await Promise.all([f.consume(signed), f.consume(signed), f.consume(signed)]);
      const good = outcomes.filter(x => x.kind === "reserved-unattached");
      expect(good).toHaveLength(1);
      expect(outcomes.filter(x => x.kind === "denied")).toHaveLength(2);
      const result = good[0];
      if (!result || result.kind !== "reserved-unattached") throw new Error("expected witnessed reservation");
      const stored = await f.storage.get(f.challengeKey);
      expect(stored).toEqual({ ...f.initial, state: "reserved-unattached", reservationId: result.reservationId,
        consumedAtMs: observedAt, signedDeadlineMs: f.signedUntil, reservedUntilMs: f.signedUntil });
      expect(takeBrowserOnlyUnattachedReservationWitness(stored)).toBeNull();
      expect(takeBrowserOnlyUnattachedReservationWitness(JSON.parse(JSON.stringify(result.witness)))).toBeNull();
      expect(takeBrowserOnlyUnattachedReservationWitness(result.witness)).toMatchObject({
        state: "reserved-unattached", reservationId: result.reservationId, slotRevision: f.initial.slotRevision,
      });
      expect(takeBrowserOnlyUnattachedReservationWitness(result.witness)).toBeNull();
      await expect(f.consume(signed)).resolves.toEqual({ kind: "denied" });
    } finally { jest.useRealTimers(); }
  });

  it("binds just one of the original concurrent calls without creating a lease", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await initialV2Exchange();
      const original = await f.sign();
      const writes: string[] = [];
      f.storage.onStagedPut((key, value) => {
        if (key === f.challengeKey) writes.push((value as { state: string }).state);
      });
      const [first, second, third] = await Promise.all([f.bind(original), f.bind(original), f.bind(original)]);
      const bound = [first, second, third].filter(result => result.kind === "bound-inactive");
      expect(bound).toHaveLength(1);
      expect([first, second, third].filter(result => result.kind === "denied")).toHaveLength(2);
      const result = bound[0];
      if (!result || result.kind !== "bound-inactive") throw new Error("expected in-call binding");
      expect(result).toEqual({ kind: "bound-inactive", attemptId: f.initial.attemptId,
        slotRevision: f.initial.slotRevision, reservationId: result.reservationId });
      const stored = await f.storage.get(f.challengeKey);
      expect(stored).toEqual({ ...f.initial, state: "bound-inactive", reservationId: result.reservationId,
        consumedAtMs: observedAt, signedDeadlineMs: f.signedUntil, reservedUntilMs: f.signedUntil, boundAtMs: observedAt });
      expect(writes).toEqual(["reserved-unattached", "bound-inactive"]);
      expect(takeBrowserOnlyUnattachedReservationWitness(stored)).toBeNull();
      await expect(f.bind(original)).resolves.toEqual({ kind: "denied" });
      expect(writes).toHaveLength(2);
    } finally { jest.useRealTimers(); }
  });

  it.each(["revoked slot", "different reservation"] as const)(
    "refuses binding after the first commit if the fresh read sees a %s", async fault => {
      jest.useFakeTimers({ now: observedAt });
      try {
        const f = await initialV2Exchange();
        const original = f.storage.transaction.bind(f.storage);
        let transactions = 0;
        const spy = jest.spyOn(f.storage, "transaction").mockImplementation(async apply => {
          if (++transactions === 3) {
            const stored = await f.storage.get<Record<string, unknown>>(f.challengeKey);
            expect(stored?.state).toBe("reserved-unattached");
            if (fault === "revoked slot") {
              await f.storage.put(AUXILIARY_SLOT_AUTHORITY_KEY, { ...f.slotRow, state: "revoked", revision: 5 });
            } else {
              await f.storage.put(f.challengeKey, { ...stored, browserEpoch: crypto.randomUUID() });
            }
          }
          return original(apply);
        });
        await expect(f.bind(await f.sign())).resolves.toEqual({ kind: "denied" });
        spy.mockRestore();
        expect(transactions).toBe(3);
        expect(await f.storage.get(f.challengeKey)).toMatchObject({ state: "reserved-unattached" });
      } finally { jest.useRealTimers(); }
    },
  );

  it.each(["reserve", "bind"] as const)("rolls back the %s when the deadline crosses after the staged put", async phase => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await initialV2Exchange();
      const writes: string[] = [];
      const expiredState = phase === "reserve" ? "reserved-unattached" : "bound-inactive";
      f.storage.onStagedPut((key, value) => {
        if (key !== f.challengeKey) return;
        const state = (value as { state: string }).state;
        writes.push(state);
        if (state === expiredState) jest.setSystemTime(f.signedUntil);
      });
      await expect(f.bind(await f.sign())).resolves.toEqual({ kind: "unconfirmed", attemptId: f.initial.attemptId, phase });
      if (phase === "reserve") {
        expect(writes).toEqual(["reserved-unattached"]);
        expect(await f.storage.get(f.challengeKey)).toEqual(f.initial);
      } else {
        expect(writes).toEqual(["reserved-unattached", "bound-inactive"]);
        expect(await f.storage.get(f.challengeKey)).toMatchObject({ state: "reserved-unattached" });
        expect(await f.storage.get(f.challengeKey)).not.toHaveProperty("boundAtMs");
      }
    } finally { jest.useRealTimers(); }
  });

  it("never treats a lost binding acknowledgement or later readback as reusable authority", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await initialV2Exchange();
      const original = f.storage.transaction.bind(f.storage);
      const spy = jest.spyOn(f.storage, "transaction").mockImplementation(async apply => {
        const value = await original(apply);
        if ((await f.storage.get<{ state: string }>(f.challengeKey))?.state === "bound-inactive") {
          throw new Error("fixture lost binding ACK");
        }
        return value;
      });
      const signed = await f.sign();
      await expect(f.bind(signed)).resolves.toEqual({ kind: "unconfirmed", attemptId: f.initial.attemptId, phase: "bind" });
      spy.mockRestore();
      const stored = await f.storage.get(f.challengeKey);
      expect(stored).toMatchObject({ state: "bound-inactive" });
      expect(takeBrowserOnlyUnattachedReservationWitness(stored)).toBeNull();
      await expect(f.bind(signed)).resolves.toEqual({ kind: "denied" });
    } finally { jest.useRealTimers(); }
  });

  it("rejects a validly signed wrong nonce, revision, epoch, jti, audience, issuer, purpose or legacy type", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await initialV2Exchange();
      for (const wrong of [
        { nonce: f.initial.attemptId }, { slotRevision: f.initial.slotRevision + 1 }, { browserEpoch: crypto.randomUUID() },
        { jti: "bca_" + crypto.randomUUID() }, { aud: [f.claims.aud] }, { iss: "other" }, { sub: "other" },
        { purpose: "primary" }, { registrationId: "other" }, { connectionGeneration: 2 },
      ]) await expect(f.consume(await f.sign(wrong))).resolves.toEqual({ kind: "denied" });
      await expect(f.consume(await f.sign({}, proofType))).resolves.toEqual({ kind: "denied" });
      expect(await f.storage.get(f.challengeKey)).toEqual(f.initial);
    } finally { jest.useRealTimers(); }
  });

  it("rechecks slot revocation and signed expiry in the consumption transaction", async () => {
    for (const fault of ["revoke", "expire"] as const) {
      jest.useFakeTimers({ now: observedAt });
      try {
        const f = await initialV2Exchange();
        const original = f.storage.transaction.bind(f.storage);
        let transactions = 0;
        const spy = jest.spyOn(f.storage, "transaction").mockImplementation(async apply => {
          if (++transactions === 2) {
            if (fault === "revoke") {
              await f.storage.put(AUXILIARY_SLOT_AUTHORITY_KEY, { ...f.slotRow, state: "revoked", revision: 5 });
            } else jest.setSystemTime(f.signedUntil);
          }
          return original(apply);
        });
        const signed = await f.sign();
        await expect(f.consume(signed)).resolves.toEqual({ kind: "denied" });
        spy.mockRestore();
        expect(await f.storage.get(f.challengeKey)).toEqual(f.initial);
      } finally { jest.useRealTimers(); }
    }
  });

  it("rejects a clock that retreats below the post-verification sample but stays after issuance", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await initialV2Exchange();
      const signed = await f.sign();
      const original = f.storage.transaction.bind(f.storage);
      let transactions = 0;
      const spy = jest.spyOn(f.storage, "transaction").mockImplementation(async apply => {
        if (++transactions === 2) jest.setSystemTime(observedAt + 4_000);
        return original(apply);
      });
      jest.setSystemTime(observedAt + 5_000);
      await expect(f.consume(signed)).resolves.toEqual({ kind: "denied" });
      spy.mockRestore();
      expect(await f.storage.get(f.challengeKey)).toEqual(f.initial);
    } finally { jest.useRealTimers(); }
  });

  it("does not authorize a result observed on a clock earlier than the completed write", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await initialV2Exchange();
      const signed = await f.sign();
      const txn = f.storage.transaction.bind(f.storage);
      let wrote = false;
      f.storage.onStagedPut((key, value) => {
        if (key === f.challengeKey && (value as { state?: string }).state === "reserved-unattached") {
          wrote = true;
          jest.setSystemTime(observedAt + 2_000);
        }
      });
      const txnSpy = jest.spyOn(f.storage, "transaction").mockImplementation(async apply => {
        const result = await txn(apply);
        if (wrote) jest.setSystemTime(observedAt + 1_000);
        return result;
      });
      await expect(f.consume(signed)).resolves.toEqual({ kind: "unconfirmed", attemptId: f.initial.attemptId });
      txnSpy.mockRestore();
      expect(await f.storage.get(f.challengeKey)).toMatchObject({ state: "reserved-unattached" });
      await expect(f.consume(signed)).resolves.toEqual({ kind: "denied" });
    } finally { jest.useRealTimers(); }
  });


  it("does not produce a witness when the durable acknowledgement crosses the signed deadline", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await initialV2Exchange();
      const original = f.storage.transaction.bind(f.storage);
      const spy = jest.spyOn(f.storage, "transaction").mockImplementation(async apply => {
        const value = await original(apply);
        if ((await f.storage.get<{ state: string }>(f.challengeKey))?.state === "reserved-unattached") {
          jest.setSystemTime(f.signedUntil);
        }
        return value;
      });
      await expect(f.consume(await f.sign())).resolves.toEqual({ kind: "unconfirmed", attemptId: f.initial.attemptId });
      spy.mockRestore();
      const stored = await f.storage.get(f.challengeKey);
      expect(stored).toMatchObject({ state: "reserved-unattached", reservedUntilMs: f.signedUntil });
      expect(takeBrowserOnlyUnattachedReservationWitness(stored)).toBeNull();
    } finally { jest.useRealTimers(); }
  });

  it("burns a real in-memory witness that the caller checks at expiry", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await initialV2Exchange();
      const result = await f.consume(await f.sign());
      if (result.kind !== "reserved-unattached") throw new Error("expected witnessed reservation");
      jest.setSystemTime(f.signedUntil);
      expect(takeBrowserOnlyUnattachedReservationWitness(result.witness)).toBeNull();
      jest.setSystemTime(observedAt);
      expect(takeBrowserOnlyUnattachedReservationWitness(result.witness)).toBeNull();
    } finally { jest.useRealTimers(); }
  });

  it("does not return trusted proof consumption on a lost final acknowledgement and cannot replay it", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await initialV2Exchange();
      const original = f.storage.transaction.bind(f.storage);
      const spy = jest.spyOn(f.storage, "transaction").mockImplementation(async apply => {
        const value = await original(apply);
        if ((await f.storage.get<{ state: string }>(f.challengeKey))?.state === "reserved-unattached") {
          throw new Error("fixture lost consume ACK");
        }
        return value;
      });
      const signed = await f.sign();
      await expect(f.consume(signed)).resolves.toEqual({ kind: "unconfirmed", attemptId: f.initial.attemptId });
      spy.mockRestore();
      const stored = await f.storage.get(f.challengeKey);
      expect(stored).toMatchObject({ state: "reserved-unattached" });
      expect(stored).not.toHaveProperty("witness");
      expect(takeBrowserOnlyUnattachedReservationWitness(stored)).toBeNull();
      await expect(f.consume(signed)).resolves.toEqual({ kind: "denied" });
    } finally { jest.useRealTimers(); }
  });
});
