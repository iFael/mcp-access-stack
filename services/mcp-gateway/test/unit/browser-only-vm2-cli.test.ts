import { jest } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import type { BrowserOnlyOpenCommand } from "@vs-code-gpt/shared";
import { runBrowserOnlyVm2Service } from "../../src/browser-only-vm2-cli.js";

async function fixture() {
  const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  const lifetime = new AbortController();
  const workerLifetime = new AbortController();
  const workerEnd = Promise.withResolvers<void>();
  const binding = {
    ownerUserId: "usr_" + randomUUID(), registrationId: "brg_" + randomUUID(), runtimeId: "rt_" + randomUUID(),
    audience: "https://mcp.example.invalid/connector", purpose: "browser-only" as const,
    slotRevision: 3, keyVersion: 1 as const, keyFingerprint: "0".repeat(64), grantExpiresAtMs: Date.now() + 60_000,
  };
  const scope = { ownerUserId: binding.ownerUserId, sessionId: randomUUID(), taskId: "task-" + randomUUID() };
  const launch = jest.fn(async (_scope: typeof scope, _lifetime: AbortSignal) => ({
    signal: workerLifetime.signal,
    read: jest.fn(async () => null),
    closed: workerEnd.promise,
    close: jest.fn(async () => { workerLifetime.abort(); workerEnd.resolve(); }),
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
  return { input, site, launch, lifetime, workerLifetime, ack, binding, scope, operationId };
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
  const result = runBrowserOnlyVm2Service(f.input, connect);
  try {
    const [remote] = await connection as [WebSocket];
    await Promise.race([mounted.promise, once(remote, "close", { signal: AbortSignal.timeout(3_000) }).then(() => {
      throw new Error("Fixture B peer closed before mounting");
    })]);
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

    const peerClosed = once(remote, "close", { signal: AbortSignal.timeout(3_000) });
    f.lifetime.abort();
    await expect(result).resolves.toBe("closed");
    await peerClosed;
    const worker = await f.launch.mock.results[0]!.value;
    expect(worker.close).toHaveBeenCalledTimes(1);
    expect(f.workerLifetime.signal.aborted).toBe(true);
    expect(f.site.cancel).toHaveBeenCalledWith(f.operationId);
  } finally {
    f.lifetime.abort();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await result;
  }
});
