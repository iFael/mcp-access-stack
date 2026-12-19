import type { AuthenticatedEdgePrincipal } from "@mcp-access-stack/edge-protocol";
import { EdgeAuthenticationError, type EdgeAuthenticator } from "./auth.js";
import { attachNextStep, nextStepsOf } from "./next-step.js";
import { uiResourceForRead, uiResourcesForManifest } from "./user-messages-card.js";

const MCP_TOOL_CATALOG_META_KEY = "io.github.ifael/mcp-tool-catalog";
const AGENT_UNAVAILABLE_ERROR_CODE = -32001;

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
    request: Request) => Promise<EdgeBrowserOnlyOpenResult | null>;
  finishToolCall?: EdgeToolCallFinisher;
  instructions?: string;
}

export type EdgeBrowserOnlyOpenInput = Readonly<{
  browserMode: "browser-only"; siteId: string; operationId: string;
}>;

type EdgeBrowserOnlyOpenResult = Readonly<import("../../../../packages/mcp-core/src/browser-contracts.js").BrowserTabResult>;

function readBrowserOnlyOpen(value: Record<string, unknown>): EdgeBrowserOnlyOpenInput | null {
  const { siteId, operationId, browserMode } = value;
  if (browserMode !== "browser-only" || Object.keys(value).length !== 3 ||
      typeof siteId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}(?![\s\S])/u.test(siteId) ||
      typeof operationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u.test(operationId)) return null;
  return Object.freeze({ browserMode, siteId, operationId });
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

      const finish = async (response: Response): Promise<Response> => {
        if (parsed.method !== "tools/call") return response;
        const next = await attachNextStep(parsed.raw, response, nextSteps);
        return options.finishToolCall ? options.finishToolCall(parsed.raw, principal, next, request) : next;
      };

      // Explicit B requests can never fall through to the managed opener.
      if (parsed.method === "tools/call" && isRecord(parsed.params) &&
          (parsed.params.name === "browser_open" || parsed.params.name === "browser_open_authorized_site") &&
          isRecord(parsed.params.arguments) &&
          parsed.params.arguments.browserMode === "browser-only") {
        if (parsed.params.name === "browser_open" && options.browserOnlyOpen && principal.ownerScope === "owner" &&
            principal.userId && !request.signal.aborted) {
          const input = readBrowserOnlyOpen(parsed.params.arguments);
          if (input) {
            const opened = await options.browserOnlyOpen(input, principal, request).catch(() => null);
            if (opened && !request.signal.aborted) return finish(jsonRpcResult(parsed.id, {
              content: [{ type: "text", text: JSON.stringify(opened) }], structuredContent: opened,
            }));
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
