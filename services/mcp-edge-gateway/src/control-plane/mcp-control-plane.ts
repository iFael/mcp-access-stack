import type { AuthenticatedEdgePrincipal } from "@mcp-access-stack/edge-protocol";
import { BROWSER_VM2_READ_TOOL, BROWSER_VM2_TAB_REF_PREFIX, browserVm2ReadOutputSchema, browserVm2TabRef,
  readBrowserVm2Input, type BrowserVm2ReadInput } from
  "../../../../packages/mcp-core/src/browser-only-mcp-read-contract.js";
import { BROWSER_VM2_CLOSE_TOOL, BROWSER_VM2_CLOSE_NEXT_STEP, readBrowserVm2CloseInput, type BrowserVm2CloseInput } from
  "../../../../packages/mcp-core/src/browser-only-mcp-close-contract.js";
import { MAX_BROWSER_ONLY_JPEG_BYTES } from "../../../../packages/mcp-core/src/browser-only-frame-wire.js";
import { EdgeAuthenticationError, type EdgeAuthenticator } from "./auth.js";
import { attachNextStep, nextStepsOf, PLAN_CARD_REMINDER } from "./next-step.js";
import { acceptsVm2OpenSse, readBrowserOnlyOpen, vm2OpenEventStream,
  type EdgeBrowserOnlyOpenInput, type Vm2OpenSseWire } from "./browser-only-open-sse.js";
import { uiResourceForRead, uiResourcesForManifest } from "./user-messages-card.js";

const MCP_TOOL_CATALOG_META_KEY = "io.github.ifael/mcp-tool-catalog";
const AGENT_UNAVAILABLE_ERROR_CODE = -32001;
const BROWSER_ONLY_OPEN_NEXT_STEPS = new Map([["browser_open",
  "Open the VM2 viewerUrl if present. Do not use managed or personal browser tools with this tab.",
]]);

type EdgeMcpResponseDiagnostic = {
  mcpErrorCode?: number;
  mcpErrorDataCode?: string;
  catalogContractRevision?: string;
  toolSetRevision?: string;
  toolCount?: number;
  serverVersion?: string;
  connectionGeneration?: number;
};

const responseDiagnostics = new WeakMap<Response, EdgeMcpResponseDiagnostic>();

export function getMcpResponseDiagnostic(response: Response): EdgeMcpResponseDiagnostic | undefined {
  return responseDiagnostics.get(response);
}

export interface EdgeExecutionTransport {
  isReady(): boolean;
  getGeneration(): number | null;
  waitUntilReady?(): Promise<boolean>;
  execute(
    body: unknown,
    principal: AuthenticatedEdgePrincipal,
    request?: Request,
  ): Promise<Response>;
}

export interface EdgeMcpToolDescriptor {
  name: string;
  title?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
  execution?: unknown;
  [key: string]: unknown;
}

export interface EdgeMcpCatalog {
  manifest: readonly EdgeMcpToolDescriptor[];
  catalogMetadata: Readonly<Record<string, unknown>>;
  serverIdentity: Readonly<{ name: string; version: string }>;
}

export interface EdgeLocalMcpToolHandler {
  handle(
    body: unknown,
    principal: AuthenticatedEdgePrincipal,
    request?: Request,
  ): Promise<Response | null>;
}

// Runs on every tools/call response, wherever the call was answered, before it
// returns to the agent.
export type EdgeToolCallFinisher = (
  body: unknown,
  principal: AuthenticatedEdgePrincipal,
  response: Response,
  request?: Request,
) => Promise<Response>;

export interface EdgeMcpControlPlaneOptions extends EdgeMcpCatalog {
  authenticator: EdgeAuthenticator;
  execution: EdgeExecutionTransport;
  localTools?: EdgeLocalMcpToolHandler;
  /** Trusted composition only. Absent means all explicit B opens remain OFF. */
  browserOnlyOpen?: (input: EdgeBrowserOnlyOpenInput, principal: AuthenticatedEdgePrincipal,
    request: Request, openWire?: Vm2OpenSseWire<EdgeBrowserOnlyOpenResult>) => Promise<EdgeBrowserOnlyOpenResult | null>;
  browserOnlyOpenSse?: true;
  browserOnlyRead?: (input: BrowserVm2ReadInput, principal: AuthenticatedEdgePrincipal,
    request: Request, signal: AbortSignal, emit: BrowserOnlyMcpEmitter) => Promise<boolean>;
  browserOnlyClose?: (input: BrowserVm2CloseInput, principal: AuthenticatedEdgePrincipal,
    request: Request, signal: AbortSignal,
    emit: (stillLive: () => boolean, retirement: "member-retired" | "browser-slot-off") => boolean) => Promise<boolean>;
  blockLegacyBrowserTab?: (tabId: string) => Promise<boolean>;
  finishToolCall?: EdgeToolCallFinisher;
  instructions?: string;
}

export type { EdgeBrowserOnlyOpenInput } from "./browser-only-open-sse.js";

type EdgeBrowserOnlyOpenResult = Readonly<import("../../../../packages/mcp-core/src/browser-contracts.js").BrowserTabResult>;

type EdgeBrowserOnlyReadResult =
  | Readonly<{ operation: "tabs"; tabRefs: readonly string[] }>
  | Readonly<{ operation: "screenshot"; tabId: string; jpeg: Uint8Array }>;

// This emitter is a synchronous publication callback, invoked by the
// dedicated lane at its final authority fence. No result crosses an await.
type BrowserOnlyMcpEmitter = (result: EdgeBrowserOnlyReadResult, stillLive: () => boolean) => boolean;
const dedicatedReadResponses = new WeakSet<Response>();

export function isDedicatedBrowserOnlyReadResponse(response: Response): boolean {
  return dedicatedReadResponses.has(response);
}

function markDedicatedReadResponse(response: Response): Response {
  dedicatedReadResponses.add(response);
  return response;
}

function collectBrowserTabRefs(value: unknown): Set<string> {
  const refs = new Set<string>();
  const pending: unknown[] = [value];
  while (pending.length) {
    const next = pending.pop();
    if (Array.isArray(next)) {
      for (const child of next) if (typeof child === "object" && child !== null) pending.push(child);
    } else if (isRecord(next)) {
      for (const [key, child] of Object.entries(next)) {
        if (key === "tabId" || key === "tabIds" || key === "tabRef" || key === "tabRefs" ||
            /Tab(?:Id|Ids|Ref|Refs)$/u.test(key)) {
          for (const ref of Array.isArray(child) ? child : [child]) {
            if (typeof ref === "string") refs.add(ref);
          }
        }
        if (typeof child === "object" && child !== null) pending.push(child);
      }
    }
  }
  return refs;
}

async function blocksLegacyBrowserTarget(value: unknown, block?: EdgeMcpControlPlaneOptions["blockLegacyBrowserTab"]): Promise<boolean> {
  const refs = collectBrowserTabRefs(value);
  if (refs.size > 128) return true;
  for (const ref of refs) if (ref.startsWith(BROWSER_VM2_TAB_REF_PREFIX)) return true;
  if (!block) return false;
  try {
    return (await Promise.all([...refs].map(block))).some(Boolean);
  } catch { return true; } // A cannot be selected if reserved B identity is unreadable.
}

function dedicatedBrowserOnlyResponse<T>(
  id: string | number | null, request: Request, unavailable: string,
  run: (signal: AbortSignal, emit: (value: T, stillLive: () => boolean) => boolean) => Promise<boolean>,
  project: (value: T) => unknown | null,
): Response {
  const closed = new AbortController();
  const signal = AbortSignal.any([request.signal, closed.signal]);
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      let emitted = false;
      try {
        if (!signal.aborted) await run(signal, (value, stillLive) => {
          if (emitted || signal.aborted) return false;
          const result = project(value);
          if (!result) return false;
          const bytes = encoder.encode(JSON.stringify({ jsonrpc: "2.0", id, result }));
          // Includes expiry after synchronous encoding and cancellation.
          // Never enqueue sensitive data in a later microtask.
          if (signal.aborted || !stillLive()) return false;
          controller.enqueue(bytes);
          emitted = true;
          return true;
        });
      } catch { /* Unavailable; never include provider exceptions or bytes. */ }
      finally {
        if (!closed.signal.aborted) {
          if (!emitted && !request.signal.aborted) controller.enqueue(encoder.encode(JSON.stringify({
            jsonrpc: "2.0", id, error: { code: -32001, message: unavailable,
              data: { code: "BROWSER_ONLY_OPERATION_UNAVAILABLE" } },
          })));
          controller.close();
        }
      }
    },
    cancel() { closed.abort(); },
  }, { highWaterMark: 0 });
  return markDedicatedReadResponse(new Response(body, {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  }));
}

function dedicatedReadResponse(
  id: string | number | null, input: BrowserVm2ReadInput, request: Request,
  run: (signal: AbortSignal, emit: BrowserOnlyMcpEmitter) => Promise<boolean>,
): Response {
  return dedicatedBrowserOnlyResponse<EdgeBrowserOnlyReadResult>(id, request, "Dedicated browser read unavailable",
    run, read => read.operation === input.operation ? vm2ReadResult(read) : null);
}

function vm2ReadResult(result: EdgeBrowserOnlyReadResult) {
  if (result.operation === "tabs") {
    const checked = browserVm2ReadOutputSchema.safeParse(result);
    return checked.success ? { structuredContent: checked.data,
      content: [{ type: "text", text: JSON.stringify(checked.data) }] } : null;
  }
  const { jpeg } = result;
  if (!(jpeg instanceof Uint8Array) || jpeg.byteLength < 4 || jpeg.byteLength > MAX_BROWSER_ONLY_JPEG_BYTES ||
      jpeg[0] !== 255 || jpeg[1] !== 216 || jpeg.at(-2) !== 255 || jpeg.at(-1) !== 217) return null;
  const checked = browserVm2ReadOutputSchema.safeParse({ operation: "screenshot", tabId: result.tabId,
    mimeType: "image/jpeg", sizeBytes: jpeg.byteLength });
  if (!checked.success) return null;
  let binary = "";
  for (let i = 0; i < jpeg.byteLength; i += 8192) binary += String.fromCharCode(...jpeg.subarray(i, i + 8192));
  return { structuredContent: checked.data, content: [{ type: "image", mimeType: "image/jpeg", data: btoa(binary) }] };
}

export interface EdgeMcpControlPlane {
  handle(request: Request): Promise<Response>;
}

export function createMcpControlPlane(options: EdgeMcpControlPlaneOptions): EdgeMcpControlPlane {
  // Cards are offered only when the active catalog's tools point at them.
  const uiResources = uiResourcesForManifest(options.manifest);
  const nextSteps = nextStepsOf(options.manifest);
  const toolNames = new Set(options.manifest.map(tool => tool.name));
  return {
    async handle(request: Request): Promise<Response> {
      let principal: AuthenticatedEdgePrincipal;
      try {
        principal = await options.authenticator.authenticate(request);
      } catch (error) {
        if (error instanceof EdgeAuthenticationError) return error.toResponse();
        throw error;
      }
      const parsed = await parseJsonRpcRequest(request);
      if (parsed instanceof Response) return parsed;

      if (parsed.method === "initialize") {
        const requestedProtocolVersion = readProtocolVersion(parsed.params);
        const response = jsonRpcResult(parsed.id, {
          protocolVersion: requestedProtocolVersion,
          capabilities: {
            // This public control plane serves stateless JSON responses; it
            // does not deliver list-changed notifications across requests.
            tools: { listChanged: false },
            ...(uiResources.length > 0 ? { resources: {} } : {}),
            experimental: {
              [MCP_TOOL_CATALOG_META_KEY]: options.catalogMetadata,
            },
          },
          serverInfo: options.serverIdentity,
          ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
        });
        attachCatalogDiagnostic(response, options);
        return response;
      }

      if (parsed.method === "ping") {
        return jsonRpcResult(parsed.id, {});
      }

      if (parsed.method === "notifications/initialized") {
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      }

      if (parsed.method === "tools/list") {
        const response = jsonRpcResult(parsed.id, {
          tools: options.manifest,
          _meta: {
            [MCP_TOOL_CATALOG_META_KEY]: options.catalogMetadata,
          },
        });
        attachCatalogDiagnostic(response, options);
        return response;
      }

      if (uiResources.length > 0 && parsed.method === "resources/list") {
        return jsonRpcResult(parsed.id, {
          resources: uiResources.map(({ text: _text, ...resource }) => resource),
        });
      }

      if (uiResources.length > 0 && parsed.method === "resources/templates/list") {
        return jsonRpcResult(parsed.id, { resourceTemplates: [] });
      }

      if (uiResources.length > 0 && parsed.method === "resources/read") {
        const uri = isRecord(parsed.params) ? parsed.params.uri : undefined;
        const resource = uiResourceForRead(uiResources, uri);
        if (!resource) return jsonRpcError(parsed.id, -32002, "Resource not found");
        return jsonRpcResult(parsed.id, {
          contents: [{ uri: resource.uri, mimeType: resource.mimeType, text: resource.text, _meta: resource._meta }],
        });
      }

      // This tool name is reserved for B. Do not invoke generic finishers or
      // relay even if the active catalog, scope or adapter does not permit it.
      if (parsed.method === "tools/call" && isRecord(parsed.params) && parsed.params.name === BROWSER_VM2_READ_TOOL) {
        const input = readBrowserVm2Input(parsed.params.arguments);
        const read = options.browserOnlyRead;
        if (toolNames.has(BROWSER_VM2_READ_TOOL) && input && read &&
            principal.ownerScope === "owner" && principal.userId && !request.signal.aborted) {
          return dedicatedReadResponse(parsed.id, input, request, (signal, emit) => read(input, principal, request, signal, emit));
        }
        return markDedicatedReadResponse(jsonRpcError(parsed.id, -32001, "Dedicated browser read unavailable", {
          code: "BROWSER_ONLY_OPERATION_UNAVAILABLE",
        }));
      }

      // Reserved B close, before alias fencing and before any A dispatch.
      // Protect even an absent catalog entry or failed operation from fallback.
      if (parsed.method === "tools/call" && isRecord(parsed.params) && parsed.params.name === BROWSER_VM2_CLOSE_TOOL) {
        const input = readBrowserVm2CloseInput(parsed.params.arguments);
        const close = options.browserOnlyClose;
        const unavailable = "Dedicated browser close unconfirmed or unavailable. Do not submit it as a new operation.";
        if (toolNames.has(BROWSER_VM2_CLOSE_TOOL) && input && close && principal.ownerScope === "owner" &&
            principal.userId && !request.signal.aborted) {
          // The marked HWM=0 body begins only on downstream demand. Its
          // bytes are enqueued synchronously by the lane's last live fence.
          return dedicatedBrowserOnlyResponse<"member-retired" | "browser-slot-off">(parsed.id, request, unavailable,
            (signal, emit) => close(input, principal, request, signal, (live, retirement) => emit(retirement, live)),
            retirement => retirement !== "member-retired" && retirement !== "browser-slot-off" ? null : ({
              content: [{ type: "text", text: retirement === "member-retired"
                ? "The selected VM2 tab is closed; the browser slot remains active."
                : "The last VM2 tab and browser slot are closed." },
                { type: "text", text: "Next: " + BROWSER_VM2_CLOSE_NEXT_STEP }],
              structuredContent: { tabId: input.tabId, completed: true },
            }));
        }
        const response = jsonRpcError(parsed.id, -32001, unavailable, { code: "BROWSER_ONLY_OPERATION_UNAVAILABLE" });
        response.headers.set("cache-control", "no-store");
        return markDedicatedReadResponse(response);
      }

      // A VM2 reference is never a usable tab identifier in an A tool, even
      // when a client omits browserMode or claims another mode explicitly.
      if (parsed.method === "tools/call" && isRecord(parsed.params) && typeof parsed.params.name === "string" &&
          parsed.params.name.startsWith("browser_") &&
          await blocksLegacyBrowserTarget(parsed.params.arguments, options.blockLegacyBrowserTab)) {
        return markDedicatedReadResponse(jsonRpcError(parsed.id, -32001, "Dedicated browser reference unavailable here", {
          code: "BROWSER_ONLY_OPERATION_UNAVAILABLE",
        }));
      }

      if (parsed.method === "tools/call" && isRecord(parsed.params) &&
          typeof parsed.params.name === "string" && !toolNames.has(parsed.params.name)) {
        const response = jsonRpcError(parsed.id, -32602,
          "Tool not present in the active catalog. If using a cached ChatGPT catalog, refresh the MCP connection and rediscover tools. No operation was dispatched.", {
            code: "TOOL_NOT_IN_ACTIVE_CATALOG",
            contractRevision: options.catalogMetadata.contractRevision,
          });
        attachCatalogDiagnostic(response, options);
        return response;
      }

      const finish = async (response: Response, steps: ReadonlyMap<string, string> = nextSteps): Promise<Response> => {
        if (parsed.method !== "tools/call") return response;
        const next = await attachNextStep(parsed.raw, response, steps);
        return options.finishToolCall ? options.finishToolCall(parsed.raw, principal, next, request) : next;
      };

      // Explicit B requests never fall through to the primary or Companion lane.
      if (parsed.method === "tools/call" && isRecord(parsed.params) &&
          typeof parsed.params.name === "string" && parsed.params.name.startsWith("browser_") &&
          isRecord(parsed.params.arguments) &&
          parsed.params.arguments.browserMode === "browser-only") {
        if (parsed.params.name !== "browser_open" && parsed.params.name !== "browser_open_authorized_site") {
          return finish(jsonRpcError(parsed.id, -32001, "Dedicated browser operation unavailable", {
            code: "BROWSER_ONLY_OPERATION_UNAVAILABLE",
          }));
        }
        if (parsed.params.name === "browser_open" && options.browserOnlyOpen && principal.ownerScope === "owner" &&
            principal.userId && !request.signal.aborted) {
          const input = readBrowserOnlyOpen(parsed.params.arguments);
          if (input) {
            if (options.browserOnlyOpenSse) {
              if (!acceptsVm2OpenSse(request)) {
                return finish(jsonRpcError(parsed.id, -32001, "Dedicated browser site opening requires a live MCP stream", {
                  code: "BROWSER_ONLY_OPEN_SSE_REQUIRED",
                }));
              }
              const runOpen = options.browserOnlyOpen;
              return markDedicatedReadResponse(vm2OpenEventStream<EdgeBrowserOnlyOpenResult>(
                request.signal, parsed.id,
                async wire => { await runOpen(input, principal, request, wire); },
                opened => {
                  const publicOpened = { ...opened, tab: { ...opened.tab, tabId: browserVm2TabRef(input.operationId) } };
                  return { structuredContent: publicOpened, content: [
                    { type: "text", text: JSON.stringify(publicOpened) },
                    { type: "text", text: "Next: " + BROWSER_ONLY_OPEN_NEXT_STEPS.get("browser_open") },
                    { type: "text", text: PLAN_CARD_REMINDER },
                  ] };
                },
              ));
            }
            const opened = await options.browserOnlyOpen(input, principal, request).catch(() => null);
            if (opened && !request.signal.aborted) {
              const publicOpened = { ...opened, tab: { ...opened.tab, tabId: browserVm2TabRef(input.operationId) } };
              return finish(jsonRpcResult(parsed.id, {
                content: [{ type: "text", text: JSON.stringify(publicOpened) }], structuredContent: publicOpened,
              }), BROWSER_ONLY_OPEN_NEXT_STEPS);
            }
          }
        }
        return finish(jsonRpcError(parsed.id, -32001, "Dedicated browser site opening unavailable", {
          code: "BROWSER_ONLY_SITE_OPEN_UNAVAILABLE",
        }));
      }

      if (parsed.method === "tools/call" && options.localTools) {
        const localResponse = await options.localTools.handle(parsed.raw, principal, request);
        if (localResponse) return finish(localResponse);
      }

      if (!options.execution.isReady()) {
        const recovered = await options.execution.waitUntilReady?.() ?? false;
        if (!recovered) return finish(createAgentUnavailableMcpResponse(parsed.raw));
      }
      return finish(await options.execution.execute(parsed.raw, principal, request));
    },
  };
}

type ParsedJsonRpcRequest = {
  raw: Record<string, unknown>;
  id: string | number | null;
  method: string;
  params: unknown;
};

async function parseJsonRpcRequest(request: Request): Promise<ParsedJsonRpcRequest | Response> {
  if (request.method !== "POST") {
    return jsonRpcError(null, -32600, "Invalid Request");
  }

  let value: unknown;
  try {
    value = await request.json();
  } catch {
    return jsonRpcError(null, -32700, "Parse error");
  }

  if (!isRecord(value) || value.jsonrpc !== "2.0" || typeof value.method !== "string") {
    return jsonRpcError(readId(value), -32600, "Invalid Request");
  }

  return {
    raw: value,
    id: readId(value),
    method: value.method,
    params: value.params,
  };
}

function readProtocolVersion(params: unknown): string {
  if (isRecord(params) && typeof params.protocolVersion === "string" && params.protocolVersion.length > 0) {
    return params.protocolVersion;
  }
  return "2025-06-18";
}

function readId(value: unknown): string | number | null {
  if (!isRecord(value)) return null;
  return typeof value.id === "string" || typeof value.id === "number" ? value.id : null;
}

export function createAgentUnavailableMcpResponse(body: unknown): Response {
  return jsonRpcError(readId(body), AGENT_UNAVAILABLE_ERROR_CODE, "Execution backend unavailable", {
    code: "AGENT_UNAVAILABLE",
  });
}

function attachCatalogDiagnostic(response: Response, options: EdgeMcpControlPlaneOptions): void {
  const diagnostic: EdgeMcpResponseDiagnostic = { ...responseDiagnostics.get(response) };
  const contractRevision = options.catalogMetadata.contractRevision;
  const toolSetRevision = options.catalogMetadata.toolSetRevision;
  const toolCount = options.catalogMetadata.toolCount;
  const serverVersion = options.catalogMetadata.serverVersion;
  const connectionGeneration = options.execution.getGeneration();

  if (typeof contractRevision === "string") diagnostic.catalogContractRevision = contractRevision;
  if (typeof toolSetRevision === "string") diagnostic.toolSetRevision = toolSetRevision;
  if (typeof toolCount === "number" && Number.isFinite(toolCount)) diagnostic.toolCount = toolCount;
  if (typeof serverVersion === "string") diagnostic.serverVersion = serverVersion;
  if (connectionGeneration !== null) diagnostic.connectionGeneration = connectionGeneration;

  responseDiagnostics.set(response, diagnostic);
}

function jsonRpcResult(id: string | number | null, result: unknown): Response {
  return jsonResponse({ jsonrpc: "2.0", id, result });
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): Response {
  const response = jsonResponse({
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });
  const dataCode = isRecord(data) && typeof data.code === "string" ? data.code.slice(0, 64) : undefined;
  responseDiagnostics.set(response, {
    mcpErrorCode: code,
    ...(dataCode === undefined ? {} : { mcpErrorDataCode: dataCode }),
  });
  return response;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
