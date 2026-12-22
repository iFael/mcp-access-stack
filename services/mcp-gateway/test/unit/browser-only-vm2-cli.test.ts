import { expect, it, jest } from "@jest/globals";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { link, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import type { BrowserOnlyOpenCommand, BrowserOnlyPassiveTabsIpcBinding } from "@vs-code-gpt/shared";
import type { BrowserOnlyAttachmentReceipt } from "../../src/edge/browser-only-bootstrap.js";
import type { BrowserOnlyPassiveTabsRead } from "../../src/edge/browser-only-inherited-peer.js";
import { fingerprintBrowserOnlyVm2Candidate, prepareBrowserOnlyVm2Identity, runBrowserOnlyVm2Service } from "../../src/browser-only-vm2-cli.js";

async function fixture() {
  const keys = generateKeyPairSync("ed25519");
  const der = keys.privateKey.export({ type: "pkcs8", format: "der" });
  const importBytes = Uint8Array.from(der);
  let key: CryptoKey;
  try { key = await crypto.subtle.importKey("pkcs8", importBytes, { name: "Ed25519" }, false, ["sign"]); }
  finally { der.fill(0); importBytes.fill(0); }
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
    slotRevision: 3, keyVersion: 1 as const,
    keyFingerprint: createHash("sha256").update(keys.publicKey.export({ type: "spki", format: "der" })).digest("hex"),
    grantExpiresAtMs: Date.now() + 60_000,
  };
  const { grantExpiresAtMs: _expires, purpose: _purpose, ...anchored } = binding;
  const receipt = { ...anchored, attemptId: "bca_" + randomUUID(), browserEpoch: randomUUID(), connectionGeneration: 2,
    leaseCeilingAtMs: Date.now() + 40_000 };
  const scope = { ownerUserId: binding.ownerUserId, sessionId: randomUUID(), taskId: "task-" + randomUUID() };
  const closeWorker = jest.fn(async () => { workerLifetime.abort(); workerEnd.resolve(); });
  const bind = jest.fn((_receipt: BrowserOnlyAttachmentReceipt, _lifetime: AbortSignal) => ({
    signal: workerLifetime.signal,
    read: jest.fn(async () => null),
    listTabs,
    closed: workerEnd.promise,
    close: closeWorker,
  }));
  const prepared = { bind, dispose: jest.fn(async () => {}) };
  const prepareWorker = jest.fn(async (_scope: typeof scope, _lifetime: AbortSignal) => prepared);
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
    enrollment: { binding, key,
      protectedIngress: { audience: binding.audience, token: "A".repeat(43), lifetime: lifetime.signal } },
    lifetime: lifetime.signal, scope, site, prepareWorker,
    isCurrentScope: (selected: typeof scope) => selected.ownerUserId === scope.ownerUserId &&
      selected.sessionId === scope.sessionId && selected.taskId === scope.taskId,
  };
  return { input, site, prepareWorker, prepared, lifetime, workerLifetime, ack, binding, scope, operationId, listTabs, tabRef, late, readStarted, closeWorker, receipt };
}

it("does not route the native enrollment descriptor through the static Worker", async () => {
  const f = await fixture();
  const keys = generateKeyPairSync("ed25519");
  const pkcs8 = keys.privateKey.export({ type: "pkcs8", format: "der" });
  const token = Buffer.from("A".repeat(43), "ascii");
  const descriptor = {
    ...f.binding,
    keyFingerprint: createHash("sha256").update(keys.publicKey.export({ type: "spki", format: "der" })).digest("hex"),
  };
  const read = (value: object) => prepareBrowserOnlyVm2Identity(
    Buffer.from(JSON.stringify(value)), pkcs8, token, f.lifetime.signal,
  );
  try {
    await expect(read({ ...descriptor, schemaVersion: 1 })).resolves.toBeNull();
    await expect(read({ ...descriptor, schemaVersion: 2, extra: true })).resolves.toBeNull();
    const native = await read({ ...descriptor, schemaVersion: 2 });
    expect(native?.binding.schemaVersion).toBe(2);
    if (!native) throw new Error("Expected a syntactically valid native identity.");
    const connect = jest.fn(async () => null);
    await expect(runBrowserOnlyVm2Service({ ...f.input, enrollment: native }, connect)).resolves.toBe("blocked");
    expect(f.prepareWorker).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  } finally {
    pkcs8.fill(0);
    token.fill(0);
  }
});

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
  await expect(runBrowserOnlyVm2Service({ ...f.input, isCurrentScope: () => false }, connect)).resolves.toBe("blocked");
  expect(f.prepareWorker).not.toHaveBeenCalled();
  expect(f.prepared.bind).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});


it("does not dial from the protected mode without an exact, current scope from the prepared child", async () => {
  const f = await fixture();
  const { scope: _static, prepareWorker: _prior, ...base } = f.input;
  const connect = jest.fn(async () => null);
  for (const localScope of [undefined, { ...f.scope, ownerUserId: "usr_" + randomUUID() },
    { ...f.scope, taskId: "not-local" }, f.scope]) {
    const prepareOwnedWorker = jest.fn(async (_ownerUserId: string, _lifetime: AbortSignal) =>
      ({ ...f.prepared, ...(localScope ? { localScope } : {}) }));
    await expect(runBrowserOnlyVm2Service({
      ...base, prepareOwnedWorker, isCurrentScope: () => localScope !== f.scope,
    }, connect)).resolves.toBe("blocked");
    expect(prepareOwnedWorker).toHaveBeenCalledWith(f.binding.ownerUserId, expect.any(AbortSignal));
  }
  expect(connect).not.toHaveBeenCalled();
  expect(f.prepared.bind).not.toHaveBeenCalled();
  expect(f.prepared.dispose).toHaveBeenCalledTimes(4);
});

it("announces only the locally prepared scope on the same authenticated receipt's socket", async () => {
  const f = await fixture();
  const { scope: _static, prepareWorker: _prior, ...base } = f.input;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture loopback port unavailable");
  const ready = Promise.withResolvers<unknown>();
  server.once("connection", client => {
    client.once("message", raw => { ready.resolve(JSON.parse(raw.toString())); });
  });
  const prepareOwnedWorker = jest.fn(async () => ({ ...f.prepared, localScope: f.scope }));
  const connect = jest.fn(async () => {
    expect(prepareOwnedWorker).toHaveBeenCalledTimes(1);
    expect(f.prepared.bind).not.toHaveBeenCalled();
    const client = new WebSocket("ws://127.0.0.1:" + address.port);
    await once(client, "open", { signal: AbortSignal.timeout(3_000) });
    return { socket: client, drainEarly: () => true, receipt: f.receipt };
  });
  const outcome = runBrowserOnlyVm2Service({ ...base, prepareOwnedWorker }, connect);
  try {
    const expected = { type: "scope-ready", ...f.scope, attemptId: f.receipt.attemptId,
      browserEpoch: f.receipt.browserEpoch, connectionGeneration: f.receipt.connectionGeneration, slotRevision: f.receipt.slotRevision };
    await expect(Promise.race([ready.promise, outcome])).resolves.toEqual(expected);
    expect(f.prepared.bind).toHaveBeenCalledWith(f.receipt, expect.any(AbortSignal));
    expect(f.site.open).not.toHaveBeenCalled();
  } finally {
    f.lifetime.abort();
    await outcome;
    await new Promise<void>(done => server.close(() => done()));
  }
});

it("finishes inert preparation before connecting, spends no inbox budget on setup, and binds the exact receipt", async () => {
  const f = await fixture();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture loopback port unavailable");
  const connection = once(server, "connection", { signal: AbortSignal.timeout(3_000) });
  const mounted = Promise.withResolvers<void>();
  const preparing = Promise.withResolvers<void>();
  const readyToBind = Promise.withResolvers<void>();
  let simulatedNow = Date.now();
  const clock = jest.spyOn(Date, "now").mockImplementation(() => simulatedNow);
  f.prepareWorker.mockImplementationOnce(async () => {
    preparing.resolve();
    await readyToBind.promise;
    return f.prepared;
  });
  const connect = jest.fn(async () => {
    const inboxDeadline = Date.now() + 5_000;
    const client = new WebSocket("ws://127.0.0.1:" + address.port);
    client.on("newListener", event => { if (event === "message") mounted.resolve(); });
    await once(client, "open", { signal: AbortSignal.timeout(3_000) });
    return { socket: client, drainEarly: () => Date.now() < inboxDeadline, receipt: f.receipt };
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
    await preparing.promise;
    expect(f.prepareWorker).toHaveBeenCalledWith(f.scope, expect.any(AbortSignal));
    expect(connect).not.toHaveBeenCalled();
    expect(f.prepared.bind).not.toHaveBeenCalled();
    // More than the whole inbox budget elapses in preparation, but there
    // still is no socket or admitted Worker to which any command can go.
    simulatedNow += 6_001;
    readyToBind.resolve();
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
      registrationId: f.binding.registrationId, runtimeId: f.binding.runtimeId, browserEpoch: f.receipt.browserEpoch,
      slotRevision: f.binding.slotRevision, connectionGeneration: f.receipt.connectionGeneration, attemptId: f.receipt.attemptId,
      expiresAtMs: now + 5_000, leaseExpiresAtMs: now + 25_000,
    };
    const response = once(remote, "message", { signal: AbortSignal.timeout(3_000) });
    remote.send(JSON.stringify({ type: "open-site", command: { ...command, registrationId: "brg_" + randomUUID() } }));
    remote.send(JSON.stringify({ type: "open-site", command: { ...command, browserEpoch: randomUUID() } }));
    remote.send(JSON.stringify({ type: "open-site", command }));
    const [raw] = await response;
    expect(JSON.parse(raw.toString())).toEqual({ type: "open-result", operationId: f.operationId, result: f.ack });
    expect(f.prepareWorker).toHaveBeenCalledTimes(1);
    expect(f.prepared.bind).toHaveBeenCalledTimes(1);
    expect(f.prepared.bind).toHaveBeenCalledWith(f.receipt, expect.any(AbortSignal));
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
    expect(f.prepared.dispose).toHaveBeenCalledTimes(1);
  } finally {
    readyToBind.resolve();
    clock.mockRestore();
    f.late.resolve(null);
    f.lifetime.abort();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await result;
  }
});

it("loads only canonical VM2 credentials whose private key matches the enrolled public pin", async () => {
  const f = await fixture();
  const keys = generateKeyPairSync("ed25519");
  const pkcs8 = keys.privateKey.export({ type: "pkcs8", format: "der" });
  const ingress = Buffer.from("A".repeat(43));
  const fingerprint = createHash("sha256").update(keys.publicKey.export({ type: "spki", format: "der" })).digest("hex");
  const descriptor = { ...f.binding, keyFingerprint: fingerprint };
  const lifetime = f.lifetime.signal;
  try {
    const prepared = await prepareBrowserOnlyVm2Identity(Buffer.from(JSON.stringify(descriptor)), pkcs8, ingress, lifetime);
    expect(prepared?.binding).toEqual(descriptor);
    expect(prepared?.key.type).toBe("private");
    expect(prepared?.key.extractable).toBe(false);
    await expect(prepareBrowserOnlyVm2Identity(Buffer.from(JSON.stringify(f.binding)), pkcs8, ingress, lifetime)).resolves.toBeNull();
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(descriptor))]);
    await expect(prepareBrowserOnlyVm2Identity(bom, pkcs8, ingress, lifetime)).resolves.toBeNull();
    const duplicate = JSON.stringify(descriptor).replace('{"ownerUserId":', '{"ownerUserId":"duplicate","ownerUserId":');
    await expect(prepareBrowserOnlyVm2Identity(Buffer.from(duplicate), pkcs8, ingress, lifetime)).resolves.toBeNull();
    f.lifetime.abort();
    await expect(prepareBrowserOnlyVm2Identity(Buffer.from(JSON.stringify(descriptor)), pkcs8, ingress, lifetime)).resolves.toBeNull();
    expect(f.prepareWorker).not.toHaveBeenCalled();
    expect(f.prepared.bind).not.toHaveBeenCalled();
  } finally { pkcs8.fill(0); ingress.fill(0); }
});

it("never connects or binds if preparation is canceled; a late inert handle is disposed once", async () => {
  const f = await fixture();
  const started = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<typeof f.prepared>();
  const disposed = Promise.withResolvers<void>();
  f.prepared.dispose.mockImplementationOnce(async () => disposed.resolve());
  f.prepareWorker.mockImplementationOnce(async () => {
    started.resolve();
    return await prepared.promise;
  });
  const connect = jest.fn(async () => null);
  const outcome = runBrowserOnlyVm2Service(f.input, connect);
  try {
    await started.promise;
    f.lifetime.abort();
    await expect(outcome).resolves.toBe("blocked");
    expect(connect).not.toHaveBeenCalled();
    expect(f.prepared.bind).not.toHaveBeenCalled();
    prepared.resolve(f.prepared);
    await disposed.promise;
    expect(f.prepared.dispose).toHaveBeenCalledTimes(1);
    expect(f.closeWorker).not.toHaveBeenCalled();
  } finally {
    f.lifetime.abort();
    prepared.resolve(f.prepared);
    await outcome;
  }
});

it("returns only the SHA-256 of a newly staged canonical public candidate, not enrollment", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-vm2-public-candidate-"));
  const unpublished = join(root, ".candidate");
  const published = join(root, "public.json");
  const candidate = generateKeyPairSync("ed25519"); // Disposable test pair, never a machine identity.
  const spki = candidate.publicKey.export({ type: "spki", format: "der" });
  const encoded = spki.toString("base64url");
  const record = {
    schemaVersion: 1, state: "candidate-off", slotId: "auxiliary", purpose: "browser-only", keyVersion: 1,
    candidateId: randomUUID(), publicKeySpkiDer: encoded,
  };
  const publishedBytes = Buffer.from(JSON.stringify(record) + "\n");
  try {
    await writeFile(unpublished, publishedBytes, { flag: "wx" });
    await expect(readFile(published)).rejects.toMatchObject({ code: "ENOENT" });
    await link(unpublished, published); // Fixture only: one no-overwrite publication of complete public bytes.
    await expect(link(unpublished, published)).rejects.toMatchObject({ code: "EEXIST" });
    await unlink(unpublished);
    const result = fingerprintBrowserOnlyVm2Candidate(await readFile(published));
    expect(result).toBe(createHash("sha256").update(spki).digest("hex"));
    expect(result).toMatch(/^[a-f0-9]{64}$/u);
    expect(result).not.toEqual(encoded);
    expect(fingerprintBrowserOnlyVm2Candidate(publishedBytes.subarray(0, -5))).toBeNull();

    const x25519 = generateKeyPairSync("x25519").publicKey.export({ type: "spki", format: "der" });
    const invalid = [
      { ...record, schemaVersion: 2 },
      { ...record, slotId: "primary" },
      { ...record, state: "active" },
      { ...record, keyVersion: 2 },
      { ...record, grant: "unexpected" },
      { ...record, publicKeySpkiDer: encoded + "=" },
      { ...record, publicKeySpkiDer: x25519.toString("base64url") },
    ];
    for (const value of invalid) expect(fingerprintBrowserOnlyVm2Candidate(Buffer.from(JSON.stringify(value)))).toBeNull();
    const duplicate = JSON.stringify(record).replace('{"schemaVersion":', '{"schemaVersion":2,"schemaVersion":');
    expect(fingerprintBrowserOnlyVm2Candidate(Buffer.from(duplicate))).toBeNull();
    expect(fingerprintBrowserOnlyVm2Candidate(Buffer.alloc(513))).toBeNull();
  } finally { await rm(root, { recursive: true, force: true }); }
});
