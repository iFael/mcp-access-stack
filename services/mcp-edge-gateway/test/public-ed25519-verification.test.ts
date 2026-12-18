import { beforeAll, describe, expect, it } from "@jest/globals";
import { EdgeAccountStore, type AccountStorage } from "../src/control-plane/account-store.js";
import { prepareRegisteredBrowserOnlyRoute } from "../src/control-plane/browser-only-route-policy.js";

// Public fixture from RFC 9421, B.1.4 (SPKI) and B.2.6 (message and signature).
// https://www.rfc-editor.org/rfc/rfc9421.html#appendix-B.1.4
// https://www.rfc-editor.org/rfc/rfc9421.html#appendix-B.2.6
const publicSpki = decodeBase64("MCowBQYDK2VwAyEAJrQLj5P/89iXES9+vFgrIy29clF9CC/oPPsw3c5D0bs=");
const signature = decodeBase64(
  "wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==",
);
const base = new TextEncoder().encode([
  '"date": Tue, 20 Apr 2021 02:07:55 GMT',
  '"@method": POST',
  '"@path": /foo',
  '"@authority": example.com',
  '"content-type": application/json',
  '"content-length": 18',
  '"@signature-params": ("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"',
].join("\n"));

// A different valid public key: RFC 8032, section 7.1, TEST 1.
// https://www.rfc-editor.org/rfc/rfc8032.html#section-7.1
const otherPublicKey = Uint8Array.from(
  "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a".match(/../g) ?? [],
  byte => Number.parseInt(byte, 16),
);

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

function flippedFirstByte(value: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const copy = value.slice();
  copy[0] = copy[0]! ^ 1;
  return copy;
}

describe("Native Web Crypto verifies a public Ed25519 RFC vector offline", () => {
  const algorithm = { name: "Ed25519" };
  let publicKey: CryptoKey;

  beforeAll(async () => {
    publicKey = await crypto.subtle.importKey("spki", publicSpki, algorithm, false, ["verify"]);
  });

  it("accepts the exact RFC 9421 signature base and signature", async () => {
    expect(publicKey.type).toBe("public");
    expect(publicKey.usages).toEqual(["verify"]);
    await expect(crypto.subtle.verify(algorithm, publicKey, signature, base)).resolves.toBe(true);
  });

  it("rejects a one-byte change in the signature base", async () => {
    await expect(crypto.subtle.verify(algorithm, publicKey, signature, flippedFirstByte(base))).resolves.toBe(false);
  });

  it("rejects a one-byte change in the signature", async () => {
    await expect(crypto.subtle.verify(algorithm, publicKey, flippedFirstByte(signature), base)).resolves.toBe(false);
  });

  it("rejects the unchanged signature base and signature with a different valid public key", async () => {
    const wrongKey = await crypto.subtle.importKey("raw", otherPublicKey, algorithm, false, ["verify"]);
    await expect(crypto.subtle.verify(algorithm, wrongKey, signature, base)).resolves.toBe(false);
  });
});

const testRuntime = "rt_6deb6bd6-aef4-4b01-9906-5f451649363f";
const otherRuntime = "rt_bd9234ab-1234-4fed-89ab-563412345678";
const epoch = "87b58f5a-2e03-4689-8743-f62cf9b36f87";
const testRegistration = "brg_80fcbb77-44de-4bee-b1d0-78f77091ac9b";
const otherRegistration = "brg_08dc7a4c-4fa6-4c0a-84e1-c5eed3569dee";
const readOperation = "browser_tabs";

// Local sequential storage for the existing account-store API. This fixture
// does not test concurrent commits, challenge consumption, or live storage.
class LocalAccountStorage implements AccountStorage {
  private readonly rows = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> { return this.rows.get(key) as T | undefined; }
  async put<T>(key: string, value: T): Promise<void> { this.rows.set(key, structuredClone(value)); }
  async delete(key: string): Promise<boolean> { return this.rows.delete(key); }
  async transaction<T>(read: (storage: AccountStorage) => Promise<T>): Promise<T> { return read(this); }
}

async function routeFixture() {
  const storage = new LocalAccountStorage();
  const accounts = new EdgeAccountStore(storage);
  const owner = await accounts.createSingleUserIdentity("Synthetic browser owner");
  const principal = {
    ownerScope: "owner", userId: owner.id, subject: `user:${owner.id}`, scopes: ["mcp:tools"],
  } as const;
  const algorithm = { name: "Ed25519" };
  const matchingKey = await crypto.subtle.importKey("spki", publicSpki, algorithm, false, ["verify"]);
  const otherKey = await crypto.subtle.importKey("raw", otherPublicKey, algorithm, false, ["verify"]);
  const pins = new Map([
    [testRuntime, { registrationId: testRegistration, key: matchingKey }],
    [otherRuntime, { registrationId: otherRegistration, key: otherKey }],
  ]);
  for (const { registrationId } of pins.values()) {
    await storage.put(`account:browser-only-registration:v1:${registrationId}`, {
      version: 1, id: registrationId, ownerUserId: owner.id, routeClass: "browser-only",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
  }
  const authorities = {
    accounts,
    authenticate: async () => ({ ...principal, scopes: [...principal.scopes] }),
    // Server-owned pins are simulated. The RFC signature is actually checked
    // against the selected pin. It does not sign an owner, runtime, or nonce.
    verifyHost: async ({ ownerId, runtimeId }: { ownerId: string; runtimeId: string }) => {
      const pin = pins.get(runtimeId);
      if (ownerId !== owner.id || !pin || !await crypto.subtle.verify(algorithm, pin.key, signature, base)) return null;
      return {
        registrationId: pin.registrationId, ownerId: owner.id, routeClass: "browser-only" as const,
        runtimeId, browserEpoch: epoch, connectionGeneration: 1,
      };
    },
  };
  return { authorities, accounts, principal };
}

describe("Offline route composition with an RFC signature and synthetic pinned registrations", () => {
  it("prepares the fixture route when the registered pin verifies and its grant is active", async () => {
    const { authorities } = await routeFixture();
    const result = await prepareRegisteredBrowserOnlyRoute(authorities, { operation: readOperation, runtimeId: testRuntime });
    expect(result.kind).toBe("prepared");
    if (result.kind !== "prepared") throw new Error("Fixture route was not prepared");
    await expect(result.checkBeforeDispatch()).resolves.toMatchObject({ kind: "browser-only", runtimeId: testRuntime });
  });

  it("denies another active registration whose pin does not verify, ignoring untrusted key hints", async () => {
    const { authorities, accounts, principal } = await routeFixture();
    await expect(accounts.resolveActiveBrowserOnlyRegistration(principal, otherRegistration))
      .resolves.toMatchObject({ id: otherRegistration });
    const hints = {
      operation: readOperation, runtimeId: otherRuntime, registrationId: testRegistration,
      publicKey: publicSpki, signature,
    };
    await expect(prepareRegisteredBrowserOnlyRoute(authorities, hints))
      .resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
  });

  it("denies a revoked grant even when the same pinned public key still verifies", async () => {
    const { authorities, accounts, principal } = await routeFixture();
    const hints = { operation: readOperation, runtimeId: testRuntime };
    await expect(prepareRegisteredBrowserOnlyRoute(authorities, hints)).resolves.toMatchObject({ kind: "prepared" });
    await expect(accounts.revokeBrowserOnlyRegistration(principal, testRegistration)).resolves.toBe(true);
    await expect(prepareRegisteredBrowserOnlyRoute(authorities, hints))
      .resolves.toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
  });
});
