import { describe, expect, it, jest } from "@jest/globals";
import * as protocol from "../src/protocol.js";

jest.unstable_mockModule("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
  DurableObject: class { constructor(protected readonly ctx: unknown) {} },
}), { virtual: true });
import { EDGE_PROTOCOL_VERSION, resolveConnectorProtocol } from "../src/protocol.js";
import type { BrowserOnlyNativeProviderPort } from "../src/control-plane/browser-only-connector.js";

describe("connector protocol", () => {
  it("requires the explicit current protocol version", () => {
    expect(resolveConnectorProtocol(new URL("https://edge.example/connector?protocol=3"))).toBe(
      EDGE_PROTOCOL_VERSION,
    );
    expect(resolveConnectorProtocol(new URL("https://edge.example/connector"))).toBeNull();
    expect(resolveConnectorProtocol(new URL("https://edge.example/connector?protocol=2"))).toBeNull();
  });

  it("rejects ambiguous or malformed connector URLs", () => {
    expect(
      resolveConnectorProtocol(
        new URL("https://edge.example/connector?protocol=3&extra=1"),
      ),
    ).toBeNull();
    expect(
      resolveConnectorProtocol(
        new URL("https://edge.example/connector?protocol=3#fragment"),
      ),
    ).toBeNull();
    expect(resolveConnectorProtocol(new URL("https://edge.example/other?protocol=3"))).toBeNull();
  });
});

it("reports the exact owner OAuth gate on the offline VM2 path without starting from status", async () => {
  const { McpSession } = await import("../src/mcp-session.js");
  const { BrowserOnlyConnectorLane } = await import("../src/control-plane/browser-only-connector.js");
  const { EdgeOwnerOAuth } = await import("../src/control-plane/owner-oauth.js");
  const runtimeId = boundAuxiliary.runtimeId, userId = boundAuxiliary.ownerId;
  const principal = { ownerScope: "owner", userId, subject: "user:" + userId, scopes: ["mcp:tools"] } as const;
  const storage = {
    get: jest.fn(async () => undefined), put: jest.fn(), delete: jest.fn(),
    transaction: async <T>(work: (tx: unknown) => Promise<T>): Promise<T> => work(storage),
  };
  const ctx = { storage, getWebSockets: () => [],
    blockConcurrencyWhile: jest.fn((callback: () => Promise<void>) => callback()) };
  const env = { MCP_PUBLIC_BASE_URL: "https://edge.example/", MCP_EDGE_ENABLED: "true",
    MCP_BROWSER_ONLY_AUX_SLOT: JSON.stringify({version:1,revision:1,ownerUserId:userId,
      registrationId:boundAuxiliary.registrationId,runtimeId}) };
  const start = jest.fn<BrowserOnlyNativeProviderPort["start"]>()
    .mockImplementation(async (_id, _runtime, _signal, _actor, _verify, _wait, _resume, report) => {
      report?.("reservation-authority", "not-reserved");
      return false;
    });
  const oauth = Object.create(EdgeOwnerOAuth.prototype) as InstanceType<typeof EdgeOwnerOAuth>;
  const proof = jest.fn<typeof oauth.authenticatePinnedBrowserOnlyClient>().mockResolvedValue(null);
  oauth.authenticatePinnedBrowserOnlyClient = proof;
  const expected = {ownerUserId:userId,clientId:"fixture-client",redirectUri:"https://example.com/oauth/callback",
    credentialVersion:"fixture-version",notBeforeMs:Date.now()-120000};
  const lane = new BrowserOnlyConnectorLane(storage as never, env, {
    readProof: () => null, openPair: () => { throw Error("unexpected socket"); },
    nativeProvider: {catalogContractRevision:()=>null,acknowledgePeer:async()=>"denied",renew:async()=>false,
      readLaunchAuthority:async()=>null,confirmLaunchReservation:async()=>false,authenticate:async()=>false,
      canStart:async(_id,_actor,verify)=>!!await verify(storage as never,expected),start},
  });
  const session = new McpSession(ctx as never, env as never, lane) as unknown as {
    getControlRuntime(): { oauth: typeof oauth };
    tryRelayBrowserTool(request: Request,body: unknown,actor: typeof principal,
      invocation: {id:number;name:string;arguments:Record<string,unknown>}):Promise<Response>;
  };
  await ctx.blockConcurrencyWhile.mock.results[0]?.value;
  jest.spyOn(session,"getControlRuntime").mockReturnValue({oauth});
  const request = new Request("https://edge.example/mcp",{method:"POST"});
  const invoke = async(name:string,args:Record<string,unknown>, incoming=request) => {
    const params={name,arguments:{runtimeId,...args}};
    const response=await session.tryRelayBrowserTool(incoming,{jsonrpc:"2.0",id:1,method:"tools/call",params},principal,{id:1,...params});
    return JSON.stringify(await response.json());
  };
  const noProof = await invoke("browser_status",{});
  expect(noProof).toContain("did not satisfy the pinned owner OAuth proof");
  expect(noProof).toContain("No browser operation was dispatched");
  expect(proof).toHaveBeenCalledWith(request,storage,expected,false);
  expect(start).not.toHaveBeenCalled();
  expect(storage.put).not.toHaveBeenCalled();
  expect(await invoke("browser_open",{url:"https://example.org/"})).toContain("did not satisfy the pinned owner OAuth proof");
  expect(start).not.toHaveBeenCalled();

  proof.mockImplementation(async(_request,_tx,_expected,capture)=>{
    const expiresAtMs=Date.now()+20000;
    return {ownerUserId:userId,subject:principal.subject,clientId:expected.clientId,expiresAtMs,
      ...(capture?{nativeMemberSession:{ownerUserId:userId,clientId:expected.clientId,expiresAtMs,current:async()=>true}}:{})};
  });
  expect(await invoke("browser_open",{url:"https://example.org/"})).toContain("less than 60 seconds remaining");
  expect(start).not.toHaveBeenCalled();
  proof.mockResolvedValue({ownerUserId:userId,subject:principal.subject,clientId:expected.clientId,expiresAtMs:Date.now()+120000});
  expect(await invoke("browser_status",{})).toContain("OAuth proof matched");
  expect(start).not.toHaveBeenCalled();
  const expiresAtMs=Date.now()+120000;
  proof.mockResolvedValue({ownerUserId:userId,subject:principal.subject,clientId:expected.clientId,expiresAtMs,
    nativeMemberSession:{ownerUserId:userId,clientId:expected.clientId,expiresAtMs,current:async()=>true}});
  const input={url:"https://example.org/"};
  const malformed=new Request(request,{headers:{"mcp-session-id":"private session fixture"}});
  const refused=await invoke("browser_open",input,malformed);
  expect(start).not.toHaveBeenCalled();
  expect(refused).toContain("stage=session-id, request-reservation=not-reserved");
  expect(refused).not.toContain("private session fixture");

  const noReservation=await invoke("browser_open",input);
  expect(noReservation).toContain("RUNTIME_UNAVAILABLE");
  expect(noReservation).toContain("stage=reservation-authority, request-reservation=not-reserved");
  expect(noReservation).not.toContain(expected.clientId);
  expect(start).toHaveBeenCalledTimes(1);
  start.mockImplementationOnce(async (_id, _runtime, _signal, _actor, _verify, _wait, _resume, report) => {
    report?.("reservation-storage", "indeterminate");
    return false;
  });
  expect(await invoke("browser_open",input)).toContain("stage=reservation-storage, request-reservation=indeterminate");
  start.mockImplementationOnce(async (_id, _runtime, _signal, _actor, _verify, _wait, _resume, report) => {
    report?.("signer", "reserved");
    return false;
  });
  expect(await invoke("browser_open",input)).toContain("stage=signer, request-reservation=reserved");
  expect(start).toHaveBeenCalledTimes(3);
});

const fixtureConnectorToken = "in-memory-primary-connector-fixture";
const endpoint = "https://edge.example/connector?protocol=3";
const boundAuxiliary = {
  registrationId: "brg_b9749b49-d0a4-467b-8969-ef17594ba67e",
  ownerId: "usr_6c51d9d5-4b6a-447b-b98f-55403e964c47",
  runtimeId: "rt_376370f1-03df-4177-b4b2-a96cfc673c9e",
} as const;
const verifiedAuxiliary = {
  ...boundAuxiliary, state: "verified", scope: "browser-only",
  expiresAtMs: Date.UTC(2099, 0, 1),
} as const;

async function connectorIngressFixture(
  gate?: import("../src/control-plane/browser-only-wire.js").BrowserOnlyProtectedWireGate,
  nativeLane = false,
) {
  const { default: worker, McpSession } = await import("../src/index.js");
  const { BrowserOnlyConnectorLane } = await import("../src/control-plane/browser-only-connector.js");
  const read = jest.fn(async (_key: string) => undefined);
  const write = jest.fn(async (_key: string, _value: unknown) => {});
  const acceptWebSocket = jest.fn();
  const ctx = {
    storage: { get: read, put: write },
    blockConcurrencyWhile: jest.fn((callback: () => Promise<void>) => callback()),
    acceptWebSocket,
  };
  const env = {
    MCP_EDGE_ENABLED: "true",
    MCP_CONNECTOR_TOKEN: fixtureConnectorToken,
    MCP_SESSION: { idFromName: jest.fn((_name: string) => "fixture"), get: jest.fn() },
  };
  const configured = gate ? Object.assign(env, {
    MCP_PUBLIC_BASE_URL: "https://edge.example/",
    MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT: "2099-01-01T00:00:00.000Z",
    MCP_BROWSER_ONLY_AUX_SLOT: JSON.stringify({
      version: 1, revision: 1, ownerUserId: boundAuxiliary.ownerId,
      registrationId: boundAuxiliary.registrationId, runtimeId: boundAuxiliary.runtimeId,
    }),
  }) : env;
  const lane = gate && !nativeLane ? new BrowserOnlyConnectorLane(ctx.storage as never, configured, {
    readProof: () => null,
    openPair: () => { throw new Error("No browser socket in this fixture"); },
  }) : undefined;
  const session = new McpSession(ctx as never, configured as never, lane, gate);
  await ctx.blockConcurrencyWhile.mock.results[0]?.value;
  read.mockClear();
  const fetch = jest.fn((request: Request) => session.fetch(request));
  env.MCP_SESSION.get.mockReturnValue({ fetch });
  return { worker, session, env, fetch, read, write, acceptWebSocket };
}

describe("explicit connector ingress remains disabled", () => {
  const roleHeader = "x-mcp-connector-role";
  const authorization = `Bearer ${fixtureConnectorToken}`;

  const auxiliaryRequests = () => {
    const dup = new Headers({ upgrade: "websocket" });
    dup.append(roleHeader, "browser-only");
    dup.append(roleHeader, "browser-only");
    return [
      new Request(endpoint, { headers: { [roleHeader]: "browser-only", upgrade: "websocket" } }),
      new Request(endpoint, { headers: { [roleHeader]: "browser-only", authorization, upgrade: "websocket" } }),
      new Request(endpoint, { headers: { [roleHeader]: "", authorization, upgrade: "websocket" } }),
      new Request(endpoint, { headers: { [roleHeader]: "primary", authorization, upgrade: "websocket" } }),
      new Request(endpoint, { headers: dup }),
      new Request(endpoint, { headers: { [roleHeader]: "browser-only" } }),
      new Request(endpoint, { method: "POST", headers: { [roleHeader]: "browser-only", upgrade: "websocket" } }),
      new Request(endpoint.replace("=3", "=2"), { headers: { [roleHeader]: "browser-only", upgrade: "websocket" } }),
      new Request(endpoint + "&role=browser-only", { headers: { authorization, upgrade: "websocket" } }),
      new Request(endpoint + "&r%6fle=primary", { headers: { authorization, upgrade: "websocket" } }),
    ];
  };

  async function expectUnavailable(response: Response) {
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("www-authenticate")).toBeNull();
    expect(await response.json()).toEqual({ error: "connector_unavailable" });
  }

  it("does not authenticate or send anything when the private browser-only lane has no lease", async () => {
    const { BrowserOnlyConnectorLane } = await import("../src/control-plane/browser-only-connector.js");
    const storage = { get: jest.fn(), put: jest.fn(), delete: jest.fn(), transaction: jest.fn() };
    const readProof = jest.fn(() => null);
    const openPair = jest.fn(() => { throw new Error("No socket expected"); });
    const lane = new BrowserOnlyConnectorLane(storage as never, {}, { readProof, openPair });
    const authenticate = jest.fn(async () => null);
    await expect(lane.sendBrowserTabs(authenticate, boundAuxiliary.runtimeId)).resolves.toBe(false);
    const checkSession = jest.fn(async () => true);
    await expect(lane.requestBrowserTabs({ authenticate, checkSession }, boundAuxiliary.runtimeId))
      .resolves.toEqual({ status: "unavailable" });
    const readAuthorization = jest.fn(async () => null);
    const dispatch = jest.fn(async () => null);
    await expect(lane.requestBrowserOnlyOpen("86000000-0000-4000-8000-000000000001", "fixture-report",
      new AbortController().signal, { principal: { ownerScope: "owner", userId: boundAuxiliary.ownerId,
        subject: "fixture-owner", scopes: ["mcp:tools"] }, readAuthorization, dispatch })).resolves.toBeNull();
    expect(readAuthorization).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(checkSession).not.toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
    expect(readProof).not.toHaveBeenCalled();
    expect(openPair).not.toHaveBeenCalled();
    expect(storage.transaction).not.toHaveBeenCalled();
  });

  it("checks a private pre-auth gate before any bootstrap body, cryptography or Durable Object access", async () => {
    const { createEdgeWorker } = await import("../src/index.js");
    const f = await connectorIngressFixture();
    const env = { ...f.env, MCP_PUBLIC_BASE_URL: "https://edge.example/", MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT: "2099-01-01T00:00:00.000Z",
      MCP_BROWSER_ONLY_AUX_SLOT: JSON.stringify({ version: 1, revision: 1,
        ownerUserId: boundAuxiliary.ownerId, registrationId: boundAuxiliary.registrationId, runtimeId: boundAuxiliary.runtimeId }) };
    const denied = jest.fn(async (_request: Request) => false);
    const simulatedWorker = createEdgeWorker(denied);
    const request = new Request(endpoint, { method: "POST",
      headers: { [roleHeader]: "browser-only", "content-type": "application/jwt" }, body: "synthetic.not.a.proof" });
    await expectUnavailable(await simulatedWorker.fetch(request, env as never));
    expect(denied).toHaveBeenCalledTimes(1);
    expect(request.bodyUsed).toBe(false);
    const ambiguous = new Request(endpoint, { headers: { upgrade: "websocket",
      authorization, "x-mcp-browser-only-proof": "synthetic.not.a.proof" } });
    await expectUnavailable(await simulatedWorker.fetch(ambiguous, env as never));
    expect(denied).toHaveBeenCalledTimes(1);
    expect(f.env.MCP_SESSION.get).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  const browserIngressHeader = "x-mcp-browser-only-ingress";
  const browserIngressFixture = "A".repeat(43); // 32 zero bytes, never a live credential.
  const otherIngressFixture = "E".repeat(43);
  const issueRequest = (value?: string, signal?: AbortSignal) => new Request(endpoint, {
    method: "POST",
    headers: {
      [roleHeader]: "browser-only", "content-type": "application/jwt",
      ...(value === undefined ? {} : { [browserIngressHeader]: value }),
    },
    ...(signal === undefined ? {} : { signal }),
    body: "not-a-signed-proof",
  });

  async function loadIngressGate() {
    const signature = await import("../src/control-plane/browser-only-wire.js");
    const factory = (signature as unknown as {
      createBrowserOnlyIngressGate?: (digest?: Uint8Array) =>
        import("../src/control-plane/browser-only-wire.js").BrowserOnlyProtectedWireGate;
    }).createBrowserOnlyIngressGate;
    expect(typeof factory).toBe("function");
    if (!factory) throw new Error("Missing browser-only ingress guard");
    return factory;
  }

  it("composes deployed B ingress only from its exact protected binding; primary never uses it", async () => {
    const f = await connectorIngressFixture();
    const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    const digest = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(browserIngressFixture)));
    const expiresAt = "2099-01-01T00:00:00.000Z";
    const base = { ...f.env, MCP_PUBLIC_BASE_URL: "https://edge.example/",
      MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT: expiresAt,
      MCP_BROWSER_ONLY_AUX_SLOT: JSON.stringify({ version: 1, revision: 1, ownerUserId: boundAuxiliary.ownerId,
        registrationId: boundAuxiliary.registrationId, runtimeId: boundAuxiliary.runtimeId }) };
    const binding = { version: 1, enabled: true, slotId: "auxiliary", purpose: "browser-only",
      slotRevision: 1, ownerUserId: boundAuxiliary.ownerId, registrationId: boundAuxiliary.registrationId,
      runtimeId: boundAuxiliary.runtimeId, audience: "https://edge.example/connector",
      enrollmentOperationId: "86000000-0000-4000-8000-000000000071", keyVersion: 1, keyFingerprint: "1".repeat(64),
      ingressSha256: digest, expiresAt };
    const configure = (raw: string) => ({ ...base, MCP_BROWSER_ONLY_PROTECTED_INGRESS: raw });
    const forwarded = jest.fn((_request: Request) => Promise.resolve(new Response(null, { status: 204 })));
    f.env.MCP_SESSION.get.mockReturnValue({ fetch: forwarded });
    for (const cfg of [base, configure(JSON.stringify({ ...binding, enabled: false })),
      configure(JSON.stringify({ ...binding, slotRevision: 2 })), configure(JSON.stringify({ ...binding, keyVersion: 2 })),
      configure(JSON.stringify({ ...binding, audience: "https://other.example/connector" })),
      configure(JSON.stringify({ ...binding, ingressSha256: "1".repeat(64) })),
      configure(JSON.stringify({ ...binding, expiresAt: "2098-01-01T00:00:00.000Z" })),
      configure(JSON.stringify({ ...binding, token: browserIngressFixture })),
      configure(JSON.stringify(binding).replace('{"version":1,', '{"version":2,"version":1,'))]) {
      const blocked = issueRequest(browserIngressFixture);
      await expectUnavailable(await f.worker.fetch(blocked, cfg as never));
      expect(blocked.bodyUsed).toBe(false);
    }
    const configured = configure(JSON.stringify(binding));
    await expectUnavailable(await f.worker.fetch(issueRequest(otherIngressFixture), configured as never));
    await expectUnavailable(await f.worker.fetch(issueRequest(browserIngressFixture),
      { ...configured, MCP_CONNECTOR_TOKEN: browserIngressFixture } as never));
    expect(f.env.MCP_SESSION.get).not.toHaveBeenCalled();
    const accepted = issueRequest(browserIngressFixture);
    expect((await f.worker.fetch(accepted, configured as never)).status).toBe(204);
    expect(accepted.bodyUsed).toBe(false);
    expect(forwarded).toHaveBeenCalledWith(accepted);
    const primary = new Request(endpoint, { headers: { upgrade: "websocket", authorization } });
    expect((await f.worker.fetch(primary, configured as never)).status).toBe(204);
    expect(forwarded).toHaveBeenLastCalledWith(primary);
  });

  it("reserves the browser credential header even if its role or value is absent or invalid", async () => {
    const { classifyBrowserOnlyWire } = await import("../src/control-plane/browser-only-wire.js");
    const { createEdgeWorker } = await import("../src/index.js");
    const f = await connectorIngressFixture();
    const mustNotLoadPrimary = jest.fn(() => { throw new Error("Unexpected primary token read"); });
    Object.defineProperty(f.env, "MCP_CONNECTOR_TOKEN", { get: mustNotLoadPrimary });
    const passed = jest.fn(() => true);
    const simulatedWorker = createEdgeWorker(passed);
    for (const value of [browserIngressFixture, "", otherIngressFixture + "="]) {
      const request = new Request(endpoint, { headers: {
        upgrade: "websocket", authorization, [browserIngressHeader]: value,
      } });
      expect(classifyBrowserOnlyWire(request, new URL(request.url))).toEqual({ kind: "invalid" });
      await expectUnavailable(await simulatedWorker.fetch(request, f.env as never));
      await expectUnavailable(await f.session.fetch(request));
    }
    for (const invalid of ["", browserIngressFixture + "=", "A".repeat(42) + "B", browserIngressFixture + ", " + otherIngressFixture]) {
      const request = issueRequest(invalid);
      expect(classifyBrowserOnlyWire(request, new URL(request.url))).toEqual({ kind: "invalid" });
      await expectUnavailable(await simulatedWorker.fetch(request, f.env as never));
      expect(request.bodyUsed).toBe(false);
    }
    expect(passed).not.toHaveBeenCalled();
    expect(mustNotLoadPrimary).not.toHaveBeenCalled();
    expect(f.env.MCP_SESSION.idFromName).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.acceptWebSocket).not.toHaveBeenCalled();
  });

  it("fails closed without a canonical 32-byte token, a 32-byte expected digest, or a live request", async () => {
    const createIngressGate = await loadIngressGate();
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(browserIngressFixture)));
    const aborted = new AbortController();
    aborted.abort();
    const digest = jest.spyOn(crypto.subtle, "digest");
    try {
      for (const request of [
        issueRequest(), issueRequest("A".repeat(42) + "B"), issueRequest(browserIngressFixture + "="),
        issueRequest(browserIngressFixture, aborted.signal),
      ]) {
        await expect(createIngressGate(bytes)(request, "worker", "issue")).resolves.toBe(false);
        expect(request.bodyUsed).toBe(false);
      }
      await expect(createIngressGate()(issueRequest(browserIngressFixture), "worker", "issue")).resolves.toBe(false);
      await expect(createIngressGate(new Uint8Array(31))(issueRequest(browserIngressFixture), "worker", "issue")).resolves.toBe(false);
      expect(digest).not.toHaveBeenCalled();

      const accepted = createIngressGate(bytes);
      bytes.fill(0); // An explicitly injected configuration snapshot cannot drift by mutation.
      await expect(accepted(issueRequest(browserIngressFixture), "durable-object", "issue")).resolves.toBe(true);
      await expect(accepted(issueRequest(otherIngressFixture), "worker", "issue")).resolves.toBe(false);
      expect(digest).toHaveBeenCalledTimes(2);
    } finally { digest.mockRestore(); }
  });

  it("does not forward denied requests, and still requires the proof after the real B guard passes at both boundaries", async () => {
    const { createEdgeWorker } = await import("../src/index.js");
    const createIngressGate = await loadIngressGate();
    const expected = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(browserIngressFixture)));
    const gate = jest.fn(createIngressGate(expected));
    const f = await connectorIngressFixture(gate, true);
    const protectedWorker = createEdgeWorker(gate);
    const mustNotLoadPrimary = jest.fn(() => { throw new Error("Unexpected primary token read"); });
    Object.defineProperty(f.env, "MCP_CONNECTOR_TOKEN", { get: mustNotLoadPrimary });
    const importKey = jest.spyOn(crypto.subtle, "importKey");
    try {
      for (const request of [issueRequest(), issueRequest(otherIngressFixture)]) {
        await expectUnavailable(await protectedWorker.fetch(request, f.env as never));
        await expectUnavailable(await f.session.fetch(request));
        expect(request.bodyUsed).toBe(false);
      }
      expect(f.env.MCP_SESSION.get).not.toHaveBeenCalled();
      expect(f.fetch).not.toHaveBeenCalled();
      expect(importKey).not.toHaveBeenCalled();
      expect(f.read).not.toHaveBeenCalled();
      expect(f.write).not.toHaveBeenCalled();
      expect(f.acceptWebSocket).not.toHaveBeenCalled();
      // An explicitly configured digest is not activated in the default Worker.
      const goodToken = issueRequest(browserIngressFixture);
      await expectUnavailable(await f.worker.fetch(goodToken, f.env as never));
      expect(goodToken.bodyUsed).toBe(false);
      gate.mockClear();
      await expectUnavailable(await protectedWorker.fetch(goodToken, f.env as never));
      expect(gate.mock.calls.map(([, stage, mode]) => [stage, mode]))
        .toEqual([["worker", "issue"], ["durable-object", "issue"]]);
      expect(f.fetch).toHaveBeenCalledTimes(1);
      expect(goodToken.bodyUsed).toBe(true);
      expect(f.write).not.toHaveBeenCalled();
      expect(f.acceptWebSocket).not.toHaveBeenCalled();
      expect(mustNotLoadPrimary).not.toHaveBeenCalled();
    } finally { importKey.mockRestore(); }
  });

  it("accepts only bounded, unique opaque tab references and never rich browser data", async () => {
    const { parseBrowserOnlyTabsReply } = await import("../src/control-plane/browser-only-tabs.js");
    const requestId = "12345678-1234-4234-8234-123456789abc";
    const marker = { type: "browser-only-tabs-result", version: 1, requestId };
    const ok = { ...marker, status: "ok", tabRefs: ["tab_1", "tab-2"] };
    expect(parseBrowserOnlyTabsReply(JSON.stringify(ok))).toEqual({ requestId, status: "ok", tabRefs: ["tab_1", "tab-2"] });
    expect(parseBrowserOnlyTabsReply(JSON.stringify({ ...marker, status: "unavailable" })))
      .toEqual({ requestId, status: "unavailable" });
    for (const bad of [
      { ...ok, url: "https://example.invalid" }, { ...ok, tabRefs: ["same", "same"] },
      { ...ok, tabRefs: ["tab_1\n"] }, { ...ok, requestId: "foreign" },
      { ...ok, tabRefs: ["x".repeat(129)] }, { ...ok, tabRefs: Array.from({ length: 101 }, (_, i) => String(i)) },
      { ...ok, status: "unavailable" }, { ...marker, status: "unavailable", error: "raw detail" },
    ]) expect(parseBrowserOnlyTabsReply(JSON.stringify(bad))).toBeNull();
    expect(parseBrowserOnlyTabsReply(" ".repeat(16_385))).toBeNull();
  });

  it("recognizes exactly the auxiliary request shape without treating it as permission", () => {
    const requests = auxiliaryRequests();
    const classify = protocol.classifyConnectorIngress;
    expect(classify(requests[0]!, new URL(requests[0]!.url))).toBe("browser-only");
    for (const request of requests.slice(1)) {
      expect(classify(request, new URL(request.url))).toBe("invalid");
    }
    const legacy = new Request(endpoint, { headers: { authorization, upgrade: "websocket" } });
    expect(classify(legacy, new URL(legacy.url))).toBe("legacy-primary");
  });

  it("does not look up the DO or check or forward a primary credential on a marked or ambiguous request", async () => {
    const f = await connectorIngressFixture();
    const digest = jest.spyOn(crypto.subtle, "digest");
    const importKey = jest.spyOn(crypto.subtle, "importKey");
    try {
      for (const request of auxiliaryRequests()) await expectUnavailable(await f.worker.fetch(request, f.env as never));
      await expectUnavailable(await f.worker.fetch(auxiliaryRequests()[0]!, { ...f.env, MCP_CONNECTOR_TOKEN: undefined } as never));
      expect(f.env.MCP_SESSION.idFromName).not.toHaveBeenCalled();
      expect(f.env.MCP_SESSION.get).not.toHaveBeenCalled();
      expect(f.fetch).not.toHaveBeenCalled();
      expect(digest).not.toHaveBeenCalled();
      expect(importKey).not.toHaveBeenCalled();
      expect(f.read).not.toHaveBeenCalled();
      expect(f.write).not.toHaveBeenCalled();
      expect(f.acceptWebSocket).not.toHaveBeenCalled();
    } finally { digest.mockRestore(); importKey.mockRestore(); }
  });

  it("rejects a marked or ambiguous request at McpSession before opening or selecting a socket", async () => {
    const f = await connectorIngressFixture();
    const open = jest.spyOn(f.session as unknown as { handleConnectorUpgrade(request: Request): Promise<Response> },
      "handleConnectorUpgrade").mockImplementation(async () => new Response(null, { status: 204 }));
    const importKey = jest.spyOn(crypto.subtle, "importKey");
    try {
      for (const request of auxiliaryRequests()) await expectUnavailable(await f.session.fetch(request));
      expect(open).not.toHaveBeenCalled();
      expect(importKey).not.toHaveBeenCalled();
      expect(f.read).not.toHaveBeenCalled();
      expect(f.write).not.toHaveBeenCalled();
      expect(f.acceptWebSocket).not.toHaveBeenCalled();
    } finally { open.mockRestore(); importKey.mockRestore(); }
  });

  it("passes the original legacy request through Worker to McpSession with unchanged responses", async () => {
    const f = await connectorIngressFixture();
    const noUpgrade = new Request(endpoint, { headers: { authorization } });
    const wrongProtocol = new Request(endpoint.replace("=3", "=2"), { headers: { authorization, upgrade: "websocket" } });
    const upgradeRequired = await f.worker.fetch(noUpgrade, f.env as never);
    expect(upgradeRequired.status).toBe(426);
    expect(upgradeRequired.headers.get("cache-control")).toBe("no-store");
    expect(await upgradeRequired.json()).toEqual({ error: "websocket_required" });
    const protocolDenied = await f.worker.fetch(wrongProtocol, f.env as never);
    expect(protocolDenied.status).toBe(409);
    expect(protocolDenied.headers.get("cache-control")).toBe("no-store");
    expect(await protocolDenied.json()).toEqual({ error: "connector_protocol_not_allowed" });
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.fetch.mock.calls[0]?.[0]).toBe(noUpgrade);
    expect(f.fetch.mock.calls[1]?.[0]).toBe(wrongProtocol);
    expect(f.acceptWebSocket).not.toHaveBeenCalled();
  });
});

function loadAdmissionPolicy() {
  expect(typeof protocol.decideConnectorAdmission).toBe("function");
  return protocol.decideConnectorAdmission;
}

describe("connector admission on the existing address", () => {
  it("preserves the legacy Worker response and delegation for the primary connector", async () => {
    const { default: worker } = await import("../src/index.js");
    const relay = jest.fn(async (_request: Request) => new Response(null, { status: 204 }));
    const env = {
      MCP_SESSION: { idFromName: () => "fixture", get: () => ({ fetch: relay }) },
    };
    const request = (token?: string) => new Request(endpoint, {
      headers: { upgrade: "websocket", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    });

    const unconfigured = await worker.fetch(request(), env as never);
    expect(unconfigured.status).toBe(503);
    expect(await unconfigured.json()).toEqual({ error: "connector_auth_not_configured" });
    const configured = { ...env, MCP_CONNECTOR_TOKEN: fixtureConnectorToken };
    for (const token of [undefined, "wrong-fixture-value"]) {
      const denied = await worker.fetch(request(token), configured as never);
      expect(denied.status).toBe(401);
      expect(denied.headers.get("www-authenticate")).toBe("Bearer");
      expect(denied.headers.get("cache-control")).toBe("no-store");
      expect(await denied.text()).toBe("");
    }
    expect(relay).not.toHaveBeenCalled();

    const primaryRequest = request(fixtureConnectorToken);
    const delegated = await worker.fetch(primaryRequest, configured as never);
    expect(delegated.status).toBe(204); // Actual Worker, in-memory DO stub; no socket upgrade.
    expect(relay).toHaveBeenCalledTimes(1);
    expect(relay).toHaveBeenCalledWith(primaryRequest);
  });

  it("only authorizes the legacy lane through its existing bearer verification", async () => {
    const decide = loadAdmissionPolicy();
    await expect(decide({
      role: "primary", authorization: `Bearer ${fixtureConnectorToken}`, expectedToken: fixtureConnectorToken,
    })).resolves.toEqual({ kind: "primary" });
    await expect(decide({
      role: "primary", authorization: null, expectedToken: fixtureConnectorToken,
    })).resolves.toMatchObject({ kind: "denied", response: { status: 401 } });
  });

  it("qualifies a matching verified auxiliary only as disabled, never as an accepted connector", async () => {
    const decide = loadAdmissionPolicy();
    const result = await decide({ role: "browser-only", binding: boundAuxiliary, proof: verifiedAuxiliary });
    expect(result).toEqual({ kind: "denied", reason: "browser-only-disabled", response: expect.any(Response) });
    if (result.kind === "denied") expect(result.response.status).toBe(403);
  });

  it("does not fall back to the primary lane for an unrecognized internal role", async () => {
    const decide = loadAdmissionPolicy();
    await expect(decide({
      role: "unknown", authorization: `Bearer ${fixtureConnectorToken}`, expectedToken: fixtureConnectorToken,
    } as never)).resolves.toMatchObject({ kind: "denied", reason: "browser-only-proof-unavailable" });
  });

  it.each([
    ["absent", undefined],
    ["unverified", { state: "unknown" }],
    ["revoked", { state: "revoked" }],
    ["expired", { ...verifiedAuxiliary, expiresAtMs: 1 }],
    ["registration mismatch", { ...verifiedAuxiliary, registrationId: "another-registration" }],
    ["wrong scope", { ...verifiedAuxiliary, scope: "primary" }],
    ["owner mismatch", { ...verifiedAuxiliary, ownerId: "another-owner" }],
    ["runtime mismatch", { ...verifiedAuxiliary, runtimeId: "another-runtime" }],
  ] as const)("denies auxiliary evidence when %s instead of trying the primary lane", async (_label, proof) => {
    const decide = loadAdmissionPolicy();
    const attempted = {
      role: "browser-only" as const, binding: boundAuxiliary, ...(proof === undefined ? {} : { proof }),
      authorization: `Bearer ${fixtureConnectorToken}`, expectedToken: fixtureConnectorToken,
    };
    const result = await decide(attempted);
    expect(result).toEqual({ kind: "denied", reason: "browser-only-proof-unavailable", response: expect.any(Response) });
    if (result.kind === "denied") expect(result.response.status).toBe(403);
  });
});
