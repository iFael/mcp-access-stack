import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createHash, randomBytes, randomUUID } from "node:crypto";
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
const challenge = () => randomBytes(32).toString("hex");
const denied = "First VM1 owner session unavailable";

async function example() {
  const raw = new Store();
  const origin = "https://issuer.invalid/";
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
  const redirect_uri = "http://127.0.0.1:32451/test";
  const registered = await post("register", JSON.stringify({ client_name: "Disposable", redirect_uris: [redirect_uri] }));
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
  await revoke(refresh_token);
  const channel = new AbortController();
  const request = new Request(api, { signal: channel.signal, headers: { upgrade: "websocket", authorization: "Bearer " + access_token } });
  const scope = { kind: purpose, repositoryId, ownerId: owner.id, operationId: randomUUID(), action: "prepare",
    originSha, mainSha: "a".repeat(40), intentSha256: challenge(), challengeSha256: challenge(),
    issuedAt: Date.now() - 1000, expiresAt: Date.now() + 120000 };
  return { observer, raw, config, scope, login, project, channel, request, revoke, clientKey: "owner:client:" + client_id };
}

class ProbeSocket extends EventTarget {
  readyState = 1;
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

describe("First VM1 observation (not registered or routable)", () => {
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

// Only the test and the unregistered composition import this factory. Exercise
// the routed writes through McpSession rather than its private storage adapter.
jest.unstable_mockModule("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
  DurableObject: class { constructor(protected readonly ctx: unknown) {} },
}), { virtual: true });

async function gatewayExample() {
  const { firstOwnerGateway } = await import("../src/control-plane/vm1-owner-gateway.js");
  const { MCP_CONTRACT_ROLLOUT_STORAGE_KEY, EXPECTED_MCP_CONTRACT_REVISION } =
    await import("../src/contract-compatibility.js");
  const { raw, scope, config, request, project } = await example();
  await raw.put(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, { version: 1, activeContractRevision: EXPECTED_MCP_CONTRACT_REVISION });
  await raw.put("account:user-repositories:" + scope.ownerId, [repositoryId]);
  let cold: Promise<unknown> | undefined;
  const context = {
    storage: raw, getWebSockets: () => [],
    blockConcurrencyWhile(fn: () => Promise<unknown>) { cold = fn(); return cold; },
    waitUntil(p: Promise<unknown>) { void p; },
  };
  const ctx = context as unknown as Parameters<typeof firstOwnerGateway>[0];
  const env = {
    MCP_PUBLIC_BASE_URL: config.publicBaseUrl.origin,
    MCP_OWNER_OAUTH_SCOPES: config.scopes.join(","),
    MCP_OWNER_ACCESS_TOKEN_TTL_SECONDS: String(config.accessTokenTtlSeconds),
    MCP_OWNER_REFRESH_TOKEN_TTL_SECONDS: String(config.refreshTokenTtlSeconds),
    MCP_OWNER_RESOURCE_NAME: config.resourceName,
  } as Parameters<typeof firstOwnerGateway>[1];
  const bound = firstOwnerGateway(ctx, env);
  expect(cold).toBeDefined();
  await cold;
  const url = request.url;
  const authorization = request.headers.get("authorization")!;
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
  return { bound, raw, request, scope, project, rename, logout, ctx, env, firstOwnerGateway };
}

describe("Dormant VM1 gateway composition", () => {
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
