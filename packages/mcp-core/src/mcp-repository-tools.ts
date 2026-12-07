import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AppError, asAppError } from "./errors.js";
import { withToolOperationContext, type ToolOperationContextFactory } from "./mcp-operation-context.js";
import {
  createRepositoryInputSchema,
  renameRepositoryInputSchema,
  renameRepositoryResultSchema,
  currentUserSchema,
  discoverLocalRepositoriesInputSchema,
  discoverLocalRepositoriesResultSchema,
  getCurrentUserInputSchema,
  getOnboardingStateInputSchema,
  getRepositoryInputSchema,
  importRepositoriesInputSchema,
  importRepositoriesResultSchema,
  listDevicesInputSchema,
  listDevicesResultSchema,
  listRepositoriesInputSchema,
  listRepositoriesResultSchema,
  materializeRepositoryInputSchema,
  materializeRepositoryResultSchema,
  onboardingStateSchema,
  repositoryDetailsSchema,
  revokeDeviceInputSchema,
  revokeDeviceResultSchema,
  relocateRepositoryMaterializationInputSchema,
  relocateRepositoryMaterializationResultSchema,
  syncRepositoryInputSchema,
  syncRepositoryResultSchema,
} from "./repository-contracts.js";
import type { RepositoryExecutor } from "./repository-executor.js";
import { QUICK_OPERATION_TIMEOUT_MS } from "./timeout-policy.js";

export interface RegisterRepositoryToolsOptions {
  securitySchemes?: readonly unknown[];
  operationContextFactory?: ToolOperationContextFactory;
}

const annotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export function registerRepositoryTools(
  server: McpServer,
  executor: RepositoryExecutor,
  options: RegisterRepositoryToolsOptions = {},
): void {
  const meta = options.securitySchemes ? { securitySchemes: options.securitySchemes } : undefined;

  server.registerTool("get_current_user", {
    title: "Get current MCP V3 user",
    description: "Returns the canonical single-user identity authenticated for this MCP V3 session.",
    inputSchema: getCurrentUserInputSchema,
    outputSchema: currentUserSchema,
    annotations: { ...annotations, readOnlyHint: true, idempotentHint: true },
    ...(meta ? { _meta: meta } : {}),
  }, async (input, extra) => invoke(options, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.getCurrentUser(input, context), currentUserSchema));

  server.registerTool("get_onboarding_state", {
    title: "Get MCP V3 onboarding state",
    description: "Returns the authenticated user's MCP V3 identity, repository count and authorized devices. The remote runtime can satisfy onboarding without a local companion when remote capabilities are available.",
    inputSchema: getOnboardingStateInputSchema,
    outputSchema: onboardingStateSchema,
    annotations: { ...annotations, readOnlyHint: true, idempotentHint: true },
    ...(meta ? { _meta: meta } : {}),
  }, async (input, extra) => invoke(options, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.getOnboardingState(input, context), onboardingStateSchema));

  server.registerTool("list_repositories", {
    title: "List repositories",
    description: "Lists repositories the authenticated user is authorized to access, independent of which runtime currently materializes them.",
    inputSchema: listRepositoriesInputSchema,
    outputSchema: listRepositoriesResultSchema,
    annotations: { ...annotations, readOnlyHint: true, idempotentHint: true },
    ...(meta ? { _meta: meta } : {}),
  }, async (input, extra) => invoke(options, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.listRepositories(input, context), listRepositoriesResultSchema));

  server.registerTool("get_repository", {
    title: "Get repository",
    description: "Returns one authorized repository and its current materializations. Repository identity is stable even when local paths differ across devices.",
    inputSchema: getRepositoryInputSchema,
    outputSchema: repositoryDetailsSchema,
    annotations: { ...annotations, readOnlyHint: true, idempotentHint: true },
    ...(meta ? { _meta: meta } : {}),
  }, async (input, extra) => invoke(options, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.getRepository(input, context), repositoryDetailsSchema));

  server.registerTool("create_repository", {
    title: "Create repository identity",
    description: "Creates a private MCP V3 repository identity for the authenticated user. This does not silently create or rewrite a GitHub/GitLab remote.",
    inputSchema: createRepositoryInputSchema,
    outputSchema: repositoryDetailsSchema,
    annotations: annotations,
    ...(meta ? { _meta: meta } : {}),
  }, async (input, extra) => invoke(options, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.createRepository(input, context), repositoryDetailsSchema));

  // The Edge owns repository identity. Do not mutate companion state or Git here.
  server.registerTool("rename_repository", {
    title: "Rename repository identity",
    description: "Validates or renames an owned MCP V3 repository's logical name in the Edge catalog, preserving repository and materialization IDs, paths and Git. Defaults to validation. Workspace display names and Git remotes are separate.",
    inputSchema: renameRepositoryInputSchema,
    outputSchema: renameRepositoryResultSchema,
    annotations: { ...annotations, destructiveHint: false },
    ...(meta ? { _meta: meta } : {}),
  }, async (_input, extra) => invoke(options, extra, QUICK_OPERATION_TIMEOUT_MS,
    async () => { throw new AppError("CAPABILITY_UNSUPPORTED", "Repository identity rename requires Edge coordination."); },
    renameRepositoryResultSchema));

  server.registerTool("discover_local_repositories", {
    title: "Discover local repositories",
    description: "Scans an explicitly supplied local root on an authorized MCP V3 device and returns Git repositories without registering, moving or modifying them.",
    inputSchema: discoverLocalRepositoriesInputSchema,
    outputSchema: discoverLocalRepositoriesResultSchema,
    annotations: { ...annotations, readOnlyHint: true, idempotentHint: true },
    ...(meta ? { _meta: meta } : {}),
  }, async (input, extra) => invoke(options, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.discoverLocalRepositories(input, context), discoverLocalRepositoriesResultSchema));

  server.registerTool("import_repositories", {
    title: "Import local repositories",
    description: "Registers selected discovered repositories and their local materializations. Existing paths and Git remotes are preserved by default; copy-to-managed-root requires explicit confirmation.",
    inputSchema: importRepositoriesInputSchema,
    outputSchema: importRepositoriesResultSchema,
    annotations: annotations,
    ...(meta ? { _meta: meta } : {}),
  }, async (input, extra) => invoke(options, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.importRepositories(input, context), importRepositoriesResultSchema));

  server.registerTool("materialize_repository", {
    title: "Materialize repository",
    description: "Creates a working materialization of an authorized repository on the selected MCP V3 runtime. targetRuntime=remote uses the remote runtime. Set adoptExisting=true with targetRuntime=remote to register the owner’s configured canonical Oracle checkout in place. Existing dirty worktrees are never overwritten.",
    inputSchema: materializeRepositoryInputSchema,
    outputSchema: materializeRepositoryResultSchema,
    annotations: annotations,
    ...(meta ? { _meta: meta } : {}),
  }, async (input, extra) => invoke(options, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => {
    if (input.adoptExisting) throw new AppError("CAPABILITY_UNSUPPORTED", "Primary adoption requires Edge coordination.");
    return executor.materializeRepository(input, context);
  }, materializeRepositoryResultSchema));

  // Coordinated by the Edge, which validates ownership, cross-runtime uniqueness
  // and cloud CAS before invoking the private companion relocation operation.
  server.registerTool("relocate_repository_materialization", {
    title: "Relocate repository materialization",
    description: "Validates or safely renames an existing companion repository folder and its workspace ID without copying or recreating Git. Defaults to validation; apply requires exact current materialization ID, workspace ID and path. Run through MCP V3 Edge coordination only.",
    inputSchema: relocateRepositoryMaterializationInputSchema,
    outputSchema: relocateRepositoryMaterializationResultSchema,
    annotations: { ...annotations, destructiveHint: true },
    ...(meta ? { _meta: meta } : {}),
  }, async (_input, extra) => invoke(options, extra, QUICK_OPERATION_TIMEOUT_MS,
    async () => { throw new AppError("CAPABILITY_UNSUPPORTED", "Materialization relocation requires Edge-coordinated routing."); },
    relocateRepositoryMaterializationResultSchema));

  server.registerTool("sync_repository", {
    title: "Synchronize repository",
    description: "Inspects or synchronizes an authorized repository materialization using fail-closed Git semantics. Dirty/conflicting worktrees are not destructively replaced.",
    inputSchema: syncRepositoryInputSchema,
    outputSchema: syncRepositoryResultSchema,
    annotations: annotations,
    ...(meta ? { _meta: meta } : {}),
  }, async (input, extra) => invoke(options, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.syncRepository(input, context), syncRepositoryResultSchema));

  server.registerTool("list_devices", {
    title: "List MCP V3 devices",
    description: "Lists devices authorized for the authenticated user and their current connectivity state.",
    inputSchema: listDevicesInputSchema,
    outputSchema: listDevicesResultSchema,
    annotations: { ...annotations, readOnlyHint: true, idempotentHint: true },
    ...(meta ? { _meta: meta } : {}),
  }, async (input, extra) => invoke(options, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.listDevices(input, context), listDevicesResultSchema));

  server.registerTool("revoke_device", {
    title: "Revoke MCP V3 device",
    description: "Revokes one device belonging to the authenticated user. Revoking a local device does not affect the Oracle primary or other devices.",
    inputSchema: revokeDeviceInputSchema,
    outputSchema: revokeDeviceResultSchema,
    annotations: { ...annotations, destructiveHint: true },
    ...(meta ? { _meta: meta } : {}),
  }, async (input, extra) => invoke(options, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.revokeDevice(input, context), revokeDeviceResultSchema));
}

async function invoke<T>(
  options: RegisterRepositoryToolsOptions,
  extra: { signal: AbortSignal; requestId: string | number },
  timeoutMs: number,
  operation: Parameters<typeof withToolOperationContext<T>>[3],
  schema: { parse(value: unknown): T },
) {
  try {
    const structuredContent = schema.parse(await withToolOperationContext(
      options.operationContextFactory,
      extra,
      timeoutMs,
      operation,
    ));
    return {
      content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }],
      structuredContent,
    };
  } catch (error) {
    const appError = asAppError(error);
    return {
      isError: true,
      content: [{ type: "text" as const, text: `${appError.code}: ${appError.message}` }],
    };
  }
}

export function unavailableRepositoryExecutor(): RepositoryExecutor {
  return new Proxy({} as RepositoryExecutor, {
    get: () => async () => {
      throw new AppError("AGENT_UNAVAILABLE", "Repository service unavailable.");
    },
  });
}
