import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { COMPANION_INTERNAL_RECEIPT_ORIGIN_TOOL } from "@mcp-access-stack/edge-protocol/receipt-origin";
import type { LocalAgent } from "@vs-code-gpt/local-agent";
import { INTERNAL_COMMIT_BRANCH_TOOL, INTERNAL_VALIDATION_REF_TOOL, INTERNAL_RECEIPT_FENCE_PROBE_TOOL, INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL } from "@mcp-access-stack/edge-protocol/receipt-fence";
import {
  AppError,
  commitBranchInputSchema, commitBranchResultSchema,
  validationBranchInputSchema, validationBranchResultSchema, withToolOperationContext,
  gitReceiptOriginProbeInputSchema,
  gitReceiptOriginProbeResultSchema,
  gitReceiptFenceProbeInputSchema,
  receiptSnapshotPageInputSchema,
  receiptSnapshotPageResultSchema,
  gitReceiptFenceProbeResultSchema,
  MCP_AGENT_INSTRUCTIONS,
  MCP_SERVER_BASE_VERSION,
  MCP_SERVER_NAME,
  MCP_TOOL_CATALOG_META_KEY,
  installConversationTracking,
  installUserMessageDelivery,
  registerBrowserTools,
  registerRepositoryTools,
  registerSourceControlTools,
  registerWorkspaceTools,
  unavailableRepositoryExecutor,
  type BrowserExecutor,
  type McpToolCatalogMetadata,
  type OnConversationCall,
  type RepositoryExecutor,
  type SourceControlExecutor,
  type WorkspaceExecutor,
  type ToolOperationContextFactory,
} from "@vs-code-gpt/shared";
import { installChatGptToolsListCompatibility } from "./chatgpt-tools-list.js";
import { registerCentralMemoryTools } from "./central-memory-tools.js";
import { registerCredentialQualificationTool } from "./credential-qualification-tool.js";
import type { CentralMemoryStore } from "../memory/central-memory.js";
import { captureNativeToolCheckpoint } from "../memory/native-tool-checkpoint.js";
import { registerPrimaryPolicyAdminTool, registerWorktreePolicyAdminTool, registerDependencyInstallPolicyAdminTool, type PrimaryPolicyAdmin, type WorktreePolicyAdmin, type DependencyInstallPolicyAdmin } from "./primary-policy-admin-tool.js";
import { registerCompanionInternalUserMessageTools } from "../companion/internal-user-message-tools.js";
import {
  registerCompanionInternalRepositoryTools,
  type CompanionRepositoryBinder,
} from "../companion/internal-repository-tools.js";

const catalogMetadataByServer = new WeakMap<McpServer, McpToolCatalogMetadata>();

export interface McpServerAuthOptions {
  requiredScope: string;
  resourceMetadataUrl: URL;
}

export interface McpServerOptions {
  workspaceExecutor: WorkspaceExecutor;
  sourceControlExecutor: SourceControlExecutor;
  commitBranchPort?: LocalAgent["githubCreateCommitBranch"] | undefined;
  validationRefPort?: LocalAgent["githubCreateValidationBranch"] | undefined;
  repositoryExecutor?: RepositoryExecutor | undefined;
  companionRepositoryBinder?: CompanionRepositoryBinder | undefined;
  browser?: BrowserExecutor | undefined;
  policyAdmin?: PrimaryPolicyAdmin | undefined;
  worktreePolicyAdmin?: WorktreePolicyAdmin | undefined;
  dependencyInstallPolicyAdmin?: DependencyInstallPolicyAdmin | undefined;
  memoryStore?: CentralMemoryStore | undefined;
  /** Individual identity from the signed Edge assertion, independent of owner-admin authority. */
  memoryUserId?: string | undefined;
  authenticatedUserId?: string | undefined;
  /** Set only by the gateway for the dedicated authenticated internal relay principal. */
  internalReceiptOriginUserId?: string | undefined;
  /** Dedicated authenticated relay scope only. */
  internalReceiptFenceUserId?: string | undefined;
  internalReceiptSnapshotUserId?: string | undefined;
  auth?: McpServerAuthOptions | undefined;
  operationContextFactory?: ToolOperationContextFactory | undefined;
  /** Each tool call with the ChatGPT conversation that made it (the companion's chat wake). */
  onConversationCall?: OnConversationCall | undefined;
}

export function createMcpServer(options: McpServerOptions): McpServer {
  const catalog: McpToolCatalogMetadata = {
    contractRevision: "",
    toolSetRevision: "",
    toolCount: 0,
    serverVersion: MCP_SERVER_BASE_VERSION,
  };
  const serverInfo = { name: MCP_SERVER_NAME, version: MCP_SERVER_BASE_VERSION };
  const server = new McpServer(
    serverInfo,
    {
      capabilities: {
        tools: {},
        experimental: {
          [MCP_TOOL_CATALOG_META_KEY]: catalog,
        },
      },
      instructions: MCP_AGENT_INSTRUCTIONS,
    },
  );
  const browserForMessages = options.browser;
  if (typeof browserForMessages?.takeUserMessages === "function") {
    installUserMessageDelivery(server, (scope) => browserForMessages.takeUserMessages?.(scope) ?? []);
  }
  const onNativeCompleted=options.memoryStore && options.memoryUserId
    ? (call:{tool:string;input:unknown;structured:unknown})=>
        captureNativeToolCheckpoint(options.memoryStore!,"user:"+options.memoryUserId!,
          call.tool,call.input,call.structured)
    : undefined;
  if (options.onConversationCall || onNativeCompleted) {
    installConversationTracking(server, options.onConversationCall,onNativeCompleted);
  }
  const securitySchemes = options.auth
    ? [{ type: "oauth2" as const, scopes: [options.auth.requiredScope] }]
    : [{ type: "noauth" as const }];

  registerWorkspaceTools(server, options.workspaceExecutor, {
    authenticatedOwner: Boolean(options.authenticatedUserId?.trim()),
    ...(options.auth === undefined ? {} : { auth: options.auth }),
    securitySchemes,
    ...(options.operationContextFactory === undefined
      ? {}
      : { operationContextFactory: options.operationContextFactory }),
    sourceControlExecutor: options.sourceControlExecutor,
  });

  registerRepositoryTools(server, options.repositoryExecutor ?? unavailableRepositoryExecutor(), {
    securitySchemes,
    ...(options.operationContextFactory === undefined
      ? {}
      : { operationContextFactory: options.operationContextFactory }),
  });

  registerSourceControlTools(server, options.sourceControlExecutor, {
    ...(options.auth === undefined ? {} : { auth: options.auth }),
    securitySchemes,
    ...(options.operationContextFactory === undefined
      ? {}
      : { operationContextFactory: options.operationContextFactory }),
  });

  registerBrowserTools(server, options.browser ?? unavailableBrowserExecutor(), {
    ...(options.auth === undefined ? {} : { auth: options.auth }),
    securitySchemes,
    workspaceExecutor: options.workspaceExecutor,
    ...(options.operationContextFactory === undefined
      ? {}
      : { operationContextFactory: options.operationContextFactory }),
  });

  const commitPort = options.commitBranchPort;
  if (commitPort && options.authenticatedUserId && options.operationContextFactory) {
    const expectedOwner = "user:" + options.authenticatedUserId;
    server.registerTool(INTERNAL_COMMIT_BRANCH_TOOL, {
      description: "Create one independently approved Git tree, commit and new branch without a checkout.",
      inputSchema: commitBranchInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: true },
    }, async (input, extra) => {
      try {
        const result = await withToolOperationContext(options.operationContextFactory, extra, 60_000, async context => {
          if (context.ownerScope !== expectedOwner || context.signal?.aborted) throw Error("owner");
          const request = commitBranchInputSchema.parse(input);
          const reply = commitBranchResultSchema.parse(await commitPort(request, context));
          const ref = "refs/heads/" + request.branch;
          if (reply.status === "confirmation_required") {
            if (request.reconcile || request.confirmationId ||
                reply.targetResource !== "github:iFael/mcp-access-stack:" + ref) throw Error("target");
          } else if (reply.operationId !== request.operationId || reply.ref !== ref || reply.treeSha !== request.treeSha ||
              (reply.status === "created" && (!request.confirmationId || request.reconcile)) ||
              (["created", "observed"].includes(reply.status) && !reply.commitSha)) throw Error("binding");
          return reply;
        });
        return { content: [{ type: "text", text: result.status }], structuredContent: result };
      } catch {
        return { isError: true, content: [{ type: "text", text: "COMMIT_BRANCH_DENIED_OR_RECONCILE" }] };
      }
    });
  }

  const validationPort = options.validationRefPort;
  if (validationPort && options.authenticatedUserId && options.operationContextFactory) {
    const expectedOwner = "user:" + options.authenticatedUserId;
    server.registerTool(INTERNAL_VALIDATION_REF_TOOL, {
      description: "Private owner relay for an independently approved create-only validation ref.",
      inputSchema: validationBranchInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: true },
    }, async (input, extra) => {
      try {
        const result = await withToolOperationContext(options.operationContextFactory, extra, 60_000, async context => {
          if (context.ownerScope !== expectedOwner || context.signal?.aborted) throw Error("owner");
          const request = validationBranchInputSchema.parse(input);
          const reply = validationBranchResultSchema.parse(await validationPort(request, context));
          if (Boolean(request.reconcile) !== (reply.status !== "confirmation_required" && reply.status !== "created"))
            throw Error("mode");
          if (reply.status !== "confirmation_required" && (reply.operationId !== request.operationId ||
              reply.commitSha !== request.commitSha || reply.ref !== "refs/heads/" + request.branch)) throw Error("binding");
          if (reply.status === "confirmation_required" &&
              reply.targetResource !== "github:iFael/mcp-access-stack:refs/heads/" + request.branch) throw Error("target");
          return reply;
        });
        return { content: [{ type: "text", text: result.status }], structuredContent: result };
      } catch {
        return { isError: true, content: [{ type: "text", text: "VALIDATION_REF_DENIED_OR_RECONCILE" }] };
      }
    });
  }

  if (options.internalReceiptOriginUserId && options.companionRepositoryBinder) {
    const userId = options.internalReceiptOriginUserId;
    server.registerTool(COMPANION_INTERNAL_RECEIPT_ORIGIN_TOOL, {
      title: "Internal legacy receipt origin projection",
      description: "Private authenticated Edge-to-companion read.",
      inputSchema: gitReceiptOriginProbeInputSchema,
      outputSchema: gitReceiptOriginProbeResultSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (input, extra) => {
      let structuredContent = gitReceiptOriginProbeResultSchema.parse({ state: "unavailable" });
      try {
        const probe = await options.workspaceExecutor.gitReceiptOriginProbe?.(input, {
          ownerScope: "user:" + userId, signal: extra.signal,
        });
        if (probe) structuredContent = gitReceiptOriginProbeResultSchema.parse(probe);
      } catch { /* Do not relay local errors, paths, or receipt contents. */ }
      return { content: [{ type: "text", text: "Internal receipt origin observation." }], structuredContent };
    });
  }
  if (options.internalReceiptSnapshotUserId) {
    const userId = options.internalReceiptSnapshotUserId;
    server.registerTool(INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL, {
      title: "Internal encrypted receipt snapshot page",
      description: "Private read-only page encrypted for the admission reader.",
      inputSchema: receiptSnapshotPageInputSchema,
      outputSchema: receiptSnapshotPageResultSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (input, extra) => {
      let structuredContent = receiptSnapshotPageResultSchema.parse({ state: "unavailable" });
      try {
        const result = await options.workspaceExecutor.receiptSnapshotPage?.(input, {
          ownerScope: "user:" + userId, signal: extra.signal,
        });
        if (result) structuredContent = receiptSnapshotPageResultSchema.parse(result);
      } catch { /* No local error or plaintext leaves the host. */ }
      return { content: [{ type: "text", text: "Internal encrypted receipt snapshot page." }], structuredContent };
    });
  }
  if (options.internalReceiptFenceUserId) {
    const userId = options.internalReceiptFenceUserId;
    server.registerTool(INTERNAL_RECEIPT_FENCE_PROBE_TOOL, {
      title: "Internal receipt fence proof",
      description: "Private read-only verification of an existing durable fence.",
      inputSchema: gitReceiptFenceProbeInputSchema,
      outputSchema: gitReceiptFenceProbeResultSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (input, extra) => {
      let structuredContent = gitReceiptFenceProbeResultSchema.parse({ state: "unavailable" });
      try {
        const probe = gitReceiptFenceProbeResultSchema.parse(await options.workspaceExecutor.gitReceiptFenceProbe?.(input, {
          ownerScope: "user:" + userId, signal: extra.signal,
        }));
        if (probe.state === "verified" && probe.workspaceId === input.workspaceId &&
            probe.canonicalRepository === input.canonicalRepository.toLowerCase() && probe.digest === input.digest) {
          structuredContent = probe;
        }
      } catch { /* Never relay receipt contents or sensitive local errors. */ }
      return { content: [{ type: "text", text: "Internal receipt fence observation." }], structuredContent };
    });
  }
  if (options.companionRepositoryBinder) {
    registerCompanionInternalRepositoryTools(server, options.companionRepositoryBinder);
  }
  if (typeof browserForMessages?.takeUserMessages === "function") {
    registerCompanionInternalUserMessageTools(server, (scope) => browserForMessages.takeUserMessages?.(scope) ?? []);
  }

  registerPrimaryPolicyAdminTool(server, options.policyAdmin, options.authenticatedUserId, securitySchemes);
  registerWorktreePolicyAdminTool(server, options.worktreePolicyAdmin, options.authenticatedUserId, securitySchemes);
  registerDependencyInstallPolicyAdminTool(server, options.dependencyInstallPolicyAdmin, options.authenticatedUserId, securitySchemes);
  registerCentralMemoryTools(server,{store:options.memoryStore,operationContextFactory:options.operationContextFactory,securitySchemes});

  registerCredentialQualificationTool(server, securitySchemes);
  const finalizedCatalog = installChatGptToolsListCompatibility(server, securitySchemes);
  Object.assign(catalog, finalizedCatalog);
  serverInfo.version = finalizedCatalog.serverVersion;
  catalogMetadataByServer.set(server, Object.freeze({ ...finalizedCatalog }));
  server.server.registerCapabilities({ tools: { listChanged: true } });
  return server;
}

export function getMcpServerCatalogMetadata(server: McpServer): McpToolCatalogMetadata {
  const metadata = catalogMetadataByServer.get(server);
  if (!metadata) {
    throw new Error("MCP server catalog identity is unavailable.");
  }
  return metadata;
}

function unavailableBrowserExecutor(): BrowserExecutor {
  const unavailable = async (): Promise<never> => {
    throw new AppError("AGENT_UNAVAILABLE", "Browser worker unavailable.");
  };
  return new Proxy({} as BrowserExecutor, {
    get: () => unavailable,
  });
}
