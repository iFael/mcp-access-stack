export * from "./companion.js";
export * from "./browser-latency.js";
export * from "./wake-events.js";
export * from "./progress-events.js";
export * from "./companion-update.js";
export * from "./credential-handoff.js";
export * from "./credential-service-auth.js";
import { CREDENTIAL_HANDOFF_PATH } from "./credential-handoff.js";
import {
  COMPANION_UPDATE_FEATURE,
  parseCompanionUpdateRequest,
  parseCompanionUpdateStatus,
  type CompanionUpdateRequest,
  type CompanionUpdateStatus,
} from "./companion-update.js";
import { parseProgressUpdate, PROGRESS_FEATURE, type ProgressUpdate } from "./progress-events.js";
import { isWakeDeliveryId, parseWakeEvent, WAKE_ACK_FEATURE, UPDATE_WAKE_FEATURE, WAKE_EVENTS_FEATURE, type WakeEvent } from "./wake-events.js";

export const EDGE_PROTOCOL_VERSION = 3 as const;
export const EDGE_SESSION_NAME = "primary";
export const EDGE_RELAY_TIMEOUT_MS = 330_000;
export const MAX_EDGE_REQUEST_BODY_BYTES = 4 * 1024 * 1024;
export const MAX_EDGE_RESPONSE_BODY_BYTES = 8 * 1024 * 1024;

export type EdgeHttpMethod = "GET" | "POST" | "DELETE";

export type AuthenticatedEdgePrincipal = {
  subject: string;
  scopes: string[];
  ownerScope?: string;
  userId?: string;
};

export type EdgeHelloMessage = {
  type: "edge-hello";
  protocolVersion: typeof EDGE_PROTOCOL_VERSION;
  /** Optional features the Edge offers; an older connector ignores them. */
  features?: EdgeConnectorFeature[];
};

export const EDGE_CONNECTOR_FEATURES = [WAKE_EVENTS_FEATURE, PROGRESS_FEATURE, UPDATE_WAKE_FEATURE, COMPANION_UPDATE_FEATURE, WAKE_ACK_FEATURE] as const;
export type EdgeConnectorFeature = (typeof EDGE_CONNECTOR_FEATURES)[number];

export type ConnectorRuntimeIdentity = {
  version: 1;
  connectorInstanceId: string;
  connectionGeneration: number;
  browserEpoch?: string;
  processStartedAt: string;
  catalogContractRevision: string;
  toolSetRevision: string;
  toolCount: number;
  serverVersion: string;
  nodePid: number;
  hostPid: number;
};

export type ConnectorReadyMessage = {
  type: "connector-ready";
  protocolVersion: typeof EDGE_PROTOCOL_VERSION;
  runtime?: ConnectorRuntimeIdentity;
};

export type EdgeHttpRequestMessage = {
  type: "http-request";
  protocolVersion: typeof EDGE_PROTOCOL_VERSION;
  requestId: string;
  method: EdgeHttpMethod;
  path: string;
  headers: Record<string, string>;
  body: string;
  principal: AuthenticatedEdgePrincipal;
};

export type EdgeHttpResponseMessage = {
  type: "http-response";
  protocolVersion: typeof EDGE_PROTOCOL_VERSION;
  requestId: string;
  status: number;
  headers?: Record<string, string>;
  body: string;
};

export type EdgeHttpCancelMessage = {
  type: "http-cancel";
  protocolVersion: typeof EDGE_PROTOCOL_VERSION;
  requestId: string;
  reason: "timeout" | "client_disconnected" | "connector_replaced";
};

// A companion's answer to a request; sent only to a connector that sent one.
export type EdgeCompanionUpdateStatusMessage = {
  type: "edge-companion-update-status";
  protocolVersion: typeof EDGE_PROTOCOL_VERSION;
  status: CompanionUpdateStatus;
};

export type EdgeToConnectorMessage =
  | EdgeHelloMessage
  | EdgeHttpRequestMessage
  | EdgeHttpCancelMessage
  | EdgeCompanionUpdateStatusMessage
  | { type: "edge-wake-ack"; protocolVersion: typeof EDGE_PROTOCOL_VERSION; deliveryId: string };

// Sent only to an Edge whose hello offers wakeEventsV1.
export type ConnectorWakeEventMessage = {
  type: "connector-wake-event";
  protocolVersion: typeof EDGE_PROTOCOL_VERSION;
  event: WakeEvent;
  deliveryId?: string;
};

// Sent only to an Edge whose hello offers progressV1.
export type ConnectorProgressMessage = {
  type: "connector-progress";
  protocolVersion: typeof EDGE_PROTOCOL_VERSION;
  update: ProgressUpdate;
};

// Sent only to an Edge whose hello offers companionUpdateV1.
export type ConnectorCompanionUpdateMessage = {
  type: "connector-companion-update";
  protocolVersion: typeof EDGE_PROTOCOL_VERSION;
  request: CompanionUpdateRequest;
};

export type ConnectorToEdgeMessage =
  | ConnectorReadyMessage
  | EdgeHttpResponseMessage
  | ConnectorWakeEventMessage
  | ConnectorProgressMessage
  | ConnectorCompanionUpdateMessage;

const MCP_PATH = "/mcp";
const OAUTH_POST_PATHS = new Set(["/token", "/register", "/revoke"]);

export function isAllowedEdgeRequest(method: string, path: string): method is EdgeHttpMethod {
  const normalizedMethod = method.toUpperCase();
  if (!isEdgeHttpMethod(normalizedMethod)) return false;

  const pathname = pathnameFromEdgePath(path);
  if (pathname === null) return false;

  if (pathname === MCP_PATH) {
    return normalizedMethod === "POST" || normalizedMethod === "GET" || normalizedMethod === "DELETE";
  }
  if (pathname === "/authorize") {
    return normalizedMethod === "GET" || normalizedMethod === "POST";
  }
  if (pathname === "/_viewer/frame") {
    return normalizedMethod === "GET";
  }
  if (pathname === "/_viewer/control") {
    return normalizedMethod === "POST";
  }
  if (pathname === CREDENTIAL_HANDOFF_PATH || pathname === "/_credentials/enroll") {
    return normalizedMethod === "POST" && path === pathname;
  }
  if (
    pathname === "/.well-known/oauth-authorization-server" ||
    pathname === "/.well-known/oauth-protected-resource" ||
    pathname === "/.well-known/oauth-protected-resource/mcp"
  ) {
    return normalizedMethod === "GET";
  }
  if (OAUTH_POST_PATHS.has(pathname)) {
    return normalizedMethod === "POST";
  }
  return false;
}

export function parseEdgeToConnectorMessage(value: string): EdgeToConnectorMessage | null {
  const parsed = parseRecord(value);
  if (!parsed || parsed.protocolVersion !== EDGE_PROTOCOL_VERSION || typeof parsed.type !== "string") return null;

  if (parsed.type === "edge-hello") {
    const features = Array.isArray(parsed.features)
      ? EDGE_CONNECTOR_FEATURES.filter((feature) => (parsed.features as unknown[]).includes(feature))
      : [];
    return { type: "edge-hello", protocolVersion: EDGE_PROTOCOL_VERSION, ...(features.length === 0 ? {} : { features }) };
  }
  if (parsed.type === "edge-wake-ack") {
    return isWakeDeliveryId(parsed.deliveryId) ? { type: "edge-wake-ack", protocolVersion: EDGE_PROTOCOL_VERSION, deliveryId: parsed.deliveryId } : null;
  }
  if (parsed.type === "edge-companion-update-status") {
    const status = parseCompanionUpdateStatus(parsed.status);
    return status ? { type: "edge-companion-update-status", protocolVersion: EDGE_PROTOCOL_VERSION, status } : null;
  }
  if (parsed.type === "http-cancel") {
    if (typeof parsed.requestId !== "string" || parsed.requestId.length === 0) return null;
    if (!isCancelReason(parsed.reason)) return null;
    return {
      type: "http-cancel",
      protocolVersion: EDGE_PROTOCOL_VERSION,
      requestId: parsed.requestId,
      reason: parsed.reason,
    };
  }
  if (parsed.type !== "http-request") return null;
  if (typeof parsed.requestId !== "string" || parsed.requestId.length === 0) return null;
  if (typeof parsed.method !== "string" || typeof parsed.path !== "string") return null;
  if (!isAllowedEdgeRequest(parsed.method, parsed.path)) return null;
  if (!isStringRecord(parsed.headers) || typeof parsed.body !== "string") return null;
  const principal = parseAuthenticatedEdgePrincipal(parsed.principal);
  if (!principal) return null;

  return {
    type: "http-request",
    protocolVersion: EDGE_PROTOCOL_VERSION,
    requestId: parsed.requestId,
    method: parsed.method.toUpperCase() as EdgeHttpMethod,
    path: parsed.path,
    headers: parsed.headers,
    body: parsed.body,
    principal,
  };
}

export function parseConnectorToEdgeMessage(value: string): ConnectorToEdgeMessage | null {
  const parsed = parseRecord(value);
  if (!parsed || parsed.protocolVersion !== EDGE_PROTOCOL_VERSION || typeof parsed.type !== "string") return null;

  if (parsed.type === "connector-ready") {
    if (parsed.runtime === undefined) {
      return { type: "connector-ready", protocolVersion: EDGE_PROTOCOL_VERSION };
    }
    const runtime = parseConnectorRuntimeIdentity(parsed.runtime);
    if (!runtime) return null;
    return { type: "connector-ready", protocolVersion: EDGE_PROTOCOL_VERSION, runtime };
  }
  if (parsed.type === "connector-wake-event") {
    const event = parseWakeEvent(parsed.event);
    const deliveryId = parsed.deliveryId;
    return event && (deliveryId === undefined || isWakeDeliveryId(deliveryId))
      ? { type: "connector-wake-event", protocolVersion: EDGE_PROTOCOL_VERSION, event, ...(deliveryId === undefined ? {} : { deliveryId }) } : null;
  }
  if (parsed.type === "connector-progress") {
    const update = parseProgressUpdate(parsed.update);
    return update ? { type: "connector-progress", protocolVersion: EDGE_PROTOCOL_VERSION, update } : null;
  }
  if (parsed.type === "connector-companion-update") {
    const request = parseCompanionUpdateRequest(parsed.request);
    return request ? { type: "connector-companion-update", protocolVersion: EDGE_PROTOCOL_VERSION, request } : null;
  }
  if (parsed.type !== "http-response") return null;
  if (typeof parsed.requestId !== "string" || parsed.requestId.length === 0) return null;
  if (typeof parsed.status !== "number" || !Number.isInteger(parsed.status) || parsed.status < 100 || parsed.status > 599) return null;
  if (typeof parsed.body !== "string") return null;
  if (parsed.headers !== undefined && !isStringRecord(parsed.headers)) return null;

  return {
    type: "http-response",
    protocolVersion: EDGE_PROTOCOL_VERSION,
    requestId: parsed.requestId,
    status: parsed.status,
    body: parsed.body,
    ...(parsed.headers === undefined ? {} : { headers: parsed.headers }),
  };
}

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function pathnameFromEdgePath(path: string): string | null {
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  try {
    return new URL(path, "https://edge.invalid").pathname;
  } catch {
    return null;
  }
}

function isEdgeHttpMethod(value: string): value is EdgeHttpMethod {
  return value === "GET" || value === "POST" || value === "DELETE";
}

function isCancelReason(value: unknown): value is EdgeHttpCancelMessage["reason"] {
  return value === "timeout" || value === "client_disconnected" || value === "connector_replaced";
}

function parseConnectorRuntimeIdentity(value: unknown): ConnectorRuntimeIdentity | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  const allowedKeys = new Set([
    "browserEpoch",
    "catalogContractRevision",
    "connectionGeneration",
    "connectorInstanceId",
    "hostPid",
    "nodePid",
    "processStartedAt",
    "serverVersion",
    "toolCount",
    "toolSetRevision",
    "version",
  ]);
  const requiredKeys = [
    "catalogContractRevision",
    "connectionGeneration",
    "connectorInstanceId",
    "hostPid",
    "nodePid",
    "processStartedAt",
    "serverVersion",
    "toolCount",
    "toolSetRevision",
    "version",
  ];
  if (keys.some((key) => !allowedKeys.has(key)) || requiredKeys.some((key) => !(key in value))) return null;
  if (value.version !== 1) return null;
  if (typeof value.connectorInstanceId !== "string" || !isUuid(value.connectorInstanceId)) return null;
  if (!isPositiveSafeInteger(value.connectionGeneration)) return null;
  if (value.browserEpoch !== undefined &&
      (typeof value.browserEpoch !== "string" || !isUuid(value.browserEpoch))) return null;
  if (typeof value.processStartedAt !== "string" || !isIsoTimestamp(value.processStartedAt)) return null;
  if (typeof value.catalogContractRevision !== "string" || !isSha256Hex(value.catalogContractRevision)) return null;
  if (typeof value.toolSetRevision !== "string" || !isSha256Hex(value.toolSetRevision)) return null;
  if (!isPositiveSafeInteger(value.toolCount)) return null;
  if (typeof value.serverVersion !== "string" || value.serverVersion.length === 0 || value.serverVersion.length > 256) return null;
  if (!isPositiveSafeInteger(value.nodePid) || !isPositiveSafeInteger(value.hostPid)) return null;
  return {
    version: 1,
    connectorInstanceId: value.connectorInstanceId,
    connectionGeneration: value.connectionGeneration,
    ...(value.browserEpoch === undefined ? {} : { browserEpoch: value.browserEpoch }),
    processStartedAt: value.processStartedAt,
    catalogContractRevision: value.catalogContractRevision,
    toolSetRevision: value.toolSetRevision,
    toolCount: value.toolCount,
    serverVersion: value.serverVersion,
    nodePid: value.nodePid,
    hostPid: value.hostPid,
  };
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isSha256Hex(value: string): boolean {
  return /^[a-f0-9]{64}$/u.test(value);
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

function isIsoTimestamp(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}
function parseRecord(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseAuthenticatedEdgePrincipal(value: unknown): AuthenticatedEdgePrincipal | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value).sort();
  const allowedKeys = [
    ...(value.ownerScope === undefined ? [] : ["ownerScope"]),
    "scopes",
    "subject",
    ...(value.userId === undefined ? [] : ["userId"]),
  ].sort();
  if (keys.length !== allowedKeys.length || keys.some((key, index) => key !== allowedKeys[index])) return null;
  if (typeof value.subject !== "string" || value.subject.length === 0 || value.subject.length > 512) return null;
  if (
    !Array.isArray(value.scopes) ||
    value.scopes.length === 0 ||
    value.scopes.length > 64 ||
    !value.scopes.every((scope) => typeof scope === "string" && scope.length > 0 && scope.length <= 256)
  ) return null;
  const scopes = value.scopes as string[];
  if (new Set(scopes).size !== scopes.length) return null;
  if (
    value.ownerScope !== undefined &&
    (typeof value.ownerScope !== "string" || value.ownerScope.length === 0 || value.ownerScope.length > 256)
  ) return null;
  if (
    value.userId !== undefined &&
    (typeof value.userId !== "string" || !/^usr_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value.userId))
  ) return null;
  return {
    subject: value.subject,
    scopes: [...scopes],
    ...(value.ownerScope === undefined ? {} : { ownerScope: value.ownerScope as string }),
    ...(value.userId === undefined ? {} : { userId: value.userId as string }),
  };
}


function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

export { NATIVE_BROWSER_PROVIDER_TOOLS, isNativeBrowserProviderTool, isNativeBrowserProviderToolCall,
  type NativeBrowserProviderTool } from "./browser-provider-tools.js";
