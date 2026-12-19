import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ZodError } from "zod";
import {
  abortSignalError,
  AppError,
  BROWSER_OPERATION_TRACE_HEADER,
  isBrowserOperationTraceId,
  asAppError,
  createBrowserOperationFingerprint,
  createOperationDeadline,
  createOperationLifecycle,
  browserOperationInputSchemas,
  browserViewerControlSchema,
  browserOperationRequestSchema,
  browserOperationResultSchemas,
  type BrowserIdempotencyMetrics,
  type BrowserOperation,
  type OperationContext,
} from "@vs-code-gpt/shared";
import { BrowserAuditLogger } from "../infrastructure/browser-audit-log.js";
import {
  BrowserOperationTelemetry,
  type BrowserOperationalEvent,
  type BrowserOperationalFailureLayer,
} from "../infrastructure/browser-operation-telemetry.js";
import { BrowserOperationQueue } from "../services/browser-operation-queue.js";
import { BrowserUserControl } from "../services/browser-user-control.js";
import { BrowserIdempotencyRegistry } from "../services/browser-idempotency-registry.js";
import type { BrowserWorkerConfig } from "../config/browser-worker-config.js";
import { isBrowserAdvancedOperation } from "../policies/browser-operation-policy.js";
import type {
  BrowserOnlyFrameDelivery, BrowserOnlyFrameEmit, BrowserOnlyFrameGrant, BrowserOnlyPassiveTabBinding, BrowserRuntime,
} from "../services/browser-runtime.js";

/** Only trusted same-process composition can supply this object identity.
 * No HTTP request, legacy Worker bearer or header can create this capability. */
type BrowserOnlyLocalPassiveTabs = Readonly<{
  clientIdentity: object;
  binding: BrowserOnlyPassiveTabBinding;
  revocationSignal: AbortSignal;
}>;

type BrowserOnlyLocalFrame = BrowserOnlyFrameGrant & Readonly<{ clientIdentity: object }>;

export const B_FRAME_HTTP_TYPE = "application/vnd.mcp.browser-frame-request-v1+json";
const B_FRAME_HTTP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const B_FRAME_HTTP_MAX_BYTES = 384 * 1024;
const B_FRAME_HTTP_MAX_REQUESTS = 128; // No eviction into replayability.

function readPrivateFrameIds(value: unknown): { grantId: string; requestId: string } | null {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2) return null;
  const { grantId, requestId } = value as Record<string, unknown>;
  return typeof grantId === "string" && grantId.length === 36 && B_FRAME_HTTP_ID.test(grantId) &&
    typeof requestId === "string" && requestId.length === 36 && B_FRAME_HTTP_ID.test(requestId)
    ? { grantId, requestId } : null;
}


export class BrowserWorkerApplication {
  readonly #localBrowserOnlyFrame?: Readonly<{
    clientIdentity: object;
    read(signal: AbortSignal): Promise<BrowserOnlyFrameDelivery | null>;
  }>;
  #privateBrowserFrame?: {
    grant: BrowserOnlyFrameGrant;
    read(signal: AbortSignal): Promise<BrowserOnlyFrameDelivery | null>;
    seen: Set<string>;
  };
  #privateBrowserFramePending = false;
  private readonly audit: BrowserAuditLogger;
  private readonly operations: BrowserOperationQueue;
  private readonly idempotency: BrowserIdempotencyRegistry;
  private readonly telemetry: BrowserOperationTelemetry;
  private readonly userControl = new BrowserUserControl();
  readonly #localPassiveTabs?: Readonly<{
    clientIdentity: object;
    revocationSignal: AbortSignal;
    read: (signal: AbortSignal) => readonly string[] | null;
  }>;

  constructor(
    private readonly config: BrowserWorkerConfig,
    private readonly runtime: BrowserRuntime,
    telemetry?: BrowserOperationTelemetry,
    localPassiveTabs?: BrowserOnlyLocalPassiveTabs,
    localFrame?: BrowserOnlyLocalFrame,
    private readonly currentPrivateBrowserGrant?: () => BrowserOnlyFrameGrant | null,
  ) {
    if (config.host === "127.0.0.1" && localPassiveTabs &&
        typeof localPassiveTabs.clientIdentity === "object" && localPassiveTabs.clientIdentity !== null &&
        localPassiveTabs.revocationSignal instanceof AbortSignal && !localPassiveTabs.revocationSignal.aborted) {
      const read = runtime.createBrowserOnlyPassiveTabReader(localPassiveTabs.binding);
      if (read) this.#localPassiveTabs = Object.freeze({
        clientIdentity: localPassiveTabs.clientIdentity,
        revocationSignal: localPassiveTabs.revocationSignal,
        read,
      });
    }
    if (localFrame && this.config.host === "127.0.0.1" && this.config.headless === true &&
        typeof localFrame.clientIdentity === "object" && localFrame.clientIdentity !== null &&
        localFrame.clientIdentity !== localPassiveTabs?.clientIdentity) {
      try {
        const read = runtime.createBrowserOnlyFrameReader(localFrame);
        if (read) this.#localBrowserOnlyFrame = Object.freeze({ clientIdentity: localFrame.clientIdentity, read });
      } catch { /* No grant in an unqualified phase. */ }
    }
    this.audit = new BrowserAuditLogger(config.runtimeDirectory);
    this.telemetry = telemetry ?? new BrowserOperationTelemetry(config.runtimeDirectory);
    this.operations = new BrowserOperationQueue(config.maxConcurrentTabs ?? 4);
    this.idempotency = new BrowserIdempotencyRegistry({
      ...(config.idempotencyTtlMs === undefined
        ? {}
        : { ttlMs: config.idempotencyTtlMs }),
      ...(config.idempotencyMaxEntries === undefined
        ? {}
        : { maxEntries: config.idempotencyMaxEntries }),
      onDisposition: (idempotencyDisposition) => {
        this.telemetry.record({
          event: "browser_idempotency_disposition",
          idempotencyDisposition,
        });
      },
    });
  }

  /** In-process only; deliberately not dispatched by handle or by /operations. */
  readBrowserOnlyLocalTabRefs(clientIdentity: object, signal: AbortSignal): readonly string[] | null {
    const port = this.#localPassiveTabs;
    if (!port || this.config.host !== "127.0.0.1" || port.clientIdentity !== clientIdentity ||
        !(signal instanceof AbortSignal) || signal.aborted || port.revocationSignal.aborted) return null;
    const cancellation = AbortSignal.any([port.revocationSignal, signal]);
    try {
      const result = port.read(cancellation);
      return cancellation.aborted ? null : result;
    } catch { return null; }
  }

  /** B-only in-process delivery. No JPEG can escape in a resolved Promise. */
  async readBrowserOnlyLocalJpeg(
    clientIdentity: object, signal: AbortSignal, emit: BrowserOnlyFrameEmit,
  ): Promise<boolean> {
    const port = this.#localBrowserOnlyFrame;
    const allowed = () => this.#localBrowserOnlyFrame === port && !signal.aborted &&
      this.config.host === "127.0.0.1" && this.config.headless === true;
    if (!port || port.clientIdentity !== clientIdentity || !(signal instanceof AbortSignal) ||
        typeof emit !== "function" || !allowed()) return false;
    const deliver = await port.read(signal);
    return deliver !== null && allowed() && deliver(emit);
  }

/** Private /operations variant. The transport bearer never supplies the
   * current grant; this port is absent in the production bootstrap. */
  private async handlePrivateBrowserFrame(
    request: IncomingMessage, response: ServerResponse,
  ): Promise<void> {
    const unavailable = () => {
      if (!response.destroyed && !response.writableEnded) {
        response.statusCode = 404;
        response.end();
      }
    };
    response.setHeader("cache-control", "no-store");
    const current = this.currentPrivateBrowserGrant;
    if (!current || this.#privateBrowserFramePending || this.config.host !== "127.0.0.1" ||
        !this.config.headless || request.socket.remoteAddress !== "127.0.0.1" ||
        request.url !== "/operations" || !authenticate(request, this.config.token)) return unavailable();
    this.#privateBrowserFramePending = true;
    const disconnected = new AbortController();
    const disconnect = () => disconnected.abort();
    const deadline = Date.now() + 1_500;
    const timer = setTimeout(() => {
      disconnect();
      if (!request.complete) request.destroy();
    }, 1_500);
    timer.unref();
    request.once("aborted", disconnect);
    response.once("close", disconnect);
    try {
      const ids = readPrivateFrameIds(await readJson(request, Math.min(this.config.maxPayloadBytes, 192)));
      const grant = current();
      if (!ids || !grant || grant.binding.grantId !== ids.grantId || grant.revoked.aborted ||
          disconnected.signal.aborted || Date.now() >= deadline) return unavailable();
      let slot = this.#privateBrowserFrame;
      if (slot?.grant !== grant) {
        // Runtime owns terminal state, capture drainage and replay fencing.
        // Its local retirement need not abort the prior upstream signal.
        const read = this.runtime.createBrowserOnlyFrameReader(grant);
        if (!read) return unavailable();
        slot = this.#privateBrowserFrame = { grant, read, seen: new Set() };
      }
      if (slot.seen.has(ids.requestId) || slot.seen.size >= B_FRAME_HTTP_MAX_REQUESTS) return unavailable();
      slot.seen.add(ids.requestId);
      const signal = AbortSignal.any([grant.revoked, disconnected.signal]);
      const deliver = await slot.read(signal);
      const allowed = () => !signal.aborted && this.#privateBrowserFrame === slot && current() === grant &&
        Date.now() < deadline && !response.destroyed && !response.writableEnded;
      if (!deliver || !allowed()) return unavailable();
      const maxBytes = Math.min(this.config.maxPayloadBytes, B_FRAME_HTTP_MAX_BYTES);
      const sent = deliver(image => {
        if (!allowed() || image.data.length > 4 * Math.ceil(maxBytes / 3)) throw new Error("Private browser frame cannot be delivered");
        const bytes = Buffer.from(image.data, "base64");
        if (bytes.length < 4 || bytes.length > maxBytes || bytes.toString("base64") !== image.data ||
            bytes[0] !== 255 || bytes[1] !== 216 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) throw new Error("Private browser frame cannot be delivered");
        response.statusCode = 200;
        response.setHeader("content-type", "image/jpeg");
        response.setHeader("content-length", bytes.length);
        response.setHeader("x-mcp-browser-frame-request-id", ids.requestId);
        response.setHeader("x-content-type-options", "nosniff");
        response.end(bytes);
        return true;
      });
      if (!sent) unavailable();
    } catch { unavailable(); }
    finally {
      clearTimeout(timer);
      request.off("aborted", disconnect);
      response.off("close", disconnect);
      this.#privateBrowserFramePending = false;
    }
  }

  handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader("x-browser-engine-protocol", "3");
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/health/live") {
      return json(response, 200, { status: "live" });
    }
    if (request.method === "GET" && url.pathname === "/health/ready") {
      const readiness = await this.runtime.readiness();
      return json(response, readiness.ready ? 200 : 503, readiness);
    }
    if (request.method === "GET" && url.pathname === "/live/capability") {
      if (!authenticate(request, this.config.token)) {
        response.setHeader("WWW-Authenticate", 'Bearer realm="browser-worker"');
        return json(response, 401, { error: "unauthorized" });
      }
      response.setHeader("cache-control", "no-store");
      return this.config.headless === true && this.runtime.supportsLiveView()
        ? json(response, 200, { version: 1 })
        : json(response, 503, { error: "live_view_unavailable" });
    }
    if (request.method === "POST" && url.pathname === "/live/control") {
      if (!authenticate(request, this.config.token)) return json(response, 401, { error: "unauthorized" });
      const ownerScope = browserOwnerScope(request);
      if (!ownerScope || this.config.headless !== true || !this.runtime.supportsLiveView()) {
        return json(response, 403, { error: "manual_control_unavailable" });
      }
      try {
        const parsed = browserViewerControlSchema.safeParse(await readJson(request, 8192));
        if (!parsed.success) return json(response, 400, { error: "invalid_manual_input" });
        await this.userControl.run(parsed.data, ownerScope,
          () => this.runtime.beginViewerControl(parsed.data.taskId, parsed.data.tabId, ownerScope));
        response.setHeader("cache-control", "no-store");
        response.statusCode = 204;
        response.end();
        return;
      } catch {
        // This path can carry user-entered credentials. Never audit the body,
        // input event or underlying browser error.
        return json(response, 409, { error: "manual_control_unavailable_or_busy" });
      }
    }
    if (request.method === "GET" && url.pathname === "/live/frame") {
      if (!authenticate(request, this.config.token)) {
        response.setHeader("WWW-Authenticate", 'Bearer realm="browser-worker"');
        return json(response, 401, { error: "unauthorized" });
      }
      const taskId = url.searchParams.get("taskId");
      const tabId = url.searchParams.get("tabId");
      const afterSeqText = url.searchParams.get("afterSeq") ?? "0";
      if (!taskId || !tabId || taskId.length > 128 || tabId.length > 128 ||
          !/^\d{1,16}$/.test(afterSeqText) || !Number.isSafeInteger(Number(afterSeqText))) {
        return json(response, 400, { error: "invalid_request" });
      }
      try {
        const ownerScope = browserOwnerScope(request);
        const controlId = url.searchParams.get("controlId");
        const stillAuthorized = this.userControl.frameGuard(ownerScope && controlId
          ? { ownerScope, taskId, tabId, controlId } : undefined);
        const frame = await this.runtime.liveFrame(
          taskId,
          tabId,
          Number(afterSeqText),
          ownerScope,
        );
        if (!stillAuthorized()) return json(response, 409, { error: "manual_control_active" });
        response.setHeader("cache-control", "no-store");
        if (!frame) {
          response.statusCode = 204;
          response.end();
          return;
        }
        return json(response, 200, frame);
      } catch (error) {
        if (error instanceof AppError && error.code === "TASK_SUSPENDED") {
          return json(response, 409, { error: "manual_control_active" });
        }
        return json(response, 404, { error: "not_found" });
      }
    }
    if (request.method !== "POST" || url.pathname !== "/operations") {
      return json(response, 404, { error: "not_found" });
    }
    if (request.headers["content-type"] === B_FRAME_HTTP_TYPE) {
      return this.handlePrivateBrowserFrame(request, response);
    }
    if (!authenticate(request, this.config.token)) {
      response.setHeader("WWW-Authenticate", 'Bearer realm="browser-worker"');
      return json(response, 401, { error: "unauthorized" });
    }

    let releaseRequest: () => void;
    try {
      releaseRequest = this.userControl.acquireAgent();
    } catch (error) {
      const appError = asAppError(error);
      return json(response, statusFor(appError), { ok: false, error: appError.toJSON() });
    }
    const startedAt = performance.now();
    const controller = new AbortController();
    const abortDisconnected = (): void => {
      if (!controller.signal.aborted) {
        controller.abort(new AppError(
          "OPERATION_CANCELLED",
          "Browser operation was cancelled because the HTTP client disconnected.",
        ));
      }
    };
    const abortClosedResponse = (): void => {
      if (!response.writableEnded) abortDisconnected();
    };
    request.once("aborted", abortDisconnected);
    response.once("close", abortClosedResponse);
    let operation: BrowserOperation | undefined;
    let tabId: string | undefined;
    let traceId: string | undefined;
    let executionStarted = false;
    let queueWaitOnFailureMs: number | undefined;
    let operationUnits = 1;
    try {
      const body = await readJson(request, this.config.maxPayloadBytes);
      const { operation: activeOperation, input: parsedInput } = parseOperation(body);
      operation = activeOperation;
      traceId = browserOperationTraceId(request);
      tabId = typeof parsedInput.tabId === "string" ? parsedInput.tabId : undefined;
      operationUnits = countOperationUnits(activeOperation, parsedInput);
      this.telemetry.record({
        event: "browser_operation_started",
        ...(traceId === undefined ? {} : { traceId }),
        operation: activeOperation,
        status: "started",
        operationUnits,
        queueDepth: this.operations.queuedCount,
        ...observableScope(this.telemetry, parsedInput),
      });
      const callId = browserCallId(request);
      const ownerScope = browserOwnerScope(request);
      const idempotencyKey = isMutatingOperation(activeOperation)
        ? scopedBrowserCallId(ownerScope, callId)
        : undefined;
      const fingerprint = createBrowserOperationFingerprint(activeOperation, parsedInput);
      const timeoutMs = isBrowserAdvancedOperation(activeOperation)
        ? this.config.diagnosticTimeoutMs
        : this.config.operationTimeoutMs;
      const deadline = createOperationDeadline(timeoutMs, undefined);
      const context: OperationContext = {
        deadline,
        signal: controller.signal,
        ...(ownerScope === undefined ? {} : { ownerScope }),
      };
      const queueEnteredAt = performance.now();
      const queued = await this.telemetry.run(
        { ...(traceId === undefined ? {} : { traceId }), operation: activeOperation },
        () => withOperationTimeout(
          this.idempotency.run(
            idempotencyKey,
            fingerprint,
            () => this.operations.run(
              async () => {
                executionStarted = true;
                queueWaitOnFailureMs = Math.max(0, performance.now() - queueEnteredAt);
                // An HTTP timeout can return before native browser work ends.
                // Keep the independent execution gate until the actual work settles.
                const releaseExecution = this.userControl.acquireAgent();
                try {
                  const lease = typeof this.runtime.acquireOperationLease === "function"
                    ? this.runtime.acquireOperationLease(activeOperation, parsedInput, context)
                    : { release: () => undefined };
                  try {
                    return await execute(this.runtime, activeOperation, parsedInput, context);
                  } finally {
                    lease.release();
                  }
                } finally {
                  releaseExecution();
                }
              },
              timeoutMs,
              controller.signal,
              operationQueueKey(activeOperation, parsedInput),
            ),
          ),
          deadline,
          controller,
        ),
      );
      const resultWithMetrics = attachIdempotencyMetrics(
        activeOperation,
        queued.value,
        this.idempotency.snapshot(),
      );
      const parsedResult = browserOperationResultSchemas[activeOperation].parse(
        attachQueueTiming(resultWithMetrics, queued.queueWaitMs),
      );
      const responseBody = { ok: true as const, result: parsedResult };
      assertJsonWithinLimit(
        responseBody,
        this.config.maxPayloadBytes,
        "Browser worker response exceeds the configured payload limit.",
      );
      const durationMs = elapsed(startedAt);
      this.telemetry.record({
        event: "browser_operation_completed",
        ...(traceId === undefined ? {} : { traceId }),
        operation: activeOperation,
        status: "allowed",
        durationMs,
        queueWaitMs: queued.queueWaitMs,
        operationUnits,
        ...observableScope(this.telemetry, parsedInput, parsedResult),
      });
      // The browser operation has succeeded. A diagnostic write failure must
      // never turn that success into a false error response.
      void this.audit.write({
        timestamp: new Date().toISOString(),
        operation: activeOperation,
        ...(tabId === undefined ? {} : { tabId }),
        status: "allowed",
        durationMs,
        queueWaitMs: queued.queueWaitMs,
        operationUnits,
      }).catch(() => {
        console.warn(JSON.stringify({ event: "browser_audit_write_unavailable" }));
      });
      await this.telemetry.flush();
      return json(response, 200, responseBody);
    } catch (error) {
      const abortReason = controller.signal.reason;
      const appError = abortReason instanceof AppError && abortReason.code === "BROWSER_WORKER_TIMEOUT"
        ? abortReason
        : error instanceof AppError
          ? error
          : controller.signal.aborted
            ? abortSignalError(controller.signal, "Browser operation was cancelled.")
            : asAppError(error);
      const durationMs = elapsed(startedAt);
      const status = isDenied(appError) ? "denied" : "error";
      if (operation !== undefined) {
        this.telemetry.record({
          event: "browser_operation_failed",
          ...(traceId === undefined ? {} : { traceId }),
          operation,
          status,
          reason: appError.code,
          failureLayer: classifyOperationalFailure(appError, executionStarted),
          durationMs,
          ...(queueWaitOnFailureMs === undefined
            ? {}
            : { queueWaitMs: queueWaitOnFailureMs }),
          operationUnits,
        });
      }
      await this.audit
        .write({
          timestamp: new Date().toISOString(),
          operation: operation ?? "unknown",
          ...(tabId === undefined ? {} : { tabId }),
          status,
          reason: appError.code,
          durationMs,
          operationUnits,
        })
        .catch(() => undefined);
      await this.telemetry.flush();
      if (!response.destroyed && !response.writableEnded) {
        return json(response, statusFor(appError), { ok: false, error: appError.toJSON() });
      }
    } finally {
      releaseRequest();
      request.removeListener("aborted", abortDisconnected);
      response.removeListener("close", abortClosedResponse);
    }
  };
}

function parseOperation(body: unknown): {
  operation: BrowserOperation;
  input: Record<string, unknown>;
} {
  try {
    const envelope = browserOperationRequestSchema.parse(body);
    return {
      operation: envelope.operation,
      input: browserOperationInputSchemas[envelope.operation].parse(
        envelope.input,
      ) as Record<string, unknown>,
    };
  } catch (error) {
    if (error instanceof ZodError) {
      throw new AppError(
        "INVALID_ARGUMENT",
        "Browser operation request is invalid.",
        { cause: error },
      );
    }
    throw error;
  }
}

async function execute(
  runtime: BrowserRuntime,
  operation: BrowserOperation,
  input: Record<string, unknown>,
  context: OperationContext,
): Promise<unknown> {
  switch (operation) {
    case "status": return runtime.status(input as never);
    case "connect": return runtime.connect(input as never, context);
    case "tabs": return runtime.tabs(input as never, context);
    case "selectTab": return runtime.selectTab(input as never, context);
    case "dialog": return runtime.dialog(input as never, context);
    case "viewport": return runtime.viewport(input as never, context);
    case "open": return runtime.open(input as never, context);
    case "openAuthorizedSite": return runtime.openAuthorizedSite(input as never, context);
    case "navigate": return runtime.navigate(input as never, context);
    case "snapshot": return runtime.snapshot(input as never, context);
    case "find": return runtime.find(input as never, context);
    case "evaluate": return runtime.evaluate(input as never, context);
    case "click": return runtime.click(input as never, context);
    case "hover": return runtime.hover(input as never, context);
    case "drag": return runtime.drag(input as never, context);
    case "scroll": return runtime.scroll(input as never, context);
    case "fill": return runtime.fill(input as never, context);
    case "formInput": return runtime.formInput(input as never, context);
    case "type": return runtime.type(input as never, context);
    case "press": return runtime.press(input as never, context);
    case "wait": return runtime.wait(input as never, context);
    case "extract": return runtime.extract(input as never, context);
    case "sequence": return runtime.sequence(input as never, context);
    case "frameExtract": return runtime.frameExtract(input as never, context);
    case "frameClick": return runtime.frameClick(input as never, context);
    case "frameFill": return runtime.frameFill(input as never, context);
    case "profilePage": return runtime.profilePage(input as never, context);
    case "domIndex": return runtime.domIndex(input as never, context);
    case "frameSequence": return runtime.frameSequence(input as never, context);
    case "navigatePath": return runtime.navigatePath(input as never, context);
    case "screenshot": return runtime.screenshot(input as never);
    case "goBack": return runtime.goBack(input as never);
    case "goForward": return runtime.goForward(input as never);
    case "closeTab": return runtime.closeTab(input as never);
    case "finishTask": return runtime.finishTask(input as never, context);
    case "download": return runtime.download(input as never);
    case "upload": return runtime.upload(input as never);
    case "console": return runtime.console(input as never);
    case "networkList": return runtime.networkList(input as never);
    case "networkInspect": return runtime.networkInspect(input as never);
    case "traceStart": return runtime.traceStart(input as never);
    case "traceStop": return runtime.traceStop(input as never);
    case "videoStart": return runtime.videoStart(input as never);
    case "videoStop": return runtime.videoStop(input as never);
    case "pdf": return runtime.pdf(input as never);
    case "diagnostics": return runtime.diagnostics(input as never);
  }
}

function countOperationUnits(
  operation: BrowserOperation,
  input: Record<string, unknown>,
): number {
  if (!["sequence", "frameSequence"].includes(operation) || !Array.isArray(input.steps)) {
    return operation === "navigatePath" && Array.isArray(input.path)
      ? Math.max(1, input.path.length)
      : 1;
  }
  const finalSnapshot = input.finalSnapshot === true ? 1 : 0;
  return Math.max(1, input.steps.length + finalSnapshot);
}

function operationQueueKey(
  operation: BrowserOperation,
  input: Record<string, unknown>,
): string {
  const tabId = typeof input.tabId === "string" ? input.tabId : undefined;
  if (tabId) return `tab:${tabId}`;
  const taskId = typeof input.taskId === "string" ? input.taskId : undefined;
  if (taskId) return `task:${taskId}`;
  return ["status", "tabs"].includes(operation)
    ? `read:${operation}`
    : "context";
}

function browserOwnerScope(request: IncomingMessage): string | undefined {
  const raw = request.headers["x-mcp-owner-scope"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value && /^[A-Za-z0-9._:-]{1,256}$/.test(value)
    ? value
    : undefined;
}

function browserCallId(request: IncomingMessage): string | undefined {
  const raw = request.headers["x-mcp-call-id"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value && /^[A-Za-z0-9._:-]{1,128}$/.test(value)
    ? value
    : undefined;
}

function browserOperationTraceId(request: IncomingMessage): string | undefined {
  const raw = request.headers[BROWSER_OPERATION_TRACE_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value && isBrowserOperationTraceId(value) ? value : undefined;
}

function observableScope(
  telemetry: BrowserOperationTelemetry,
  input: Record<string, unknown>,
  result?: unknown,
): Pick<
  BrowserOperationalEvent,
  "taskRef" | "tabRef" | "taskState" | "tabLifecycle" | "reusable" | "protected" | "sticky"
> {
  const resultRecord = isRecord(result) ? result : undefined;
  const tab = resultRecord && isRecord(resultRecord.tab) ? resultRecord.tab : undefined;
  const taskId = typeof input.taskId === "string"
    ? input.taskId
    : typeof tab?.taskId === "string"
      ? tab.taskId
      : typeof resultRecord?.taskId === "string"
        ? resultRecord.taskId
        : undefined;
  const tabId = typeof input.tabId === "string"
    ? input.tabId
    : typeof tab?.tabId === "string"
      ? tab.tabId
      : typeof resultRecord?.tabId === "string"
        ? resultRecord.tabId
        : undefined;
  return {
    ...(taskId === undefined ? {} : { taskRef: telemetry.reference("task", taskId) }),
    ...(tabId === undefined ? {} : { tabRef: telemetry.reference("tab", tabId) }),
    ...(taskId !== undefined && typeof resultRecord?.state === "string"
      ? { taskState: resultRecord.state }
      : {}),
    ...(typeof tab?.lifecycle === "string" ? { tabLifecycle: tab.lifecycle } : {}),
    ...(typeof tab?.reusable === "boolean" ? { reusable: tab.reusable } : {}),
    ...(typeof tab?.protected === "boolean" ? { protected: tab.protected } : {}),
    ...(typeof tab?.sticky === "boolean" ? { sticky: tab.sticky } : {}),
  };
}

function classifyOperationalFailure(
  error: AppError,
  executionStarted: boolean,
): BrowserOperationalFailureLayer {
  if (error.code === "IDEMPOTENCY_KEY_CONFLICT") return "idempotency";
  if (isDenied(error) || [
    "TASK_SCOPE_REQUIRED",
    "TASK_OWNERSHIP_MISMATCH",
    "TASK_SUSPENDED",
    "TASK_EXPIRED",
    "SITE_ACCESS_AUTHORIZATION_REQUIRED",
    "SITE_ACCESS_GRANT_EXPIRED",
  ].includes(error.code)) return "policy";
  if ([
    "BROWSER_DISCONNECTED",
    "BROWSER_CONTEXT_RECOVERY_FAILED",
    "STALE_TAB_ID",
    "TAB_NOT_OWNED",
  ].includes(error.code)) {
    return "browser_context";
  }
  if (!executionStarted && ["BROWSER_WORKER_TIMEOUT", "OPERATION_CANCELLED"].includes(error.code)) {
    return "queue";
  }
  return executionStarted ? "executor" : "http_server";
}

function scopedBrowserCallId(
  ownerScope: string | undefined,
  callId: string | undefined,
): string | undefined {
  if (!callId) return undefined;
  return createHash("sha256")
    .update(`${ownerScope ?? "local"}\0${callId}`, "utf8")
    .digest("hex");
}

function attachIdempotencyMetrics(
  operation: BrowserOperation,
  result: unknown,
  metrics: BrowserIdempotencyMetrics,
): unknown {
  if (operation !== "status" && operation !== "connect") return result;
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return result;
  }
  return { ...result, idempotency: metrics };
}

function isMutatingOperation(operation: BrowserOperation): boolean {
  return ![
    "status",
    "tabs",
    "snapshot",
    "find",
    "wait",
    "extract",
    "frameExtract",
    "profilePage",
    "domIndex",
    "console",
    "networkList",
    "networkInspect",
    "diagnostics",
  ].includes(operation);
}

function authenticate(request: IncomingMessage, expectedToken: string): boolean {
  const value = request.headers.authorization;
  if (!value?.startsWith("Bearer ")) return false;
  const actual = Buffer.from(value.slice("Bearer ".length));
  const expected = Buffer.from(expectedToken);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readJson(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) {
      throw new AppError("LIMIT_EXCEEDED", "Request body exceeds the browser worker limit.");
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    throw new AppError("INVALID_ARGUMENT", "Request body must be valid JSON.", { cause: error });
  }
}

async function withOperationTimeout<T>(
  task: Promise<T>,
  deadline: NonNullable<OperationContext["deadline"]>,
  controller: AbortController,
): Promise<T> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(1, Date.parse(deadline.deadlineAt) - startedAt);
  let timer: NodeJS.Timeout | undefined;
  let removeAbortListener: (() => void) | undefined;
  const interrupted = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => {
      reject(abortSignalError(controller.signal, "Browser operation was cancelled."));
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
    removeAbortListener = () => controller.signal.removeEventListener("abort", onAbort);
    timer = setTimeout(() => {
      const timeoutError = new AppError(
        "BROWSER_WORKER_TIMEOUT",
        "Browser worker operation exceeded the configured timeout.",
        {
          lifecycle: createOperationLifecycle(deadline, startedAt, {
            layer: "executor",
            reason: "timeout",
            diagnostic: "Browser Worker operation exceeded its configured execution timeout.",
          }),
        },
      );
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([task, interrupted]);
  } finally {
    if (timer) clearTimeout(timer);
    removeAbortListener?.();
  }
}

function assertJsonWithinLimit(
  body: unknown,
  maxBytes: number,
  message: string,
): void {
  const value = JSON.stringify(body);
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new AppError("LIMIT_EXCEEDED", message);
  }
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  response.end(JSON.stringify(body));
}

function statusFor(error: AppError): number {
  if (error.code === "INVALID_ARGUMENT") return 400;
  if (["TASK_NOT_FOUND", "SITE_POLICY_NOT_FOUND"].includes(error.code)) return 404;
  if (error.code === "SITE_PRODUCTION_BLOCKED") return 403;
  if (error.code === "LIMIT_EXCEEDED") return 413;
  if (error.code === "OPERATION_CANCELLED") return 499;
  if ([
    "IDEMPOTENCY_KEY_CONFLICT",
    "TASK_SCOPE_REQUIRED",
    "TASK_OWNERSHIP_MISMATCH",
    "TASK_SUSPENDED",
    "TASK_EXPIRED",
    "SITE_ACCESS_AUTHORIZATION_REQUIRED",
    "SITE_ACCESS_GRANT_EXPIRED",
    "SITE_NAVIGATION_BLOCKED",
    "LOGIN_CREDENTIAL_UNAVAILABLE",
    "LOGIN_CREDENTIALS_INVALID",
    "LOGIN_INTERACTION_REQUIRED",
    "TAB_NOT_OWNED",
    "STALE_TAB_ID",
    "TAB_PROTECTED",
    "NAVIGATION_BLOCKED",
    "ACTION_REQUIRES_CONFIRMATION",
    "BROWSER_CAPABILITY_UNSUPPORTED",
    "BROWSER_OPERATION_MODE_UNSUPPORTED",
    "FRAME_NOT_FOUND",
    "FRAME_NOT_READY",
    "FRAME_CROSS_ORIGIN",
    "LOCATOR_NOT_FOUND",
    "LOCATOR_AMBIGUOUS",
    "LOCATOR_LOW_CONFIDENCE",
    "STATE_NOT_REACHED",
    "ACTION_BLOCKED_BY_POLICY",
    "CAPABILITY_UNSUPPORTED",
  ].includes(error.code)) return 409;
  if ([
    "BROWSER_DISCONNECTED",
    "BROWSER_CONTEXT_RECOVERY_FAILED",
    "BROWSER_WORKER_UNAVAILABLE",
  ].includes(error.code)) return 503;
  if (["BROWSER_WORKER_TIMEOUT", "NAVIGATION_TIMEOUT"].includes(error.code)) return 504;
  return 500;
}

function isDenied(error: AppError): boolean {
  return [
    "TAB_NOT_OWNED",
    "SITE_PRODUCTION_BLOCKED",
    "SITE_NAVIGATION_BLOCKED",
    "TAB_PROTECTED",
    "NAVIGATION_BLOCKED",
    "ACTION_REQUIRES_CONFIRMATION",
    "ACTION_BLOCKED_BY_POLICY",
    "BROWSER_CAPABILITY_UNSUPPORTED",
    "BROWSER_OPERATION_MODE_UNSUPPORTED",
  ].includes(error.code);
}

function elapsed(startedAt: number): number {
  return Math.max(0, Math.round((performance.now() - startedAt) * 1000) / 1000);
}

function attachQueueTiming(value: unknown, queueMs: number): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const result = value as Record<string, unknown>;
  const timing = result.timing;
  if (!timing || typeof timing !== "object" || Array.isArray(timing)) {
    return value;
  }
  return {
    ...result,
    timing: {
      ...(timing as Record<string, unknown>),
      queueMs,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
