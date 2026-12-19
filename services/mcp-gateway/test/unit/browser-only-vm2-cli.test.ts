import { expect, it, jest } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import type { BrowserOnlyOpenCommand, BrowserOnlyPassiveTabsIpcBinding } from "@vs-code-gpt/shared";
import type { BrowserOnlyPassiveTabsRead } from "../../src/edge/browser-only-inherited-peer.js";
import { runBrowserOnlyVm2Service } from "../../src/browser-only-vm2-cli.js";

async function fixture() {
  const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  if (!("privateKey" in keys) || !("publicKey" in keys)) throw new Error("Expected an Ed25519 fixture key pair");
  const lifetime = new AbortController();
  const workerLifetime = new AbortController();
  const workerEnd = Promise.withResolvers<void>();
  const late = Promise.withResolvers<readonly string[] | null>();
  const readStarted = Promise.withResolvers<AbortSignal>();
  const tabRef = randomUUID();
  let reads = 0;
  const listTabs = jest.fn(async (_binding: BrowserOnlyPassiveTabsIpcBinding, signal: AbortSignal, _admitted: () => boolean) => {
    if (++reads === 1) return [tabRef];
    readStarted.resolve(signal);
    return await late.promise;
  });
  const binding = {
    ownerUserId: "usr_" + randomUUID(), registrationId: "brg_" + randomUUID(), runtimeId: "rt_" + randomUUID(),
    audience: "https://mcp.example.invalid/connector", purpose: "browser-only" as const,
    slotRevision: 3, keyVersion: 1 as const, keyFingerprint: "0".repeat(64), grantExpiresAtMs: Date.now() + 60_000,
  };
  const scope = { ownerUserId: binding.ownerUserId, sessionId: randomUUID(), taskId: "task-" + randomUUID() };
  const closeWorker = jest.fn(async () => { workerLifetime.abort(); workerEnd.resolve(); });
  const launch = jest.fn(async (_scope: typeof scope, _lifetime: AbortSignal) => ({
    signal: workerLifetime.signal,
    read: jest.fn(async () => null),
    listTabs,
    closed: workerEnd.promise,
    close: closeWorker,
  }));
  const tabId = randomUUID();
  const operationId = randomUUID();
  const date = new Date().toISOString();
  const ack = { operationId, tabId, selectionRevision: 1, tab: {
    tabId, taskId: scope.taskId, purpose: "fixture-site", ownership: "mcp" as const, lifecycle: "task-scoped" as const,
    reusable: false, protected: true, sticky: true, createdAt: date, lastUsedAt: date,
  } };
  const site = {
    authorizeOpen: jest.fn((command: BrowserOnlyOpenCommand) => command.operationId === operationId),
    open: jest.fn(async (_command: BrowserOnlyOpenCommand, signal: AbortSignal) => signal.aborted ? null : ack),
    cancel: jest.fn(),
    authorizeFrame: jest.fn(() => false),
  };
  const input = {
    enrollment: { binding, key: keys.privateKey,
      protectedIngress: { audience: binding.audience, token: "A".repeat(43), lifetime: lifetime.signal } },
    lifetime: lifetime.signal, scope, site, openInstalledWorker: launch,
  };
  return { input, site, launch, lifetime, workerLifetime, ack, binding, scope, operationId, listTabs, tabRef, late, readStarted, closeWorker };
}

it("is inert by default and rejects a different owner before starting a Worker or a transport", async () => {
  const f = await fixture();
  const connect = jest.fn(async () => null);
  await expect(runBrowserOnlyVm2Service(undefined, connect)).resolves.toBe("off");
  await expect(runBrowserOnlyVm2Service({
    ...f.input, scope: { ...f.scope, ownerUserId: "usr_" + randomUUID() },
  }, connect)).resolves.toBe("blocked");
  await expect(runBrowserOnlyVm2Service({
    ...f.input, scope: { ...f.scope, taskId: "wrong-format" },
  }, connect)).resolves.toBe("blocked");
  expect(f.launch).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});

it("wires the real B peer on the selected socket and retires the exact task at shutdown", async () => {
  const f = await fixture();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture loopback port unavailable");
  const connection = once(server, "connection", { signal: AbortSignal.timeout(3_000) });
  const mounted = Promise.withResolvers<void>();
  const connect = jest.fn(async () => {
    const client = new WebSocket("ws://127.0.0.1:" + address.port);
    client.on("newListener", event => { if (event === "message") mounted.resolve(); });
    await once(client, "open", { signal: AbortSignal.timeout(3_000) });
    return { socket: client, drainEarly: () => true };
  });
  const readerReady = Promise.withResolvers<BrowserOnlyPassiveTabsRead>();
  let tabsPermitted = false;
  const revokeSeen = Promise.withResolvers<void>();
  f.site.cancel.mockImplementation(() => revokeSeen.resolve());
  const unmount = jest.fn();
  const result = runBrowserOnlyVm2Service({
    ...f.input, passiveTabs: {
      authorizeTabs: ({ command, ack }) => tabsPermitted &&
        command.operationId === f.operationId && ack.tabId === f.ack.tabId,
      mount(read) { readerReady.resolve(read); return unmount; },
    },
  }, connect);
  try {
    const [remote] = await connection as [WebSocket];
    await Promise.race([mounted.promise, once(remote, "close", { signal: AbortSignal.timeout(3_000) }).then(() => {
      throw new Error("Fixture B peer closed before mounting");
    })]);
    const readTabs = await readerReady.promise;
    await expect(readTabs(new AbortController().signal)).resolves.toBeNull();
    expect(f.listTabs).not.toHaveBeenCalled();
    // This grant arrives through the real peer parser over the same socket.
    // Only the connector transport and local deployment ports are fixtures.
    const now = Date.now();
    const command: BrowserOnlyOpenCommand = {
      ...f.scope, operationId: f.operationId, policyRevision: 1, siteId: "fixture-site",
      registrationId: f.binding.registrationId, runtimeId: f.binding.runtimeId, browserEpoch: randomUUID(),
      slotRevision: f.binding.slotRevision, connectionGeneration: 2, attemptId: "bca_" + randomUUID(),
      expiresAtMs: now + 5_000, leaseExpiresAtMs: now + 25_000,
    };
    const response = once(remote, "message", { signal: AbortSignal.timeout(3_000) });
    remote.send(JSON.stringify({ type: "open-site", command: { ...command, registrationId: "brg_" + randomUUID() } }));
    remote.send(JSON.stringify({ type: "open-site", command }));
    const [raw] = await response;
    expect(JSON.parse(raw.toString())).toEqual({ type: "open-result", operationId: f.operationId, result: f.ack });
    expect(f.launch).toHaveBeenCalledTimes(1);
    expect(f.launch).toHaveBeenCalledWith(f.scope, expect.any(AbortSignal));
    expect(connect).toHaveBeenCalledTimes(1);
    expect(f.site.open).toHaveBeenCalledTimes(1);
    expect(f.site.open).toHaveBeenCalledWith(command, expect.any(AbortSignal));

    async function tabsOverSelectedSocket() {
      const requestId = randomUUID();
      const reply = once(remote, "message", { signal: AbortSignal.timeout(3_000) });
      remote.send(JSON.stringify({ type: "browser-only-tabs", version: 1, requestId }));
      const [bytes] = await reply;
      return { requestId, packet: JSON.parse(bytes.toString()) };
    }
    let reply = await tabsOverSelectedSocket();
    expect(reply.packet).toEqual({ type: "browser-only-tabs-result", version: 1, requestId: reply.requestId, status: "unavailable" });
    expect(f.listTabs).not.toHaveBeenCalled(); // An open success alone is not a tabs grant.
    tabsPermitted = true;
    reply = await tabsOverSelectedSocket();
    expect(reply.packet).toEqual({
      type: "browser-only-tabs-result", version: 1, requestId: reply.requestId, status: "ok", tabRefs: [f.tabRef],
    });
    expect(f.listTabs).toHaveBeenNthCalledWith(1, expect.objectContaining({
      ownerUserId: f.scope.ownerUserId, sessionId: f.scope.sessionId, taskId: f.scope.taskId,
      operationId: f.operationId, attemptId: command.attemptId, leaseExpiresAtMs: command.leaseExpiresAtMs,
    }), expect.any(AbortSignal), expect.any(Function));
    const inFlight = readTabs(new AbortController().signal);
    const localReadSignal = await f.readStarted.promise;
    remote.send(JSON.stringify({ type: "open-cancel", operationId: f.operationId }));
    await revokeSeen.promise;
    expect(localReadSignal.aborted).toBe(true);
    f.late.resolve([f.tabRef]);
    await expect(inFlight).resolves.toBeNull();
    await expect(readTabs(new AbortController().signal)).resolves.toBeNull();
    expect(f.listTabs).toHaveBeenCalledTimes(2);
    const peerClosed = once(remote, "close", { signal: AbortSignal.timeout(3_000) });
    f.lifetime.abort();
    await expect(result).resolves.toBe("closed");
    await peerClosed;
    expect(f.closeWorker).toHaveBeenCalledTimes(1);
    expect(f.workerLifetime.signal.aborted).toBe(true);
    expect(f.site.cancel).toHaveBeenCalledWith(f.operationId);
    expect(unmount).toHaveBeenCalledTimes(1);
  } finally {
    f.late.resolve(null);
    f.lifetime.abort();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await result;
  }
});
