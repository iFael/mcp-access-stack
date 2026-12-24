import type {
  BrowserExecutor,
  BrowserViewerControlInput,
  RepositoryExecutor,
  SourceControlExecutor,
  WorkspaceExecutor,
} from "@vs-code-gpt/shared";
import { AppError, browserViewerControlSchema, conversationSession, namedIds, type OnConversationCall } from "@vs-code-gpt/shared";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import compression from "compression";
import express, {
  type Express,
  type NextFunction,
  type RequestHandler,
  type Response,
} from "express";
import helmet from "helmet";
import type { Logger } from "pino";
import type { GatewayConfig } from "./config.js";
import type { CredentialHandoff, LocalAgent } from "@vs-code-gpt/local-agent";
import { credentialHandoffHandler, requireCredentialInputPrincipal } from "./http/credential-handoff.js";
import { CREDENTIAL_SERVICE_MAX_WIRE } from "@mcp-access-stack/edge-protocol";
import { COMPANION_RECEIPT_ORIGIN_SCOPE, COMPANION_INTERNAL_RECEIPT_ORIGIN_TOOL } from "@mcp-access-stack/edge-protocol/receipt-origin";
import { INTERNAL_COMMIT_BRANCH_TOOL, COMMIT_BRANCH_SCOPE, INTERNAL_VALIDATION_REF_TOOL, VALIDATION_REF_SCOPE, RECEIPT_FENCE_PROBE_SCOPE, INTERNAL_RECEIPT_FENCE_PROBE_TOOL, RECEIPT_SNAPSHOT_PAGE_SCOPE, INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL } from "@mcp-access-stack/edge-protocol/receipt-fence";
import type { CentralMemoryStore } from "./memory/central-memory.js";
import { BrowserWorkerClient } from "./browser/client.js";
import { createLogger } from "./logger.js";
import { createMcpServer } from "./mcp/server.js";
import type { PrimaryPolicyAdmin, WorktreePolicyAdmin, DependencyInstallPolicyAdmin } from "./mcp/primary-policy-admin-tool.js";
import { tryHandleLegacyBrowserFastPath } from "./mcp/browser-legacy-fast-path.js";
import {  McpOperationRegistry,
  createGatewayOperationContextFactory,
  createMcpCancellationScopeKey,
  createMcpOperationScopeKey,
  createMcpPrincipalKey,
  extractMcpCancellationNotifications,
  extractMcpToolCallRequestIds,
} from "./mcp/operation-registry.js";
import type { CompanionRepositoryBinder } from "./companion/internal-repository-tools.js";
import {
  createEdgeTrustedAuthenticationMiddleware,
  type EdgeTrustConfig,
} from "./edge/internal-trust.js";
import {
  createIpRateLimiter,
  createMcpRequestLifecycleMiddleware,
  createOriginMiddleware,
  createSubjectRateLimiter,
  type AuthenticatedRequest,
} from "./http/mcp-middleware.js";

export interface GatewayApplication {
  app: Express;
  logger: Logger;
  close(): Promise<void>;
}

export interface GatewayApplicationDependencies {
  logger?: Logger;
  browser?: BrowserExecutor;
  browserLiveFrame?: (
    input: { taskId: string; tabId: string; afterSeq: number; controlId?: string; signal?: AbortSignal },
    context: { ownerScope: string },
  ) => Promise<{
    seq: number;
    data: string;
    width: number;
    height: number;
    capturedAt: number;
  } | null>;
  browserViewerControl?: (input: BrowserViewerControlInput, context: { ownerScope: string }) => Promise<void>;
  workspaceExecutor?: WorkspaceExecutor;
  sourceControlExecutor?: SourceControlExecutor;
  commitBranchPort?: LocalAgent["githubCreateCommitBranch"] | undefined;
  validationRefPort?: LocalAgent["githubCreateValidationBranch"] | undefined;
  repositoryExecutor?: RepositoryExecutor;
  companionRepositoryBinder?: CompanionRepositoryBinder;
  policyAdmin?: PrimaryPolicyAdmin;
  worktreePolicyAdmin?: WorktreePolicyAdmin;
  dependencyInstallPolicyAdmin?: DependencyInstallPolicyAdmin;
  memoryStore?: CentralMemoryStore;
  credentialHandoff?: CredentialHandoff;
  credentialQualificationRelay?: RequestHandler;
  credentialKeyEnrollment?: RequestHandler;
  workspaceReady?: () => boolean;
  edgeTrust?: EdgeTrustConfig;
  /** Each tool call with the ChatGPT conversation that made it (the companion's chat wake). */
  onConversationCall?: OnConversationCall;
}

export function createGatewayApplication(
  config: GatewayConfig,
  dependencies: GatewayApplicationDependencies = {},
): GatewayApplication {
  const logger = dependencies.logger ?? createLogger(config.logLevel);
  const workspaceExecutor = dependencies.workspaceExecutor;
  const sourceControlExecutor = dependencies.sourceControlExecutor;
  if (!workspaceExecutor) {
    throw new Error("An in-process workspace executor is required.");
  }
  if (!sourceControlExecutor) {
    throw new Error("An in-process source-control executor is required.");
  }
  if (!dependencies.edgeTrust) {
    throw new Error("Edge-trusted authentication requires an internal Edge trust assertion.");
  }
  const workspaceReady = dependencies.workspaceReady ?? (() => true);
  const browser = dependencies.browser ?? (config.browserWorker
    ? new BrowserWorkerClient({
        url: config.browserWorker.url,
        token: config.browserWorker.token,
        timeoutMs: config.browserWorker.timeoutMs,
        maxPayloadBytes: config.browserWorker.maxPayloadBytes,
        logger,
      })
    : undefined);
  const operationRegistry = new McpOperationRegistry();
  const app = express();

  app.disable("x-powered-by");
  app.disable("etag");
  app.set("trust proxy", config.trustProxy === 0 ? false : config.trustProxy);
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(compression({
    threshold: 16 * 1_024,
  }));
  app.use((_request, response, next) => {
    response.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use(createOriginMiddleware(config.allowedOrigins));

  app.get("/health/live", (_request, response) => response.json({ status: "live" }));
  app.get("/health/ready", (_request, response) =>
    response.status(workspaceReady() ? 200 : 503).json({
      status: workspaceReady() ? "ready" : "workspace_backend_unavailable",
    }),
  );

  const edgeTrustedAuthMiddleware =
    createEdgeTrustedAuthenticationMiddleware(dependencies.edgeTrust);
  const mcpMiddlewares: RequestHandler[] = [
    express.json({
      limit: config.maxPayloadBytes,
      type: ["application/json", "application/*+json"],
    }),
    edgeTrustedAuthMiddleware,
    createIpRateLimiter(config),
    createSubjectRateLimiter(config),
  ];

  if (edgeTrustedAuthMiddleware && dependencies.browserLiveFrame) {
    app.get(
      "/_viewer/frame",
      edgeTrustedAuthMiddleware,
      async (request: AuthenticatedRequest, response) => {
        const userId = request.auth?.extra?.userId;
        const taskId = typeof request.query.taskId === "string" ? request.query.taskId : "";
        const tabId = typeof request.query.tabId === "string" ? request.query.tabId : "";
        const controlId = typeof request.query.controlId === "string" && /^[a-f0-9-]{36}$/iu.test(request.query.controlId)
          ? request.query.controlId : undefined;
        const afterSeqText = typeof request.query.afterSeq === "string"
          ? request.query.afterSeq
          : "0";
        if (typeof userId !== "string" || !userId ||
            !taskId || taskId.length > 128 || !tabId || tabId.length > 128 ||
            !/^\d{1,16}$/u.test(afterSeqText) ||
            !Number.isSafeInteger(Number(afterSeqText))) {
          response.status(400).json({ error: "invalid_viewer_frame_request" });
          return;
        }
        try {
          const frame = await dependencies.browserLiveFrame!(
            {
              taskId,
              tabId,
              afterSeq: Number(afterSeqText),
              ...(controlId === undefined ? {} : { controlId }),
              signal: request.signal,
            },
            { ownerScope: `user:${userId}` },
          );
          if (!frame) {
            response.status(204).end();
            return;
          }
          response.json(frame);
        } catch (error) {
          if (error instanceof AppError && error.code === "TASK_SUSPENDED") {
            response.status(409).json({ error: "manual_control_active" });
            return;
          }
          response.status(404).json({ error: "view_unavailable" });
        }
      },
    );
  }
  if (edgeTrustedAuthMiddleware && dependencies.browserViewerControl) {
    app.post("/_viewer/control", edgeTrustedAuthMiddleware,
      express.json({ limit: 8192, type: "application/json" }),
      async (request: AuthenticatedRequest, response) => {
        const userId = request.auth?.extra?.userId;
        if (typeof userId !== "string" || !userId ||
            request.auth?.extra?.subject !== `viewer:${userId}` ||
            !request.auth.scopes.includes("browser:manual-control")) {
          response.status(403).json({ error: "manual_control_forbidden" });
          return;
        }
        const input = browserViewerControlSchema.safeParse(request.body);
        if (!input.success) {
          response.status(400).json({ error: "invalid_manual_input" });
          return;
        }
        try {
          await dependencies.browserViewerControl!(input.data, { ownerScope: `user:${userId}` });
          response.status(204).end();
        } catch {
          response.status(409).json({ error: "manual_control_unavailable_or_busy" });
        }
      });
  }

  if (dependencies.credentialKeyEnrollment) {
    app.post("/_credentials/enroll", edgeTrustedAuthMiddleware,
      express.json({ limit: 1024, type: "application/json" }),
      dependencies.credentialKeyEnrollment);
  }
  if (dependencies.credentialQualificationRelay && dependencies.credentialHandoff) {
    throw new Error("Conflicting credential input bindings.");
  }
  if (dependencies.credentialQualificationRelay) {
    app.post("/_credentials/handoff", edgeTrustedAuthMiddleware,
      requireCredentialInputPrincipal, createSubjectRateLimiter(config),
      express.json({ limit: CREDENTIAL_SERVICE_MAX_WIRE, type: "application/json" }),
      dependencies.credentialQualificationRelay);
  } else if (dependencies.credentialHandoff) {
    app.post("/_credentials/handoff", edgeTrustedAuthMiddleware,
      requireCredentialInputPrincipal, createSubjectRateLimiter(config),
      express.json({ limit: 24 * 1024, type: "application/json" }),
      credentialHandoffHandler(dependencies.credentialHandoff));
  }

  app.use(config.mcpPath, createMcpRequestLifecycleMiddleware(logger));
  app.use(config.mcpPath, ...mcpMiddlewares);

  app.post(config.mcpPath, async (request: AuthenticatedRequest, response, next) => {
    const authenticatedUserId = request.auth?.extra?.userId;
    const commitScope = request.auth?.scopes.includes(COMMIT_BRANCH_SCOPE) === true;
    const commitCall = request.body?.method === "tools/call" &&
      request.body?.params?.name === INTERNAL_COMMIT_BRANCH_TOOL;
    const commitPort = dependencies.commitBranchPort;
    const trustedCommit = commitScope && commitCall && commitPort !== undefined &&
      typeof authenticatedUserId === "string" && request.auth?.token === "edge-trusted" &&
      request.auth.extra?.ownerScope === "owner" && request.auth.scopes.length === 1 &&
      request.auth.extra.subject === "commit-branch:" + authenticatedUserId;
    if ((commitScope || commitCall) && !trustedCommit) {
      response.status(403).json({ error: "commit_branch_scope_forbidden" });
      return;
    }
    const validationScope = request.auth?.scopes.includes(VALIDATION_REF_SCOPE) === true;
    const validationCall = request.body?.method === "tools/call" &&
      request.body?.params?.name === INTERNAL_VALIDATION_REF_TOOL;
    const validationPort = dependencies.validationRefPort;
    const trustedValidation = validationScope && validationCall && validationPort !== undefined &&
      typeof authenticatedUserId === "string" && request.auth?.token === "edge-trusted" &&
      request.auth.extra?.ownerScope === "owner" && request.auth.scopes.length === 1 &&
      request.auth.extra.subject === "validation-ref:" + authenticatedUserId;
    if ((validationScope || validationCall) && !trustedValidation) {
      response.status(403).json({ error: "validation_ref_scope_forbidden" });
      return;
    }
    request.mcpTransportMode = "stateless";
    const principalKey = createMcpPrincipalKey(request);
    const operationScopeKey = createMcpOperationScopeKey(request, principalKey);
    const cancellationScopeKey = createMcpCancellationScopeKey(request, principalKey);
    const requestLifecycleId = request.mcpRequestId;

    const pendingRegistrations = requestLifecycleId === undefined
      ? []
      : extractMcpToolCallRequestIds(request.body).map((requestId) =>
          operationRegistry.registerPending(
            cancellationScopeKey,
            requestId,
            requestLifecycleId,
          ),
        );
    const releasePendingRegistrations = (): void => {
      for (const registration of pendingRegistrations) {
        registration.release();
      }
    };

    for (const cancellation of extractMcpCancellationNotifications(request.body)) {
      const matched = operationRegistry.cancel(
        cancellationScopeKey,
        cancellation.requestId,
        cancellation.reason,
      );
      logger.info({
        event: "mcp_operation_cancellation_received",
        requestId: request.mcpRequestId ?? null,
        targetRequestIdType: typeof cancellation.requestId,
        matched,
      });
    }

    const requestAbort = bindMcpHttpRequestAbort(request, response);
    // The private projection is not callable with the ordinary owner token.
    // Only the Edge's dedicated trusted relay principal may register it.
    const internalReceiptOrigin = typeof authenticatedUserId === "string" &&
      request.auth?.token === "edge-trusted" &&
      request.auth.extra?.ownerScope === "owner" &&
      request.auth.extra.subject === "receipt-origin:" + authenticatedUserId &&
      request.auth.scopes.length === 1 &&
      request.auth.scopes[0] === COMPANION_RECEIPT_ORIGIN_SCOPE;
    if (internalReceiptOrigin && (request.body?.method !== "tools/call" ||
        request.body?.params?.name !== COMPANION_INTERNAL_RECEIPT_ORIGIN_TOOL)) {
      releasePendingRegistrations();
      requestAbort.release();
      response.status(403).json({ error: "receipt_origin_scope_forbidden" });
      return;
    }
    const hasReceiptFenceScope = request.auth?.scopes.includes(RECEIPT_FENCE_PROBE_SCOPE) === true;
    const internalReceiptFence = hasReceiptFenceScope && typeof authenticatedUserId === "string" &&
      request.auth?.token === "edge-trusted" &&
      request.auth.extra?.ownerScope === "owner" &&
      request.auth.extra.subject === "receipt-fence:" + authenticatedUserId &&
      request.auth.scopes.length === 1;
    if (hasReceiptFenceScope && (!internalReceiptFence || request.body?.method !== "tools/call" ||
        request.body?.params?.name !== INTERNAL_RECEIPT_FENCE_PROBE_TOOL)) {
      releasePendingRegistrations();
      requestAbort.release();
      response.status(403).json({ error: "receipt_fence_scope_forbidden" });
      return;
    }
    const hasSnapshotScope = request.auth?.scopes.includes(RECEIPT_SNAPSHOT_PAGE_SCOPE) === true;
    const internalReceiptSnapshot = hasSnapshotScope && typeof authenticatedUserId === "string" &&
      request.auth?.token === "edge-trusted" && request.auth.extra?.ownerScope === "owner" &&
      request.auth.extra.subject === "receipt-snapshot:" + authenticatedUserId && request.auth.scopes.length === 1;
    if (hasSnapshotScope && (!internalReceiptSnapshot || request.body?.method !== "tools/call" ||
        request.body?.params?.name !== INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL)) {
      releasePendingRegistrations();
      requestAbort.release();
      response.status(403).json({ error: "receipt_snapshot_scope_forbidden" });
      return;
    }
    const operationContextFactory = createGatewayOperationContextFactory({
      registry: operationRegistry,
      principalKey,
      operationScopeKey,
      cancellationScopeKey,
      ...(typeof authenticatedUserId === "string"
        ? { ownerScopeKey: `user:${authenticatedUserId}` }
        : {}),
      ...(requestLifecycleId === undefined ? {} : { requestLifecycleId }),
      requestSignal: requestAbort.signal,
      ...(request.mcpLatency ? { latency: request.mcpLatency } : {}),
    });
    // Browser calls on the fast path never reach the MCP server's tool hook.
    noteConversationCall(request.body, dependencies.onConversationCall);
    try {
      const handledByFastPath = await tryHandleLegacyBrowserFastPath({
        request,
        response,
        browser,
        auth: undefined,
        operationContextFactory,
        requestSignal: requestAbort.signal,
      });
      if (handledByFastPath) {
        releasePendingRegistrations();
        requestAbort.release();
        return;
      }
    } catch (error) {
      releasePendingRegistrations();
      requestAbort.release();
      next(error);
      return;
    }
    const server = createMcpServer({
      workspaceExecutor,
      sourceControlExecutor,
      ...(trustedCommit ? { commitBranchPort: commitPort } : {}),
      ...(trustedValidation ? { validationRefPort: validationPort } : {}),
      ...(dependencies.memoryStore === undefined ? {} : { memoryStore:dependencies.memoryStore }),
      ...(typeof authenticatedUserId === "string" ? { memoryUserId:authenticatedUserId } : {}),
      ...(internalReceiptOrigin && typeof authenticatedUserId === "string"
        ? { internalReceiptOriginUserId: authenticatedUserId } : {}),
      ...(internalReceiptFence && typeof authenticatedUserId === "string"
        ? { internalReceiptFenceUserId: authenticatedUserId } : {}),
      ...(internalReceiptSnapshot && typeof authenticatedUserId === "string"
        ? { internalReceiptSnapshotUserId: authenticatedUserId } : {}),
      ...(dependencies.policyAdmin === undefined ? {} : { policyAdmin: dependencies.policyAdmin }),
      ...(dependencies.worktreePolicyAdmin === undefined ? {} : { worktreePolicyAdmin: dependencies.worktreePolicyAdmin }),
      ...(dependencies.dependencyInstallPolicyAdmin === undefined ? {} : { dependencyInstallPolicyAdmin: dependencies.dependencyInstallPolicyAdmin }),
      ...(request.auth?.extra?.ownerScope === "owner" && typeof authenticatedUserId === "string"
        ? { authenticatedUserId } : {}),
      ...(dependencies.repositoryExecutor === undefined ? {} : { repositoryExecutor: dependencies.repositoryExecutor }),
      ...(dependencies.companionRepositoryBinder === undefined ? {} : { companionRepositoryBinder: dependencies.companionRepositoryBinder }),
      ...(browser === undefined ? {} : { browser }),
      operationContextFactory,
      ...(dependencies.onConversationCall === undefined ? {} : { onConversationCall: dependencies.onConversationCall }),
    });
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport as Transport);
      await transport.handleRequest(request, response, request.body);
    } catch (error) {
      next(error);
    } finally {
      releasePendingRegistrations();
      requestAbort.release();
      await server.close().catch(() => undefined);
    }
  });
  app.use((error: unknown, request: AuthenticatedRequest, response: Response, _next: NextFunction) => {
    logger.error({
      event: "http_request_failed",
      requestId: request.mcpRequestId ?? null,
      reason: errorName(error),
    });
    if (response.headersSent) {
      response.end();
      return;
    }
    response.status(500).json({ error: "internal_error" });
  });

  return {
    app,
    logger,
    close: async () => { dependencies.credentialHandoff?.close(); },
  };
}

function bindMcpHttpRequestAbort(
  request: AuthenticatedRequest,
  response: Response,
): { signal: AbortSignal; release(): void } {
  const controller = new AbortController();
  let completed = false;
  const abort = (): void => {
    if (!completed && !controller.signal.aborted) {
      controller.abort("http client disconnected");
    }
  };
  const onFinish = (): void => {
    completed = true;
  };
  const onClose = (): void => {
    if (!response.writableEnded) abort();
  };

  request.once("aborted", abort);
  response.once("finish", onFinish);
  response.once("close", onClose);

  return {
    signal: controller.signal,
    release: () => {
      request.removeListener("aborted", abort);
      response.removeListener("finish", onFinish);
      response.removeListener("close", onClose);
    },
  };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

function noteConversationCall(body: unknown, onCall: OnConversationCall | undefined): void {
  if (!onCall || typeof body !== "object" || body === null || Array.isArray(body)) return;
  const message = body as { method?: unknown; params?: { name?: unknown; arguments?: unknown; _meta?: unknown } };
  if (message.method !== "tools/call" || typeof message.params?.name !== "string") return;
  const session = conversationSession(message.params._meta);
  if (session === undefined) return;
  try {
    onCall({ session, tool: message.params.name, ids: namedIds(message.params.arguments, undefined) });
  } catch {
    // Only the conversation of this call is not remembered.
  }
}
