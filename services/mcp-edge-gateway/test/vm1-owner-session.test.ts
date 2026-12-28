import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { COMPANION_PROTOCOL_VERSION } from "@mcp-access-stack/edge-protocol";
import { EdgeAccountStore, type AccountStorage } from "../src/control-plane/account-store.js";
import { EdgeOwnerOAuth } from "../src/control-plane/owner-oauth.js";
import { firstOwnerSession } from "../src/control-plane/vm1-owner-session.js";

class Store implements AccountStorage {
  rows = new Map<string, unknown>();
  private tail = Promise.resolve();
  beforeCommit?: () => void;
  async put(k: string, v: unknown) { this.rows.set(k, structuredClone(v)); }
  async get<T>(k: string) { return structuredClone(this.rows.get(k)) as T | undefined; }
  async delete(k: string) { return this.rows.delete(k); }
  transaction<T>(fn: (tx: AccountStorage) => Promise<T>) {
    const result = this.tail.then(async () => {
      const tx = new Store();
      tx.rows = structuredClone(this.rows);
      const value = await fn(tx);
      this.beforeCommit?.();
      this.rows = tx.rows;
      return value;
    });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

const repositoryId = "repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767";
const originSha = "1e9cf46ad49287450d03ca697655e141abc89aed";
const purpose = "vm1-first-session-v2";
const challenge = () => Array.from(randomBytes(32), n => n.toString(16).padStart(2, "0")).join("");
const denied = "First VM1 owner session unavailable";

async function example(origin = "https://issuer.invalid/", client_name = "Disposable",
  redirect_uri = "http://127.0.0.1:32451/test", rotate = false) {
  const raw = new Store();
  const api = origin + "mcp";
  const config = { publicBaseUrl: new URL(origin), mcpPath: "/mcp", ownerSecret: challenge(),
    resourceName: "unit", scopes: ["workspaces:read"], accessTokenTtlSeconds: 90, refreshTokenTtlSeconds: 180 };
  const observer = firstOwnerSession(raw, config);
  const accounts = new EdgeAccountStore(observer.storage);
  const owner = await accounts.createSingleUserIdentity("Local test owner");
  const created = await accounts.createRepository(owner.id, "mcp-access-stack");
  const project = "account:repository:" + repositoryId;
  await raw.put(project, { ...created, id: repositoryId });
  const login = new EdgeOwnerOAuth(observer.storage, config);
  await login.activateSingleUser(owner.id);
  const post = (path: string, body: string | URLSearchParams) => login.handle(
    new Request(origin + path, { method: "POST", body }));
  const registered = await post("register", JSON.stringify({ client_name, redirect_uris: [redirect_uri] }));
  const { client_id } = await registered!.json() as { client_id: string };
  const fields = { client_id, resource: api, redirect_uri };
  const verifier = challenge();
  const auth = await post("authorize", new URLSearchParams({ ...fields, state: challenge(), response_type: "code",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    owner_password: config.ownerSecret, scope: "workspaces:read" }));
  const code = new URL(auth!.headers.get("location")!).searchParams.get("code")!;
  const issued = await post("token", new URLSearchParams({ ...fields, code, grant_type: "authorization_code", code_verifier: verifier }));
  const { access_token, refresh_token } = await issued!.json() as { access_token: string; refresh_token: string };
  const revoke = (token = access_token) => post("revoke", new URLSearchParams({ token }));
  let companionAccess = access_token;
  if (rotate) {
    const refreshed = await post("token", new URLSearchParams({ grant_type: "refresh_token", client_id, refresh_token, resource: api }));
    expect(refreshed!.status).toBe(200);
    companionAccess = (await refreshed!.json() as { access_token: string }).access_token;
    expect(companionAccess === access_token).toBe(false);
  }
  await revoke(refresh_token);
  const channel = new AbortController();
  const request = new Request(api, { signal: channel.signal, headers: { upgrade: "websocket", authorization: "Bearer " + access_token } });
  const scope = { kind: purpose, repositoryId, ownerId: owner.id, operationId: randomUUID(), action: "prepare",
    originSha, mainSha: "a".repeat(40), intentSha256: challenge(), challengeSha256: challenge(),
    issuedAt: Date.now() - 1000, expiresAt: Date.now() + 120000 };
  return { observer, raw, config, scope, login, project, channel, request, revoke, companionAccess, clientKey: "owner:client:" + client_id };
}

class ProbeSocket extends EventTarget {
  readyState = 1;
  attachment: unknown;
  serializeAttachment(value: unknown) { this.attachment = structuredClone(value); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  accept() {}
  replies: string[] = [];
  respond: (frame: string) => void = frame => this.message(frame.replace("owner-probe", "owner-ack"));
  message(data: unknown) { this.dispatchEvent(new MessageEvent("message", { data })); }
  send(frame: string) {
    this.replies.push(frame);
    this.respond(frame);
  }
  close() { this.readyState = 3; }
}
class Pair {
  static latest: ProbeSocket;
  0 = {};
  1 = new ProbeSocket();
  constructor() { Pair.latest = this[1]; }
}
const previous = Object.getOwnPropertyDescriptor(globalThis, "WebSocketPair");
beforeEach(() => { Object.defineProperty(globalThis, "WebSocketPair", { configurable: true, value: Pair }); });
afterEach(() => {
  if (previous) Object.defineProperty(globalThis, "WebSocketPair", previous);
  else Reflect.deleteProperty(globalThis, "WebSocketPair");
  jest.restoreAllMocks();
});

describe("First VM1 observation core", () => {
  it.each(["prepare", "activate", "revert"])("binds the verified session to %s and emits no owner or secret", async action => {
    const { observer, raw, config, scope, request } = await example();
    const bound = { ...scope, action };
    const session = await observer.open(request, bound);
    try {
      const nonce = challenge();
      const report = await session.check(nonce, 1);
      const pin = createHash("sha256").update(JSON.stringify(Object.values(bound))).digest("hex");
      expect(report).toEqual({ kind: "vm1-first-session-check-v2", observationId: expect.any(String),
        scopeSha256: pin, challenge: nonce, sequence: 1, issuedAt: expect.any(Number),
        sessionExpiresAt: expect.any(Number), active: true, authorizes: false });
      expect(report.sessionExpiresAt).toBeLessThan(scope.expiresAt);
      expect((await session.check(challenge(), 2)).observationId).toBe(report.observationId);
      expect(JSON.stringify(report)).not.toContain(scope.ownerId);
      await expect(firstOwnerSession(raw, config).open(request, bound)).rejects.toThrow(denied);
    } finally { session.close(); }
    await expect(session.check(challenge(), 3)).rejects.toThrow(denied);
    await expect(firstOwnerSession(raw, config).open(request, bound)).rejects.toThrow(denied);
  });
  it.each(["logout", "disconnect", "rotation", "project", "owner", "identity", "client", "replay", "order", "failure", "expiration"])(
    "ends observation on %s, including a restored value", async reason => {
      const { observer, raw, scope, request, revoke, channel, project, login, clientKey } = await example();
      const session = await observer.open(request, scope);
      const nonce = challenge();
      const first = await session.check(nonce, 1);
      if (reason === "logout") await revoke();
      if (reason === "disconnect") channel.abort();
      if (reason === "rotation") await login.rotateOwnerPassword(challenge());
      if (["project", "owner", "client", "identity"].includes(reason)) {
        const key = reason === "client" ? clientKey : reason === "project" ? project :
          reason === "owner" ? "account:user:" + scope.ownerId : "owner:user-id:v1";
        const value = await observer.storage.get(key);
        await observer.storage.delete(key);
        await observer.storage.put(key, value);
      }
      if (reason === "failure") raw.beforeCommit = () => { throw Error("private"); };
      if (reason === "expiration") jest.spyOn(Date, "now").mockReturnValue(first.sessionExpiresAt);
      await expect(session.check(reason === "replay" ? nonce : challenge(), reason === "order" ? 3 : 2)).rejects.toThrow(denied);
      expect(session.signal.aborted).toBe(true);
      delete raw.beforeCommit;
      jest.restoreAllMocks();
      await expect(session.check(challenge(), 2)).rejects.toThrow(denied);
    });
  it("commits at most one claim and keeps it spent across restart or a changed challenge", async () => {
    const { observer, raw, config, request, scope } = await example();
    const before = new Set(raw.rows.keys());
    const attempts = await Promise.allSettled([observer.open(request, scope),
      firstOwnerSession(raw, config).open(request, { ...scope, intentSha256: challenge() })]);
    expect(attempts.map(a => a.status).sort()).toEqual(["fulfilled", "rejected"]);
    const inserted = [...raw.rows.keys()].filter(k => !before.has(k));
    expect(inserted).toHaveLength(1);
    for (const attempt of attempts) if (attempt.status === "fulfilled") {
      try {
        const report = await attempt.value.check(challenge(), 1);
        expect(raw.rows.get(inserted[0]!)).toBe(report.observationId);
        await expect(observer.storage.delete(inserted[0]!)).rejects.toThrow(denied);
        await expect(observer.storage.put(inserted[0]!, null)).rejects.toThrow(denied);
      } finally { attempt.value.close(); }
    }
    const resumed = firstOwnerSession(raw, config);
    await expect(resumed.open(request, { ...scope, challengeSha256: challenge() })).rejects.toThrow(denied);
  });
  it("marks an ambiguous connection loss at claim commit as spent", async () => {
    const { observer, raw, scope, request, channel, config } = await example();
    const nextRequest = new Request(request.url, { headers: request.headers });
    raw.beforeCommit = () => channel.abort();
    await expect(observer.open(request, scope)).rejects.toThrow(denied);
    delete raw.beforeCommit;
    await expect(firstOwnerSession(raw, config).open(nextRequest, scope)).rejects.toThrow(denied);
  });
  it("does not read a mutable scope or mutable headers after opening", async () => {
    const { observer, request, scope } = await example();
    const original = createHash("sha256").update(JSON.stringify(Object.values(scope))).digest("hex");
    const observing = observer.open(request, scope);
    request.headers.delete("authorization");
    scope.action = "activate";
    scope.expiresAt = 1;
    const session = await observing;
    try {
      expect((await session.check(challenge(), 1)).scopeSha256).toBe(original);
    } finally { session.close(); }
  });
  it("requires a live duplex request even if a completed HTTP request has no abort signal", async () => {
    const { observer, raw, request, scope } = await example();
    const plain = new Request(request.url, { headers: { authorization: request.headers.get("authorization")! } });
    const before = structuredClone(raw.rows);
    await expect(observer.open(plain, scope)).rejects.toThrow(denied);
    expect(raw.rows).toEqual(before);
  });
  it.each(["silence", "same frame", "old nonce", "wrong scope", "extra field", "binary", "duplicate", "send error",
    "close", "error", "closing", "logout", "expiry", "late"])("requires a fresh client reply on %s", async reason => {
    const { observer, request, scope, revoke, raw, config } = await example();
    const session = await observer.open(request, scope);
    const server = Pair.latest;
    const original = challenge();
    const report = await session.check(original, 1);
    const frame = server.replies[0]!;
    const [type, id, pin, sequence, nonce] = JSON.parse(frame);
    expect(type).toBe("vm1-owner-probe-v1");
    expect(frame).toBe(JSON.stringify([type, report.observationId, report.scopeSha256, 1, nonce]));
    expect(nonce).toMatch(/^[a-f0-9]{64}$/u);
    expect(nonce).not.toBe(original);
    const ack = (value: string) => value.replace("owner-probe", "owner-ack");
    let notify!: () => void;
    const sent = new Promise<void>(resolve => { notify = resolve; });
    let second = "";
    server.respond = value => {
      second = ack(value);
      notify();
      if (reason === "send error") throw Error("private transport failure");
    };
    jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
    try {
      const pending = expect(session.check(challenge(), 2)).rejects.toThrow(denied);
      await sent;
      expect(JSON.parse(second)).toEqual(["vm1-owner-ack-v1", id, pin, sequence + 1, expect.any(String)]);
      expect(JSON.parse(second)[4]).not.toBe(nonce);
      if (reason === "silence") jest.advanceTimersByTime(10000);
      if (reason === "late") { jest.advanceTimersByTime(10000); server.message(second); }
      if (reason === "same frame") server.message(server.replies[1]);
      if (reason === "old nonce") server.message(ack(frame));
      if (reason === "wrong scope") server.message(second.replace(pin, challenge()));
      if (reason === "extra field") server.message(second.replace("]", ",true]"));
      if (reason === "binary") server.message(new TextEncoder().encode(second));
      if (reason === "duplicate") { server.message(second); server.message(second); }
      if (reason === "close" || reason === "error") server.dispatchEvent(new Event(reason));
      if (reason === "closing") { server.readyState = 2; server.message(second); }
      if (reason === "logout") { await revoke(); server.message(second); }
      if (reason === "expiry") { jest.setSystemTime(report.sessionExpiresAt); server.message(second); }
      await pending;
      expect(session.signal.aborted).toBe(true);
      expect(server.readyState).toBe(3);
      await expect(session.check(challenge(), 3)).rejects.toThrow(denied);
      jest.useRealTimers();
      await expect(firstOwnerSession(raw, config).open(request, scope)).rejects.toThrow(denied);
    } finally { session.close(); jest.useRealTimers(); }
  });
  it("rejects unsolicited client replies before the first probe", async () => {
    const { observer, request, scope } = await example();
    const session = await observer.open(request, scope);
    Pair.latest.message("unexpected");
    expect(session.signal.aborted).toBe(true);
    await expect(session.check(challenge(), 1)).rejects.toThrow(denied);
  });
  it("stops an opening attempt even when its first authority read stalls", async () => {
    const { observer, request, scope, raw } = await example();
    const saved = raw.transaction.bind(raw);
    const gate = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    raw.transaction = async fn => {
      reading.resolve();
      await gate.promise;
      try { return await saved(fn); }
      finally { finished.resolve(); }
    };
    const before = structuredClone(raw.rows);
    jest.useFakeTimers();
    try {
      const result = observer.open(request, scope).then(s => { s.close(); return "opened"; }, () => "blocked");
      await reading.promise;
      await jest.advanceTimersByTimeAsync(10000);
      expect(await Promise.race([result, Promise.resolve("stalled")])).toBe("blocked");
      gate.resolve();
      await finished.promise;
      expect(raw.rows).toEqual(before);
    } finally { gate.resolve(); jest.useRealTimers(); }
  });
  it("retires both a stalled authority read and the session without waiting for a reply", async () => {
    const { observer, request, scope, raw } = await example();
    const session = await observer.open(request, scope);
    raw.transaction = () => new Promise<never>(() => {});
    jest.useFakeTimers();
    try {
      const pending = expect(session.check(challenge(), 1)).rejects.toThrow(denied);
      await jest.advanceTimersByTimeAsync(10000);
      await pending;
      expect(session.signal.aborted).toBe(true);
    } finally { session.close(); jest.useRealTimers(); }
  });
  it("terminates both outstanding probes on overlap", async () => {
    const { observer, request, scope } = await example();
    const session = await observer.open(request, scope);
    const checks = await Promise.allSettled([session.check(challenge(), 1), session.check(challenge(), 2)]);
    expect(checks.map(r => r.status)).toEqual(["rejected", "rejected"]);
    expect(session.signal.aborted).toBe(true);
  });
  it("signals expiry without a further request or mutation", async () => {
    const { observer, request, scope } = await example();
    jest.useFakeTimers();
    try {
      const session = await observer.open(request, { ...scope, expiresAt: Date.now() + 1000 });
      jest.advanceTimersByTime(999);
      expect(session.signal.aborted).toBe(false);
      jest.advanceTimersByTime(1);
      expect(session.signal.aborted).toBe(true);
      await expect(session.check(challenge(), 1)).rejects.toThrow(denied);
    } finally { jest.useRealTimers(); }
  });
  it.each(["slow", "backwards"])("refuses a %s clock on reading authority", async mode => {
    const { raw, observer, request, scope } = await example();
    const session = await observer.open(request, scope);
    const now = Date.now();
    raw.beforeCommit = () => { jest.spyOn(Date, "now").mockReturnValue(now + (mode === "slow" ? 20000 : -1000)); };
    await expect(session.check(challenge(), 1)).rejects.toThrow(denied);
    expect(session.signal.aborted).toBe(true);
  });
  it("rejects a wrong resource, modified signature, missing pin or missing OAuth client without repair", async () => {
    const { observer, request, scope, raw, clientKey } = await example();
    const wrong = new Request(request.url + "?other", { headers: request.headers });
    await expect(observer.open(wrong, scope)).rejects.toThrow(denied);
    const badHeaders = { upgrade: "websocket", authorization: request.headers.get("authorization")! + "a" };
    await expect(observer.open(new Request(request.url, { headers: badHeaders }), scope)).rejects.toThrow(denied);
    for (const key of ["owner:user-id:v1", "owner:credential-material:v1", clientKey]) {
      const previous = raw.rows.get(key);
      expect(previous).toBeDefined();
      raw.rows.delete(key);
      const expected = structuredClone(raw.rows);
      await expect(observer.open(request, scope)).rejects.toThrow(denied);
      expect(raw.rows).toEqual(expected);
      raw.rows.set(key, previous);
    }
  });
  it("refuses incorrect scope before recording anything", async () => {
    const { observer, scope, raw, request } = await example();
    const before = structuredClone(raw.rows);
    for (const delta of [
      { action: "publish" }, { mainSha: originSha }, { mainSha: "0".repeat(40) }, { mainSha: scope.mainSha + "\n" },
      { originSha: scope.mainSha }, { kind: "vm1-first-session-v1" }, { repositoryId: "repo_" + randomUUID() },
      { ownerId: "usr_" + randomUUID() }, { intentSha256: "1" }, { challengeSha256: "0".repeat(64) },
      { operationId: "other" }, { issuedAt: Date.now() + 60000 }, { expiresAt: Date.now() }, { expiresAt: Date.now()+1800000 },
      { extra: true }, { action: "revert\n" },
    ]) await expect(observer.open(request, { ...scope, ...delta })).rejects.toThrow(denied);
    expect(raw.rows).toEqual(before);
  });
  it("does not consume a decision for an absent or revoked principal", async () => {
    const { observer, scope, raw, request, revoke } = await example();
    await revoke();
    const before = structuredClone(raw.rows);
    await expect(observer.open(request, scope)).rejects.toThrow(denied);
    await expect(observer.open(new Request(request.url, { headers: { upgrade: "websocket" } }), scope)).rejects.toThrow(denied);
    expect(raw.rows).toEqual(before);
  });
  it("refuses confirmation when the connection is lost during commit", async () => {
    const { observer, raw, scope, request, channel } = await example();
    const session = await observer.open(request, scope);
    raw.beforeCommit = () => channel.abort();
    await expect(session.check(challenge(), 1)).rejects.toThrow(denied);
    expect(session.signal.aborted).toBe(true);
  });
  it("ignores unrelated writes and rolls back an aborted change atomically", async () => {
    const { observer, scope, request, project } = await example();
    const session = await observer.open(request, scope);
    try {
      await observer.storage.put("test:other", true);
      await expect(observer.storage.transaction(async tx => {
        await tx.delete(project);
        throw Error("transaction cancelled");
      })).rejects.toThrow("transaction cancelled");
      expect((await session.check(challenge(), 1)).active).toBe(true);
    } finally { session.close(); }
  });
});

// Exercise routed writes through McpSession with the import-only fixture.
jest.unstable_mockModule("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
  DurableObject: class { constructor(protected readonly ctx: unknown) {} },
}), { virtual: true });

async function gatewayExample(productionShape = false, entry = false, deviceMode = "selected", action = "prepare") {
  const { firstOwnerGateway } = await import("../src/control-plane/vm1-owner-gateway.js");
  const { MCP_CONTRACT_ROLLOUT_STORAGE_KEY, EXPECTED_MCP_CONTRACT_REVISION } =
    await import("../src/contract-compatibility.js");
  const { raw, scope, config, request, project, clientKey, companionAccess } =
    await example(productionShape ? issuedBy : undefined, undefined, undefined, deviceMode === "grant");
  if (productionShape) await raw.put(record, false);
  await raw.put(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, { version: 1, activeContractRevision: EXPECTED_MCP_CONTRACT_REVISION });
  await raw.put("account:user-repositories:" + scope.ownerId, [repositoryId]);
  const primaries: ProbeSocket[] = [];
  const companions: ProbeSocket[] = [];
  const work: Promise<unknown>[] = [];
  const token = challenge();
  let cold: Promise<unknown> | undefined;
  const context = {
    id: { equals: () => deviceMode !== "other actor" },
    storage: raw, getWebSockets: (tag?: string) => tag === "companion" ? companions : !tag || tag === "connector" ? primaries : [],
    acceptWebSocket(socket: ProbeSocket, tags: string[]) {
      socket.respond = () => {};
      (tags.includes("companion") ? companions : primaries).push(socket);
    },
    blockConcurrencyWhile(fn: () => Promise<unknown>) { cold = fn(); return cold; },
    waitUntil(p: Promise<unknown>) { work.push(p); },
  };
  const ctx = context as unknown as Parameters<typeof firstOwnerGateway>[0];
  const env = {
    MCP_PUBLIC_BASE_URL: productionShape ? issuedBy : config.publicBaseUrl.origin,
    ...(productionShape ? { MCP_EDGE_ENABLED: "true" } : {}),
    MCP_CONNECTOR_TOKEN: token,
    MCP_OWNER_OAUTH_SCOPES: config.scopes.join(","),
    MCP_OWNER_ACCESS_TOKEN_TTL_SECONDS: String(config.accessTokenTtlSeconds),
    MCP_OWNER_REFRESH_TOKEN_TTL_SECONDS: String(config.refreshTokenTtlSeconds),
    MCP_OWNER_RESOURCE_NAME: config.resourceName,
  } as Parameters<typeof firstOwnerGateway>[1];
  const custody = new AbortController(), witness = new AbortController();
  const instance = randomUUID();
  const take = jest.fn(() => {
    if (deviceMode === "missing") return;
    if (deviceMode === "throw") throw new Error("unavailable");
    if (deviceMode === "stale") witness.abort();
    return { ownerId: scope.ownerId, operationId: scope.operationId, action: action as "prepare" | "activate" | "revert",
      mainSha: scope.mainSha, scopeSha256: deviceMode === "commitment" ? challenge() : digest(Object.values({ ...scope, action })),
      expiresAt: scope.expiresAt - Number(deviceMode === "deadline"),
      signal: deviceMode === "same authority" ? custody.signal : witness.signal };
  });
  const device = entry && await new EdgeAccountStore(raw).registerDevice(scope.ownerId, {
    displayName: "Test", platform: "linux",
  });
  if (deviceMode === "pilot client") await raw.put(clientKey, { ...raw.rows.get(clientKey) as object, client_name: name });
  const selection = device && deviceMode !== "absent" ? {
    ownerId: deviceMode === "owner" ? "usr_" + randomUUID() : scope.ownerId,
    clientId: deviceMode === "client" ? "mcp-" + randomUUID() : clientKey.slice("owner:client:".length),
    deviceId: deviceMode === "device" ? "dev_" + randomUUID() : device.id,
    operationId: deviceMode === "pilot operation" ? trial : deviceMode === "operation" ? randomUUID() : scope.operationId,
    action: (deviceMode === "phase" ? "activate" : action) as "prepare" | "activate" | "revert",
    mainSha: deviceMode === "revision" ? "c".repeat(40) : scope.mainSha,
    connectorInstanceId: deviceMode === "instance" ? randomUUID() : instance,
    connectionGeneration: deviceMode === "generation" ? 2 : 1,
    catalogContractRevision: deviceMode === "catalog" ? challenge() : EXPECTED_MCP_CONTRACT_REVISION,
    take, signal: custody.signal,
  } : undefined;
  const { McpSession, forOwnerPhase } = await import("../src/control-plane/vm1-owner-entry.js");
  const Actor = selection ? forOwnerPhase(selection) : McpSession;
  if (entry) Object.assign(env, { MCP_SESSION: { idFromName: () => "singleton" } });
  if (deviceMode === "resumed") companions.push(new ProbeSocket());
  const bound = entry
    ? { gateway: new Actor(ctx, env) } as ReturnType<typeof firstOwnerGateway>
    : firstOwnerGateway(ctx, env);
  expect(cold).toBeDefined();
  await cold;
  const url = request.url;
  const authorization = request.headers.get("authorization")!;
  const companion = () => bound.gateway.fetch(new Request(new URL("/companion", url),
    { headers: { authorization: "Bearer " + companionAccess, upgrade: "websocket" } }));
  async function readyCompanion(socket: ProbeSocket) {
    if (!device) throw new Error("No test device");
    bound.gateway.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({ type: "companion-ready",
      protocolVersion: COMPANION_PROTOCOL_VERSION, workspaces: [], materializations: [],
      registration: { deviceId: device.id, displayName: "Test", platform: "linux", capabilities: [] } }));
    await Promise.all(work);
    expect(socket.attachment).toMatchObject({ role: "companion", ready: true, deviceId: device.id });
  }
  if (entry) {
    const attempts = deviceMode === "overlap" ? [companion(), companion()] : [companion()];
    for (const r of await Promise.all(attempts)) expect(r.status).toBe(101);
    if (deviceMode !== "pending") await readyCompanion(companions.at(-1)!);
    if (deviceMode === "revoked before wait" && device) {
      await (Reflect.get(bound.gateway, "accountStore") as EdgeAccountStore).revokeDevice(scope.ownerId, device.id);
    }
  }
  async function rename(expectedName: string, targetName: string, mode: "validate" | "apply") {
    const res = await bound.gateway.fetch(new Request(url, { method: "POST",
      headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 101, method: "tools/call", params: {
        name: "rename_repository", arguments: { repositoryId, expectedName, targetName, mode },
      } }),
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ result: { structuredContent: { repositoryId,
      status: mode === "apply" ? "completed" : "validated" } } });
  }
  const logout = async () => {
    const r = await bound.gateway.fetch(new Request(new URL("/revoke", url), {
      method: "POST", body: new URLSearchParams({ token: authorization.slice(7) }),
    }));
    expect(r.status).toBe(200);
  };
  return { bound, raw, request, scope, project, rename, logout, ctx, env, firstOwnerGateway, primaries, work, token, clientKey,
    companions, companion, readyCompanion, selection, custody, witness, take, instance, Actor };
}

describe("VM1 gateway fixture for the three disabled maintenance phases", () => {
  it.each(["prepare", "activate", "revert"])("records a restored project change during %s", async action => {
    const { bound, raw, project, scope, request, rename } = await gatewayExample();
    const session = await bound.open(request, { ...scope, action });
    const marker = "vm1:first-owner:v1:" + scope.operationId + ":" + action;
    try {
      await rename("mcp-access-stack", "temporary", "validate");
      expect((await session.check(challenge(), 1)).authorizes).toBe(false);
      await rename("mcp-access-stack", "temporary", "apply");
      await rename("temporary", "mcp-access-stack", "apply");
      expect(await raw.get(project)).toMatchObject({ name: "mcp-access-stack" });
      expect(session.signal.aborted).toBe(true);
      expect(await raw.get(marker)).toBe(false);
      await expect(session.check(challenge(), 2)).rejects.toThrow(denied);
    } finally { session.close(); }
    await expect(bound.open(request, { ...scope, action })).rejects.toThrow(denied);
  });
  it("invalidates the observer on the OAuth write without waiting for the next read", async () => {
    const { bound, request, scope, raw, logout } = await gatewayExample();
    const session = await bound.open(request, scope);
    try {
      await session.check(challenge(), 1);
      await logout();
      expect(session.signal.aborted).toBe(true);
      expect(await raw.get("vm1:first-owner:v1:" + scope.operationId + ":prepare")).toBe(false);
      await expect(session.check(challenge(), 2)).rejects.toThrow(denied);
    } finally { session.close(); }
  });
  it("rejects an ordinary second gateway over a bound store", async () => {
    const { ctx, env } = await gatewayExample();
    const { McpSession } = await import("../src/mcp-session.js");
    expect(() => new McpSession(ctx, env)).toThrow(denied);
  });
  it("never adds the observer on top of an existing ordinary gateway", async () => {
    const { env, firstOwnerGateway } = await gatewayExample();
    const { McpSession } = await import("../src/mcp-session.js");
    const storage = new Store();
    let cold: Promise<unknown> | undefined;
    const ctx = { storage, blockConcurrencyWhile(fn: () => Promise<unknown>) { cold = fn(); return cold; } } as never;
    const chooseStorage = jest.fn(() => storage);
    // There is no additional constructor option for a caller-selected identity store.
    const normal = Reflect.construct(McpSession, [ctx, env, undefined, undefined, undefined, { take: chooseStorage }]);
    expect(chooseStorage).not.toHaveBeenCalled();
    await cold;
    expect("open" in normal).toBe(false);
    expect([...storage.rows.keys()]).toHaveLength(0);
    expect(() => firstOwnerGateway(ctx, env)).toThrow(denied);
  });
  it.each(["before", "after", "missing"])("keeps a failed writer claim closed (%s)", async failure => {
    const { withFirstOwnerWriters, gatewayOwnerStorage } = await import("../src/control-plane/gateway-owner-storage.js");
    const raw = new Store() as unknown as Parameters<typeof gatewayOwnerStorage>[0];
    const guarded = new Store();
    expect(() => withFirstOwnerWriters(raw, guarded, () => {
      if (failure === "missing") return;
      if (failure === "after") expect(gatewayOwnerStorage(raw)).toBe(guarded);
      throw new Error("test interruption");
    })).toThrow(failure === "missing" ? denied : "test interruption");
    expect(() => gatewayOwnerStorage(raw)).toThrow(denied);
    expect(() => withFirstOwnerWriters(raw, guarded, () => gatewayOwnerStorage(raw))).toThrow(denied);
  });
  it("does not allow the original storage to stand in for the guard", async () => {
    const { withFirstOwnerWriters } = await import("../src/control-plane/gateway-owner-storage.js");
    const raw = new Store() as unknown as Parameters<typeof withFirstOwnerWriters>[0];
    const make = jest.fn();
    expect(() => withFirstOwnerWriters(raw, raw, make)).toThrow(denied);
    expect(make).not.toHaveBeenCalled();
  });
  it("refuses a competing composition on the same store", async () => {
    const { bound, request, scope, ctx, env, firstOwnerGateway } = await gatewayExample();
    expect(() => firstOwnerGateway(ctx, env)).toThrow(denied);
    expect(() => firstOwnerGateway({ ...ctx, storage: ctx.storage }, env)).toThrow(denied);
    const session = await bound.open(request, scope);
    try { expect((await session.check(challenge(), 1)).authorizes).toBe(false); }
    finally { session.close(); }
  });
});

const issuedBy = "https://mcp-access-stack.rafaeldamasio77.workers.dev/";
const trial = "6c163088-33eb-4f0a-bc73-38c0bd6e2e53";
const name = "VM1 - observacao sem troca - 6c163088";
const header = "X-MCP-VM1-Observation";
const target = "419385503a9f9c47d8613d5ec183f94940d85564";
const record = "vm1:first-owner:v1:" + trial + ":prepare";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function pilotExample(clientName = name, redirect = "http://127.0.0.1:34791/callback") {
  const { default: worker, McpSession } = await import("../src/index.js");
  const { MCP_CONTRACT_ROLLOUT_STORAGE_KEY, EXPECTED_MCP_CONTRACT_REVISION } = await import("../src/contract-compatibility.js");
  const { raw, request, scope, config, channel, clientKey } = await example(issuedBy, clientName, redirect);
  await raw.put(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, { version: 1, activeContractRevision: EXPECTED_MCP_CONTRACT_REVISION });
  await raw.put("account:user-repositories:" + scope.ownerId, [repositoryId]);
  let cold: Promise<unknown> | undefined;
  const work: Promise<unknown>[] = [];
  const ctx = {
    storage: raw, getWebSockets: () => [],
    blockConcurrencyWhile(fn: () => Promise<unknown>) { cold = fn(); return cold; },
    waitUntil(p: Promise<unknown>) { work.push(p); },
  } as unknown as ConstructorParameters<typeof McpSession>[0];
  const get = jest.fn(() => actor);
  const env = {
    MCP_PUBLIC_BASE_URL: issuedBy, MCP_EDGE_ENABLED: "true",
    MCP_OWNER_OAUTH_SCOPES: config.scopes.join(","),
    MCP_OWNER_ACCESS_TOKEN_TTL_SECONDS: String(config.accessTokenTtlSeconds),
    MCP_OWNER_REFRESH_TOKEN_TTL_SECONDS: String(config.refreshTokenTtlSeconds),
    MCP_OWNER_RESOURCE_NAME: config.resourceName,
    MCP_SESSION: { idFromName: () => "singleton", get },
  } as unknown as ConstructorParameters<typeof McpSession>[1];
  const actor = new McpSession(ctx, env);
  await cold;
  const nonce = challenge();
  const headers = new Headers(request.headers);
  headers.set(header, trial + "." + nonce);
  const call = (h = headers, url = request.url, method = "GET") =>
    worker.fetch(new Request(url, { headers: h, method, signal: channel.signal }), env);
  return { call, headers, work, channel, actor, raw, scope, nonce, get, clientKey, env, ctx };
}

function workersResponses() {
  const Normal = Response;
  beforeEach(() => {
    // Node Response has no Workers-specific upgrade response.
    globalThis.Response = class extends Normal {
      constructor(body: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
        if (init?.status !== 101) { super(body, init); return; }
        super(null, { headers: init.headers });
        Object.defineProperty(this, "status", { value: 101 });
        Object.defineProperty(this, "webSocket", { value: init.webSocket });
      }
    } as typeof Response;
  });
  afterEach(() => { globalThis.Response = Normal; });
}

describe("One-use VM1 session observation on the gateway", () => {
  workersResponses();

  it("fixes the observation plan and sends a negative authority bit only after three live checks", async () => {
    const { call, work, raw, scope, nonce, headers, get } = await pilotExample();
    const result = await call();
    expect(result.status).toBe(101);
    expect(get).toHaveBeenCalledTimes(1);
    expect((result as Response & { webSocket?: unknown }).webSocket).toBeDefined();
    await Promise.all(work);
    const socket = Pair.latest;
    const id = await raw.get(record);
    const iat = JSON.parse(Buffer.from(headers.get("authorization")!.split(".")[1]!, "base64url").toString()).iat * 1000;
    const plan = digest(["vm1-observation-only-v1", repositoryId, trial, "prepare", originSha, target, 3, 90]);
    expect(plan).toBe("7ed081807a45d5a4b0be1c87538f40819d03c337df131cac533e91c1e05e9fe5");
    const hash = digest([purpose, repositoryId, scope.ownerId, trial, "prepare", originSha, target, plan, nonce, iat, iat + 90000]);
    const frames = socket.replies.map(v => JSON.parse(v));
    expect(frames).toHaveLength(4);
    for (let i = 0; i < 3; i++) {
      expect(frames[i]).toEqual(["vm1-owner-probe-v1", id, hash, i + 1, expect.stringMatching(/^[a-f0-9]{64}$/u)]);
    }
    expect(frames[3]).toEqual(["vm1-owner-observed-v1", id, hash, 3, false]);
    expect(socket.readyState).toBe(3);
    expect((await call()).status).toBe(404);
    expect(await raw.get(record)).toBe(id);
  });

  it("rejects unrelated clients, wrong callback paths and unsigned requests before consumption", async () => {
    for (const [label, redirect] of [["Unrelated"], [name, "http://127.0.0.1:34251/other"], [name]]) {
      const { call, headers, raw } = await pilotExample(label, redirect);
      if (label === name && !redirect) headers.set("authorization", "Bearer invalid");
      const res = await call();
      expect([res.status, await res.text(), await raw.get(record)]).toEqual([404, "", undefined]);
    }
  });
  it("blocks non-canonical handshakes at the outer worker and again at the actor", async () => {
    const { get, call, headers, env, actor, raw } = await pilotExample();
    for (const [key, value] of [[header, trial], [header, randomUUID() + "." + challenge()], ["upgrade", ""],
      ["cookie", "test=1"], ["origin", issuedBy], ["sec-websocket-protocol", "other"], ["authorization", ""]] as const) {
      const h = new Headers(headers);
      h.set(key, value);
      expect((await call(h)).status).toBe(404);
      expect((await actor.fetch(new Request(issuedBy + "mcp", { headers: h }))).status).toBe(404);
    }
    for (const url of [issuedBy + "mcp?a=1", issuedBy + "health", "https://other.invalid/mcp"]) {
      expect((await call(headers, url)).status).toBe(404);
    }
    expect((await call(headers, issuedBy + "mcp", "POST")).status).toBe(404);
    env.MCP_EDGE_ENABLED = "false";
    expect((await call()).status).toBe(404);
    expect(get).not.toHaveBeenCalled();
    expect(await raw.get(record)).toBeUndefined();
  });
  it.each(["access", "registration", "future", "redirect", "method"])("rejects a stale or altered %s before any claim", async how => {
    const { call, raw, clientKey } = await pilotExample();
    const row = await raw.get<{ client_id_issued_at: number }>(clientKey);
    expect(row).toBeDefined();
    if (how === "access") jest.spyOn(Date, "now").mockReturnValue(Date.now() + 90_000);
    if (how === "registration") await raw.put(clientKey, { ...row, client_id_issued_at: row!.client_id_issued_at - 300 });
    if (how === "future") await raw.put(clientKey, { ...row, client_id_issued_at: row!.client_id_issued_at + 60 });
    if (how === "method") await raw.put(clientKey, { ...row, token_endpoint_auth_method: "private_key_jwt" });
    if (how === "redirect") await raw.put(clientKey, { ...row, redirect_uris: ["http://localhost:34567/callback"] });
    expect((await call()).status).toBe(404);
    expect(await raw.get(record)).toBeUndefined();
  });
  it("refuses another actor over the pilot handle", async () => {
    const { McpSession } = await import("../src/index.js");
    const { ctx, env } = await pilotExample();
    expect(() => new McpSession(ctx, env)).toThrow(denied);
  });
  it.each(["logout", "disconnect"])("reports no completion after %s and consumes the observation", async how => {
    const { call, headers, channel, work, raw, actor } = await pilotExample();
    expect((await call()).status).toBe(101);
    if (how === "logout") {
      const revoke = await actor.fetch(new Request(issuedBy + "revoke", {
        method: "POST", body: new URLSearchParams({ token: headers.get("authorization")!.slice(7) }),
      }));
      expect(revoke.status).toBe(200);
      expect(await raw.get(record)).toBe(false);
    } else channel.abort();
    await Promise.all(work);
    expect(Pair.latest.readyState).toBe(3);
    expect(Pair.latest.replies.join("")).not.toContain("vm1-owner-observed");
    expect(await raw.get(record)).toBeDefined();
    expect((await call()).status).toBe(404);
  });
});

async function linked(action = "prepare", setup = "ok", deviceMode?: string) {
  const { EXPECTED_MCP_CONTRACT_REVISION } = await import("../src/contract-compatibility.js");
  const f = await gatewayExample(setup === "issuer" || setup === "entry", setup === "entry", deviceMode, action);
  const { primaries, bound, request, token, work } = f;
  const { gateway } = bound;
  const scope = { ...f.scope, action };
  const connect = (secret = token) =>
    gateway.fetch(
      new Request(new URL("/connector?protocol=3", request.url), {
        headers: { upgrade: "websocket", authorization: "Bearer " + secret },
      }),
    );
  expect((await connect(challenge())).status).toBe(401);
  expect(
    (
      await gateway.fetch(
        new Request(new URL("/connector?protocol=3", request.url), {
          headers: {
            upgrade: "websocket",
            authorization: "Bearer " + token,
            origin: "https://issuer.invalid",
          },
        }),
      )
    ).status,
  ).toBe(401);
  expect(primaries).toHaveLength(0);
  expect((await connect()).status).toBe(101);
  const ws = primaries[0]!;
  const socket = ws as unknown as Parameters<typeof gateway.webSocketMessage>[0];
  const hello = JSON.parse(ws.replies.shift()!).vm1ObservationV1;
  const closed = ["absent", "other actor", "resumed", "pilot operation"].includes(deviceMode ?? "");
  if (closed) expect(hello).toBeUndefined();
  else expect(typeof hello).toBe("string");
  const { instance } = f;
  const runtime = {
    version: 1,
    connectorInstanceId: instance,
    connectionGeneration: 1,
    processStartedAt: new Date().toISOString(),
    catalogContractRevision: setup === "contract" ? challenge() : EXPECTED_MCP_CONTRACT_REVISION,
    toolSetRevision: challenge(),
    toolCount: 151,
    serverVersion: "test",
    hostPid: 3,
    nodePid: 4,
  };
  const ready = JSON.stringify({
    type: "connector-ready",
    protocolVersion: 3,
    runtime,
    vm1ObservationV1: setup === "legacy" ? undefined : setup === "stale" ? randomUUID() : hello,
  });
  const receive = (raw: string) => gateway.webSocketMessage(socket, raw);
  receive(ready);
  const key = [hello, instance, 1, randomUUID(), digest(Object.values(scope)), scope.expiresAt];
  if (setup === "generation") key[2] = 2;
  if (setup === "scope") key[4] = challenge();
  if (setup === "until") key[5] = scope.expiresAt - 1;
  const packet = (kind: string, ...rest: unknown[]) =>
    JSON.stringify(["vm1-owner-link-v1", kind, ...key, ...rest]);
  if (setup !== "unsolicited") receive(packet("wait"));
  await Promise.all(work);
  if (setup === "entry" && ["absent", "other actor", "resumed", "owner", "client", "device", "pending",
      "overlap", "generation", "instance", "catalog", "missing", "stale", "throw", "same authority",
      "deadline", "commitment", "revoked before wait", "operation", "phase", "revision", "pilot operation", "pilot client"].includes(deviceMode ?? "")) {
    expect(ws.replies).not.toContain(packet("waiting"));
  } else if (["ok", "entry", "issuer", "scope", "until"].includes(setup)) {
    expect(ws.replies.shift()).toBe(packet("waiting"));
  }
  const start = () => bound.openTransport(request, scope);
  return { ...f, scope, start, receive, packet, socket, ready, connect, ws, key };
}

describe("VM1 negotiated primary connector", () => {
  workersResponses();
  it("only consumes matching writer and transport claims as a pair", async () => {
    const { gatewayOwnerStorage, takeOwnerTransport, withFirstOwnerWriters } =
      await import("../src/control-plane/gateway-owner-storage.js");
    const { createOwnerTransport } = await import("../src/control-plane/vm1-owner-transport.js");
    const f = await example();
    const raw = f.raw as unknown as Parameters<typeof createOwnerTransport>[0];
    const other = new Store() as unknown as typeof raw;
    const transport = createOwnerTransport(raw, f.observer);
    const make = jest.fn();
    expect(() => withFirstOwnerWriters(other, f.observer.storage, make, transport)).toThrow(denied);
    expect(() => withFirstOwnerWriters(raw, new Store(), make, transport)).toThrow(denied);
    expect(make).not.toHaveBeenCalled();
    withFirstOwnerWriters(raw, f.observer.storage, () => {
      expect(() => gatewayOwnerStorage(raw)).toThrow(denied);
      expect(takeOwnerTransport(other)).toBeUndefined();
      const selected = takeOwnerTransport(raw);
      expect(selected?.storage).toBe(f.observer.storage);
      expect(selected?.transport).toBe(transport);
      expect(takeOwnerTransport(raw)).toBeUndefined();
    }, transport);
    expect(() => gatewayOwnerStorage(raw)).toThrow(denied);
  });
  it.each(["prepare", "activate", "revert"])("never recycles the fixed observation for %s", async action => {
    const { observer, scope, request, raw } = await example();
    await expect(observer.open(request, { ...scope, operationId: trial, action })).rejects.toThrow(denied);
    expect(raw.rows.has("vm1:first-owner:v1:" + trial + ":" + action)).toBe(false);
  });
  it("uses one writer guard on the configured issuer and leaves the historical pilot closed", async () => {
    const { start, bound, request, raw, rename, work, ctx, env, firstOwnerGateway } = await linked("prepare", "issuer");
    const headers = new Headers(request.headers);
    headers.set(header, trial + "." + challenge());
    expect((await bound.gateway.fetch(new Request(request.url, { headers }))).status).toBe(404);
    expect(() => firstOwnerGateway(ctx, env)).toThrow(denied);
    const active = await start();
    await rename("mcp-access-stack", "other", "apply");
    await rename("other", "mcp-access-stack", "apply");
    await Promise.all(work);
    expect(active.signal.aborted).toBe(true);
    expect(await raw.get(record)).toBe(false);
  });
  it("revokes before answering a normal close on a hibernatable socket exactly once", async () => {
    const { start, ws, socket, bound, work } = await linked();
    const peer = await start();
    ws.readyState = WebSocket.CLOSING;
    let revokedOnClose = false;
    const closed = jest.spyOn(ws, "close").mockImplementation(() => {
      revokedOnClose = peer.signal.aborted;
      throw Error("peer has already gone");
    });
    const finish = () => bound.gateway.webSocketClose(socket, 1000, "private", true);
    finish();
    finish();
    await Promise.all(work);
    expect(peer.signal.aborted).toBe(true);
    expect(revokedOnClose).toBe(true);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(closed).toHaveBeenCalledWith(1000);
    await expect(start()).rejects.toThrow("unavailable");
  });
  it.each(["legacy", "stale", "abnormal", "closed", "replaced"])(
    "never fabricates a normal close for %s",
    async reason => {
      const { ws, socket, bound, connect, work } = await linked("prepare", reason);
      if (reason === "replaced") await connect();
      ws.readyState = reason === "closed" ? WebSocket.CLOSED : WebSocket.CLOSING;
      const closed = jest.spyOn(ws, "close");
      bound.gateway.webSocketClose(socket, reason === "abnormal" ? 1006 : 1000, "private", false);
      await Promise.all(work);
      expect(closed).not.toHaveBeenCalled();
    },
  );
  it("keeps a claim spent when the host disconnects during the commit", async () => {
    const { raw, scope, start, receive, packet, ws, bound, request } = await linked();
    raw.beforeCommit = () => {
      delete raw.beforeCommit;
      receive(packet("stop"));
    };
    await expect(start()).rejects.toThrow("unavailable");
    expect(ws.replies).toHaveLength(0);
    expect(raw.rows.has("vm1:first-owner:v1:" + scope.operationId + ":prepare")).toBe(true);
    await expect(bound.open(request, scope)).rejects.toThrow("unavailable");
  });
  it("expires a silent host even while the owner is available", async () => {
    const { start, ws, packet } = await linked();
    jest.useFakeTimers();
    try {
      const peer = await start();
      jest.advanceTimersByTime(10_000);
      expect(peer.signal.aborted).toBe(true);
      expect(ws.replies.at(-1)).toBe(packet("stop"));
    } finally {
      jest.useRealTimers();
    }
  });
  it("cannot promote an unauthenticated owner or consume the phase", async () => {
    const { bound, request, scope, raw, ws, packet } = await linked();
    const invalid = new Request(request.url, {
      headers: { upgrade: "websocket", authorization: "Bearer " + challenge() },
    });
    await expect(bound.openTransport(invalid, scope)).rejects.toThrow("unavailable");
    expect(ws.replies).toEqual([packet("stop")]);
    expect(raw.rows.has("vm1:first-owner:v1:" + scope.operationId + ":prepare")).toBe(false);
  });
  it.each(["prepare", "activate", "revert"])(
    "authenticates and observes %s, withdraws between probes",
    async (action) => {
      const { start, receive, ws, packet, key, logout, work, request, scope } = await linked(action);
      const peer = await start();
      try {
        const [, tag, ...values] = JSON.parse(ws.replies[0]!);
        expect(tag).toBe("open");
        const [id, expiry] = values.slice(key.length);
        expect(ws.replies[0]).toBe(packet("open", id, expiry));
        for (const sequence of [1, 2]) {
          const nonce = challenge();
          receive(packet("probe", nonce, sequence));
          await Promise.all(work);
          const issued = JSON.parse(ws.replies[sequence]!)[12];
          expect(typeof issued).toBe("number");
          expect(ws.replies[sequence]).toBe(packet("reply", id, expiry, nonce, sequence, issued, false));
        }
        await logout();
        expect(peer.signal.aborted).toBe(true);
        expect(ws.replies.at(-1)).toBe(packet("stop"));
        expect(JSON.stringify(ws.replies)).not.toContain(request.headers.get("authorization")!.slice(7));
        expect(JSON.stringify(ws.replies)).not.toContain(scope.ownerId);
      } finally {
        peer.close();
      }
    },
  );
  it.each(["legacy", "stale", "contract", "unsolicited", "scope", "generation", "until"])(
    "refuses %s without a claim",
    async (setup) => {
      const { raw, start, scope, ws } = await linked("prepare", setup);
      await expect(start()).rejects.toThrow("unavailable");
      expect(raw.rows.has("vm1:first-owner:v1:" + scope.operationId + ":prepare")).toBe(false);
      expect(ws.replies.some((s) => s.includes('"open"'))).toBe(false);
    },
  );
  it.each([
    "duplicate",
    "replacement",
    "role",
    "close",
    "error",
    "lost",
    "sequence",
    "replay",
    "abort",
    "extra",
    "generation",
    "parallel",
    "restored",
  ])("fails closed on %s and refuses a resume", async (reason) => {
    const { bound, start, socket, ws, packet, receive, connect, ready, work, key, rename } = await linked();
    const peer = await start();
    const probe = packet("probe", challenge(), 1);
    try {
      if (reason === "close") bound.gateway.webSocketClose(socket, 1000, "", true);
      if (reason === "error") bound.gateway.webSocketError(socket, new Error("private"));
      if (reason === "lost") {
        ws.close();
        receive(probe);
      }
      if (reason === "duplicate") receive(ready);
      if (reason === "replacement") await connect();
      if (reason === "role") {
        ws.serializeAttachment({});
        receive(probe);
      }
      if (reason === "sequence") receive(packet("probe", challenge(), 2));
      if (reason === "abort") receive(packet("stop"));
      if (reason === "extra") receive(probe + " ");
      if (reason === "generation") receive(probe.replace(String(key[1]), randomUUID()));
      if (reason === "parallel" || reason === "replay") {
        receive(probe);
        if (reason === "replay") await Promise.all(work);
        receive(probe);
      }
      if (reason === "restored") {
        await rename("mcp-access-stack", "other", "apply");
        await rename("other", "mcp-access-stack", "apply");
      }
      await Promise.all(work);
      expect(peer.signal.aborted).toBe(true);
      expect(ws.replies.filter((s) => s.includes('"reply"'))).toHaveLength(reason === "replay" ? 1 : 0);
      await expect(start()).rejects.toThrow("unavailable");
    } finally {
      peer.close();
    }
  });
});

async function phaseRequest(action = "prepare", setup = "entry", deviceMode?: string) {
  const f = await linked(action, setup, deviceMode);
  const { scope, bound, request, env } = f;
  const { default: entry } = await import("../src/control-plane/vm1-owner-entry.js");
  const get = jest.fn(() => bound.gateway);
  Object.assign(env, { MCP_SESSION: { idFromName: () => "singleton", get } });
  const parts = ["first-v2", scope.operationId, scope.action, scope.mainSha, scope.intentSha256,
    scope.challengeSha256, scope.issuedAt, scope.expiresAt, f.key[3]];
  const call = (value = parts.join("."), extra = {}, path = "/mcp", method = "GET") =>
    entry.fetch(new Request(new URL(path, request.url),
      { method, headers: { authorization: request.headers.get("authorization")!, upgrade: "websocket",
        [header]: value, ...extra } }), env);
  return { ...f, get, parts, call };
}

describe("Disabled first-owner entry", () => {
  workersResponses();
  it.each(["absent", "owner", "client", "device", "grant", "epoch", "pending", "overlap", "revoked", "restored", "ambiguous", "withdrawn",
    "other actor", "resumed", "operation", "phase", "revision", "instance", "generation", "catalog", "missing", "throw",
    "deadline", "commitment", "same authority", "stale", "revoked before wait", "pilot operation", "pilot client"])(
    "requires the selected live companion before consuming the phase (%s)", async mode => {
      const { call, companions, scope, raw, selection, custody, receive, packet, work } = await phaseRequest("prepare", "entry", mode);
      if (mode === "withdrawn") custody.abort();
      if (mode === "revoked") await new EdgeAccountStore(raw).revokeDevice(scope.ownerId, selection!.deviceId);
      if (mode === "epoch") {
        const key = "owner:credential-material:v1";
        await raw.put(key, { ...raw.rows.get(key) as object, credentialVersion: randomUUID() });
      }
      if (mode === "restored" || mode === "ambiguous") {
        const copy = new ProbeSocket();
        copy.serializeAttachment(companions[0]!.attachment);
        if (mode === "restored") companions.length = 0;
        companions.push(copy);
      }
      expect((await call()).status).toBe(404);
      expect(await raw.get("vm1:first-owner:v1:" + scope.operationId + ":prepare")).toBeUndefined();
      receive(packet("stop"));
      await Promise.all(work);
    });
  it.each(["owner loss", "receipt", "connector", "generation", "withdrawal", "repeat actor", "active withdrawal"])(
    "pins the recipient and generation before releasing the proposal (%s)", async mode => {
      const { Actor, ctx, env, call, bound, companions, take, witness, raw, scope, ws, packet, connect,
        receive, work, ready } = await phaseRequest();
      expect(take.mock.calls).toEqual([[]]);
      const marker = "vm1:first-owner:v1:" + scope.operationId + ":prepare";
      const companion = companions[0]!;
      if (mode === "active withdrawal") expect((await call()).status).toBe(101);
      if (mode === "owner loss") bound.gateway.webSocketClose(companion as unknown as WebSocket, 1000, "", true);
      if (mode === "receipt") companion.serializeAttachment({ ...(companion.attachment as object), receiptConnectionId: randomUUID() });
      if (mode === "connector") expect((await connect()).status).toBe(101);
      if (mode === "generation") receive(ready);
      if (mode === "withdrawal" || mode === "active withdrawal") witness.abort();
      if (mode === "repeat actor") expect(() => new Actor(ctx, env)).toThrow();
      await Promise.all(work);
      expect((await call()).status).toBe(404);
      expect(ws.replies.at(-1)).toBe(packet("stop"));
      if (mode === "active withdrawal") expect(typeof await raw.get(marker)).toBe("string");
      else expect(await raw.get(marker)).toBeUndefined();
      receive(packet("wait"));
      await Promise.all(work);
      expect(take.mock.calls).toEqual([[]]);
      expect(ws.replies).not.toContain(packet("waiting"));
    });

  it.each(["user", "device", "client", "project", "epoch", "rollback"])(
    "watches the first transaction between waiting and upgrading (%s)", async name => {
      const { call, bound, raw, scope, ws, packet, logout, clientKey, project, selection } = await phaseRequest();
      const store = Reflect.get(Reflect.get(bound.gateway, "accountStore") as object, "storage") as typeof raw;
      const keys: Record<string, string> = { user: "account:user:" + scope.ownerId, client: clientKey, project,
        epoch: "owner:credential-material:v1" };
      const key = keys[name] ?? "account:device:" + selection!.deviceId;
      const original = await raw.get(key);
      expect(original).toBeDefined();
      if (name === "rollback") {
        raw.beforeCommit = () => { throw new Error("rollback"); };
        await expect(store.put(key, original)).rejects.toThrow("rollback");
        delete raw.beforeCommit;
        expect((await call()).status).toBe(101);
        await logout();
      } else {
        await store.put(key, original);
        expect(ws.replies).toEqual([packet("stop")]);
        expect((await call()).status).toBe(404);
        expect(await raw.get("vm1:first-owner:v1:" + scope.operationId + ":prepare")).toBeUndefined();
      }
    });

  it("ignores unrelated closes and rolled-back device writes but records committed withdrawal", async () => {
    const { call, bound, companion, companions, selection, raw, scope, ws, packet, receive, work } = await phaseRequest();
    const accounts = Reflect.get(bound.gateway, "accountStore") as EdgeAccountStore;
    expect((await call()).status).toBe(101);
    expect((await companion()).status).toBe(101);
    bound.gateway.webSocketClose(companions[1]! as unknown as WebSocket, 1000, "", true);
    const marker = "vm1:first-owner:v1:" + scope.operationId + ":prepare";
    const revoke = () => accounts.revokeDevice(scope.ownerId, selection!.deviceId);
    raw.beforeCommit = () => { throw new Error("rollback"); };
    await expect(revoke()).rejects.toThrow("rollback");
    delete raw.beforeCommit;
    receive(packet("probe", challenge(), 1));
    await Promise.all(work);
    expect(JSON.parse(ws.replies.at(-1)!)[1]).toBe("reply");
    expect(typeof await raw.get(marker)).toBe("string");
    await revoke();
    expect(await raw.get(marker)).toBe(false);
    expect(ws.replies.at(-1)).toBe(packet("stop"));
  });
  it.each(["close", "error", "withdrawn", "replaced", "reannounced", "closing", "during-ack"])(
    "ends the observation on companion loss (%s)", async mode => {
      const { call, bound, companions, companion, readyCompanion, custody, raw, scope, packet, ws, receive, work } = await phaseRequest();
      expect((await call()).status).toBe(101);
      const observer = Pair.latest;
      const current = companions[0]!;
      const socket = current as unknown as WebSocket;
      if (mode === "close") bound.gateway.webSocketClose(socket, 1000, "", true);
      if (mode === "error") bound.gateway.webSocketError(socket, new Error("test"));
      if (mode === "withdrawn") custody.abort();
      if (mode === "replaced" || mode === "reannounced") {
        if (mode === "replaced") expect((await companion()).status).toBe(101);
        await readyCompanion(companions.at(-1)!);
        expect(await raw.get("vm1:first-owner:v1:" + scope.operationId + ":prepare")).toBe(false);
      }
      if (mode === "closing" || mode === "during-ack") {
        if (mode === "closing") current.readyState = 2;
        else observer.respond = frame => {
          current.readyState = 2;
          observer.message(frame.replace("owner-probe", "owner-ack"));
        };
        receive(packet("probe", challenge(), 1));
        await Promise.all(work);
      }
      expect(observer.readyState).toBe(3);
      expect(ws.replies.at(-1)).toBe(packet("stop"));
      expect(ws.replies.some(reply => JSON.parse(reply)[1] === "reply")).toBe(false);
      expect((await call()).status).toBe(404);
    });
  it("keeps the registered worker closed to a new proposal and requires the exact environment", async () => {
    const { default: registered } = await import("../src/index.js");
    const { get, call, env, parts, request, receive, packet, work } = await phaseRequest();
    const headers = new Headers(request.headers);
    headers.set(header, parts.join("."));
    expect((await registered.fetch(new Request(request.url, { headers }), env)).status).toBe(404);
    for (const change of [
      { MCP_EDGE_ENABLED: "false" }, { MCP_PUBLIC_BASE_URL: "https://issuer.invalid/" },
      { MCP_OWNER_OAUTH_SCOPES: "workspaces:read workspaces:write" },
    ]) {
      const saved = { ...env };
      Object.assign(env, change);
      expect((await call()).status).toBe(404);
      Object.assign(env, saved);
    }
    expect(get).not.toHaveBeenCalled();
    receive(packet("stop"));
    await Promise.all(work);
  });
  it("cannot carry a completed authentication or the private witness into another wait", async () => {
    const { call, raw, receive, packet, scope, key, ws, work, take, parts } = await phaseRequest();
    const release = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const get = raw.get.bind(raw);
    const paused = jest.spyOn(raw, "get").mockImplementationOnce(async key => {
      reading.resolve();
      await release.promise;
      return get(key);
    });
    try {
      const stale = call();
      await reading.promise;
      receive(packet("stop"));
      await Promise.all(work);
      key[3] = randomUUID();
      receive(packet("wait"));
      await Promise.all(work);
      expect(ws.replies.shift()).toBe(packet("stop"));
      expect(take).toHaveBeenCalledTimes(1);
      release.resolve();
      expect((await stale).status).toBe(404);
      // A second submission of the old proposal cannot cross attempts either.
      expect((await call()).status).toBe(404);
      expect(await raw.get("vm1:first-owner:v1:" + scope.operationId + ":prepare")).toBeUndefined();
      expect(ws.replies).toEqual([]);
      parts[8] = key[3];
      expect((await call()).status).toBe(404);
    } finally {
      release.resolve();
      paused.mockRestore();
    }
  });
  it("opens at most one socket for two simultaneous matching upgrades", async () => {
    const { call, ws, logout } = await phaseRequest();
    const responses = await Promise.all([call(), call()]);
    expect(responses.map(r => r.status).sort()).toEqual([101, 404]);
    expect(ws.replies).toHaveLength(1);
    expect(JSON.parse(ws.replies[0]!)[1]).toBe("open");
    await logout();
  });
  it("rejects the pilot client even with the right scope and a fresh operation", async () => {
    const { call, clientKey, raw, scope, ws } = await phaseRequest();
    await raw.put(clientKey, { ...raw.rows.get(clientKey) as object, client_name: name });
    expect((await call()).status).toBe(404);
    expect(await raw.get(record)).toBe(false);
    expect(await raw.get("vm1:first-owner:v1:" + scope.operationId + ":prepare")).toBeUndefined();
    expect(ws.replies.every(reply => JSON.parse(reply)[1] === "stop")).toBe(true);
  });
  it.each(["prepare", "activate", "revert"])("matches the waiting %s and immediately observes withdrawal", async action => {
    const { call, get, logout, key, ws, work, receive, packet, request, raw, scope } = await phaseRequest(action);
    const answer = await call();
    expect(answer.status).toBe(101);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(get).toHaveBeenCalledTimes(1);
    expect(await raw.get(record)).toBe(false);
    expect((await call()).status).toBe(404);
    const nonce = challenge();
    receive(packet("probe", nonce, 1));
    await Promise.all(work);
    const [, label, ...args] = JSON.parse(ws.replies[0]!);
    expect(label).toBe("open");
    const [id, expiry] = args.slice(key.length);
    expect(ws.replies[1]).toBe(packet("reply", id, expiry, nonce, 1, JSON.parse(ws.replies[1]!)[12], false));
    await logout();
    expect(ws.replies.at(-1)).toBe(packet("stop"));
    for (const item of [scope.ownerId, scope.intentSha256, scope.challengeSha256,
      scope.operationId, request.headers.get("authorization")!.slice(7)]) {
      expect(ws.replies.join(" ")).not.toContain(item);
    }
    expect((await call()).status).toBe(404);
  });
  it("does not let a stray upgrade consume or cancel the exact pending request", async () => {
    const { call, get, parts, scope, raw, ws, logout } = await phaseRequest();
    for (const invalid of [
      "", trial + "." + challenge(), parts.join(".") + ".", parts.join(".") + ",x",
      parts.join(".").replace(scope.operationId, trial), parts.join(".").replace("prepare", "observe"),
      parts.join(".").replace(scope.mainSha, originSha), parts.join(".").replace(scope.intentSha256, "0".repeat(64)),
      parts.join(".").replace(String(scope.expiresAt), "0" + scope.expiresAt),
      parts.slice(0, -1).join("."), [...parts.slice(0, -1), "x"].join("."),
    ]) expect((await call(invalid)).status).toBe(404);
    for (const h of [{ origin: issuedBy }, { cookie: "s=0" }, { "sec-websocket-protocol": "bearer" },
      { authorization: "" }, { upgrade: "h2c" }]) expect((await call(undefined, h)).status).toBe(404);
    expect((await call(undefined, {}, "/mcp?x")).status).toBe(404);
    expect((await call(undefined, {}, "/connector")).status).toBe(404);
    expect((await call(undefined, {}, "/mcp", "POST")).status).toBe(404);
    expect(get).not.toHaveBeenCalled();
    for (const [index, value] of [[1, randomUUID()], [2, "activate"], [3, "b".repeat(40)], [4, challenge()],
      [5, challenge()], [6, scope.issuedAt - 1], [7, scope.expiresAt - 1], [8, randomUUID()]] as const) {
      const attempt = [...parts];
      attempt[index] = value;
      expect((await call(attempt.join("."))).status).toBe(404);
    }
    expect((await call(undefined, { authorization: "Bearer invalid.token.value" })).status).toBe(404);
    expect(await raw.get("vm1:first-owner:v1:" + scope.operationId + ":prepare")).toBeUndefined();
    expect(ws.replies).toEqual([]);
    expect((await call()).status).toBe(101);
    await logout();
  });
});
