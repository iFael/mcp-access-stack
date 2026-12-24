import { beforeAll, describe, expect, it, jest } from "@jest/globals";
import { SignJWT } from "edge-browser-jose";
import { pendingBrowserOnlyEnrollmentKey } from "../src/control-plane/account-store.js";
import { EdgeOwnerOAuth } from "../src/control-plane/owner-oauth.js";
import { readBrowserOnlyInitialEnrollmentPolicy, AUXILIARY_SLOT_AUTHORITY_KEY } from "../src/control-plane/runtime.js";
import {
  browserOnlyAuthenticatedProofChallengeKey, browserOnlyChallengeRequestLedgerKey, browserOnlyInitialProofChallengeKey,
  planBrowserOnlyInitialProofChallenge, readCurrentBrowserOnlyInitialProofContext,
  type BrowserOnlyChallengeRequestLedger, type BrowserOnlyInitialProofChallenge, type PendingBrowserOnlyEnrollment,
} from "../src/control-plane/browser-only-pending-enrollment.js";
import { issueBrowserOnlyChallengeFromRequest } from "../src/control-plane/browser-only-challenge-request.js";
import { BROWSER_ONLY_SITE_AUTHORITY_KEY } from "../src/control-plane/browser-only-connector.js";
import { EdgeAccountStore, type AccountStorage } from "../src/control-plane/account-store.js";
import {
  takeBrowserOnlyUnattachedReservationWitness,
  verifyAndBindBrowserOnlyInitialProof,
  verifyAndConsumeBrowserOnlyInitialProof,
  verifyAndConsumeBrowserOnlyProof,
  verifyBrowserOnlyProof,
  type BrowserOnlyProofExpectation,
} from "../src/control-plane/browser-only-proof-verifier.js";

jest.unstable_mockModule("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
  DurableObject: class { constructor(protected readonly ctx: unknown) {} },
}), { virtual: true });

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
  const config = {
    MCP_PUBLIC_BASE_URL: origin, MCP_BROWSER_ONLY_AUX_SLOT: JSON.stringify(settings),
    MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT: deadline,
  };
  const policy = readBrowserOnlyInitialEnrollmentPolicy(config);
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
  return { storage, slotRow, config, policy, challengeKey, initial, claims, sign, signedUntil,
    consume: (proof: unknown) => verifyAndConsumeBrowserOnlyInitialProof(storage, policy, initial.attemptId, proof),
    bind: (proof: unknown) => verifyAndBindBrowserOnlyInitialProof(storage, policy, initial.attemptId, proof) };
}

const panelPassword = "fixture password for canonical v2 proof owner";

async function auxiliaryLaneFixture(
  existing?: Awaited<ReturnType<typeof initialV2Exchange>>,
  gate?: import("../src/control-plane/browser-only-wire.js").BrowserOnlyProtectedWireGate,
) {
  const f = existing ?? await initialV2Exchange();
  const { BrowserOnlyConnectorLane, BROWSER_ONLY_CONNECTOR_TAG } =
    await import("../src/control-plane/browser-only-connector.js");
  const { default: worker, createEdgeWorker, McpSession } = await import("../src/index.js");
  const mockSocket = (initial: unknown) => {
    let value = initial;
    return {
      readyState: 1, send: jest.fn((_frame: string) => {}), close: jest.fn(),
      deserializeAttachment: jest.fn(() => value),
      serializeAttachment: jest.fn((attachment: unknown) => { value = attachment; }),
    };
  };
  const primary = mockSocket({ role: "connector", ready: true, protocolVersion: 3 });
  const auxiliary = mockSocket(null);
  let fixtureSocket = auxiliary;
  let proof: unknown = await f.sign();
  let attemptId = f.initial.attemptId;
  const readProof = jest.fn(() => ({ attemptId, proof }));
  const openPair = jest.fn(() => ({ socket: fixtureSocket as unknown as WebSocket, response: new Response(null, { status: 204 }) }));
  const ctx = {
    storage: f.storage,
    blockConcurrencyWhile: jest.fn((callback: () => Promise<void>) => callback()),
    getWebSockets: jest.fn((tag: string) => tag === "connector" ? [primary] : []),
    acceptWebSocket: jest.fn(), waitUntil: jest.fn(),
  };
  const env = { ...f.config, MCP_EDGE_ENABLED: "true", MCP_OWNER_TOKEN: panelPassword, MCP_OWNER_OAUTH_SCOPES: "workspaces:read",
    MCP_OWNER_ACCESS_TOKEN_TTL_SECONDS: "60", MCP_OWNER_REFRESH_TOKEN_TTL_SECONDS: "600", MCP_OWNER_RESOURCE_NAME: "V2 fixture",
    MCP_SESSION: { idFromName: jest.fn(() => "fixture"), get: jest.fn(() => session) } };
  const lane = new BrowserOnlyConnectorLane(f.storage, env, { readProof, openPair });
  const session = new McpSession(ctx as never, env as never, lane, gate);
  await ctx.blockConcurrencyWhile.mock.results[0]?.value;
  const request = () => new Request(f.initial.audience + "?protocol=3", {
    headers: { upgrade: "websocket", "x-mcp-connector-role": "browser-only" },
  });
  const authenticate = async () => ({
    ownerScope: "owner" as const, userId: f.initial.ownerUserId, subject: "fixture-principal", scopes: ["workspaces:read"],
  });
  return { ...f, BROWSER_ONLY_CONNECTOR_TAG, worker, wireWorker: createEdgeWorker(gate), env, ctx, lane, session, primary, auxiliary, request,
    attach: () => lane.accept(request(), (socket, tags) => { ctx.acceptWebSocket(socket, tags); }),
    authenticate, readProof, openPair, selectSocket: (socket: typeof auxiliary) => { fixtureSocket = socket; },
    makeAuxiliarySocket: () => mockSocket(null),
    selectProof: (value: unknown, nextAttemptId = f.initial.attemptId) => { proof = value; attemptId = nextAttemptId; },
    send: () => lane.sendBrowserTabs(authenticate, f.initial.runtimeId) };
}

async function seedPanelContract(storage: Awaited<ReturnType<typeof initialV2Exchange>>["storage"]): Promise<void> {
  const { EXPECTED_MCP_CONTRACT_REVISION, MCP_CONTRACT_ROLLOUT_STORAGE_KEY } = await import("../src/contract-compatibility.js");
  const { persistMcpCatalogSnapshot } = await import("../src/control-plane/active-catalog.js");
  const { EDGE_BUILD_MCP_CATALOG } = await import("../src/control-plane/runtime.js");
  // The real admin handler requires the catalog and rollout before DO startup.
  await persistMcpCatalogSnapshot(storage, EDGE_BUILD_MCP_CATALOG);
  await storage.put(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, {
    version: 1, activeContractRevision: EXPECTED_MCP_CONTRACT_REVISION,
  });
}

async function prepareOwnerPanelRevocation(f: Awaited<ReturnType<typeof auxiliaryLaneFixture>>): Promise<() => Promise<Response>> {
  const origin = f.config.MCP_PUBLIC_BASE_URL;
  const post = (path: string, body: Record<string, string>, cookie?: string) =>
    f.session.fetch(new Request(origin + path, { method: "POST",
      headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded",
        ...(cookie ? { cookie } : {}) },
      body: new URLSearchParams(body) }));
  const login = await post("/admin/devices", { owner_password: panelPassword });
  expect(login.status).toBe(303);
  const cookie = login.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  const path = "/admin/devices/browser-slot";
  const preview = await post(path, { action: "begin_revoke" }, cookie);
  expect(preview.status).toBe(200);
  const html = await preview.text();
  const operationId = /name="operation_id" value="([0-9a-f-]{36})"/u.exec(html)?.[1];
  const digest = /name="confirmation_digest" value="([0-9a-f]{64})"/u.exec(html)?.[1];
  if (!operationId || !digest) throw new Error("expected owner-confirmed revocation form");
  return () => post(path, { action: "revoke", operation_id: operationId,
    confirmation_digest: digest, owner_password: panelPassword }, cookie);
}

describe("browser-only Viewer JPEG before the first byte", () => {
  it.each(["healthy", "owner panel", "view grant"] as const)(
    "keeps the existing Viewer on one B lease, including %s after reply", async outcome => {
      jest.useFakeTimers({ now: observedAt });
      try {
        const issuer = await authenticatedRequestFixture();
        await seedPanelContract(issuer.storage);
        await issuer.storage.delete(issuer.challengeKey);
        const issued = await issuer.issue(await issuer.proofFor());
        if (issued.kind !== "issued") throw new Error("Expected a host challenge");
        const f = await auxiliaryLaneFixture(issuer);
        f.selectProof(await issuer.possession(issued.challenge), issued.challenge.attemptId);
        expect((await f.attach()).status).toBe(204);
        const { EXPECTED_MCP_CONTRACT_REVISION } = await import("../src/contract-compatibility.js");
        f.primary.serializeAttachment({ role: "connector", ready: true, protocolVersion: 3,
          contractCompatible: true, runtime: { version: 1, catalogContractRevision: EXPECTED_MCP_CONTRACT_REVISION,
            connectorInstanceId: "12000000-2000-4000-8000-000000000009", connectionGeneration: 1,
            browserEpoch: "12000000-2000-4000-8000-000000000010", processStartedAt: new Date(observedAt).toISOString(),
            toolSetRevision: "a".repeat(64), toolCount: 1, serverVersion: "1.0.0", nodePid: 1, hostPid: 1 } });
        f.primary.serializeAttachment.mockClear();

        const principal = await f.authenticate();
        const grant = Object.freeze({
          purpose: "view-frame" as const, ownerUserId: principal.userId, sessionRef: "only-this-viewer",
          runtimeId: f.initial.runtimeId, browserEpoch: issued.challenge.browserEpoch,
          connectionGeneration: issued.challenge.connectionGeneration, attemptId: issued.challenge.attemptId,
          slotRevision: f.slotRow.revision, taskId: "task-b", tabId: "tab-b", expiresAtMs: observedAt + 3_000,
        });
        const viewKey = "fixture:explicit-b-frame-grant";
        await f.storage.put(viewKey, grant);
        const authority = {
          authenticate: async () => grant,
          checkGrant: jest.fn(async (tx: Pick<AccountStorage, "get">, expected: typeof grant) =>
            JSON.stringify(await tx.get(viewKey)) === JSON.stringify(expected)),
        };
        // Only a payload sentinel; this does not run a browser or decode pixels.
        const jpeg = Uint8Array.of(255, 216, 255, 217);
        const source = jest.fn(async (socket: WebSocket, request: { requestId: string }, _signal: AbortSignal) => ({
          socket, requestId: request.requestId, jpeg,
        }));
        const legacy = jest.fn(async () => new Response("legacy"));
        const { BrowserLiveViewer } = await import("../src/control-plane/browser-live-viewer.js");
        const viewer = new BrowserLiveViewer(f.storage, {
          authenticate: async () => null, credentialVersion: async () => "",
          registerViewerDevice: async () => "", viewerDeviceAuthorized: async () => false,
          blockLegacyRuntime: async scope => scope.runtimeId === grant.runtimeId,
          authorizeSource: async () => false, frame: legacy,
          browserOnlyFrame: (request, scope) => f.lane.requestBrowserOnlyViewerFrame(scope, authority, source, request.signal),
        });
        const response = await viewer.handle(new Request(
          f.config.MCP_PUBLIC_BASE_URL + "/viewer/runtime/" + grant.runtimeId + "/" + grant.browserEpoch + "/" +
          grant.taskId + "/" + grant.tabId + "/frame?afterSeq=0",
        ));
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("content-type")).toBe("image/jpeg");
        expect(source).toHaveBeenCalledTimes(1);
        expect(source.mock.calls[0]?.[0]).toBe(f.auxiliary);
        // Response creation must not pull/prefetch body data.
        expect(authority.checkGrant).toHaveBeenCalledTimes(1);

        if (outcome === "owner panel") {
          const confirm = await prepareOwnerPanelRevocation(f);
          expect((await confirm()).status).toBe(303);
          expect(await f.storage.get(AUXILIARY_SLOT_AUTHORITY_KEY))
            .toMatchObject({ state: "revoked", revision: f.slotRow.revision + 1 });
        } else if (outcome === "view grant") {
          await f.lane.runAuthorityMutation(() => f.storage.transaction(tx => tx.delete(viewKey)));
          expect(await f.storage.get(viewKey)).toBeUndefined();
          expect(f.auxiliary.close).not.toHaveBeenCalled();
        }

        const primaryLookups = f.ctx.getWebSockets.mock.calls.length;
        const bytes = new Uint8Array(await response.arrayBuffer());
        expect(bytes).toEqual(outcome === "healthy" ? jpeg : new Uint8Array());
        if (outcome !== "owner panel") expect(authority.checkGrant).toHaveBeenCalledTimes(2);
        expect(f.ctx.getWebSockets).toHaveBeenCalledTimes(primaryLookups);
        expect(legacy).not.toHaveBeenCalled();
        expect(f.primary.send).not.toHaveBeenCalled();
        expect(f.primary.close).not.toHaveBeenCalled();
        expect(f.primary.serializeAttachment).not.toHaveBeenCalled();
        expect(f.ctx.acceptWebSocket).toHaveBeenCalledTimes(1);
      } finally { jest.useRealTimers(); }
    },
  );
});

describe("browser-only Viewer wire lifetime on the bound Durable Object socket", () => {
  it.each(["owner panel", "view consent", "disconnect", "expiry", "client cancel"] as const)(
    "terminates the claimed stream after %s and does not reuse its grant", async outcome => {
      jest.useFakeTimers({ now: observedAt });
      try {
        const issuer = await authenticatedRequestFixture();
        await seedPanelContract(issuer.storage);
        await issuer.storage.delete(issuer.challengeKey);
        const issued = await issuer.issue(await issuer.proofFor());
        if (issued.kind !== "issued") throw new Error("Expected a host challenge");
        const f = await auxiliaryLaneFixture(issuer);
        f.selectProof(await issuer.possession(issued.challenge), issued.challenge.attemptId);
        expect((await f.attach()).status).toBe(204);

        const grant = Object.freeze({
          purpose: "view-frame" as const, ownerUserId: f.initial.ownerUserId, sessionRef: "wire-viewer",
          grantId: crypto.randomUUID(), registrationId: f.initial.registrationId,
          runtimeId: f.initial.runtimeId, browserEpoch: issued.challenge.browserEpoch,
          connectionGeneration: issued.challenge.connectionGeneration, attemptId: issued.challenge.attemptId,
          slotRevision: f.slotRow.revision, taskId: "task-b", tabId: "tab-b", expiresAtMs: observedAt + 3_000,
        });
        const viewKey = "fixture:view-consent";
        // Test-only exact immutable identity. Do not mistake this fixture
        // for a production authority that issues or renews Viewer consent.
        const claimKey = (value: typeof grant) => "fixture:wire-view-claim:" + JSON.stringify([
          value.purpose, value.grantId, value.registrationId, value.ownerUserId, value.sessionRef, value.runtimeId, value.browserEpoch,
          value.slotRevision, value.connectionGeneration, value.attemptId, value.taskId, value.tabId,
          value.expiresAtMs,
        ]);
        let selectedGrant = grant;
        await f.storage.put(viewKey, grant);
        const authority = {
          authenticate: async () => selectedGrant,
          checkGrant: async (tx: Pick<AccountStorage, "get">, expected: typeof grant) =>
            JSON.stringify(await tx.get(viewKey)) === JSON.stringify(expected),
        };
        const phase = new AbortController();
        const wire = {
          phaseRevoked: phase.signal,
          claimGrant: async (tx: AccountStorage, expected: typeof grant) => {
            const key = claimKey(expected);
            if (await tx.get(key)) return false;
            await tx.put(key, expected.sessionRef);
            return true;
          },
        };
        const jpeg = Uint8Array.of(255, 216, 255, 217);
        const source = jest.fn(async (socket: WebSocket, request: { requestId: string }) => ({
          socket, requestId: request.requestId, jpeg,
        }));
        const legacy = jest.fn(async () => new Response("legacy"));
        const { BrowserLiveViewer } = await import("../src/control-plane/browser-live-viewer.js");
        const { BROWSER_ONLY_VIEWER_WIRE_MEDIA } = await import("../src/control-plane/browser-only-viewer-wire-protocol.js");
        const viewer = new BrowserLiveViewer(f.storage, {
          authenticate: async () => null, credentialVersion: async () => "",
          registerViewerDevice: async () => "", viewerDeviceAuthorized: async () => false,
          blockLegacyRuntime: async () => false,
          authorizeSource: async () => false, frame: legacy,
          browserOnlyWireFrame: (request, scope) =>
            f.lane.requestBrowserOnlyViewerFrame(scope, authority, source, request.signal, wire),
        });
        const request = () => new Request(f.config.MCP_PUBLIC_BASE_URL +
          "/viewer/runtime/" + grant.runtimeId + "/" + grant.browserEpoch +
          "/task-b/tab-b/frame?afterSeq=0", {
          headers: { accept: BROWSER_ONLY_VIEWER_WIRE_MEDIA, "sec-fetch-site": "same-origin" },
        });
        const confirm = outcome === "owner panel" ? await prepareOwnerPanelRevocation(f) : undefined;
        const response = await viewer.handle(request());
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store, no-transform");
        expect((await viewer.handle(request())).status).toBe(404);
        const body = response.body?.getReader();
        if (!body) throw new Error("Expected an authenticated stream");
        const first = await body.read();
        expect(first.value).toEqual(Uint8Array.of(0, 0, 0, 4, ...jpeg));
        let ended = false;
        const terminal = body.read().then(end => { ended = true; return end; });
        await Promise.resolve();
        expect(ended).toBe(false);

        if (confirm) expect((await confirm()).status).toBe(303);
        else if (outcome === "view consent") {
          await f.lane.runAuthorityMutation(() => f.storage.transaction(tx => tx.delete(viewKey)));
          expect(f.lane.ownsSocket(f.auxiliary)).toBe(true);
          expect(f.auxiliary.close).not.toHaveBeenCalled();
        } else if (outcome === "disconnect") expect(f.lane.forget(f.auxiliary)).toBe(true);
        else if (outcome === "expiry") await jest.advanceTimersByTimeAsync(3_000);
        else if (outcome === "client cancel") await body.cancel();
        await expect(terminal).resolves.toMatchObject({ done: true });
        await expect(f.storage.get(claimKey(grant))).resolves.toBe(grant.sessionRef);
        expect((await viewer.handle(request())).status).toBe(404);
        if (outcome === "view consent") {
          // A distinct valid consent in the same Viewer session is not a replay.
          const next = Object.freeze({ ...grant, grantId: crypto.randomUUID(), expiresAtMs: observedAt + 4_000 });
          selectedGrant = next;
          await f.lane.runAuthorityMutation(() => f.storage.transaction(tx => tx.put(viewKey, next)));
          const replacement = await viewer.handle(request());
          expect(replacement.status).toBe(200);
          const replacementBody = replacement.body?.getReader();
          if (!replacementBody) throw new Error("Expected the replacement consent stream");
          expect((await replacementBody.read()).value).toEqual(Uint8Array.of(0, 0, 0, 4, ...jpeg));
          await replacementBody.cancel();
          await expect(f.storage.get(claimKey(next))).resolves.toBe(grant.sessionRef);
          // A stale exact snapshot cannot reopen an already consumed old grant.
          selectedGrant = grant;
          await f.lane.runAuthorityMutation(() => f.storage.transaction(tx => tx.put(viewKey, grant)));
          expect((await viewer.handle(request())).status).toBe(404);
        }
        if (outcome === "view consent") {
          const once = Object.freeze({ ...grant, grantId: crypto.randomUUID(), expiresAtMs: observedAt + 4_000 });
          selectedGrant = once;
          await f.lane.runAuthorityMutation(() => f.storage.transaction(tx => tx.put(viewKey, once)));
          const consumeFirst = jest.fn(() => true);
          const scope = { runtimeId: once.runtimeId, browserEpoch: once.browserEpoch, taskId: once.taskId, tabId: once.tabId };
          const signal = new AbortController().signal;
          const capture = () => f.lane.requestBrowserOnlyViewerFrame(scope, authority, source, signal, { ...wire, consumeFirst });
          const captured = await capture();
          expect(captured.status).toBe(204);
          expect(captured.body).toBeNull();
          expect(consumeFirst).toHaveBeenCalledTimes(1);
          expect(consumeFirst).toHaveBeenCalledWith(jpeg);
          expect((await capture()).status).toBe(404);
          expect(consumeFirst).toHaveBeenCalledTimes(1);
        }
        expect(source).toHaveBeenCalledTimes(outcome === "view consent" ? 3 : 1);
        for (const [socket] of source.mock.calls) expect(socket).toBe(f.auxiliary);
        expect(legacy).not.toHaveBeenCalled();
        expect(f.primary.send).not.toHaveBeenCalled();
        expect(f.primary.close).not.toHaveBeenCalled();
      } finally { jest.useRealTimers(); }
    },
  );
});

describe("private browser-only tab replies on the bound Durable Object socket", () => {
  async function tabsFixture({ ownerPanel = false }: { ownerPanel?: boolean } = {}) {
    const issuer = await authenticatedRequestFixture();
    if (ownerPanel) await seedPanelContract(issuer.storage);
    await issuer.storage.delete(issuer.challengeKey);
    const issued = await issuer.issue(await issuer.proofFor());
    if (issued.kind !== "issued") throw new Error("Expected a host challenge");
    const f = await auxiliaryLaneFixture(issuer);
    f.selectProof(await issuer.possession(issued.challenge), issued.challenge.attemptId);
    expect((await f.attach()).status).toBe(204);

    // Fixture session authority only. Not an OAuth scope, enrollment, or
    // production tool caller. Its exact current row is part of the lease read.
    const sessionKey = "fixture:tab-list-session";
    const principal = await f.authenticate();
    const actor = { sessionRef: "test-session-1", ownerUserId: principal.userId,
      subject: principal.subject, capability: "browser_tabs" as const };
    await f.storage.put(sessionKey, actor);
    const authority = {
      authenticate: async () => actor,
      checkSession: jest.fn(async (tx: Pick<AccountStorage, "get">, expected: typeof actor) => {
        const current = await tx.get<typeof actor>(sessionKey);
        return current?.sessionRef === expected.sessionRef && current.ownerUserId === expected.ownerUserId &&
          current.subject === expected.subject && current.capability === expected.capability;
      }),
    };
    const launch = async () => {
      let sent!: (frame: string) => void;
      const dispatch = new Promise<string>(resolve => { sent = resolve; });
      f.auxiliary.send.mockImplementationOnce(frame => { sent(frame); });
      const response = f.lane.requestBrowserTabs(authority, f.initial.runtimeId);
      const frame = await Promise.race([dispatch, response.then(() => { throw new Error("Tab request was not sent"); })]);
      const request = JSON.parse(frame) as { requestId: string };
      expect(request).toEqual({ type: "browser-only-tabs", version: 1, requestId: expect.any(String) });
      return { response, reply: (requestId = request.requestId) => JSON.stringify({
        type: "browser-only-tabs-result", version: 1, requestId, status: "ok", tabRefs: ["tab_fixture"],
      }) };
    };
    const receive = async (frame: string) => {
      f.session.webSocketMessage(f.auxiliary as unknown as WebSocket, frame);
      await f.ctx.waitUntil.mock.calls.at(-1)?.[0];
    };
    const setSitePolicy = (overrides: Record<string, unknown> = {}) => f.storage.put(BROWSER_ONLY_SITE_AUTHORITY_KEY, {
      version: 1, state: "approved", ownerUserId: f.slotRow.ownerUserId, registrationId: f.slotRow.registrationId,
      runtimeId: f.slotRow.runtimeId, slotRevision: f.slotRow.revision, policyRevision: 1,
      siteIds: ["fixture-report"], ...overrides,
    });
    return { ...f, actor, authority, sessionKey, launch, receive, setSitePolicy, attemptId: issued.challenge.attemptId };
  }

  it("returns the exact owner's refs only through B, not a mismatched socket or request", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await tabsFixture();
      await expect(f.lane.requestBrowserTabs(undefined, f.initial.runtimeId)).resolves.toEqual({ status: "unavailable" });
      await expect(f.lane.requestBrowserTabs({ ...f.authority,
        authenticate: async () => ({ ...f.actor, ownerUserId: "not the owner" }),
      }, f.initial.runtimeId)).resolves.toEqual({ status: "unavailable" });
      expect(f.auxiliary.send).not.toHaveBeenCalled();
      const { response, reply } = await f.launch();
      await expect(f.lane.requestBrowserTabs(f.authority, f.initial.runtimeId)).resolves.toEqual({ status: "unavailable" });
      await f.lane.receiveBrowserTabs(f.primary as unknown as WebSocket, reply());
      await f.receive(reply(crypto.randomUUID()));
      expect(f.authority.checkSession).toHaveBeenCalledTimes(1);
      await f.receive(reply());
      await expect(response).resolves.toEqual({ status: "ok", tabRefs: ["tab_fixture"] });
      await f.receive(reply()); // Same wire ID cannot deliver again.
      expect(f.authority.checkSession).toHaveBeenCalledTimes(2);
      expect(f.auxiliary.send).toHaveBeenCalledTimes(1);
      expect(f.primary.send).not.toHaveBeenCalled();
      expect(f.primary.close).not.toHaveBeenCalled();
      expect(f.primary.serializeAttachment).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it("claims a configured B site open once inside the live lease and does not dispatch a replay", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await tabsFixture();
      const command = Promise.withResolvers<{ socket: WebSocket; open: { operationId: string; siteId: string } }>();
      const returned = Promise.withResolvers<{
        socket: WebSocket; operationId: string; tabId: string; selectionRevision: number;
        tab: import("../../../packages/mcp-core/src/browser-contracts.js").BrowserTab;
      } | null>();
      const permitted = {
        ownerUserId: f.actor.ownerUserId, sessionId: "86000000-0000-4000-8000-000000000009",
        taskId: "task-86000000-0000-4000-8000-000000000011", policyRevision: 1,
      };
      const readAuthorization = jest.fn(async (tx: Pick<AccountStorage, "get">, site: string) =>
        site === "fixture-report" && await f.authority.checkSession(tx, f.actor) ? { ...permitted, subject: f.actor.subject } : null);
      const dispatch = jest.fn((socket: WebSocket, open: { operationId: string; siteId: string }) => {
        command.resolve({ socket, open });
        return returned.promise;
      });
      const run = (operationId: string, siteId: string) => f.lane.requestBrowserOnlyOpen(operationId, siteId,
        new AbortController().signal, { principal: { ownerScope: "owner", userId: f.actor.ownerUserId,
          subject: f.actor.subject, scopes: ["mcp:tools"] }, readAuthorization, dispatch });
      const id = "86000000-0000-4000-8000-000000000001";
      const tabId = "86000000-0000-4000-8000-000000000002";
      const operationKey = "browser-only:open-operation:v1:" + id;
      const attemptKey = "browser-only:open-attempt:v1:" + f.attemptId;
      const expectOff = async () => {
        await expect(run(id, "fixture-report")).resolves.toBeNull();
        expect(dispatch).not.toHaveBeenCalled();
        expect(f.auxiliary.send).not.toHaveBeenCalled();
        expect(await f.storage.get(operationKey)).toBeUndefined();
        expect(await f.storage.get(attemptKey)).toBeUndefined();
      };
      await expectOff(); // No durable authority, even with an otherwise valid caller.
      for (const override of [{ siteIds: [] }, { siteIds: ["fixture-other"] }, { state: "revoked" },
        { ownerUserId: "different-owner" }, { registrationId: "different-registration" },
        { runtimeId: "different-runtime" }, { slotRevision: f.slotRow.revision + 1 },
        { policyRevision: 2 }, { siteIds: ["fixture-report", "fixture-report"] }]) {
        await f.setSitePolicy(override);
        await expectOff();
      }
      await f.setSitePolicy();
      expect(readAuthorization).toHaveBeenCalledTimes(1); // Only the mismatched revision reached its session check.
      await expect(run(id, "not-configured")).resolves.toBeNull();
      const running = run(id, "fixture-report");
      const observed = await Promise.race([command.promise, running.then(() => { throw new Error("No B open"); })]);
      expect(observed.socket).toBe(f.auxiliary);
      expect(observed.open).toMatchObject({ operationId: id, siteId: "fixture-report", ...permitted });
      await expect(run(id, "fixture-report")).resolves.toBeNull();
      expect(await f.lane.readBrowserOnlyOpenedSite(f.storage)).toBeNull();
      const tab = { tabId, taskId: permitted.taskId, purpose: "fixture-report", ownership: "mcp" as const,
        lifecycle: "task-scoped" as const, reusable: false, sticky: true, protected: true,
        createdAt: new Date().toISOString(), lastUsedAt: new Date().toISOString() };
      returned.resolve({ socket: f.auxiliary as unknown as WebSocket, operationId: id, tabId, selectionRevision: 7, tab });
      await expect(running).resolves.toMatchObject({ tab, receipt: { operationId: id, siteId: "fixture-report", tabId,
        taskId: permitted.taskId, selectionRevision: 7, runtimeId: f.initial.runtimeId, ownerUserId: f.actor.ownerUserId } });
      expect(await f.lane.readBrowserOnlyOpenedSite(f.storage)).toMatchObject({ operationId: id, tabId });
      await expect(run(id, "fixture-report")).resolves.toBeNull();
      expect(dispatch).toHaveBeenCalledTimes(1);
      await f.lane.runAuthorityMutation(() => f.setSitePolicy({ state: "revoked", policyRevision: 2 }));
      expect(await f.lane.readBrowserOnlyOpenedSite(f.storage)).toBeNull();
      expect(f.primary.send).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it("accepts an open acknowledgement only for a durable claim on the exact B socket", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await tabsFixture();
      const op = "86000000-0000-4000-8000-000000000021";
      const tabId = "86000000-0000-4000-8000-000000000022";
      const taskId = "task-86000000-0000-4000-8000-000000000023";
      const siteId = "fixture-report";
      const other = "86000000-0000-4000-8000-000000000024";
      const tab = { tabId, taskId, purpose: siteId, ownership: "mcp", lifecycle: "task-scoped",
        reusable: false, sticky: true, protected: true, createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString() };
      const reply = (operationId: string, result: unknown = { operationId, tabId, selectionRevision: 4, tab }) =>
        JSON.stringify({ type: "open-result", operationId, result });
      const tabs = await f.launch();
      await f.receive(reply(op));
      await f.receive(JSON.stringify({ type: "ended", grantId: op }));
      await f.receive(tabs.reply());
      await expect(tabs.response).resolves.toEqual({ status: "ok", tabRefs: ["tab_fixture"] });
      expect(await f.lane.readBrowserOnlyOpenedSite(f.storage)).toBeNull();
      await f.setSitePolicy();
      const sent = Promise.withResolvers<string>();
      f.auxiliary.send.mockImplementationOnce(frame => { sent.resolve(frame); });
      const opening = f.lane.requestBrowserOnlyOpen(op, siteId, new AbortController().signal, {
        principal: { ownerScope: "owner", userId: f.actor.ownerUserId, subject: f.actor.subject, scopes: ["mcp:tools"] },
        readAuthorization: async (tx, site) => site === siteId && await f.authority.checkSession(tx, f.actor)
          ? { ownerUserId: f.actor.ownerUserId, subject: f.actor.subject, taskId, policyRevision: 1,
              sessionId: "86000000-0000-4000-8000-000000000025" } : null,
      });
      const packet = await Promise.race([sent.promise, opening.then(() => { throw new Error("No native B opener"); })]);
      expect(JSON.parse(packet)).toMatchObject({ type: "open-site", command: { operationId: op, taskId, siteId } });
      expect(await f.lane.readBrowserOnlyOpenedSite(f.storage)).toBeNull();
      await f.receive(reply(other));
      await f.receive(reply(op, { operationId: op, tabId, selectionRevision: 4, tab: { ...tab, ownership: "user" } }));
      expect(await f.lane.readBrowserOnlyOpenedSite(f.storage)).toBeNull();
      const auxiliary = f.auxiliary as unknown as WebSocket;
      await f.lane.receiveBrowserOnlyMessage(f.primary as unknown as WebSocket, reply(op));
      expect(f.lane.ownsSocket(auxiliary)).toBe(true);
      expect(await f.lane.readBrowserOnlyOpenedSite(f.storage)).toBeNull();
      await f.receive(reply(op));
      await expect(opening).resolves.toMatchObject({ receipt: { operationId: op, tabId, taskId, siteId } });
      await f.receive(reply(op));
      expect(await f.lane.readBrowserOnlyOpenedSite(f.storage)).toMatchObject({ operationId: op, tabId });
      expect(f.primary.send).not.toHaveBeenCalled();
      expect(f.primary.close).not.toHaveBeenCalled();
      expect(f.auxiliary.send).toHaveBeenCalledTimes(2);
    } finally { jest.useRealTimers(); }
  });

  it.each(["session revoked", "policy revoked", "policy revision changed"] as const)
    ("terminates a pending B open when %s before the renderer effect", async cause => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await tabsFixture();
      const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const op = "86000000-0000-4000-8000-000000000055";
      let navigated = 0;
      const principal: import("@mcp-access-stack/edge-protocol").AuthenticatedEdgePrincipal = {
        ownerScope: "owner", userId: f.actor.ownerUserId, subject: f.actor.subject, scopes: ["mcp:tools"],
      };
      const ports = {
        principal,
        readAuthorization: async (tx: Pick<AccountStorage, "get">, site: string) =>
          site === "fixture-report" && await f.authority.checkSession(tx, f.actor) ? {
            ownerUserId: f.actor.ownerUserId, subject: f.actor.subject, policyRevision: 1,
            sessionId: "86000000-0000-4000-8000-000000000009", taskId: "task-86000000-0000-4000-8000-000000000011",
          } : null,
        dispatch: jest.fn(async (_socket: WebSocket, _command: unknown, live: AbortSignal) => {
          started.resolve();
          await release.promise;
          if (!live.aborted) navigated++;
          return null;
        }),
      };
      const request = () => f.lane.requestBrowserOnlyOpen(op, "fixture-report", new AbortController().signal, ports);
      await f.setSitePolicy();
      const first = request();
      await Promise.race([started.promise, first.then(() => { throw new Error("No B open"); })]);
      await f.lane.runAuthorityMutation(async () => {
        if (cause === "session revoked") await f.storage.delete(f.sessionKey);
        else await f.setSitePolicy(cause === "policy revoked" ? { state: "revoked" } : { policyRevision: 2 });
      });
      expect(f.lane.ownsSocket(f.auxiliary as unknown as WebSocket)).toBe(true);
      release.resolve();
      await expect(first).resolves.toBeNull();
      await expect(request()).resolves.toBeNull();
      expect(navigated).toBe(0);
      expect(ports.dispatch).toHaveBeenCalledTimes(1);
      expect(await f.lane.readBrowserOnlyOpenedSite(f.storage)).toBeNull();
    } finally { jest.useRealTimers(); }
  });

  it("discards a late tab reply through McpSession after the owner panel commits revocation", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await tabsFixture({ ownerPanel: true });
      const healthy = await f.launch();
      await f.receive(healthy.reply());
      await expect(healthy.response).resolves.toEqual({ status: "ok", tabRefs: ["tab_fixture"] });

      const delayed = await f.launch();
      const observed = jest.fn();
      const outcome = delayed.response.then(result => { observed(result); return result; });
      const lateFrame = delayed.reply();
      expect(f.auxiliary.send).toHaveBeenCalledTimes(2);
      expect(observed).not.toHaveBeenCalled();

      const confirm = await prepareOwnerPanelRevocation(f);
      expect(observed).not.toHaveBeenCalled();
      expect((await confirm()).status).toBe(303);
      expect(await f.storage.get(AUXILIARY_SLOT_AUTHORITY_KEY)).toMatchObject({
        state: "revoked", revision: f.slotRow.revision + 1,
      });
      // The revocation must finish and settle the caller before the peer's
      // withheld reply arrives. Feed it through the real DO receiver anyway.
      expect(observed.mock.calls).toEqual([[{ status: "unavailable" }]]);
      expect(f.auxiliary.close).toHaveBeenCalledTimes(1);
      const waitCount = f.ctx.waitUntil.mock.calls.length;
      const seekCount = f.ctx.getWebSockets.mock.calls.length;
      f.session.webSocketMessage(f.auxiliary as unknown as WebSocket, lateFrame);
      await Promise.all(f.ctx.waitUntil.mock.calls.slice(waitCount).map(([work]) => work));
      await expect(outcome).resolves.toEqual({ status: "unavailable" });
      expect(observed.mock.calls).toEqual([[{ status: "unavailable" }]]);
      expect(f.ctx.getWebSockets).toHaveBeenCalledTimes(seekCount);
      expect(f.ctx.acceptWebSocket).toHaveBeenCalledTimes(1);
      expect(f.auxiliary.send).toHaveBeenCalledTimes(2);
      expect(f.primary.send).not.toHaveBeenCalled();
      expect(f.primary.close).not.toHaveBeenCalled();
      expect(f.primary.serializeAttachment).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it.each(["session rotated", "expired", "slot revoked", "socket closed"] as const)(
    "discards pending refs when %s without waiting under the slot guard", async outcome => {
      jest.useFakeTimers({ now: observedAt });
      try {
        const f = await tabsFixture();
        const { response, reply } = await f.launch();
        switch (outcome) {
          case "session rotated":
            await f.storage.put(f.sessionKey, { ...f.actor, sessionRef: "test-session-2" });
            await f.receive(reply());
            break;
          case "expired":
            await jest.advanceTimersByTimeAsync(5_000);
            break;
          case "slot revoked":
            await f.lane.runAuthorityMutation(() => f.storage.transaction(tx =>
              tx.put(AUXILIARY_SLOT_AUTHORITY_KEY, { ...f.slotRow, state: "revoked", revision: f.slotRow.revision + 1 })));
            expect(f.auxiliary.close).toHaveBeenCalledTimes(1);
            break;
          case "socket closed":
            f.session.webSocketClose(f.auxiliary as unknown as WebSocket, 1000, "", true);
            break;
        }
        await expect(response).resolves.toEqual({ status: "unavailable" });
        await f.lane.receiveBrowserTabs(f.auxiliary as unknown as WebSocket, reply());
        expect(f.auxiliary.send).toHaveBeenCalledTimes(1);
        expect(f.primary.send).not.toHaveBeenCalled();
        expect(f.primary.close).not.toHaveBeenCalled();
      } finally { jest.useRealTimers(); }
    },
  );
});

describe("authenticated auxiliary attach and guarded browser_tabs in process only", () => {
  it("keeps the public Worker dark and admits one signed private invocation to B, never A", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await auxiliaryLaneFixture();
      expect(await f.send()).toBe(false);
      expect((await f.worker.fetch(f.request(), f.env as never)).status).toBe(403);
      expect(f.env.MCP_SESSION.get).not.toHaveBeenCalled();
      expect(f.readProof).not.toHaveBeenCalled();
      const replies = await Promise.all([f.attach(), f.attach()]);
      // Fake transport response, not a claim that a real WSS was upgraded.
      expect(replies.map(result => result.status).sort()).toEqual([204, 403]);
      expect(f.ctx.acceptWebSocket).toHaveBeenCalledTimes(1);
      expect(f.ctx.acceptWebSocket.mock.calls[0]?.[0]).toBe(f.auxiliary);
      expect(f.ctx.acceptWebSocket.mock.calls[0]?.[1]).toEqual([f.BROWSER_ONLY_CONNECTOR_TAG]);
      expect(f.auxiliary.deserializeAttachment()).toEqual({ role: f.BROWSER_ONLY_CONNECTOR_TAG, version: 1 });
      expect(await f.lane.sendBrowserTabs(f.authenticate, "different runtime")).toBe(false);
      expect(await f.lane.sendBrowserTabs(async () => ({ ...await f.authenticate(), userId: "different owner" }),
        f.initial.runtimeId)).toBe(false);
      expect(f.auxiliary.send).not.toHaveBeenCalled();
      expect(await f.send()).toBe(true);
      expect(f.auxiliary.send).toHaveBeenCalledTimes(1);
      expect(JSON.parse(f.auxiliary.send.mock.calls[0]?.[0] ?? "")).toEqual({
        type: "browser-only-tabs", version: 1, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      });
      expect(f.primary.send).not.toHaveBeenCalled();
      expect(f.primary.close).not.toHaveBeenCalled();
      expect(f.ctx.getWebSockets).not.toHaveBeenCalled();
      jest.setSystemTime(f.signedUntil);
      expect(await f.send()).toBe(false);
      expect(f.auxiliary.close).toHaveBeenCalledTimes(1);
      expect(f.auxiliary.send).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); }
  });

  it("holds browser dispatch across the actual owner revocation CAS and closes only B", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const exchange = await initialV2Exchange();
      await seedPanelContract(exchange.storage);
      const f = await auxiliaryLaneFixture(exchange);
      expect((await f.attach()).status).toBe(204);
      let signalAuthStarted!: () => void;
      let resumeAuth!: (principal: Awaited<ReturnType<typeof f.authenticate>>) => void;
      const authStarted = new Promise<void>(resolve => { signalAuthStarted = resolve; });
      const blockedAuth = new Promise<Awaited<ReturnType<typeof f.authenticate>>>(resolve => { resumeAuth = resolve; });
      const waitingDispatch = f.lane.sendBrowserTabs(() => {
        signalAuthStarted();
        return blockedAuth;
      }, f.initial.runtimeId);
      await authStarted;
      const confirm = await prepareOwnerPanelRevocation(f);
      let competingDispatch: Promise<boolean> | undefined;
      f.storage.onStagedPut((key, value) => {
        if (key === AUXILIARY_SLOT_AUTHORITY_KEY && (value as { state?: string }).state === "revoked") competingDispatch = f.send();
      });
      expect((await confirm()).status).toBe(303);
      expect(await f.storage.get(AUXILIARY_SLOT_AUTHORITY_KEY)).toMatchObject({ state: "revoked", revision: 5 });
      expect(await competingDispatch).toBe(false);
      resumeAuth(await f.authenticate());
      expect(await waitingDispatch).toBe(false);
      expect(await f.send()).toBe(false);
      expect(f.auxiliary.send).not.toHaveBeenCalled();
      expect(f.auxiliary.close).toHaveBeenCalledTimes(1);
      expect(f.primary.send).not.toHaveBeenCalled();
      expect(f.primary.close).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it("does not accept a socket if its proof deadline passes during candidate construction", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await auxiliaryLaneFixture();
      const create = f.openPair.getMockImplementation()!;
      f.openPair.mockImplementation(() => {
        const pair = create();
        jest.setSystemTime(f.signedUntil);
        return pair;
      });
      expect((await f.attach()).status).toBe(403);
      expect(f.openPair).toHaveBeenCalledTimes(1);
      expect(f.ctx.acceptWebSocket).not.toHaveBeenCalled();
      expect(f.auxiliary.close).toHaveBeenCalledTimes(1);
      expect(f.auxiliary.send).not.toHaveBeenCalled();
      expect(f.primary.close).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it("rechecks the deadline just before send after passing the asynchronous authority readback", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await auxiliaryLaneFixture();
      expect((await f.attach()).status).toBe(204);
      let readyReads = 0;
      Object.defineProperty(f.auxiliary, "readyState", { get() {
        if (++readyReads === 2) jest.setSystemTime(f.signedUntil);
        return 1;
      } });
      expect(await f.send()).toBe(false);
      expect(readyReads).toBe(2);
      expect(f.auxiliary.send).not.toHaveBeenCalled();
      expect(f.auxiliary.close).toHaveBeenCalledTimes(1);
      expect(f.primary.send).not.toHaveBeenCalled();
      expect(f.primary.close).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it.each(["unverified proof", "lost bind ACK", "existing primary socket"] as const)(
    "does not attach or dispatch after %s", async reason => {
      jest.useFakeTimers({ now: observedAt });
      try {
        const f = await auxiliaryLaneFixture();
        if (reason === "unverified proof") f.selectProof("synthetic-unverified");
        if (reason === "existing primary socket") f.selectSocket(f.primary);
        if (reason === "lost bind ACK") {
          const original = f.storage.transaction.bind(f.storage);
          jest.spyOn(f.storage, "transaction").mockImplementation(async work => {
            const result = await original(work);
            if ((await f.storage.get<{ state: string }>(f.challengeKey))?.state === "bound-inactive") {
              throw new Error("fixture lost bind decision");
            }
            return result;
          });
        }
        expect((await f.attach()).status).toBe(403);
        expect(await f.send()).toBe(false);
        if (reason === "existing primary socket") expect(f.openPair).toHaveBeenCalledTimes(1);
        else expect(f.openPair).not.toHaveBeenCalled();
        expect(f.ctx.acceptWebSocket).not.toHaveBeenCalled();
        expect(f.primary.serializeAttachment).not.toHaveBeenCalled();
        expect(f.primary.close).not.toHaveBeenCalled();
        expect(f.primary.send).not.toHaveBeenCalled();
        expect(f.auxiliary.send).not.toHaveBeenCalled();
      } finally { jest.useRealTimers(); }
    },
  );
});

const requestProofType = "mcp-browser-only-challenge-request-v2+jwt";

async function authenticatedRequestFixture() {
  const f = await initialV2Exchange();
  const hostKey = browserOnlyAuthenticatedProofChallengeKey(f.initial.registrationId);
  const ledgerKey = browserOnlyChallengeRequestLedgerKey(f.initial.registrationId);
  const proofFor = (overrides: Record<string, unknown> = {}, key: CryptoKey = fixtureKey, typ = requestProofType) => {
    const iat = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: f.initial.registrationId, sub: f.initial.runtimeId, aud: f.initial.audience,
      jti: "bcr_" + crypto.randomUUID(), iat, exp: iat + 20,
      ownerUserId: f.initial.ownerUserId, registrationId: f.initial.registrationId, runtimeId: f.initial.runtimeId,
      purpose: "browser-only-challenge-request", slotRevision: f.initial.slotRevision, keyVersion: f.initial.keyVersion,
      keyFingerprint: f.initial.keyFingerprint, ...overrides,
    }).setProtectedHeader({ typ, alg: "Ed25519" }).sign(key);
  };
  const issue = (proof: unknown) => issueBrowserOnlyChallengeFromRequest(f.storage, f.policy, proof);
  const possession = (challenge: BrowserOnlyInitialProofChallenge) => f.sign({
    jti: challenge.attemptId, nonce: challenge.nonce, browserEpoch: challenge.browserEpoch,
    connectionGeneration: challenge.connectionGeneration, iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Math.min(Date.now() + 20_000, challenge.expiresAtMs) / 1000),
  });
  return { ...f, hostKey, ledgerKey, proofFor, issue, possession,
    read: (challenge: BrowserOnlyInitialProofChallenge) =>
      readCurrentBrowserOnlyInitialProofContext(f.storage, f.policy, challenge.attemptId),
    bindHost: async (challenge: BrowserOnlyInitialProofChallenge) => verifyAndBindBrowserOnlyInitialProof(
      f.storage, f.policy, challenge.attemptId, await possession(challenge),
    ),
  };
}

describe("authenticated browser challenge issue / reconnect with in-process transport", () => {
  it.each([
    ["reserved-unattached", "pending-proof"],
    ["bound-inactive", "reserved-unattached"],
  ] as const)("rolls back the active proof write if the upgrade is canceled during %s", async (interrupted, durable) => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const issuer = await authenticatedRequestFixture();
      const f = await auxiliaryLaneFixture(issuer);
      jest.setSystemTime(issuer.initial.expiresAtMs);
      const next = await issuer.issue(await issuer.proofFor());
      if (next.kind !== "issued") throw Error("missing fixture challenge");
      const controller = new AbortController();
      const request = new Request(issuer.initial.audience + "?protocol=3", {
        signal: controller.signal,
        headers: { upgrade: "websocket", "x-mcp-connector-role": "browser-only" },
      });
      issuer.storage.onStagedPut((key, row) => {
        if (key === issuer.hostKey && (row as { state?: string }).state === interrupted) controller.abort();
      });
      const proof = await issuer.possession(next.challenge);
      await f.lane.accept(request, f.ctx.acceptWebSocket, { attemptId: next.challenge.attemptId, proof });
      expect(request.signal.aborted).toBe(true);
      expect(f.ctx.acceptWebSocket).not.toHaveBeenCalled();
      expect(await issuer.storage.get(issuer.hostKey)).toMatchObject({ state: durable });
    } finally { jest.useRealTimers(); }
  });

  it("mounts the default Worker and DO only for a current deployed ingress and its observed enrollment", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const issuer = await authenticatedRequestFixture();
      const f = await auxiliaryLaneFixture(issuer);
      const { McpSession } = await import("../src/index.js");
      const { createDeploymentBrowserOnlyIngress } = await import("../src/control-plane/browser-only-wire.js");
      const { readCurrentObservedBrowserOnlyEnrollment } = await import("../src/control-plane/browser-only-pending-enrollment.js");
      const token = "A".repeat(43); // Synthetic zero bytes; never a deployed credential.
      const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))]
        .map(byte => byte.toString(16).padStart(2, "0")).join("");
      const pendingKey = pendingBrowserOnlyEnrollmentKey(issuer.initial.registrationId);
      const enrolled = await issuer.storage.get<PendingBrowserOnlyEnrollment>(pendingKey);
      if (!enrolled) throw new Error("Expected the already observed fixture enrollment");
      const deployment = {
        version: 1, enabled: true, slotId: "auxiliary", purpose: "browser-only", slotRevision: enrolled.binding.slotRevision,
        ownerUserId: enrolled.binding.ownerUserId, registrationId: enrolled.binding.registrationId, runtimeId: enrolled.binding.runtimeId,
        audience: enrolled.binding.audience, enrollmentOperationId: enrolled.operationId, keyVersion: enrolled.pin.keyVersion,
        keyFingerprint: enrolled.pin.keyFingerprint, ingressSha256: digest, expiresAt: enrolled.grant.expiresAt,
      };
      const env = { ...f.env, MCP_BROWSER_ONLY_PROTECTED_INGRESS: JSON.stringify(deployment) };
      const session = new McpSession(f.ctx as never, env as never);
      await f.ctx.blockConcurrencyWhile.mock.results.at(-1)?.value;
      env.MCP_SESSION.get.mockReturnValue(session);
      const makeIssue = (proof: string) => new Request(enrolled.binding.audience + "?protocol=3", {
        method: "POST", body: proof,
        headers: { "x-mcp-connector-role": "browser-only", "content-type": "application/jwt", "x-mcp-browser-only-ingress": token },
      });
      // No host request may bypass the previous owner cursor cooldown.
      jest.setSystemTime(issuer.initial.expiresAtMs);
      const accepted = await f.worker.fetch(makeIssue(await issuer.proofFor()), env as never);
      expect(accepted.status).toBe(200);
      const issued = await accepted.json() as { kind: string; challenge: BrowserOnlyInitialProofChallenge };
      expect(issued).toMatchObject({ kind: "issued", challenge: { enrollmentOperationId: enrolled.operationId } });
      const ledger = await issuer.storage.get(issuer.ledgerKey);
      expect(ledger).toBeDefined();
      expect(f.ctx.acceptWebSocket).not.toHaveBeenCalled();

      const composition = createDeploymentBrowserOnlyIngress(env, { stage: "durable-object", storage: issuer.storage });
      const policy = composition?.readPolicy();
      if (!policy) throw new Error("Expected immutable opt-in scope");
      const differentKeys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
      if (!("publicKey" in differentKeys)) throw new Error("Expected fixture key pair");
      const differentSpki = await crypto.subtle.exportKey("spki", differentKeys.publicKey);
      const differentFingerprint = [...new Uint8Array(await crypto.subtle.digest("SHA-256", differentSpki))]
        .map(byte => byte.toString(16).padStart(2, "0")).join("");
      await issuer.storage.put(pendingKey, { ...enrolled,
        pin: { keyVersion: 1, keyFingerprint: differentFingerprint, publicKeySpkiDer: new Uint8Array(differentSpki) } });
      // The real issuer's transaction helper cannot reread itself into a new
      // valid pin after an earlier transport authorizer captured this policy.
      await expect(issuer.storage.transaction(tx => readCurrentObservedBrowserOnlyEnrollment(tx, policy))).resolves.toBeNull();
      const wrongPin = makeIssue(await issuer.proofFor({ keyFingerprint: differentFingerprint }, differentKeys.privateKey));
      expect((await f.worker.fetch(wrongPin, env as never)).status).toBe(403);
      expect(wrongPin.bodyUsed).toBe(false);
      expect(await issuer.storage.get(issuer.ledgerKey)).toEqual(ledger);

      await issuer.storage.put(pendingKey, enrolled);
      const changingEnv = { ...env };
      const racing = createDeploymentBrowserOnlyIngress(changingEnv, { stage: "durable-object", storage: {
        async transaction(work) {
          const observed = await issuer.storage.transaction(work);
          changingEnv.MCP_BROWSER_ONLY_PROTECTED_INGRESS = JSON.stringify({ ...deployment, enabled: false });
          return observed;
        },
      } });
      expect(await racing?.gate(makeIssue(await issuer.proofFor()), "durable-object", "issue")).toBe(false);
      expect(racing?.readPolicy()).toBeNull();

      const { BrowserOnlyConnectorLane } = await import("../src/control-plane/browser-only-connector.js");
      const publicationEnv = { ...env };
      const publication = createDeploymentBrowserOnlyIngress(publicationEnv, { stage: "durable-object", storage: issuer.storage });
      if (!publication) throw new Error("Expected the protected deployment before publication");
      const socket = f.makeAuxiliarySocket();
      const openPair = jest.fn(() => ({ socket: socket as never, response: new Response(null, { status: 204 }) }));
      const lane = new BrowserOnlyConnectorLane(issuer.storage, publicationEnv, {
        readProof: () => null, readPolicy: publication.readPolicy, openPair,
      });
      socket.serializeAttachment.mockImplementationOnce(() => {
        publicationEnv.MCP_BROWSER_ONLY_PROTECTED_INGRESS = JSON.stringify({ ...deployment, enabled: false });
      });
      const proof = await issuer.possession(issued.challenge);
      const upgrade = new Request(enrolled.binding.audience + "?protocol=3", { headers: {
        upgrade: "websocket", "x-mcp-connector-role": "browser-only", "x-mcp-browser-only-ingress": token,
        "x-mcp-browser-only-attempt": issued.challenge.attemptId, "x-mcp-browser-only-proof": proof,
      } });
      expect((await lane.accept(upgrade, f.ctx.acceptWebSocket, { attemptId: issued.challenge.attemptId, proof })).status).toBe(403);
      expect(openPair).toHaveBeenCalledTimes(1);
      expect(socket.close).toHaveBeenCalledWith(1008, "Browser connection unavailable");
      expect(lane.ownsSocket(socket as never)).toBe(false);

      env.MCP_BROWSER_ONLY_PROTECTED_INGRESS = JSON.stringify({ ...deployment, enabled: false });
      const revoked = makeIssue(await issuer.proofFor());
      expect((await session.fetch(revoked)).status).toBe(403);
      expect(revoked.bodyUsed).toBe(false);
      expect(await issuer.storage.get(issuer.ledgerKey)).toEqual(ledger);
      expect(f.ctx.acceptWebSocket).not.toHaveBeenCalled();
      expect(f.primary.close).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it("routes a permitted signed POST then possession upgrade through Worker and DO without a legacy or public bypass", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const issuer = await authenticatedRequestFixture();
      // In-process only, both sides receive the exact Request from this
      // fixture. A real ingress gate cannot use this object-identity trick.
      const authorizedRequests = new WeakSet<Request>();
      const gate = jest.fn((request: Request, _stage: "worker" | "durable-object", _mode: "issue" | "attach") =>
        authorizedRequests.has(request));
      const f = await auxiliaryLaneFixture(issuer, gate);
      const url = issuer.initial.audience + "?protocol=3";
      const role = { "x-mcp-connector-role": "browser-only" };
      const post = (proof: string) => new Request(url, { method: "POST",
        headers: { ...role, "content-type": "application/jwt" }, body: proof });
      const get = (attempt: string, proof: string) => new Request(url, {
        headers: { ...role, upgrade: "websocket", "x-mcp-browser-only-attempt": attempt,
          "x-mcp-browser-only-proof": proof },
      });
      const noTrust = post(await issuer.proofFor());
      expect((await f.worker.fetch(noTrust, f.env as never)).status).toBe(403); // default Worker is dark
      expect((await f.wireWorker.fetch(noTrust, f.env as never)).status).toBe(403);
      expect(noTrust.bodyUsed).toBe(false);
      expect(f.env.MCP_SESSION.get).not.toHaveBeenCalled();
      expect((await f.session.fetch(noTrust)).status).toBe(403); // DO repeats the guard
      expect(noTrust.bodyUsed).toBe(false);

      const legacyOwnerProof = get(issuer.initial.attemptId, await issuer.sign());
      authorizedRequests.add(legacyOwnerProof);
      expect((await f.wireWorker.fetch(legacyOwnerProof, f.env as never)).status).toBe(403);
      expect(await issuer.storage.get(issuer.challengeKey)).toEqual(issuer.initial); // never consumed by wire
      expect(f.openPair).not.toHaveBeenCalled();

      jest.setSystemTime(issuer.initial.expiresAtMs);
      const oversized = post("x".repeat(4097));
      authorizedRequests.add(oversized);
      expect(oversized.headers.get("content-length")).toBeNull();
      expect((await f.wireWorker.fetch(oversized, f.env as never)).status).toBe(403);
      expect(await issuer.storage.get(issuer.hostKey)).toBeUndefined();
      expect(await issuer.storage.get(issuer.ledgerKey)).toBeUndefined();

      const signedRequest = await issuer.proofFor();
      const request = post(signedRequest);
      authorizedRequests.add(request);
      const issued = await f.wireWorker.fetch(request, f.env as never);
      expect(issued.status).toBe(200);
      expect(issued.headers.get("cache-control")).toBe("no-store");
      const issuedBody = await issued.text();
      expect(issuedBody).not.toContain(signedRequest);
      const reply = JSON.parse(issuedBody) as { kind: string; challenge: BrowserOnlyInitialProofChallenge };
      expect(reply.kind).toBe("issued");
      expect(reply.challenge.connectionGeneration).toBe(2);
      expect(f.openPair).not.toHaveBeenCalled();
      const possession = await issuer.possession(reply.challenge);
      const upgrade = get(reply.challenge.attemptId, possession);
      expect((await f.wireWorker.fetch(upgrade, f.env as never)).status).toBe(403);
      authorizedRequests.add(upgrade);
      const attached = await f.wireWorker.fetch(upgrade, f.env as never);
      // The transport's fake 204 is a sentinel for attach success, not a real
      // 101 or handshake test. No ack or tabs are emitted on a provisional socket.
      expect(attached.status).toBe(204);
      expect(attached.headers.get("sec-websocket-protocol")).toBeNull();
      expect(f.readProof).not.toHaveBeenCalled(); // use only the strict carrier proof
      expect(f.ctx.acceptWebSocket).toHaveBeenCalledTimes(1);
      expect(f.ctx.acceptWebSocket.mock.calls[0]?.[0]).toBe(f.auxiliary);
      expect(f.ctx.acceptWebSocket.mock.calls[0]?.[1]).toEqual([f.BROWSER_ONLY_CONNECTOR_TAG]);
      const duplicate = get(reply.challenge.attemptId, possession);
      authorizedRequests.add(duplicate);
      expect((await f.wireWorker.fetch(duplicate, f.env as never)).status).toBe(403);
      expect(f.ctx.acceptWebSocket).toHaveBeenCalledTimes(1);
      expect(f.auxiliary.send).not.toHaveBeenCalled();
      expect(f.primary.send).not.toHaveBeenCalled();
      expect(f.primary.close).not.toHaveBeenCalled();
      expect(f.primary.serializeAttachment).not.toHaveBeenCalled();
      expect(gate.mock.calls.filter(([candidate]) => candidate === request).map(([, stage]) => stage))
        .toEqual(["worker", "durable-object"]);
      expect(gate.mock.calls.filter(([candidate]) => candidate === upgrade).map(([, stage]) => stage))
        .toEqual(["worker", "worker", "durable-object"]);
    } finally { jest.useRealTimers(); }
  });

  it.each(["lost bind ACK", "uncertain socket accept"] as const)(
    "reports %s on the wire without a live lease or a second acceptance", async outcome => {
      jest.useFakeTimers({ now: observedAt });
      try {
        const issuer = await authenticatedRequestFixture();
        await issuer.storage.delete(issuer.challengeKey);
        const signed = await issuer.issue(await issuer.proofFor());
        if (signed.kind !== "issued") throw new Error("expected authenticated fixture challenge");
        const f = await auxiliaryLaneFixture(issuer, () => true); // test-only protected ingress
        let dropped = false;
        if (outcome === "lost bind ACK") {
          const original = issuer.storage.transaction.bind(issuer.storage);
          jest.spyOn(issuer.storage, "transaction").mockImplementation(async work => {
            const result = await original(work);
            if (!dropped && (await issuer.storage.get<{ state: string }>(issuer.hostKey))?.state === "bound-inactive") {
              dropped = true;
              throw new Error("fixture lost the acknowledgement after commit");
            }
            return result;
          });
        } else {
          f.ctx.acceptWebSocket.mockImplementation(() => { throw new Error("fixture acceptance became unobservable"); });
        }
        const possession = await issuer.possession(signed.challenge);
        const request = () => new Request(issuer.initial.audience + "?protocol=3", {
          headers: { upgrade: "websocket", "x-mcp-connector-role": "browser-only",
            "x-mcp-browser-only-attempt": signed.challenge.attemptId, "x-mcp-browser-only-proof": possession },
        });
        const ambiguous = await f.wireWorker.fetch(request(), f.env as never);
        expect(ambiguous.status).toBe(503);
        expect(ambiguous.headers.get("cache-control")).toBe("no-store");
        expect(await ambiguous.json()).toEqual({ error: "connector_unavailable" });
        const expectedAttempts = outcome === "lost bind ACK" ? 0 : 1;
        expect(f.openPair).toHaveBeenCalledTimes(expectedAttempts);
        expect(f.ctx.acceptWebSocket).toHaveBeenCalledTimes(expectedAttempts);
        expect(f.auxiliary.close).toHaveBeenCalledTimes(expectedAttempts);
        expect(await issuer.storage.get(issuer.hostKey)).toMatchObject({ state: "bound-inactive" });
        expect((await f.wireWorker.fetch(request(), f.env as never)).status).toBe(403);
        expect(f.ctx.acceptWebSocket).toHaveBeenCalledTimes(expectedAttempts);
        expect(await f.send()).toBe(false);
        expect(f.primary.close).not.toHaveBeenCalled();
        expect(f.primary.send).not.toHaveBeenCalled();
      } finally { jest.useRealTimers(); }
    },
  );

  it("moves an expired B1 to one authenticated B2 without letting a stale B1 or duplicate affect B2 or A", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const issuer = await authenticatedRequestFixture();
      await issuer.storage.delete(issuer.challengeKey);
      const f = await auxiliaryLaneFixture(issuer);
      const first = await issuer.issue(await issuer.proofFor());
      if (first.kind !== "issued") throw new Error("expected authenticated B1 challenge");
      const firstProof = await issuer.possession(first.challenge);
      f.selectProof(firstProof, first.challenge.attemptId);
      expect((await f.attach()).status).toBe(204);
      expect(f.ctx.acceptWebSocket).toHaveBeenCalledTimes(1);
      expect(f.ctx.acceptWebSocket.mock.calls[0]?.[0]).toBe(f.auxiliary);
      expect(f.ctx.acceptWebSocket.mock.calls[0]?.[1]).toEqual([f.BROWSER_ONLY_CONNECTOR_TAG]);
      expect(await issuer.storage.get(issuer.hostKey)).toMatchObject({ state: "bound-inactive", connectionGeneration: 1 });
      const b1Binding = await issuer.storage.get(issuer.hostKey);
      await expect(issuer.issue(await issuer.proofFor())).resolves.toEqual({ kind: "denied" });
      expect(await issuer.storage.get(issuer.hostKey)).toEqual(b1Binding);
      expect(await f.send()).toBe(true);
      expect(f.auxiliary.send).toHaveBeenCalledTimes(1);
      expect(f.auxiliary.close).not.toHaveBeenCalled();

      // Advance past the original deadline without a close callback or send:
      // B1 is still the in-process incumbent, but no longer eligible.
      jest.setSystemTime(first.challenge.expiresAtMs);
      const second = await issuer.issue(await issuer.proofFor());
      if (second.kind !== "issued") throw new Error("expected authenticated B2 challenge");
      expect(second.challenge.connectionGeneration).toBe(first.challenge.connectionGeneration + 1);
      expect(second.challenge.attemptId).not.toBe(first.challenge.attemptId);
      expect(second.challenge.nonce).not.toBe(first.challenge.nonce);
      expect(second.challenge.browserEpoch).not.toBe(first.challenge.browserEpoch);
      expect(f.auxiliary.close).not.toHaveBeenCalled();

      const replacement = f.makeAuxiliarySocket();
      const secondProof = await issuer.possession(second.challenge);
      f.selectSocket(replacement);
      f.selectProof(secondProof, second.challenge.attemptId);
      const replies = await Promise.all([f.attach(), f.attach()]);
      expect(replies.map(response => response.status).sort()).toEqual([204, 403]);
      expect(f.ctx.acceptWebSocket).toHaveBeenCalledTimes(2);
      expect(f.ctx.acceptWebSocket.mock.calls[1]?.[0]).toBe(replacement);
      expect(f.ctx.acceptWebSocket.mock.calls[1]?.[1]).toEqual([f.BROWSER_ONLY_CONNECTOR_TAG]);
      expect(f.auxiliary.close).toHaveBeenCalledTimes(1);
      expect(replacement.close).not.toHaveBeenCalled();

      // The old socket's delayed event and both attempts' replays must not
      // remove the new lease or create another pair.
      f.session.webSocketClose(f.auxiliary as unknown as WebSocket, 1000, "fixture delayed close", true);
      f.selectProof(firstProof, first.challenge.attemptId);
      expect((await f.attach()).status).toBe(403);
      f.selectProof(secondProof, second.challenge.attemptId);
      expect((await f.attach()).status).toBe(403);
      expect(f.openPair).toHaveBeenCalledTimes(2);
      expect(await f.send()).toBe(true);
      expect(replacement.send).toHaveBeenCalledTimes(1);
      expect(JSON.parse(replacement.send.mock.calls[0]?.[0] ?? "")).toMatchObject({ type: "browser-only-tabs", version: 1 });
      expect(f.auxiliary.send).toHaveBeenCalledTimes(1);
      expect(f.auxiliary.close).toHaveBeenCalledTimes(1);
      expect(replacement.close).not.toHaveBeenCalled();
      expect(await issuer.storage.get(issuer.hostKey)).toMatchObject({
        state: "bound-inactive", attemptId: second.challenge.attemptId, connectionGeneration: 2,
      });
      expect(f.primary.send).not.toHaveBeenCalled();
      expect(f.primary.close).not.toHaveBeenCalled();
      expect(f.primary.serializeAttachment).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it("does not issue a nonce without the canonical short request proof and enforces a cheap pre-key budget", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await authenticatedRequestFixture();
      await f.storage.delete(f.challengeKey);
      await expect(f.issue(undefined)).resolves.toEqual({ kind: "denied" });
      await expect(f.issue("x".repeat(4097))).resolves.toEqual({ kind: "denied" });
      const foreign = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as CryptoKeyPair;
      const attacks = [
        await f.proofFor({}, foreign.privateKey),
        await f.proofFor({ purpose: "browser-only" }),
        await f.proofFor({ nonce: f.initial.nonce }),
        await f.proofFor({ aud: [f.initial.audience] }),
        await f.proofFor({}, fixtureKey, v2ProofType),
      ];
      for (const signed of attacks) await expect(f.issue(signed)).resolves.toEqual({ kind: "denied" });
      const valid = await f.proofFor();
      const imports = jest.spyOn(crypto.subtle, "importKey");
      try {
        await expect(f.issue(valid)).resolves.toEqual({ kind: "denied" });
        expect(imports).not.toHaveBeenCalled();
      } finally { imports.mockRestore(); }
      expect(await f.storage.get(f.hostKey)).toBeUndefined();
      expect(await f.storage.get(f.ledgerKey)).toBeUndefined();
    } finally { jest.useRealTimers(); }
  });

  it("issues one fresh challenge for concurrent signed requests and never replays it without its durable cursor", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await authenticatedRequestFixture();
      await f.storage.delete(f.challengeKey);
      const proof = await f.proofFor();
      const results = await Promise.all([f.issue(proof), f.issue(proof), f.issue(await f.proofFor())]);
      const successes = results.filter(result => result.kind === "issued");
      expect(successes).toHaveLength(1);
      const accepted = successes[0];
      if (!accepted || accepted.kind !== "issued") throw new Error("expected one authorized challenge");
      const { challenge } = accepted;
      expect(challenge).toMatchObject({ version: 2, state: "pending-proof", connectionGeneration: 1,
        attemptId: expect.stringMatching(/^bca_[0-9a-f-]{36}$/u), nonce: expect.stringMatching(/^bcn_[0-9a-f-]{36}$/u),
        issuedAtMs: observedAt, expiresAtMs: observedAt + 60_000 });
      expect(await f.read(challenge)).toMatchObject({ challenge, challengeStorageKey: f.hostKey });
      expect(await f.storage.get(f.ledgerKey)).toMatchObject({ currentGeneration: 1, currentAttemptId: challenge.attemptId });
      await f.storage.put(f.challengeKey, f.initial);
      await f.storage.delete(f.ledgerKey); // corrupt fixture: host marker is still present
      expect(await f.read(challenge)).toBeNull();
      expect(await f.read(f.initial)).toBeNull();
      await expect(f.bindHost(challenge)).resolves.toEqual({ kind: "denied" });
    } finally { jest.useRealTimers(); }
  });

  it("reconnects after expiry with a higher generation without rewriting the prior owner-issued row", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await authenticatedRequestFixture();
      await expect(f.issue(await f.proofFor())).resolves.toEqual({ kind: "denied" });
      const originalAt = f.initial.expiresAtMs;
      jest.setSystemTime(originalAt);
      const first = await f.issue(await f.proofFor());
      if (first.kind !== "issued") throw new Error("expected host takeover after the old challenge window");
      expect(first.challenge.connectionGeneration).toBe(2);
      expect(await f.storage.get(f.challengeKey)).toEqual(f.initial);
      expect((await f.bindHost(first.challenge)).kind).toBe("bound-inactive");
      const prior = await f.storage.get(f.hostKey);
      expect(prior).toMatchObject({ state: "bound-inactive", connectionGeneration: 2 });
      await expect(f.issue(await f.proofFor())).resolves.toEqual({ kind: "denied" });
      expect(await f.storage.get(f.hostKey)).toEqual(prior);
      // This synthetic enrollment configuration expires with the second
      // challenge, so its reissue is deliberately blocked once the grant ends.
      expect(first.challenge.expiresAtMs).toBe(Date.parse(f.policy.expiresAt));
      jest.setSystemTime(first.challenge.expiresAtMs);
      await expect(f.issue(await f.proofFor())).resolves.toEqual({ kind: "denied" });
      expect(await f.storage.get(f.hostKey)).toEqual(prior);
    } finally { jest.useRealTimers(); }
  });

  it("issues a new generation after a consumed host challenge ends while the approved enrollment is still valid", async () => {
    jest.useFakeTimers({ now: observedAt });
    try {
      const f = await authenticatedRequestFixture();
      await f.storage.delete(f.challengeKey);
      const first = await f.issue(await f.proofFor());
      if (first.kind !== "issued") throw new Error("expected first authenticated challenge");
      expect((await f.bindHost(first.challenge)).kind).toBe("bound-inactive");
      await expect(f.issue(await f.proofFor())).resolves.toEqual({ kind: "denied" });
      jest.setSystemTime(first.challenge.expiresAtMs);
      const second = await f.issue(await f.proofFor({ exp: Math.floor((Date.now() + 15_000) / 1000) }));
      if (second.kind !== "issued") throw new Error("expected reconnect from the current pin");
      expect(second.challenge).toMatchObject({ state: "pending-proof", connectionGeneration: 2, issuedAtMs: first.challenge.expiresAtMs });
      expect(second.challenge.attemptId).not.toBe(first.challenge.attemptId);
      expect(second.challenge.nonce).not.toBe(first.challenge.nonce);
      expect(second.challenge.browserEpoch).not.toBe(first.challenge.browserEpoch);
      await f.storage.put(f.hostKey, first.challenge); // stale image must not bypass the monotonic cursor
      jest.setSystemTime(first.challenge.issuedAtMs);
      expect(await f.read(first.challenge)).toBeNull();
      expect(await f.read(second.challenge)).toBeNull();
    } finally { jest.useRealTimers(); }
  });

  it.each(["revoked", "late in transaction", "lost ACK"] as const)(
    "fails closed when the request decision is %s", async reason => {
      jest.useFakeTimers({ now: observedAt });
      try {
        const f = await authenticatedRequestFixture();
        await f.storage.delete(f.challengeKey);
        const signed = await f.proofFor();
        if (reason === "late in transaction") {
          f.storage.onStagedPut(key => {
            if (key === f.hostKey) jest.setSystemTime(observedAt + 20_000);
          });
        } else {
          const run = f.storage.transaction.bind(f.storage);
          let transactions = 0;
          jest.spyOn(f.storage, "transaction").mockImplementation(async work => {
            if (++transactions === 3 && reason === "revoked") {
              await f.storage.put(AUXILIARY_SLOT_AUTHORITY_KEY, { ...f.slotRow, state: "revoked", revision: 5 });
            }
            const result = await run(work);
            if (reason === "lost ACK" && await f.storage.get(f.hostKey)) throw new Error("fixture lost decision ACK");
            return result;
          });
        }
        await expect(f.issue(signed)).resolves.toEqual({ kind: reason === "revoked" ? "denied" : "unconfirmed" });
        if (reason === "lost ACK") {
          jest.restoreAllMocks();
          expect(await f.storage.get(f.hostKey)).toMatchObject({ state: "pending-proof" });
          expect(await f.storage.get(f.ledgerKey)).toMatchObject({ currentGeneration: 1 });
          await expect(f.issue(signed)).resolves.toEqual({ kind: "denied" });
        } else {
          expect(await f.storage.get(f.hostKey)).toBeUndefined();
          expect(await f.storage.get(f.ledgerKey)).toBeUndefined();
        }
      } finally { jest.restoreAllMocks(); jest.useRealTimers(); }
    },
  );
});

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

describe("native VM2 durable owner enrollment",()=>{
  it.each(["failed-before-peer", "scope-before-disconnect", "ready-before-host-receipt",
    "no-matching-upgrade", "canceled-during-binding"] as const)("settles recovery after upgrade: %s",async outcome=>{
    jest.useFakeTimers({now:observedAt});
    try {
      const f=await authenticatedRequestFixture();
      const {readBrowserOnlyNativeEnrollmentPolicy}=await import("../src/control-plane/runtime.js");
      const {nativeProviderConsentFacts,NATIVE_BROWSER_PROVIDER_CONSENT_KEY}=await import("../src/control-plane/native-browser-provider-authority.js");
      const {readVm2FailedProofCursor,readHistoricalVm2RecoveryEnrollment}=await import("../src/control-plane/browser-only-pending-enrollment.js");
      const {createNativeBrowserProviderComposition}=await import("../src/control-plane/native-browser-provider-composition.js");
      const {BrowserOnlyConnectorLane}=await import("../src/control-plane/browser-only-connector.js");
      const {authorizeBrowserOnlyWire,classifyBrowserOnlyWire,createDeploymentBrowserOnlyIngress}=await import("../src/control-plane/browser-only-wire.js");
      const {createBrowserOnlyAttachDiagnostic}=await import("../src/control-plane/browser-only-attach-diagnostic.js");
      const {BROWSER_ONLY_LAUNCH_RELAY_PATH,BrowserOnlyLaunchRelay}=await import("../src/control-plane/browser-only-launch-relay.js");
      const {reserveVm2NativeLaunch,recordVm2NativeLaunchReceipt,readVm2FailedLaunchSnapshot,
        reconcileVm2FailedBeforePeer,recordVm2RecoveryPlacement,readCurrentVm2RecoveryReservation}=await import("../src/control-plane/browser-only-launch-intent.js");
      const {readVm2LaunchBootBinding,vm2FailedBeforePeerTerminalSha256}=await import("@vs-code-gpt/shared/browser-only-launch-contract");
      const {readVm2RecoveryPlacementApproval,readVerifiedRecoveryPlacementContext,matchesVm2RecoveryPlacementWitness,
        verifyFailedRecoveryPlacementLineage}=await import("../src/control-plane/native-recovery-placement.js");
      const {firstAdmissionRecoveryFacts,readReservedFirstAdmissionRecoveryGrant}=await import("../src/control-plane/browser-only-first-admission-recovery-consent.js");
      const {recoverySignerUrl}=await import("../src/control-plane/vm2-launch-authority-protocol.js");
      const pending=await f.storage.get<PendingBrowserOnlyEnrollment>(pendingBrowserOnlyEnrollmentKey(f.initial.registrationId));
      if(!pending)throw Error("missing fixture enrollment");
      const clientId="mcp-10000000-2000-4000-8000-100000000008",redirectUri="https://chatgpt.com/connector/oauth/native-fixture";
      await f.storage.put("owner:client:"+clientId,{client_id:clientId,redirect_uris:[redirectUri],token_endpoint_auth_method:"none",grant_types:["authorization_code"]});
      const nativePolicy={version:2,scope:"personal-public-https-v1",revision:1,clientId,redirectUri,profileId:"native-profile",
        sourceCommit:"a".repeat(40),archiveSha256:"b".repeat(64),catalogContractRevision:"c".repeat(64)};
      const binding=readVm2LaunchBootBinding({slotId:"auxiliary",slotRevision:pending.binding.slotRevision,
        ownerUserId:pending.binding.ownerUserId,registrationId:pending.binding.registrationId,runtimeId:pending.binding.runtimeId,
        keyFingerprint:pending.pin.keyFingerprint,mcpClientId:clientId,profileId:nativePolicy.profileId,sourceCommit:nativePolicy.sourceCommit,
        archiveSha256:nativePolicy.archiveSha256,launcherSha256:"d".repeat(64),unitSha256:"e".repeat(64),browserProfile:nativePolicy.scope});
      if(!binding)throw Error("invalid fixture boot binding");
      const boot={version:2 as const,enabled:true as const,policyRevision:1,binding,notBeforeMs:observedAt};
      const signerFetch=jest.fn(async (url:string,_init:RequestInit)=>{
        expect(url).toBe(recoverySignerUrl);
        return Response.json({signature:"a".repeat(128)});
      });
      const ingressToken="A".repeat(43);
      const ingressSha256=Buffer.from(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(ingressToken))).toString("hex");
      const relayToken="1".repeat(64);
      const relaySha256=Buffer.from(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(relayToken))).toString("hex");
      const env={...f.config,MCP_EDGE_ENABLED:"true",MCP_VM2_NATIVE_RECOVERY_ENABLED:"true",MCP_VM2_LAUNCH_RELAY_ENABLED:"true",
        MCP_VM2_LAUNCH_RELAY_TOKEN_SHA256:relaySha256,
        MCP_VM2_LAUNCH_SIGNER_TOKEN:"A".repeat(43),MCP_VM2_LAUNCH_SIGNER:{fetch:signerFetch},
        MCP_VM2_HOST_LAUNCH_POLICY:JSON.stringify(boot),MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY:JSON.stringify(nativePolicy),
        MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY:"",
        MCP_BROWSER_ONLY_PROTECTED_INGRESS:JSON.stringify({...pending.binding,version:1,enabled:true,
          enrollmentOperationId:pending.operationId,keyVersion:1,keyFingerprint:pending.pin.keyFingerprint,
          ingressSha256,expiresAt:pending.grant.expiresAt})};
      const initialPolicy=readBrowserOnlyNativeEnrollmentPolicy(env);
      if(!initialPolicy)throw Error("missing fixture policy");
      const consent=await nativeProviderConsentFacts(f.storage,initialPolicy,pending);
      if(!consent)throw Error("missing fixture consent");
      await f.storage.put(NATIVE_BROWSER_PROVIDER_CONSENT_KEY,{version:1,state:"approved",operationId:crypto.randomUUID(),
        revision:1,facts:consent,decidedAtMs:observedAt,observedAtMs:observedAt});
      await f.storage.delete(f.challengeKey);
      const issued=await issueBrowserOnlyChallengeFromRequest(f.storage,initialPolicy,await f.proofFor(),()=>true);
      expect(issued).toMatchObject({kind:"issued",challenge:{connectionGeneration:1}});
      if(issued.kind!=="issued")throw Error("missing fixture proof cursor");
      const old={version:2 as const,operationId:crypto.randomUUID(),kind:"start" as const,policyRevision:1,binding,
        priorGeneration:0,priorChallengeExpiresAtMs:0,issuedAtMs:observedAt,expiresAtMs:observedAt+30_000};
      const genesisPorts={readAuthority:async()=>boot,verifyPriorOff:async()=>true,verifyReceipt:async()=>true};
      const genesis=await reserveVm2NativeLaunch(f.storage,old,genesisPorts);
      if(genesis.kind!=="reserved")throw Error("missing fixture genesis");
      expect((await recordVm2NativeLaunchReceipt(f.storage,{version:1,kind:"host-claimed",operationId:old.operationId,
        intentSha256:genesis.intentSha256,observedAtMs:Date.now()},genesisPorts)).kind).toBe("recorded");
      jest.setSystemTime(Math.max(Date.parse(pending.grant.expiresAt),issued.challenge.expiresAtMs,old.expiresAtMs)+1_000);
      const failed=await readVm2FailedLaunchSnapshot(f.storage);
      const proof=await readVm2FailedProofCursor(f.storage,initialPolicy,1);
      if(!failed||!proof)throw Error("missing historical failure or proof cursor");
      const relay=new BrowserOnlyLaunchRelay(f.storage as never,env);
      const composition=createNativeBrowserProviderComposition(f.storage,env,relay,()=>nativePolicy.catalogContractRevision,()=>true);
      const {port}=composition;
      const principal={ownerScope:"owner" as const,userId:binding.ownerUserId,subject:"user:"+binding.ownerUserId,scopes:["workspaces:read"]};
      let revokeAtReservation=false,revoked=false;
      const verify=async (_tx:unknown,expected:{ownerUserId:string;clientId:string})=>{
        expect(expected).toMatchObject({ownerUserId:principal.userId,clientId});
        return revoked?null:{ownerUserId:principal.userId,clientId,subject:principal.subject,expiresAtMs:Date.now()+120_000};
      };
      const stages:string[]=[];
      const report=(stage:string,reservation?:string)=>{
        stages.push(stage);
        if(revokeAtReservation&&stage==="reservation-storage"&&reservation==="indeterminate")revoked=true;
      };
      // Absence of the first terminal still permits its protected observation.
      expect(failed.terminal).toBeUndefined();
      expect(await port.canStart(binding.runtimeId,principal,verify,report)).toBe(true);
      const failure={version:1,kind:"host-failed-quiescent",operationId:old.operationId,intentSha256:genesis.intentSha256,
        policyRevision:1,binding,connectionGeneration:1,intentExpiresAtMs:old.expiresAtMs,observedAtMs:Date.now(),
        reason:"startup-exit-before-peer"};
      const terminal=await reconcileVm2FailedBeforePeer(f.storage,failed,failure,{verifyQuiescent:async()=>proof.sha256});
      if(!terminal)throw Error("missing fixture terminal");
      const artifact={repositoryId:"1379020190",sourceCommit:binding.sourceCommit,archiveLength:512,archiveSha256:binding.archiveSha256,
        manifestSha256:"1".repeat(64),bundleSha256:"2".repeat(64),runId:"1",runAttempt:1,artifactId:"2"};
      const approval=readVm2RecoveryPlacementApproval({version:1,kind:"approved-recovery-placement",operationId:terminal.operationId,
        intentSha256:terminal.intentSha256,hostQuiescentSha256:terminal.hostQuiescentSha256,
        terminalSha256:await vm2FailedBeforePeerTerminalSha256(terminal),binding,issuerSpkiSha256:"3".repeat(64),
        artifact,approvedMigrationSha256:"4".repeat(64)});
      if(!approval)throw Error("invalid fixture placement");
      env.MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY=JSON.stringify(approval);
      const policy=readBrowserOnlyNativeEnrollmentPolicy(env);
      if(!policy)throw Error("missing placed policy");
      expect(await recordVm2RecoveryPlacement(f.storage,{version:1,kind:"recovery-placement-off",operationId:approval.operationId,
        intentSha256:approval.intentSha256,hostQuiescentSha256:approval.hostQuiescentSha256,terminalSha256:approval.terminalSha256,
        binding,issuerSpkiSha256:approval.issuerSpkiSha256,artifactAttestationSha256:artifact.bundleSha256,
        approvedMigrationSha256:approval.approvedMigrationSha256,observedAtMs:Date.now()},
      async(_tx,witness)=>matchesVm2RecoveryPlacementWitness(witness,approval))).toBe(true);
      const context=await readVerifiedRecoveryPlacementContext(f.storage,policy,terminal,binding);
      const grantFacts=context&&await firstAdmissionRecoveryFacts(f.storage,policy,pending,context);
      if(!context||!grantFacts)throw Error("missing recovery grant facts");
      const grantKey="account:vm2-first-admission-recovery-grant:v1:"+binding.registrationId+":"+old.operationId;
      const grant={version:1,kind:"first-admission-recovery",grantId:crypto.randomUUID(),facts:grantFacts,
        issuedAtMs:Date.now(),observedAtMs:Date.now(),expiresAtMs:Date.now()+120_000,state:"approved",
        reservedOperationId:null,reservedIntentSha256:null,reservedExpiresAtMs:null};
      let attachment:unknown=null;
      const writeFrame=jest.fn((message:string)=>{
        const frame=JSON.parse(message);
        const {requestId,attemptId,browserEpoch,connectionGeneration,leaseRevision}=frame;
        if(frame.type==="native-provider-lease")void Promise.resolve().then(()=>lane.receiveBrowserOnlyMessage(socket,
          JSON.stringify({type:"native-provider-lease-confirmed",requestId,attemptId,browserEpoch,connectionGeneration,leaseRevision})));
      });
      const socket=Object.assign({readyState:1,send:writeFrame,close:jest.fn()} as unknown as WebSocket,{
        serializeAttachment(value:unknown){ attachment=value; },deserializeAttachment(){ return attachment; },
      });
      const upgradeResponse=new Response(null,{status:204}); // Node lacks the Workers 101 WebSocket response constructor.
      const progress:string[]=[];
      const lane=new BrowserOnlyConnectorLane(f.storage,env,{nativeProvider:{...port,observePeer(observed,stage){
        progress.push(stage);
        if(stage==="peer-socket-accepted"){
          const stale={...observed,binding:{...observed.binding,connectionGeneration:1}};
          port.observePeer?.(stale,stage);
        }
        port.observePeer?.(observed,stage);
        // A different observation cannot advance the accepted socket.
        port.observePeer?.({...observed},"peer-lease-confirmed");
        if(stage==="peer-lease-sent")throw Error("diagnostic sink unavailable");
      }},readProof:()=>null,readPolicy:()=>policy,
        openPair:()=>({socket,response:upgradeResponse})});
      const submit=jest.spyOn(relay,"submitLaunch").mockImplementation(async ({intent})=>{
        const snapshot=await f.storage.transaction(async tx=>{
          const reservation=await readCurrentVm2RecoveryReservation(tx);
          if(!reservation)return null;
          const currentGrant=await readReservedFirstAdmissionRecoveryGrant(tx,policy,pending,context,intent.operationId,reservation.intentSha256);
          return {reservation,currentGrant};
        });
        expect(snapshot?.reservation.intent.priorGeneration).toBe(1);
        expect(snapshot?.currentGrant?.reservedOperationId).toBe(intent.operationId);
        expect(snapshot?.reservation.phase).toBe("reserved");
        if(!snapshot)throw Error("missing fixture recovery reservation");
        const next=await issueBrowserOnlyChallengeFromRequest(f.storage,policy,await f.proofFor(),composition.canIssueNative);
        expect(next).toMatchObject({kind:"issued",challenge:{connectionGeneration:2}});
        if(next.kind!=="issued")throw Error("missing recovery challenge");
        composition.peerTrace?.issued({...next.challenge,connectionGeneration:1,attemptId:"0".repeat(40)});
        composition.peerTrace?.issued(next.challenge);
        const {attemptId,browserEpoch,connectionGeneration,slotRevision}=next.challenge;
        const upgrade=new AbortController();
        const request=new Request(pending.binding.audience+"?protocol=3",{signal:upgrade.signal,headers:{upgrade:"websocket",
          "x-mcp-connector-role":"browser-only","x-mcp-browser-only-ingress":ingressToken,
          "x-mcp-browser-only-attempt":attemptId,"x-mcp-browser-only-proof":await f.possession(next.challenge)}});
        const url=new URL(request.url);
        const wire=classifyBrowserOnlyWire(request,url);
        if(wire.kind!=="attach")throw Error("missing recovery upgrade");
        const worker=createDeploymentBrowserOnlyIngress(env,{stage:"worker"});
        const durable=createDeploymentBrowserOnlyIngress(env,{stage:"durable-object",storage:f.storage});
        expect(await authorizeBrowserOnlyWire(worker?.gate,request,url,env,"worker","attach")).not.toBeNull();
        const messages:string[]=[];
        let wall=0;
        const trace=createBrowserOnlyAttachDiagnostic("durable-object",request.signal,()=>wall,message=>messages.push(message));
        composition.peerTrace?.attaching(attemptId,trace.progress);
        expect(await authorizeBrowserOnlyWire(durable?.gate,request,url,env,"durable-object","attach",()=>{
          trace.mark("credential");
          composition.peerTrace?.attaching(outcome==="no-matching-upgrade"?"0".repeat(40):attemptId,trace.progress);
        })).not.toBeNull();
        const accepted=jest.fn();
        const receipt={version:1 as const,kind:"host-claimed" as const,operationId:intent.operationId,
          intentSha256:snapshot.reservation.intentSha256,observedAtMs:Date.now()};
        trace.mark("gate");
        if(outcome==="no-matching-upgrade"){
          trace.finish();
          return receipt;
        }
        if(outcome==="canceled-during-binding"){
          f.storage.onStagedPut((key,row)=>{
            if(key===f.hostKey&&(row as {state?:string}).state==="bound-inactive"){
              wall=5000;
              upgrade.abort("synthetic abort reason");
            }
          });
          const response=await lane.accept(request,accepted,wire.possession,trace);
          trace.finish();
          expect(response.status).toBe(503);
          expect(accepted).not.toHaveBeenCalled();
          expect(lane.ownsSocket(socket)).toBe(false);
          expect(await f.storage.get(f.hostKey)).toMatchObject({state:"reserved-unattached",connectionGeneration:2});
          expect(messages).toEqual([
            'VM2_ATTACH_DIAGNOSTIC {"surface":"durable-object","canceled":true,"elapsed250ms":20,"stages250ms":{"credential":0,"gate":0,"proof-read":0,"signature":0,"reservation":0}}',
          ]);
          return receipt;
        }
        expect(await lane.accept(request,accepted,wire.possession,trace)).toBe(upgradeResponse);
        trace.finish();
        expect(accepted).toHaveBeenCalledTimes(1);
        expect(lane.ownsSocket(socket)).toBe(true);
        if(outcome==="ready-before-host-receipt" || outcome==="scope-before-disconnect"){
          await lane.receiveBrowserOnlyMessage(socket,JSON.stringify({type:"scope-ready",browserExecutor:"personal-v1",
            ownerUserId:binding.ownerUserId,registrationId:binding.registrationId,runtimeId:binding.runtimeId,
            attemptId,browserEpoch,connectionGeneration,slotRevision,catalogContractRevision:nativePolicy.catalogContractRevision}));
        }
        if(outcome==="ready-before-host-receipt"){
          await lane.receiveBrowserOnlyMessage(socket,JSON.stringify({type:"native-provider-lease-request",
            requestId:crypto.randomUUID(),attemptId,browserEpoch,connectionGeneration,leaseRevision:1}));
          expect(writeFrame).not.toHaveBeenCalled();
        }else{
          expect(lane.forget(socket)).toBe(true);
        }
        return receipt;
      });
      expect(await port.canStart(binding.runtimeId,principal,verify,report)).toBe(false);
      expect(stages.at(-1)).toBe("recovery-grant");
      await f.storage.put(grantKey,{...grant,facts:{...grantFacts,placementSha256:"0".repeat(64)}});
      expect(await port.canStart(binding.runtimeId,principal,verify,report)).toBe(false);
      const start=()=>port.start(crypto.randomUUID(),binding.runtimeId,new AbortController().signal,principal,verify,
        async()=>false,async()=>{},report);
      expect(await start()).toBe(false);
      expect(signerFetch).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      await f.storage.put(grantKey,grant);
      expect(await port.canStart(binding.runtimeId,principal,verify,report)).toBe(true);
      revokeAtReservation=true;
      expect(await start()).toBe(false);
      expect(stages.at(-1)).toBe("oauth");
      expect(await f.storage.get(grantKey)).toEqual(grant);
      expect(submit).not.toHaveBeenCalled();
      revokeAtReservation=false;
      revoked=false;

      expect(await lane.describeNativeBrowserProvider(binding.runtimeId,true,principal,verify,report)).toMatchObject({canStart:true});
      const originalTransaction=f.storage.transaction.bind(f.storage);
      let releaseObservation!:()=>void;
      const pauseObservation=new Promise<void>(resolve=>{releaseObservation=resolve;});
      const transaction=jest.spyOn(f.storage,"transaction").mockImplementationOnce(async work=>{
        await pauseObservation;
        return originalTransaction(work);
      });
      const observation=composition.wakeFailedRecoveryObservation();
      try{
        expect(await lane.authorizeNativeBrowserProvider(binding.runtimeId,true,new AbortController().signal,principal,verify,report)).toBeNull();
        expect(stages.at(-1)).toBe("recovery-observation-active");
        expect(submit).not.toHaveBeenCalled();
      }finally{
        releaseObservation();
        await observation;
        transaction.mockRestore();
      }
      if(outcome==="ready-before-host-receipt"){
        const target=await lane.authorizeNativeBrowserProvider(binding.runtimeId,true,new AbortController().signal,principal,verify,report);
        expect(target?.socket).toBe(socket);
        expect(writeFrame).toHaveBeenCalledTimes(1);
        expect(progress).toEqual(["peer-socket-accepted","peer-scope-received","peer-scope-admitted",
          "peer-lease-sent","peer-lease-confirmed"]);
        expect(await f.storage.get(grantKey)).toMatchObject({state:"consumed",grantId:grant.grantId});
        expect(signerFetch).toHaveBeenCalledTimes(1);
        expect(submit).toHaveBeenCalledTimes(1);
        expect(lane.forget(socket)).toBe(true);
        return;
      }
      expect(await start()).toBe(false);
      expect(stages.at(-1)).toBe(outcome==="canceled-during-binding" ? "peer-do-reservation" :
        outcome==="no-matching-upgrade" ? "peer-challenge-issued" :
        outcome==="scope-before-disconnect" ? "peer-scope-received" : "peer-socket-accepted");
      expect(stages).not.toContain("peer-lease-confirmed");
      expect(signerFetch).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(await f.storage.get(grantKey)).toMatchObject({state:"reserved",grantId:grant.grantId});
      expect(await start()).toBe(false);
      expect(submit).toHaveBeenCalledTimes(1);

      const reservedGrant=await f.storage.get<{reservedExpiresAtMs:number}>(grantKey);
      if(!reservedGrant?.reservedExpiresAtMs)throw Error("missing fixture recovery deadline");
      jest.setSystemTime(reservedGrant.reservedExpiresAtMs+1_000);
      const failedRecovery=await readVm2FailedLaunchSnapshot(f.storage);
      if(!failedRecovery)throw Error("missing fixture failed recovery");
      const ledger=await f.storage.get<BrowserOnlyChallengeRequestLedger>(f.ledgerKey);
      if(!ledger)throw Error("missing fixture request ledger");
      expect(ledger.uses.some(use=>use.expiresAtMs>Date.parse(pending.grant.expiresAt))).toBe(true);
      await f.storage.put(f.ledgerKey,{...ledger,uses:ledger.uses.map(use=>({...use,expiresAtMs:reservedGrant.reservedExpiresAtMs+1}))});
      expect(await readVm2FailedProofCursor(f.storage,policy,2)).toBeNull();
      await f.storage.put(f.ledgerKey,ledger);
      await f.storage.put(grantKey,{...reservedGrant,reservedExpiresAtMs:reservedGrant.reservedExpiresAtMs+1});
      expect(await readVm2FailedProofCursor(f.storage,policy,2)).toBeNull();
      await f.storage.put(grantKey,reservedGrant);
      const recoveredProof=await readVm2FailedProofCursor(f.storage,policy,2);
      expect(recoveredProof?.cursor.connectionGeneration).toBe(2);
      if(!recoveredProof)throw Error("missing validated recovery cursor");
      const hostFailure={
        ...failure,operationId:failedRecovery.intent.operationId,intentSha256:failedRecovery.intentSha256,
        connectionGeneration:2,intentExpiresAtMs:failedRecovery.intent.expiresAtMs,observedAtMs:Date.now(),
      };
      jest.setSystemTime(Date.now()+35_000);
      const queued=Promise.withResolvers<void>();
      f.storage.onStagedPut((_key,row)=>{
        if((row as {job?:{kind?:string};state?:string})?.job?.kind==="observe-failed-quiescent" &&
           (row as {state?:string}).state==="queued")queued.resolve();
      });
      const relayRequest=(body:unknown)=>new Request(new URL(BROWSER_ONLY_LAUNCH_RELAY_PATH,env.MCP_PUBLIC_BASE_URL),{
        method:"POST",headers:{authorization:"Bearer "+relayToken,"content-type":"application/json"},body:JSON.stringify(body),
      });
      const wake=composition.wakeFailedRecoveryObservation();
      await queued.promise;
      const poll=await relay.fetch(relayRequest({version:1,kind:"poll"}));
      expect(poll.status).toBe(200);
      const job=await poll.json() as {requestId:string};
      expect(job).toMatchObject({kind:"observe-failed-quiescent",payload:{failedQuiescent:{
        intentSha256:failedRecovery.intentSha256,connectionGeneration:2,
      }}});
      const finish=(receipt:typeof hostFailure)=>relay.fetch(relayRequest({version:1,kind:"finish",requestId:job.requestId,
        result:{version:1,kind:"host-failed-quiescent-readback",observedAtMs:Date.now(),receipt},
      }));
      expect((await finish({...hostFailure,connectionGeneration:1})).status).toBe(404);
      expect((await finish(hostFailure)).status).toBe(204);
      await jest.advanceTimersByTimeAsync(250);
      await wake;
      const recovered=await readVm2FailedLaunchSnapshot(f.storage);
      expect(recovered?.terminal).toMatchObject({
        kind:"failed-before-peer",connectionGeneration:2,proofCursorSha256:recoveredProof.sha256,
      });
      if(!recovered?.terminal)throw Error("missing fixture reconciled terminal");
      const reconciled=recovered.terminal;
      const verifyLineage=(current:typeof policy)=>f.storage.transaction(async tx=>{
        const enrollment=await readHistoricalVm2RecoveryEnrollment(tx,current);
        return !!enrollment&&await verifyFailedRecoveryPlacementLineage(tx,current,enrollment,recovered,reconciled);
      });
      expect(await verifyLineage(policy)).toBe(true);
      await f.storage.put(grantKey,{...reservedGrant,reservedExpiresAtMs:reservedGrant.reservedExpiresAtMs+1});
      expect(await verifyLineage(policy)).toBe(false);
      await f.storage.put(grantKey,reservedGrant);
      const oldPlacement=env.MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY;
      env.MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY=JSON.stringify({...approval,approvedMigrationSha256:"0".repeat(64)});
      const changedPolicy=readBrowserOnlyNativeEnrollmentPolicy(env);
      expect(changedPolicy).toBeTruthy();
      if(!changedPolicy)throw Error("missing fixture altered policy");
      expect(await verifyLineage(changedPolicy)).toBe(false);
      env.MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY=oldPlacement;
      if(outcome==="canceled-during-binding"){
        // A newly loaded Worker must report an already durable terminal on a
        // normal authenticated poll, without enqueuing another host job.
        const restarted=createNativeBrowserProviderComposition(f.storage,env,relay,()=>nativePolicy.catalogContractRevision,()=>true);
        const log=jest.spyOn(console,"info").mockImplementation(()=>{});
        const writes=jest.fn();
        f.storage.onStagedPut(writes);
        const readback=async(authenticated=true)=>{
          const request=relayRequest({version:1,kind:"poll"});
          if(!authenticated)request.headers.set("authorization","Bearer "+"2".repeat(64));
          const observations:Promise<void>[]=[];
          const reply=await relay.fetch(request,()=>observations.push(restarted.wakeFailedRecoveryObservation()));
          await Promise.all(observations);
          return reply.status;
        };
        try {
          expect(await readback(false)).toBe(404);
          expect(log).not.toHaveBeenCalled();
          await f.storage.put(grantKey,{...reservedGrant,reservedExpiresAtMs:reservedGrant.reservedExpiresAtMs+1});
          expect(await readback()).toBe(204);
          expect(log).not.toHaveBeenCalled();
          await f.storage.put(grantKey,reservedGrant);
          await f.storage.put(f.ledgerKey,{...ledger,currentAttemptId:"bca_"+crypto.randomUUID()});
          expect(await readback()).toBe(204);
          expect(log).not.toHaveBeenCalled();
          await f.storage.put(f.ledgerKey,ledger);
          expect(await readback()).toBe(204);
          expect(await readback()).toBe(204);
          expect(log.mock.calls).toEqual([["VM2_RECOVERY_TERMINAL_VERIFIED generation=2"]]);
          expect(writes).not.toHaveBeenCalled();
        } finally { log.mockRestore(); }
      }
      expect(await f.storage.get(grantKey)).toMatchObject({state:"reserved",grantId:grant.grantId});
      expect(submit).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); }
  });

  it("requires observed consent and exact independent boot witness, then reissues only fresh proof after E",async()=>{
    jest.useFakeTimers({now:observedAt});
    try{
      const f=await authenticatedRequestFixture();
      const {readBrowserOnlyNativeEnrollmentPolicy}=await import("../src/control-plane/runtime.js");
      const {nativeProviderConsentFacts,readNativeBrowserProviderAuthority,acknowledgeNativeBrowserProviderPeer,
        NATIVE_BROWSER_PROVIDER_CONSENT_KEY}=await import("../src/control-plane/native-browser-provider-authority.js");
      const {readCurrentObservedBrowserOnlyEnrollment,hasVerifiedNativeAdmission}=await import("../src/control-plane/browser-only-pending-enrollment.js");
      const {readVm2AnyLaunchIntent,vm2LaunchIntentSha256}=await import("@vs-code-gpt/shared/browser-only-launch-contract");
      const pending=await f.storage.get<PendingBrowserOnlyEnrollment>(pendingBrowserOnlyEnrollmentKey(f.initial.registrationId));
      if(!pending)throw new Error("missing fixture pin");
      const clientId="mcp-10000000-2000-4000-8000-100000000008",redirectUri="https://chatgpt.com/connector/oauth/native-fixture";
      await f.storage.put("owner:client:"+clientId,{client_id:clientId,redirect_uris:[redirectUri],token_endpoint_auth_method:"none",grant_types:["authorization_code"]});
      const n={version:2,scope:"personal-public-https-v1",revision:1,clientId,redirectUri,profileId:"native-profile",
        sourceCommit:"a".repeat(40),archiveSha256:"b".repeat(64),catalogContractRevision:"c".repeat(64)};
      const token="A".repeat(43);
      const ingressSha256=[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(token)))].map(x=>x.toString(16).padStart(2,"0")).join("");
      const env={...f.config,MCP_EDGE_ENABLED:"true",
        MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY:JSON.stringify(n),MCP_BROWSER_ONLY_PROTECTED_INGRESS:JSON.stringify({
          version:1,enabled:true,slotId:"auxiliary",purpose:"browser-only",slotRevision:pending.binding.slotRevision,
          ownerUserId:pending.binding.ownerUserId,registrationId:pending.binding.registrationId,runtimeId:pending.binding.runtimeId,
          audience:pending.binding.audience,enrollmentOperationId:pending.operationId,keyVersion:1,keyFingerprint:pending.pin.keyFingerprint,
          ingressSha256,expiresAt:pending.grant.expiresAt,
        })};
      const policy=readBrowserOnlyNativeEnrollmentPolicy(env);
      const {authorizeBrowserOnlyWire,createDeploymentBrowserOnlyIngress}=await import("../src/control-plane/browser-only-wire.js");
      const gateRequest=()=>new Request(pending.binding.audience+"?protocol=3",{method:"POST",body:"fixture",headers:{
        "x-mcp-connector-role":"browser-only","content-type":"application/jwt","x-mcp-browser-only-ingress":token}});
      const checkWire=async(stage:"worker"|"durable-object")=>{
        const wire=createDeploymentBrowserOnlyIngress(env,stage==="worker"?{stage}:{stage,storage:f.storage});
        const request=gateRequest();return authorizeBrowserOnlyWire(wire?.gate,request,new URL(request.url),env,stage,"issue");
      };
      if(!policy)throw new Error("missing native fixture policy");
      const facts=await nativeProviderConsentFacts(f.storage,policy,pending);if(!facts)throw new Error("missing native consent facts");
      const row={version:1,state:"approved",operationId:crypto.randomUUID(),revision:1,facts,decidedAtMs:observedAt,observedAtMs:null};
      await f.storage.put(NATIVE_BROWSER_PROVIDER_CONSENT_KEY,row);
      jest.setSystemTime(f.initial.expiresAtMs);
      expect((await issueBrowserOnlyChallengeFromRequest(f.storage,policy,await f.proofFor(),()=>true)).kind).toBe("denied");
      await f.storage.put(NATIVE_BROWSER_PROVIDER_CONSENT_KEY,{...row,observedAtMs:observedAt});
      expect((await checkWire("worker"))?.nativeProvider).toBeDefined();
      expect((await checkWire("durable-object"))?.nativeProvider).toBeDefined();
      const issued=await issueBrowserOnlyChallengeFromRequest(f.storage,policy,await f.proofFor(),()=>true);
      if(issued.kind!=="issued")throw new Error("expected native challenge");
      let observation:import("../src/control-plane/browser-only-proof-verifier.js").TimelyBrowserOnlyBinding|undefined;
      await verifyAndBindBrowserOnlyInitialProof(f.storage,policy,issued.challenge.attemptId,await f.possession(issued.challenge),
        async value=>{observation=value;},true);
      if(!observation)throw new Error("expected bound authenticated proof");
      const now=Date.now(),intent=readVm2AnyLaunchIntent({version:2,operationId:crypto.randomUUID(),kind:"relaunch",policyRevision:1,
        binding:{slotId:"auxiliary",slotRevision:pending.binding.slotRevision,ownerUserId:pending.binding.ownerUserId,
          registrationId:pending.binding.registrationId,runtimeId:pending.binding.runtimeId,keyFingerprint:pending.pin.keyFingerprint,
          mcpClientId:clientId,profileId:n.profileId,sourceCommit:n.sourceCommit,archiveSha256:n.archiveSha256,
          launcherSha256:"e".repeat(64),unitSha256:"f".repeat(64),browserProfile:n.scope},
        priorGeneration:issued.challenge.connectionGeneration-1,priorChallengeExpiresAtMs:f.initial.expiresAtMs,
        issuedAtMs:now,expiresAtMs:now+30_000});
      if(intent?.version!==2)throw new Error("bad native boot fixture");
      const sha=await vm2LaunchIntentSha256(intent);if(!sha)throw new Error("bad boot digest");
      const hostClaimed={version:1 as const,kind:"host-claimed" as const,operationId:intent.operationId,intentSha256:sha,observedAtMs:now};
      const peerReady={...hostClaimed,kind:"peer-ready" as const,attemptId:issued.challenge.attemptId,browserEpoch:issued.challenge.browserEpoch,
        connectionGeneration:issued.challenge.connectionGeneration,leaseExpiresAtMs:now+20_000};
      const witness={intent,intentSha256:sha,hostClaimed,peerReady};
      await expect(f.storage.transaction(tx=>acknowledgeNativeBrowserProviderPeer(tx,policy,observation!,
        {...witness,intentSha256:"0".repeat(64)}))).resolves.toBe(false);
      await expect(readNativeBrowserProviderAuthority(f.storage,policy,pending)).resolves.toBeNull();
      await expect(f.storage.transaction(tx=>acknowledgeNativeBrowserProviderPeer(tx,policy,observation!,witness))).resolves.toBe(true);
      jest.setSystemTime(Date.parse(policy.expiresAt)+1_000);
      const durable=await readCurrentObservedBrowserOnlyEnrollment(f.storage,policy);
      expect(durable&&hasVerifiedNativeAdmission(durable)).toBe(true);
      expect((await checkWire("worker"))?.nativeProvider).toBeDefined();
      expect((await checkWire("durable-object"))?.nativeProvider).toBeDefined();
      // A routine new official release changes placement only, not the approved owner/client consent.
      const {recordNativeProviderPreinstallGrant,prepareNativeProviderReleaseTransition,readNativeProviderReleasePlacement,verifyNativeRotationOffPlacement,reserveNativeOffInstall,readReservedNativeOffInstall,claimNativeOffInstallDispatch,recordNativeOffInstallResult}=await import("../src/control-plane/native-browser-provider-authority.js");
      const nextArtifact={repositoryId:"1379020190",sourceCommit:"1".repeat(40),archiveLength:8387949,archiveSha256:"2".repeat(64),
        manifestSha256:"3".repeat(64),bundleSha256:"4".repeat(64),runId:"1234",runAttempt:1 as const,artifactId:"5678"};
      const installGrantSha256="5".repeat(64),nextNative={...n,sourceCommit:nextArtifact.sourceCommit,archiveSha256:nextArtifact.archiveSha256,
        catalogContractRevision:"6".repeat(64),approvedArtifact:nextArtifact,installGrantSha256};
      const nextPolicy=readBrowserOnlyNativeEnrollmentPolicy({...env,MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY:JSON.stringify(nextNative)});
      if(!nextPolicy)throw new Error("missing official release transition policy");
      const newBinding={...intent.binding,sourceCommit:nextArtifact.sourceCommit,archiveSha256:nextArtifact.archiveSha256,
        launcherSha256:"7".repeat(64),unitSha256:"8".repeat(64)};
      const transitionNow=Date.now(),nonce=crypto.randomUUID();
      const transitionExpected={nonce,issuedAtMs:transitionNow-1,expiresAtMs:transitionNow+30_000,priorIntent:intent,priorIntentSha256:sha,
        expectedBoot:{version:2 as const,enabled:true as const,policyRevision:1,binding:newBinding,notBeforeMs:observedAt}};
      const preNonce=crypto.randomUUID();
      const pinExpected={...transitionExpected,nonce:preNonce,artifact:nextArtifact,catalogContractRevision:nextNative.catalogContractRevision};
      const pinWitness={version:1,kind:"prepared-release-off-grant",candidateKey:"a".repeat(64),nonce:preNonce,priorIntentSha256:sha,
        priorGeneration:issued.challenge.connectionGeneration,priorBinding:intent.binding,artifact:nextArtifact,
        grantSha256:installGrantSha256,grantExpiresAtMs:transitionNow+120_000,observedAtMs:transitionNow};
      await expect(f.storage.transaction(tx=>recordNativeProviderPreinstallGrant(tx,policy,pending,pinExpected,pinWitness,()=>false))).resolves.toBe(false);
      await expect(f.storage.transaction(tx=>recordNativeProviderPreinstallGrant(tx,policy,pending,pinExpected,{...pinWitness,artifact:{...nextArtifact,artifactId:"999"}},()=>true))).resolves.toBe(false);
      await expect(f.storage.transaction(tx=>recordNativeProviderPreinstallGrant(tx,policy,pending,pinExpected,pinWitness,()=>true))).resolves.toBe(true);
      await expect(f.storage.transaction(tx=>recordNativeProviderPreinstallGrant(tx,policy,pending,pinExpected,pinWitness,()=>true))).resolves.toBe(false);
      const {readVm2OffInstallIntent,vm2OffInstallIntentSha256}=await import("@vs-code-gpt/shared/browser-only-launch-contract");
      const installIntent=readVm2OffInstallIntent({version:1,kind:"install-off",operationId:crypto.randomUUID(),
        policyRevision:intent.policyRevision,priorIntent:intent,priorIntentSha256:sha,priorGeneration:issued.challenge.connectionGeneration,
        candidateKey:pinWitness.candidateKey,grantSha256:installGrantSha256,artifact:nextArtifact,issuedAtMs:transitionNow,expiresAtMs:transitionNow+30_000});
      if(!installIntent)throw new Error("missing prepared installer operation");
      const installDigest=await vm2OffInstallIntentSha256(installIntent);
      if(!installDigest)throw new Error("missing installer digest");
      const installAuthority={policy,pending,quiescent:()=>true,verifyPriorOff:async()=>true};
      await expect(f.storage.transaction(tx=>reserveNativeOffInstall(tx,installAuthority,installIntent,installDigest))).resolves.toBe(true);
      await expect(f.storage.transaction(tx=>reserveNativeOffInstall(tx,installAuthority,installIntent,installDigest))).resolves.toBe(false);
      await expect(readReservedNativeOffInstall(f.storage,installAuthority,installIntent,installDigest)).resolves.toBe(true);
      await expect(f.storage.transaction(tx=>claimNativeOffInstallDispatch(tx,installAuthority,installIntent,installDigest))).resolves.toBe(true);
      await expect(f.storage.transaction(tx=>claimNativeOffInstallDispatch(tx,installAuthority,installIntent,installDigest))).resolves.toBe(false);
      await expect(readReservedNativeOffInstall(f.storage,installAuthority,installIntent,installDigest)).resolves.toBe(false);
      const installResult={version:1,status:"installed-off",operationId:installIntent.operationId,intentSha256:installDigest,
        candidateKey:pinWitness.candidateKey,grantSha256:installGrantSha256};
      await expect(f.storage.transaction(tx=>recordNativeOffInstallResult(tx,installAuthority,installIntent,installDigest,installResult))).resolves.toBe(true);
      await expect(f.storage.transaction(tx=>recordNativeOffInstallResult(tx,installAuthority,installIntent,installDigest,installResult))).resolves.toBe(false);
      const installedRecord={schemaVersion:1,sourceCommit:nextArtifact.sourceCommit,archiveLength:nextArtifact.archiveLength,archiveSha256:nextArtifact.archiveSha256};
      const settledSha256=[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(installedRecord))))].map(x=>x.toString(16).padStart(2,"0")).join("");
      const transitionWitness={version:1,kind:"installed-release-off",nonce,priorIntentSha256:sha,priorGeneration:issued.challenge.connectionGeneration,
        binding:newBinding,artifact:nextArtifact,grantSha256:installGrantSha256,settledSha256,observedAtMs:transitionNow};
      await expect(f.storage.transaction(tx=>prepareNativeProviderReleaseTransition(tx,nextPolicy,pending,transitionExpected,
        {...transitionWitness,artifact:{...nextArtifact,bundleSha256:"0".repeat(64)}},()=>true))).resolves.toBe(false);
      await expect(readNativeProviderReleasePlacement(f.storage,nextPolicy,pending)).resolves.toBeNull();
      await expect(f.storage.transaction(tx=>verifyNativeRotationOffPlacement(tx,policy,pending,nextArtifact,nonce,transitionWitness,"stage",()=>true))).resolves.toMatchObject({approvedArtifact:nextArtifact,installGrantSha256,installedBinding:newBinding});
      const activationNonce=crypto.randomUUID();
      await expect(f.storage.transaction(tx=>verifyNativeRotationOffPlacement(tx,policy,pending,nextArtifact,activationNonce,{...transitionWitness,nonce:activationNonce},"activate",()=>true))).resolves.toMatchObject({approvedArtifact:nextArtifact,installGrantSha256,installedBinding:newBinding});
      await expect(f.storage.transaction(tx=>verifyNativeRotationOffPlacement(tx,policy,pending,nextArtifact,nonce,transitionWitness,"activate",()=>true))).resolves.toBeNull();
      await expect(f.storage.transaction(tx=>prepareNativeProviderReleaseTransition(tx,nextPolicy,pending,transitionExpected,transitionWitness,()=>true))).resolves.toBe(false);
      expect(await readNativeProviderReleasePlacement(f.storage,nextPolicy,pending)).not.toBeNull();
      await expect(readNativeBrowserProviderAuthority(f.storage,nextPolicy,pending)).resolves.toBeNull();
      const next=await readCurrentObservedBrowserOnlyEnrollment(f.storage,nextPolicy);
      expect(next&&hasVerifiedNativeAdmission(next)).toBe(true);
      const fresh=await f.proofFor();
      expect((await issueBrowserOnlyChallengeFromRequest(f.storage,nextPolicy,fresh,()=>false)).kind).toBe("denied");
      expect((await issueBrowserOnlyChallengeFromRequest(f.storage,nextPolicy,fresh,()=>true)).kind).toBe("issued");
      expect((await issueBrowserOnlyChallengeFromRequest(f.storage,nextPolicy,fresh,()=>true)).kind).toBe("denied");
      await f.storage.put(NATIVE_BROWSER_PROVIDER_CONSENT_KEY,{...row,state:"revoked",observedAtMs:Date.now()});
      await expect(readCurrentObservedBrowserOnlyEnrollment(f.storage,policy)).resolves.toBeNull();
      await expect(checkWire("durable-object")).resolves.toBeNull();
      expect((await issueBrowserOnlyChallengeFromRequest(f.storage,policy,await f.proofFor(),()=>true)).kind).toBe("denied");
    }finally{jest.useRealTimers();}
  });
});
