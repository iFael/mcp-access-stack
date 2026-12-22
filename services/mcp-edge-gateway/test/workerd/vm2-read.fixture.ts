// Local integration entry only. The shipped Worker entry stays unchanged.
import productWorker from "../../src/index.js";
import { McpSession as ProductSession, type EdgeGatewayEnv } from "../../src/mcp-session.js";
import { BrowserOnlyConnectorLane } from "../../src/control-plane/browser-only-connector.js";
import { AUXILIARY_SLOT_AUTHORITY_KEY, readBrowserOnlyInitialEnrollmentPolicy } from "../../src/control-plane/runtime.js";
import { EdgeOwnerOAuth } from "../../src/control-plane/owner-oauth.js";
import { createDeploymentBrowserOnlyIngress } from "../../src/control-plane/browser-only-wire.js";
import { pendingBrowserOnlyEnrollmentKey } from "../../src/control-plane/account-store.js";
import { MCP_SCREENSHOT_CLAIMS_KEY } from "../../src/control-plane/browser-only-mcp-screenshot-ledger.js";
import { EXPECTED_MCP_CONTRACT_REVISION } from "../../src/contract-compatibility.js";
import { EDGE_SESSION_NAME } from "../../src/protocol.js";
import { observeVm2QualificationSignal, readVm2QualificationSignals } from "./vm2-read-signal.fixture.js";

type FixtureEnv = EdgeGatewayEnv & { MCP_VM2_LOCAL_FIXTURE: string; MCP_VM2_FIXTURE_TOKEN: string };
export default {
  async fetch(request: Request, env: FixtureEnv): Promise<Response> {
    const url = new URL(request.url);
    if (env.MCP_VM2_LOCAL_FIXTURE !== "loopback-only" || url.hostname !== "127.0.0.1" ||
        url.origin !== new URL(env.MCP_PUBLIC_BASE_URL ?? "").origin) return new Response(null, { status: 404 });
    if (url.pathname.startsWith("/_fixture/")) {
      if (request.method !== "POST" || !env.MCP_VM2_FIXTURE_TOKEN ||
          request.headers.get("x-fixture-token") !== env.MCP_VM2_FIXTURE_TOKEN) return new Response(null, { status: 404 });
      if (url.pathname === "/_fixture/worker-signals") return Response.json(readVm2QualificationSignals(await request.json()));
      return env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)).fetch(request);
    }
    if (url.pathname === "/mcp") observeVm2QualificationSignal(request, "worker");
    // All product paths, including the actual forwarded /mcp, are unchanged.
    return productWorker.fetch(request, env);
  },
};
type Counts = { scopes: number; arrivals: number; aborts: number; captures: number; completed: number; images: number; tabs: number };
const zero = () => ({ scopes: 0, arrivals: 0, aborts: 0, captures: 0, completed: 0, images: 0, tabs: 0 });
const fixtureRedirect = "https://chatgpt.com/connector/oauth/test-client";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export class McpSession extends ProductSession {
  private readonly local: FixtureEnv;
  private readonly counts: Counts;
  private armed: { id: string; arrived: PromiseWithResolvers<void>; resume: PromiseWithResolvers<void> } | null = null;
  private readonly requests = new Map<string, {
    arrived: boolean; aborted: boolean; returned: boolean; arrivedAtMs: number; abortedAtMs: number | null;
  }>();

  constructor(ctx: DurableObjectState, env: FixtureEnv) {
    if (env.MCP_VM2_LOCAL_FIXTURE !== "loopback-only" ||
        new URL(env.MCP_PUBLIC_BASE_URL ?? "").hostname !== "127.0.0.1") {
      throw new Error("Not a local fixture");
    }
    const local = { ...env };
    const deployment = createDeploymentBrowserOnlyIngress(local, { stage: "durable-object", storage: ctx.storage });
    if (!deployment) throw new Error("Fixture B deployment missing");
    const lane = new BrowserOnlyConnectorLane(ctx.storage, local, {
      readProof: () => null, readPolicy: deployment.readPolicy,
      openPair() {
        const sockets = new WebSocketPair();
        return { socket: sockets[1], response: new Response(null, { status: 101, webSocket: sockets[0] }) };
      },
    });
    const counts = zero();
    const receive = lane.receiveBrowserOnlyMessage.bind(lane);
    lane.receiveBrowserOnlyMessage = async (socket, message) => {
      await receive(socket, message);
      if (typeof message === "string" && message.startsWith('{"type":"scope-ready",')) counts.scopes++;
    };
    const capture = lane.requestBrowserOnlyOwnerScreenshot.bind(lane);
    lane.requestBrowserOnlyOwnerScreenshot = async (op, id, profile, signal, principal, proof, emit) => {
      counts.captures++;
      try {
        return await capture(op, id, profile, signal, principal, proof, (jpeg, live) => {
          const accepted = emit(jpeg, live);
          if (accepted) counts.images++;
          return accepted;
        });
      } finally {
        counts.completed++;
      }
    };
    const tabs = lane.requestBrowserOnlyOwnerTabs.bind(lane);
    lane.requestBrowserOnlyOwnerTabs = (id, signal, principal, proof, emit) =>
      tabs(id, signal, principal, proof, live => {
        const accepted = emit(live);
        if (accepted) counts.tabs++;
        return accepted;
      });
    super(ctx, local, lane, deployment.gate);
    this.local = local;
    this.counts = counts;
  }

  // Invoked only by the fixture's token-protected, loopback-only control route.
  // None of these methods are exposed by the production Worker HTTP router.
  async fixtureSeed(input: { password: string; operationId: string; keyFingerprint: string; spkiHex: string }) {
    const policy = readBrowserOnlyInitialEnrollmentPolicy(this.local);
    if (!policy || !uuid.test(input.operationId)) throw new Error("Fixture seed policy");
    const { slot } = policy;
    const spki = Uint8Array.from(input.spkiHex.match(/../gu) ?? [], byte => Number.parseInt(byte, 16));
    const now = Date.now();
    const bootstrap = JSON.parse(await this.bootstrapContractRollout({
      expectedState: "absent", expectedActiveContractRevision: EXPECTED_MCP_CONTRACT_REVISION,
    }));
    if (bootstrap.status !== 200 || bootstrap.body?.status !== "bootstrapped" ||
        bootstrap.body?.activeContractRevision !== EXPECTED_MCP_CONTRACT_REVISION) throw new Error("Fixture contract bootstrap failed");
    if (await this.ctx.storage.get(AUXILIARY_SLOT_AUTHORITY_KEY)) throw new Error("Fixture store not empty");
    await this.ctx.storage.put("account:user-ids:v1", [slot.ownerUserId]);
    await this.ctx.storage.put("account:user:" + slot.ownerUserId, {
      version: 2, id: slot.ownerUserId, displayName: "Workerd test owner",
      normalizedName: "workerd test owner", createdAt: new Date(now).toISOString(),
    });
    const oauth = new EdgeOwnerOAuth(this.ctx.storage, {
      publicBaseUrl: new URL(slot.origin), mcpPath: "/mcp",
      scopes: ["workspaces:read"], accessTokenTtlSeconds: 60, refreshTokenTtlSeconds: 600, resourceName: "Workerd test",
    });
    await oauth.recoverAccess(input.password);
    const selected = {
      ownerUserId: slot.ownerUserId, registrationId: slot.registrationId, runtimeId: slot.runtimeId,
      slotId: slot.slotId, slotRevision: slot.revision, purpose: slot.purpose, audience: slot.audience,
    };
    await this.ctx.storage.put(AUXILIARY_SLOT_AUTHORITY_KEY, {
      version: 1, revision: slot.revision, state: "approved", slotId: slot.slotId, purpose: slot.purpose,
      audience: slot.audience, ownerUserId: slot.ownerUserId, registrationId: slot.registrationId, runtimeId: slot.runtimeId,
    });
    await this.ctx.storage.put(pendingBrowserOnlyEnrollmentKey(slot.registrationId), {
      version: 2, state: "pending-possession", operationId: input.operationId, recordedAtMs: now - 25,
      confirmationExpiresAtMs: now + 25_000, binding: selected,
      grant: { routeClass: "browser-only", expiresAt: policy.expiresAt },
      pin: { keyVersion: 1, keyFingerprint: input.keyFingerprint, publicKeySpkiDer: spki },
      commitObservation: { observedAtMs: now - 10, credentialVersion: await oauth.viewerCredentialVersion() },
    });
  }
  fixtureClient(clientId: string) {
    if (!clientId || this.local.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY) throw new Error("Fixture client already pinned");
    this.local.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY = JSON.stringify({
      version: 1, revision: 1, clientId, redirectUri: fixtureRedirect,
      sites: [{ siteId: "fixture-read", origin: this.local.MCP_PUBLIC_BASE_URL?.replace(/\/$/u, ""), mcpRead: true }],
    });
  }
  fixtureArmEarly(id: string) {
    if (this.armed || !uuid.test(id) || this.requests.has(id)) throw new Error("Invalid fixture barrier");
    this.armed = { id, arrived: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() };
  }
  async fixtureWaitEarly(id: string) {
    if (this.armed?.id !== id) throw new Error("Fixture barrier not armed");
    await this.armed.arrived.promise;
  }
  fixtureReleaseEarly(id: string) {
    if (this.armed?.id !== id) throw new Error("Fixture barrier not armed");
    this.armed.resume.resolve();
  }
  fixtureRequest(id: string) {
    return this.requests.get(id) ?? { arrived: false, aborted: false, returned: false, arrivedAtMs: null, abortedAtMs: null };
  }
  async fixtureSnapshot() {
    const row = await this.ctx.storage.get<{ claims?: unknown[] }>(MCP_SCREENSHOT_CLAIMS_KEY);
    return { ...this.counts, claims: row?.claims?.length ?? 0 };
  }

  override async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/_fixture/")) {
      if (!this.local.MCP_VM2_FIXTURE_TOKEN || request.method !== "POST" ||
          request.headers.get("x-fixture-token") !== this.local.MCP_VM2_FIXTURE_TOKEN) {
        return new Response(null, { status: 404 });
      }
      switch (path) {
        case "/_fixture/seed": await this.fixtureSeed(await request.json() as Parameters<McpSession["fixtureSeed"]>[0]); break;
        case "/_fixture/client": this.fixtureClient(await request.json() as string); break;
        case "/_fixture/arm": this.fixtureArmEarly(await request.json() as string); break;
        case "/_fixture/arrived": await this.fixtureWaitEarly(await request.json() as string); break;
        case "/_fixture/release": this.fixtureReleaseEarly(await request.json() as string); break;
        case "/_fixture/request": return Response.json(this.fixtureRequest(await request.json() as string));
        case "/_fixture/snapshot": return Response.json(await this.fixtureSnapshot());
        default: return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 204 });
    }
    if (path !== "/mcp") return super.fetch(request);
    const id = request.headers.get("x-vm2-fixture-request");
    if (!id || !uuid.test(id) || this.requests.has(id) || this.requests.size >= 32) {
      throw new Error("Uncorrelated fixture MCP request");
    }
    const row = { arrived: true, aborted: false, returned: false, arrivedAtMs: Date.now(), abortedAtMs: null as number | null };
    this.requests.set(id, row);
    this.counts.arrivals++;
    const observeAbort = () => { row.aborted = true; row.abortedAtMs = Date.now(); this.counts.aborts++; };
    if (request.signal.aborted) observeAbort();
    else request.signal.addEventListener("abort", observeAbort, { once: true });
    const barrier = this.armed;
    try {
      if (barrier?.id === id) {
        barrier.arrived.resolve();
        try { await barrier.resume.promise; }
        finally { if (this.armed === barrier) this.armed = null; }
      }
      return await super.fetch(request);
    } finally { row.returned = true; }
  }
}
