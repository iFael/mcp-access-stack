import { parseEdgeToConnectorMessage, type CompanionUpdateStatus } from "@mcp-access-stack/edge-protocol/companion-update-attempt";
import {
  BROWSER_LATENCY_ID_HEADER, BROWSER_LATENCY_RELAY_HEADER, browserLatencyOperation, createBrowserLatencyRecorder, latencyId,
  EDGE_PROTOCOL_VERSION,
  WAKE_EVENTS_FEATURE,
  WAKE_ACK_FEATURE,
  PROGRESS_FEATURE,
  UPDATE_WAKE_FEATURE,
  COMPANION_UPDATE_FEATURE,
  type CompanionUpdateRequest,
  type ProgressUpdate,
  type WakeEvent,
  MAX_EDGE_REQUEST_BODY_BYTES,
  MAX_EDGE_RESPONSE_BODY_BYTES,
  isAllowedEdgeRequest,
  parseConnectorToEdgeMessage,
  utf8ByteLength,
  type ConnectorRuntimeIdentity,
  type EdgeHttpResponseMessage,
} from "@mcp-access-stack/edge-protocol";
import { AppError } from "@vs-code-gpt/shared";
import {
  EDGE_INTERNAL_ASSERTION_HEADER,
  EDGE_INTERNAL_PRINCIPAL_HEADER,
  assertValidEdgeInternalAssertion,
  encodeEdgeAuthenticatedPrincipal,
} from "./internal-trust.js";
import WebSocket, { type RawData } from "ws";
import { TLSSocket } from "node:tls";
import { offerId, ownerFramePrefix } from "@mcp-access-stack/edge-protocol/vm1-owner-transport";
import type { Vm1OwnerPort } from "./vm1-owner-port.js";
import { WakeOutbox } from "./wake-outbox.js";

export type RuntimeProgressUpdate = ProgressUpdate & {
  activity?: { status: "running" | "waiting" | "idle"; observedAt: string };
};

const DEFAULT_MAX_PAYLOAD_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 8;
const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_RECONNECT_MIN_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;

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

export interface EdgeConnectorOptions {
  edgeUrl: string | URL;
  token: string;
  internalAssertion: string;
  localBaseUrl: string | URL;
  runtimeIdentity?: Omit<ConnectorRuntimeIdentity, "connectionGeneration">;
  maxPayloadBytes?: number;
  maxConcurrentRequests?: number;
  heartbeatIntervalMs?: number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  now?: () => number;
  random?: () => number;
  log?: (entry: EdgeConnectorLog) => void;
  /** A companion's answer to requestCompanionUpdate. */
  onCompanionUpdateStatus?: (status: CompanionUpdateStatus) => void;
  wakeOutbox?: WakeOutbox;
  /** Import-only observation. No production composition supplies this port. */
  vm1Observation?: Vm1OwnerPort;
}

export type EdgeConnectorCloseClassification = "normal" | "service_restart" | "abnormal";

export interface EdgeConnectorErrorDiagnostic {
  name: string;
  message: string;
  code?: string | number;
}

export interface EdgeConnectorLog {
  event: string;
  generation?: number;
  requestId?: string;
  status?: number | string;
  reason?: string;
  reconnectInMs?: number;
  backoffMs?: number;
  activeRequests?: number;
  connectionStartedAtMs?: number;
  connectedAtMs?: number;
  readyAtMs?: number;
  endedAtMs?: number;
  durationMs?: number;
  closeCode?: number;
  closeReason?: string;
  closeClassification?: EdgeConnectorCloseClassification;
  pingCount?: number;
  pongCount?: number;
  heartbeatTimeout?: boolean;
  connectionFailures?: number;
  consecutiveFailures?: number;
  offlineDurationMs?: number;
  connectorInstanceId?: string;
  processStartedAt?: string;
  catalogContractRevision?: string;
  toolSetRevision?: string;
  toolCount?: number;
  serverVersion?: string;
  error?: EdgeConnectorErrorDiagnostic;
}

type ConnectionState = {
  verifiedTls?: boolean;
  observation?: ReturnType<Vm1OwnerPort["bind"]>;
  protocolReady: boolean;
  connectionStartedAtMs: number;
  connectedAtMs?: number;
  readyAtMs?: number;
  pingCount: number;
  pongCount: number;
  heartbeatTimeout: boolean;
};

export class EdgeConnector {
  private readonly observation: Vm1OwnerPort | undefined;
  private readonly edgeUrl: URL;
  private readonly localBaseUrl: URL;
  private readonly maxPayloadBytes: number;
  private readonly maxConcurrentRequests: number;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly recordLatency = createBrowserLatencyRecorder(e => this.log({ ...e, event: String(e.event) }), "oracle_connector");
  private readonly activeRequests = new Map<string, AbortController>();
  private socket: WebSocket | undefined;
  private connection: ConnectionState | undefined;
  private stopped = false;
  private generation = 0;
  private connectionFailures = 0;
  private consecutiveFailures = 0;
  private offlineSinceMs: number | null = null;
  private edgeTakesWakeEvents = false;
  private readonly wakeOutbox: WakeOutbox;
  private edgeTakesWakeAck = false;
  private edgeTakesProgress = false;
  private edgeTakesUpdateWake = false;
  private edgeTakesCompanionUpdates = false;
  // Only the latest steps of each plan matter.
  private pendingProgress = new Map<string, RuntimeProgressUpdate>();

  constructor(private readonly options: EdgeConnectorOptions) {
    this.wakeOutbox = options.wakeOutbox ?? new WakeOutbox();
    this.edgeUrl = validateEdgeUrl(options.edgeUrl);
    this.observation = options.vm1Observation;
    if (this.observation) {
      const ready = parseConnectorToEdgeMessage(JSON.stringify({
        type: "connector-ready", protocolVersion: EDGE_PROTOCOL_VERSION,
        runtime: { ...options.runtimeIdentity, connectionGeneration: 1 },
      }));
      if (this.edgeUrl.protocol !== "wss:" || !options.runtimeIdentity ||
          ready?.type !== "connector-ready" || !ready.runtime) {
        throw new AppError("INVALID_ARGUMENT", "VM1 observation requires an identified WSS connector.");
      }
      this.options = { ...options, runtimeIdentity: { ...options.runtimeIdentity } };
    }
    this.edgeUrl.searchParams.set("protocol", String(EDGE_PROTOCOL_VERSION));
    this.localBaseUrl = validateLocalBaseUrl(options.localBaseUrl);
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
    this.maxConcurrentRequests = options.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
    this.reconnectMinMs = options.reconnectMinMs ?? DEFAULT_RECONNECT_MIN_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;

    if (!options.token || options.token.length < 32) {
      throw new AppError("INVALID_ARGUMENT", "Connector token must contain at least 32 characters.");
    }
    assertValidEdgeInternalAssertion(options.internalAssertion);
    for (const [name, value] of [
      ["maxPayloadBytes", this.maxPayloadBytes],
      ["maxConcurrentRequests", this.maxConcurrentRequests],
      ["heartbeatIntervalMs", this.heartbeatIntervalMs],
      ["reconnectMinMs", this.reconnectMinMs],
      ["reconnectMaxMs", this.reconnectMaxMs],
    ] as const) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new AppError("INVALID_ARGUMENT", `${name} must be a positive integer.`);
      }
    }
    if (this.reconnectMaxMs < this.reconnectMinMs) {
      throw new AppError("INVALID_ARGUMENT", "reconnectMaxMs must be greater than or equal to reconnectMinMs.");
    }
  }

  async run(signal?: AbortSignal): Promise<void> {
    let reconnectDelay = this.reconnectMinMs;
    if (this.offlineSinceMs === null) this.offlineSinceMs = this.now();
    const abort = () => this.stop();
    signal?.addEventListener("abort", abort, { once: true });

    try {
      while (!this.stopped && !signal?.aborted) {
        const healthy = await this.connectOnce(signal);
        if (this.stopped || signal?.aborted) break;
        reconnectDelay = healthy
          ? this.reconnectMinMs
          : Math.min(reconnectDelay * 2, this.reconnectMaxMs);
        const reconnectInMs = addJitter(reconnectDelay, this.random);
        this.log({
          event: "edge_connector_reconnecting",
          generation: this.generation,
          reconnectInMs,
          backoffMs: reconnectDelay,
          connectionFailures: this.connectionFailures,
          consecutiveFailures: this.consecutiveFailures,
          offlineDurationMs: this.currentOfflineDurationMs(),
          activeRequests: this.activeRequests.size,
        });
        await delay(reconnectInMs, signal);
      }
    } finally {
      signal?.removeEventListener("abort", abort);
      this.stop();
    }
  }

  /**
   * Something the agent may be waiting for ended here (a background task, a
   * GitHub checks watch). The Edge passes it to the user's companions, which
   * wake the ChatGPT conversation. Held while the Edge is unreachable.
   */
  sendWakeEvent(event: WakeEvent): void {
    this.wakeOutbox.enqueue(event);
    this.flushWakeEvents();
  }

  private flushWakeEvents(): void {
    const socket = this.socket;
    if (!this.edgeTakesWakeEvents || !socket || socket.readyState !== WebSocket.OPEN) return;
    this.wakeOutbox.flush(this.edgeTakesWakeAck, (event, deliveryId) => {
      if (event.kind === "update" && !this.edgeTakesUpdateWake) return false;
      try {
        socket.send(JSON.stringify({ type: "connector-wake-event", protocolVersion: EDGE_PROTOCOL_VERSION, event,
          ...(deliveryId === undefined ? {} : { deliveryId }) }));
        return true;
      } catch { return false; }
    });
  }

  /**
   * The latest steps of a long operation here, for the plan card whose planId
   * the agent handed it. Held while the Edge is unreachable.
   */
  sendProgress(update: RuntimeProgressUpdate): void {
    this.pendingProgress.delete(update.planId);
    this.pendingProgress.set(update.planId, update);
    while (this.pendingProgress.size > 20) this.pendingProgress.delete(this.pendingProgress.keys().next().value!);
    this.flushProgress();
  }

  /**
   * Asks the user's companions to install an update's Windows release. Not
   * held: the caller repeats it while it waits, and an Edge without
   * companionUpdateV1 never answers, which the caller reports.
   */
  requestCompanionUpdate(request: CompanionUpdateRequest): void {
    const socket = this.socket;
    if (!this.edgeTakesCompanionUpdates || !socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify({ type: "connector-companion-update", protocolVersion: EDGE_PROTOCOL_VERSION, request }));
    } catch {
      // Asked again on the next poll.
    }
  }

  private flushProgress(): void {
    const socket = this.socket;
    if (!this.edgeTakesProgress || !socket || socket.readyState !== WebSocket.OPEN) return;
    for (const [planId, update] of this.pendingProgress) {
      try {
        const { activity, ...legacyUpdate } = update;
        socket.send(JSON.stringify({ type: "connector-progress", protocolVersion: EDGE_PROTOCOL_VERSION,
          update: legacyUpdate, ...(activity === undefined ? {} : { activity }) }));
      } catch {
        return;
      }
      this.pendingProgress.delete(planId);
    }
  }

  stop(): void {
    this.stopped = true;
    this.connection?.observation?.close();
    this.abortAllRequests("connector_stopped");
    const socket = this.socket;
    this.socket = undefined;
    if (socket && socket.readyState < WebSocket.CLOSING) {
      socket.close(1000, "connector shutdown");
    }
  }

  private connectOnce(signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const generation = ++this.generation;
      const connectionStartedAtMs = this.now();
      let settled = false;
      let heartbeat: NodeJS.Timeout | undefined;
      let isAlive = true;
      const connectionState: ConnectionState = {
        protocolReady: false,
        connectionStartedAtMs,
        pingCount: 0,
        pongCount: 0,
        heartbeatTimeout: false,
      };
      const socket = new WebSocket(this.edgeUrl, {
        ...(this.observation ? { rejectUnauthorized: true } : {}),
        headers: { authorization: `Bearer ${this.options.token}` },
        maxPayload: this.maxPayloadBytes,
        perMessageDeflate: false,
        handshakeTimeout: 15_000,
      });
      this.connection?.observation?.close();
      this.connection = connectionState;
      this.socket = socket;
      if (this.observation) {
        socket.once("upgrade", response => {
          const tls = response.socket;
          connectionState.verifiedTls = tls instanceof TLSSocket && tls.encrypted && tls.authorized;
        });
      }
      this.edgeTakesWakeEvents = false;
      this.edgeTakesWakeAck = false;
      this.wakeOutbox.resetConnection();
      this.log({
        event: "edge_connector_connecting",
        generation,
        connectionStartedAtMs,
        connectionFailures: this.connectionFailures,
        consecutiveFailures: this.consecutiveFailures,
        offlineDurationMs: this.currentOfflineDurationMs(),
        activeRequests: this.activeRequests.size,
      });

      const finish = () => {
        if (settled) return;
        settled = true;
        connectionState.observation?.close();
        if (this.connection === connectionState) this.connection = undefined;
        if (heartbeat) clearInterval(heartbeat);
        signal?.removeEventListener("abort", abort);
        if (this.socket === socket) this.socket = undefined;
        resolve(connectionState.protocolReady);
      };
      const abort = () => {
        if (socket.readyState < WebSocket.CLOSING) socket.close(1000, "connector shutdown");
      };
      signal?.addEventListener("abort", abort, { once: true });

      socket.once("open", () => {
        connectionState.connectedAtMs = this.now();
        heartbeat = setInterval(() => {
          if (!isAlive) {
            connectionState.heartbeatTimeout = true;
            connectionState.observation?.close();
            this.log({
              event: "edge_connector_heartbeat_timeout",
              generation,
              pingCount: connectionState.pingCount,
              pongCount: connectionState.pongCount,
              heartbeatTimeout: true,
              connectionFailures: this.connectionFailures,
              consecutiveFailures: this.consecutiveFailures,
              activeRequests: this.activeRequests.size,
            });
            socket.terminate();
            return;
          }
          isAlive = false;
          connectionState.pingCount += 1;
          socket.ping();
          if (connectionState.protocolReady) this.flushWakeEvents();
          this.log({
            event: "edge_connector_ping",
            generation,
            pingCount: connectionState.pingCount,
            pongCount: connectionState.pongCount,
            activeRequests: this.activeRequests.size,
          });
        }, this.heartbeatIntervalMs);
        heartbeat.unref();
        this.log({
          event: "edge_connector_connected",
          generation,
          connectionStartedAtMs,
          connectedAtMs: connectionState.connectedAtMs,
          activeRequests: this.activeRequests.size,
        });
      });

      socket.on("pong", () => {
        isAlive = true;
        connectionState.pongCount += 1;
        this.log({
          event: "edge_connector_pong",
          generation,
          pingCount: connectionState.pingCount,
          pongCount: connectionState.pongCount,
          activeRequests: this.activeRequests.size,
        });
      });
      socket.on("ping", () => { isAlive = true; });
      socket.on("message", (data, isBinary) => {
        void this.handleMessage(socket, data, isBinary, generation, connectionState).catch((error) => {
          connectionState.observation?.close();
          const diagnostic = sanitizeErrorDiagnostic(error);
          this.log({
            event: "edge_connector_message_failed",
            generation,
            reason: diagnostic.name,
            error: diagnostic,
            activeRequests: this.activeRequests.size,
          });
          if (socket.readyState === WebSocket.OPEN) socket.close(1011, "message handler failed");
        });
      });
      socket.on("error", (error) => {
        connectionState.observation?.close();
        const diagnostic = sanitizeErrorDiagnostic(error);
        this.log({
          event: "edge_connector_connection_error",
          generation,
          reason: diagnostic.name,
          error: diagnostic,
          connectionFailures: this.connectionFailures,
          consecutiveFailures: this.consecutiveFailures,
          activeRequests: this.activeRequests.size,
        });
      });
      socket.once("close", (code, rawReason) => {
        connectionState.observation?.close();
        const endedAtMs = this.now();
        if (!connectionState.protocolReady) {
          this.connectionFailures += 1;
          this.consecutiveFailures += 1;
        }
        if (this.offlineSinceMs === null) this.offlineSinceMs = endedAtMs;
        const closeReason = sanitizeDiagnosticText(rawReason.toString("utf8"));
        this.abortAllRequests(`socket_closed_${code}`);
        this.log({
          event: "edge_connector_disconnected",
          generation,
          status: code,
          closeCode: code,
          closeReason,
          reason: closeReason,
          closeClassification: classifyClose(code),
          connectionStartedAtMs,
          ...(connectionState.connectedAtMs === undefined ? {} : { connectedAtMs: connectionState.connectedAtMs }),
          ...(connectionState.readyAtMs === undefined ? {} : { readyAtMs: connectionState.readyAtMs }),
          endedAtMs,
          durationMs: Math.max(0, endedAtMs - connectionStartedAtMs),
          pingCount: connectionState.pingCount,
          pongCount: connectionState.pongCount,
          heartbeatTimeout: connectionState.heartbeatTimeout,
          connectionFailures: this.connectionFailures,
          consecutiveFailures: this.consecutiveFailures,
          offlineDurationMs: this.currentOfflineDurationMs(endedAtMs),
          activeRequests: this.activeRequests.size,
        });
        finish();
      });
    });
  }

  private async handleMessage(
    socket: WebSocket,
    data: RawData,
    isBinary: boolean,
    generation: number,
    connectionState: ConnectionState,
  ): Promise<void> {
    if (isBinary) {
      connectionState.observation?.close();
      socket.close(1003, "binary messages are not supported");
      return;
    }
    const buffer = toBuffer(data);
    if (buffer.byteLength > this.maxPayloadBytes) {
      connectionState.observation?.close();
      socket.close(1009, "message too large");
      return;
    }

    const raw = buffer.toString("utf8");
    if (connectionState.observation && raw.startsWith(ownerFramePrefix)) {
      connectionState.observation.receive(raw);
      return;
    }
    const message = parseEdgeToConnectorMessage(raw);
    if (!message) {
      connectionState.observation?.close();
      socket.close(1008, "invalid edge message");
      return;
    }

    if (message.type === "edge-hello") {
      if (connectionState.protocolReady) {
        connectionState.observation?.close();
        socket.close(1008, "duplicate edge hello");
        return;
      }
      connectionState.protocolReady = true;
      connectionState.readyAtMs = this.now();
      this.edgeTakesWakeEvents = message.features?.includes(WAKE_EVENTS_FEATURE) ?? false;
      this.edgeTakesWakeAck = message.features?.includes(WAKE_ACK_FEATURE) ?? false;
      this.edgeTakesProgress = message.features?.includes(PROGRESS_FEATURE) ?? false;
      this.edgeTakesUpdateWake = message.features?.includes(UPDATE_WAKE_FEATURE) ?? false;
      this.edgeTakesCompanionUpdates = message.features?.includes(COMPANION_UPDATE_FEATURE) ?? false;
      const offlineDurationMs = this.currentOfflineDurationMs(connectionState.readyAtMs);
      this.offlineSinceMs = null;
      this.consecutiveFailures = 0;
      const runtime = this.options.runtimeIdentity === undefined
        ? undefined
        : { ...this.options.runtimeIdentity, connectionGeneration: generation };
      const port = this.observation;
      const hello = connectionState.verifiedTls && port && runtime?.version === 1 ? offerId(raw) : undefined;
      socket.send(JSON.stringify({
        type: "connector-ready",
        protocolVersion: EDGE_PROTOCOL_VERSION,
        ...(runtime === undefined ? {} : { runtime }),
        ...(hello ? { vm1ObservationV1: hello } : {}),
      }));
      if (hello && port && runtime && socket === this.socket && !this.stopped) {
        const live = () => !this.stopped && socket === this.socket &&
          generation === this.generation && socket.readyState === WebSocket.OPEN;
        connectionState.observation = port.bind({ hello, instance: runtime.connectorInstanceId, generation },
          frame => {
            if (!live()) throw new Error("VM1 observation unavailable");
            socket.send(frame, error => { if (error) connectionState.observation?.close(); });
          }, live);
      }
      this.flushWakeEvents();
      this.flushProgress();
      this.log({
        event: "edge_connector_ready",
        generation,
        connectionStartedAtMs: connectionState.connectionStartedAtMs,
        ...(connectionState.connectedAtMs === undefined ? {} : { connectedAtMs: connectionState.connectedAtMs }),
        readyAtMs: connectionState.readyAtMs,
        offlineDurationMs,
        pingCount: connectionState.pingCount,
        pongCount: connectionState.pongCount,
        connectionFailures: this.connectionFailures,
        consecutiveFailures: this.consecutiveFailures,
        activeRequests: this.activeRequests.size,
      });
      return;
    }

    if (!connectionState.protocolReady) {
      socket.close(1008, "edge hello required");
      return;
    }

    if (message.type === "edge-wake-ack") {
      if (socket === this.socket && this.edgeTakesWakeAck) this.wakeOutbox.acknowledge(message.deliveryId);
      return;
    }

    if (message.type === "http-cancel") {
      this.activeRequests.get(message.requestId)?.abort(message.reason);
      return;
    }

    if (message.type === "edge-companion-update-status") {
      this.options.onCompanionUpdateStatus?.(message.status);
      return;
    }

    if (this.activeRequests.has(message.requestId)) {
      connectionState.observation?.close();
      socket.close(1008, "duplicate request id");
      return;
    }
    if (this.activeRequests.size >= this.maxConcurrentRequests) {
      this.sendResponse(socket, {
        type: "http-response",
        protocolVersion: EDGE_PROTOCOL_VERSION,
        requestId: message.requestId,
        status: 503,
        headers: { "content-type": "application/json; charset=utf-8", "retry-after": "1" },
        body: JSON.stringify({ error: "connector_busy" }),
      });
      return;
    }

    const controller = new AbortController();
    this.activeRequests.set(message.requestId, controller);
    try {
      await this.forwardRequest(socket, message, controller.signal, generation);
    } finally {
      this.activeRequests.delete(message.requestId);
    }
  }

  private async forwardRequest(
    socket: WebSocket,
    message: Extract<ReturnType<typeof parseEdgeToConnectorMessage>, { type: "http-request" }>,
    signal: AbortSignal,
    generation: number,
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
          protocolVersion: EDGE_PROTOCOL_VERSION,
          requestId: message.requestId,
          status: response.status,
          headers: collectHeaders(response.headers, RESPONSE_HEADER_ALLOWLIST),
          body,
        });
        this.log({
          event: "edge_connector_request_completed",
          generation,
          requestId: message.requestId,
          status: response.status,
          activeRequests: this.activeRequests.size,
        });
      } catch (error) {
        if (signal.aborted) {
          this.log({
            event: "edge_connector_request_cancelled",
            generation,
            requestId: message.requestId,
            activeRequests: this.activeRequests.size,
          });
          return;
        }
        const diagnostic = sanitizeErrorDiagnostic(error);
        this.log({
          event: "edge_connector_gateway_error",
          generation,
          requestId: message.requestId,
          reason: diagnostic.name,
          error: diagnostic,
          activeRequests: this.activeRequests.size,
        });
        this.sendErrorResponse(socket, message.requestId, 502, "local_gateway_unavailable");
      }
    } finally {
      measured.finish(signal.aborted ? signal.reason === "timeout" ? "timeout" : "cancelled" : outcome, metrics);
    }
  }

  private sendErrorResponse(socket: WebSocket, requestId: string, status: number, error: string): void {
    this.sendResponse(socket, {
      type: "http-response",
      protocolVersion: EDGE_PROTOCOL_VERSION,
      requestId,
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error }),
    });
  }

  private sendResponse(socket: WebSocket, response: EdgeHttpResponseMessage): number {
    if (socket.readyState !== WebSocket.OPEN) return 0;
    const started = performance.now();
    const raw = JSON.stringify(response);
    const serializationMs = performance.now() - started;
    socket.send(raw);
    return serializationMs;
  }

  private abortAllRequests(reason: string): void {
    for (const controller of this.activeRequests.values()) {
      if (!controller.signal.aborted) controller.abort(reason);
    }
    this.activeRequests.clear();
  }

  private currentOfflineDurationMs(now = this.now()): number {
    return this.offlineSinceMs === null ? 0 : Math.max(0, now - this.offlineSinceMs);
  }

  private log(entry: EdgeConnectorLog): void {
    const runtime = this.options.runtimeIdentity;
    this.options.log?.({
      ...(runtime === undefined ? {} : {
        connectorInstanceId: runtime.connectorInstanceId,
        processStartedAt: runtime.processStartedAt,
        catalogContractRevision: runtime.catalogContractRevision,
        toolSetRevision: runtime.toolSetRevision,
        toolCount: runtime.toolCount,
        serverVersion: runtime.serverVersion,
      }),
      ...entry,
    });
  }
}

function validateEdgeUrl(value: string | URL): URL {
  const url = new URL(value.toString());
  if (!["ws:", "wss:"].includes(url.protocol)) {
    throw new AppError("INVALID_ARGUMENT", "Edge connector URL must use ws or wss.");
  }
  if (url.pathname !== "/connector" || url.username || url.password || url.search || url.hash) {
    throw new AppError("INVALID_ARGUMENT", "Edge connector URL must be an origin plus /connector without credentials, query, or fragment.");
  }
  return url;
}

function validateLocalBaseUrl(value: string | URL): URL {
  const url = new URL(value.toString());
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new AppError("INVALID_ARGUMENT", "Local Gateway URL must be a loopback HTTP origin.");
  }
  return url;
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

function addJitter(delayMs: number, random: () => number): number {
  const sample = Math.min(1, Math.max(0, random()));
  return Math.max(1, Math.round(delayMs * (0.8 + sample * 0.4)));
}

function classifyClose(code: number): EdgeConnectorCloseClassification {
  if (code === 1000) return "normal";
  if (code === 1012) return "service_restart";
  return "abnormal";
}

function sanitizeErrorDiagnostic(error: unknown): EdgeConnectorErrorDiagnostic {
  const record = typeof error === "object" && error !== null
    ? error as Record<string, unknown>
    : undefined;
  const name = typeof record?.name === "string" && record.name.trim()
    ? sanitizeDiagnosticText(record.name, 128)
    : "UnknownError";
  const message = typeof record?.message === "string"
    ? sanitizeDiagnosticText(record.message)
    : sanitizeDiagnosticText(String(error));
  const code = typeof record?.code === "string" || typeof record?.code === "number"
    ? record.code
    : undefined;
  return {
    name,
    message,
    ...(code === undefined ? {} : { code }),
  };
}

function sanitizeDiagnosticText(value: string, maximumLength = 256): string {
  const bounded = value
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\bBearer\s+[^\s,;]+/giu, "Bearer [REDACTED]")
    .replace(/\b(authorization|access[_-]?token|refresh[_-]?token|owner[_-]?token|connector[_-]?token|token)\s*[:=]\s*[^\s,;]+/giu, "$1=[REDACTED]")
    .replace(/\s+/gu, " ")
    .trim();
  return bounded.slice(0, maximumLength);
}

function delay(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timeout = setTimeout(finish, delayMs);
    const abort = () => {
      clearTimeout(timeout);
      finish();
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}
