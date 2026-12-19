import { SignJWT } from "edge-browser-jose";
import { EdgeAccountStore, pendingBrowserOnlyEnrollmentKey, type AccountStorage } from "../src/control-plane/account-store.js";
import { EdgeOwnerOAuth } from "../src/control-plane/owner-oauth.js";
import { BrowserOnlyConnectorLane } from "../src/control-plane/browser-only-connector.js";
import {
  browserOnlyInitialProofChallengeKey, planBrowserOnlyInitialProofChallenge, type PendingBrowserOnlyEnrollment,
} from "../src/control-plane/browser-only-pending-enrollment.js";
import { AUXILIARY_SLOT_AUTHORITY_KEY, readBrowserOnlyInitialEnrollmentPolicy } from "../src/control-plane/runtime.js";
import type { BrowserOnlyViewerSelection } from "../src/control-plane/browser-only-viewer-consent.js";

const v2ProofType = "mcp-browser-only-initial-proof-v2+jwt";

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

async function initialV2Exchange(origin: string, password: string, observedAt: number, fixtureKey: CryptoKey,
  publicKeySpkiDer: Uint8Array<ArrayBuffer>, keyFingerprint: string, beforeAdmission?: (ownerUserId: string) => Promise<void>) {
  const storage = stagedV2Storage();
  const accounts = new EdgeAccountStore(storage);
  const owner = await accounts.createSingleUserIdentity("Synthetic v2 proof owner");
  const oauthConfig = {
    publicBaseUrl: new URL(origin), mcpPath: "/mcp",
    scopes: ["workspaces:read"], accessTokenTtlSeconds: 60, refreshTokenTtlSeconds: 600, resourceName: "V2 fixture",
  };
  const oauthFor = (reader: Pick<AccountStorage, "get">) => new EdgeOwnerOAuth({
    get: reader.get.bind(reader),
    put: async () => { throw new Error("A pinned OAuth read must not write"); },
    delete: async () => { throw new Error("A pinned OAuth read must not delete"); },
  }, oauthConfig);
  const oauth = new EdgeOwnerOAuth(storage, oauthConfig);
  await oauth.rotateOwnerPassword(password);
  await oauth.activateSingleUser(owner.id);
  // Do not consume a short admission lease while the isolated native browser starts.
  if (beforeAdmission) {
    await beforeAdmission(owner.id);
    observedAt = Math.floor(Date.now() / 1000) * 1000;
  }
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
    pin: { keyVersion: 1, keyFingerprint, publicKeySpkiDer: publicKeySpkiDer },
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
  return { storage, oauth, oauthFor, slotRow, config, policy, challengeKey, initial, claims, sign, signedUntil };
}


/** Actual verifier and lane with test-only storage/socket boundaries. */
type WireSocket = ReturnType<ConstructorParameters<typeof BrowserOnlyConnectorLane>[2]["openPair"]>["socket"];
export async function prepareComposedBrowserOnlyConnection(origin: string, password: string,
  beforeAdmission?: (ownerUserId: string) => Promise<void>, inheritedWireSocket?: WireSocket) {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("publicKey" in pair) || !("privateKey" in pair)) throw new Error("Expected an Ed25519 fixture key pair");
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", publicKey));
  const fingerprint = Array.from(hash, b => b.toString(16).padStart(2, "0")).join("");
  const now = Math.floor(Date.now() / 1000) * 1000;
  const f = await initialV2Exchange(origin, password, now, pair.privateKey, publicKey, fingerprint, beforeAdmission);
  let attachment: unknown = null;
  let closed = false;
  const fixtureSocket = {
    get readyState() { return closed ? 3 : 1; },
    close() { closed = true; },
  } as unknown as WebSocket;
  const socket = inheritedWireSocket ?? Object.assign(fixtureSocket, {
    serializeAttachment(value: unknown) { attachment = value; },
    deserializeAttachment() { return attachment; },
  });
  const proof = await f.sign();
  const lane = new BrowserOnlyConnectorLane(f.storage, f.config, {
    readProof: () => ({ attemptId: f.initial.attemptId, proof }),
    openPair: () => ({ socket, response: new Response(null, { status: 204 }) }),
  });
  const admission = await lane.accept(new Request(f.initial.audience + "?protocol=3", {
    headers: { upgrade: "websocket", "x-mcp-connector-role": "browser-only" },
  }), () => {});
  if (admission.status !== 204 || !lane.ownsSocket(socket)) throw new Error("Expected real B lease admission");
  const lease = Object.freeze({
    slotId: "auxiliary" as const, ownerUserId: f.initial.ownerUserId, registrationId: f.initial.registrationId,
    runtimeId: f.initial.runtimeId, browserEpoch: f.initial.browserEpoch, slotRevision: f.initial.slotRevision,
    connectionGeneration: f.initial.connectionGeneration, attemptId: f.initial.attemptId, leaseExpiresAtMs: f.signedUntil,
  });
  return { storage: f.storage, oauth: f.oauth, oauthFor: f.oauthFor, lane, socket, lease, keyFingerprint: fingerprint };
}

export async function prepareComposedViewerEdge(origin: string, password: string, taskId: string, tabId: string,
  beforeAdmission?: (ownerUserId: string) => Promise<void>, inheritedWireSocket?: WireSocket) {
  const edge = await prepareComposedBrowserOnlyConnection(origin, password, beforeAdmission, inheritedWireSocket);
  const selection: BrowserOnlyViewerSelection = Object.freeze({ ...edge.lease, taskId, tabId, selectionRevision: 1 });
  return { ...edge, selection };
}

/** Use the real public PKCE and token handlers with a throwaway owner/client. */
export async function fixtureMcpBearer(oauth: EdgeOwnerOAuth, origin: string, password: string): Promise<string> {
  const uri = "https://chatgpt.com/connector/oauth/test-client";
  const resource = origin + "/mcp";
  const registered = await oauth.handle(new Request(origin + "/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Synthetic MCP Chrome composition", redirect_uris: [uri],
      token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  }));
  if (registered?.status !== 201) throw new Error("Fixture PKCE client registration failed");
  const { client_id } = await registered.json() as { client_id: string };
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = Buffer.from(hash).toString("base64url");
  const form = (path: string, fields: Record<string, string>) => new Request(origin + path, {
    method: "POST", body: new URLSearchParams(fields),
  });
  const consent = await oauth.handle(form("/authorize", {
    response_type: "code", client_id, redirect_uri: uri, code_challenge: challenge,
    code_challenge_method: "S256", scope: "workspaces:read", state: crypto.randomUUID(), resource,
    owner_password: password,
  }));
  const redirect = consent?.status === 302 ? consent.headers.get("location") : null;
  const code = redirect && new URL(redirect).searchParams.get("code");
  if (!code) throw new Error("Fixture authorization code was not issued");
  const token = await oauth.handle(form("/token", { grant_type: "authorization_code", client_id, code,
    redirect_uri: uri, code_verifier: verifier, resource }));
  if (!token?.ok) throw new Error("Fixture access token was not issued");
  const { access_token } = await token.json() as { access_token: string };
  if (typeof access_token !== "string") throw new Error("Fixture MCP access token unavailable");
  return access_token;
}
