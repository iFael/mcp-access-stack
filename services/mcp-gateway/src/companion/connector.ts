import os from "node:os";
import type { CompanionUpdateStatus } from "@mcp-access-stack/edge-protocol/companion-update-attempt";
import {
  BROWSER_LATENCY_ID_HEADER, BROWSER_LATENCY_RELAY_HEADER, browserLatencyOperation, createBrowserLatencyRecorder, latencyId,
  COMPANION_PROTOCOL_VERSION,
  COMPANION_AUDIT_FEATURE,
  PROGRESS_FEATURE,
  PERSISTENT_PROGRESS_FEATURE,
  COMPANION_UPDATE_FEATURE,
  WAKE_EVENTS_CAPABILITY,
  WAKE_ACK_FEATURE,
  UPDATE_WAKE_CAPABILITY,
  type CompanionUpdateRequest,
  type ProgressUpdate,
  MAX_EDGE_REQUEST_BODY_BYTES,
  MAX_EDGE_RESPONSE_BODY_BYTES,
  isAllowedEdgeRequest,
  parseEdgeToCompanionMessage,
  type WakeEvent,
  utf8ByteLength,
  type CompanionHttpResponseMessage,
  type CompanionPlatform,
  type CompanionReadyMessage,
} from "@mcp-access-stack/edge-protocol";
import { AppError } from "@vs-code-gpt/shared";
import WebSocket, { type ClientOptions, type RawData } from "ws";
import {
  EDGE_INTERNAL_ASSERTION_HEADER,
  EDGE_INTERNAL_PRINCIPAL_HEADER,
  assertValidEdgeInternalAssertion,
  encodeEdgeAuthenticatedPrincipal,
} from "../edge/internal-trust.js";
import type { DesktopOAuthClient } from "./desktop-oauth.js";
import type { LocalRepositoryManager } from "./local-repository-manager.js";
import type { CloudAuditQueue } from "./cloud-audit-queue.js";
import { WakeOutbox } from "../edge/wake-outbox.js";

const DEFAULT_MAX_PAYLOAD_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 8;
const DEFAULT_RECONNECT_MIN_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;

export const DEFAULT_COMPANION_CAPABILITIES = [
  "repositories",
  "files",
  "terminal",
  "background-tasks",
  "git",
  "source-control",
] as const;

const REQUEST_HEADER_ALLOWLIST = new Set([
  "accept",
  "content-type",
  "mcp-protocol-version",
  "mcp-session-id",
  "origin",
  "x-openai-session",
  "x-openai-subject",
]);

const RESPONSE_HEADER_ALLOWLIST = new Set([
  "allow",
  "cache-control",
  "content-type",
  "location",
  "mcp-protocol-version",
  "mcp-session-id",
  "origin",
  "retry-after",
  "www-authenticate",
]);

export interface CompanionConnectorOptions {
  edgeBaseUrl: URL;
  oauth: DesktopOAuthClient;
  internalAssertion: string;
  localBaseUrl: URL;
  repositories: LocalRepositoryManager;
  auditQueue?: CloudAuditQueue;
  wakeOutbox?: WakeOutbox;
  /** An unaudited workspace backend must never advertise executable capabilities. */
  workspaceReady?: () => boolean;
  displayName?: string;
  capabilities?: string[];
  maxPayloadBytes?: number;
  maxConcurrentRequests?: number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  webSocketFactory?: (url: URL, options: ClientOptions) => WebSocket;
  log?: (entry: Record<string, unknown>) => void;
  /** How many popup messages wait for the agent, announced to an Edge that offers userMessagesV1. */
  pendingUserMessages?: () => number;
  /** The execution node finished something the agent may wait for (needs the wake-events-v1 capability). */
  onWakeEvent?: (event: WakeEvent) => void;
  /** The execution node asks this device to install an update's Windows release (needs companion-update-v1). */
  onCompanionUpdateRequest?: (request: CompanionUpdateRequest) => void;
}

export class CompanionConnector {
  private readonly edgeUrl: URL;
  private readonly localBaseUrl: URL;
  private readonly maxPayloadBytes: number;
  private readonly maxConcurrentRequests: number;
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly recordLatency = createBrowserLatencyRecorder(e => this.log(e), "companion_connector");
  private readonly activeRequests = new Map<string, AbortController>();
  private socket: WebSocket | undefined;
  private edgeTakesUserMessages = false;
  private edgeTakesProgress = false;
  private edgeTakesPersistentProgress = false;
  private readonly wakeOutbox: WakeOutbox;
  private edgeTakesWakeAck = false;
  // Only the latest steps of each plan matter.
  private pendingProgress = new Map<string, ProgressUpdate>();
  private edgeTakesCompanionUpdates = false;
  private pendingUpdateStatus = new Map<string, CompanionUpdateStatus>();
  private stopped = false;
  private registered = false;

  get diagnosticConnectionState(): "registered" | "connecting" | "disconnected" | "stopped" {
    if (this.stopped) return "stopped";
    if (this.registered) return "registered";
    return this.socket && this.socket.readyState < WebSocket.CLOSING ? "connecting" : "disconnected";
  }

  constructor(private readonly options: CompanionConnectorOptions) {
    this.wakeOutbox = options.wakeOutbox ?? new WakeOutbox();
    this.edgeUrl = new URL("/companion", normalizeEdgeOrigin(options.edgeBaseUrl));
    this.edgeUrl.protocol = "wss:";
    this.localBaseUrl = validateLoopback(options.localBaseUrl);
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
    this.maxConcurrentRequests = options.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS;
    this.reconnectMinMs = options.reconnectMinMs ?? DEFAULT_RECONNECT_MIN_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    if (!Number.isInteger(this.heartbeatIntervalMs) || this.heartbeatIntervalMs <= 0 ||
        !Number.isInteger(this.heartbeatTimeoutMs) || this.heartbeatTimeoutMs <= 0) {
      throw new AppError("INVALID_ARGUMENT", "Companion heartbeat intervals must be positive integers.");
    }
    assertValidEdgeInternalAssertion(options.internalAssertion);
  }

  async run(signal?: AbortSignal): Promise<void> {
    let delayMs = this.reconnectMinMs;
    const abort = () => this.stop();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      while (!this.stopped && !signal?.aborted) {
        const ready = await this.connectOnce(signal);
        if (this.stopped || signal?.aborted) break;
        delayMs = ready ? this.reconnectMinMs : Math.min(delayMs * 2, this.reconnectMaxMs);
        await delay(delayMs, signal);
      }
    } finally {
      signal?.removeEventListener("abort", abort);
      this.stop();
    }
  }

  async announceState(): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    await this.sendReady(socket);
  }

  // An older Edge closes the connection on a message it does not know, so this
  // is sent only after the Edge offered userMessagesV1 on registration.
  announceUserMessages(pending: number): void {
    const socket = this.socket;
    if (!this.edgeTakesUserMessages || !socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify({
        type: "companion-user-messages",
        protocolVersion: COMPANION_PROTOCOL_VERSION,
        pending: Math.min(1_000, Math.max(0, Math.floor(pending))),
      }));
    } catch {
      // The next registration announces the count again.
    }
  }

  /**
   * The latest steps of a long operation on this device, for the plan card
   * whose planId the agent handed it. Held until an Edge that offers
   * progressV1 registers this device.
   */
  sendProgress(update: ProgressUpdate): void {
    this.pendingProgress.delete(update.planId);
    this.pendingProgress.set(update.planId, update);
    while (this.pendingProgress.size > 20) this.pendingProgress.delete(this.pendingProgress.keys().next().value!);
    this.flushProgress();
  }

  sendPersistentProgress(event: WakeEvent): void {
    if (event.kind === "update") return;
    this.wakeOutbox.enqueue(event);
    this.flushPersistentProgress();
  }

  private flushPersistentProgress(): void {
    const socket = this.socket;
    if (!this.edgeTakesPersistentProgress || !socket || socket.readyState !== WebSocket.OPEN) return;
    this.wakeOutbox.flush(this.edgeTakesWakeAck, (event, deliveryId) => {
      try {
        socket.send(JSON.stringify({ type: "companion-wake-event", protocolVersion: COMPANION_PROTOCOL_VERSION, event,
          ...(deliveryId === undefined ? {} : { deliveryId }) }));
        return true;
      } catch { return false; }
    });
  }

  private flushProgress(): void {
    const socket = this.socket;
    if (!this.edgeTakesProgress || !socket || socket.readyState !== WebSocket.OPEN) return;
    for (const [planId, update] of this.pendingProgress) {
      try {
        socket.send(JSON.stringify({ type: "companion-progress", protocolVersion: COMPANION_PROTOCOL_VERSION, update }));
      } catch {
        return;
      }
      this.pendingProgress.delete(planId);
    }
  }

  /** Where this device's install of an update stands; the latest is held until an Edge that offers companionUpdateV1 registers it. */
  sendCompanionUpdateStatus(status: CompanionUpdateStatus): void {
    this.pendingUpdateStatus.delete(status.updateId);
    this.pendingUpdateStatus.set(status.updateId, status);
    while (this.pendingUpdateStatus.size > 5) this.pendingUpdateStatus.delete(this.pendingUpdateStatus.keys().next().value!);
    this.flushCompanionUpdateStatus();
  }

  private flushCompanionUpdateStatus(): void {
    const socket = this.socket;
    if (!this.edgeTakesCompanionUpdates || !socket || socket.readyState !== WebSocket.OPEN) return;
    for (const [updateId, status] of this.pendingUpdateStatus) {
      try {
        socket.send(JSON.stringify({ type: "companion-update-status", protocolVersion: COMPANION_PROTOCOL_VERSION, status }));
      } catch {
        return;
      }
      this.pendingUpdateStatus.delete(updateId);
    }
  }

  stop(): void {
    this.stopped = true;
    this.registered = false;
    for (const controller of this.activeRequests.values()) controller.abort("companion_stopped");
    this.activeRequests.clear();
    const socket = this.socket;
    this.socket = undefined;
    this.options.auditQueue?.disconnect();
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, "MCP V3 local runtime shutdown");
  }

  private async connectOnce(signal?: AbortSignal): Promise<boolean> {
    let token;
    try {
      token = await this.options.oauth.getAccessToken(signal);
    } catch (error) {
      this.log({ event: "local_runtime_auth_failed", reason: errorName(error), ...safeErrorCode(error) });
      return false;
    }

    return new Promise<boolean>((resolve) => {
      let protocolReady = false;
      let registered = false;
      let settled = false;
      let heartbeatSequence = 0;
      let pendingHeartbeatId: string | undefined;
      let heartbeatInterval: ReturnType<typeof setInterval> | undefined;
      let heartbeatDeadline: ReturnType<typeof setTimeout> | undefined;
      const socketOptions: ClientOptions = {
        headers: { authorization: `Bearer ${token.accessToken}` },
        maxPayload: this.maxPayloadBytes,
        perMessageDeflate: false,
        handshakeTimeout: 15_000,
      };
      const socket = this.options.webSocketFactory
        ? this.options.webSocketFactory(this.edgeUrl, socketOptions)
        : new WebSocket(this.edgeUrl, socketOptions);
      this.socket = socket;
      this.registered = false;
      this.edgeTakesUserMessages = false;
      this.edgeTakesProgress = false;
      this.edgeTakesPersistentProgress = false;
      this.edgeTakesWakeAck = false;
      this.wakeOutbox.resetConnection();
      this.edgeTakesCompanionUpdates = false;
      const clearHeartbeat = () => {
        if (heartbeatInterval) clearInterval(heartbeatInterval);
        if (heartbeatDeadline) clearTimeout(heartbeatDeadline);
        heartbeatInterval = undefined;
        heartbeatDeadline = undefined;
        pendingHeartbeatId = undefined;
      };
      const startHeartbeat = () => {
        if (heartbeatInterval) return;
        heartbeatInterval = setInterval(() => {
          if (socket.readyState !== WebSocket.OPEN || pendingHeartbeatId !== undefined) return;
          this.flushPersistentProgress();
          const heartbeatId = String(++heartbeatSequence);
          pendingHeartbeatId = heartbeatId;
          try {
            socket.send(JSON.stringify({
              type: "companion-heartbeat",
              protocolVersion: COMPANION_PROTOCOL_VERSION,
              heartbeatId,
            }));
          } catch {
            socket.terminate();
            return;
          }
          heartbeatDeadline = setTimeout(() => {
            if (pendingHeartbeatId !== heartbeatId || socket.readyState !== WebSocket.OPEN) return;
            this.log({ event: "local_runtime_heartbeat_timeout", heartbeatId });
            socket.terminate();
          }, this.heartbeatTimeoutMs);
          heartbeatDeadline.unref?.();
        }, this.heartbeatIntervalMs);
        heartbeatInterval.unref?.();
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        clearHeartbeat();
        signal?.removeEventListener("abort", abort);
        if (this.socket === socket) {
          this.socket = undefined;
          this.registered = false;
        }
        resolve(protocolReady);
      };
      const abort = () => {
        if (socket.readyState < WebSocket.CLOSING) socket.close(1000, "MCP V3 local runtime shutdown");
      };
      signal?.addEventListener("abort", abort, { once: true });

      socket.on("message", (data, isBinary) => {
        void this.handleMessage(socket, data, isBinary).then((result) => {
          if (result.protocolReady) protocolReady = true;
          if (result.registered) {
            registered = true;
            this.registered = true;
            startHeartbeat();
          }
          if (result.heartbeatAckId !== undefined && result.heartbeatAckId === pendingHeartbeatId) {
            pendingHeartbeatId = undefined;
            if (heartbeatDeadline) clearTimeout(heartbeatDeadline);
            heartbeatDeadline = undefined;
          }
        }).catch((error) => {
          this.log({ event: "local_runtime_message_failed", reason: errorName(error) });
          if (socket.readyState === WebSocket.OPEN) socket.close(1011, "local runtime message failed");
        });
      });
      socket.on("error", (error) => this.log({ event: "local_runtime_socket_error", reason: errorName(error), ...safeErrorCode(error) }));
      socket.once("close", (code) => {
        this.options.auditQueue?.disconnect();
        this.log({ event: "local_runtime_socket_closed", code, protocolReady, registered });
        for (const controller of this.activeRequests.values()) controller.abort(`socket_closed_${code}`);
        this.activeRequests.clear();
        if (code === 4000) {
          this.stopped = true;
          this.log({ event: "local_runtime_superseded" });
        }
        finish();
      });
    });
  }

  private async handleMessage(
    socket: WebSocket,
    data: RawData,
    isBinary: boolean,
  ): Promise<{ protocolReady?: boolean; registered?: boolean; heartbeatAckId?: string }> {
    if (isBinary) {
      socket.close(1003, "binary messages are not supported");
      return {};
    }
    const buffer = toBuffer(data);
    if (buffer.byteLength > this.maxPayloadBytes) {
      socket.close(1009, "message too large");
      return {};
    }
    const message = parseEdgeToCompanionMessage(buffer.toString("utf8"));
    if (!message) {
      socket.close(1008, "invalid companion message");
      return {};
    }

    if (message.type === "companion-hello") {
      await this.sendReady(socket);
      return { protocolReady: true };
    }
    if (message.type === "companion-registered") {
      await this.options.repositories.setDeviceId(message.deviceId);
      this.log({ event: "local_runtime_registered", deviceId: message.deviceId });
      this.edgeTakesUserMessages = socket === this.socket && message.features?.includes("userMessagesV1") === true;
      this.edgeTakesProgress = socket === this.socket && message.features?.includes(PROGRESS_FEATURE) === true;
      this.edgeTakesPersistentProgress = socket === this.socket && message.features?.includes(PERSISTENT_PROGRESS_FEATURE) === true;
      this.edgeTakesWakeAck = socket === this.socket && message.features?.includes(WAKE_ACK_FEATURE) === true;
      this.edgeTakesCompanionUpdates = socket === this.socket && message.features?.includes(COMPANION_UPDATE_FEATURE) === true;
      if (this.options.pendingUserMessages) this.announceUserMessages(this.options.pendingUserMessages());
      this.flushProgress();
      this.flushPersistentProgress();
      this.flushCompanionUpdateStatus();
      if (socket === this.socket && message.features?.includes(COMPANION_AUDIT_FEATURE)) {
        this.options.auditQueue?.connect((batch) => {
          if (socket.readyState !== WebSocket.OPEN) return false;
          try { socket.send(JSON.stringify(batch)); return true; } catch { return false; }
        });
      }
      return { protocolReady: true, registered: true };
    }
    if (message.type === "edge-wake-ack") {
      if (socket === this.socket && this.edgeTakesWakeAck) this.wakeOutbox.acknowledge(message.deliveryId);
      return { protocolReady: true };
    }
    if (message.type === "companion-audit-ack") {
      this.options.auditQueue?.acknowledge(message.batchId);
      return { protocolReady: true };
    }
    if (message.type === "companion-heartbeat-ack") {
      return { protocolReady: true, heartbeatAckId: message.heartbeatId };
    }
    if (message.type === "companion-wake-event") {
      this.options.onWakeEvent?.(message.event);
      return { protocolReady: true };
    }
    if (message.type === "companion-update-request") {
      this.options.onCompanionUpdateRequest?.(message.request);
      return { protocolReady: true };
    }
    if (message.type === "http-cancel") {
      this.activeRequests.get(message.requestId)?.abort(message.reason);
      return { protocolReady: true };
    }
    if (this.activeRequests.has(message.requestId)) {
      socket.close(1008, "duplicate request id");
      return { protocolReady: true };
    }
    if (this.activeRequests.size >= this.maxConcurrentRequests) {
      this.sendResponse(socket, {
        type: "http-response",
        protocolVersion: COMPANION_PROTOCOL_VERSION,
        requestId: message.requestId,
        status: 503,
        headers: { "content-type": "application/json; charset=utf-8", "retry-after": "1" },
        body: JSON.stringify({ error: "local_runtime_busy" }),
      });
      return { protocolReady: true };
    }

    const controller = new AbortController();
    this.activeRequests.set(message.requestId, controller);
    try {
      await this.forwardRequest(socket, message, controller.signal);
    } finally {
      this.activeRequests.delete(message.requestId);
    }
    return { protocolReady: true };
  }

  private async sendReady(socket: WebSocket): Promise<void> {
    const audited = this.options.workspaceReady?.() ?? true;
    const summaries = audited ? await this.options.repositories.listWorkspaceSummaries() : [];
    const workspaceIds = new Set(summaries.map((workspace) => workspace.id));
    const deviceId = this.options.repositories.getDeviceId();
    const registration = {
      ...(deviceId === undefined ? {} : { deviceId }),
      displayName: this.options.displayName?.trim() || os.hostname() || "MCP V3 device",
      platform: platformName(process.platform),
      capabilities: audited
        ? (this.options.capabilities ?? [...DEFAULT_COMPANION_CAPABILITIES])
        : (this.options.capabilities ?? [...DEFAULT_COMPANION_CAPABILITIES])
          .filter((capability) => capability === "browser" ||
            capability === WAKE_EVENTS_CAPABILITY ||
            capability === UPDATE_WAKE_CAPABILITY),
    };
    const ready: CompanionReadyMessage = {
      type: "companion-ready",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      registration,
      workspaces: summaries.map((workspace) => ({
        workspaceId: workspace.id,
        name: workspace.name,
        workspaceKind: workspace.workspaceKind ?? "repository",
        enabled: workspace.enabled,
        permissionProfile: workspace.permissionProfile,
        confirmationMode: workspace.confirmationMode,
        writesEnabled: workspace.writesEnabled,
        shellsEnabled: workspace.shellsEnabled,
        allowedShells: [...workspace.allowedShells],
      })),
      materializations: this.options.repositories.listMaterializationAnnouncements()
        .filter((materialization) => workspaceIds.has(materialization.workspaceId)),
    };
    socket.send(JSON.stringify(ready));
  }

  private async forwardRequest(
    socket: WebSocket,
    message: Extract<ReturnType<typeof parseEdgeToCompanionMessage>, { type: "http-request" }>,
    signal: AbortSignal,
  ): Promise<void> {
    const rootId = latencyId(message.headers[BROWSER_LATENCY_ID_HEADER]);
    const measured = this.recordLatency({ requestId: rootId ?? message.requestId, relayRequestId: message.requestId }, browserLatencyOperation(message.body));
    const metrics: Record<string, unknown> = { requestBytes: utf8ByteLength(message.body) };
    let outcome: "success" | "error" = "error";
    try {
      if (utf8ByteLength(message.body) > MAX_EDGE_REQUEST_BODY_BYTES) {
        this.sendErrorResponse(socket, message.requestId, 413, "request_too_large");
        return;
      }
      if (!isAllowedEdgeRequest(message.method, message.path)) {
        this.sendErrorResponse(socket, message.requestId, 404, "edge_route_not_allowed");
        return;
      }
      const localUrl = new URL(message.path, this.localBaseUrl);
      if (localUrl.origin !== this.localBaseUrl.origin) {
        this.sendErrorResponse(socket, message.requestId, 400, "invalid_local_route");
        return;
      }
      const headers = collectAllowedHeaders(message.headers, REQUEST_HEADER_ALLOWLIST);
      headers.set(BROWSER_LATENCY_ID_HEADER, rootId ?? message.requestId);
      headers.set(BROWSER_LATENCY_RELAY_HEADER, message.requestId);
      headers.set(EDGE_INTERNAL_ASSERTION_HEADER, this.options.internalAssertion);
      headers.set(EDGE_INTERNAL_PRINCIPAL_HEADER, encodeEdgeAuthenticatedPrincipal(message.principal));
      try {
        const fetchingAt = performance.now();
        const response = await fetch(localUrl, {
          method: message.method,
          headers,
          redirect: "manual",
          signal,
          ...(message.method === "GET" || message.body.length === 0 ? {} : { body: message.body }),
        });
        metrics.fetchMs = performance.now() - fetchingAt;
        const readingAt = performance.now();
        const body = await response.text();
        metrics.responseReadMs = performance.now() - readingAt;
        metrics.responseBytes = utf8ByteLength(body);
        metrics.responseStatus = response.status;
        if (utf8ByteLength(body) > MAX_EDGE_RESPONSE_BODY_BYTES) {
          this.sendErrorResponse(socket, message.requestId, 502, "gateway_response_too_large");
          return;
        }
        outcome = response.ok ? "success" : "error";
        metrics.serializationMs = this.sendResponse(socket, {
          type: "http-response",
          protocolVersion: COMPANION_PROTOCOL_VERSION,
          requestId: message.requestId,
          status: response.status,
          headers: collectHeaders(response.headers, RESPONSE_HEADER_ALLOWLIST),
          body,
        });
      } catch (error) {
        if (signal.aborted) return;
        this.log({ event: "local_runtime_gateway_error", reason: errorName(error) });
        this.sendErrorResponse(socket, message.requestId, 502, "local_gateway_unavailable");
      }
    } finally {
      measured.finish(signal.aborted ? signal.reason === "timeout" ? "timeout" : "cancelled" : outcome, metrics);
    }
  }

  private sendErrorResponse(socket: WebSocket, requestId: string, status: number, error: string): void {
    this.sendResponse(socket, {
      type: "http-response",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      requestId,
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error }),
    });
  }

  private sendResponse(socket: WebSocket, response: CompanionHttpResponseMessage): number {
    if (socket.readyState !== WebSocket.OPEN) return 0;
    const started = performance.now();
    const raw = JSON.stringify(response);
    const serializationMs = performance.now() - started;
    socket.send(raw);
    return serializationMs;
  }

  private log(entry: Record<string, unknown>): void {
    this.options.log?.(entry);
  }
}

function normalizeEdgeOrigin(input: URL): URL {
  const url = new URL(input.href);
  if (url.protocol !== "https:" || url.pathname !== "/" || url.username || url.password || url.search || url.hash) {
    throw new AppError("INVALID_ARGUMENT", "MCP V3 edge URL must be a credential-free HTTPS origin.");
  }
  return url;
}

function validateLoopback(input: URL): URL {
  const url = new URL(input.href);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.pathname !== "/" || url.username || url.password || url.search || url.hash) {
    throw new AppError("INVALID_ARGUMENT", "MCP V3 local Gateway must use a credential-free loopback HTTP origin.");
  }
  return url;
}

function platformName(platform: NodeJS.Platform): CompanionPlatform {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  if (platform === "linux") return "linux";
  return "unknown";
}

function collectAllowedHeaders(headers: Record<string, string>, allowlist: Set<string>): Headers {
  const result = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    const normalized = name.toLowerCase();
    if (allowlist.has(normalized)) result.set(normalized, value);
  }
  return result;
}

function collectHeaders(headers: Headers, allowlist: Set<string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of headers.entries()) {
    const normalized = name.toLowerCase();
    if (allowlist.has(normalized)) result[normalized] = value;
  }
  return result;
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  throw new AppError("RELAY_PROTOCOL_ERROR", "Unsupported WebSocket payload type.");
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => { signal?.removeEventListener("abort", abort); resolve(); };
    const timeout = setTimeout(done, ms);
    const abort = () => { clearTimeout(timeout); done(); };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function errorName(error: unknown): string {
  return typeof error === "object" && error !== null && "name" in error && typeof error.name === "string"
    ? error.name.slice(0, 128)
    : "UnknownError";
}

// Only stable, non-secret transport error codes may enter logs, never exception messages.
function safeErrorCode(error: unknown): { code?: string } {
  for (const value of [error, typeof error === "object" && error !== null && "cause" in error ? error.cause : null]) {
    if (typeof value !== "object" || value === null || !("code" in value)) continue;
    const code = value.code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code)) return { code };
  }
  return {};
}
