import { describe, expect, it, jest } from "@jest/globals";
import { webcrypto, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from "node:crypto";
import { DeviceAdminDashboard } from "../src/control-plane/device-admin-dashboard.js";
const CREDENTIAL_PAGE = "/admin/devices/credentials";
const CREDENTIAL_DATA = CREDENTIAL_PAGE + "/input";
import { isAllowedEdgeRequest, parseCredentialInput, importCredentialServiceKey, signCredentialServiceFrame, verifyCredentialServiceFrame } from "@mcp-access-stack/edge-protocol";

jest.unstable_mockModule("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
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
const inspect = { action: "inspect", id };

describe("owner synthetic credential qualification", () => {
  it("removes the manual credential page and input endpoint even for an authenticated owner", async () => {
    const records = new Map<string, unknown>();
    const dashboard = new DeviceAdminDashboard({
      get: async <T>(k: string) => records.get(k) as T | undefined,
      put: async <T>(k: string, v: T) => { records.set(k, v); },
      delete: async (k: string) => records.delete(k),
    }, {
      authenticate: async () => ({ userId: owner, credentialVersion: "v1" }),
      credentialVersion: async () => "v1",
      devices: async () => [],
    });
    const login = await dashboard.handle(new Request(origin + "/admin/devices", {
      method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" },
      body: "owner_password=fixture",
    }));
    expect(login.status).toBe(303);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    expect((await dashboard.handle(new Request(origin + "/admin/devices", { headers: { cookie } }))).status).toBe(200);
    for (const headers of [{}, { cookie }]) {
      expect((await dashboard.handle(new Request(origin + CREDENTIAL_PAGE, { headers }))).status).toBe(404);
      expect((await dashboard.handle(new Request(origin + CREDENTIAL_DATA, {
        method: "POST", headers: { ...headers, origin, "content-type": "application/json" },
        body: JSON.stringify(inspect),
      }))).status).toBe(404);
    }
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

  it.each(["success", "lost_delivery", "lost_execution"] as const)("qualifies automatically with signed safe receipts: %s", async scenario => {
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
    let tamper = false, extraField = false, missing = false;
    let liveState = "awaiting_input";
    const relay = jest.fn(async (_request: Request, body: string) => {
      const frame = await verifyCredentialServiceFrame(key, "request", JSON.parse(body));
      if (!frame) throw Error("unsigned_request");
      const { ownerUserId, command } = JSON.parse(frame.body);
      expect(ownerUserId).toBe(owner);
      commands.push(command);
      if (command.action === "submit") {
        const submitted = parseCredentialInput(command);
        expect(submitted?.action).toBe("submit");
        if (submitted?.action !== "submit") throw Error("invalid envelope");
        const e = submitted.envelope;
        const shared = diffieHellman({ privateKey: keys.privateKey,
          publicKey: createPublicKey({ key: Buffer.from(e.publicKey, "base64url"), format: "der", type: "spki" }) });
        const aes = Buffer.from(hkdfSync("sha256", shared, salt, Buffer.from(qualifiedChallenge.context), 32));
        const decipher = createDecipheriv("aes-256-gcm", aes, Buffer.from(e.iv, "base64url"));
        decipher.setAAD(Buffer.from(qualifiedChallenge.context));
        decipher.setAuthTag(Buffer.from(e.tag, "base64url"));
        expect(Buffer.concat([decipher.update(Buffer.from(e.ciphertext, "base64url")), decipher.final()]).toString()).toBe("mcp-v3-synthetic-credential-qualification");
        expect(frame.body).not.toContain("mcp-v3-synthetic-credential-qualification");
        liveState = "ready";
        if (scenario === "lost_delivery") return new Response(null, { status: 503 });
      }
      if (command.action === "execute") {
        expect(liveState).toBe("ready");
        liveState = "succeeded";
        if (scenario === "lost_execution") return new Response(null, { status: 503 });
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
    expect((await call(issue)).structuredContent).toEqual({ qualificationOnly: true, ticketId: id, operationId });
    const status = await call({ action: "status", ticketId: id });
    expect(status.structuredContent).toEqual({ qualificationOnly: true, ticketId: id, state: "awaiting_input" });
    expect(JSON.stringify(status)).not.toContain(challenge.publicKey);
    expect((await call(issue)).structuredContent).toEqual({ qualificationOnly: true, ticketId: id, operationId });
    expect(commands.filter(command => (command as { action: string }).action === "issue")).toHaveLength(1);
    tamper = true;
    expect((await call({ action: "status", ticketId: id })).isError).toBe(true);
    tamper = false; extraField = true;
    const rejected = await call({ action: "status", ticketId: id });
    expect(rejected.isError).toBe(true);
    expect(JSON.stringify(rejected)).not.toContain("not-for-model");
    extraField = false;
    const executed = await call({ action: "execute", ticketId: id });
    if (scenario === "success") {
      expect(executed.structuredContent).toMatchObject({ state: "succeeded" });
    } else {
      expect(executed.isError).toBe(true);
      missing = true;
      expect((await call({ action: "execute", ticketId: id })).structuredContent).toMatchObject({ state: "outcome_unknown" });
      missing = false;
      liveState = "ready";
      expect((await call({ action: "execute", ticketId: id })).structuredContent).toMatchObject({ state: "outcome_unknown" });
      liveState = scenario === "lost_execution" ? "succeeded" : "expired";
    }
    const terminal = scenario === "lost_delivery" ? "expired" : "succeeded";
    expect((await call({ action: "status", ticketId: id })).structuredContent).toMatchObject({ state: terminal });
    const terminalCount = commands.length;
    missing = true;
    expect((await call({ action: "cancel", ticketId: id })).structuredContent).toMatchObject({ state: terminal });
    expect((await call({ action: "execute", ticketId: id })).structuredContent).toMatchObject({ state: terminal });
    expect(commands).toHaveLength(terminalCount);
    expect(commands.filter(command => (command as { action: string }).action === "submit")).toHaveLength(1);
    expect(commands.filter(command => (command as { action: string }).action === "execute")).toHaveLength(scenario === "lost_delivery" ? 0 : 1);
    env.MCP_CREDENTIAL_HANDOFF_ENABLED = "false";
    expect((await call(issue)).isError).toBe(true);
    expect(commands).toHaveLength(terminalCount);
  });
});

it("never exposes the private native signer rotation reader through the public Worker",async()=>{
  const {default:worker}=await import("../src/index.js");
  const get=jest.fn(()=>{throw new Error("private DO must not be resolved");});
  const env={MCP_EDGE_ENABLED:"true",MCP_SESSION:{idFromName:()=>"primary",get}};
  const reply=await worker.fetch(new Request(origin+"/v1/native-signer-rotation",{
    method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+"A".repeat(43)},body:"{}",
  }),env as never);
  expect(reply.status).toBe(404);expect(reply.headers.get("cache-control")).toBe("no-store");
  expect(get).not.toHaveBeenCalled();
});
