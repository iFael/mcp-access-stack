import type { AuthenticatedEdgePrincipal, EdgeHttpMethod } from "./index.js";
import {
  COMPANION_UPDATE_FEATURE,
  parseCompanionUpdateRequest,
  parseCompanionUpdateStatus,
  type CompanionUpdateRequest,
  type CompanionUpdateStatus,
} from "./companion-update.js";
import { parseProgressUpdate, PROGRESS_FEATURE, PERSISTENT_PROGRESS_FEATURE, type ProgressUpdate } from "./progress-events.js";
import { isWakeDeliveryId, parseWakeEvent, WAKE_ACK_FEATURE, type WakeEvent } from "./wake-events.js";

export const COMPANION_PROTOCOL_VERSION = 1 as const;
export const COMPANION_INTERNAL_TOOL_PREFIX = "__mcp_v3_internal_" as const;
export const COMPANION_INTERNAL_RECEIPT_ORIGIN_TOOL = `${COMPANION_INTERNAL_TOOL_PREFIX}receipt_origin` as const;
export const COMPANION_RECEIPT_ORIGIN_SCOPE = "receipt:origin:read" as const;
export const COMPANION_INTERNAL_BIND_REPOSITORIES_TOOL = `${COMPANION_INTERNAL_TOOL_PREFIX}bind_repositories` as const;
export const COMPANION_INTERNAL_MATERIALIZE_REPOSITORY_TOOL = `${COMPANION_INTERNAL_TOOL_PREFIX}materialize_repository` as const;
export const COMPANION_INTERNAL_RELOCATE_REPOSITORY_TOOL = `${COMPANION_INTERNAL_TOOL_PREFIX}relocate_repository_materialization` as const;
// The Edge takes the user's popup messages from the companion for a call it
// relayed elsewhere (Oracle), so they reach the agent whatever tool it called.
export const COMPANION_INTERNAL_TAKE_USER_MESSAGES_TOOL = `${COMPANION_INTERNAL_TOOL_PREFIX}take_user_messages` as const;

export type CompanionPlatform = "windows" | "linux" | "macos" | "unknown";

export type CompanionWorkspace = {
  workspaceId: string;
  name: string;
  workspaceKind: "repository" | "aggregate";
  enabled: boolean;
  permissionProfile: string;
  confirmationMode: string;
  writesEnabled: boolean;
  shellsEnabled: boolean;
  allowedShells: string[];
};

export type CompanionMaterializationAnnouncement = {
  repositoryId: string;
  workspaceId: string;
  path: string;
};


/** Cloud-only, account-scoped operational audit. Device-provided user IDs are forbidden. */
export const COMPANION_AUDIT_FEATURE = "auditV1" as const;
export type CompanionAuditEntry = {
  timestamp: string;
  operation: string;
  workspaceId: string;
  durationMs: number;
  status: "allowed" | "denied" | "error";
  correlationId?: string;
  permissionProfile?: string;
  path?: string;
  queryHash?: string;
  queryLength?: number;
  sourceControlCapability?: string;
  targetResource?: string;
  expectedSha?: string;
  resultSha?: string;
  idempotencyOutcome?: string;
  resultSize?: number;
  reason?: string;
  lifecycle?: unknown;
};
export type CompanionAuditBatchMessage = {
  type: "companion-audit-batch";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  batchId: string;
  entries: CompanionAuditEntry[];
  dropped: number;
};
export type CompanionAuditAckMessage = {
  type: "companion-audit-ack";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  batchId: string;
};

export type CompanionRegistration = {
  deviceId?: string;
  displayName: string;
  platform: CompanionPlatform;
  capabilities: string[];
};

export type CompanionHelloMessage = {
  type: "companion-hello";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
};

// Optional protocol features the Edge offers; an older peer ignores them.
export const COMPANION_EDGE_FEATURES = ["userMessagesV1", PROGRESS_FEATURE, COMPANION_UPDATE_FEATURE, COMPANION_AUDIT_FEATURE, PERSISTENT_PROGRESS_FEATURE, WAKE_ACK_FEATURE] as const;
export type CompanionEdgeFeature = (typeof COMPANION_EDGE_FEATURES)[number];

export type CompanionRegisteredMessage = {
  type: "companion-registered";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  deviceId: string;
  features?: CompanionEdgeFeature[];
};

// How many popup messages the companion holds for the agent. Sent only to an
// Edge that offers userMessagesV1, so the Edge asks for them only when needed.
export type CompanionUserMessagesMessage = {
  type: "companion-user-messages";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  pending: number;
};

export type CompanionHeartbeatMessage = {
  type: "companion-heartbeat";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  heartbeatId: string;
};

export type CompanionHeartbeatAckMessage = {
  type: "companion-heartbeat-ack";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  heartbeatId: string;
};

export type CompanionReadyMessage = {
  type: "companion-ready";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  registration: CompanionRegistration;
  workspaces: CompanionWorkspace[];
  materializations: CompanionMaterializationAnnouncement[];
};

export type CompanionHttpRequestMessage = {
  type: "http-request";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  requestId: string;
  method: EdgeHttpMethod;
  path: string;
  headers: Record<string, string>;
  body: string;
  principal: AuthenticatedEdgePrincipal;
};

export type CompanionHttpResponseMessage = {
  type: "http-response";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  requestId: string;
  status: number;
  headers?: Record<string, string>;
  body: string;
};

export type CompanionHttpCancelMessage = {
  type: "http-cancel";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  requestId: string;
  reason: "timeout" | "client_disconnected" | "connector_replaced";
};

// Sent only to a companion whose registration names wake-events-v1.
export type CompanionWakeEventMessage = {
  type: "companion-wake-event";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  event: WakeEvent;
  deliveryId?: string;
};

// A step of a long operation on this device; sent only to an Edge that offers progressV1.
export type CompanionProgressMessage = {
  type: "companion-progress";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  update: ProgressUpdate;
};

// Sent only to a companion whose registration names companion-update-v1.
export type CompanionUpdateRequestMessage = {
  type: "companion-update-request";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  request: CompanionUpdateRequest;
};

// Where this device's install of an update stands; sent only to an Edge that offers companionUpdateV1.
export type CompanionUpdateStatusMessage = {
  type: "companion-update-status";
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  status: CompanionUpdateStatus;
};

export type EdgeToCompanionMessage =
  | CompanionAuditAckMessage
  | { type: "edge-wake-ack"; protocolVersion: typeof COMPANION_PROTOCOL_VERSION; deliveryId: string }
  | CompanionWakeEventMessage
  | CompanionUpdateRequestMessage
  | CompanionHelloMessage
  | CompanionRegisteredMessage
  | CompanionHeartbeatAckMessage
  | CompanionHttpRequestMessage
  | CompanionHttpCancelMessage;

export type CompanionToEdgeMessage =
  | CompanionAuditBatchMessage
  | CompanionReadyMessage
  | CompanionHeartbeatMessage
  | CompanionUserMessagesMessage
  | CompanionProgressMessage
  | CompanionWakeEventMessage
  | CompanionUpdateStatusMessage
  | CompanionHttpResponseMessage;

export function parseCompanionToEdgeMessage(value: string): CompanionToEdgeMessage | null {
  const parsed = parseRecord(value);
  if (!parsed || parsed.protocolVersion !== COMPANION_PROTOCOL_VERSION || typeof parsed.type !== "string") return null;
  if (parsed.type === "companion-ready") {
    const registration = parseRegistration(parsed.registration);
    const workspaces = parseWorkspaces(parsed.workspaces);
    const materializations = parseMaterializations(parsed.materializations);
    if (!registration || !workspaces || !materializations) return null;
    return {
      type: "companion-ready",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      registration,
      workspaces,
      materializations,
    };
  }
  if (parsed.type === "companion-audit-batch") {
    if (!isHeartbeatId(parsed.batchId) || !Array.isArray(parsed.entries) ||
        parsed.entries.length < 1 || parsed.entries.length > 16 ||
        typeof parsed.dropped !== "number" || !Number.isSafeInteger(parsed.dropped) || parsed.dropped < 0) return null;
    const entries = parsed.entries.map(parseCompanionAuditEntry);
    if (entries.some((entry) => entry === null)) return null;
    return {
      type: "companion-audit-batch", protocolVersion: COMPANION_PROTOCOL_VERSION,
      batchId: parsed.batchId, entries: entries as CompanionAuditEntry[], dropped: parsed.dropped,
    };
  }
  if (parsed.type === "companion-heartbeat") {
    if (!isHeartbeatId(parsed.heartbeatId)) return null;
    return {
      type: "companion-heartbeat",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      heartbeatId: parsed.heartbeatId,
    };
  }
  if (parsed.type === "companion-wake-event") {
    const event = parseWakeEvent(parsed.event);
    const deliveryId = parsed.deliveryId;
    return event && event.kind !== "update" && (deliveryId === undefined || isWakeDeliveryId(deliveryId))
      ? { type: "companion-wake-event", protocolVersion: COMPANION_PROTOCOL_VERSION, event, ...(deliveryId === undefined ? {} : { deliveryId }) } : null;
  }
  if (parsed.type === "companion-progress") {
    const update = parseProgressUpdate(parsed.update);
    return update ? { type: "companion-progress", protocolVersion: COMPANION_PROTOCOL_VERSION, update } : null;
  }
  if (parsed.type === "companion-update-status") {
    const status = parseCompanionUpdateStatus(parsed.status);
    return status ? { type: "companion-update-status", protocolVersion: COMPANION_PROTOCOL_VERSION, status } : null;
  }
  if (parsed.type === "companion-user-messages") {
    if (typeof parsed.pending !== "number" || !Number.isInteger(parsed.pending) ||
        parsed.pending < 0 || parsed.pending > 1_000) return null;
    return {
      type: "companion-user-messages",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      pending: parsed.pending,
    };
  }
  if (parsed.type !== "http-response") return null;
  if (typeof parsed.requestId !== "string" || parsed.requestId.length === 0 || parsed.requestId.length > 128) return null;
  if (typeof parsed.status !== "number" || !Number.isInteger(parsed.status) || parsed.status < 100 || parsed.status > 599) return null;
  if (typeof parsed.body !== "string") return null;
  if (parsed.headers !== undefined && !isStringRecord(parsed.headers)) return null;
  return {
    type: "http-response",
    protocolVersion: COMPANION_PROTOCOL_VERSION,
    requestId: parsed.requestId,
    status: parsed.status,
    body: parsed.body,
    ...(parsed.headers === undefined ? {} : { headers: parsed.headers }),
  };
}

export function parseEdgeToCompanionMessage(value: string): EdgeToCompanionMessage | null {
  const parsed = parseRecord(value);
  if (!parsed || parsed.protocolVersion !== COMPANION_PROTOCOL_VERSION || typeof parsed.type !== "string") return null;
  if (parsed.type === "companion-hello") return { type: "companion-hello", protocolVersion: COMPANION_PROTOCOL_VERSION };
  if (parsed.type === "companion-registered") {
    if (!isPrefixedUuid(parsed.deviceId, "dev")) return null;
    const features = Array.isArray(parsed.features)
      ? COMPANION_EDGE_FEATURES.filter((feature) => (parsed.features as unknown[]).includes(feature))
      : [];
    return {
      type: "companion-registered",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      deviceId: parsed.deviceId,
      ...(features.length === 0 ? {} : { features }),
    };
  }
  if (parsed.type === "companion-wake-event") {
    const event = parseWakeEvent(parsed.event);
    return event ? { type: "companion-wake-event", protocolVersion: COMPANION_PROTOCOL_VERSION, event } : null;
  }
  if (parsed.type === "companion-update-request") {
    const request = parseCompanionUpdateRequest(parsed.request);
    return request ? { type: "companion-update-request", protocolVersion: COMPANION_PROTOCOL_VERSION, request } : null;
  }
  if (parsed.type === "edge-wake-ack") {
    return isWakeDeliveryId(parsed.deliveryId) ? { type: "edge-wake-ack", protocolVersion: COMPANION_PROTOCOL_VERSION, deliveryId: parsed.deliveryId } : null;
  }
  if (parsed.type === "companion-audit-ack") {
    if (!isHeartbeatId(parsed.batchId)) return null;
    return { type: "companion-audit-ack", protocolVersion: COMPANION_PROTOCOL_VERSION, batchId: parsed.batchId };
  }
  if (parsed.type === "companion-heartbeat-ack") {
    if (!isHeartbeatId(parsed.heartbeatId)) return null;
    return {
      type: "companion-heartbeat-ack",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      heartbeatId: parsed.heartbeatId,
    };
  }
  if (parsed.type === "http-cancel") {
    if (typeof parsed.requestId !== "string" || parsed.requestId.length === 0 || parsed.requestId.length > 128) return null;
    if (parsed.reason !== "timeout" && parsed.reason !== "client_disconnected" && parsed.reason !== "connector_replaced") return null;
    return {
      type: "http-cancel",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      requestId: parsed.requestId,
      reason: parsed.reason,
    };
  }
  if (parsed.type !== "http-request") return null;
  if (typeof parsed.requestId !== "string" || parsed.requestId.length === 0 || parsed.requestId.length > 128) return null;
  if (!isMethod(parsed.method) || typeof parsed.path !== "string" || !parsed.path.startsWith("/")) return null;
  if (!isStringRecord(parsed.headers) || typeof parsed.body !== "string") return null;
  const principal = parsePrincipal(parsed.principal);
  if (!principal) return null;
  return {
    type: "http-request",
    protocolVersion: COMPANION_PROTOCOL_VERSION,
    requestId: parsed.requestId,
    method: parsed.method,
    path: parsed.path,
    headers: parsed.headers,
    body: parsed.body,
    principal,
  };
}


export function parseCompanionAuditEntry(value: unknown): CompanionAuditEntry | null {
  if (!isRecord(value) || typeof value.timestamp !== "string" ||
      value.timestamp.length > 40 || Number.isNaN(Date.parse(value.timestamp)) ||
      typeof value.operation !== "string" || value.operation.length < 1 || value.operation.length > 100 ||
      typeof value.workspaceId !== "string" || value.workspaceId.length < 1 || value.workspaceId.length > 200 ||
      !["allowed", "denied", "error"].includes(String(value.status)) ||
      typeof value.durationMs !== "number" || !Number.isFinite(value.durationMs) ||
      value.durationMs < 0 || value.durationMs > 86_400_000 ||
      JSON.stringify(value).length > 8_192) return null;
  const textKeys = ["correlationId", "permissionProfile", "path", "queryHash",
    "sourceControlCapability", "targetResource", "expectedSha", "resultSha",
    "idempotencyOutcome", "reason"] as const;
  const numberKeys = ["queryLength", "resultSize"] as const;
  const normalized: Record<string, unknown> = {
    timestamp: value.timestamp, operation: value.operation, workspaceId: value.workspaceId,
    status: value.status, durationMs: value.durationMs,
  };
  for (const key of textKeys) {
    const item = value[key];
    if (item !== undefined) {
      if (typeof item !== "string" || item.length > (key === "path" ? 4096 : 256)) return null;
      normalized[key] = item;
    }
  }
  for (const key of numberKeys) {
    const item = value[key];
    if (item !== undefined) {
      if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 0) return null;
      normalized[key] = item;
    }
  }
  // Lifecycle data is not uploaded: it can contain uncontrolled nested metadata.
  return normalized as CompanionAuditEntry;
}

function parseRegistration(value: unknown): CompanionRegistration | null {
  if (!isRecord(value)) return null;
  if (value.deviceId !== undefined && !isPrefixedUuid(value.deviceId, "dev")) return null;
  if (typeof value.displayName !== "string" || value.displayName.trim().length === 0 || value.displayName.length > 200) return null;
  if (!isPlatform(value.platform)) return null;
  if (!Array.isArray(value.capabilities) || value.capabilities.length > 64 ||
      !value.capabilities.every((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= 100) ||
      new Set(value.capabilities).size !== value.capabilities.length) return null;
  return {
    ...(value.deviceId === undefined ? {} : { deviceId: value.deviceId }),
    displayName: value.displayName.trim(),
    platform: value.platform,
    capabilities: [...value.capabilities] as string[],
  };
}

function parseWorkspaces(value: unknown): CompanionWorkspace[] | null {
  if (!Array.isArray(value) || value.length > 256) return null;
  const result: CompanionWorkspace[] = [];
  const ids = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.workspaceId !== "string" || !entry.workspaceId ||
        typeof entry.name !== "string" || !entry.name ||
        (entry.workspaceKind !== "repository" && entry.workspaceKind !== "aggregate") ||
        typeof entry.enabled !== "boolean" || typeof entry.permissionProfile !== "string" ||
        typeof entry.confirmationMode !== "string" || typeof entry.writesEnabled !== "boolean" ||
        typeof entry.shellsEnabled !== "boolean" || !Array.isArray(entry.allowedShells) ||
        !entry.allowedShells.every((shell) => typeof shell === "string" && shell.length > 0 && shell.length <= 64)) return null;
    if (ids.has(entry.workspaceId)) return null;
    ids.add(entry.workspaceId);
    result.push({
      workspaceId: entry.workspaceId,
      name: entry.name,
      workspaceKind: entry.workspaceKind,
      enabled: entry.enabled,
      permissionProfile: entry.permissionProfile,
      confirmationMode: entry.confirmationMode,
      writesEnabled: entry.writesEnabled,
      shellsEnabled: entry.shellsEnabled,
      allowedShells: [...entry.allowedShells] as string[],
    });
  }
  return result;
}

function parseMaterializations(value: unknown): CompanionMaterializationAnnouncement[] | null {
  if (!Array.isArray(value) || value.length > 256) return null;
  const result: CompanionMaterializationAnnouncement[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || !isPrefixedUuid(entry.repositoryId, "repo") ||
        typeof entry.workspaceId !== "string" || !entry.workspaceId ||
        typeof entry.path !== "string" || !entry.path || entry.path.length > 4096) return null;
    result.push({ repositoryId: entry.repositoryId, workspaceId: entry.workspaceId, path: entry.path });
  }
  return result;
}

function parsePrincipal(value: unknown): AuthenticatedEdgePrincipal | null {
  if (!isRecord(value) || typeof value.subject !== "string" || !value.subject ||
      !Array.isArray(value.scopes) || !value.scopes.every((scope) => typeof scope === "string" && scope.length > 0)) return null;
  if (value.ownerScope !== undefined && typeof value.ownerScope !== "string") return null;
  if (value.userId !== undefined && !isPrefixedUuid(value.userId, "usr")) return null;
  return {
    subject: value.subject,
    scopes: [...value.scopes] as string[],
    ...(value.ownerScope === undefined ? {} : { ownerScope: value.ownerScope }),
    ...(value.userId === undefined ? {} : { userId: value.userId }),
  };
}

function isPrefixedUuid(value: unknown, prefix: "usr" | "repo" | "dev"): value is string {
  return typeof value === "string" &&
    new RegExp(`^${prefix}_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`, "iu").test(value);
}
function isHeartbeatId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && /^[A-Za-z0-9._-]+$/u.test(value);
}
function isMethod(value: unknown): value is EdgeHttpMethod { return value === "GET" || value === "POST" || value === "DELETE"; }
function isPlatform(value: unknown): value is CompanionPlatform { return value === "windows" || value === "linux" || value === "macos" || value === "unknown"; }
function parseRecord(value: string): Record<string, unknown> | null { try { const parsed: unknown = JSON.parse(value); return isRecord(parsed) ? parsed : null; } catch { return null; } }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function isStringRecord(value: unknown): value is Record<string, string> { return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string"); }
