import { beforeAll, describe, expect, it, jest } from "@jest/globals";

jest.unstable_mockModule("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
  DurableObject: class {
    protected ctx: unknown;
    constructor(ctx: unknown) {
      this.ctx = ctx;
    }
  },
}), { virtual: true });

type StorageValue = unknown;

class MemoryStorage {
  private readonly values = new Map<string, StorageValue>();
  readonly writes: string[] = [];

  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }

  async put(keyOrEntries: string | Record<string, unknown>, value?: unknown): Promise<void> {
    if (typeof keyOrEntries === "string") {
      this.writes.push(keyOrEntries);
      this.values.set(keyOrEntries, value);
      return;
    }
    for (const [key, entry] of Object.entries(keyOrEntries)) {
      this.writes.push(key);
      this.values.set(key, entry);
    }
  }

  async transaction<T>(callback: (transaction: MemoryStorage) => Promise<T>): Promise<T> {
    return callback(this);
  }

  async list({ limit }: { limit?: number } = {}): Promise<Map<string, unknown>> {
    return new Map(Array.from(this.values.entries()).slice(0, limit));
  }

  async delete(key: string): Promise<boolean> {
    return this.values.delete(key);
  }

  set(key: string, value: unknown): void {
    this.values.set(key, value);
  }
}

async function createSession(storage: MemoryStorage, connectors: object[] = [], env: object = {}) {
  const { McpSession } = await import("../src/mcp-session.js");
  const ctx = {
    storage,
    blockConcurrencyWhile: jest.fn((callback: () => Promise<void>) => callback()),
    getWebSockets: jest.fn(() => connectors),
  };
  const session = new McpSession(ctx as never, env as never);
  // Mirrors Cloudflare's blockConcurrencyWhile completion before request dispatch.
  await (ctx.blockConcurrencyWhile.mock.results[0]?.value ?? Promise.resolve());
  return session;
}

function toolCall(
  name: string,
  args: Record<string, unknown>,
  id = 1,
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  };
}

describe("browser-only selection with the existing in-memory relay", () => {
  const PRIMARY = "rt_11111111-1111-4111-8111-111111111111";
  const AUXILIARY = "rt_22222222-2222-4222-8222-222222222222";
  const EPOCH = "11111111-1111-4111-8111-111111111112";
  const PRIOR_EPOCH = "11111111-1111-4111-8111-111111111113";
  const UNUSED_REPLY_ID = "11111111-1111-4111-8111-111111111114";
  const PROTOCOL = 3 as const;
  const principal = {
    subject: "user:fixture",
    userId: "fixture-owner",
    ownerScope: "owner",
    scopes: ["workspaces:read"],
  };
  const primaryRegistration = {
    runtimeId: PRIMARY, browserEpoch: EPOCH, online: true,
    routeClass: "primary", ownerId: principal.userId,
  } as const;
  const auxiliaryRegistration = {
    runtimeId: AUXILIARY, browserEpoch: EPOCH, online: true,
    routeClass: "browser-only", ownerId: principal.userId,
  } as const;
  type TrustedContext = import("../src/control-plane/browser-only-route-policy.js").BrowserOnlyTrustedContext;

  async function relayFixture() {
    // This registry, principal and both sockets exist only inside this test.
    // No socket enrollment, receipt state, listener, external target or wire change.
    const fakeSocket = () => ({
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({ role: "connector", protocolVersion: PROTOCOL, ready: true }),
      send: jest.fn((_frame: string) => undefined),
      close: jest.fn(),
    });
    const primary = fakeSocket();
    const auxiliary = fakeSocket();
    const socketByRuntime = new Map<string, ReturnType<typeof fakeSocket>>([
      [PRIMARY, primary], [AUXILIARY, auxiliary],
    ]);
    const session = await createSession(new MemoryStorage(), [primary, auxiliary]);
    const started: Promise<unknown>[] = [];
    const relay = session as unknown as {
      ctx: { waitUntil(task: Promise<unknown>): void };
      relayAuthenticatedRequestTo(
        request: Request, body: string, caller: typeof principal,
        socket: WebSocket, version: typeof PROTOCOL, fallback?: () => Response,
        timeoutMs?: number,
      ): Promise<Response>;
    };
    relay.ctx.waitUntil = (task) => { started.push(task); };
    const abort = new AbortController();
    const { selectRegisteredBrowserOnlyRuntime } = await import("../src/control-plane/browser-only-route-policy.js");

    return {
      primary, auxiliary,
      async begin(runtimeId: string | null = AUXILIARY, trusted: Partial<TrustedContext> = {}) {
        const context: TrustedContext = {
          principal, registry: [primaryRegistration, auxiliaryRegistration], ...trusted,
        };
        const request = { operation: "browser_tabs", ...(runtimeId === null ? {} : { runtimeId }) };
        const decision = selectRegisteredBrowserOnlyRuntime(context, request);
        if (decision.kind === "error") return { kind: "denied" as const, code: decision.code };
        const socket = socketByRuntime.get(decision.runtimeId);
        if (!socket) return { kind: "denied" as const, code: "RUNTIME_UNAVAILABLE" };
        const body = JSON.stringify(toolCall("browser_tabs", {}, 41));
        return {
          kind: "relaying" as const,
          response: relay.relayAuthenticatedRequestTo(
            new Request("https://edge.fixture.test/mcp", { method: "POST", signal: abort.signal }),
            body, { ...principal, ...context.principal }, socket as unknown as WebSocket, PROTOCOL, undefined, 5000,
          ),
        };
      },
      reply(socket: ReturnType<typeof fakeSocket>, requestId: string, marker: string) {
        session.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({
          type: "http-response", protocolVersion: PROTOCOL, requestId, status: 200,
          body: JSON.stringify({ jsonrpc: "2.0", id: 41, result: { tabs: [marker] } }),
        }));
      },
      async finish() {
        abort.abort();
        await Promise.all(started);
      },
    };
  }

  it("sends one read to the owner-selected socket and resolves only its correlated response", async () => {
    const fixture = await relayFixture();
    try {
      const result = await fixture.begin();
      expect(result.kind).toBe("relaying");
      if (result.kind !== "relaying") throw new Error("Missing fixture read route.");
      expect(fixture.primary.send).not.toHaveBeenCalled();
      expect(fixture.auxiliary.send).toHaveBeenCalledTimes(1);
      const frame = JSON.parse(fixture.auxiliary.send.mock.calls[0]![0]) as {
        requestId: string; type: string; body: string; path: string;
      };
      expect(frame).toMatchObject({ type: "http-request", path: "/mcp" });
      expect(JSON.parse(frame.body)).toEqual(toolCall("browser_tabs", {}, 41));
      expect(frame.requestId).not.toBe(UNUSED_REPLY_ID);

      // Alternate fixture messages must not complete the read or trigger a send.
      fixture.reply(fixture.auxiliary, UNUSED_REPLY_ID, "unrelated-fixture-response");
      fixture.reply(fixture.primary, frame.requestId, "other-fixture-socket");
      fixture.reply(fixture.auxiliary, frame.requestId, "selected-fixture-socket");
      fixture.reply(fixture.auxiliary, frame.requestId, "duplicate-fixture-response");

      const response = await result.response;
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        jsonrpc: "2.0", id: 41, result: { tabs: ["selected-fixture-socket"] },
      });
      expect(fixture.primary.send).not.toHaveBeenCalled();
      expect(fixture.auxiliary.send).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.finish();
    }
  });

  it.each([
    ["selection is absent", null, {}, "RUNTIME_UNAVAILABLE"],
    ["owner is different", AUXILIARY, { principal: { ...principal, userId: "fixture-other-owner" } }, "RUNTIME_UNAVAILABLE"],
    ["auxiliary is offline", AUXILIARY, { registry: [primaryRegistration, { ...auxiliaryRegistration, online: false }] }, "AGENT_UNAVAILABLE"],
    ["runtime has no browser capability", AUXILIARY, { registry: [primaryRegistration, { runtimeId: AUXILIARY, online: true, routeClass: "browser-only", ownerId: principal.userId }] }, "BROWSER_WORKER_UNAVAILABLE"],
    ["browser epoch changed", AUXILIARY, { affinity: { version: 3, ownerId: principal.userId, runtimeId: AUXILIARY, browserEpoch: PRIOR_EPOCH } }, "BROWSER_SESSION_STALE"],
  ] as const)("sends nothing to either fixture socket when %s", async (_label, runtimeId, trusted, code) => {
    const fixture = await relayFixture();
    try {
      await expect(fixture.begin(runtimeId, trusted)).resolves.toEqual({ kind: "denied", code });
      expect(fixture.primary.send).not.toHaveBeenCalled();
      expect(fixture.auxiliary.send).not.toHaveBeenCalled();
    } finally {
      await fixture.finish();
    }
  });
});

async function callBrowserRouter(
  session: object,
  body: Record<string, unknown>,
  name: string,
  args: Record<string, unknown>,
): Promise<Response | null> {
  const router = session as unknown as {
    tryRelayBrowserTool(
      request: Request,
      body: unknown,
      principal: {
        subject: string;
        scopes: string[];
        ownerScope: string;
        userId: string;
      },
      invocation: {
        id: string | number | null;
        name: string;
        arguments: Record<string, unknown>;
      },
    ): Promise<Response | null>;
  };
  return router.tryRelayBrowserTool(
    new Request("https://edge.example/mcp", { method: "POST" }),
    body,
    {
      subject: "user:test",
      scopes: ["workspaces:read"],
      ownerScope: "owner",
      userId: USER_ID,
    },
    { id: 1, name, arguments: args },
  );
}

async function errorText(response: Response | null): Promise<string> {
  expect(response).not.toBeNull();
  const payload = await response!.json() as {
    result?: { content?: Array<{ type?: string; text?: string }> };
  };
  return payload.result?.content?.[0]?.text ?? "";
}

const USER_ID = "usr_11111111-1111-4111-8111-111111111111";
const DEVICE_ID = "dev_22222222-2222-4222-8222-222222222222";
const RUNTIME_ID = "rt_33333333-3333-4333-8333-333333333333";
const OLD_EPOCH = "44444444-4444-4444-8444-444444444444";
const NEW_EPOCH = "55555555-5555-4555-8555-555555555555";

describe("McpSession receipt writer retirement", () => {
  beforeAll(async () => {
    await import("../src/control-plane/account-store.js");
    await import("../src/mcp-session.js");
  }, 60_000);
  it("reads an encrypted Oracle fixture through the Worker and cold primary session without forwarding the bearer", async () => {
    const { EdgeAccountStore } = await import("../src/control-plane/account-store.js");
    const { createHash, generateKeyPairSync } = await import("node:crypto");
    const { formatWithOptions } = await import("node:util");
    const { InMemoryMutationReceiptStore, receiveReceiptSnapshot, sealReceiptSnapshotPage } = await import("@vs-code-gpt/shared");
    const { createOraclePrivateReceiptReader } = await import("../../oracle-release-orchestrator/src/oracle-private-receipt-reader.js");
    const { default: worker } = await import("../src/index.js");
    const { RECEIPT_READER_PATH } = await import("../src/control-plane/receipt-reader.js");
    const { EXPECTED_MCP_CONTRACT_REVISION } = await import("../src/contract-compatibility.js");
    const { INTERNAL_RECEIPT_FENCE_PROBE_TOOL, INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL } = await import("@mcp-access-stack/edge-protocol/receipt-fence");
    const storage = new MemoryStorage();
    // Seed an existing hold only in this in-memory fixture.
    storage.set("account:receipt-admission-enrolled:v1", true);
    storage.set("runtime:primary-id:v1", RUNTIME_ID);
    const store = new EdgeAccountStore(storage);
    const owner = await store.createSingleUserIdentity("Fixture", { id: USER_ID });
    const canonicalRepository = "ifael/mcp-access-stack";
    const repository = await store.createRepository(owner.id, "mcp-access-stack", ["https://github.com/" + canonicalRepository]);
    const material = await store.adoptPrimaryMaterialization(owner.id, RUNTIME_ID, repository.id, "/srv/fixture");
    const inventory = await store.readReceiptFenceInventory(owner.id, repository.id);
    if (!inventory) throw Error("missing fixture inventory");
    expect(inventory.materializations).toEqual([material]);
    expect(await store.acquireReceiptAdmission(owner.id, repository.id, OLD_EPOCH, inventory.revision)).toBe(true);
    const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
    const syntheticReceipts = new InMemoryMutationReceiptStore();
    const privateFixtureMarker = "fixture-only target";
    const files: Array<{ name: string; content: Buffer }> = [];
    // The page limit is 1,000 entries; the last receipt forces a nonempty second page.
    for (let i = 0; i < 1001; i++) {
      const idempotencyKey = "fixture-key-" + i;
      const { receipt } = await syntheticReceipts.reserve({ workspaceId: material.workspaceId, operation: "git_commit",
        idempotencyKey, canonicalArgumentsDigest: hash("fixture arguments"), targetResource: privateFixtureMarker });
      files.push({ name: hash(idempotencyKey) + ".json", content: Buffer.from(JSON.stringify(receipt)) });
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    const namespace = hash("fixture namespace");
    const digest = hash(JSON.stringify([namespace, files.map(file => file.name + ":" + hash(file.content))]));
    const fixtureSnapshot = { layout: "external" as const, namespace, digest, files };
    const source = { materializationId: material.id, digest };
    const base = { repositoryId: repository.id, operationId: OLD_EPOCH, inventoryRevision: inventory.revision };
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
    const recipient = publicKey.export({ type: "spki", format: "der" });
    const recipientKey = recipient.toString("base64");
    const token = hash("private-reader-fixture");
    const includesPrivateFixtureData = (message: string) => message.includes(token) || message.includes(privateFixtureMarker);
    const env = { MCP_EDGE_ENABLED: "true", MCP_RECEIPT_READER_TOKEN: token, MCP_RECEIPT_READER_BINDING: JSON.stringify({
      ownerUserId: owner.id, ...base, sources: [source], recipientKeySha256: hash(recipient),
      expiresAtMs: Date.now() + 60_000,
    }) };
    let session: Awaited<ReturnType<typeof createSession>>;
    const attachment = { role: "connector", ready: true, protocolVersion: 3, connectionGeneration: 7, contractCompatible: true,
      runtime: { version: 1, connectorInstanceId: OLD_EPOCH, connectionGeneration: 7, processStartedAt: "2026-10-10T12:00:00.000Z",
        catalogContractRevision: EXPECTED_MCP_CONTRACT_REVISION, toolSetRevision: "c".repeat(64), toolCount: 93,
        serverVersion: "1.1.0-test", nodePid: 123, hostPid: 456 } };
    const seen: string[] = [];
    const offsets: number[] = [];
    const socket = { readyState: WebSocket.OPEN, deserializeAttachment: () => attachment, send: jest.fn((raw: string) => {
      const envelope = JSON.parse(raw);
      const rpc = JSON.parse(envelope.body);
      seen.push(rpc.params.name);
      expect(envelope.path).toBe("/mcp");
      expect(envelope.headers.authorization).toBeUndefined();
      expect(envelope.headers.accept).toBe("application/json, text/event-stream");
      expect(envelope.headers["content-type"]).toBe("application/json");
      expect(raw.includes(token)).toBe(false);
      let content: unknown;
      switch (rpc.params.name) {
        case "list_workspaces":
          content = { workspaces: [{ id: material.workspaceId, name: "fixture", enabled: true, workspaceKind: "repository",
            permissionProfile: "read", confirmationMode: "never", writesEnabled: false, shellsEnabled: false, allowedShells: [] }] };
          break;
        case INTERNAL_RECEIPT_FENCE_PROBE_TOOL:
          content = { state: "verified", workspaceId: material.workspaceId, canonicalRepository, digest, count: files.length };
          break;
        case INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL: {
          const args = rpc.params.arguments as Parameters<typeof sealReceiptSnapshotPage>[0];
          offsets.push(args.offset);
          content = sealReceiptSnapshotPage(args, owner.id, fixtureSnapshot);
          break;
        }
        default:
          throw Error("unexpected tool in the read-only relay fixture");
      }
      queueMicrotask(() => session.webSocketMessage(socket as never, JSON.stringify({
        type: "http-response", protocolVersion: 3, requestId: envelope.requestId, status: 200,
        body: JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: content } }),
      })));
    }), close: jest.fn() };
    session = await createSession(storage, [socket], env);
    const internals = session as unknown as { getExecutionReadyConnector(): object; ctx: { waitUntil(work: Promise<unknown>): void } };
    internals.getExecutionReadyConnector = () => socket;
    internals.ctx.waitUntil = () => {};
    const deletes = jest.spyOn(storage, "delete");
    const writesBefore = storage.writes.length;
    const endpoint = "https://fixture.workers.dev" + RECEIPT_READER_PATH;
    const isolatedEnv = { ...env, MCP_SESSION: { idFromName: () => ({}), get: () => session } };
    const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe(endpoint);
      expect(request.headers.get("authorization") === "Bearer " + token).toBe(true);
      expect(init?.redirect).toBe("error");
      expect(init?.cache).toBe("no-store");
      const response = await worker.fetch(request, isolatedEnv as never);
      const decodedBody = await response.clone().json();
      expect(includesPrivateFixtureData(JSON.stringify(decodedBody))).toBe(false);
      return response;
    });
    const network = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled in receipt reader fixture"));
    let leakedInConsole = false;
    // Observe only local console calls made by this request path; logging is not required for success.
    const localLogs = (["debug", "info", "log", "warn", "error"] as const).map(level =>
      jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        leakedInConsole ||= includesPrivateFixtureData(formatWithOptions({ depth: null }, args[0], ...args.slice(1)));
      }));
    try {
      const reader = createOraclePrivateReceiptReader({ endpoint, token: async () => token, fetchImpl });
      expect(await reader.inspectHold({ ...base, sources: [source] })).toMatchObject({ phase: "held", inventory });
      expect(await reader.verifySources({ ...base, sources: [source] })).toEqual([{ ...source, inventoryRevision: inventory.revision, count: 1001 }]);
      const snapshot = await receiveReceiptSnapshot({ ...base, ...source, layout: "external", recipientKey,
        workspaceId: material.workspaceId, materializationPath: material.path, canonicalRepository }, owner.id, privateKey,
        ({ workspaceId: _w, materializationPath: _p, canonicalRepository: _c, ...input }) => reader.readPage(input));
      expect(snapshot).toMatchObject({ layout: "external", workspaceId: material.workspaceId, namespace, digest });
      expect(snapshot.files).toHaveLength(1001);
      expect(snapshot.files.map(file => file.name)).toEqual(files.map(file => file.name));
      expect(snapshot.files.every((file, i) => file.content.equals(files[i]!.content))).toBe(true);
      expect(offsets).toEqual([0, 1000]);
      expect(seen).toEqual(["list_workspaces", INTERNAL_RECEIPT_FENCE_PROBE_TOOL,
        INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL, INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL]);
      expect(fetchImpl).toHaveBeenCalledTimes(4);
      expect(network).not.toHaveBeenCalled();
      const sensitive = (key: string) => /^account:(receipt-|materialization:|repository(?:-materializations)?:)/u.test(key);
      expect(storage.writes.slice(writesBefore).filter(sensitive)).toEqual([]);
      expect(deletes.mock.calls.map(([key]) => key).filter(sensitive)).toEqual([]);
      expect(await store.inspectReceiptAdmission(owner.id, repository.id, OLD_EPOCH, inventory.revision)).toEqual({ phase: "held", inventory });
      expect(leakedInConsole).toBe(false);
    } finally {
      for (const spy of localLogs) spy.mockRestore();
      network.mockRestore();
      deletes.mockRestore();
    }
  }, 30_000);
  it("does not accumulate receipt tickets in unenrolled normal operation", async () => {
    const storage = new MemoryStorage();
    const session = await createSession(storage);
    const internals = session as unknown as {
      relayAuthenticatedRequestTo(request: Request,body:string,principal:unknown,socket:object,version:number):Promise<Response>;
      ctx:{waitUntil(work:Promise<unknown>):void};
    };
    internals.ctx.waitUntil=()=>{};
    const socket={
      readyState:WebSocket.OPEN,
      deserializeAttachment:()=>({role:"companion",ready:true,protocolVersion:1,userId:USER_ID,deviceId:DEVICE_ID,platform:"windows"}),
      send:jest.fn((raw:string)=>{
        const envelope=JSON.parse(raw);
        if(envelope.type==="http-request") queueMicrotask(()=>session.webSocketMessage(socket as never,JSON.stringify({
          type:"http-response",protocolVersion:1,requestId:envelope.requestId,status:503,body:"{}",
        })));
      }),
    };
    const principal={subject:"user:fixture",scopes:["workspaces:read"],ownerScope:"owner",userId:USER_ID};
    for(let i=0;i<260;i++) expect((await internals.relayAuthenticatedRequestTo(
      new Request("https://edge.example/mcp",{method:"POST"}),JSON.stringify(toolCall("git_commit_paths",{workspaceId:"fixture"})),
      principal,socket,1)).status).toBe(503);
    expect(socket.send).toHaveBeenCalledTimes(260);
    expect(await storage.get("account:receipt-dispatches:v1")).toBeUndefined();
  });
  it.each([1, 3] as const)("protocol %i blocks before send and reconciles only the original late reply", async (version) => {
    const { EdgeAccountStore } = await import("../src/control-plane/account-store.js");
    const storage = new MemoryStorage();
    storage.set("account:receipt-admission-enrolled:v1", true);
    const store = new EdgeAccountStore(storage);
    const owner = await store.createSingleUserIdentity("Fixture", { id: USER_ID });
    const repository = await store.createRepository(owner.id, "mcp-access-stack", ["https://github.com/iFael/mcp-access-stack"]);
    await store.adoptPrimaryMaterialization(owner.id, RUNTIME_ID, repository.id, "/srv/mcp-access-stack");
    const device = await store.registerDevice(owner.id, { displayName: "Fixture", platform: "windows" });
    const material = await store.upsertMaterialization(owner.id, device.id, {
      repositoryId: repository.id, workspaceId: "fixture-windows", path: "C:/fixture", platform: "windows",
    });
    const inventory = await store.readReceiptFenceInventory(owner.id, repository.id);
    if (!inventory) throw new Error("missing fixture inventory");
    const session = await createSession(storage);
    const internals = session as unknown as {
      ctx: { waitUntil: (work: Promise<unknown>) => void };
      relayAuthenticatedRequestTo(request: Request, body: string, principal: unknown, socket: object, version: number): Promise<Response>;
    };
    const waited: Promise<unknown>[] = [];
    internals.ctx.waitUntil = work => { waited.push(work); };
    let sent: (value: { requestId: string }) => void = () => {};
    let attachment: Record<string, unknown> = version === 1
      ? { role: "companion", ready: true, protocolVersion: version, userId: owner.id, deviceId: device.id, platform: "windows" }
      : { role: "connector", ready: true, protocolVersion: version };
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => attachment,
      serializeAttachment: (next: Record<string, unknown>) => { attachment = next; },
      send: jest.fn((raw: string) => { const message = JSON.parse(raw); if (message.type === "http-request") sent(message); }),
      close: jest.fn(),
    };
    const principal = { subject: "user:fixture", scopes: ["workspaces:read"], ownerScope: "owner", userId: owner.id };
    const args = [owner.id, repository.id, OLD_EPOCH, inventory.revision] as const;
    const call = (signal?: AbortSignal) => internals.relayAuthenticatedRequestTo(
      new Request("https://edge.example/mcp", { method: "POST", ...(signal ? { signal } : {}) }),
      JSON.stringify(toolCall("git_commit_paths", { workspaceId: material.workspaceId })), principal, socket, version);
    const firstSent = new Promise<{ requestId: string }>(resolve => { sent = resolve; });
    const first = call();
    const relay = await firstSent;
    expect(await store.acquireReceiptAdmission(...args)).toBe(false);
    session.webSocketMessage(socket as never, JSON.stringify({ type: "http-response", protocolVersion: version, requestId: relay.requestId,
      status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: {} } }) }));
    expect((await first).status).toBe(200);
    await Promise.all(waited);
    expect(await store.acquireReceiptAdmission(...args)).toBe(true);
    expect(await errorText(await call())).toMatch(/^SOURCE_CONTROL_RECONCILIATION_REQUIRED:/u);
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(await store.cancelReceiptAdmission(...args)).toBe(true);
    const controller = new AbortController();
    const secondSent = new Promise<{ requestId: string }>(resolve => { sent = resolve; });
    const second = call(controller.signal);
    const cancelled = await secondSent;
    controller.abort();
    expect((await second).status).toBe(499);
    const resumed = new EdgeAccountStore(storage);
    const newArgs = [owner.id, repository.id, NEW_EPOCH, inventory.revision] as const;
    expect(await resumed.acquireReceiptAdmission(...newArgs)).toBe(false);
    const recovered = await createSession(storage);
    (recovered as unknown as typeof internals).ctx.waitUntil = work => { waited.push(work); };
    const otherSocket = { ...socket, deserializeAttachment: () => ({ ...attachment, receiptConnectionId: NEW_EPOCH }) };
    const respond = (target: typeof socket, id: number, status = 200) => recovered.webSocketMessage(target as never,
      JSON.stringify({ type: "http-response", protocolVersion: version, requestId: cancelled.requestId, status,
        body: JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: {} } }) }));
    respond(otherSocket, 1);
    respond(socket, 2);
    respond(socket, 1, 504);
    await Promise.all(waited);
    await Promise.all(waited);
    expect(await resumed.acquireReceiptAdmission(...newArgs)).toBe(false);
    respond(socket, 1);
    await Promise.all(waited);
    await Promise.all(waited);
    expect(await resumed.acquireReceiptAdmission(...newArgs)).toBe(true);
    expect(socket.send.mock.calls.map(([raw]) => {
      const message = JSON.parse(raw);
      return [message.type, message.requestId];
    })).toEqual([["http-request", relay.requestId], ["http-request", cancelled.requestId], ["http-cancel", cancelled.requestId]]);
  });
});

describe("McpSession workspace governance catalog transition", () => {
  it("reads local governance only under the active build and refuses an in-flight rollback", async () => {
    const { EXPECTED_MCP_CONTRACT_REVISION } = await import("../src/contract-compatibility.js");
    const ownerRepo = "repo_" + OLD_EPOCH;
    const projectRepo = "repo_" + NEW_EPOCH;
    const workspaceId = "project";
    const oldCatalog = { catalogMetadata: { contractRevision: "1".repeat(64) } };
    const newCatalog = { catalogMetadata: { contractRevision: EXPECTED_MCP_CONTRACT_REVISION } };
    const owner = { subject: "user:fixture", scopes: ["workspaces:read"], ownerScope: "owner", userId: USER_ID };
    const session = await createSession(new MemoryStorage());
    const runtime = session as unknown as {
      appendCentralMemoryOnWorkspaceContext(request: Request, body: unknown, principal: unknown, response: Response, catalog: unknown): Promise<Response>;
      workspaceMemoryReads: { needsRead(user: string, chat: string, workspace: string): boolean; invalidateAll(): void };
    };
    const activate = (catalog: typeof oldCatalog) => Object.assign(session, {
      activeMcpCatalog: catalog,
      contractRolloutState: { version: 1, activeContractRevision: catalog.catalogMetadata.contractRevision },
    });
    const rule = (repositoryId: string, id: string, content: string) => ({
      repositoryId, recordId: "governance:" + id, title: id, kind: "decision",
      status: "active", confidence: "user_reported", revision: 1, content,
    });
    const ownerRules = ["principles", "policy:security", "rule:runtime"].map(id =>
      rule(ownerRepo, id, "x".repeat(2500) + " END-OWNER-" + id));
    const projectRules = [rule(projectRepo, "rule:branch", "y".repeat(7800) + " END-PROJECT")];
    const structured = (data: unknown) => Response.json({ result: {
      content: [{ type: "text", text: "context" }], structuredContent: data,
    } });
    let rollbackDuringRead = false;
    const relay = jest.fn(async (_request: unknown, body: string) => {
      const args = JSON.parse(body).params.arguments;
      if (args.query === "governance:") {
        return structured({ repositoryId: args.repositoryId, legacyStatus: "active",
          records: args.repositoryId === ownerRepo ? ownerRules : projectRules });
      }
      if (rollbackDuringRead) activate(oldCatalog);
      return structured({ repositoryId: projectRepo, records: [] });
    });
    Object.assign(session, {
      accountStore: {
        listRepositories: async () => [
          { role: "owner", repository: { id: ownerRepo, normalizedName: "mcp-access-stack" } },
          { role: "owner", repository: { id: projectRepo, normalizedName: "project" } },
        ],
        listMaterializations: async (userId: string, id: string) => userId === USER_ID && id === projectRepo
          ? [{ repositoryId: projectRepo, userId: USER_ID, workspaceId }] : [],
        getRepositoryForUser: async () => ({ role: "owner" }),
      },
      getPreferredExecutionReadyConnector: () => null,
      relayAuthenticatedRequest: relay,
    });
    const call = async (catalog: typeof oldCatalog, chat: string) => {
      const body = { ...toolCall("get_workspace_context", { workspaceId }),
        params: { name: "get_workspace_context", arguments: { workspaceId }, _meta: { sessionId: chat } } };
      const result = await runtime.appendCentralMemoryOnWorkspaceContext(
        new Request("https://edge.example/mcp", { method: "POST" }), body, owner, structured({ workspaceId }), catalog);
      return (await result.json() as { result: { structuredContent: { operationalBriefing: string } } })
        .result.structuredContent.operationalBriefing;
    };
    activate(oldCatalog);
    const legacy = await call(oldCatalog, "old");
    expect(legacy).toContain("END-OWNER-rule:runtime");
    expect(legacy.length).toBeLessThanOrEqual(10_000);
    expect(legacy).not.toContain("END-PROJECT");
    expect(relay).toHaveBeenCalledTimes(2);
    expect(runtime.workspaceMemoryReads.needsRead(USER_ID, "old", workspaceId)).toBe(false);
    activate(newCatalog);
    runtime.workspaceMemoryReads.invalidateAll();
    const expanded = await call(newCatalog, "new");
    expect(expanded).toContain("END-PROJECT");
    expect(expanded.length).toBeGreaterThan(10_000);
    expect(expanded.length).toBeLessThanOrEqual(18_000);
    expect(relay).toHaveBeenCalledTimes(5);
    expect(runtime.workspaceMemoryReads.needsRead(USER_ID, "new", workspaceId)).toBe(false);
    rollbackDuringRead = true;
    const stale = await call(newCatalog, "stale");
    expect(stale).toContain("catalog changed");
    expect(stale).not.toContain("END-PROJECT");
    expect(runtime.workspaceMemoryReads.needsRead(USER_ID, "stale", workspaceId)).toBe(true);
    const restored = await call(oldCatalog, "restored");
    expect(restored.length).toBeLessThanOrEqual(10_000);
    expect(restored).not.toContain("END-PROJECT");
  });
});

describe("McpSession Oracle receipt rehearsal approval", () => {
  it("relays only for the authenticated canonical Oracle materialization", async () => {
    const workspaceId = "mcp-access-stack-local-e3b4a051";
    const repositoryId = "repo_" + OLD_EPOCH;
    const materializationId = "mat_" + NEW_EPOCH;
    const owner = { subject: "user:fixture", scopes: ["workspaces:read"], ownerScope: "owner", userId: USER_ID };
    const args = { workspaceId, action: "authorize_receipt_rehearsal", operationId: NEW_EPOCH,
      ownerId: USER_ID, repositoryId, materializationId };
    const repository = { ownerUserId: USER_ID, remoteUrls: ["https://github.com/iFael/mcp-access-stack.git"] };
    const material = { id: materializationId, repositoryId, userId: USER_ID, workspaceId: "mcp-access-stack",
      platform: "linux", path: "/srv/mcp-access-stack" };
    const accountStore = {
      getRepositoryForUser: jest.fn(async () => ({ role: "owner", repository })),
      listMaterializations: jest.fn(async () => [material]),
    };
    const relay = jest.fn(async (..._args: unknown[]) => Response.json({ result: { structuredContent: { status: "authorized" } } }));
    const session = await createSession(new MemoryStorage());
    Object.assign(session, {
      accountStore,
      ensurePrimaryWorkspaceIds: async () => new Set<string>(),
      getCompanionRouteCandidates: () => [{
        target: { webSocket: {}, attachment: { platform: "windows" } },
        deviceId: DEVICE_ID, workspaceIds: [workspaceId],
      }],
      relayAuthenticatedRequestTo: relay,
    });
    const router = session as unknown as {
      tryRelayCompanionMcpRequest(request: Request, body: unknown, principal: unknown): Promise<Response | null>;
    };
    const call = (input: Record<string, unknown>) => router.tryRelayCompanionMcpRequest(
      new Request("https://edge.example/mcp", { method: "POST" }), toolCall("remote_host_enrollment", input), owner,
    );
    expect(await errorText(await call({ ...args, ownerId: "usr_" + NEW_EPOCH }))).toContain("PERMISSION_DENIED");
    expect(await errorText(await call({ ...args, materializationId: "mat_" + OLD_EPOCH }))).toContain("PERMISSION_DENIED");
    accountStore.listMaterializations.mockResolvedValueOnce([material, { ...material, id: "mat_" + OLD_EPOCH }]);
    expect(await errorText(await call(args))).toContain("PERMISSION_DENIED");
    expect(relay).not.toHaveBeenCalled();
    expect((await call(args))?.status).toBe(200);
    expect(relay).toHaveBeenCalledTimes(1);
    for (const action of ["authorize_receipt_reconciliation", "inspect_receipt_reconciliation"]) {
      expect(await errorText(await call({ ...args, action, ownerId: "usr_" + NEW_EPOCH }))).toContain("PERMISSION_DENIED");
      expect(await errorText(await call({ ...args, action, materializationId: "mat_" + OLD_EPOCH }))).toContain("PERMISSION_DENIED");
      expect((await call({ ...args, action }))?.status).toBe(200);
    }
    expect(relay).toHaveBeenCalledTimes(3);
    const maintenancePlan = { expectedCurrentSha: "1".repeat(40), sourceCommitSha: "2".repeat(40),
      artifactSha256: "a".repeat(64), expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 600, pauseChannel: true };
    for (const action of ["inspect_runtime_maintenance_approval", "authorize_runtime_maintenance"]) {
      expect(await errorText(await call({ ...args, action, maintenancePlan, ownerId: "usr_" + NEW_EPOCH }))).toContain("PERMISSION_DENIED");
      expect(await errorText(await call({ ...args, action, maintenancePlan, materializationId: "mat_" + OLD_EPOCH }))).toContain("PERMISSION_DENIED");
      expect((await call({ ...args, action, maintenancePlan }))?.status).toBe(200);
    }
    expect(relay).toHaveBeenCalledTimes(5);
  });
});

describe("McpSession legacy receipt origin routing", () => {
  it("binds the private probe to the owner device and returns only the sanitized observation", async () => {
    const { createHash } = await import("node:crypto");
    const { EdgeAccountStore } = await import("../src/control-plane/account-store.js");
    const { CloudAuditStore } = await import("../src/control-plane/cloud-audit-store.js");
    const { COMPANION_INTERNAL_RECEIPT_ORIGIN_TOOL, COMPANION_RECEIPT_ORIGIN_SCOPE } = await import("@mcp-access-stack/edge-protocol/receipt-origin");
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const owner = await accounts.createSingleUserIdentity("Origin owner");
    const device = await accounts.registerDevice(owner.id, { displayName: "PC", platform: "windows" });
    const repository = await accounts.createRepository(owner.id, "fixture", ["https://github.com/fixture/fixture.git"]);
    const workspaceId = "fixture-current";
    await accounts.upsertMaterialization(owner.id, device.id, {
      repositoryId: repository.id, workspaceId, path: "C:/fixture", platform: "windows",
    });
    const target = "github:fixture/fixture:pulls:feature->main";
    const digest = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    const probe = {
      state: "candidate",
      workspaceDigest: digest(["receipt-origin-workspace-v1", "fixture-old"]),
      operationTargetDigest: digest(["receipt-origin-operation-target-v1", "githubCreatePullRequest", target]),
      canonicalRepository: "fixture/fixture", repositoryTarget: "matching",
    };
    await new CloudAuditStore(storage).append(owner.id, device.id, {
      type: "companion-audit-batch", protocolVersion: 1, batchId: "fixture-origin", dropped: 0,
      entries: [{ timestamp: new Date().toISOString(), operation: "githubCreatePullRequest",
        workspaceId: "fixture-old", durationMs: 1, status: "allowed",
        sourceControlCapability: "github.pull_request.create", targetResource: target, idempotencyOutcome: "executed" }],
    });
    const socket = {};
    const session = await createSession(storage);
    const relay = jest.fn(async (..._args: unknown[]) => Response.json({ result: { structuredContent: probe } }));
    Object.assign(session, {
      ensurePrimaryWorkspaceIds: async () => new Set<string>(),
      getCompanionRouteCandidates: (userId: string) => userId === owner.id ? [{
        target: { webSocket: socket, attachment: { platform: "windows" } },
        deviceId: device.id, workspaceIds: [workspaceId],
      }] : [],
      relayAuthenticatedRequestTo: relay,
    });
    const router = session as unknown as {
      tryRelayCompanionMcpRequest(request: Request, body: unknown, principal: unknown): Promise<Response>;
    };
    const principal = { subject: "user:fixture", scopes: ["workspaces:read"], ownerScope: "owner", userId: owner.id };
    const call = (args: Record<string, unknown>, identity: unknown = principal) =>
      router.tryRelayCompanionMcpRequest(new Request("https://edge.example/mcp", { method: "POST" }),
        toolCall("git_receipt_origin", args), identity);
    const args = { workspaceId, repositoryId: repository.id };
    const response = await call(args);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0", id: 1, result: {
        content: [{ type: "text", text: JSON.stringify({ status: "verified", reason: "historical_scope_match" }) }],
        structuredContent: { status: "verified", reason: "historical_scope_match" },
      },
    });
    expect(relay).toHaveBeenCalledTimes(1);
    expect(JSON.parse(relay.mock.calls[0]![1] as string).params).toEqual({
      name: COMPANION_INTERNAL_RECEIPT_ORIGIN_TOOL, arguments: { workspaceId },
    });
    expect(relay.mock.calls[0]![2]).toEqual({
      subject: "receipt-origin:" + owner.id, scopes: [COMPANION_RECEIPT_ORIGIN_SCOPE],
      ownerScope: "owner", userId: owner.id,
    });
    expect(relay.mock.calls[0]![3]).toBe(socket);
    expect(await errorText(await call(args, { ...principal, userId: USER_ID }))).toContain("PERMISSION_DENIED");
    expect(await errorText(await call({ ...args, workspaceDigest: probe.workspaceDigest }))).toContain("INVALID_ARGUMENT");
    expect(relay).toHaveBeenCalledTimes(1);
    relay.mockImplementationOnce(async () => {
      await accounts.revokeDevice(owner.id, device.id);
      return Response.json({ result: { structuredContent: probe } });
    });
    const revoked = await call(args);
    expect(await revoked.json()).toMatchObject({ result: { structuredContent: { status: "insufficient", reason: "scope_unresolved" } } });
  });
});

describe("McpSession companion registration isolation", () => {

  it("acknowledges cloud audit only after authenticated storage and never writes to another owner", async () => {
    const { EdgeAccountStore } = await import("../src/control-plane/account-store.js");
    const { CloudAuditStore } = await import("../src/control-plane/cloud-audit-store.js");
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const owner = await accounts.createSingleUserIdentity("Audit owner");
    const outsider = { id: "usr_77777777-7777-4777-8777-777777777777" };
    const device = await accounts.registerDevice(owner.id, { displayName: "PC", platform: "windows" });
    let attachment: Record<string, unknown> = {
      role: "companion", ready: true, protocolVersion: 1, userId: owner.id, deviceId: device.id,
    };
    const sent: string[] = [];
    const socket = {
      readyState: 1,
      send: jest.fn((value: string) => { sent.push(value); }),
      close: jest.fn(),
      serializeAttachment: jest.fn((v: Record<string, unknown>) => { attachment = v; }),
      deserializeAttachment: jest.fn(() => attachment),
    };
    const session = await createSession(storage, [socket]);
    const message = JSON.stringify({
      type: "companion-audit-batch", protocolVersion: 1, batchId: "batch-123", dropped: 0,
      entries: [{
        timestamp: "2026-11-04T20:00:00.000Z",
        operation: "runCommand", workspaceId: "computer", durationMs: 10, status: "allowed",
      }],
    });
    const handler = (raw: string) => (session as unknown as {
      handleCompanionMessage(socket: unknown, message: string, attachment: unknown): Promise<void>;
    }).handleCompanionMessage(socket, raw, attachment);
    await handler(message);
    await handler(message);
    expect(socket.close).not.toHaveBeenCalled();
    expect(sent.map((x) => JSON.parse(x) as { type: string })).toEqual([
      expect.objectContaining({ type: "companion-audit-ack", batchId: "batch-123" }),
      expect.objectContaining({ type: "companion-audit-ack", batchId: "batch-123" }),
    ]);
    expect(await new CloudAuditStore(storage).latest(owner.id)).toHaveLength(1);
    expect(await new CloudAuditStore(storage).latest(outsider.id)).toEqual([]);

    // Revocation remains an identity gate, independent of telemetry availability.
    await accounts.revokeDevice(owner.id, device.id);
    sent.length = 0;
    await handler(message);
    expect(socket.close).toHaveBeenCalledWith(1008, "Device no longer authorized");
    expect(sent).toHaveLength(0);
  });

  it("acknowledges wake events only after durable storage, retries safely and rejects a revoked device", async () => {
    const { EdgeAccountStore } = await import("../src/control-plane/account-store.js");
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const owner = await accounts.createSingleUserIdentity("Wake owner");
    const device = await accounts.registerDevice(owner.id, { displayName: "PC", platform: "windows" });
    const attachment = { role: "companion", ready: true, protocolVersion: 1, userId: owner.id, deviceId: device.id };
    const sent: string[] = [];
    const socket = { readyState: 1, send: jest.fn((value: string) => sent.push(value)), close: jest.fn(),
      deserializeAttachment: jest.fn(() => attachment) };
    const session = await createSession(storage, [socket]);
    const deliveryId = "a".repeat(64);
    const message = JSON.stringify({ type: "companion-wake-event", protocolVersion: 1, deliveryId,
      event: { kind: "task", taskId: "11111111-1111-4111-8111-111111111111", workspaceId: "computer", state: "succeeded" } });
    const handler = (target = session) => (target as unknown as {
      handleCompanionMessage(socket: unknown, message: string, attachment: unknown): Promise<void>;
    }).handleCompanionMessage(socket, message, attachment);
    const original = storage.put.bind(storage);
    const spy = jest.spyOn(storage, "put").mockImplementation(async (key, value) => {
      if (key === "completion-events-v1") throw new Error("storage unavailable");
      return original(key, value);
    });
    await handler();
    expect(sent).toEqual([]);
    spy.mockRestore();
    await handler();
    await handler(await createSession(storage, [socket]));
    expect(sent.map(value => JSON.parse(value))).toEqual([
      { type: "edge-wake-ack", protocolVersion: 1, deliveryId },
      { type: "edge-wake-ack", protocolVersion: 1, deliveryId },
    ]);
    expect(await storage.get<unknown[]>("completion-events-v1")).toHaveLength(1);
    await accounts.revokeDevice(owner.id, device.id);
    await handler();
    expect(socket.close).toHaveBeenCalledWith(1008, "Device no longer authorized");
    expect(sent).toHaveLength(2);
  });

  it("does not disconnect the companion if cloud audit persistence fails", async () => {
    const { EdgeAccountStore } = await import("../src/control-plane/account-store.js");
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const owner = await accounts.createSingleUserIdentity("Cloud outage owner");
    const device = await accounts.registerDevice(owner.id, { displayName: "PC", platform: "windows" });
    const attachment = {
      role: "companion", ready: true, protocolVersion: 1, userId: owner.id, deviceId: device.id,
    };
    const socket = {
      readyState: 1,
      send: jest.fn(),
      close: jest.fn(),
      deserializeAttachment: jest.fn(() => attachment),
    };
    const original = storage.put.bind(storage);
    jest.spyOn(storage, "put").mockImplementation(async (key, value) => {
      if (typeof key === "string" && key.startsWith("cloud-audit:v1:")) throw new Error("cloud down");
      return original(key, value);
    });
    const session = await createSession(storage, [socket]);
    await (session as unknown as {
      handleCompanionMessage(socket: unknown, message: string, attachment: unknown): Promise<void>;
    }).handleCompanionMessage(socket, JSON.stringify({
      type: "companion-audit-batch", protocolVersion: 1, batchId: "failed-batch", dropped: 0,
      entries: [{
        timestamp: "2026-11-04T20:00:00.000Z",
        operation: "readFile", workspaceId: "computer", durationMs: 1, status: "allowed",
      }],
    }), attachment);
    expect(socket.close).not.toHaveBeenCalled();
    expect(socket.send).not.toHaveBeenCalled(); // No ACK: client retries.
  });


  it.each([false, true])("keeps an already registered device ready with stale or unauthorized bindings (hold=%s)", async (held) => {
    const { EdgeAccountStore } = await import("../src/control-plane/account-store.js");
    const { COMPANION_PROTOCOL_VERSION } = await import("@mcp-access-stack/edge-protocol");
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const user = await accounts.createSingleUserIdentity("Device owner");
    const repo = await accounts.createRepository(user.id, "mcp-access-stack", ["https://github.com/iFael/mcp-access-stack"]);
    let currentAttachment: Record<string, unknown> = {
      role: "companion", ready: false, protocolVersion: COMPANION_PROTOCOL_VERSION, userId: user.id,
    };
    const sent: string[] = [];
    const socket = {
      readyState: 1,
      send: jest.fn((value: string) => { sent.push(value); }),
      close: jest.fn(),
      serializeAttachment: jest.fn((value: Record<string, unknown>) => { currentAttachment = value; }),
      deserializeAttachment: jest.fn(() => currentAttachment),
    };
    const session = await createSession(storage, [socket]);
    const workspace = (workspaceId: string) => ({
      workspaceId, name: workspaceId, workspaceKind: "repository", enabled: true,
      permissionProfile: "full-repo-write", confirmationMode: "standard",
      writesEnabled: true, shellsEnabled: true, allowedShells: ["powershell"],
    });
    const message = JSON.stringify({
      type: "companion-ready",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      registration: { displayName: "Local computer", platform: "windows", capabilities: ["files", "terminal"] },
      workspaces: [workspace("good"), workspace("unauthorized"), { ...workspace("computer"), workspaceKind: "aggregate" }],
      materializations: [
        { repositoryId: repo.id, workspaceId: "good", path: "C:/Users/user/good" },
        { repositoryId: repo.id, workspaceId: "removed", path: "C:/Users/user/removed" },
        { repositoryId: "repo_99999999-9999-4999-8999-999999999999", workspaceId: "unauthorized", path: "C:/Users/user/other" },
      ],
    });
    await (session as unknown as {
      handleCompanionMessage(socket: unknown, message: string, attachment: unknown): Promise<void>;
    }).handleCompanionMessage(socket, message, currentAttachment);
    expect(socket.close).not.toHaveBeenCalled();
    expect(currentAttachment).toMatchObject({ role: "companion", ready: true });
    expect((currentAttachment.workspaces as Array<{ workspaceId: string }>).map((w) => w.workspaceId)).toEqual([
      "good", "unauthorized", "computer",
    ]);
    expect(sent.map((value) => JSON.parse(value) as { type: string })).toContainEqual(
      expect.objectContaining({ type: "companion-registered" }),
    );
    const [binding] = await accounts.listMaterializations(user.id, repo.id);
    expect(binding).toBeDefined();
    const nonce = currentAttachment.receiptConnectionId;
    expect(typeof nonce).toBe("string");
    if (held) {
      storage.set("account:receipt-admission-enrolled:v1", true);
      await accounts.adoptPrimaryMaterialization(user.id, RUNTIME_ID, repo.id, "/srv/mcp-access-stack");
    }
    const inventory = await accounts.readReceiptFenceInventory(user.id, repo.id);
    if (held) {
      if (!inventory) throw new Error("missing fixture inventory");
      expect(await accounts.acquireReceiptAdmission(user.id, repo.id, OLD_EPOCH, inventory.revision)).toBe(true);
    }
    const bindingsBefore = await accounts.listMaterializations(user.id, repo.id);
    const materializationWritesBefore = storage.writes.filter(key => key.includes(binding!.id));
    expect(materializationWritesBefore).not.toHaveLength(0);
    const ready = JSON.parse(message);
    ready.registration.deviceId = currentAttachment.deviceId;
    await (session as unknown as {
      handleCompanionMessage(socket: unknown, message: string, attachment: unknown): Promise<void>;
    }).handleCompanionMessage(socket, JSON.stringify(ready), currentAttachment);
    expect(socket.close).not.toHaveBeenCalled();
    expect(currentAttachment.receiptConnectionId).toBe(nonce);
    expect(sent.map(value => JSON.parse(value) as { type: string }).filter(value => value.type === "companion-registered")).toHaveLength(2);
    if (held) {
      expect(storage.writes.filter(key => key.includes(binding!.id))).toEqual(materializationWritesBefore);
      expect(await accounts.listMaterializations(user.id, repo.id)).toEqual(bindingsBefore);
      expect(await accounts.inspectReceiptAdmission(user.id, repo.id, OLD_EPOCH, inventory!.revision)).toEqual({ phase: "held", inventory });
    }
  });
});

describe("McpSession read-only contract inspection", () => {
  it("never writes storage on a cold-start with an existing active contract", async () => {
    const { MCP_CONTRACT_ROLLOUT_STORAGE_KEY } = await import("../src/contract-compatibility.js");
    const storage = new MemoryStorage();
    const state = { version: 1, activeContractRevision: "a".repeat(64) };
    storage.set(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, state);
    const session = await createSession(storage);
    await session.getStatus();
    expect(storage.writes).toEqual([]);
    const inspection = JSON.parse(await (session as unknown as {
      inspectContractRollout(): Promise<string>;
    }).inspectContractRollout()) as { status: number; body: Record<string, unknown> };
    expect(inspection).toMatchObject({
      status: 200,
      body: { activeContractRevision: state.activeContractRevision, candidateConnectorReady: false },
    });
    expect(storage.writes).toEqual([]);
    expect(await storage.get(MCP_CONTRACT_ROLLOUT_STORAGE_KEY)).toEqual(state);
  });

  it("preserves a beta.84 candidate, historic active catalog, and unrelated KV across cold-start inspection", async () => {
    const { MCP_CONTRACT_ROLLOUT_STORAGE_KEY: key, EXPECTED_MCP_CONTRACT_REVISION: next } =
      await import("../src/contract-compatibility.js");
    const { readMcpCatalogSnapshot } = await import("../src/control-plane/active-catalog.js");
    const active = "39889807df9cb6f09fdb51a1940fce4783de302c1fd161f0429061a9a27e264c";
    const candidate = "a35a966fee8333618c3018e2b621196a64860dc3d6d578a6d4173d09ee984e59";
    expect(next).not.toBe(candidate);
    const state = {
      version: 1 as const, activeContractRevision: active, candidateContractRevision: candidate,
      preparedAt: "2026-10-08T03:27:40.414Z", previousContractRevision: "f".repeat(64),
    };
    const storage = new MemoryStorage();
    storage.set(key, state);
    storage.set(`edge:mcp-catalog:v1:${active}:header`, {
      version: 1, contractRevision: active, chunkCount: 1, toolCount: 1,
      catalogMetadata: { contractRevision: active, toolCount: 1 },
      serverIdentity: { name: "legacy-catalog", version: "beta" },
    });
    storage.set(`edge:mcp-catalog:v1:${active}:chunk:0`, [{ name: "legacy_tool" }]);
    storage.set("edge:account-store:legacy", { privateData: "not-for-inspection" });
    const originalCatalog = await readMcpCatalogSnapshot(storage, active);
    const session = await createSession(storage);
    const inspection = JSON.parse(await session.inspectContractRollout()) as {
      status: number; body: Record<string, unknown>;
    };
    expect(inspection).toEqual({
      status: 200,
      body: {
        activeContractRevision: active, candidateContractRevision: candidate,
        candidateConnectorReady: false, preparedAt: state.preparedAt,
      },
    });
    expect(JSON.stringify(inspection)).not.toContain("not-for-inspection");
    expect(JSON.stringify(inspection)).not.toContain("legacy_tool");
    expect((await session.getStatus()).activeContractRevision).toBe(active);
    expect(JSON.parse(await session.prepareContractRollout({
      expectedActiveContractRevision: active, expectedCandidateContractRevision: next,
    }))).toMatchObject({ status: 409, body: { error: "candidate_contract_mismatch" } });
    expect(JSON.parse(await session.bootstrapContractRollout({
      expectedState: "absent", expectedActiveContractRevision: next,
    }))).toMatchObject({ status: 409 });
    expect(await storage.get(key)).toEqual(state);
    expect(await readMcpCatalogSnapshot(storage, active)).toEqual(originalCatalog);
    expect(storage.writes).toEqual([]);
  });

  it("fails closed without repairing missing or damaged beta.83 snapshots under the beta.84 candidate", async () => {
    const { MCP_CONTRACT_ROLLOUT_STORAGE_KEY: key } =
      await import("../src/contract-compatibility.js");
    const { readMcpCatalogSnapshot } = await import("../src/control-plane/active-catalog.js");
    const active = "39889807df9cb6f09fdb51a1940fce4783de302c1fd161f0429061a9a27e264c";
    const candidate = "a35a966fee8333618c3018e2b621196a64860dc3d6d578a6d4173d09ee984e59";
    const state = {
      version: 1 as const, activeContractRevision: active, candidateContractRevision: candidate,
      preparedAt: "2026-10-08T03:27:40.414Z",
    };
    const header = {
      version: 1, contractRevision: active, chunkCount: 1, toolCount: 1,
      catalogMetadata: { contractRevision: active, toolCount: 1 },
      serverIdentity: { name: "mcp-edge-gateway", version: "1.1.0-beta.83" },
    };
    for (const snapshot of [
      {}, // No historical snapshot at all.
      { header }, // Incomplete: required tool chunk missing.
      { header: { ...header, contractRevision: candidate }, chunk: [{ name: "legacy" }] },
      { header: { ...header, toolCount: 2 }, chunk: [{ name: "legacy" }] },
    ]) {
      const storage = new MemoryStorage();
      storage.set(key, state);
      storage.set("edge:unrelated:keep", { marker: "intact" });
      if ("header" in snapshot) storage.set("edge:mcp-catalog:v1:" + active + ":header", snapshot.header);
      if ("chunk" in snapshot) storage.set("edge:mcp-catalog:v1:" + active + ":chunk:0", snapshot.chunk);
      expect(await readMcpCatalogSnapshot(storage, active)).toBeNull();
      const session = await createSession(storage);
      const inspection = JSON.parse(await session.inspectContractRollout()) as {
        status: number; body: Record<string, unknown>;
      };
      expect(inspection).toEqual({
        status: 200,
        body: {
          activeContractRevision: active,
          candidateContractRevision: candidate,
          candidateConnectorReady: false,
          preparedAt: state.preparedAt,
        },
      });
      expect((await session.getStatus()).controlPlaneReady).toBe(false);
      expect(await storage.get(key)).toEqual(state);
      expect(await storage.get("edge:unrelated:keep")).toEqual({ marker: "intact" });
      expect(storage.writes).toEqual([]);
    }
  });

  it("re-reads a legacy rollout after an external change without repairing it", async () => {
    const { MCP_CONTRACT_ROLLOUT_STORAGE_KEY: key } =
      await import("../src/contract-compatibility.js");
    const storage = new MemoryStorage();
    const active = "1".repeat(64);
    storage.set(key, { version: 1, activeContractRevision: active });
    const session = await createSession(storage);
    const candidate = "2".repeat(64);
    storage.set(key, { version: 1, activeContractRevision: active, candidateContractRevision: candidate });
    expect(JSON.parse(await session.inspectContractRollout())).toEqual({
      status: 200, body: {
        activeContractRevision: active, candidateContractRevision: candidate,
        candidateConnectorReady: false,
      },
    });
    expect(storage.writes).toEqual([]);
  });

  it("fails closed on absent and malformed persisted state without any writes", async () => {
    const { MCP_CONTRACT_ROLLOUT_STORAGE_KEY } = await import("../src/contract-compatibility.js");
    for (const invalid of [undefined, { version: 1, activeContractRevision: "not-a-revision" }]) {
      const storage = new MemoryStorage();
      if (invalid !== undefined) storage.set(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, invalid);
      const session = await createSession(storage);
      const health = await session.getStatus();
      expect(health.controlPlaneReady).toBe(false);
      expect(health.executionPlaneReady).toBe(false);
      const inspection = JSON.parse(await (session as unknown as {
        inspectContractRollout(): Promise<string>;
      }).inspectContractRollout()) as { status: number; body: Record<string, unknown> };
      expect(inspection).toEqual({ status: 503, body: { error: "contract_rollout_state_unavailable" } });
      expect(storage.writes).toEqual([]);
    }
  });

  it("returns bounded candidate state without disclosing arbitrary fields or mutating storage", async () => {
    const { MCP_CONTRACT_ROLLOUT_STORAGE_KEY } = await import("../src/contract-compatibility.js");
    const storage = new MemoryStorage();
    storage.set(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, {
      version: 1, activeContractRevision: "a".repeat(64),
      candidateContractRevision: "b".repeat(64),
      preparedAt: "2026-10-08T15:00:00.000Z", secret: "never-echo-me",
    });
    const session = await createSession(storage);
    const response = JSON.parse(await (session as unknown as {
      inspectContractRollout(): Promise<string>;
    }).inspectContractRollout()) as { status: number; body: Record<string, unknown> };
    expect(response).toMatchObject({
      status: 200, body: {
        activeContractRevision: "a".repeat(64),
        candidateContractRevision: "b".repeat(64),
        candidateConnectorReady: false,
        preparedAt: "2026-10-08T15:00:00.000Z",
      },
    });
    expect(JSON.stringify(response)).not.toContain("never-echo-me");
    expect(storage.writes).toEqual([]);
  });
});

  it("reports live connector readiness only for an open matching WebSocket", async () => {
    const { EDGE_PROTOCOL_VERSION } = await import("../src/protocol.js");
    const { MCP_CONTRACT_ROLLOUT_STORAGE_KEY } = await import("../src/contract-compatibility.js");
    const storage = new MemoryStorage();
    const candidate = "b".repeat(64);
    storage.set(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, {
      version: 1, activeContractRevision: "a".repeat(64), candidateContractRevision: candidate,
    });
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        role: "connector", ready: true, protocolVersion: EDGE_PROTOCOL_VERSION,
        runtime: {
          version: 1,
          connectorInstanceId: "11111111-1111-4111-8111-111111111111",
          connectionGeneration: 7,
          processStartedAt: "2026-10-10T12:00:00.000Z",
          catalogContractRevision: candidate, toolSetRevision: "c".repeat(64),
          toolCount: 93, serverVersion: "1.1.0-test", nodePid: 123, hostPid: 456,
        },
      }),
    };
    const session = await createSession(storage, [socket]);
    const inspect = async () => JSON.parse(await (session as unknown as {
      inspectContractRollout(): Promise<string>;
    }).inspectContractRollout()) as { status: number; body: { candidateConnectorReady: boolean } };
    expect((await inspect()).body.candidateConnectorReady).toBe(true);
    socket.readyState = WebSocket.CLOSED;
    expect((await inspect()).body.candidateConnectorReady).toBe(false);
    expect(storage.writes).toEqual([]);
  });

  it("returns a bounded error if persisted state becomes unreadable", async () => {
    const { MCP_CONTRACT_ROLLOUT_STORAGE_KEY } = await import("../src/contract-compatibility.js");
    const storage = new MemoryStorage();
    storage.set(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, {
      version: 1, activeContractRevision: "a".repeat(64),
    });
    const session = await createSession(storage);
    storage.get = async () => { throw new Error("sensitive storage failure"); };
    const response = await (session as unknown as {
      inspectContractRollout(): Promise<string>;
    }).inspectContractRollout();
    expect(JSON.parse(response)).toEqual({
      status: 503, body: { error: "contract_rollout_state_unavailable" },
    });
    expect(response).not.toContain("sensitive");
    expect(storage.writes).toEqual([]);
  });


describe("McpSession legacy candidate replacement CAS", () => {
  const active = "39889807df9cb6f09fdb51a1940fce4783de302c1fd161f0429061a9a27e264c";
  const legacy = "a35a966fee8333618c3018e2b621196a64860dc3d6d578a6d4173d09ee984e59";
  const operationId = "99999999-9999-4999-8999-999999999999";
  const invoke = async (session: object, input: unknown) =>
    JSON.parse(await (session as { replaceContractCandidate(input: unknown): Promise<string> })
      .replaceContractCandidate(input)) as { status: number; body: Record<string, unknown> };
  const input = (revision: string) => ({
    operationId,
    expectedActiveContractRevision: active,
    expectedPreviousCandidateContractRevision: legacy,
    expectedCandidateContractRevision: revision,
  });
  const seed = (storage: MemoryStorage) => {
    const state = {
      version: 1 as const, activeContractRevision: active,
      previousContractRevision: "a".repeat(64),
      candidateContractRevision: legacy, preparedAt: "2026-10-08T03:27:40.414Z",
    };
    storage.set("edge:mcp-contract-rollout:v1", state);
    storage.set(`edge:mcp-catalog:v1:${active}:header`, {
      version: 1, contractRevision: active, chunkCount: 1, toolCount: 1,
      catalogMetadata: { contractRevision: active, toolCount: 1 },
      serverIdentity: { name: "legacy", version: "beta.82" },
    });
    storage.set(`edge:mcp-catalog:v1:${active}:chunk:0`, [{ name: "legacy_tool" }]);
    storage.set("edge:unrelated:preserve", { key: "unrelated" });
    return state;
  };

  it("atomically persists a replacement, catalog and audit receipt; exact replay has zero writes", async () => {
    const { EXPECTED_MCP_CONTRACT_REVISION: next, MCP_CONTRACT_ROLLOUT_STORAGE_KEY: key } =
      await import("../src/contract-compatibility.js");
    const { readMcpCatalogSnapshot } = await import("../src/control-plane/active-catalog.js");
    const storage = new MemoryStorage();
    const previous = seed(storage);
    const catalogBefore = await readMcpCatalogSnapshot(storage, active);
    const session = await createSession(storage);
    expect(storage.writes).toEqual([]);
    expect(await invoke(session, input(next))).toMatchObject({
      status: 200, body: {
        status: "replaced", operationId, activeContractRevision: active,
        candidateContractRevision: next, candidateConnectorReady: false,
      },
    });
    const after = await storage.get<typeof previous>(key);
    expect(after).toMatchObject({
      version: 1, activeContractRevision: active,
      previousContractRevision: previous.previousContractRevision,
      candidateContractRevision: next,
    });
    expect(after?.preparedAt).not.toBe(previous.preparedAt);
    expect(await readMcpCatalogSnapshot(storage, active)).toEqual(catalogBefore);
    expect((await readMcpCatalogSnapshot(storage, next))?.catalogMetadata.contractRevision).toBe(next);
    expect(await storage.get("edge:unrelated:preserve")).toEqual({ key: "unrelated" });
    const receiptKey = `edge:mcp-contract-candidate-replacement:v1:${operationId}`;
    expect(await storage.get(receiptKey)).toMatchObject(input(next));
    expect(storage.writes).toContain(key);
    expect(storage.writes).toContain(receiptKey);
    const writes = storage.writes.slice();
    const replay = await createSession(storage);
    expect(await invoke(replay, input(next))).toMatchObject({
      status: 200, body: { status: "already-replaced", operationId },
    });
    expect(storage.writes).toEqual(writes);
    expect((await invoke(replay, { ...input(next), operationId: "88888888-8888-4888-8888-888888888888" })))
      .toMatchObject({ status: 409, body: { error: "candidate_contract_mismatch" } });
    expect(storage.writes).toEqual(writes);
    storage.set(receiptKey, { ...(await storage.get(receiptKey) as object), expectedPreviousCandidateContractRevision: "f".repeat(64) });
    expect(await invoke(replay, input(next))).toEqual({
      status: 409, body: { error: "operation_id_conflict" },
    });
    expect(storage.writes).toEqual(writes);
    storage.set(receiptKey, { ...(await storage.get(receiptKey) as object), expectedPreviousCandidateContractRevision: legacy });
    storage.set(key, previous);
    expect(await invoke(replay, input(next))).toEqual({
      status: 409, body: { error: "replacement_state_changed" },
    });
    expect(storage.writes).toEqual(writes);
  });

  it("rejects malformed input, drifted active/old candidate, conflict and unavailable catalog without writes", async () => {
    const { EXPECTED_MCP_CONTRACT_REVISION: next, MCP_CONTRACT_ROLLOUT_STORAGE_KEY: key } =
      await import("../src/contract-compatibility.js");
    for (const [mutate, expected] of [
      [(s: MemoryStorage) => s.set(key, { version: 1, activeContractRevision: "b".repeat(64), candidateContractRevision: legacy }), "active_contract_mismatch"],
      [(s: MemoryStorage) => s.set(key, { version: 1, activeContractRevision: active, candidateContractRevision: "c".repeat(64) }), "candidate_contract_mismatch"],
      [(s: MemoryStorage) => s.set(key, { version: 1, activeContractRevision: active }), "candidate_contract_mismatch"],
      [(s: MemoryStorage) => s.set(key, { version: 1, activeContractRevision: "broken", candidateContractRevision: legacy }), "contract_rollout_state_unavailable"],
    ] as const) {
      const storage = new MemoryStorage();
      seed(storage);
      mutate(storage);
      const session = await createSession(storage);
      const outcome = await invoke(session, input(next));
      expect(outcome.body.error).toBe(expected);
      expect(storage.writes).toEqual([]);
    }
    const storage = new MemoryStorage();
    const session = await createSession(storage);
    expect(await invoke(session, input(next))).toEqual({
      status: 503, body: { error: "contract_rollout_state_unavailable" },
    });
    expect(storage.writes).toEqual([]);
    const withState = new MemoryStorage();
    withState.set(key, { version: 1, activeContractRevision: active, candidateContractRevision: legacy });
    const noCatalog = await createSession(withState);
    expect(await invoke(noCatalog, input(next))).toEqual({
      status: 503, body: { error: "active_catalog_unavailable" },
    });
    expect(withState.writes).toEqual([]);
    const bad = new MemoryStorage();
    seed(bad);
    const goodSession = await createSession(bad);
    for (const invalid of [
      { ...input(next), operationId: "not-a-uuid" },
      { ...input(next), extra: true },
      { ...input(next), expectedCandidateContractRevision: "d".repeat(64) },
      { ...input(next), expectedPreviousCandidateContractRevision: next },
    ]) {
      const outcome = await invoke(goodSession, invalid);
      expect([400, 409]).toContain(outcome.status);
    }
    expect(bad.writes).toEqual([]);
  });

  it("returns a sanitized 503 for storage failure without reporting success", async () => {
    const { EXPECTED_MCP_CONTRACT_REVISION: next } = await import("../src/contract-compatibility.js");
    const storage = new MemoryStorage();
    seed(storage);
    const session = await createSession(storage);
    storage.transaction = async () => { throw new Error("sensitive internal storage failure"); };
    const outcome = await invoke(session, input(next));
    expect(outcome).toEqual({ status: 503, body: { error: "candidate_replacement_unavailable" } });
    expect(JSON.stringify(outcome)).not.toContain("sensitive");
    expect(storage.writes).toEqual([]);
  });

  it("blocks displacement of a live matching legacy connector", async () => {
    const { EXPECTED_MCP_CONTRACT_REVISION: next } =
      await import("../src/contract-compatibility.js");
    const { EDGE_PROTOCOL_VERSION } = await import("../src/protocol.js");
    const storage = new MemoryStorage();
    seed(storage);
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        role: "connector", ready: true, protocolVersion: EDGE_PROTOCOL_VERSION,
        runtime: {
          version: 1, connectorInstanceId: "11111111-1111-4111-8111-111111111111",
          connectionGeneration: 1, processStartedAt: "2026-10-11T22:00:00Z",
          catalogContractRevision: legacy, toolSetRevision: "b".repeat(64),
          toolCount: 94, serverVersion: "beta.84", nodePid: 1, hostPid: 1,
        },
      }),
    };
    const session = await createSession(storage, [socket]);
    expect(await invoke(session, input(next))).toEqual({
      status: 409, body: { error: "previous_candidate_in_use" },
    });
    expect(storage.writes).toEqual([]);
  });

  it("rejects a legacy candidate that becomes ready during the replacement transaction", async () => {
    const { EXPECTED_MCP_CONTRACT_REVISION: next, MCP_CONTRACT_ROLLOUT_STORAGE_KEY: key } =
      await import("../src/contract-compatibility.js");
    const { EDGE_PROTOCOL_VERSION } = await import("../src/protocol.js");
    const storage = new MemoryStorage();
    const original = seed(storage);
    let connected = false;
    const socket = {
      get readyState() { return connected ? WebSocket.OPEN : WebSocket.CLOSED; },
      deserializeAttachment: () => ({
        role: "connector", ready: true, protocolVersion: EDGE_PROTOCOL_VERSION,
        runtime: {
          version: 1, connectorInstanceId: "11111111-1111-4111-8111-111111111111",
          connectionGeneration: 1, processStartedAt: "2026-10-11T22:00:00Z",
          catalogContractRevision: legacy, toolSetRevision: "b".repeat(64),
          toolCount: 94, serverVersion: "beta.84", nodePid: 1, hostPid: 1,
        },
      }),
    };
    const session = await createSession(storage, [socket]);
    const receiptKey = `edge:mcp-contract-candidate-replacement:v1:${operationId}`;
    const originalGet = storage.get.bind(storage);
    let receiptRead = false;
    storage.get = async <T>(requestedKey: string): Promise<T | undefined> => {
      if (requestedKey === receiptKey) {
        receiptRead = true;
        connected = true;
      }
      return originalGet<T>(requestedKey);
    };

    const outcome = await invoke(session, input(next));
    expect(receiptRead).toBe(true);
    expect(outcome).toEqual({ status: 409, body: { error: "previous_candidate_in_use" } });
    expect(await storage.get<typeof original>(key)).toEqual(original);
    expect(await storage.get(receiptKey)).toBeUndefined();
    expect(storage.writes).toEqual([]);
  });
});

describe("McpSession explicit first-install bootstrap", () => {
  const invoke = async (session: object, input: unknown) =>
    JSON.parse(await (session as { bootstrapContractRollout(input: unknown): Promise<string> })
      .bootstrapContractRollout(input)) as { status: number; body: Record<string, unknown> };

  it("initializes only an empty store with the exact build revision; replay is write-free", async () => {
    const { EXPECTED_MCP_CONTRACT_REVISION: revision, MCP_CONTRACT_ROLLOUT_STORAGE_KEY: key } =
      await import("../src/contract-compatibility.js");
    const { readMcpCatalogSnapshot } = await import("../src/control-plane/active-catalog.js");
    const storage = new MemoryStorage();
    const session = await createSession(storage);
    expect(storage.writes).toEqual([]);
    const input = { expectedState: "absent", expectedActiveContractRevision: revision };
    expect(await invoke(session, input)).toEqual({
      status: 200, body: { status: "bootstrapped", activeContractRevision: revision },
    });
    expect(await storage.get(key)).toEqual({ version: 1, activeContractRevision: revision });
    expect((await readMcpCatalogSnapshot(storage, revision))?.catalogMetadata.contractRevision).toBe(revision);
    const writes = storage.writes.slice();
    expect(writes).toContain(key);
    expect(await invoke(session, input)).toEqual({
      status: 200, body: { status: "already-bootstrapped", activeContractRevision: revision },
    });
    expect(storage.writes).toEqual(writes);
    const restarted = await createSession(storage);
    expect((await invoke(restarted, input)).body.status).toBe("already-bootstrapped");
    expect(storage.writes).toEqual(writes);
  });

  it("rejects malformed input, mismatched CAS and a nonempty or malformed store without writing", async () => {
    const { EXPECTED_MCP_CONTRACT_REVISION: revision, MCP_CONTRACT_ROLLOUT_STORAGE_KEY: key } =
      await import("../src/contract-compatibility.js");
    const base = { expectedState: "absent", expectedActiveContractRevision: revision };
    for (const [existing, input, status] of [
      [undefined, { ...base, unexpected: true }, 400],
      [undefined, { ...base, expectedState: "present" }, 400],
      [undefined, { ...base, expectedActiveContractRevision: "b".repeat(64) }, 409],
      [{ version: 1, activeContractRevision: "a".repeat(64) }, base, 409],
      [{ version: 1, activeContractRevision: revision, candidateContractRevision: "a".repeat(64) }, base, 409],
      [{ version: 1, activeContractRevision: "broken" }, base, 409],
    ] as const) {
      const storage = new MemoryStorage();
      if (existing) storage.set(key, existing);
      const session = await createSession(storage);
      const result = await invoke(session, input);
      expect(result.status).toBe(status);
      expect(storage.writes).toEqual([]);
      expect(await storage.get(key)).toEqual(existing);
    }
  });

  it("rejects an empty rollout with existing runtime evidence rather than claiming a fresh installation", async () => {
    const { EXPECTED_MCP_CONTRACT_REVISION: revision, MCP_CONTRACT_ROLLOUT_STORAGE_KEY: key } =
      await import("../src/contract-compatibility.js");
    const { CONNECTOR_TELEMETRY_STORAGE_KEY } = await import("../src/connector-telemetry.js");
    const storage = new MemoryStorage();
    storage.set(CONNECTOR_TELEMETRY_STORAGE_KEY, { version: 1, readyCount: 1 });
    const session = await createSession(storage);
    const result = await invoke(session, {
      expectedState: "absent", expectedActiveContractRevision: revision,
    });
    expect(result).toEqual({ status: 409, body: { error: "bootstrap_storage_not_empty" } });
    expect(await storage.get(key)).toBeUndefined();
    expect(storage.writes).toEqual([]);
  });
  it("refuses an empty store if a connector or companion is already attached", async () => {
    const { EXPECTED_MCP_CONTRACT_REVISION: revision, MCP_CONTRACT_ROLLOUT_STORAGE_KEY: key } =
      await import("../src/contract-compatibility.js");
    const storage = new MemoryStorage();
    const session = await createSession(storage, [{ readyState: WebSocket.OPEN }]);
    expect(await invoke(session, {
      expectedState: "absent", expectedActiveContractRevision: revision,
    })).toEqual({ status: 409, body: { error: "bootstrap_connections_present" } });
    expect(await storage.get(key)).toBeUndefined();
    expect(storage.writes).toEqual([]);
  });

  it("refuses unrelated historical storage and sanitizes storage inspection failures", async () => {
    const { EXPECTED_MCP_CONTRACT_REVISION: revision, MCP_CONTRACT_ROLLOUT_STORAGE_KEY: key } =
      await import("../src/contract-compatibility.js");
    const args = { expectedState: "absent", expectedActiveContractRevision: revision };
    const storage = new MemoryStorage();
    storage.set("edge:account-store:v1", { private: "do-not-reveal" });
    const session = await createSession(storage);
    expect(await invoke(session, args)).toEqual({
      status: 409, body: { error: "bootstrap_storage_not_empty" },
    });
    expect(await storage.get(key)).toBeUndefined();
    expect(storage.writes).toEqual([]);

    const empty = new MemoryStorage();
    const inaccessible = await createSession(empty);
    empty.list = async () => { throw new Error("secret-read-failure"); };
    const result = await invoke(inaccessible, args);
    expect(result).toEqual({ status: 503, body: { error: "contract_bootstrap_unavailable" } });
    expect(JSON.stringify(result)).not.toContain("secret-read-failure");
    expect(empty.writes).toEqual([]);
  });

});

describe("McpSession explicit contract preparation persistence", () => {
  it("persists an exact candidate and returns an idempotent replay without changing preparedAt", async () => {
    const { EXPECTED_MCP_CONTRACT_REVISION, MCP_CONTRACT_ROLLOUT_STORAGE_KEY } =
      await import("../src/contract-compatibility.js");
    const storage = new MemoryStorage();
    const active = "1".repeat(64);
    storage.set(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, {
      version: 1, activeContractRevision: active,
    });
    const session = await createSession(storage);
    const input = {
      expectedActiveContractRevision: active,
      expectedCandidateContractRevision: EXPECTED_MCP_CONTRACT_REVISION,
    };
    const first = JSON.parse(await session.prepareContractRollout(input)) as {
      status: number; body: { status: string; candidateConnectorReady: boolean };
    };
    expect(first.status).toBe(200);
    expect(first.body.status).toBe("prepared");
    expect(first.body.candidateConnectorReady).toBe(false);

    const persisted = await storage.get<{
      activeContractRevision: string;
      candidateContractRevision: string;
      preparedAt: string;
    }>(MCP_CONTRACT_ROLLOUT_STORAGE_KEY);
    expect(persisted).toMatchObject({
      activeContractRevision: active,
      candidateContractRevision: EXPECTED_MCP_CONTRACT_REVISION,
    });
    expect(persisted?.preparedAt).toBeDefined();

    const writesAfterFirstPrepare = storage.writes.length;
    expect(writesAfterFirstPrepare).toBeGreaterThan(0);
    const again = JSON.parse(await session.prepareContractRollout(input)) as {
      status: number; body: { status: string };
    };
    expect(storage.writes).toHaveLength(writesAfterFirstPrepare);
    expect(again).toMatchObject({ status: 200, body: { status: "already-prepared" } });
    expect(await storage.get(MCP_CONTRACT_ROLLOUT_STORAGE_KEY)).toEqual(persisted);
  });

  it("refuses competing candidates, incorrect CAS and malformed inputs without persistence", async () => {
    const { EXPECTED_MCP_CONTRACT_REVISION, MCP_CONTRACT_ROLLOUT_STORAGE_KEY } =
      await import("../src/contract-compatibility.js");
    const storage = new MemoryStorage();
    const current = {
      version: 1 as const,
      activeContractRevision: "1".repeat(64),
      candidateContractRevision: "2".repeat(64),
    };
    storage.set(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, current);
    const session = await createSession(storage);
    const invalid = await session.prepareContractRollout({
      expectedActiveContractRevision: current.activeContractRevision,
      expectedCandidateContractRevision: EXPECTED_MCP_CONTRACT_REVISION,
      unexpected: true,
    });
    expect(JSON.parse(invalid)).toMatchObject({ status: 400 });
    const conflict = await session.prepareContractRollout({
      expectedActiveContractRevision: current.activeContractRevision,
      expectedCandidateContractRevision: EXPECTED_MCP_CONTRACT_REVISION,
    });
    expect(JSON.parse(conflict)).toMatchObject({
      status: 409,
      body: { error: "candidate_contract_mismatch" },
    });
    expect(await storage.get(MCP_CONTRACT_ROLLOUT_STORAGE_KEY)).toEqual(current);
    expect(storage.writes).toEqual([]);
  });
});

describe("McpSession contract cutover and rollback", () => {
  const old = "1".repeat(64);
  const other = "2".repeat(64);

  async function fixture(legacy = true) {
    const { EXPECTED_MCP_CONTRACT_REVISION: next, MCP_CONTRACT_ROLLOUT_STORAGE_KEY: key } =
      await import("../src/contract-compatibility.js");
    const { persistMcpCatalogSnapshot } = await import("../src/control-plane/active-catalog.js");
    const { EDGE_PROTOCOL_VERSION } = await import("../src/protocol.js");
    const storage = new MemoryStorage();
    storage.set(key, { version: 1, activeContractRevision: old, ...(legacy ? {
      candidateContractRevision: next, preparedAt: "2026-10-10T11:59:00.000Z",
    } : {}) });
    await persistMcpCatalogSnapshot(storage, {
      serverIdentity: { name: "previous", version: "1" },
      catalogMetadata: { contractRevision: old, toolCount: 1 },
      manifest: [{ name: "previous_tool" }],
    });
    function connector(revision: string, generation: number) {
      let attachment: unknown = {
        role: "connector", ready: true, protocolVersion: EDGE_PROTOCOL_VERSION,
        contractCompatible: revision === old,
        runtime: {
          version: 1, connectorInstanceId: "11111111-1111-4111-8111-111111111111",
          connectionGeneration: generation, processStartedAt: "2026-10-10T12:00:00.000Z",
          catalogContractRevision: revision, toolSetRevision: "c".repeat(64),
          toolCount: 1, serverVersion: "1.1.0-test", nodePid: 123, hostPid: 456,
        },
      };
      return {
        readyState: WebSocket.OPEN as number,
        deserializeAttachment: () => attachment,
        serializeAttachment(value: unknown) { attachment = value; },
      };
    }
    const previous = connector(old, 1);
    const candidate = connector(next, 2);
    const sockets = [previous, candidate];
    const session = await createSession(storage, sockets);
    const execution = () => (session as unknown as {
      getExecutionReadyConnector(protocol: number): unknown;
    }).getExecutionReadyConnector(EDGE_PROTOCOL_VERSION);
    const input = { expectedActiveContractRevision: old, expectedCandidateContractRevision: next };
    const promote = async (operationId?: string, expectedCandidateEpoch: string | undefined = epoch) =>
      JSON.parse(await session.promoteContractRollout(operationId ? { ...input, operationId, expectedCandidateEpoch } : input));
    const rollback = async (operationId?: string) => JSON.parse(await session.rollbackContractRollout({
      ...(operationId ? { operationId } : {}),
      expectedActiveContractRevision: next, expectedPreviousContractRevision: old,
    }));
    expect(JSON.parse(await session.prepareContractRollout(input)).status).toBe(200);
    const { createEdgeHealthStatus } = await import("../src/health.js");
    const publicHealth = () => session.getStatus().then(status => createEdgeHealthStatus(true, status).body);
    const epoch = (await publicHealth()).candidateEpoch;
    storage.writes.length = 0;
    return { session, storage, key, next, promote, rollback, execution, previous, candidate, sockets, connector, epoch, publicHealth };
  }

  it("routes only to the active revision across preparation, cutover, rollback and exact replays", async () => {
    const f = await fixture();
    expect(f.execution()).toBe(f.previous);
    expect((await f.promote()).body.status).toBe("promoted");
    expect(f.execution()).toBe(f.candidate);
    expect((await f.promote()).body.status).toBe("already-promoted");
    expect((await f.rollback()).body.status).toBe("rolled-back");
    expect(f.execution()).toBe(f.previous);
    expect((await f.rollback()).body.status).toBe("already-rolled-back");
    expect(f.storage.writes.filter(key => key === f.key)).toEqual([f.key, f.key]);
    expect(await f.storage.get(f.key)).toMatchObject({
      activeContractRevision: old, candidateContractRevision: f.next,
    });
  });

  it("never replaces a newer preparation or accepts a replay with a different predecessor", async () => {
    const f = await fixture();
    const state = { version: 1, activeContractRevision: old, candidateContractRevision: other };
    f.storage.set(f.key, state);
    expect((await f.promote()).body.error).toBe("candidate_contract_mismatch");
    expect(await f.storage.get(f.key)).toEqual(state);
    f.storage.set(f.key, { version: 1, activeContractRevision: f.next, previousContractRevision: other });
    expect((await f.promote()).body.error).toBe("active_contract_mismatch");
    expect((await f.rollback()).body.error).toBe("previous_contract_mismatch");
    f.storage.set(f.key, { ...state, activeContractRevision: f.next, previousContractRevision: old });
    expect((await f.rollback()).body.error).toBe("candidate_contract_mismatch");
    await f.storage.delete(f.key);
    expect((await f.promote()).status).toBe(503);
    expect(f.storage.writes).toEqual([]);
  });

  it("requires both persisted snapshots before promotion, including the rollback target", async () => {
    const f = await fixture();
    await f.storage.delete(`edge:mcp-catalog:v1:${old}:chunk:0`);
    expect((await f.promote()).body.error).toBe("active_catalog_unavailable");
    await f.storage.delete(`edge:mcp-catalog:v1:${f.next}:header`);
    expect((await f.promote()).body.error).toBe("promoted_catalog_snapshot_unavailable");
    expect(f.storage.writes).toEqual([]);
  });

  it("rechecks the connector after catalog I/O in both directions", async () => {
    const f = await fixture();
    const read = f.storage.get.bind(f.storage);
    let onRead = () => { f.candidate.readyState = WebSocket.CLOSED; };
    f.storage.get = async <T>(key: string) => {
      const value = await read<T>(key);
      if (key.endsWith(":chunk:0")) onRead();
      return value;
    };
    expect((await f.promote()).body.error).toBe("candidate_not_ready");
    f.candidate.readyState = WebSocket.OPEN;
    onRead = () => { f.sockets[1] = f.connector(f.next, 3); };
    expect((await f.promote()).body.error).toBe("candidate_not_ready");
    expect(f.storage.writes).toEqual([]);
    onRead = () => {};
    expect((await f.promote()).status).toBe(200);
    onRead = () => { f.previous.readyState = WebSocket.CLOSED; };
    expect((await f.rollback()).body.error).toBe("previous_not_ready");
    expect(f.storage.writes.filter(key => key === f.key)).toEqual([f.key]);
  });

  it("reconciles a lost acknowledgement from durable state without writing twice", async () => {
    const f = await fixture(false);
    const id = "55555555-5555-4555-8555-555555555555";
    const input = { operationId: id, expectedCandidateEpoch: f.epoch,
      expectedActiveContractRevision: old, expectedCandidateContractRevision: f.next };
    const read = async () => JSON.parse(await f.session.promoteContractRollout({ ...input, reconcile: true }));
    expect((await read()).status).toBe(409);
    expect(f.storage.writes).toEqual([]);
    const write = f.storage.put.bind(f.storage);
    f.storage.put = async (key, value) => {
      await write(key, value);
      throw new Error("reply lost");
    };
    expect((await f.promote(id)).status).toBe(503);
    expect(f.execution()).toBe(f.candidate);
    const afterCommit = JSON.stringify(Array.from(await f.storage.list()));
    expect((await read()).body).toMatchObject({ status: "already-promoted", operationId: id });
    expect(JSON.stringify(Array.from(await f.storage.list()))).toBe(afterCommit);
    expect(f.execution()).toBe(f.candidate);
    expect(f.storage.writes.filter(key => key === f.key)).toEqual([f.key]);
  });

  it("fences the cached control plane if neither commit nor readback can be confirmed", async () => {
    const f = await fixture();
    const original = f.storage.get;
    const routes = f.session as unknown as {
      receiptReadPorts(request: unknown, principal: unknown, input: unknown): {
        relay(socket: unknown, principal: unknown, body: string): Promise<Response>;
      };
    };
    const ports = routes.receiptReadPorts({}, {}, {});
    f.storage.put = async () => {
      f.storage.get = async () => { throw new Error("unavailable"); };
      throw new Error("unknown");
    };
    expect((await f.promote()).status).toBe(503);
    const control = f.session as unknown as { hasPersistedContractRolloutState: boolean; activeMcpCatalog: unknown };
    expect(control.hasPersistedContractRolloutState).toBe(false);
    expect(control.activeMcpCatalog).toBe(null);
    expect(f.execution()).toBe(null);
    expect((await ports.relay(f.previous, {}, "")).status).toBe(503);
    expect((await f.session.getStatus()).controlPlaneReady).toBe(false);
    expect(JSON.parse(await f.session.bootstrapContractRollout({})).status).toBe(503);
    expect(JSON.parse(await f.session.prepareContractRollout({})).status).toBe(503);
    expect(JSON.parse(await f.session.replaceContractCandidate({})).status).toBe(503);
    f.storage.get = original;
    expect((await f.session.getStatus()).activeContractRevision).toBe(old);
    expect(control.hasPersistedContractRolloutState).toBe(true);
    expect(f.execution()).toBe(f.previous);
    expect((await ports.relay(f.previous, {}, "")).status).toBe(503);
    expect(f.storage.writes).toEqual([]);
  });

  it("fences late requests after rollback and another promotion of the same pair", async () => {
    const f = await fixture(false);
    const first = "15151515-1515-4515-8515-151515151515";
    const second = "22222222-2222-4222-8222-222222222222";
    expect((await f.promote("invalid")).status).toBe(400);
    expect((await f.promote(first)).body.status).toBe("promoted");
    expect((await f.rollback(second)).status).toBe(409);
    expect((await f.rollback()).status).toBe(409);
    expect((await f.rollback(first)).body.status).toBe("rolled-back");
    const previous = await f.storage.list();
    f.storage.writes.length = 0;
    expect((await f.promote(first)).status).toBe(409);
    expect((await f.promote()).status).toBe(409);
    expect((await f.rollback(first)).body.status).toBe("already-rolled-back");
    expect(f.storage.writes).toEqual([]);
    expect(await f.storage.list()).toEqual(previous);
    // This second request was issued before the first commit but has never
    // reached storage. The pair now matches again, the preparation does not.
    expect((await f.promote(second)).status).toBe(409);
    expect(f.storage.writes).toEqual([]);
    const health = await f.publicHealth();
    const newEpoch = health.candidateEpoch;
    expect(JSON.stringify(health).includes(first)).toBe(false);
    expect(typeof newEpoch).toBe("string");
    expect(newEpoch === f.epoch).toBe(false);
    const third = "88888888-8888-4888-8888-888888888888";
    expect((await f.promote(third, newEpoch)).body.status).toBe("promoted");
    f.storage.writes.length = 0;
    expect((await f.rollback(first)).status).toBe(409);
    expect((await f.promote(first)).status).toBe(409);
    expect((await f.promote(third, newEpoch)).body.status).toBe("already-promoted");
    expect(f.execution()).toBe(f.candidate);
    expect(f.storage.writes).toEqual([]);
    expect((await f.rollback(third)).body.status).toBe("rolled-back");
  });

  it("fails closed before a new promotion without an exact epoch and on rollback of an unreceipted cutover", async () => {
    const f = await fixture(false);
    expect(typeof f.epoch).toBe("string");
    expect((await f.promote()).status).toBe(409);
    expect((await f.promote("77777777-7777-4777-8777-777777777777", other)).status).toBe(400);
    expect((await f.promote("77777777-7777-4777-8777-777777777777", "88888888-8888-4888-8888-888888888888")).status).toBe(409);
    const pending = await f.storage.list();
    expect(JSON.parse(await f.session.prepareContractRollout({
      expectedActiveContractRevision: old, expectedCandidateContractRevision: f.next,
    })).status).toBe(200);
    expect(await f.storage.list()).toEqual(pending);
    expect(f.storage.writes).toEqual([]);
    const prior = await fixture();
    prior.storage.set(prior.key, { version: 1, activeContractRevision: f.next, previousContractRevision: old });
    expect((await prior.rollback()).status).toBe(409);
    expect(prior.storage.writes).toEqual([]);
  });

  it("refuses a missing request receipt and never falls back to a two-hash rollback", async () => {
    const f = await fixture(false);
    const id = "44444444-4444-4444-8444-444444444444";
    expect((await f.promote(id)).status).toBe(200);
    await f.storage.delete("edge:mcp-contract-cutover:v1:request:" + id);
    f.storage.writes.length = 0;
    expect((await f.rollback(id)).status).toBe(409);
    expect((await f.rollback()).status).toBe(409);
    expect((await f.promote(id)).status).toBe(409);
    expect(f.storage.writes).toEqual([]);
  });

  it("rejects a late legacy promotion and preserves the newer candidate receipt byte for byte", async () => {
    const f = await fixture();
    expect((await f.promote()).status).toBe(200);
    expect((await f.rollback()).status).toBe(200);
    expect((await f.promote()).status).toBe(409);
    const operationId = "33333333-3333-4333-8333-333333333333";
    const at = "2026-10-10T12:01:00.000Z";
    f.storage.set(f.key, { version: 1, activeContractRevision: old, candidateContractRevision: other, preparedAt: at });
    f.storage.set("edge:mcp-contract-candidate-replacement:v1:" + operationId, {
      version: 1, operationId, expectedActiveContractRevision: old,
      expectedPreviousCandidateContractRevision: f.next, expectedCandidateContractRevision: other, replacedAt: at,
    });
    const before = JSON.stringify(Array.from(await f.storage.list()));
    f.storage.writes.length = 0;
    expect((await f.promote()).body.error).toBe("candidate_contract_mismatch");
    expect(JSON.stringify(Array.from(await f.storage.list()))).toBe(before);
    expect(f.storage.writes).toEqual([]);
  });

  it("discards a workspace list started before promotion, including a cached primary", async () => {
    const f = await fixture();
    const internals = f.session as unknown as {
      primaryWorkspaceIds: Set<string> | null;
      relayAuthenticatedRequestTo(): Promise<Response>;
      ensurePrimaryWorkspaceIds(request: unknown, principal: unknown): Promise<Set<string> | null>;
    };
    let finish!: (response: Response) => void;
    internals.relayAuthenticatedRequestTo = () => new Promise(resolve => { finish = resolve; });
    const delayed = internals.ensurePrimaryWorkspaceIds({}, {});
    internals.primaryWorkspaceIds = new Set(["previous"]);
    expect((await f.promote()).status).toBe(200);
    expect(internals.primaryWorkspaceIds).toBe(null);
    finish(Response.json({ result: { structuredContent: { workspaces: [] } } }));
    expect(await delayed).toBe(null);
    expect(internals.primaryWorkspaceIds).toBe(null);
  });

  it("does not swap cached routing or leak storage errors on failed commit", async () => {
    const f = await fixture();
    f.storage.put = async () => { throw new Error("private storage details"); };
    expect(await f.promote()).toEqual({ status: 503, body: { error: "contract_rollout_state_unavailable" } });
    expect(f.execution()).toBe(f.previous);
    expect(f.storage.writes).toEqual([]);
  });
});

describe("McpSession local workspace diagnostics", () => {
  it.each(["read_file", "run_command"])("reports that %s was not dispatched to an unavailable device", async (tool) => {
    const localWorkspaceId = "fixture-local-workspace";
    const primaryWorkspaceId = "fixture-primary-workspace";
    const repositoryId = "repo_" + OLD_EPOCH;
    const owner = { subject: "user:fixture", scopes: ["workspaces:read"], ownerScope: "owner", userId: USER_ID };
    const relay = jest.fn(async () => Response.json({}));
    const session = await createSession(new MemoryStorage());
    Object.assign(session, {
      accountStore: {
        listRepositories: async (userId: string) => userId === USER_ID ? [{ repository: { id: repositoryId } }] : [],
        listMaterializations: async (userId: string, id: string) => userId === USER_ID && id === repositoryId
          ? [{ deviceId: DEVICE_ID, workspaceId: localWorkspaceId }]
          : [],
      },
      getCompanionRouteCandidates: () => [],
      primaryWorkspaceIds: new Set([primaryWorkspaceId]),
      relayAuthenticatedRequestTo: relay,
    });
    const router = session as unknown as {
      tryRelayCompanionMcpRequest(request: Request, body: unknown, principal: unknown): Promise<Response | null>;
    };
    const call = (workspaceId: string) => router.tryRelayCompanionMcpRequest(
      new Request("https://edge.example/mcp", { method: "POST" }),
      toolCall(tool, { workspaceId }),
      owner,
    );

    await expect(errorText(await call(localWorkspaceId))).resolves.toBe(
      "AGENT_UNAVAILABLE: No ready MCP V3 device can serve this registered workspace. The workspace operation was not dispatched.",
    );
    await expect(call(primaryWorkspaceId)).resolves.toBeNull();
    expect(relay).not.toHaveBeenCalled();
  });

  it("sends only a new read to the recovered companion, without replaying the stale workspace requests", async () => {
    const { EdgeAccountStore } = await import("../src/control-plane/account-store.js");
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const user = await accounts.createSingleUserIdentity("Recovery fixture", { id: USER_ID });
    const device = await accounts.registerDevice(user.id, { displayName: "Recovery fixture", platform: "windows" });
    const repository = await accounts.createRepository(user.id, "recovery-fixture", ["https://github.com/qa-fixture/recovery-fixture.git"]);
    const workspaceId = "fixture-recovery-workspace";
    await accounts.upsertMaterialization(user.id, device.id, {
      repositoryId: repository.id, workspaceId, path: "C:/recovery-fixture", platform: "windows",
    });

    const owner = { subject: "user:fixture", scopes: ["workspaces:read"], ownerScope: "owner", userId: user.id };
    const companion = { role: "companion", protocolVersion: 1, userId: user.id,
      deviceId: device.id, platform: "windows", workspaces: [{ workspaceId }] };
    const fakeSocket = (attachment: object) => ({
      readyState: WebSocket.OPEN, deserializeAttachment: () => attachment, send: jest.fn((_raw: string): void => undefined),
    });
    const stale = fakeSocket({ ...companion, ready: false });
    const foreign = fakeSocket({ ...companion, ready: true, userId: "usr_" + NEW_EPOCH, deviceId: DEVICE_ID });
    const primary = fakeSocket({ role: "connector", protocolVersion: 3, ready: true });
    const auxiliary = fakeSocket({ role: "browser-only", protocolVersion: 3, ready: true });
    const sockets = [stale, foreign, primary, auxiliary];
    const session = await createSession(storage, sockets);
    const router = session as unknown as {
      ctx: { waitUntil(task: Promise<unknown>): void };
      primaryWorkspaceIds: Set<string>;
      tryRelayCompanionMcpRequest(request: Request, body: unknown, principal: unknown): Promise<Response | null>;
      relayAuthenticatedRequestTo(...args: unknown[]): Promise<Response>;
    };
    const deferred: Promise<unknown>[] = [];
    router.ctx.waitUntil = (task) => { deferred.push(task); };
    router.primaryWorkspaceIds = new Set(["fixture-primary-workspace"]);
    const relay = jest.spyOn(router, "relayAuthenticatedRequestTo");
    const sentinelPath = "recovery-sentinel.txt";
    const marker = "fixture-only recovery read";
    const call = (tool: string, argument: object, id: number) => router.tryRelayCompanionMcpRequest(
      new Request("https://edge.example/mcp", { method: "POST" }), toolCall(tool, { workspaceId, ...argument }, id), owner,
    );

    for (const denied of [
      await call("read_file", { path: sentinelPath }, 51),
      await call("run_command", { command: "fixture-never-executed" }, 52),
    ]) {
      expect(await errorText(denied)).toMatch(/^AGENT_UNAVAILABLE:.*was not dispatched\.$/u);
    }
    expect(relay).not.toHaveBeenCalled();

    const recovered = fakeSocket({ ...companion, ready: true });
    recovered.send.mockImplementation((raw) => {
      const frame = JSON.parse(raw);
      if (frame.type !== "http-request") return;
      const rpc = JSON.parse(frame.body);
      queueMicrotask(() => session.webSocketMessage(recovered as never, JSON.stringify({
        type: "http-response", protocolVersion: 1, requestId: frame.requestId, status: 200,
        body: JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: marker }] } }),
      })));
    });
    sockets.push(recovered);
    const read = await call("read_file", { path: sentinelPath }, 53);
    expect(await read?.json()).toMatchObject({ id: 53, result: { content: [{ type: "text", text: marker }] } });
    await Promise.all(deferred);

    expect(relay).toHaveBeenCalledTimes(1);
    expect(relay.mock.calls[0]?.[3]).toBe(recovered);
    expect(recovered.send).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(recovered.send.mock.calls[0]![0]);
    expect(sent).toMatchObject({ type: "http-request", protocolVersion: 1 });
    expect(JSON.parse(sent.body)).toMatchObject({
      id: 53, params: { name: "read_file", arguments: { workspaceId, path: sentinelPath } },
    });
    for (const other of [stale, foreign, primary, auxiliary]) expect(other.send).not.toHaveBeenCalled();
  });
});

describe("McpSession Browser runtime routing", () => {
  it("reuses the default personal task within a session without joining another session or explicit task", async () => {
    const storage = new MemoryStorage();
    const session = await createSession(storage);
    const relayed: Array<Record<string, unknown>> = [];
    const internals = session as unknown as {
      getReadyCompanionsForUser: () => unknown[];
      getExecutionReadyConnector: () => unknown;
      getOrCreatePrimaryRuntimeId: () => Promise<string>;
      relayAuthenticatedRequestTo: (...args: unknown[]) => Promise<Response>;
    };
    internals.getReadyCompanionsForUser = () => [{
      webSocket: {}, attachment: { deviceId: DEVICE_ID, capabilities: ["browser"] },
    }];
    internals.getExecutionReadyConnector = () => null;
    internals.getOrCreatePrimaryRuntimeId = async () => RUNTIME_ID;
    internals.relayAuthenticatedRequestTo = async (_request, raw) => {
      const { params } = JSON.parse(String(raw));
      relayed.push(params.arguments);
      return Response.json({ result: { structuredContent: { taskId: params.arguments.taskId } } });
    };
    const call = async (name: string, args: Record<string, unknown>, sessionId?: string) => {
      const body = toolCall(name, args);
      if (sessionId) (body.params as Record<string, unknown>)._meta = { "openai/session": sessionId };
      await callBrowserRouter(session, body, name, args);
    };
    await call("browser_open", { url: "https://example.com/" }, "session-a");
    await call("browser_open", { url: "https://example.org/" }, "session-a");
    await call("browser_open", { url: "https://example.com/" }, "session-b");
    await call("browser_open", { url: "https://example.com/", taskId: "explicit" }, "session-a");
    await call("browser_open", { url: "https://example.com/" });
    await call("browser_finish_task", {}, "session-a");
    expect(relayed[0]?.taskId).toEqual(expect.any(String));
    expect(relayed[1]?.taskId).toBe(relayed[0]?.taskId);
    expect(relayed[2]?.taskId).toEqual(expect.any(String));
    expect(relayed[2]?.taskId).not.toBe(relayed[0]?.taskId);
    expect(relayed[3]?.taskId).toBe("explicit");
    expect(relayed[4]).not.toHaveProperty("taskId");
    expect(relayed[5]?.taskId).toBe(relayed[0]?.taskId);
  });
  it.each([false, true])("does not dispatch a bound browser task without its device capability (connected: %s)", async (connected) => {
    const storage = new MemoryStorage();
    storage.set(
      `browser-affinity:v1:${USER_ID}:task:task-local`,
      DEVICE_ID,
    );
    const session = await createSession(storage);
    const internals = session as unknown as {
      getReadyCompanionsForUser(userId: string): unknown[];
      getExecutionReadyConnector(): object;
      getOrCreatePrimaryRuntimeId(): Promise<string>;
      readConnectorAttachment(webSocket: object): { runtime: { browserEpoch: string } };
      relayAuthenticatedRequestTo(...args: unknown[]): Promise<Response>;
    };
    internals.getReadyCompanionsForUser = jest.fn(() => [
      { webSocket: {}, attachment: { deviceId: "other-device", capabilities: ["browser"] } },
      ...(connected ? [{ webSocket: {}, attachment: { deviceId: DEVICE_ID, capabilities: [] } }] : []),
    ]);
    internals.getExecutionReadyConnector = jest.fn(() => ({}));
    internals.getOrCreatePrimaryRuntimeId = jest.fn(async () => RUNTIME_ID);
    internals.readConnectorAttachment = jest.fn(() => ({ runtime: { browserEpoch: NEW_EPOCH } }));
    const relay = jest.fn(async () => Response.json({}));
    internals.relayAuthenticatedRequestTo = relay;

    const args = { taskId: "task-local" };
    const response = await callBrowserRouter(
      session,
      toolCall("browser_tabs", args),
      "browser_tabs",
      args,
    );

    await expect(errorText(response)).resolves.toBe(
      "AGENT_UNAVAILABLE: No ready MCP V3 device can serve this bound browser context. The browser operation was not dispatched.",
    );
    expect(relay).not.toHaveBeenCalled();
    expect(await storage.get(`browser-affinity:v1:${USER_ID}:task:task-local`)).toBe(DEVICE_ID);
  });

  it("distinguishes a connected remote runtime that has not advertised Browser capability", async () => {
    const storage = new MemoryStorage();
    const session = await createSession(storage);
    const internals = session as unknown as {
      getReadyCompanionsForUser(userId: string): unknown[];
      getExecutionReadyConnector(): object;
      getOrCreatePrimaryRuntimeId(): Promise<string>;
      readConnectorAttachment(webSocket: object): { runtime: Record<string, never> };
      relayAuthenticatedRequestTo(...args: unknown[]): Promise<Response>;
    };
    internals.getReadyCompanionsForUser = jest.fn(() => [
      { webSocket: {}, attachment: { deviceId: DEVICE_ID, capabilities: ["browser"] } },
    ]);
    internals.getExecutionReadyConnector = jest.fn(() => ({}));
    internals.getOrCreatePrimaryRuntimeId = jest.fn(async () => RUNTIME_ID);
    internals.readConnectorAttachment = jest.fn(() => ({ runtime: {} }));
    const relay = jest.fn(async () => Response.json({}));
    internals.relayAuthenticatedRequestTo = relay;

    const args = { runtimeId: RUNTIME_ID };
    const response = await callBrowserRouter(session, toolCall("browser_tabs", args), "browser_tabs", args);

    await expect(errorText(response)).resolves.toBe(
      "BROWSER_WORKER_UNAVAILABLE: The requested MCP V3 remote runtime has not advertised Browser capability. The browser operation was not dispatched.",
    );
    expect(relay).not.toHaveBeenCalled();
  });

  it("does not reroute an explicitly requested remote runtime with a different identity", async () => {
    const session = await createSession(new MemoryStorage());
    const relay = jest.fn(async () => Response.json({}));
    Object.assign(session, {
      getReadyCompanionsForUser: () => [
        { webSocket: {}, attachment: { deviceId: DEVICE_ID, capabilities: ["browser"] } },
      ],
      getExecutionReadyConnector: () => ({}),
      getOrCreatePrimaryRuntimeId: async () => RUNTIME_ID,
      readConnectorAttachment: () => ({ runtime: { browserEpoch: NEW_EPOCH } }),
      relayAuthenticatedRequestTo: relay,
    });
    const args = { runtimeId: "rt_66666666-6666-4666-8666-666666666666" };
    const response = await callBrowserRouter(session, toolCall("browser_tabs", args), "browser_tabs", args);

    await expect(errorText(response)).resolves.toMatch(/^RUNTIME_UNAVAILABLE:/u);
    expect(relay).not.toHaveBeenCalled();
  });

  it("marks remote task references stale when browserEpoch changes without treating transport reconnect as a new runtime", async () => {
    const storage = new MemoryStorage();
    storage.set(
      `browser-affinity:v3:${USER_ID}:task:task-remote`,
      {
        version: 3,
        runtimeId: RUNTIME_ID,
        browserEpoch: OLD_EPOCH,
      },
    );
    const session = await createSession(storage);
    const connector = {};
    const internals = session as unknown as {
      getReadyCompanionsForUser(userId: string): unknown[];
      getExecutionReadyConnector(): object;
      getOrCreatePrimaryRuntimeId(): Promise<string>;
      readConnectorAttachment(webSocket: object): {
        runtime: { browserEpoch: string };
      };
    };
    internals.getReadyCompanionsForUser = jest.fn(() => []);
    internals.getExecutionReadyConnector = jest.fn(() => connector);
    internals.getOrCreatePrimaryRuntimeId = jest.fn(async () => RUNTIME_ID);
    internals.readConnectorAttachment = jest.fn(() => ({
      runtime: { browserEpoch: NEW_EPOCH },
    }));

    const args = { taskId: "task-remote" };
    const response = await callBrowserRouter(
      session,
      toolCall("browser_tabs", args),
      "browser_tabs",
      args,
    );

    await expect(errorText(response)).resolves.toMatch(/^BROWSER_SESSION_STALE:/u);
  });
});
