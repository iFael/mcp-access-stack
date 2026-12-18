import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { EdgeAccountStore, type AccountStorage } from "../src/control-plane/account-store.js";
import {
  prepareBrowserOnlyPublicPin,
  type TrustedBrowserOnlyPublicPinScope,
} from "../src/control-plane/browser-only-public-pin.js";

const registrationId = "brg_80fcbb77-44de-4bee-b1d0-78f77091ac9b";
const grantKey = `account:browser-only-registration:v1:${registrationId}`;
const now = new Date("2030-01-01T00:00:00.000Z");
const leaseEnd = "2030-02-01T00:00:00.000Z";
const noPin = { state: "absent" } as const;
type PublicFixture = { bytes: Uint8Array<ArrayBuffer>; fingerprint: string };
let first: PublicFixture;
let second: PublicFixture;

async function fingerprint(bytes: Uint8Array<ArrayBuffer>) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    byte => byte.toString(16).padStart(2, "0")).join("");
}

async function ephemeralPublicKey(): Promise<PublicFixture> {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as CryptoKeyPair;
  expect(pair.privateKey.extractable).toBe(false);
  const bytes = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  return { bytes, fingerprint: await fingerprint(bytes) };
}

class FixtureStorage implements AccountStorage {
  private readonly rows = new Map<string, unknown>();
  writes = 0;
  async get<T>(key: string) { return this.rows.get(key) as T | undefined; }
  async put<T>(key: string, value: T) { this.writes++; this.rows.set(key, structuredClone(value)); }
  async delete(key: string) { this.writes++; return this.rows.delete(key); }
  transaction<T>(read: (storage: AccountStorage) => Promise<T>): Promise<T> { return read(this); }
}

async function fixture() {
  const storage = new FixtureStorage();
  const accounts = new EdgeAccountStore(storage);
  const owner = await accounts.createSingleUserIdentity("Synthetic public pin owner");
  const principal = { userId: owner.id, ownerScope: "owner" } as const;
  const grant = { version: 1, id: registrationId, ownerUserId: owner.id, routeClass: "browser-only", expiresAt: leaseEnd };
  await storage.put(grantKey, grant);
  const scope: TrustedBrowserOnlyPublicPinScope = {
    registrationId, runtimeId: "rt_10000000-2000-4000-8000-100000000001",
    auxiliaryInventoryId: "inventory:fixture-vm", audience: "https://edge.example.test/connector",
    keyFingerprint: first.fingerprint, expiresAt: "2030-01-10T00:00:00.000Z",
  };
  return { accounts, storage, principal, grant, scope };
}

beforeAll(async () => {
  [first, second] = await Promise.all([ephemeralPublicKey(), ephemeralPublicKey()]);
});
beforeEach(() => { jest.useFakeTimers({ now }); });
afterEach(() => { jest.useRealTimers(); });

describe("internal public pin proposal, not an enrollment or write", () => {
  it("projects a canonical public key, trusted scope and owner without any persistence", async () => {
    const { accounts, storage, principal, scope } = await fixture();
    const before = storage.writes;
    const candidate = first.bytes.slice();
    const proposal = await prepareBrowserOnlyPublicPin(accounts, principal, scope, candidate, noPin, null);
    if (!proposal) throw new Error("Expected initial public pin proposal");
    expect(proposal).toEqual({
      expectedKeyVersion: null,
      next: {
        version: 2, ownerUserId: principal.userId, ...scope, purpose: "browser-only",
        keyVersion: 1, publicKeySpkiDer: first.bytes,
      },
    });
    candidate.fill(0);
    expect(proposal.next.publicKeySpkiDer).toEqual(first.bytes);
    expect(storage.writes).toBe(before);
  });

  it("denies invalid DER, a noncanonical length, or a mismatched SHA-256 fingerprint", async () => {
    const { accounts, storage, principal, scope } = await fixture();
    const before = storage.writes;
    const invalid = first.bytes.slice();
    invalid[0] = invalid[0]! ^ 1;
    const longer = new Uint8Array([...first.bytes, 0]);
    for (const [key, expected] of [
      [invalid, { ...scope, keyFingerprint: await fingerprint(invalid) }],
      [longer, { ...scope, keyFingerprint: await fingerprint(longer) }],
      [first.bytes, { ...scope, keyFingerprint: second.fingerprint }],
    ] as const) {
      await expect(prepareBrowserOnlyPublicPin(accounts, principal, expected, key, noPin, null)).resolves.toBeNull();
    }
    expect(storage.writes).toBe(before);
  });

  it("denies a non-owner, noncanonical scope, expired grant or scope beyond the grant", async () => {
    const { accounts, storage, principal, grant, scope } = await fixture();
    await expect(prepareBrowserOnlyPublicPin(accounts, { userId: principal.userId }, scope, first.bytes, noPin, null)).resolves.toBeNull();
    await expect(prepareBrowserOnlyPublicPin(accounts, { ...principal, userId: "usr_10000000-2000-4000-8000-100000000099" },
      scope, first.bytes, noPin, null)).resolves.toBeNull();
    for (const bad of [
      { ...scope, audience: "HTTPS://edge.example.test/connector" },
      { ...scope, audience: "https://edge.example.test/connector?" },
      { ...scope, runtimeId: scope.runtimeId.toUpperCase() },
      { ...scope, auxiliaryInventoryId: " inventory:fixture-vm" },
      { ...scope, expiresAt: "2030-03-01T00:00:00.000Z" },
      { ...scope, expiresAt: now.toISOString() },
    ]) {
      await expect(prepareBrowserOnlyPublicPin(accounts, principal, bad, first.bytes, noPin, null)).resolves.toBeNull();
    }
    for (const retired of [
      { ...grant, expiresAt: now.toISOString() },
      { ...grant, revokedAt: now.toISOString() },
      { ...grant, routeClass: "primary" },
    ]) {
      await storage.put(grantKey, retired);
      const before = storage.writes;
      await expect(prepareBrowserOnlyPublicPin(accounts, principal, scope, first.bytes, noPin, null)).resolves.toBeNull();
      expect(storage.writes).toBe(before);
    }
  });

  it("only proposes the next CAS version for a different key, without silently transferring its scope", async () => {
    const { accounts, storage, principal, scope } = await fixture();
    const initial = await prepareBrowserOnlyPublicPin(accounts, principal, scope, first.bytes, noPin, null);
    if (!initial) throw new Error("Expected initial public pin proposal");
    const before = storage.writes;
    const current = { state: "present", record: initial.next } as const;
    const rotated = { ...scope, keyFingerprint: second.fingerprint };
    await expect(prepareBrowserOnlyPublicPin(accounts, principal, rotated, second.bytes, current, 1)).resolves.toEqual({
      expectedKeyVersion: 1, next: { ...initial.next, keyVersion: 2, keyFingerprint: second.fingerprint, publicKeySpkiDer: second.bytes },
    });
    for (const stale of [null, 0, 2, Number.MAX_SAFE_INTEGER]) {
      await expect(prepareBrowserOnlyPublicPin(accounts, principal, rotated, second.bytes, current, stale)).resolves.toBeNull();
    }
    await expect(prepareBrowserOnlyPublicPin(accounts, principal, scope, first.bytes, current, 1)).resolves.toBeNull();
    for (const blocked of [
      { ...initial.next, version: 1 },
      { ...initial.next, ownerUserId: "usr_10000000-2000-4000-8000-100000000099" },
      { ...initial.next, registrationId: "brg_10000000-2000-4000-8000-100000000099" },
      { ...initial.next, runtimeId: "rt_10000000-2000-4000-8000-100000000099" },
      { ...initial.next, auxiliaryInventoryId: "inventory:other-fixture" },
      { ...initial.next, audience: "https://edge.example.test/other-connector" },
      { ...initial.next, purpose: "primary" },
      { ...initial.next, publicKeySpkiDer: second.bytes },
      { ...initial.next, expiresAt: now.toISOString() },
    ]) {
      await expect(prepareBrowserOnlyPublicPin(accounts, principal, rotated, second.bytes,
        { state: "present", record: blocked }, 1)).resolves.toBeNull();
    }
    await expect(prepareBrowserOnlyPublicPin(accounts, principal, rotated, second.bytes, { state: "unknown" }, null)).resolves.toBeNull();
    expect(storage.writes).toBe(before);
  });
});
