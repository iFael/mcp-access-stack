import type { BrowserVm2CloseInput } from "../../../packages/mcp-core/src/browser-only-mcp-close-contract.js";
import { describe, expect, it } from "@jest/globals";
import {
  createAgentUnavailableMcpResponse,
  createMcpControlPlane,
  getMcpResponseDiagnostic,
  isDedicatedBrowserOnlyReadResponse,
  type EdgeExecutionTransport,
} from "../src/control-plane/mcp-control-plane.js";
import { MCP_APP_MIME_TYPE, USER_MESSAGES_CARD_URI } from "../src/control-plane/user-messages-card.js";
import { PROGRESS_CARD_URI } from "../src/control-plane/progress-card.js";
import { PULL_REQUEST_CARD_URI } from "../src/control-plane/pull-request-card.js";
import type { AuthenticatedEdgePrincipal } from "@mcp-access-stack/edge-protocol";
import { browserVm2ReadDeadline } from "../../../packages/mcp-core/src/browser-only-mcp-read-contract.js";

const principal: AuthenticatedEdgePrincipal = {
  subject: "owner:test",
  scopes: ["mcp:tools"],
  ownerScope: "owner",
};

const manifest = [
  {
    name: "list_workspaces",
    description: "Lists enabled workspaces.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_workspace_context",
    description: "Returns workspace context.",
    inputSchema: {
      type: "object",
      properties: { workspaceId: { type: "string" } },
      required: ["workspaceId"],
      additionalProperties: false,
    },
  },
] as const;

const catalogMetadata = {
  contractRevision: "contract-test",
  toolSetRevision: "toolset-stable",
  toolCount: manifest.length,
  serverVersion: "0.0.0-control-plane-test",
} as const;

const serverIdentity = {
  name: "vs-code-gpt",
  version: catalogMetadata.serverVersion,
} as const;

class FakeExecutionTransport implements EdgeExecutionTransport {
  ready = false;
  generation: number | null = null;
  recoverOnWait = false;
  waitUntilReadyCalls = 0;
  forwardedCalls: Array<{ body: unknown; principal: AuthenticatedEdgePrincipal }> = [];

  isReady(): boolean {
    return this.ready;
  }

  getGeneration(): number | null {
    return this.generation;
  }

  async waitUntilReady(): Promise<boolean> {
    this.waitUntilReadyCalls += 1;
    if (!this.recoverOnWait) return false;
    this.ready = true;
    this.generation = 99;
    return true;
  }

  async execute(body: unknown, caller: AuthenticatedEdgePrincipal): Promise<Response> {
    this.forwardedCalls.push({ body, principal: caller });
    const request = body as { id?: unknown };
    return jsonResponse({
      jsonrpc: "2.0",
      id: request.id ?? null,
      result: {
        content: [{ type: "text", text: "executed" }],
      },
    });
  }
}

describe("Edge MCP control plane availability", () => {
  it("blocks the native and legacy B open while OFF without retargeting ordinary browser opens", async () => {
    const execution = new FakeExecutionTransport();
    execution.ready = true;
    const localCalls: unknown[] = [];
    const controlPlane = createMcpControlPlane({
      manifest: [...manifest, { name: "browser_open" }, { name: "browser_open_authorized_site" }],
      catalogMetadata, serverIdentity,
      authenticator: { authenticate: async () => ({ ...principal, userId: "fixture-owner" }) },
      localTools: { handle: async body => { localCalls.push(body); return null; } },
      execution,
    });
    const call = (name: string, args: unknown) => controlPlane.handle(new Request("https://edge.example/mcp", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "fixture-open", method: "tools/call", params: { name, arguments: args } }),
    }));
    const managedInput = { siteId: "synthetic-registered-site", purpose: "read-report" };
    for (const name of ["browser_open", "browser_open_authorized_site"]) {
      const b = await (await call(name, { ...managedInput, browserMode: "browser-only" })).json();
      expect(b).toMatchObject({ error: { data: { code: "BROWSER_ONLY_SITE_OPEN_UNAVAILABLE" } } });
      expect(b).not.toHaveProperty("result");
    }
    expect(localCalls).toEqual([]);
    expect(execution.forwardedCalls).toEqual([]);

    const ordinary = [
      { name: "browser_open", arguments: { browserMode: "personal", url: "https://ordinary.fixture.test/" } },
      { name: "browser_open_authorized_site", arguments: managedInput },
    ];
    for (const input of ordinary) {
      const a = await (await call(input.name, input.arguments)).json();
      expect(a).toMatchObject({ result: { content: expect.arrayContaining([{ type: "text", text: "executed" }]) } });
    }
    expect(localCalls).toHaveLength(2);
    expect(execution.forwardedCalls.map(forwarded => forwarded.body)).toMatchObject(ordinary.map(params => ({ params })));
  });

  it("routes an explicit B site selector only to the installed private opener", async () => {
    const execution = new FakeExecutionTransport();
    execution.ready = true;
    const delegated: unknown[] = [];
    const owner = { ...principal, userId: "fixture-owner" };
    // Here opening is deliberately unavailable; no browser, grant or task
    // is invented in this control-plane routing test.
    const privateComposition = {
      async browserOnlyOpen(input: unknown, caller: AuthenticatedEdgePrincipal) {
        delegated.push({ input, caller });
        return null;
      },
    };
    const controlPlane = createMcpControlPlane({
      manifest: [...manifest, { name: "browser_open" }, { name: "browser_open_authorized_site" }],
      catalogMetadata, serverIdentity,
      authenticator: { authenticate: async () => owner },
      localTools: { handle: async () => { throw new Error("B must not use A"); } },
      execution,
      ...privateComposition,
    });
    const selected = {
      browserMode: "browser-only", siteId: "fixture-report",
      operationId: "86000000-0000-4000-8000-000000000001",
    };
    for (const [name, args] of [
      ["browser_open", { ...selected, url: "https://example.invalid/" }],
      ["browser_open_authorized_site", selected],
      ["browser_open", selected],
    ] as const) {
      const response = await controlPlane.handle(new Request("https://edge.example/mcp", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }));
      expect(await response.json()).toHaveProperty("error");
    }
    expect(delegated).toEqual([{ input: selected, caller: owner }]);
    expect(execution.forwardedCalls).toEqual([]);
  });

  it("never relays explicit B operations for which no native contract is available", async () => {
    const execution = new FakeExecutionTransport();
    execution.ready = true;
    const localCalls: unknown[] = [];
    const unsupported = ["browser_tabs", "browser_screenshot", "browser_close_tab"];
    const controlPlane = createMcpControlPlane({
      manifest: [...manifest, ...unsupported.map(name => ({ name }))],
      catalogMetadata, serverIdentity,
      authenticator: { authenticate: async () => ({ ...principal, userId: "fixture-owner" }) },
      localTools: { handle: async body => { localCalls.push(body); return null; } },
      execution,
    });
    for (const name of unsupported) {
      const response = await controlPlane.handle(mcpRequest(jsonRpc(1, "tools/call", {
        name, arguments: { browserMode: "browser-only" },
      })));
      expect(await response.json()).toMatchObject({
        error: { data: { code: "BROWSER_ONLY_OPERATION_UNAVAILABLE" } },
      });
    }
    expect(localCalls).toEqual([]);
    expect(execution.forwardedCalls).toEqual([]);

    const ordinary = await controlPlane.handle(mcpRequest(jsonRpc(1, "tools/call", {
      name: "browser_screenshot", arguments: { tabId: "ordinary-tab" },
    })));
    expect(await ordinary.json()).toHaveProperty("result");
    expect(localCalls).toHaveLength(1);
    expect(execution.forwardedCalls).toHaveLength(1);
  });

  it("points a successful B open at its own viewer instead of legacy follow-up tools", async () => {
    const execution = new FakeExecutionTransport();
    const controlPlane = createMcpControlPlane({
      manifest: [...manifest, { name: "browser_open", _meta: { "io.github.ifael/next-step": "Call browser_snapshot." } }],
      catalogMetadata, serverIdentity,
      authenticator: { authenticate: async () => ({ ...principal, userId: "fixture-owner" }) },
      execution,
      browserOnlyOpen: async () => ({ tab: {
        tabId: "b-tab", ownership: "mcp", purpose: "authorized", reusable: false, protected: true,
        sticky: false, createdAt: "now", lastUsedAt: "now", viewerUrl: "https://edge.example/viewer/b-tab",
      } }),
    });
    const response = await controlPlane.handle(mcpRequest(jsonRpc(1, "tools/call", {
      name: "browser_open",
      arguments: { browserMode: "browser-only", siteId: "fixture-report", operationId: "86000000-0000-4000-8000-000000000001" },
    })));
    const body = await response.json();
    expect(body).toMatchObject({ result: {
      structuredContent: { tab: { viewerUrl: "https://edge.example/viewer/b-tab" } },
      content: expect.arrayContaining([{ type: "text", text: expect.stringContaining("Open the VM2 viewerUrl") }]),
    } });
    expect(JSON.stringify(body)).not.toContain("browser_snapshot");
  });

  it("serves only explicitly granted VM2 reads and never relays this tool", async () => {
    const execution = new FakeExecutionTransport();
    execution.ready = true;
    const localCalls: unknown[] = [];
    const calls: unknown[] = [];
    let owner = true;
    let allowed = false;
    let atFence: () => boolean = () => allowed;
    let finishes = 0;
    const toolName = "browser_vm2_read";
    const reservedNativeId = "86000000-0000-4000-8000-000000000099";
    const openOperationId = "86000000-0000-4000-8000-000000000001";
    const tabRef = "vm2-tab:" + openOperationId;
    const controlPlane = createMcpControlPlane({
      manifest: [...manifest, { name: toolName }, { name: "browser_screenshot" }],
      catalogMetadata, serverIdentity, execution,
      authenticator: { authenticate: async () => owner ? { ...principal, userId: "fixture-owner" }
        : { ...principal, userId: "fixture-other", ownerScope: "user" } },
      localTools: { handle: async body => { localCalls.push(body); return null; } },
      finishToolCall: async (_body, _principal, response) => { finishes++; return response; },
      blockLegacyBrowserTab: async tabId => tabId === reservedNativeId,
      browserOnlyRead: async (input, caller, _request, _signal, emit) => {
        calls.push({ input, caller });
        if (!allowed) return false;
        return emit(input.operation === "tabs" ? { operation: "tabs", tabRefs: [tabRef] }
          : { operation: "screenshot", tabId: tabRef, jpeg: Uint8Array.of(255, 216, 255, 217) }, atFence);
      },
    });
    const captureId = "86000000-0000-4000-8000-000000000002";
    const tabs = { operation: "tabs", openOperationId };
    const shot = { operation: "screenshot", openOperationId, captureId };
    const requestRead = (args: unknown) => controlPlane.handle(mcpRequest(jsonRpc(1, "tools/call", {
      name: toolName, arguments: args,
    })));
    const call = async (args: unknown) => (await requestRead(args)).json();
    const unavailable = { error: { data: { code: "BROWSER_ONLY_OPERATION_UNAVAILABLE" } } };
    owner = false;
    expect(await call(tabs)).toMatchObject(unavailable);
    owner = true;
    for (const malformed of [{ ...tabs, runtimeId: "vm1" }, { ...tabs, captureId },
      { operation: "screenshot", openOperationId }, { ...shot, path: "/tmp/image" }]) {
      expect(await call(malformed)).toMatchObject(unavailable);
    }
    expect(calls).toEqual([]);
    expect(await call(tabs)).toMatchObject(unavailable);
    allowed = true;
    expect(await call(tabs)).toMatchObject({ result: { structuredContent: { operation: "tabs", tabRefs: [tabRef] } } });
    const captured = await call(shot);
    expect(captured).toMatchObject({ result: {
      structuredContent: { operation: "screenshot", tabId: tabRef, mimeType: "image/jpeg", sizeBytes: 4 },
      content: expect.arrayContaining([{ type: "image", mimeType: "image/jpeg", data: "/9j/2Q==" }]),
    } });
    expect(captured).not.toHaveProperty("result.structuredContent.path");
    expect(captured).not.toHaveProperty("result.structuredContent.imageContent");
    const priorCalls = calls.length;
    const waiting = await requestRead({ ...shot, captureId: "86000000-0000-4000-8000-000000000003" });
    expect(isDedicatedBrowserOnlyReadResponse(waiting)).toBe(true);
    expect(waiting.headers.get("cache-control")).toBe("no-store");
    expect(calls.length).toBe(priorCalls); // No pull from response creation or postprocessing.
    const consent = 2_000, lease = 4_000, bearer = 5_000;
    let now = 1_999;
    const expiresAtMs = browserVm2ReadDeadline(now, lease, bearer, consent);
    expect(expiresAtMs).toBe(consent);
    atFence = () => expiresAtMs !== null && now < expiresAtMs;
    now = consent; // A valid lease/bearer cannot extend the expired consent.
    expect(await waiting.json()).toMatchObject(unavailable);
    expect(await call(tabs)).toMatchObject(unavailable);
    const cancelled = await requestRead({ ...shot, captureId: "86000000-0000-4000-8000-000000000004" });
    await cancelled.body?.cancel();
    expect(calls.length).toBe(priorCalls + 2);
    for (const tabId of [tabRef, reservedNativeId]) {
      const legacy = await controlPlane.handle(mcpRequest(jsonRpc(2, "tools/call", {
        name: "browser_screenshot", arguments: { tabId },
      })));
      expect(await legacy.json()).toMatchObject(unavailable);
    }
    expect(localCalls).toEqual([]);
    expect(execution.forwardedCalls).toEqual([]);
    expect(finishes).toBe(0);
    await controlPlane.handle(mcpRequest(jsonRpc(2, "tools/call", {
      name: "browser_screenshot", arguments: { tabId: "legitimate-a-tab" },
    })));
    expect(localCalls).toHaveLength(1);
    expect(execution.forwardedCalls).toHaveLength(1);
  });

  it("reserves authenticated VM2 close before fallthrough and only returns the same recorded result", async () => {
    const execution = new FakeExecutionTransport();
    execution.ready = true;
    let owner = true, enabled = true, outcome: "denied" | "unconfirmed" | "closed" = "denied";
    let generic = 0, commits = 0;
    const calls: unknown[] = [];
    const tool = "browser_vm2_close";
    const open = "86000000-0000-4000-8000-000000000001";
    const alias = "vm2-tab:" + open;
    const close = "86000000-0000-4000-8000-000000000002";
    const normal = { tabId: alias, closeOperationId: close };
    const receipt = new Map<string, BrowserVm2CloseInput>();
    const control = () => createMcpControlPlane({
      manifest: [...manifest, ...(enabled ? [{ name: tool }] : []), { name: "browser_close_tab" }],
      serverIdentity, catalogMetadata, execution,
      authenticator: { authenticate: async () => ({ ...principal, userId: "fixture-owner", ownerScope: owner ? "owner" : "user" }) },
      localTools: { handle: async () => { generic++; return null; } },
      finishToolCall: async (_body, _principal, response) => { generic++; return response; },
      browserOnlyClose: async (input, _actor, _request, signal, emit) => {
        calls.push(input);
        if (!owner || signal.aborted) return false;
        if (outcome === "unconfirmed") throw new Error("private transport never echoed");
        if (outcome !== "closed" || input.tabId !== alias) return false;
        if (!receipt.has(input.closeOperationId)) { commits++; receipt.set(input.closeOperationId, input); }
        return receipt.get(input.closeOperationId)?.tabId === input.tabId && emit(() => owner && enabled, "browser-slot-off");
      },
    });
    const call = (args: unknown, name = tool) => {
      const request = mcpRequest(jsonRpc(1, "tools/call", { name, arguments: args }));
      // Node's injected Request.json parses in the host realm, outside Jest's
      // module realm. Decode the real bytes in the receiving realm, as on Edge.
      Object.defineProperty(request, "json", { value: async () => JSON.parse(await request.text()) });
      return control().handle(request);
    };
    const unavailable = { error: { data: { code: "BROWSER_ONLY_OPERATION_UNAVAILABLE" } } };
    enabled = false;
    expect(await (await call(normal)).json()).toMatchObject(unavailable);
    enabled = true; owner = false;
    expect(await (await call(normal)).json()).toMatchObject(unavailable);
    owner = true;
    for (const invalid of [{ ...normal, mcpClose: true }, { ...normal, ownerScope: "owner" }, { ...normal, tabId: open },
      { ...normal, targetRuntime: "A" }, { ...normal, closeOperationId: open }]) {
      expect(await (await call(invalid)).json()).toMatchObject(unavailable);
    }
    expect(calls).toEqual([]);
    expect(await (await call(normal, "browser_close_tab")).json()).toMatchObject(unavailable);
    expect(await (await call(normal)).json()).toMatchObject(unavailable);
    outcome = "unconfirmed";
    const lost = await call(normal);
    expect(lost.headers.get("cache-control")).toBe("no-store");
    expect(isDedicatedBrowserOnlyReadResponse(lost)).toBe(true);
    expect(await lost.json()).toMatchObject(unavailable);
    expect(commits).toBe(0);
    outcome = "closed";
    const priorCalls = calls.length;
    const held = await call(normal);
    expect(isDedicatedBrowserOnlyReadResponse(held)).toBe(true);
    expect(calls).toHaveLength(priorCalls); // Acquiring a Response neither dispatches nor enqueues success.
    owner = false; // Consent can change before downstream consumes the held response.
    expect(await held.json()).toMatchObject(unavailable);
    expect(calls).toHaveLength(priorCalls + 1); // Only consumption reaches the close adapter.
    expect(commits).toBe(0);
    owner = true;
    const cancelled = await call(normal);
    if (!cancelled.body) throw new Error("Expected dedicated close stream");
    await cancelled.body.cancel();
    expect(calls).toHaveLength(priorCalls + 1); // Cancel before pull dispatches nothing.
    expect(commits).toBe(0);
    for (const _same of [0, 1]) {
      expect(await (await call(normal)).json()).toMatchObject({
        result: { structuredContent: { tabId: alias, completed: true } },
      });
    }
    expect(commits).toBe(1);
    expect(await (await call({ ...normal, tabId: "vm2-tab:86000000-0000-4000-8000-000000000003" })).json()).toMatchObject(unavailable);
    expect(await (await call({ tabId: "vm2-tab:86000000-0000-4000-8000-000000000003",
      closeOperationId: "86000000-0000-4000-8000-000000000004" })).json()).toMatchObject(unavailable);
    expect(commits).toBe(1);
    expect(generic).toBe(0);
    expect(execution.forwardedCalls).toEqual([]);
  });

  it("uses one diagnostic-aware AGENT_UNAVAILABLE response factory", async () => {
    const response = createAgentUnavailableMcpResponse({ jsonrpc: "2.0", id: 77, method: "tools/call" });
    expect(response.status).toBe(200);
    expect(await response.clone().json()).toMatchObject({
      jsonrpc: "2.0",
      id: 77,
      error: {
        code: -32001,
        data: { code: "AGENT_UNAVAILABLE" },
      },
    });
    expect(getMcpResponseDiagnostic(response)).toEqual({
      mcpErrorCode: -32001,
      mcpErrorDataCode: "AGENT_UNAVAILABLE",
    });
  });

  it("uses a transport reconnect grace before returning AGENT_UNAVAILABLE", async () => {
    const execution = new FakeExecutionTransport();
    execution.recoverOnWait = true;
    const controlPlane = createMcpControlPlane({
      authenticator: { authenticate: async () => principal },
      execution,
      manifest,
      catalogMetadata,
      serverIdentity,
    });

    const response = await controlPlane.handle(mcpRequest(jsonRpc(70, "tools/call", {
      name: "list_workspaces",
      arguments: {},
    })));

    expect(execution.waitUntilReadyCalls).toBe(1);
    expect(execution.forwardedCalls).toHaveLength(1);
    expect(await response.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 70,
      result: { content: [{ text: "executed" }, { text: expect.stringMatching(/^Card: /u) }] },
    });
  });

  it("keeps discovery stable while execution disconnects and reconnects", async () => {
    const execution = new FakeExecutionTransport();
    const controlPlane = createMcpControlPlane({
      authenticator: { authenticate: async () => principal },
      execution,
      manifest,
      catalogMetadata,
      serverIdentity,
    });

    const initialized = await controlPlane.handle(mcpRequest(jsonRpc(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "offline-client", version: "1.0.0" },
    })));
    expect(initialized.status).toBe(200);
    expect(getMcpResponseDiagnostic(initialized)).toEqual({
      catalogContractRevision: catalogMetadata.contractRevision,
      toolSetRevision: catalogMetadata.toolSetRevision,
      toolCount: catalogMetadata.toolCount,
      serverVersion: catalogMetadata.serverVersion,
    });
    expect((await initialized.json()) as Record<string, unknown>).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { serverInfo: serverIdentity },
    });

    const before = await controlPlane.handle(mcpRequest(jsonRpc(2, "tools/list", {})));
    expect(before.status).toBe(200);
    const beforeBody = await before.json() as {
      result: { tools: Array<{ name: string }>; _meta?: Record<string, unknown> };
    };
    expect(beforeBody.result.tools.map((tool) => tool.name)).toEqual(manifest.map((tool) => tool.name));
    expect(beforeBody.result._meta?.["io.github.ifael/mcp-tool-catalog"]).toEqual(catalogMetadata);
    expect(getMcpResponseDiagnostic(before)).toEqual({
      catalogContractRevision: catalogMetadata.contractRevision,
      toolSetRevision: catalogMetadata.toolSetRevision,
      toolCount: catalogMetadata.toolCount,
      serverVersion: catalogMetadata.serverVersion,
    });

    const unavailable = await controlPlane.handle(mcpRequest(jsonRpc(3, "tools/call", {
      name: "list_workspaces",
      arguments: {},
    })));
    expect(unavailable.status).toBe(200);
    expect(await unavailable.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 3,
      error: {
        code: -32001,
        message: "Execution backend unavailable",
        data: { code: "AGENT_UNAVAILABLE" },
      },
    });
    expect(getMcpResponseDiagnostic(unavailable)).toEqual({
      mcpErrorCode: -32001,
      mcpErrorDataCode: "AGENT_UNAVAILABLE",
    });
    expect(execution.waitUntilReadyCalls).toBe(1);
    expect(execution.forwardedCalls).toHaveLength(0);

    const secondClient = createMcpControlPlane({
      authenticator: { authenticate: async () => principal },
      execution,
      manifest,
      catalogMetadata,
      serverIdentity,
    });
    const secondInitialize = await secondClient.handle(mcpRequest(jsonRpc(4, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "new-offline-client", version: "1.0.0" },
    })));
    expect(secondInitialize.status).toBe(200);
    const secondDiscovery = await secondClient.handle(mcpRequest(jsonRpc(5, "tools/list", {})));
    const secondBody = await secondDiscovery.json() as {
      result: { tools: Array<{ name: string }>; _meta?: Record<string, unknown> };
    };
    expect(secondBody.result.tools).toEqual(beforeBody.result.tools);
    expect(secondBody.result._meta).toEqual(beforeBody.result._meta);

    execution.ready = true;
    execution.generation = 98;

    const after = await controlPlane.handle(mcpRequest(jsonRpc(6, "tools/list", {})));
    const afterBody = await after.json() as {
      result: { tools: Array<{ name: string }>; _meta?: Record<string, unknown> };
    };
    expect(afterBody.result.tools).toEqual(beforeBody.result.tools);
    expect(afterBody.result._meta).toEqual(beforeBody.result._meta);
    expect(getMcpResponseDiagnostic(after)).toEqual({
      catalogContractRevision: catalogMetadata.contractRevision,
      toolSetRevision: catalogMetadata.toolSetRevision,
      toolCount: catalogMetadata.toolCount,
      serverVersion: catalogMetadata.serverVersion,
      connectionGeneration: 98,
    });

    const executed = await controlPlane.handle(mcpRequest(jsonRpc(7, "tools/call", {
      name: "list_workspaces",
      arguments: {},
    })));
    expect(executed.status).toBe(200);
    expect(execution.forwardedCalls).toHaveLength(1);
    expect(execution.forwardedCalls[0]?.principal).toEqual(principal);
  });

  it("runs local tool handlers before execution readiness", async () => {
    const execution = new FakeExecutionTransport();
    let receivedRequest = false;
    const controlPlane = createMcpControlPlane({
      authenticator: { authenticate: async () => principal },
      execution,
      manifest,
      catalogMetadata,
      serverIdentity,
      localTools: {
        handle: async (body, caller, request) => {
          receivedRequest = request instanceof Request;
          expect(caller).toEqual(principal);
          expect(body).toMatchObject({
            method: "tools/call",
            params: { name: "list_workspaces" },
          });
          return jsonResponse({
            jsonrpc: "2.0",
            id: 9,
            result: { content: [{ type: "text", text: "local" }] },
          });
        },
      },
    });

    const response = await controlPlane.handle(mcpRequest(jsonRpc(9, "tools/call", {
      name: "list_workspaces",
      arguments: {},
    })));

    expect(receivedRequest).toBe(true);
    expect(execution.waitUntilReadyCalls).toBe(0);
    expect(execution.forwardedCalls).toHaveLength(0);
    expect(await response.json()).toMatchObject({
      result: { content: [{ text: "local" }, { text: expect.stringMatching(/^Card: /u) }] },
    });
  });

  it("finishes every tool call, answered locally, relayed or unavailable, and nothing else", async () => {
    const execution = new FakeExecutionTransport();
    const finished: string[] = [];
    const controlPlane = createMcpControlPlane({
      authenticator: { authenticate: async () => principal },
      execution,
      manifest: [...manifest, { name: "get_operation_guide" }, { name: "read_file" }],
      catalogMetadata,
      serverIdentity,
      localTools: {
        handle: async (body) => (body as { params: { name: string } }).params.name === "get_operation_guide"
          ? jsonResponse({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "guide" }] } })
          : null,
      },
      finishToolCall: async (body, caller, response, request) => {
        expect(caller).toEqual(principal);
        expect(request).toBeInstanceOf(Request);
        finished.push((body as { params: { name: string } }).params.name);
        const result = await response.json() as { result?: { content?: unknown[] } };
        result.result?.content?.push({ type: "text", text: "note" });
        return jsonResponse(result);
      },
    });

    const local = await controlPlane.handle(mcpRequest(jsonRpc(1, "tools/call", { name: "get_operation_guide", arguments: {} })));
    expect(await local.json()).toMatchObject({ result: { content: [{ text: "guide" }, { text: expect.stringMatching(/^Card: /u) }, { text: "note" }] } });
    await controlPlane.handle(mcpRequest(jsonRpc(2, "tools/call", { name: "read_file", arguments: {} })));
    execution.ready = true;
    execution.generation = 1;
    await controlPlane.handle(mcpRequest(jsonRpc(3, "tools/call", { name: "read_file", arguments: {} })));
    await controlPlane.handle(mcpRequest(jsonRpc(4, "ping", {})));
    expect(finished).toEqual(["get_operation_guide", "read_file", "read_file"]);
  });

  it("distinguishes a tool absent from the active catalog from an unavailable execution plane", async () => {
    const execution = new FakeExecutionTransport();
    let localCalls = 0;
    const controlPlane = createMcpControlPlane({
      authenticator: { authenticate: async () => principal },
      execution, manifest, catalogMetadata, serverIdentity,
      localTools: { handle: async () => { localCalls++; return null; } },
    });
    for (const ready of [false, true]) {
      execution.ready = ready;
      const result = await controlPlane.handle(mcpRequest(jsonRpc(11, "tools/call", {
        name: "retired_tool", arguments: {},
      })));
      expect(await result.json()).toMatchObject({
        error: { code: -32602, data: {
          code: "TOOL_NOT_IN_ACTIVE_CATALOG",
          contractRevision: catalogMetadata.contractRevision,
        } },
      });
      expect(getMcpResponseDiagnostic(result)).toMatchObject({
        mcpErrorDataCode: "TOOL_NOT_IN_ACTIVE_CATALOG",
        catalogContractRevision: catalogMetadata.contractRevision,
      });
    }
    expect(localCalls).toBe(0);
    expect(execution.waitUntilReadyCalls).toBe(0);
    expect(execution.forwardedCalls).toHaveLength(0);
  });

  it("keeps ping and notifications/initialized local while execution is offline", async () => {
    const execution = new FakeExecutionTransport();
    const controlPlane = createMcpControlPlane({
      authenticator: { authenticate: async () => principal },
      execution,
      manifest,
      catalogMetadata,
      serverIdentity,
    });

    const ping = await controlPlane.handle(mcpRequest(jsonRpc(10, "ping", {})));
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ jsonrpc: "2.0", id: 10, result: {} });

    const initializedNotification = await controlPlane.handle(mcpRequest({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }));
    expect(initializedNotification.status).toBe(204);

    expect(execution.waitUntilReadyCalls).toBe(0);
    expect(execution.forwardedCalls).toHaveLength(0);
  });
});

function jsonRpc(id: number, method: string, params: unknown) {
  return { jsonrpc: "2.0", id, method, params };
}

function mcpRequest(body: unknown): Request {
  return new Request("https://edge.example/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer test-token",
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("Edge MCP control plane instructions", () => {
  it("returns server instructions on initialize only when configured", async () => {
    const initialize = mcpRequest(jsonRpc(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "instructions-client", version: "1.0.0" },
    }));
    const base = {
      authenticator: { authenticate: async () => principal },
      execution: new FakeExecutionTransport(),
      manifest,
      catalogMetadata,
      serverIdentity,
    };

    const withInstructions = await createMcpControlPlane({ ...base, instructions: "Use the guide." })
      .handle(initialize.clone());
    expect(await withInstructions.json()).toMatchObject({ result: { instructions: "Use the guide." } });

    const without = await createMcpControlPlane(base).handle(initialize);
    const body = await without.json() as { result: Record<string, unknown> };
    expect(body.result).not.toHaveProperty("instructions");
  });
});

describe("Edge MCP control plane reply card", () => {
  const initialize = () => mcpRequest(jsonRpc(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "card-client", version: "1.0.0" },
  }));
  const withCard = [
    ...manifest,
    {
      name: "browser_user_messages",
      inputSchema: { type: "object" },
      _meta: { ui: { resourceUri: USER_MESSAGES_CARD_URI }, "openai/outputTemplate": USER_MESSAGES_CARD_URI },
    },
  ];

  it("serves the card the catalog points at, without asking the companion", async () => {
    const execution = new FakeExecutionTransport();
    const controlPlane = createMcpControlPlane({
      authenticator: { authenticate: async () => principal },
      execution,
      manifest: withCard,
      catalogMetadata,
      serverIdentity,
    });

    expect(await (await controlPlane.handle(initialize())).json()).toMatchObject({
      result: { capabilities: { tools: { listChanged: false }, resources: {} } },
    });
    const listed = await (await controlPlane.handle(mcpRequest(jsonRpc(2, "resources/list", {})))).json() as {
      result: { resources: Array<Record<string, unknown>> };
    };
    expect(listed.result.resources).toEqual([expect.objectContaining({ uri: USER_MESSAGES_CARD_URI, mimeType: MCP_APP_MIME_TYPE })]);
    expect(listed.result.resources[0]).not.toHaveProperty("text");
    expect(await (await controlPlane.handle(mcpRequest(jsonRpc(3, "resources/templates/list", {})))).json())
      .toMatchObject({ result: { resourceTemplates: [] } });

    const read = await (await controlPlane.handle(mcpRequest(jsonRpc(4, "resources/read", { uri: USER_MESSAGES_CARD_URI })))).json() as {
      result: { contents: Array<Record<string, unknown>> };
    };
    expect(read.result.contents).toEqual([expect.objectContaining({
      uri: USER_MESSAGES_CARD_URI,
      mimeType: MCP_APP_MIME_TYPE,
      text: expect.stringContaining("browser_user_reply"),
      _meta: expect.objectContaining({ ui: expect.objectContaining({ prefersBorder: false }) }),
    })]);
    expect(await (await controlPlane.handle(mcpRequest(jsonRpc(5, "resources/read", { uri: "ui://other.html" })))).json())
      .toMatchObject({ error: { code: -32002 } });
    expect(execution.forwardedCalls).toHaveLength(0);
  });

  it("reads previous card URIs referenced by existing conversations after a catalog upgrade", async () => {
    const execution = new FakeExecutionTransport();
    const currentCards = [
      ...withCard,
      { name: "browser_progress", _meta: { ui: { resourceUri: PROGRESS_CARD_URI } } },
      { name: "github_get_pull_request", _meta: { ui: { resourceUri: PULL_REQUEST_CARD_URI } } },
    ];
    const controlPlane = createMcpControlPlane({
      authenticator: { authenticate: async () => principal },
      execution,
      manifest: currentCards,
      catalogMetadata,
      serverIdentity,
    });

    const listed = await (await controlPlane.handle(mcpRequest(jsonRpc(6, "resources/list", {})))).json() as {
      result: { resources: Array<{ uri: string }> };
    };
    expect(listed.result.resources.map((r) => r.uri)).toEqual([
      USER_MESSAGES_CARD_URI, PROGRESS_CARD_URI, PULL_REQUEST_CARD_URI,
    ]);
    for (const uri of ["ui://mcp-v3/user-messages-v10.html",
      "ui://mcp-v3/progress-v9.html", "ui://mcp-v3/pull-request-v5.html"]) {
      const read = await (await controlPlane.handle(mcpRequest(jsonRpc(7, "resources/read", { uri })))).json() as {
        result?: { contents: Array<{ uri: string; mimeType: string; text: string }> };
        error?: { code: number };
      };
      expect(read.error).toBeUndefined();
      expect(read.result?.contents).toEqual([expect.objectContaining({
        uri, mimeType: MCP_APP_MIME_TYPE, text: expect.stringContaining("ui/initialize"),
      })]);
    }
    expect(execution.forwardedCalls).toHaveLength(0);
  });

  it("leaves a catalog without cards exactly as before", async () => {
    const execution = new FakeExecutionTransport();
    execution.ready = true;
    const controlPlane = createMcpControlPlane({
      authenticator: { authenticate: async () => principal },
      execution,
      manifest,
      catalogMetadata,
      serverIdentity,
    });
    const body = await (await controlPlane.handle(initialize())).json() as { result: { capabilities: Record<string, unknown> } };
    expect(body.result.capabilities).not.toHaveProperty("resources");
    await controlPlane.handle(mcpRequest(jsonRpc(2, "resources/list", {})));
    expect(execution.forwardedCalls).toHaveLength(1);
  });
});
