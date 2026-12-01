import { describe, expect, it, jest } from "@jest/globals";
import { webcrypto, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from "node:crypto";
import { runInNewContext } from "node:vm";
import { DeviceAdminDashboard } from "../src/control-plane/device-admin-dashboard.js";
import { CREDENTIAL_INPUT_SCRIPT, CREDENTIAL_PAGE, CREDENTIAL_DATA } from "../src/control-plane/credential-input-page.js";
import { isAllowedEdgeRequest, parseCredentialInput, importCredentialServiceKey, signCredentialServiceFrame, verifyCredentialServiceFrame, type CredentialInputRequest } from "@mcp-access-stack/edge-protocol";

jest.unstable_mockModule("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected ctx: unknown) {}
  },
}), { virtual: true });

const origin = "https://edge.example";
const owner = "usr_11111111-1111-4111-8111-111111111111";
const id = "22222222-2222-4222-8222-222222222222";
const binding = { ownerUserId: owner, workspaceId: "workspace-test", provider: "fixture", consumer: "fixture", operationId: "op-fixture" };
const expiresAt = Date.now() + 300_000;
const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const salt = Buffer.alloc(32, 7);
const challenge = {
  id, expiresAt, publicKey: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
  salt: salt.toString("base64url"),
  context: JSON.stringify(["mcp-v3-credential-handoff-v1", id, JSON.stringify(Object.values(binding)), expiresAt]),
};
const inspection = { binding, state: "awaiting_input", challenge };
const inspect = { action: "inspect", id };
const envelope = { publicKey: "a", iv: "a".repeat(16), ciphertext: "b", tag: "a".repeat(22) };

function fixture(enabled = true) {
  const records = new Map<string, unknown>();
  let version = "v1";
  let response: unknown = inspection;
  const relay = jest.fn(async (_request: Request, _owner: string, _input: CredentialInputRequest) =>
    Response.json(response));
  const dashboard = new DeviceAdminDashboard({
    get: async <T>(k: string) => records.get(k) as T | undefined,
    put: async <T>(k: string, v: T) => { records.set(k, v); },
    delete: async (k: string) => records.delete(k),
  }, {
    authenticate: async () => ({ userId: owner, credentialVersion: version }),
    credentialVersion: async () => version,
    devices: async () => [],
    ...(enabled ? { credentialInput: relay } : {}),
  });
  async function login() {
    const result = await dashboard.handle(new Request(origin + "/admin/devices", {
      method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" },
      body: "owner_password=fixture",
    }));
    return result.headers.get("set-cookie")!.split(";")[0]!;
  }
  const post = (body: unknown, cookie: string, extra: Record<string, string> = {}) =>
    dashboard.handle(new Request(origin + CREDENTIAL_DATA, {
      method: "POST", headers: { origin, cookie, "content-type": "application/json", ...extra },
      body: JSON.stringify(body),
    }));
  return { dashboard, login, post, relay, records, rotate: () => { version = "v2"; },
    respond: (value: unknown) => { response = value; } };
}

describe("owner credential input", () => {
  it("keeps the page disabled by default; enabled page requires the owner cookie and restrictive CSP", async () => {
    const off = fixture(false);
    const cookie = await off.login();
    expect((await off.dashboard.handle(new Request(origin + CREDENTIAL_PAGE, { headers: { cookie } }))).status).toBe(404);
    const f = fixture();
    expect((await f.dashboard.handle(new Request(origin + CREDENTIAL_PAGE))).status).toBe(303);
    expect((await f.post(inspect, "")).status).toBe(401);
    const page = await f.dashboard.handle(new Request(origin + CREDENTIAL_PAGE, { headers: { cookie: await f.login() } }));
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("cache-control")).toBe("no-store");
    const html = await page.text();
    expect(html).toContain('type="password"');
    expect(html).toContain('maxlength="16384" disabled');
    expect(f.relay).not.toHaveBeenCalled();
  });

  it("binds the relay to the authenticated owner and rejects CSRF, plaintext, oversize and extra fields", async () => {
    const f = fixture();
    const cookie = await f.login();
    for (const [body, headers, status] of [
      [inspect, { origin: "https://evil.example" }, 403],
      [inspect, { "sec-fetch-site": "cross-site" }, 403],
      [inspect, { origin: "null", "sec-fetch-site": "same-origin" }, 403],
      [{ ...inspect, ownerUserId: "other" }, {}, 400],
      [{ action: "submit", id, secret: "synthetic" }, {}, 400],
      [{ action: "execute", id }, {}, 400],
      [{ action: "submit", id, envelope: { ...envelope, ciphertext: "a".repeat(25_000) } }, {}, 400],
      [inspect, { "content-type": "text/plain" }, 400],
    ] as const) {
      expect((await f.post(body, cookie, headers)).status).toBe(status);
    }
    expect(f.relay).not.toHaveBeenCalled();
    const result = await f.post(inspect, cookie);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual(inspection);
    expect(f.relay).toHaveBeenCalledWith(expect.any(Request), owner, inspect);
    f.respond({ state: "ready" });
    expect(await (await f.post({ action: "submit", id, envelope }, cookie)).json()).toEqual({ state: "ready" });
    expect(f.relay).toHaveBeenCalledTimes(2);
    f.rotate();
    expect((await f.post(inspect, cookie)).status).toBe(401);
    expect(f.relay).toHaveBeenCalledTimes(2);
  });

  it("never returns unexpected upstream credential material or a different binding", async () => {
    const f = fixture();
    const cookie = await f.login();
    for (const value of [
      { ...inspection, secret: "synthetic" },
      { ...inspection, binding: { ...binding, ownerUserId: "other" } },
      { ...inspection, challenge: { ...challenge, context: "wrong" } },
      { ...inspection, challenge: { ...challenge, id: "wrong" } },
    ]) {
      f.respond(value);
      const result = await f.post(inspect, cookie);
      expect(result.status).toBe(503);
      expect(await result.json()).toEqual({ error: "credential_input_outcome_unknown" });
    }
    f.respond({ state: "ready", secret: "synthetic" });
    expect((await f.post({ action: "submit", id, envelope }, cookie)).status).toBe(503);
  });

  it("allows the exact internal POST in the transport but not public Worker or Durable Object requests", async () => {
    expect(isAllowedEdgeRequest("POST", "/_credentials/handoff")).toBe(true);
    expect(isAllowedEdgeRequest("POST", "/_credentials/handoff?x=1")).toBe(false);
    expect(isAllowedEdgeRequest("GET", "/_credentials/handoff")).toBe(false);
    expect(isAllowedEdgeRequest("POST", "/_credentials/enroll")).toBe(true);
    expect(isAllowedEdgeRequest("POST", "/_credentials/enroll?x=1")).toBe(false);
    expect(isAllowedEdgeRequest("GET", "/_credentials/enroll")).toBe(false);
    const { default: worker } = await import("../src/index.js");
    const { McpSession } = await import("../src/mcp-session.js");
    const relay = jest.fn(async () => Response.json({ state: "ready" }));
    const env = { MCP_EDGE_ENABLED: "true", MCP_CREDENTIAL_HANDOFF_ENABLED: "true",
      MCP_SESSION: { idFromName: () => "primary", get: () => ({ fetch: relay }) } };
    const request = () => new Request(origin + "/_credentials/handoff", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture" },
      body: JSON.stringify(inspect),
    });
    expect((await worker.fetch(request(), env as never)).status).toBe(404);
    expect(relay).not.toHaveBeenCalled();
    const storage = { get: async () => undefined };
    const ctx = { storage, blockConcurrencyWhile: jest.fn((fn: () => Promise<void>) => fn()) };
    const session = new McpSession(ctx as never, env as never);
    await ctx.blockConcurrencyWhile.mock.results[0]?.value;
    expect((await session.fetch(request())).status).toBe(404);
    const enrollment = () => new Request(origin + "/_credentials/enroll", { method: "POST" });
    expect((await worker.fetch(enrollment(), env as never)).status).toBe(404);
    expect((await session.fetch(enrollment())).status).toBe(404);
  });

  it("relays the owner session through the actual Edge route with only the internal input principal", async () => {
    const { McpSession } = await import("../src/mcp-session.js");
    const { EdgeOwnerOAuth } = await import("../src/control-plane/owner-oauth.js");
    const records = new Map<string, unknown>();
    const storage = {
      get: async <T>(key: string) => records.get(key) as T | undefined,
      put: async <T>(key: string, value: T) => { records.set(key, value); },
      delete: async (key: string) => records.delete(key),
    };
    const oauth = new EdgeOwnerOAuth(storage, {
      publicBaseUrl: new URL(origin), mcpPath: "/mcp", scopes: ["mcp:tools"],
      accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 7200, resourceName: "fixture",
    });
    jest.spyOn(oauth, "authenticateViewer").mockResolvedValue({ userId: owner, credentialVersion: "fixture-v1" });
    jest.spyOn(oauth, "viewerCredentialVersion").mockResolvedValue("fixture-v1");
    // Synthetic signing fixture, never a deployed credential.
    const key = await importCredentialServiceKey(new Uint8Array(32).fill(7));
    const env = { MCP_EDGE_ENABLED: "true", MCP_CREDENTIAL_HANDOFF_ENABLED: "true",
      MCP_CREDENTIAL_QUALIFICATION_HMAC: "07".repeat(32) };
    const ctx = { storage, blockConcurrencyWhile: jest.fn((fn: () => Promise<void>) => fn()) };
    const session = new McpSession(ctx as never, env as never);
    await ctx.blockConcurrencyWhile.mock.results[0]?.value;
    const connector = {};
    let tamper = false;
    const relay = jest.fn(async (_request: Request, body: string, _principal: unknown, _connector: unknown, _protocol: number, _fallback: unknown, _timeout: number) => {
      const frame = await verifyCredentialServiceFrame(key, "request", JSON.parse(body));
      if (!frame) throw Error("unsigned_request");
      const receipt = await signCredentialServiceFrame(key, "response", JSON.stringify({ status: 200, result: inspection }), frame.nonce);
      return Response.json(tamper ? { ...receipt, body: receipt.body + " " } : receipt);
    });
    const internal = session as unknown as {
      getControlRuntime: () => unknown;
      getExecutionReadyConnector: () => unknown;
      relayAuthenticatedRequestTo: typeof relay;
    };
    internal.getControlRuntime = () => ({ oauth });
    internal.getExecutionReadyConnector = () => connector;
    internal.relayAuthenticatedRequestTo = relay;
    const login = await session.fetch(new Request(origin + "/admin/devices", {
      method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" },
      body: "owner_password=fixture",
    }));
    expect(login.status).toBe(303);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const result = await session.fetch(new Request(origin + CREDENTIAL_DATA, {
      method: "POST", headers: { origin, cookie, authorization: "Bearer untrusted-fixture", "content-type": "application/json" },
      body: JSON.stringify(inspect),
    }));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual(inspection);
    expect(relay).toHaveBeenCalledTimes(1);
    const [request, body, principal, destination, protocol, fallback, timeout] = relay.mock.calls[0]!;
    expect(request.url).toBe(origin + "/_credentials/handoff");
    expect(request.headers.get("cookie")).toBeNull();
    expect(request.headers.get("authorization")).toBeNull();
    const signed = await verifyCredentialServiceFrame(key, "request", JSON.parse(body));
    expect(signed?.body).toBe(JSON.stringify({ ownerUserId: owner, command: inspect }));
    expect(body).not.toContain(env.MCP_CREDENTIAL_QUALIFICATION_HMAC);
    expect(principal).toEqual({ subject: "credential-owner:" + owner, scopes: ["credentials:input"], ownerScope: "owner", userId: owner });
    expect(destination).toBe(connector);
    expect(protocol).toBe(3);
    expect(fallback).toBeUndefined();
    expect(timeout).toBe(10_000);
    tamper = true;
    const invalid = await session.fetch(new Request(origin + CREDENTIAL_DATA, {
      method: "POST", headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify(inspect),
    }));
    expect(invalid.status).toBe(503);
    expect(await invalid.text()).not.toContain(challenge.publicKey);
    expect(relay).toHaveBeenCalledTimes(2);
    internal.getExecutionReadyConnector = () => null;
    expect((await session.fetch(new Request(origin + CREDENTIAL_DATA, {
      method: "POST", headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify(inspect),
    }))).status).toBe(503);
    expect(relay).toHaveBeenCalledTimes(2);
    env.MCP_CREDENTIAL_QUALIFICATION_HMAC = "";
    expect((await session.fetch(new Request(origin + CREDENTIAL_PAGE, { headers: { cookie } }))).status).toBe(404);
    expect(relay).toHaveBeenCalledTimes(2);
  });

  it("provisions a root-generated key through the owner companion once and activates only after a signed probe", async () => {
    const { McpSession } = await import("../src/mcp-session.js");
    const records = new Map<string, unknown>();
    const storage = {
      get: async <T>(key: string) => records.get(key) as T | undefined,
      put: async <T>(key: string, value: T) => { records.set(key, value); },
      transaction: async <T>(fn: (txn: unknown) => Promise<T>) => fn(storage),
    };
    const env = { MCP_EDGE_ENABLED: "true", MCP_CREDENTIAL_NATIVE_ENROLLMENT_ENABLED: "true", MCP_CREDENTIAL_QUALIFICATION_HMAC: "" };
    const ctx = { storage, blockConcurrencyWhile: jest.fn((fn: () => Promise<void>) => fn()) };
    const session = new McpSession(ctx as never, env as never);
    await ctx.blockConcurrencyWhile.mock.results[0]?.value;
    const workspaceId = "mcp-access-stack-local-e3b4a051";
    const operationId = "33333333-3333-4333-8333-333333333333";
    const actor = { subject: "owner-fixture", scopes: ["mcp:tools"], ownerScope: "owner", userId: owner };
    const companion = {}, primary = {};
    const fixtureBytes = new Uint8Array(32).fill(17);
    const key = await importCredentialServiceKey(fixtureBytes);
    let wrapped: string | undefined, dispatches = 0, tamper = true;
    let deviceId = "device-fixture";
    const relay = jest.fn(async (request: Request, raw: string, principal: unknown, destination: unknown) => {
      const data = JSON.parse(raw);
      expect(raw).not.toContain("11".repeat(32));
      if (new URL(request.url).pathname === "/mcp") {
        expect(destination).toBe(companion);
        expect(data.params.arguments).toEqual({ workspaceId, operationId, action: "status_credentials" });
        return Response.json({ result: { structuredContent: { workspaceId, operationId, status: "bootstrap_installed" } } });
      }
      if (new URL(request.url).pathname === "/_credentials/enroll") {
        expect(destination).toBe(companion);
        expect(principal).toEqual({ subject: "credential-enrollment:" + owner, scopes: ["credentials:enroll"], ownerScope: "owner", userId: owner });
        expect(Object.keys(data).sort()).toEqual(["operationId", "phase", "wrappingKey"]);
        if (data.phase === "provision_credential_key") {
          dispatches++;
          const publicKey = await webcrypto.subtle.importKey("spki", Buffer.from(data.wrappingKey, "base64"), { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
          wrapped = Buffer.from(await webcrypto.subtle.encrypt({ name: "RSA-OAEP" }, publicKey, fixtureBytes)).toString("base64");
          return new Response(null, { status: 503 }); // lost receipt after root mutation
        }
        return Response.json(wrapped ? { operationId, status: "key_provisioned", wrappedKey: wrapped } : { operationId, status: "not_found" });
      }
      expect(destination).toBe(primary);
      const frame = await verifyCredentialServiceFrame(key, "request", data);
      expect(frame).not.toBeNull();
      expect(JSON.parse(frame!.body)).toMatchObject({ ownerUserId: owner, command: { action: "inspect" } });
      const receipt = await signCredentialServiceFrame(key, "response", JSON.stringify({ status: 404, result: { error: "qualification_ticket_unavailable" } }), frame!.nonce);
      return Response.json(tamper ? { ...receipt, body: receipt.body + " " } : receipt);
    });
    const internal = session as unknown as {
      ensurePrimaryWorkspaceIds: () => Promise<Set<string>>;
      getCompanionRouteCandidates: () => unknown[];
      getExecutionReadyConnector: () => unknown;
      relayAuthenticatedRequestTo: typeof relay;
      tryRelayCompanionMcpRequest: (request: Request, body: unknown, principal: typeof actor) => Promise<Response>;
      credentialQualificationEnabled: () => Promise<boolean>;
    };
    internal.ensurePrimaryWorkspaceIds = async () => new Set(["mcp-access-stack"]);
    internal.getCompanionRouteCandidates = () => [{ target: { webSocket: companion, attachment: { platform: "windows" } }, deviceId, workspaceIds: [workspaceId] }];
    internal.getExecutionReadyConnector = () => primary;
    internal.relayAuthenticatedRequestTo = relay;
    const call = async (action: string, principal = actor, extras: Record<string, unknown> = {}) => {
      const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "remote_host_enrollment", arguments: { workspaceId, operationId, action, ...extras } } };
      const response = await internal.tryRelayCompanionMcpRequest(new Request(origin + "/mcp", { method: "POST" }), body, principal);
      const raw = await response.text();
      expect(raw).not.toContain("11".repeat(32));
      if (wrapped) expect(raw).not.toContain(wrapped);
      return JSON.parse(raw).result;
    };
    const status = async (action: string) => (await call(action)).structuredContent.status;
    expect((await call("provision_credentials", { ...actor, ownerScope: "viewer" })).isError).toBe(true);
    expect((await call("provision_credentials", actor, { hmac: "fixture" })).isError).toBe(true);
    expect(await status("status_credential_key")).toBe("not_found");
    expect(await status("provision_credentials")).toBe("outcome_unknown");
    expect(dispatches).toBe(1);
    expect(await internal.credentialQualificationEnabled()).toBe(false);
    expect(await status("status_credential_key")).toBe("key_provisioned");
    const stored = records.get("credential-qualification:native:v1") as Record<string, unknown>;
    expect(stored.state).toBe("provisioned");
    expect(stored.hmac).toBe("11".repeat(32));
    expect(stored).not.toHaveProperty("unwrapKey");
    expect(await status("provision_credentials")).toBe("key_provisioned");
    expect(dispatches).toBe(1);
    deviceId = "other-device";
    expect(await status("status_credential_key")).toBe("operation_conflict");
    deviceId = "device-fixture";
    expect(await status("activate_credentials")).toBe("blocked");
    expect(await internal.credentialQualificationEnabled()).toBe(false);
    tamper = false;
    expect(await status("activate_credentials")).toBe("active");
    expect(await internal.credentialQualificationEnabled()).toBe(true);
    expect(dispatches).toBe(1);
  });

  it("limits the qualification MCP tool to active catalog, authenticated owner, exact identifiers and signed safe receipts", async () => {
    const { McpSession } = await import("../src/mcp-session.js");
    const key = await importCredentialServiceKey(new Uint8Array(32).fill(7));
    const env = { MCP_EDGE_ENABLED: "true", MCP_CREDENTIAL_HANDOFF_ENABLED: "true",
      MCP_CREDENTIAL_QUALIFICATION_HMAC: "07".repeat(32) };
    const records = new Map<string, unknown>();
    const storage = {
      get: async <T>(key: string) => records.get(key) as T | undefined,
      put: async (key: string, value: unknown) => { records.set(key, value); },
      delete: async (key: string) => records.delete(key),
      transaction: async <T>(fn: (txn: unknown) => Promise<T>) => fn(storage),
    };
    const ctx = { storage, blockConcurrencyWhile: jest.fn((fn: () => Promise<void>) => fn()) };
    const session = new McpSession(ctx as never, env as never);
    await ctx.blockConcurrencyWhile.mock.results[0]?.value;
    const actor = { subject: "owner-fixture", scopes: ["mcp:tools"], ownerScope: "owner", userId: owner };
    const operationId = "33333333-3333-4333-8333-333333333333";
    const qualifiedBinding = { ownerUserId: owner, workspaceId: "mcp-access-stack",
      provider: "qualification", consumer: "verify-synthetic", operationId };
    const qualifiedChallenge = { ...challenge, context: JSON.stringify(["mcp-v3-credential-handoff-v1", id, JSON.stringify(Object.values(qualifiedBinding)), expiresAt]) };
    const commands: unknown[] = [];
    let tamper = false, extraField = false, lostExecution = false, missing = false;
    let liveState = "awaiting_input";
    const relay = jest.fn(async (_request: Request, body: string) => {
      const frame = await verifyCredentialServiceFrame(key, "request", JSON.parse(body));
      if (!frame) throw Error("unsigned_request");
      const { ownerUserId, command } = JSON.parse(frame.body);
      expect(ownerUserId).toBe(owner);
      commands.push(command);
      if (command.action === "execute") {
        liveState = "succeeded";
        if (lostExecution) return new Response(null, { status: 503 });
      }
      if (command.action === "cancel") liveState = "cancelled";
      const result = command.action === "issue" ? { id }
        : command.action === "inspect" ? { binding: qualifiedBinding, state: liveState,
          ...(liveState === "awaiting_input" ? { challenge: qualifiedChallenge } : {}) }
        : { state: liveState };
      const receipt = await signCredentialServiceFrame(key, "response", JSON.stringify({
        status: missing ? 404 : 200,
        result: missing ? { error: "qualification_ticket_unavailable" } :
          extraField ? { ...result, secret: "not-for-model" } : result }), frame.nonce);
      return Response.json(tamper ? { ...receipt, mac: "0".repeat(64) } : receipt);
    });
    const internal = session as unknown as {
      getExecutionReadyConnector: () => unknown;
      relayAuthenticatedRequestTo: typeof relay;
      tryRelayCompanionMcpRequest: (request: Request, body: unknown, principal: typeof actor) => Promise<Response>;
      activeMcpCatalog: { manifest: unknown[] } | null;
    };
    internal.getExecutionReadyConnector = () => ({});
    internal.relayAuthenticatedRequestTo = relay;
    const call = async (args: unknown, principal = actor) => {
      const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "credential_qualification", arguments: args } };
      const response = await internal.tryRelayCompanionMcpRequest(new Request(origin + "/mcp", { method: "POST" }), body, principal);
      return (await response.json() as { result: { isError?: boolean; structuredContent?: unknown; content: unknown[] } }).result;
    };
    const issue = { action: "issue", operationId };
    const catalog = internal.activeMcpCatalog;
    internal.activeMcpCatalog = { manifest: [] };
    expect((await call(issue)).isError).toBe(true);
    internal.activeMcpCatalog = catalog;
    expect((await call(issue, { ...actor, ownerScope: "viewer" })).isError).toBe(true);
    expect((await call({ ...issue, secret: "fixture" })).isError).toBe(true);
    expect((await call({ action: "submit", ticketId: id })).isError).toBe(true);
    expect((await call({ ...issue, ticketId: id })).isError).toBe(true);
    expect((await call({ action: ["execute"], ticketId: id })).isError).toBe(true);
    expect(commands).toHaveLength(0);
    expect((await call(issue)).structuredContent).toEqual({ qualificationOnly: true, ticketId: id, operationId, inputPage: CREDENTIAL_PAGE });
    const status = await call({ action: "status", ticketId: id });
    expect(status.structuredContent).toEqual({ qualificationOnly: true, ticketId: id, state: "awaiting_input" });
    expect(JSON.stringify(status)).not.toContain(challenge.publicKey);
    expect((await call(issue)).structuredContent).toEqual({ qualificationOnly: true, ticketId: id, operationId, inputPage: CREDENTIAL_PAGE });
    expect(commands.filter(command => (command as { action: string }).action === "issue")).toHaveLength(1);
    tamper = true;
    expect((await call({ action: "status", ticketId: id })).isError).toBe(true);
    tamper = false; extraField = true;
    const rejected = await call({ action: "status", ticketId: id });
    expect(rejected.isError).toBe(true);
    expect(JSON.stringify(rejected)).not.toContain("not-for-model");
    extraField = false;
    // Do not consume the one-shot dispatch before the owner supplies input.
    expect((await call({ action: "execute", ticketId: id })).structuredContent).toMatchObject({ state: "awaiting_input" });
    liveState = "ready";
    lostExecution = true;
    expect((await call({ action: "execute", ticketId: id })).isError).toBe(true);
    missing = true;
    expect((await call({ action: "execute", ticketId: id })).structuredContent).toMatchObject({ state: "outcome_unknown" });
    missing = false;
    liveState = "ready";
    expect((await call({ action: "execute", ticketId: id })).structuredContent).toMatchObject({ state: "outcome_unknown" });
    liveState = "succeeded";
    expect((await call({ action: "status", ticketId: id })).structuredContent).toMatchObject({ state: "succeeded" });
    const terminalCount = commands.length;
    missing = true;
    expect((await call({ action: "cancel", ticketId: id })).structuredContent).toMatchObject({ state: "succeeded" });
    expect((await call({ action: "execute", ticketId: id })).structuredContent).toMatchObject({ state: "succeeded" });
    expect(commands).toHaveLength(terminalCount);
    expect(commands.filter(command => (command as { action: string }).action === "execute")).toHaveLength(1);
    env.MCP_CREDENTIAL_HANDOFF_ENABLED = "false";
    expect((await call(issue)).isError).toBe(true);
    expect(commands).toHaveLength(terminalCount);
  });

  it("encrypts the synthetic browser input interoperably, clears the field and never retries uncertain delivery", async () => {
    const handlers = new Map<string, () => unknown>();
    const fields = new Map<string, { value: string; disabled: boolean; textContent: string; addEventListener: (event: string, fn: () => unknown) => void }>();
    for (const name of ["secret", "ticket", "inspect", "submit", "status", "workspace", "provider", "operation", "consumer"]) {
      fields.set(name, { value: "", disabled: true, textContent: "", addEventListener: (event, fn) => handlers.set(name + ":" + event, fn) });
    }
    let fail = false;
    let expireField: (() => void) | undefined;
    const requests: CredentialInputRequest[] = [];
    const fakeFetch = jest.fn(async (url: string, opts: RequestInit) => {
      expect(url).toBe(CREDENTIAL_DATA);
      expect(opts.redirect).toBe("error");
      expect(String(opts.body)).not.toContain("mcp-v3-synthetic-credential-qualification");
      const data = parseCredentialInput(JSON.parse(String(opts.body)));
      if (!data) throw Error("invalid input");
      requests.push(data);
      if (data.action === "inspect") return Response.json(inspection);
      if (fail) throw Error("uncertain");
      return Response.json({ state: "ready" });
    });
    runInNewContext(CREDENTIAL_INPUT_SCRIPT, {
      document: { getElementById: (name: string) => fields.get(name) },
      addEventListener: () => {}, crypto: webcrypto, fetch: fakeFetch,
      TextEncoder, Uint8Array, atob, btoa, Date,
      setTimeout: (fn: () => void) => { expireField = fn; return 1; },
      clearTimeout: () => { expireField = undefined; },
    });
    fields.get("ticket")!.value = id;
    await handlers.get("inspect:click")!();
    expect(fields.get("secret")!.disabled).toBe(false);
    fields.get("secret")!.value = "other-synthetic-value";
    await handlers.get("submit:click")!();
    expect(fields.get("secret")!.value).toBe("");
    expect(requests).toHaveLength(1);
    fields.get("secret")!.value = "mcp-v3-synthetic-credential-qualification";
    expect(expireField).toBeDefined();
    expireField!();
    expect(fields.get("secret")!.value).toBe("");
    expect(fields.get("secret")!.disabled).toBe(true);
    expect(requests).toHaveLength(1);
    requests.length = 0;
    await handlers.get("inspect:click")!();
    fields.get("secret")!.value = "mcp-v3-synthetic-credential-qualification";
    await handlers.get("submit:click")!();
    expect(fields.get("secret")!.value).toBe("");
    expect(fields.get("secret")!.disabled).toBe(true);
    const sent = requests[1]!;
    if (sent.action !== "submit") throw Error("missing encrypted submit");
    const e = sent.envelope;
    const shared = diffieHellman({ privateKey: keys.privateKey,
      publicKey: createPublicKey({ key: Buffer.from(e.publicKey, "base64url"), format: "der", type: "spki" }) });
    const aes = Buffer.from(hkdfSync("sha256", shared, salt, Buffer.from(challenge.context), 32));
    const decipher = createDecipheriv("aes-256-gcm", aes, Buffer.from(e.iv, "base64url"));
    decipher.setAAD(Buffer.from(challenge.context));
    decipher.setAuthTag(Buffer.from(e.tag, "base64url"));
    expect(Buffer.concat([decipher.update(Buffer.from(e.ciphertext, "base64url")), decipher.final()]).toString()).toBe("mcp-v3-synthetic-credential-qualification");
    await handlers.get("submit:click")!();
    expect(requests).toHaveLength(2);
    await handlers.get("inspect:click")!();
    fail = true;
    fields.get("secret")!.value = "mcp-v3-synthetic-credential-qualification";
    await handlers.get("submit:click")!();
    await handlers.get("submit:click")!();
    expect(requests).toHaveLength(4);
    expect(fields.get("secret")!.value).toBe("");
  });
});
