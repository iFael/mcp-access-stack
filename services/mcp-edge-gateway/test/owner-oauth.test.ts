import { describe, expect, it, jest } from "@jest/globals";
import { EdgeAccountStore } from "../src/control-plane/account-store.js";
import { EdgeOwnerOAuth, type OwnerOAuthStorage } from "../src/control-plane/owner-oauth.js";
import * as browserOnlyRoutePolicy from "../src/control-plane/browser-only-route-policy.js";

class MemoryStorage implements OwnerOAuthStorage {
  readonly data = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> { return this.data.get(key) as T | undefined; }
  async put<T>(key: string, value: T): Promise<void> { this.data.set(key, structuredClone(value)); }
  async delete(key: string): Promise<boolean> { return this.data.delete(key); }
}

// A transaction commits its staged map only on success; no network or real
// owner credentials are involved.
class TransactionalMemoryStorage extends MemoryStorage {
  private tail: Promise<unknown> = Promise.resolve();
  committedWrites = 0;
  failRead = false;
  failCommit = false;
  beforeCommit: (() => void) | null = null;

  transaction<T>(action: (storage: MemoryStorage) => Promise<T>): Promise<T> {
    const pending = this.tail.then(async () => {
      const transaction = new MemoryStorage();
      for (const [key, value] of this.data) transaction.data.set(key, structuredClone(value));
      if (this.failRead) transaction.get = async () => { throw new Error("Read not available"); };
      const value = await action(transaction);
      if (this.data.size !== transaction.data.size || [...transaction.data].some(([key, row]) =>
        JSON.stringify(this.data.get(key)) !== JSON.stringify(row))) {
        if (this.failCommit) throw new Error("Transaction did not commit");
        this.beforeCommit?.();
        this.committedWrites++;
      }
      this.data.clear();
      for (const [key, row] of transaction.data) this.data.set(key, row);
      return value;
    });
    this.tail = pending.catch(() => undefined);
    return pending;
  }
}

const browserRegistrationId = "brg_80fcbb77-44de-4bee-b1d0-78f77091ac9b";
const otherBrowserRegistrationId = "brg_08dc7a4c-4fa6-4c0a-84e1-c5eed3569dee";
const browserRegistrationKey = `account:browser-only-registration:v1:${browserRegistrationId}`;
const farFuture = "2099-01-01T00:00:00.000Z";

function seededBrowserRegistration(ownerUserId: string) {
  return { version: 1, id: browserRegistrationId, ownerUserId, routeClass: "browser-only", expiresAt: farFuture };
}

function expectRegistrationStore(accounts: EdgeAccountStore) {
  expect(typeof accounts.resolveActiveBrowserOnlyRegistration).toBe("function");
  expect(typeof accounts.revokeBrowserOnlyRegistration).toBe("function");
}

async function registrationFixture() {
  const storage = new TransactionalMemoryStorage();
  const accounts = new EdgeAccountStore(storage);
  expectRegistrationStore(accounts);
  const owner = await accounts.createSingleUserIdentity("Test owner");
  const principal = { userId: owner.id, ownerScope: "owner" } as const;
  const grant = seededBrowserRegistration(owner.id);
  await storage.put(browserRegistrationKey, grant);
  return { storage, accounts, principal, grant };
}

describe("Browser-only registration store", () => {
  it("serializes revocation with subsequent reads and persists a single tombstone across restarts", async () => {
    const { accounts, storage, principal, grant } = await registrationFixture();
    await expect(accounts.resolveActiveBrowserOnlyRegistration(principal, browserRegistrationId)).resolves.toEqual(grant);

    const revoking = accounts.revokeBrowserOnlyRegistration(principal, browserRegistrationId);
    const resumed = new EdgeAccountStore(storage);
    const nextRead = resumed.resolveActiveBrowserOnlyRegistration(principal, browserRegistrationId);
    await expect(revoking).resolves.toBe(true);
    await expect(nextRead).resolves.toBeNull();
    const tombstone = await storage.get<Record<string, unknown>>(browserRegistrationKey);
    expect(tombstone).toEqual({ ...grant, revokedAt: expect.any(String) });
    await expect(resumed.revokeBrowserOnlyRegistration(principal, browserRegistrationId)).resolves.toBe(true);
    expect(await storage.get(browserRegistrationKey)).toEqual(tombstone);
    expect(storage.committedWrites).toBe(1);
  });

  it("does not grant or change a registration for an unknown id, non-owner, or another owner", async () => {
    const { accounts, storage, principal, grant } = await registrationFixture();
    const otherOwner = { ...principal, userId: "usr_a96f1422-cf13-45b6-8c72-7c230194a329" };
    await storage.put(`account:user:${otherOwner.userId}`, {
      version: 2, id: otherOwner.userId, displayName: "Other test owner", normalizedName: "other test owner",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    for (const [actor, id] of [
      [principal, otherBrowserRegistrationId],
      [principal, browserRegistrationId + "\n"],
      [otherOwner, browserRegistrationId],
      [{ userId: principal.userId }, browserRegistrationId],
    ] as const) {
      await expect(accounts.resolveActiveBrowserOnlyRegistration(actor, id)).resolves.toBeNull();
      await expect(accounts.revokeBrowserOnlyRegistration(actor, id)).resolves.toBe(false);
    }
    expect(await storage.get(browserRegistrationKey)).toEqual(grant);
    expect(await storage.get(`account:browser-only-registration:v1:${otherBrowserRegistrationId}`)).toBeUndefined();
    expect(storage.committedWrites).toBe(0);
  });

  it("does not reclassify, repair or overwrite incompatible, expired or malformed state", async () => {
    const { accounts, storage, principal, grant } = await registrationFixture();
    for (const invalid of [
      { ...grant, version: 2 },
      { ...grant, routeClass: "primary" },
      { ...grant, id: otherBrowserRegistrationId },
      { ...grant, ownerUserId: "not-an-owner-id" },
      { ...grant, expiresAt: "2000-01-01T00:00:00.000Z" },
      { ...grant, expiresAt: "2099-02-30T00:00:00.000Z" },
      { ...grant, revokedAt: null },
      { ...grant, revokedAt: "not-a-date" },
      { ...grant, unexpectedField: true },
    ]) {
      await storage.put(browserRegistrationKey, invalid);
      await expect(accounts.resolveActiveBrowserOnlyRegistration(principal, browserRegistrationId)).resolves.toBeNull();
      await expect(accounts.revokeBrowserOnlyRegistration(principal, browserRegistrationId)).resolves.toBe(false);
      expect(await storage.get(browserRegistrationKey)).toEqual(invalid);
    }
    expect(storage.committedWrites).toBe(0);
  });

  it("denies without transactional storage, denies a failed read, and does not report an uncommitted revocation", async () => {
    const { accounts, storage, principal, grant } = await registrationFixture();
    const nontransactional = new MemoryStorage();
    for (const [key, value] of storage.data) await nontransactional.put(key, value);
    const unprotected = new EdgeAccountStore(nontransactional);
    await expect(unprotected.resolveActiveBrowserOnlyRegistration(principal, browserRegistrationId)).resolves.toBeNull();
    await expect(unprotected.revokeBrowserOnlyRegistration(principal, browserRegistrationId)).resolves.toBe(false);
    expect(await nontransactional.get(browserRegistrationKey)).toEqual(grant);

    storage.failRead = true;
    await expect(accounts.resolveActiveBrowserOnlyRegistration(principal, browserRegistrationId)).resolves.toBeNull();
    await expect(accounts.revokeBrowserOnlyRegistration(principal, browserRegistrationId)).resolves.toBe(false);
    storage.failRead = false;
    storage.failCommit = true;
    await expect(accounts.revokeBrowserOnlyRegistration(principal, browserRegistrationId)).resolves.toBe(false);
    expect(await storage.get(browserRegistrationKey)).toEqual(grant);
    expect(storage.committedWrites).toBe(0);
  });
});

const guardRuntime = "rt_6deb6bd6-aef4-4b01-9906-5f451649363f";
const guardEpoch = "87b58f5a-2e03-4689-8743-f62cf9b36f87";
const differentEpoch = "260435ec-c03e-4c63-b870-c26facd7cf82";
const tabsRequest = { operation: "browser_tabs", runtimeId: guardRuntime } as const;

function prepareBrowserOnlyRoute() {
  expect(typeof browserOnlyRoutePolicy.prepareRegisteredBrowserOnlyRoute).toBe("function");
  return browserOnlyRoutePolicy.prepareRegisteredBrowserOnlyRoute;
}

function fixtureHostProof(ownerId: string) {
  return { registrationId: browserRegistrationId, ownerId, runtimeId: guardRuntime, browserEpoch: guardEpoch,
    connectionGeneration: 1, routeClass: "browser-only" } as const;
}

const fixtureAttemptId = "bca_d8c9fcc1-c29f-4a39-9a80-038a028a3db5";
const fixtureChallengeKey = `account:browser-only-challenge:v1:${fixtureAttemptId}`;
const fixturePinKey = `account:browser-only-pin:v1:${browserRegistrationId}`;
const fixtureSignedDeadlineMs = Date.parse(farFuture);

async function browserChallengeFixture() {
  const fixture = await registrationFixture();
  expect(typeof fixture.accounts.consumeVerifiedBrowserOnlyChallenge).toBe("function");
  // This object stands for normalized, independently verified claims. It is
  // deliberately not an HTTP signature, a key, or an enrollment operation.
  // Hash the public SPKI in RFC 9421 B.1.4; only the fingerprint is stored.
  const publicSpki = Uint8Array.from(atob("MCowBQYDK2VwAyEAJrQLj5P/89iXES9+vFgrIy29clF9CC/oPPsw3c5D0bs="), byte => byte.charCodeAt(0));
  const keyFingerprint = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", publicSpki)),
    byte => byte.toString(16).padStart(2, "0")).join("");
  const attested = Object.freeze({
    state: "verified", attemptId: fixtureAttemptId, ownerUserId: fixture.principal.userId,
    registrationId: browserRegistrationId, keyFingerprint, keyVersion: 1,
    audience: "https://edge.example/connector", purpose: "browser-only",
    runtimeId: guardRuntime, browserEpoch: guardEpoch, connectionGeneration: 1,
  } as const);
  const { state: _verified, ...binding } = attested;
  const challenge = {
    version: 1, ...binding, issuedAt: "2025-01-01T00:00:00.000Z", expiresAt: farFuture,
  };
  const pin = {
    version: 1, registrationId: challenge.registrationId, ownerUserId: challenge.ownerUserId, purpose: challenge.purpose,
    keyFingerprint: challenge.keyFingerprint, keyVersion: challenge.keyVersion, audience: challenge.audience,
    expiresAt: farFuture,
  };
  await fixture.storage.put(fixtureChallengeKey, challenge);
  await fixture.storage.put(fixturePinKey, pin);
  return { ...fixture, attested, challenge, pin };
}

describe("Browser-only pin registry (read-only metadata, no enrollment)", () => {
  it("looks up the exact active pin of the authenticated owner and denies unproven state", async () => {
    const { accounts, principal, storage, pin } = await browserChallengeFixture();
    expect(typeof accounts.resolveActiveBrowserOnlyPin).toBe("function");
    await expect(accounts.resolveActiveBrowserOnlyPin(principal, browserRegistrationId)).resolves.toEqual(pin);
    await expect(accounts.resolveActiveBrowserOnlyPin({ ...principal, ownerScope: "viewer" }, browserRegistrationId)).resolves.toBeNull();
    await expect(accounts.resolveActiveBrowserOnlyPin(principal, otherBrowserRegistrationId)).resolves.toBeNull();
    for (const invalid of [
      { ...pin, version: 2 },
      { ...pin, ownerUserId: "another-owner" },
      { ...pin, purpose: "primary" },
      { ...pin, keyVersion: 0 },
      { ...pin, keyFingerprint: "not-sha256" },
      { ...pin, audience: "" },
      { ...pin, expiresAt: "2000-01-01T00:00:00.000Z" },
      { ...pin, revokedAt: "2025-06-01T00:00:00.000Z" },
      { ...pin, unrecognized: true },
    ]) {
      await storage.put(fixturePinKey, invalid);
      await expect(accounts.resolveActiveBrowserOnlyPin(principal, browserRegistrationId)).resolves.toBeNull();
      expect(await storage.get(fixturePinKey)).toEqual(invalid);
    }
  });

  it("does not consume an otherwise authorized attempt if the matching pin is missing, expired, revoked, or bound to another audience", async () => {
    const { accounts, principal, storage, attested, challenge, pin } = await browserChallengeFixture();
    await storage.delete(fixturePinKey);
    await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs)).resolves.toBe(false);
    for (const mismatch of [
      { ...pin, audience: "https://different.example/connector" },
      { ...pin, expiresAt: "2000-01-01T00:00:00.000Z" },
      { ...pin, revokedAt: "2025-06-01T00:00:00.000Z" },
    ]) {
      await storage.put(fixturePinKey, mismatch);
      await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs)).resolves.toBe(false);
    }
    expect(await storage.get(fixtureChallengeKey)).toEqual(challenge);
    expect(storage.committedWrites).toBe(0);
    await storage.put(fixturePinKey, pin);
    await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs)).resolves.toBe(true);
  });

  it("denies an old proof if a trusted test pin version changes before the consume transaction", async () => {
    const { accounts, principal, storage, attested, challenge, pin } = await browserChallengeFixture();
    // Replace the persisted fixture, not calling an enrollment or rotation API.
    const replacement = { ...pin, keyVersion: 2, keyFingerprint: "b".repeat(64) };
    const replacing = storage.transaction(tx => tx.put(fixturePinKey, replacement));
    const consuming = new EdgeAccountStore(storage).consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs);
    await replacing;
    await expect(consuming).resolves.toBe(false);
    expect(await storage.get(fixturePinKey)).toEqual(replacement);
    expect(await storage.get(fixtureChallengeKey)).toEqual(challenge);
    expect(storage.committedWrites).toBe(1); // Only the fixture replacement.
  });

  it("does not report usable consumption if the pin alone expires while a successful commit finishes", async () => {
    const now = "2030-01-01T00:00:00.000Z";
    const expiresAt = "2030-01-01T00:00:01.000Z";
    jest.useFakeTimers({ now: new Date(now) });
    try {
      const { accounts, principal, storage, attested, challenge, pin } = await browserChallengeFixture();
      await storage.put(fixturePinKey, { ...pin, expiresAt });
      storage.beforeCommit = () => jest.setSystemTime(new Date(expiresAt));
      await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs)).resolves.toBe(false);
      expect(storage.committedWrites).toBe(1);
      expect(await storage.get(fixtureChallengeKey)).toEqual({ ...challenge, consumedAt: now });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("Browser-only challenge consumption (transaction contract, no dispatch)", () => {
  it("consumes a matching active challenge exactly once, even in a new store instance", async () => {
    const { accounts, principal, storage, attested, challenge } = await browserChallengeFixture();
    await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs)).resolves.toBe(true);
    const spent = await storage.get(fixtureChallengeKey);
    expect(spent).toEqual({ ...challenge, consumedAt: expect.any(String) });
    const resumed = new EdgeAccountStore(storage);
    await expect(resumed.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs)).resolves.toBe(false);
    expect(await storage.get(fixtureChallengeKey)).toEqual(spent);
    expect(storage.committedWrites).toBe(1);
  });

  it("declines every mismatched binding without consuming the legitimate attempt", async () => {
    const { accounts, principal, storage, attested, challenge } = await browserChallengeFixture();
    for (const evidence of [
      null,
      { ...attested, attemptId: "bca_fd110920-d0c9-453e-8be5-f366bd8b1da2" },
      { ...attested, ownerUserId: "usr_a96f1422-cf13-45b6-8c72-7c230194a329" },
      { ...attested, registrationId: otherBrowserRegistrationId },
      { ...attested, keyFingerprint: "b".repeat(64) },
      { ...attested, keyVersion: 2 },
      { ...attested, audience: "https://different.example/connector" },
      { ...attested, purpose: "primary" },
      { ...attested, runtimeId: "rt_9a69c45b-a2e3-42bc-9a3d-43dc735870aa" },
      { ...attested, browserEpoch: differentEpoch },
      { ...attested, connectionGeneration: 2 },
    ]) {
      await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, evidence as never, fixtureSignedDeadlineMs)).resolves.toBe(false);
      expect(await storage.get(fixtureChallengeKey)).toEqual(challenge);
    }
    expect(storage.committedWrites).toBe(0);
    await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs)).resolves.toBe(true);
  });

  it("does not consume before the stored window or at its expiration boundary", async () => {
    const issuedAt = "2030-01-01T00:00:00.000Z";
    const expiresAt = "2030-01-01T00:00:01.000Z";
    jest.useFakeTimers({ now: new Date("2029-12-31T23:59:59.999Z") });
    try {
      const { accounts, principal, storage, attested, challenge } = await browserChallengeFixture();
      const timed = { ...challenge, issuedAt, expiresAt };
      await storage.put(fixtureChallengeKey, timed);
      await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs)).resolves.toBe(false);
      jest.setSystemTime(new Date(expiresAt));
      await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs)).resolves.toBe(false);
      expect(await storage.get(fixtureChallengeKey)).toEqual(timed);
      expect(storage.committedWrites).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not report acceptance if a successful commit crosses the challenge deadline", async () => {
    const startedAt = "2030-01-01T00:00:00.000Z";
    const expiresAt = "2030-01-01T00:00:01.000Z";
    jest.useFakeTimers({ now: new Date(startedAt) });
    try {
      const { accounts, principal, storage, attested, challenge } = await browserChallengeFixture();
      const pending = { ...challenge, expiresAt };
      await storage.put(fixtureChallengeKey, pending);
      storage.beforeCommit = () => jest.setSystemTime(new Date(expiresAt));
      await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs)).resolves.toBe(false);
      expect(storage.committedWrites).toBe(1);
      // The pre-deadline write committed; it cannot be reused after the caller
      // was denied when the commit finished at the deadline.
      expect(await storage.get(fixtureChallengeKey)).toEqual({ ...pending, consumedAt: startedAt });
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not consume an otherwise active attempt if only the signed deadline expires while waiting for its transaction", async () => {
    const initial = new Date("2030-01-01T00:00:00.000Z");
    const signedExpiryMs = initial.getTime() + 1000;
    jest.useFakeTimers({ now: initial });
    try {
      const { accounts, principal, storage, attested, challenge } = await browserChallengeFixture();
      let release!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      const ahead = storage.transaction(async () => {
        await wait;
        jest.setSystemTime(signedExpiryMs);
      });
      const consuming = accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, signedExpiryMs);
      release();
      await ahead;
      await expect(consuming).resolves.toBe(false);
      expect(await storage.get(fixtureChallengeKey)).toEqual(challenge);
      expect(storage.committedWrites).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it("burns an already committed attempt but does not report success when only the signed deadline crosses the commit", async () => {
    const initial = new Date("2030-01-01T00:00:00.000Z");
    const signedExpiryMs = initial.getTime() + 1000;
    jest.useFakeTimers({ now: initial });
    try {
      const { accounts, principal, storage, attested, challenge } = await browserChallengeFixture();
      storage.beforeCommit = () => jest.setSystemTime(signedExpiryMs);
      await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, signedExpiryMs)).resolves.toBe(false);
      expect(await storage.get(fixtureChallengeKey)).toEqual({ ...challenge, consumedAt: initial.toISOString() });
      expect(storage.committedWrites).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("never consumes an otherwise active attempt with a missing or non-finite signed deadline", async () => {
    const { accounts, principal, storage, attested, challenge } = await browserChallengeFixture();
    for (const deadline of [undefined, NaN, Infinity, -1, Number.MAX_SAFE_INTEGER]) {
      await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, deadline as number)).resolves.toBe(false);
      expect(await storage.get(fixtureChallengeKey)).toEqual(challenge);
    }
    expect(storage.committedWrites).toBe(0);
  });

  it("declines an otherwise matching attempt after the same store's registration revocation", async () => {
    const { accounts, principal, storage, attested, challenge } = await browserChallengeFixture();
    const revoking = accounts.revokeBrowserOnlyRegistration(principal, browserRegistrationId);
    const consuming = new EdgeAccountStore(storage).consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs);
    await expect(revoking).resolves.toBe(true);
    await expect(consuming).resolves.toBe(false);
    expect(await storage.get(fixtureChallengeKey)).toEqual(challenge);
    expect(storage.committedWrites).toBe(1); // Only the registration tombstone.
  });

  it("commits only one result for concurrent attempts through the same transaction authority", async () => {
    const { accounts, principal, storage, attested } = await browserChallengeFixture();
    const secondStore = new EdgeAccountStore(storage);
    const outcomes = await Promise.all([
      accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs),
      secondStore.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs),
      accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs),
    ]);
    expect(outcomes.filter(Boolean)).toEqual([true]);
    expect(storage.committedWrites).toBe(1);
  });

  it("does not report acceptance without a working transaction or before its commit", async () => {
    const { accounts, principal, storage, attested, challenge } = await browserChallengeFixture();
    const bareStorage = new MemoryStorage();
    for (const [key, value] of storage.data) await bareStorage.put(key, value);
    await expect(new EdgeAccountStore(bareStorage).consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs)).resolves.toBe(false);
    expect(await bareStorage.get(fixtureChallengeKey)).toEqual(challenge);

    storage.failRead = true;
    await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs)).resolves.toBe(false);
    storage.failRead = false;
    storage.failCommit = true;
    await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs)).resolves.toBe(false);
    expect(await storage.get(fixtureChallengeKey)).toEqual(challenge);
    expect(storage.committedWrites).toBe(0);
    storage.failCommit = false; // The fixture explicitly rolled the write back.
    await expect(accounts.consumeVerifiedBrowserOnlyChallenge(principal, attested, fixtureSignedDeadlineMs)).resolves.toBe(true);
  });
});

describe("Fixed RFC 9421 fixture: signed server challenge before offline consumption", () => {
  // This fixture serializes one fixed profile of a synthetic HTTP message, not
  // a reusable parser, wire format, or Cloudflare/connector integration.
  // RFC 9421 §§2.3, 2.5, 3.3.6; RFC 9530 §2 (Content-Digest).
  type Message = Readonly<{
    method: string; uri: string; body: string; digest: string;
    nonce: string; created: number; expires: number; purpose: string;
  }>;
  type SignedMessage = Readonly<{ message: Message; signature: ArrayBuffer }>;
  const algorithm = { name: "Ed25519" };
  const encoder = new TextEncoder();

  function fixtureBase(message: Message) {
    return encoder.encode([
      `"@method": ${message.method}`,
      `"@target-uri": ${message.uri}`,
      `"content-digest": ${message.digest}`,
      `"@signature-params": ("@method" "@target-uri" "content-digest");created=${message.created};expires=${message.expires};nonce="${message.nonce}";alg="ed25519";keyid="ephemeral-fixture";tag="${message.purpose}"`,
    ].join("\n"));
  }

  async function contentDigest(body: string) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
    return `sha-256=:${btoa(String.fromCharCode(...digest))}:`;
  }

  async function signedChallengeFixture() {
    const { accounts, storage, principal, attested, challenge, pin } = await browserChallengeFixture();
    const keys = await crypto.subtle.generateKey(algorithm, false, ["sign", "verify"]);
    if (!("privateKey" in keys) || keys.privateKey.extractable) throw new Error("Expected a nonextractable in-process fixture key");
    // Only public SPKI bytes are exported. The signing key stays in this test
    // closure; no private bytes are read, shared, logged, or persisted.
    const publicSpki = await crypto.subtle.exportKey("spki", keys.publicKey);
    const keyFingerprint = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", publicSpki)),
      byte => byte.toString(16).padStart(2, "0")).join("");
    const created = Math.floor(Date.now() / 1000);
    const expires = created + 60;
    const expected = Object.freeze({
      ...challenge,
      audience: "https://edge.example/synthetic-challenge", keyFingerprint,
      issuedAt: new Date(created * 1000).toISOString(), expiresAt: new Date(expires * 1000).toISOString(),
    });
    await storage.put(fixtureChallengeKey, expected);
    await storage.put(fixturePinKey, { ...pin, keyFingerprint, audience: expected.audience });
    const body = JSON.stringify({ ...expected, subject: `user:${principal.userId}` });
    const expectedMessage = Object.freeze({
      method: "POST", uri: expected.audience, body, digest: await contentDigest(body),
      nonce: expected.attemptId, created, expires, purpose: expected.purpose,
    });
    const sign = async (message: Message): Promise<SignedMessage> => ({
      message, signature: await crypto.subtle.sign(algorithm, keys.privateKey, fixtureBase(message)),
    });
    const verifyCryptographically = ({ message, signature }: SignedMessage) =>
      crypto.subtle.verify(algorithm, keys.publicKey, signature, fixtureBase(message));

    // This test-only adapter emits a verified observation only after both the
    // signature check against the pinned key and an exact server challenge
    // comparison. No request value selects the key or overrides the record.
    const consume = jest.spyOn(accounts, "consumeVerifiedBrowserOnlyChallenge");
    const verifyAndConsume = async (signed: SignedMessage): Promise<boolean> => {
      const m = signed.message;
      if (m.digest !== await contentDigest(m.body) || !await verifyCryptographically(signed) ||
          m.method !== expectedMessage.method || m.uri !== expectedMessage.uri ||
          m.nonce !== expectedMessage.nonce || m.purpose !== expectedMessage.purpose ||
          m.created !== expectedMessage.created || m.expires !== expectedMessage.expires ||
          m.body !== expectedMessage.body) return false;
      return accounts.consumeVerifiedBrowserOnlyChallenge(principal, {
        ...attested, keyFingerprint: expected.keyFingerprint, audience: expected.audience,
      }, m.expires * 1000);
    };

    return {
      storage, expected, consume, signed: await sign(expectedMessage), sign, verifyAndConsume, verifyCryptographically,
    };
  }

  it("rejects nonce, authority, identity and digest alterations before any consume call", async () => {
    const { signed, consume, expected, storage, verifyAndConsume, verifyCryptographically } = await signedChallengeFixture();
    await expect(verifyCryptographically(signed)).resolves.toBe(true);
    const original = signed.message;
    const differentIdentity = original.body.replace(`user:${expected.ownerUserId}`, "user:other-fixture-owner");
    expect(differentIdentity).not.toBe(original.body);
    const signatureMismatches: Message[] = [
      { ...original, nonce: "bca_fd110920-d0c9-453e-8be5-f366bd8b1da2" },
      { ...original, uri: "https://other.example/synthetic-challenge" },
      { ...original, body: differentIdentity, digest: await contentDigest(differentIdentity) },
    ];
    for (const message of signatureMismatches) {
      const mutated = { ...signed, message };
      await expect(verifyCryptographically(mutated)).resolves.toBe(false);
      await expect(verifyAndConsume(mutated)).resolves.toBe(false);
    }
    const falseDigest = { ...signed, message: { ...original, digest: await contentDigest("different body") } };
    await expect(verifyAndConsume(falseDigest)).resolves.toBe(false);
    // Verify-bytes alone would accept this signature: only the exact-body
    // digest check detects a changed body with an otherwise unchanged base.
    const bodyOnly = { ...signed, message: { ...original, body: differentIdentity } };
    await expect(verifyCryptographically(bodyOnly)).resolves.toBe(true);
    await expect(verifyAndConsume(bodyOnly)).resolves.toBe(false);
    expect(consume).not.toHaveBeenCalled();
    expect(await storage.get(fixtureChallengeKey)).toEqual(expected);
  });

  it("rejects a valid signature over different context even with the pinned key", async () => {
    const { signed, sign, consume, expected, storage, verifyAndConsume, verifyCryptographically } = await signedChallengeFixture();
    const otherBody = signed.message.body.replace(expected.browserEpoch, differentEpoch);
    expect(otherBody).not.toBe(signed.message.body);
    const wrongContext = await sign({ ...signed.message, body: otherBody, digest: await contentDigest(otherBody) });
    await expect(verifyCryptographically(wrongContext)).resolves.toBe(true);
    await expect(verifyAndConsume(wrongContext)).resolves.toBe(false);
    expect(consume).not.toHaveBeenCalled();
    expect(await storage.get(fixtureChallengeKey)).toEqual(expected);
  });

  it("consumes the exact signed challenge once across concurrent and sequential verification", async () => {
    const { signed, expected, storage, verifyAndConsume } = await signedChallengeFixture();
    const outcomes = await Promise.all([verifyAndConsume(signed), verifyAndConsume(signed), verifyAndConsume(signed)]);
    expect(outcomes.filter(Boolean)).toEqual([true]);
    await expect(verifyAndConsume(signed)).resolves.toBe(false);
    expect(storage.committedWrites).toBe(1);
    expect(await storage.get(fixtureChallengeKey)).toEqual({ ...expected, consumedAt: expect.any(String) });
  });
});

describe("Browser-only route composition (no dispatch)", () => {
  it("defaults to denial without a managed host verifier even when a valid record exists", async () => {
    const prepare = prepareBrowserOnlyRoute();
    const { accounts, principal } = await registrationFixture();
    const evidence = fixtureHostProof(principal.userId);
    await expect(prepare({ accounts, authenticate: async () => ({ ...principal, subject: "fixture-owner", scopes: ["mcp:tools"] }) },
      { ...tabsRequest, hostProof: evidence } as typeof tabsRequest))
      .resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
  });

  it("uses only a current stored registration and fresh managed proof at each check", async () => {
    const prepare = prepareBrowserOnlyRoute();
    const { accounts, principal } = await registrationFixture();
    let proofCount = 0;
    const authorities = {
      accounts,
      authenticate: async () => ({ ...principal, subject: "fixture-owner", scopes: ["mcp:tools"] }),
      verifyHost: async () => { proofCount++; return fixtureHostProof(principal.userId); },
    };
    const prepared = await prepare(authorities, tabsRequest);
    expect(prepared.kind).toBe("prepared");
    if (prepared.kind !== "prepared") throw new Error("Route not prepared");
    expect(Object.keys(prepared).sort()).toEqual(["checkBeforeDispatch", "kind"]);
    await expect(prepared.checkBeforeDispatch()).resolves.toEqual({
      kind: "browser-only", runtimeId: guardRuntime, browserEpoch: guardEpoch, connectionGeneration: 1,
    });
    expect(proofCount).toBe(2);
    await expect(accounts.revokeBrowserOnlyRegistration(principal, browserRegistrationId)).resolves.toBe(true);
    await expect(prepared.checkBeforeDispatch()).resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
    expect(proofCount).toBe(3);
  });

  it("does not reuse an earlier preflight for another active registration of the same owner and runtime", async () => {
    const prepare = prepareBrowserOnlyRoute();
    const { accounts, principal, storage, grant } = await registrationFixture();
    await storage.put(`account:browser-only-registration:v1:${otherBrowserRegistrationId}`, {
      ...grant, id: otherBrowserRegistrationId,
    });
    let registrationId: string = browserRegistrationId;
    const authorities = {
      accounts,
      authenticate: async () => ({ ...principal, subject: "fixture-owner", scopes: ["mcp:tools"] }),
      verifyHost: async () => ({ ...fixtureHostProof(principal.userId), registrationId }),
    };
    const prepared = await prepare(authorities, tabsRequest);
    if (prepared.kind !== "prepared") throw new Error("Initial registration was not available");
    await expect(prepared.checkBeforeDispatch()).resolves.toMatchObject({ kind: "browser-only" });

    registrationId = otherBrowserRegistrationId;
    // The replacement is itself authorized. The old preflight cannot transfer
    // to it even though the owner, runtime, epoch and connection match.
    await expect(prepare(authorities, tabsRequest)).resolves.toMatchObject({ kind: "prepared" });
    await expect(prepared.checkBeforeDispatch()).resolves.toEqual({
      kind: "error", code: "RUNTIME_UNAVAILABLE", message: "No such browser runtime is available to this owner.",
    });
  });

  it("rejects a prepared route at the expiration boundary even after recreating the store", async () => {
    const now = "2030-01-01T00:00:00.000Z";
    const expiresAt = "2030-01-01T00:00:01.000Z";
    jest.useFakeTimers({ now: new Date(now) });
    try {
      const prepare = prepareBrowserOnlyRoute();
      const { accounts, principal, storage, grant } = await registrationFixture();
      await storage.put(browserRegistrationKey, { ...grant, expiresAt });
      const authorities = {
        accounts,
        authenticate: async () => ({ ...principal, subject: "fixture-owner", scopes: ["mcp:tools"] }),
        verifyHost: async () => fixtureHostProof(principal.userId),
      };
      const prepared = await prepare(authorities, tabsRequest);
      if (prepared.kind !== "prepared") throw new Error("Unexpired registration was not available");
      await expect(prepared.checkBeforeDispatch()).resolves.toMatchObject({ kind: "browser-only" });

      jest.setSystemTime(new Date(expiresAt));
      await expect(prepared.checkBeforeDispatch()).resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
      await expect(prepare({ ...authorities, accounts: new EdgeAccountStore(storage) }, tabsRequest))
        .resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
      expect(await storage.get(browserRegistrationKey)).toEqual({ ...grant, expiresAt });
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not reuse unchanged host evidence after revocation committed during verification", async () => {
    const prepare = prepareBrowserOnlyRoute();
    const { accounts, principal, storage } = await registrationFixture();
    const evidence = Object.freeze(fixtureHostProof(principal.userId));
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let holdVerification = false;
    const authorities = {
      accounts,
      authenticate: async () => ({ ...principal, subject: "fixture-owner", scopes: ["mcp:tools"] }),
      verifyHost: async () => {
        if (holdVerification) {
          started.resolve();
          await release.promise;
        }
        return evidence;
      },
    };
    const prepared = await prepare(authorities, tabsRequest);
    if (prepared.kind !== "prepared") throw new Error("Active registration was not available");
    await expect(prepared.checkBeforeDispatch()).resolves.toMatchObject({ kind: "browser-only" });

    holdVerification = true;
    const pending = prepared.checkBeforeDispatch();
    try {
      await expect(Promise.race([
        started.promise.then(() => "verifying"),
        pending.then(() => "completed"),
      ])).resolves.toBe("verifying");
      await expect(accounts.revokeBrowserOnlyRegistration(principal, browserRegistrationId)).resolves.toBe(true);
    } finally {
      holdVerification = false;
      release.resolve();
    }
    await expect(pending).resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
    await expect(prepare({ ...authorities, accounts: new EdgeAccountStore(storage) }, tabsRequest))
      .resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
  });

  it("requires a server-held snapshot affinity and rejects stale epochs or replaced connections", async () => {
    const prepare = prepareBrowserOnlyRoute();
    const { accounts, principal } = await registrationFixture();
    const binding = { ownerId: principal.userId, version: 3, runtimeId: guardRuntime, browserEpoch: guardEpoch } as const;
    let proof = { ...fixtureHostProof(principal.userId), browserEpoch: guardEpoch as string, connectionGeneration: 1 as number };
    const authorities = {
      accounts,
      authenticate: async () => ({ ...principal, subject: "fixture-owner", scopes: ["mcp:tools"] }),
      verifyHost: async () => proof,
    };
    const request = { operation: "browser_snapshot", runtimeId: guardRuntime, affinity: binding };
    await expect(prepare(authorities, request)).resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
    const snapshotAuthorities = { ...authorities, readSnapshotAffinity: async () => binding };
    const prepared = await prepare(snapshotAuthorities, request);
    expect(prepared.kind).toBe("prepared");
    if (prepared.kind !== "prepared") throw new Error("Route not prepared");
    await expect(prepared.checkBeforeDispatch()).resolves.toMatchObject({ kind: "browser-only" });
    proof = { ...proof, browserEpoch: differentEpoch };
    await expect(prepared.checkBeforeDispatch()).resolves.toMatchObject({ kind: "error", code: "BROWSER_SESSION_STALE" });
    proof = { ...proof, browserEpoch: guardEpoch, connectionGeneration: 2 };
    await expect(prepared.checkBeforeDispatch()).resolves.toMatchObject({ kind: "error", code: "BROWSER_SESSION_STALE" });
  });

  it("denies unavailable, out-of-scope or inconsistent inputs and does not choose a fallback", async () => {
    const prepare = prepareBrowserOnlyRoute();
    const { accounts, principal, storage } = await registrationFixture();
    let proof = { ...fixtureHostProof(principal.userId), ownerId: principal.userId as string,
      registrationId: browserRegistrationId as string };
    const authorities = {
      accounts,
      authenticate: async () => ({ ...principal, subject: "fixture-owner", scopes: ["mcp:tools"] }),
      verifyHost: async () => proof,
    };
    for (const operation of ["browser_evaluate", "run_command", "read_file"]) {
      await expect(prepare(authorities, { ...tabsRequest, operation })).resolves.toMatchObject({ kind: "error", code: "CAPABILITY_UNSUPPORTED" });
    }
    await expect(prepare(authorities, { operation: "browser_tabs" })).resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
    proof = { ...proof, ownerId: "some-other-owner" };
    await expect(prepare(authorities, tabsRequest)).resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
    proof = { ...proof, ownerId: principal.userId, registrationId: otherBrowserRegistrationId };
    await expect(prepare(authorities, tabsRequest)).resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
    proof = { ...proof, registrationId: browserRegistrationId };
    const prepared = await prepare(authorities, tabsRequest);
    if (prepared.kind !== "prepared") throw new Error("Route not prepared");
    storage.failRead = true;
    await expect(prepared.checkBeforeDispatch()).resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
  });
});

describe("Edge Owner OAuth durable state", () => {
  it("uses one-shot codes, revokes access and never persists raw secrets", async () => {
    const storage = new TransactionalMemoryStorage();
    const ownerSecret = "x".repeat(32);
    const firstPassword = "4$Z!";
    const secondPassword = "§";
    const oauth = new EdgeOwnerOAuth(storage, {
      ownerSecret,
      publicBaseUrl: new URL("https://edge.example/"),
      mcpPath: "/mcp",
      scopes: ["mcp:tools"],
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 2592000,
      resourceName: "MCP Access Stack",
    });

    const accounts = new EdgeAccountStore(storage);
    const legacyUser = await accounts.createSingleUserIdentity("Rafael");
    await oauth.recoverAccess(firstPassword);

    const registered = await oauth.handle(jsonRequest("https://edge.example/register", {
      client_name: "ChatGPT",
      redirect_uris: ["https://chatgpt.com/connector/oauth/test-client"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }));
    expect(registered?.status).toBe(201);
    const client = await registered!.json() as { client_id: string };

    const verifier = "pkce-verifier-abcdefghijklmnopqrstuvwxyz0123456789";
    const challenge = await sha256Base64Url(verifier);
    const authorize = await oauth.handle(formRequest("https://edge.example/authorize", {
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://chatgpt.com/connector/oauth/test-client",
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "mcp:tools",
      state: "state-1",
      resource: "https://edge.example/mcp",
      owner_password: firstPassword,
    }));
    expect(authorize?.status).toBe(302);
    const location = new URL(authorize!.headers.get("location")!);
    const code = location.searchParams.get("code")!;
    expect(location.searchParams.get("state")).toBe("state-1");

    const tokenFields = {
      grant_type: "authorization_code",
      client_id: client.client_id,
      code,
      redirect_uri: "https://chatgpt.com/connector/oauth/test-client",
      code_verifier: verifier,
      resource: "https://edge.example/mcp",
    };
    const tokenResponse = await oauth.handle(formRequest("https://edge.example/token", tokenFields));
    expect(tokenResponse?.status).toBe(200);
    const tokens = await tokenResponse!.json() as { access_token: string; refresh_token: string; scope: string };

    const replay = await oauth.handle(formRequest("https://edge.example/token", tokenFields));
    expect(replay?.status).toBe(400);
    expect(await replay!.json()).toEqual({ error: "invalid_grant" });

    const authenticated = await oauth.authenticate(new Request("https://edge.example/mcp", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    }));
    expect(authenticated).toMatchObject({ scopes: ["mcp:tools"], ownerScope: "owner" });
    expect(authenticated.userId).toBe(legacyUser.id);
    expect(authenticated.subject).toBe(`user:${legacyUser.id}`);
    expectRegistrationStore(accounts);
    const registration = seededBrowserRegistration(legacyUser.id);
    await storage.put(browserRegistrationKey, registration);
    await expect(accounts.resolveActiveBrowserOnlyRegistration(authenticated, browserRegistrationId)).resolves.toEqual(registration);

    const prepare = prepareBrowserOnlyRoute();
    const authorities = {
      accounts,
      authenticate: () => oauth.authenticate(new Request("https://edge.example/mcp", {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      })),
      verifyHost: async () => fixtureHostProof(legacyUser.id),
    };
    const prepared = await prepare(authorities, tabsRequest);
    if (prepared.kind !== "prepared") throw new Error("Authenticated owner did not prepare a route");
    await expect(prepared.checkBeforeDispatch()).resolves.toMatchObject({ kind: "browser-only" });

    const started = Promise.withResolvers<void>();
    const continueVerification = Promise.withResolvers<void>();
    const pending = prepare({
      ...authorities,
      verifyHost: async () => {
        started.resolve();
        await continueVerification.promise;
        return fixtureHostProof(legacyUser.id);
      },
    }, tabsRequest);
    try {
      await expect(Promise.race([
        started.promise.then(() => "verifying"),
        pending.then(() => "completed"),
      ])).resolves.toBe("verifying");
      await oauth.rotateOwnerPassword(secondPassword);
    } finally {
      continueVerification.resolve();
    }
    await expect(pending).resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
    await expect(prepared.checkBeforeDispatch()).resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
    await expect(oauth.authenticate(new Request("https://edge.example/mcp", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    }))).rejects.toMatchObject({ status: 401, oauthError: "invalid_token" });
    const staleRefresh = await oauth.handle(formRequest("https://edge.example/token", {
      grant_type: "refresh_token",
      client_id: client.client_id,
      refresh_token: tokens.refresh_token,
      resource: "https://edge.example/mcp",
    }));
    expect(staleRefresh?.status).toBe(400);
    expect(await staleRefresh!.json()).toEqual({ error: "invalid_grant" });

    const authorizeAgain = await oauth.handle(formRequest("https://edge.example/authorize", {
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://chatgpt.com/connector/oauth/test-client",
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "mcp:tools",
      state: "state-2",
      resource: "https://edge.example/mcp",
      owner_password: secondPassword,
    }));
    expect(authorizeAgain?.status).toBe(302);
    const secondCode = new URL(authorizeAgain!.headers.get("location")!).searchParams.get("code")!;
    const secondTokenResponse = await oauth.handle(formRequest("https://edge.example/token", {
      ...tokenFields,
      code: secondCode,
    }));
    expect(secondTokenResponse?.status).toBe(200);
    const secondTokens = await secondTokenResponse!.json() as { access_token: string; refresh_token: string };

    expect((await oauth.handle(formRequest("https://edge.example/revoke", {
      token: secondTokens.access_token,
      client_id: client.client_id,
    })))?.status).toBe(200);
    await expect(oauth.authenticate(new Request("https://edge.example/mcp", {
      headers: { authorization: `Bearer ${secondTokens.access_token}` },
    }))).rejects.toMatchObject({ status: 401, oauthError: "invalid_token" });

    const persisted = JSON.stringify([...storage.data.entries()]);
    expect(persisted).not.toContain(ownerSecret);
    expect(persisted).not.toContain(firstPassword);
    expect(persisted).not.toContain(secondPassword);
    expect(persisted).not.toContain("passwordSalt");
    expect(persisted).not.toContain("passwordVerifier");
    expect(persisted).not.toContain(tokens.access_token);
    expect(persisted).not.toContain(tokens.refresh_token);
    expect(persisted).not.toContain(secondTokens.access_token);
    expect(persisted).not.toContain(secondTokens.refresh_token);
  });

  it("recovers one rotated refresh within a bounded window without persisting credentials", async () => {
    const storage = new MemoryStorage();
    const oauth = new EdgeOwnerOAuth(storage, {
      ownerSecret: "x".repeat(32),
      publicBaseUrl: new URL("https://edge.example/"),
      mcpPath: "/mcp",
      scopes: ["mcp:tools"],
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 2592000,
      resourceName: "MCP Access Stack",
    });
    await new EdgeAccountStore(storage).createSingleUserIdentity("Owner");
    await oauth.recoverAccess("owner-password");

    const clientResponse = await oauth.handle(jsonRequest("https://edge.example/register", {
      redirect_uris: ["https://chatgpt.com/connector/oauth/refresh-recovery"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }));
    const { client_id } = await clientResponse!.json() as { client_id: string };
    const verifier = "refresh-recovery-pkce-verifier-abcdefghijklmnopqrstuvwxyz";
    const authorize = await oauth.handle(formRequest("https://edge.example/authorize", {
      response_type: "code",
      client_id,
      redirect_uri: "https://chatgpt.com/connector/oauth/refresh-recovery",
      code_challenge: await sha256Base64Url(verifier),
      code_challenge_method: "S256",
      scope: "mcp:tools",
      resource: "https://edge.example/mcp",
      owner_password: "owner-password",
    }));
    const code = new URL(authorize!.headers.get("location")!).searchParams.get("code")!;
    const initial = await oauth.handle(formRequest("https://edge.example/token", {
      grant_type: "authorization_code",
      client_id,
      code,
      redirect_uri: "https://chatgpt.com/connector/oauth/refresh-recovery",
      code_verifier: verifier,
      resource: "https://edge.example/mcp",
    }));
    const first = await initial!.json() as { refresh_token: string };
    const refresh = (token: string, overrides: Record<string, string> = {}) => oauth.handle(
      formRequest("https://edge.example/token", {
        grant_type: "refresh_token", client_id, refresh_token: token,
        resource: "https://edge.example/mcp", ...overrides,
      }),
    );
    const [rotated, overlapping] = await Promise.all([
      refresh(first.refresh_token), refresh(first.refresh_token),
    ]);
    expect(rotated!.status).toBe(200);
    expect(overlapping!.status).toBe(200);
    const second = await rotated!.json() as { refresh_token: string };
    const overlappingTokens = await overlapping!.json() as { refresh_token: string };
    expect(overlappingTokens.refresh_token).toBe(second.refresh_token);
    expect(second.refresh_token).not.toBe(first.refresh_token);

    const retries = await Promise.all([refresh(first.refresh_token), refresh(first.refresh_token)]);
    expect(retries.map((response) => response!.status)).toEqual([200, 200]);
    for (const response of retries) {
      const recovered = await response!.json() as { refresh_token: string };
      expect(recovered.refresh_token).toBe(second.refresh_token);
    }
    const wrongClient = await refresh(first.refresh_token, { client_id: "unknown-client" });
    expect(wrongClient!.status).toBe(400);

    const thirdResponse = await refresh(second.refresh_token);
    expect(thirdResponse!.status).toBe(200);
    const third = await thirdResponse!.json() as { refresh_token: string };
    expect((await refresh(first.refresh_token))!.status).toBe(400);
    expect((await refresh(second.refresh_token))!.status).toBe(200);

    const clock = Date.now();
    const now = jest.spyOn(Date, "now").mockReturnValue(clock);
    try {
      const fourthResponse = await refresh(third.refresh_token);
      expect(fourthResponse!.status).toBe(200);
      const fourth = await fourthResponse!.json() as { refresh_token: string };
      expect((await refresh(third.refresh_token))!.status).toBe(200);

      now.mockReturnValue(clock + 61_000);
      expect((await refresh(third.refresh_token))!.status).toBe(400);
      const fifthResponse = await refresh(fourth.refresh_token);
      expect(fifthResponse!.status).toBe(200);
      const fifth = await fifthResponse!.json() as { refresh_token: string };
      expect((await refresh(fourth.refresh_token, { resource: "https://edge.example/wrong" }))!.status).toBe(400);
      await oauth.handle(formRequest("https://edge.example/revoke", {
        token: fifth.refresh_token, client_id,
      }));
      expect((await refresh(fourth.refresh_token))!.status).toBe(400);
      await oauth.rotateOwnerPassword("new-password");
      expect((await refresh(third.refresh_token))!.status).toBe(400);
    } finally {
      now.mockRestore();
    }

    const serialized = JSON.stringify([...storage.data.entries()]);
    expect(serialized).not.toContain(first.refresh_token);
    expect(serialized).not.toContain(second.refresh_token);
    expect(serialized).not.toContain(third.refresh_token);
  });

  it("rejects an Owner access token immediately after migrating to the historical Rafael identity", async () => {
    const storage = new MemoryStorage();
    const ownerId = "usr_54135447-1418-4a47-a300-3720970e4731";
    const rafaelId = "usr_bd5ee3a9-b231-4062-beb5-b441467cea5b";
    storage.data.set("account:user-ids:v1", [ownerId]);
    storage.data.set(`account:user:${ownerId}`, {
      version: 1,
      id: ownerId,
      displayName: "Owner",
      normalizedName: "owner",
      passwordSalt: "legacy-salt",
      passwordVerifier: "legacy-verifier",
      createdAt: "2026-09-28T00:00:00.000Z",
    });
    storage.data.set("account:user-name:owner", ownerId);

    const oauth = new EdgeOwnerOAuth(storage, {
      ownerSecret: "x".repeat(32),
      publicBaseUrl: new URL("https://edge.example/"),
      mcpPath: "/mcp",
      scopes: ["mcp:tools"],
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 2592000,
      resourceName: "MCP Access Stack",
    });
    const accounts = new EdgeAccountStore(storage);
    const password = "phase-b-access-password";
    await oauth.recoverAccess(password);

    const registered = await oauth.handle(jsonRequest("https://edge.example/register", {
      client_name: "ChatGPT",
      redirect_uris: ["https://chatgpt.com/connector/oauth/phase-b"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }));
    const client = await registered!.json() as { client_id: string };
    const verifier = "phase-b-pkce-verifier-abcdefghijklmnopqrstuvwxyz";
    const challenge = await sha256Base64Url(verifier);
    const authorize = await oauth.handle(formRequest("https://edge.example/authorize", {
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://chatgpt.com/connector/oauth/phase-b",
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "mcp:tools",
      resource: "https://edge.example/mcp",
      owner_password: password,
    }));
    const code = new URL(authorize!.headers.get("location")!).searchParams.get("code")!;
    const tokenResponse = await oauth.handle(formRequest("https://edge.example/token", {
      grant_type: "authorization_code",
      client_id: client.client_id,
      code,
      redirect_uri: "https://chatgpt.com/connector/oauth/phase-b",
      code_verifier: verifier,
      resource: "https://edge.example/mcp",
    }));
    const tokens = await tokenResponse!.json() as { access_token: string; refresh_token: string };

    await expect(oauth.authenticate(new Request("https://edge.example/mcp", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    }))).resolves.toMatchObject({ userId: ownerId });

    await accounts.migrateSingleUserIdentity({
      fromUserId: ownerId,
      toUser: {
        id: rafaelId,
        displayName: "Rafael",
        createdAt: "2026-09-26T20:05:35.707Z",
      },
    });
    await oauth.activateSingleUser(rafaelId);
    const versionAfterCutover = await oauth.viewerCredentialVersion();
    await oauth.activateSingleUser(rafaelId);
    expect(await oauth.viewerCredentialVersion()).toBe(versionAfterCutover);

    await expect(oauth.authenticate(new Request("https://edge.example/mcp", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    }))).rejects.toMatchObject({ status: 401, oauthError: "invalid_token" });
    await expect(oauth.authenticateViewer(password)).resolves.toMatchObject({
      userId: rafaelId,
    });
    expect(await accounts.getUser(ownerId)).toBeNull();
    expect(await accounts.getUser(rafaelId)).toMatchObject({
      id: rafaelId,
      displayName: "Rafael",
      version: 2,
    });
  });
});

function jsonRequest(url: string, body: unknown): Request {
  return new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

function formRequest(url: string, fields: Record<string, string>): Request {
  return new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields) });
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}