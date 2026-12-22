import { createHash } from "node:crypto";
import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  backgroundTaskListResultSchema,
  backgroundTaskLogsLookupResultSchema,
  backgroundTaskOutputResultSchema,
  backgroundTaskResultSchema,
  backgroundTaskStdinResultSchema,
  backgroundTasksResultSchema,
  backgroundTasksWaitResultSchema,
  backgroundTaskWaitResultSchema,
  cancelBackgroundTaskInputSchema,
  getBackgroundTaskInputSchema,
  getBackgroundTasksInputSchema,
  waitBackgroundTaskToolInputSchema,
  waitBackgroundTasksToolInputSchema,
  listBackgroundTasksInputSchema,
  readBackgroundTaskLogsInputSchema,
  readBackgroundTaskOutputInputSchema,
  startBackgroundTaskInputSchema,
  writeBackgroundTaskStdinInputSchema,
  startBackgroundTaskMcpResultSchema,
  startBackgroundTaskResultSchema,
} from "./background-task-contracts.js";
import {
  directRunCommandInputSchema,
  getWorkspaceContextInputSchema,
  getWorkspaceContextResultSchema,
  gitReceiptInventoryInputSchema,
  gitReceiptInventoryResultSchema,
  gitReceiptInventoryMcpOutputSchema,
  gitReceiptOriginInputSchema,
  gitReceiptOriginResultSchema,
  inspectGitInputSchema,
  inspectGitResultSchema,
  listFilesInputSchema,
  listFilesResultSchema,
  listWorkspaceRootsInputSchema,
  listWorkspaceRootsResultSchema,
  listWorkspacesResultSchema,
  readFileInputSchema,
  readFileResultSchema,
  readFilesInputSchema,
  readFilesResultSchema,
  patchFileInputSchema,
  patchFileResultSchema,
  deleteFileInputSchema,
  deleteFileResultSchema,
  patchFilesInputSchema,
  patchFilesItemResultSchema,
  patchFilesResultSchema,
  runWorkspaceValidationInputSchema,
  runWorkspaceValidationResultSchema,
  runWorkspaceValidationsInputSchema,
  runWorkspaceValidationsItemResultSchema,
  runWorkspaceValidationsResultSchema,
  runCommandMcpResultSchema,
  runCommandInputSchema,
  runCommandToolInputSchema,
  runCommandResultSchema,
  searchFilesInputSchema,
  searchFilesResultSchema,
  searchFilesBatchInputSchema,
  searchFilesBatchResultSchema,
  writeFileInputSchema,
  writeFileResultSchema,
  httpGetInputSchema,
  httpGetResultSchema,
  type OperationContext,
  type RelayOperation,
  type SourceControlRelayOperation,
  type RunCommandInput,
  type RunCommandResult,
} from "./contracts.js";
import {
  inspectWorkspaceBatchInputSchema,
  inspectWorkspaceBatchResultSchema,
} from "./read-orchestration-contracts.js";
import {
  describeReleaseNextStep,
  getOperationGuide,
  getOperationGuideInputSchema,
  operationGuideSchema,
} from "./operation-guide.js";
import {
  getReleaseStateInputSchema,
  getReleaseStateResultSchema,
  prepareReleaseInputSchema,
  prepareReleaseResultSchema,
  promoteReleaseInputSchema,
  promoteReleaseResultSchema,
  archiveReleaseCandidateInputSchema,
  archiveReleaseCandidateResultSchema,
} from "./release-lifecycle-contracts.js";
import { pruneReleasesInputSchema, pruneReleasesResultSchema } from "./release-prune-contracts.js";
import { oracleListInstancesInputSchema, oracleListInstancesResultSchema } from "./oracle-instance-contracts.js";
import { oracleDiskAuditInputSchema, oracleDiskAuditResultSchema, oracleDiskAuditProvisionInputSchema, oracleDiskAuditProvisionResultSchema } from "./oracle-disk-contracts.js";
import { oracleAptMaintenanceInputSchema, oracleAptMaintenanceResultSchema } from "./oracle-apt-contracts.js";
import { credentialServiceProvisionInputSchema, credentialServiceProvisionResultSchema } from "./credential-service-provision-contracts.js";
import { oracleAdminInputSchema, oracleAdminResultSchema } from "./oracle-admin-contracts.js";
import { remoteHostAdminInputSchema, remoteHostAdminResultSchema } from "./remote-host-admin-contracts.js";
import { remoteHostEnrollmentInputSchema, remoteHostEnrollmentResultSchema } from "./remote-host-enrollment-contracts.js";
import { workspaceDependencyInstallInputSchema } from "./dependency-install-contracts.js";
import { mcpUpdateInputSchema, mcpUpdatePublishedInputSchema, mcpUpdateResultSchema, mcpFluxoInputSchema, mcpFluxoResultSchema } from "./mcp-update-contracts.js";
import { PROGRESS_CARD_URI } from "./mcp-browser-tools.js";
import {releaseOrchestratorInputSchema,releaseOrchestratorResultSchema,releaseOrchestratorPublishedInputSchema,releaseOrchestratorPublishedOutputSchema,oracleReleaseAdvanceInputSchema} from "./release-orchestrator-contracts.js";
import {
  managedServiceSnapshotSchema,
  serviceGetStatusInputSchema,
  serviceStartInputSchema,
  serviceStartResultSchema,
} from "./service-control-contracts.js";
import {
  gitCommitInputSchema,
  gitCommitResultSchema,
  gitCommitPathsInputSchema,
  gitCommitPathsResultSchema,
  gitCreateBranchInputSchema,
  gitCreateBranchResultSchema,
  gitDeleteBranchInputSchema,
  gitDeleteBranchResultSchema,
  gitCreateWorktreeInputSchema,
  gitCreateWorktreeResultSchema,
  gitRemoveWorktreeInputSchema,
  gitRemoveWorktreeResultSchema,
  gitDetachWorktreeInputSchema,
  gitDetachWorktreeResultSchema,
  gitStashPathsInputSchema,
  gitStashPathsResultSchema,
  gitMergeBranchInputSchema,
  gitMergeBranchResultSchema,
  gitSyncBranchInputSchema,
  gitSyncBranchResultSchema,
  gitPushBranchInputSchema,
  gitPushBranchResultSchema,
  gitPublishTagInputSchema,
  gitPublishTagResultSchema,
  gitReleaseTagSchema,
  gitStagePathsInputSchema,
  gitStagePathsResultSchema,
  gitUnstagePathsInputSchema,
  gitUnstagePathsResultSchema,
  githubCreatePullRequestInputSchema,
  githubCreatePullRequestResultSchema,
  githubClosePullRequestInputSchema,
  githubClosePullRequestResultSchema,
  githubMarkPullRequestReadyInputSchema,
  githubMarkPullRequestReadyResultSchema,
  githubCreateRepositoryInputSchema,
  githubCreateRepositoryResultSchema,
  githubCommitChecksResultSchema,
  githubGetCommitChecksInputSchema,
  GITHUB_OPERATION_WORKFLOWS,
  githubWorkflowOperationInputSchema,
  githubWorkflowOperationResultSchema,
  githubRerunFailedJobsInputSchema,
  githubRerunFailedJobsResultSchema,
  githubMaterializeActionsArtifactInputSchema,
  githubMaterializeActionsArtifactResultSchema,
  githubGetCommitChecksWatchesInputSchema,
  githubGetCommitChecksWatchesResultSchema,
  githubStartCommitChecksWatchInputSchema,
  githubStartCommitChecksWatchResultSchema,
  githubWaitCommitChecksWatchInputSchema,
  githubWaitCommitChecksWatchResultSchema,
  githubGetPullRequestInputSchema,
  githubGetRepositoryInputSchema,
  GITHUB_READ_KINDS,
  githubIssueWriteInputSchema,
  githubIssueWriteResultSchema,
  githubReadInputSchema,
  githubReadResultSchema,
  githubMergePullRequestInputSchema,
  githubMergePullRequestResultSchema,
  githubPullRequestResultSchema,
  githubRepositoryResultSchema,
  sourceControlOperationNameSchema,
  type SourceControlOperationName,
  githubPullRequestOverviewSchema,
  githubPullRequestMergeReadinessSchema,
} from "./source-control-contracts.js";
import type { GitHubChecksWatchExecutor, GitHubExecutor, GitHubExtendedExecutor, GitRepositoryExecutor, GitHubWorkflowExecutor } from "./source-control-executor.js";
import { AppError as AppErrorClass, asAppError } from "./errors.js";
import {
  createOperationDeadline,
  MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
  QUICK_OPERATION_TIMEOUT_MS,
  sanitizeOperationDiagnostic,
} from "./timeout-policy.js";
import type { WorkspaceExecutor } from "./workspace-executor.js";
import {
  withToolOperationContext,
  type ToolOperationContextFactory,
} from "./mcp-operation-context.js";
import { setMcpPublishedInputSchema } from "./mcp-tool-publication.js";

export const MCP_SERVER_NAME = "vs-code-gpt";
export const MCP_SERVER_BASE_VERSION = "0.4.0";

const runCommandTransportInputSchema = runCommandToolInputSchema
  .extend({
    objective: z.string().min(1).max(4_000).optional(),
    executionMode: z.literal("direct").optional(),
    autoCorrection: z.enum(["off", "safe"]).optional(),
    preferredShell: z
      .union([z.literal("auto"), directRunCommandInputSchema.shape.shell])
      .optional(),
    expectedOutcome: z.array(z.unknown()).max(20).optional(),
  })
  .strict();

function normalizeRunCommandToolInput(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const value = input as Record<string, unknown>;
  if (value.executionMode !== undefined && value.executionMode !== "direct") return input;
  if (typeof value.command !== "string" || typeof value.shell !== "string") return input;

  const normalized = { ...value };
  delete normalized.executionMode;
  delete normalized.objective;
  delete normalized.autoCorrection;
  delete normalized.preferredShell;
  delete normalized.expectedOutcome;
  return normalized;
}

const toolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
  idempotentHint: true,
} as const;

const listWorkspacesOutputSchema = z
  .object({ workspaces: listWorkspacesResultSchema })
  .strict();

export type SourceControlToolName =
  | SourceControlOperationName
  | "git_commit_paths";

export const SOURCE_CONTROL_TOOL_NAMES = [
  "git_delete_branch",
  "git_create_branch",
  "git_create_worktree",
  "git_remove_worktree",
  "git_detach_worktree",
  "git_stash_paths",
  "git_stage_paths",
  "git_unstage_paths",
  "git_commit",
  "git_commit_paths",
  "git_merge_branch",
  "git_sync_branch",
  "git_push_branch",
  "git_publish_tag",
  "github_get_repository",
  "github_get_commit_checks",
  "github_workflow_operation",
  "github_rerun_failed_jobs",
  "github_materialize_actions_artifact",
  "github_start_commit_checks_watch",
  "github_get_commit_checks_watches",
  "github_wait_commit_checks_watch",
  "github_create_repository",
  "github_get_pull_request",
  "github_create_pull_request",
  "github_close_pull_request",
  "github_mark_pull_request_ready",
  "github_merge_pull_request",
  "github_read",
  "github_issue_write",
] as const satisfies readonly SourceControlToolName[];

const BASE_WORKSPACE_TOOL_NAMES = [
  "get_operation_guide",
  "list_workspaces",
  "list_workspace_roots",
  "list_files",
  "read_file",
  "read_files",
  "inspect_workspace_batch",
  "write_file",
  "patch_file",
  "patch_files",
  "delete_file",
  "get_release_state",
  "release_orchestrator",
  "mcp_update",
  "mcp_fluxo",
  "prepare_release",
  "promote_release",
  "archive_release_candidate",
  "prune_releases",
  "service_get_status",
  "oracle_list_instances",
  "oracle_disk_audit",
  "oracle_disk_audit_provision",
  "oracle_credential_service_provision",
  "oracle_admin",
  "remote_host_admin",
  "remote_host_enrollment",
  "oracle_apt_maintenance",
  "workspace_install_dependencies",
  "service_start",
  "run_workspace_validation",
  "run_workspace_validations",
  "run_command",
  "search_files",
  "search_files_batch",
  "inspect_workspace_git",
  "git_receipt_inventory",
  "git_receipt_origin",
  "get_workspace_context",
  "start_background_task",
  "get_background_task",
  "get_background_tasks",
  "wait_background_task",
  "wait_background_tasks",
  "list_background_tasks",
  "cancel_background_task",
  "read_background_task_logs",
  "write_background_task_stdin",
  "read_background_task_output",
  "http_get",
  "oracle_grant_github_ready_permission",
  "oracle_grant_worktree_permission",
  "oracle_grant_dependency_install_permission",
] as const;

type BaseWorkspaceToolName = (typeof BASE_WORKSPACE_TOOL_NAMES)[number];
export type WorkspaceToolName = BaseWorkspaceToolName | SourceControlToolName;

export const WORKSPACE_TOOL_NAMES = [
  ...BASE_WORKSPACE_TOOL_NAMES,
  ...SOURCE_CONTROL_TOOL_NAMES,
] as const satisfies readonly WorkspaceToolName[];
export interface WorkspaceToolSecurityScheme {
  type: "oauth2" | "noauth";
  scopes?: string[];
}

export interface RegisterWorkspaceToolsOptions {
  /** Trusted server principal; never populated from tool arguments. */
  authenticatedOwner?: boolean;
  securitySchemes?: WorkspaceToolSecurityScheme[];
  /** Subset of tools to expose (default: all six). */
  includeTools?: readonly WorkspaceToolName[];
  operationContextFactory?: ToolOperationContextFactory;
  sourceControlExecutor?: Pick<GitHubExecutor, "getRepository" | "getCommitChecks" | "getPullRequest" | "materializeActionsArtifact">;
  auth?: {
    requiredScope: string;
    resourceMetadataUrl: URL;
  };
}

function toolMeta(options: RegisterWorkspaceToolsOptions) {
  return {
    securitySchemes: options.securitySchemes?.length
      ? options.securitySchemes
      : options.auth
        ? [{ type: "oauth2" as const, scopes: [options.auth.requiredScope] }]
        : [{ type: "noauth" as const }],
  };
}

function shouldInclude(
  name: WorkspaceToolName,
  includeTools: readonly WorkspaceToolName[] | undefined,
): boolean {
  return includeTools === undefined || includeTools.includes(name);
}

export function formatInspectGitText(result: z.infer<typeof inspectGitResultSchema>): string {
  const sections = [
    `Root: ${result.root}`,
    `Branch: ${result.branch}`,
    `Diff mode: ${result.diffMode}`,
    result.status.length > 0
      ? `Status:\n${result.status.map((entry) => `${entry.indexStatus}${entry.workTreeStatus} ${entry.path}`).join("\n")}`
      : result.repositoryDirty === true
        ? "Status: no visible changes; repository is dirty (changes outside the authorized view or filters)."
        : result.repositoryDirty === false ? "Status: clean" : "Status: no visible changes",
  ];
  if (result.staged) {
    sections.push(`Staged:\n${result.staged}`);
  }
  if (result.unstaged) {
    sections.push(`Unstaged:\n${result.unstaged}`);
  }
  return sections.join("\n\n");
}

function formatCommandText(result: z.infer<typeof runCommandResultSchema>): string {
  if (result.status === "background_task_started") {
    return `background_task_started; taskId=${result.task.id}; state=${result.task.state}`;
  }
  if (result.status === "confirmation_required") {
    return [
      "confirmation_required",
      `confirmationId=${result.confirmationId}`,
      `expiresAt=${result.expiresAt}`,
      `reasons=${result.reasons.join("; ")}`,
    ].join("; ");
  }
  return [
    `exit=${result.exitCode ?? "null"}`,
    result.timedOut ? "timedOut=true" : "timedOut=false",
    `stdout=${result.stdout.length} chars`,
    `stderr=${result.stderr.length} chars`,
  ].join("; ");
}

function formatBackgroundTaskStartText(
  result: z.infer<typeof startBackgroundTaskResultSchema>,
): string {
  if (result.status === "confirmation_required") {
    return [
      "confirmation_required",
      `confirmationId=${result.confirmationId}`,
      `expiresAt=${result.expiresAt}`,
      `reasons=${result.reasons.join("; ")}`,
    ].join("; ");
  }
  return `background_task_started; taskId=${result.task.id}; state=${result.task.state}`;
}
function formatBackgroundTaskText(
  result: z.infer<typeof backgroundTaskResultSchema>,
  verb: string,
): string {
  return result.task
    ? verb + " background task " + result.task.id + " (" + result.task.state + ")."
    : "Background task not found.";
}

function formatBackgroundTaskWaitText(
  result: z.infer<typeof backgroundTaskWaitResultSchema>,
): string {
  if (!result.task) return "Background task not found.";
  return result.timedOut
    ? `Background task ${result.task.id} is still ${result.task.state} after waiting ${result.elapsedMs} ms; the wait timed out without cancelling the task.`
    : `Background task ${result.task.id} reached ${result.task.state} after waiting ${result.elapsedMs} ms.`;
}
function formatBackgroundTaskLogsText(
  result: z.infer<typeof backgroundTaskLogsLookupResultSchema>,
): string {
  if (!result.logs) return "Background task not found.";
  const sections = [
    result.logs.stdout ? "stdout:\n" + result.logs.stdout : "",
    result.logs.stderr ? "stderr:\n" + result.logs.stderr : "",
  ].filter(Boolean);
  return sections.length > 0
    ? sections.join("\n\n")
    : "Background task logs are empty.";
}

export function registerWorkspaceTools(
  server: McpServer,
  executor: WorkspaceExecutor,
  options: RegisterWorkspaceToolsOptions = {},
): void {
  const meta = toolMeta(options);
  const include = options.includeTools;

  if (shouldInclude("get_operation_guide", include)) {
    server.registerTool(
      "get_operation_guide",
      {
        title: "Get operation guide",
        description:
          "Returns the step-by-step playbook for a recurring job: which typed tools to call, in which order and in which workspace. " +
          "Call it before a multi-step job (topic release, workspaces, source_control, background_tasks or browser) and after any refusal (topic refusals). " +
          "Without a topic it returns the index.",
        inputSchema: getOperationGuideInputSchema,
        outputSchema: operationGuideSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        const structuredContent = getOperationGuide(input.topic);
        return {
          content: [{ type: "text", text: `${structuredContent.title}: ${structuredContent.steps.length} step(s).` }],
          structuredContent,
        };
      },
    );
  }

  if (shouldInclude("list_workspaces", include)) {
    server.registerTool(
      "list_workspaces",
      {
        title: "List workspaces",
        description:
          "Lists enabled top-level workspaces authorized in the connected local agent. Use for initial MCP V3 workspace discovery " +
          "or to verify actual availability before claiming MCP access is unavailable. If tools are initially missing, rediscover MCP V3 through the host; " +
          "distinguish discovery failure from AGENT_UNAVAILABLE and workspace access errors. " +
          "workspaceKind distinguishes repository from aggregate; when an aggregate root is not already known, use list_workspace_roots next instead of recursive traversal.",
        inputSchema: z.object({}).strict(),
        outputSchema: listWorkspacesOutputSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (_input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) {
          return authError;
        }
        try {
          const workspaces = await withToolOperationContext(
            options.operationContextFactory,
            extra,
            QUICK_OPERATION_TIMEOUT_MS,
            (context) => executor.listWorkspaces(context),
          );
          const structuredContent = { workspaces: listWorkspacesResultSchema.parse(workspaces) };
          return {
            content: [{ type: "text", text: `Found ${structuredContent.workspaces.length} workspace(s).` }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("list_workspace_roots", include)) {
    server.registerTool(
      "list_workspace_roots",
      {
        title: "List workspace roots",
        description:
          "Lists immediate authorized first-level directories without recursive traversal. Use this only when workspaceKind=aggregate and a concrete root is not already known. " +
          "If the root is already known, skip this tool and pass that root directly to get_workspace_context, list_files, search_files, inspect_workspace_git or other root-aware tools. " +
          "After discovery, pass one returned root to the operation that needs it.",
        inputSchema: listWorkspaceRootsInputSchema,
        outputSchema: listWorkspaceRootsResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) {
          return authError;
        }
        try {
          const structuredContent = listWorkspaceRootsResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.listWorkspaceRoots(input, context),
            ),
          );
          return {
            content: [{ type: "text", text: `Found ${structuredContent.roots.length} workspace root(s).` }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }
  if (shouldInclude("list_files", include)) {
    server.registerTool(
      "list_files",
      {
        title: "List files",
        description:
          "Lists files within a workspace. Paths are relative to the workspace root (never prefix with the workspace id). " +
          "For aggregate workspaces, never call without a concrete root: if the root is unknown, call list_workspace_roots first; if it is already known, pass it directly. root=\".\" is equivalent to omitting root and is therefore not a concrete aggregate root. " +
          "glob is matched against the full logical path relative to the workspace root, not only the basename and not relative to the selected root; for example root=\"repo-a\" with glob=\"package.json\" does not match repo-a/package.json, while glob=\"repo-a/package.json\" or glob=\"**/package.json\" does. " +
          "Operational artifact directories (runtime, releases, .runtime-tools) are omitted from implicit discovery; request one explicitly with root when needed.",
        inputSchema: listFilesInputSchema,
        outputSchema: listFilesResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) {
          return authError;
        }
        try {
          const structuredContent = listFilesResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.listFiles(input, context),
            ),
          );
          return {
            content: [{ type: "text", text: `Found ${structuredContent.files.length} file(s).` }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("read_file", include)) {
    server.registerTool(
      "read_file",
      {
        title: "Read file",
        description:
          "Reads text content from a workspace file (UTF-8, Windows-1252/ANSI, Latin-1). path is relative to the workspace root.",
        inputSchema: readFileInputSchema,
        outputSchema: readFileResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) {
          return authError;
        }
        try {
          const structuredContent = readFileResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.readFile(input, context),
            ),
          );
          return {
            content: [{ type: "text", text: structuredContent.content }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("read_files", include)) {
    server.registerTool(
      "read_files",
      {
        title: "Read files",
        description:
          "Reads up to 20 text files or line ranges from one workspace in a single call. " +
          "Each item succeeds or fails independently; output order matches input order.",
        inputSchema: readFilesInputSchema,
        outputSchema: readFilesResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) {
          return authError;
        }
        try {
          const structuredContent = readFilesResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              async (context) => ({
                items: await Promise.all(
                  input.items.map(async (item) => {
                    try {
                      const result = readFileResultSchema.parse(
                        await executor.readFile(
                          { workspaceId: input.workspaceId, ...item },
                          context,
                        ),
                      );
                      return {
                        status: "ok" as const,
                        requestedPath: item.path,
                        result,
                      };
                    } catch (error) {
                      const appError =
                        error instanceof AppErrorClass ? error : asAppError(error);
                      return {
                        status: "error" as const,
                        requestedPath: item.path,
                        error: {
                          code: appError.code,
                          message: sanitizeOperationDiagnostic(appError.message),
                        },
                      };
                    }
                  }),
                ),
              }),
            ),
          );
          const succeeded = structuredContent.items.filter(
            (item) => item.status === "ok",
          ).length;
          return {
            content: [
              {
                type: "text",
                text: `Read ${succeeded}/${structuredContent.items.length} file item(s).`,
              },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("write_file", include)) {
    server.registerTool(
      "write_file",
      {
        title: "Write file",
        description:
          "Creates or updates a file inside the workspace. Use content for text, or sourcePath with expectedSourceSha256 for native byte copying. " +
          "For safe creation set expectedSha256 to null; for replacement supply the current destination hash and optionally a new backupPath. " +
          "Restore by copying the backup with both current hashes. All paths are workspace-relative and independently authorized. " +
          "Prefer this tool over shell copy and overwrite commands.",
        inputSchema: writeFileInputSchema,
        outputSchema: writeFileResultSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          openWorldHint: false,
          idempotentHint: true,
        },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) {
          return authError;
        }
        try {
          const structuredContent = writeFileResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.writeFile(input, context),
            ),
          );
          const action = structuredContent.created ? "Created" : "Updated";
          return {
            content: [
              {
                type: "text",
                text: `${action} ${structuredContent.path} (${structuredContent.sizeBytes} bytes).`,
              },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("patch_file", include)) {
    server.registerTool(
      "patch_file",
      {
        title: "Patch file",
        description:
          "Applies exact text replacements to an existing text file inside the workspace. " +
          "Requires expectedSha256 from a prior read_file result to prevent stale writes. " +
          "Each replacement also requires an expectedCount, and dryRun can validate the patch without writing.",
        inputSchema: patchFileInputSchema,
        outputSchema: patchFileResultSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: false,
          idempotentHint: true,
        },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) {
          return authError;
        }
        try {
          const structuredContent = patchFileResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.patchFile(input, context),
            ),
          );
          return {
            content: [
              {
                type: "text",
                text: structuredContent.dryRun
                  ? `Validated patch for ${structuredContent.path}; replacements=${structuredContent.replacementsApplied}; changed=${structuredContent.changed}.`
                  : `Patched ${structuredContent.path}; replacements=${structuredContent.replacementsApplied}; changed=${structuredContent.changed}.`,
              },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("delete_file", include)) {
    server.registerTool(
      "delete_file",
      {
        title: "Delete one file with SHA-256 precondition",
        description:
          "Deletes one existing regular workspace file after validating the exact SHA-256 from read_file. " +
          "Requires workspace write permission, denies blocked paths and symbolic links, never removes directories. " +
          "Use dryRun to validate without deleting. A missing file is not silently treated as success.",
        inputSchema: deleteFileInputSchema,
        outputSchema: deleteFileResultSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          openWorldHint: false,
          idempotentHint: false,
        },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = deleteFileResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.deleteFile(input, context),
            ),
          );
          return {
            content: [{
              type: "text",
              text: structuredContent.dryRun
                ? `Validated deletion for ${structuredContent.path}; SHA-256 unchanged.`
                : `Deleted ${structuredContent.path}.`,
            }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("patch_files", include)) {
    server.registerTool(
      "patch_files",
      {
        title: "Patch files",
        description:
          "Safely patches up to 8 existing text files in one MCP call. " +
          "Every item requires expectedSha256 and exact replacement counts. " +
          "All items are dry-run preflighted before the first write; if any preflight fails, no file is changed. " +
          "After a successful preflight, files are applied sequentially and processing stops on the first apply error.",
        inputSchema: patchFilesInputSchema,
        outputSchema: patchFilesResultSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: false,
          idempotentHint: true,
        },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsedInput = patchFilesInputSchema.parse(input);
          const structuredContent = patchFilesResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              async (context) => {
                const preflightItems = await Promise.all(
                  parsedInput.items.map(async (item) => {
                    try {
                      const result = patchFileResultSchema.parse(
                        await executor.patchFile(
                          patchFileInputSchema.parse({
                            workspaceId: parsedInput.workspaceId,
                            ...item,
                            dryRun: true,
                          }),
                          context,
                        ),
                      );
                      return patchFilesItemResultSchema.parse({
                        path: item.path,
                        status: "preflight_ok",
                        result,
                      });
                    } catch (error) {
                      const appError =
                        error instanceof AppErrorClass ? error : asAppError(error);
                      return patchFilesItemResultSchema.parse({
                        path: item.path,
                        status: "preflight_error",
                        error: {
                          code: appError.code,
                          message: sanitizeOperationDiagnostic(appError.message),
                        },
                      });
                    }
                  }),
                );

                if (preflightItems.some((item) => item.status === "preflight_error")) {
                  return {
                    workspaceId: parsedInput.workspaceId,
                    dryRun: parsedInput.dryRun,
                    preflightPassed: false,
                    completed: false,
                    partial: false,
                    appliedCount: 0,
                    items: preflightItems,
                  };
                }

                if (parsedInput.dryRun) {
                  return {
                    workspaceId: parsedInput.workspaceId,
                    dryRun: true,
                    preflightPassed: true,
                    completed: true,
                    partial: false,
                    appliedCount: 0,
                    items: preflightItems.map((item) => ({
                      ...item,
                      status: "validated" as const,
                    })),
                  };
                }

                const items: Array<z.infer<typeof patchFilesItemResultSchema>> = [];
                let appliedCount = 0;
                let stoppedAtPath: string | undefined;

                for (const item of parsedInput.items) {
                  if (stoppedAtPath !== undefined) {
                    items.push({
                      path: item.path,
                      status: "skipped_after_error",
                    });
                    continue;
                  }

                  try {
                    const result = patchFileResultSchema.parse(
                      await executor.patchFile(
                        patchFileInputSchema.parse({
                          workspaceId: parsedInput.workspaceId,
                          ...item,
                          dryRun: false,
                        }),
                        context,
                      ),
                    );
                    appliedCount += 1;
                    items.push({
                      path: item.path,
                      status: "applied",
                      result,
                    });
                  } catch (error) {
                    const appError =
                      error instanceof AppErrorClass ? error : asAppError(error);
                    stoppedAtPath = item.path;
                    items.push({
                      path: item.path,
                      status: "apply_error",
                      error: {
                        code: appError.code,
                        message: sanitizeOperationDiagnostic(appError.message),
                      },
                    });
                  }
                }

                return {
                  workspaceId: parsedInput.workspaceId,
                  dryRun: false,
                  preflightPassed: true,
                  completed: stoppedAtPath === undefined,
                  partial: stoppedAtPath !== undefined && appliedCount > 0,
                  appliedCount,
                  ...(stoppedAtPath === undefined ? {} : { stoppedAtPath }),
                  items,
                };
              },
            ),
          );

          return {
            content: [
              {
                type: "text",
                text: structuredContent.preflightPassed
                  ? structuredContent.completed
                    ? `Patch batch completed; applied=${structuredContent.appliedCount}; dryRun=${structuredContent.dryRun}.`
                    : `Patch batch stopped at ${structuredContent.stoppedAtPath ?? "unknown"}; applied=${structuredContent.appliedCount}; partial=${structuredContent.partial}.`
                  : "Patch batch preflight failed; no files were changed.",
              },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("inspect_workspace_batch", include)) {
    server.registerTool(
      "inspect_workspace_batch",
      {
        title: "Inspect workspace batch",
        description:
          "Runs up to 12 independent read-only workspace inspections in one MCP call. " +
          "Prefer this over multiple separate read-only calls when inputs are already known. " +
          "Supports roots/files/file reads/search/Git/context/background-task lookup/list/log/output, GitHub repository/commit-check/PR reads and release state. " +
          "Each item succeeds or fails independently; writes, shell commands, validations and waits are intentionally excluded.",
        inputSchema: inspectWorkspaceBatchInputSchema,
        outputSchema: inspectWorkspaceBatchResultSchema,
        annotations: { ...toolAnnotations, openWorldHint: true },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = inspectWorkspaceBatchResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              async (context) => ({
                items: await Promise.all(
                  input.items.map(async (item) => {
                    try {
                      switch (item.operation) {
                        case "list_workspace_roots":
                          return {
                            key: item.key,
                            operation: item.operation,
                            status: "ok" as const,
                            result: listWorkspaceRootsResultSchema.parse(
                              await executor.listWorkspaceRoots(
                                listWorkspaceRootsInputSchema.parse({
                                  workspaceId: input.workspaceId,
                                }),
                                context,
                              ),
                            ),
                          };
                        case "list_files":
                          return {
                            key: item.key,
                            operation: item.operation,
                            status: "ok" as const,
                            result: listFilesResultSchema.parse(
                              await executor.listFiles(
                                listFilesInputSchema.parse({
                                  workspaceId: input.workspaceId,
                                  root: item.root,
                                  glob: item.glob,
                                }),
                                context,
                              ),
                            ),
                          };
                        case "read_file":
                          return {
                            key: item.key,
                            operation: item.operation,
                            status: "ok" as const,
                            result: readFileResultSchema.parse(
                              await executor.readFile(
                                readFileInputSchema.parse({
                                  workspaceId: input.workspaceId,
                                  path: item.path,
                                  startLine: item.startLine,
                                  endLine: item.endLine,
                                }),
                                context,
                              ),
                            ),
                          };
                        case "search_files":
                          return {
                            key: item.key,
                            operation: item.operation,
                            status: "ok" as const,
                            result: searchFilesResultSchema.parse(
                              await executor.searchFiles(
                                searchFilesInputSchema.parse({
                                  workspaceId: input.workspaceId,
                                  query: item.query,
                                  root: item.root,
                                  glob: item.glob,
                                  caseSensitive: item.caseSensitive,
                                }),
                                context,
                              ),
                            ),
                          };
                        case "inspect_workspace_git":
                          return {
                            key: item.key,
                            operation: item.operation,
                            status: "ok" as const,
                            result: inspectGitResultSchema.parse(
                              await executor.inspectGit(
                                inspectGitInputSchema.parse({
                                  workspaceId: input.workspaceId,
                                  root: item.root,
                                  diffMode: item.diffMode,
                                  paths: item.paths,
                                  maxDiffBytes: item.maxDiffBytes,
                                }),
                                context,
                              ),
                            ),
                          };
                        case "get_workspace_context":
                          return {
                            key: item.key,
                            operation: item.operation,
                            status: "ok" as const,
                            result: getWorkspaceContextResultSchema.parse(
                              await executor.getWorkspaceContext(
                                getWorkspaceContextInputSchema.parse({
                                  workspaceId: input.workspaceId,
                                  root: item.root,
                                }),
                                context,
                              ),
                            ),
                          };
                        case "get_background_task":
                          return {
                            key: item.key,
                            operation: item.operation,
                            status: "ok" as const,
                            result: backgroundTaskResultSchema.parse(
                              await executor.getBackgroundTask(
                                getBackgroundTaskInputSchema.parse({
                                  workspaceId: input.workspaceId,
                                  id: item.taskId,
                                }),
                                context,
                              ),
                            ),
                          };
                        case "list_background_tasks":
                          return {
                            key: item.key,
                            operation: item.operation,
                            status: "ok" as const,
                            result: backgroundTaskListResultSchema.parse(
                              await executor.listBackgroundTasks(
                                listBackgroundTasksInputSchema.parse({
                                  workspaceId: input.workspaceId,
                                  state: item.state,
                                }),
                                context,
                              ),
                            ),
                          };
                        case "read_background_task_logs":
                          return {
                            key: item.key,
                            operation: item.operation,
                            status: "ok" as const,
                            result: backgroundTaskLogsLookupResultSchema.parse(
                              await executor.readBackgroundTaskLogs(
                                readBackgroundTaskLogsInputSchema.parse({
                                  workspaceId: input.workspaceId,
                                  id: item.taskId,
                                  maxBytes: item.maxBytes,
                                }),
                                context,
                              ),
                            ),
                          };
                        case "read_background_task_output":
                          return {
                            key: item.key,
                            operation: item.operation,
                            status: "ok" as const,
                            result: backgroundTaskOutputResultSchema.parse(
                              await executor.readBackgroundTaskOutput(
                                readBackgroundTaskOutputInputSchema.parse({
                                  workspaceId: input.workspaceId,
                                  id: item.taskId,
                                  stdoutOffset: item.stdoutOffset,
                                  stderrOffset: item.stderrOffset,
                                  maxBytes: item.maxBytes,
                                }),
                                context,
                              ),
                            ),
                          };
                        case "github_get_repository": {
                          const github = options.sourceControlExecutor;
                          if (!github) {
                            throw new AppErrorClass(
                              "CAPABILITY_UNSUPPORTED",
                              "GitHub read executor is unavailable.",
                            );
                          }
                          return {
                            key: item.key,
                            operation: item.operation,
                            status: "ok" as const,
                            result: githubRepositoryResultSchema.parse(
                              await github.getRepository(
                                githubGetRepositoryInputSchema.parse({
                                  workspaceId: input.workspaceId,
                                  owner: item.owner,
                                  repository: item.repository,
                                }),
                                context,
                              ),
                            ),
                          };
                        }
                        case "github_get_commit_checks": {
                          const github = options.sourceControlExecutor;
                          if (!github) {
                            throw new AppErrorClass(
                              "CAPABILITY_UNSUPPORTED",
                              "GitHub read executor is unavailable.",
                            );
                          }
                          return {
                            key: item.key,
                            operation: item.operation,
                            status: "ok" as const,
                            result: githubCommitChecksResultSchema.parse(
                              await github.getCommitChecks(
                                githubGetCommitChecksInputSchema.parse({
                                  workspaceId: input.workspaceId,
                                  owner: item.owner,
                                  repository: item.repository,
                                  commitSha: item.commitSha,
                                }),
                                context,
                              ),
                            ),
                          };
                        }
                        case "github_get_pull_request": {
                          const github = options.sourceControlExecutor;
                          if (!github) {
                            throw new AppErrorClass(
                              "CAPABILITY_UNSUPPORTED",
                              "GitHub read executor is unavailable.",
                            );
                          }
                          return {
                            key: item.key,
                            operation: item.operation,
                            status: "ok" as const,
                            result: githubPullRequestResultSchema.parse(
                              await github.getPullRequest(
                                githubGetPullRequestInputSchema.parse({
                                  workspaceId: input.workspaceId,
                                  owner: item.owner,
                                  repository: item.repository,
                                  pullNumber: item.pullNumber,
                                }),
                                context,
                              ),
                            ),
                          };
                        }
                        case "get_release_state":
                          return {
                            key: item.key,
                            operation: item.operation,
                            status: "ok" as const,
                            result: getReleaseStateResultSchema.parse(
                              await executor.getReleaseState(
                                getReleaseStateInputSchema.parse({
                                  workspaceId: input.workspaceId,
                                }),
                                context,
                              ),
                            ),
                          };
                      }
                    } catch (error) {
                      const appError =
                        error instanceof AppErrorClass ? error : asAppError(error);
                      return {
                        key: item.key,
                        operation: item.operation,
                        status: "error" as const,
                        error: {
                          code: appError.code,
                          message: sanitizeOperationDiagnostic(appError.message),
                        },
                      };
                    }
                  }),
                ),
              }),
            ),
          );
          const ok = structuredContent.items.filter(
            (item) => item.status === "ok",
          ).length;
          return {
            content: [
              {
                type: "text",
                text: `Completed ${ok}/${structuredContent.items.length} read-only inspection(s).`,
              },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("get_release_state", include)) {
    server.registerTool(
      "get_release_state",
      {
        title: "Get release state",
        description:
          "Reads the local MCP Access Stack execution-node lifecycle state and reports whether the active release contains the signed typed-release bootstraps. " +
          "nextStep names the tool for the next lifecycle phase; get_operation_guide topic=release has the full order.",
        inputSchema: getReleaseStateInputSchema,
        outputSchema: getReleaseStateResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const state = getReleaseStateResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.getReleaseState(input, context),
            ),
          );
          const structuredContent = { ...state, nextStep: describeReleaseNextStep(state) };
          return {
            content: [{ type: "text", text: `Active release: ${structuredContent.state.active?.releaseId ?? "none"}; candidate: ${structuredContent.state.candidate?.releaseId ?? "none"}. Next: ${structuredContent.nextStep.summary}` }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("release_orchestrator",include)) {
    server.registerTool("release_orchestrator",{
      title:"Release lifecycle orchestrator",
      description:"Single typed release facade for local-state inspection and an Oracle run advance. "
        +"Oracle advance requires a separately enrolled authenticated control host, trusted workspace, owner policy, "
        +"exact SHA/sequence and a durable operationId. No user-supplied endpoints, tokens or shell commands. "
        +"Uncertain results must be reconciled read-only, never re-dispatched.",
      inputSchema:releaseOrchestratorPublishedInputSchema,
      outputSchema:releaseOrchestratorPublishedOutputSchema,
      annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:true,idempotentHint:true},
      _meta:meta,
    },async(input,extra)=>{
      const authError=validateAuthentication(options,extra.authInfo);
      if(authError)return authError;
      try {
        const parsed=releaseOrchestratorInputSchema.parse(input);
        const result=await withToolOperationContext(options.operationContextFactory,extra,
          MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,async context=>
            parsed.action==="get_local_state"
              ? {action:"get_local_state" as const,result:await executor.getReleaseState(
                {workspaceId:parsed.workspaceId},context)}
              : {action:"advance_oracle" as const,result:await executor.oracleReleaseAdvance(
                oracleReleaseAdvanceInputSchema.parse({workspaceId:parsed.workspaceId,
                  runId:parsed.runId,operationId:parsed.operationId,
                  expectedSourceSha:parsed.expectedSourceSha,expectedLastSeq:parsed.expectedLastSeq}),context)});
        const structuredContent=releaseOrchestratorResultSchema.parse(result);
        return {content:[{type:"text",
          text:parsed.action==="get_local_state"
            ? "Release lifecycle state read."
            : structuredContent.action==="advance_oracle" && structuredContent.result.status==="observed"
              ? "Oracle release-control observation recorded; not proof of production deployment."
              : "Oracle release operation outcome unknown; reconcile the same operation without retrying POST."
        }],structuredContent};
      } catch(error){return toolError(error);}
    });
  }

  for (const name of ["mcp_fluxo", "mcp_update"] as const) {
    if (!shouldInclude(name, include)) continue;
    const generic = name === "mcp_fluxo";
    server.registerTool<typeof mcpFluxoResultSchema | typeof mcpUpdateResultSchema, typeof mcpFluxoInputSchema | typeof mcpUpdatePublishedInputSchema>(name, {
      title: generic ? "MCP Fluxo" : "MCP update (compatibility)",
      description: generic
        ? "Single Fluxo card for every MCP V3 job. Call action=open once per conversation (title and steps optional), or action=show with planId to recover it. Use browser_progress_update to update the existing card without remounting. Native tools contribute observed progress, including correlated runtime outcomes. For an authorized MCP release only, set operation=update_mcp, workspaceId=mcp-access-stack and action=start with exact expectedMainSha; read, confirm and resume use the same updateId and the native release ledger. Never start a second release to recover an uncertain outcome. The Edge handles plan actions; release permissions and confirmations remain unchanged. After a catalog-changing release, refresh the ChatGPT MCP connection and verify actual tool discovery; an unchanged catalog does not require a refresh for that release."
        : "Compatibility entry for MCP releases during catalog migration. Prefer mcp_fluxo operation=update_mcp. Retains the exact native release contract and ledger.",
      inputSchema: generic ? mcpFluxoInputSchema : mcpUpdatePublishedInputSchema,
      outputSchema: generic ? mcpFluxoResultSchema : mcpUpdateResultSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: { ...meta, ui: { resourceUri: PROGRESS_CARD_URI }, "openai/outputTemplate": PROGRESS_CARD_URI,
        "openai/toolInvocation/invoking": generic ? "Abrindo Fluxo" : "Atualizando o MCP", "openai/toolInvocation/invoked": generic ? "Fluxo" : "Atualização do MCP" },
    }, async (input: z.infer<typeof mcpFluxoInputSchema> | z.infer<typeof mcpUpdatePublishedInputSchema>, extra: Parameters<ToolCallback<typeof mcpFluxoInputSchema>>[1]): Promise<CallToolResult> => {
      const authError = validateAuthentication(options, extra.authInfo);
      if (authError) return authError;
      try {
        const { operation, ...releaseInput } = input as Record<string, unknown>;
        if (generic && operation !== "update_mcp") throw new AppErrorClass("CAPABILITY_UNSUPPORTED", "Plan actions are handled by the Edge.");
        const parsed = mcpUpdateInputSchema.parse(generic ? releaseInput : input);
        const structuredContent = mcpUpdateResultSchema.parse(await withToolOperationContext(
          options.operationContextFactory, extra, QUICK_OPERATION_TIMEOUT_MS,
          (context) => executor.mcpUpdate(parsed, context)));
        const update = structuredContent.update;
        // Each answer names the exact next call, so the agent never has to look for it.
        const next = (action: string, extra: Record<string, string> = {}) => update === null ? "" :
          ` Next: ${name} ${JSON.stringify({ ...(generic ? { operation: "update_mcp" } : {}), action, workspaceId: "mcp-access-stack", updateId: update.updateId, ...extra })}.`;
        const text = update === null ? "No MCP update yet."
          : update.status === "running" ? `MCP update ${update.updateId} is running (${update.step}). Reconcile the same updateId until terminal. Notifications are best-effort; automatic chat resumption is not guaranteed.${next("read")}`
            : update.status === "succeeded" ? `MCP update ${update.updateId} succeeded (${update.tag ?? "no tag"}). ${update.skipped.includes("edge_stage") && update.skipped.includes("edge_activate")
              ? "Catalog unchanged; no refresh is required for this update."
              : "Catalog changed. Refresh the ChatGPT MCP connection and verify the actual tools and schemas; server readiness alone does not prove client refresh."}`
              : update.status === "needs_confirmation" ? `MCP update ${update.updateId} waits for confirmation at ${update.step}; show the reasons to the user and, once they approve,${next("confirm", { confirmationId: update.confirmation?.confirmationId ?? "" }).slice(0, -1)}.`
                : `MCP update ${update.updateId} stopped at ${update.step}: ${update.error?.code}: ${update.error?.message}. Find and fix the cause yourself, then resume.${next("resume")}`;
        return { content: [{ type: "text", text }], structuredContent };
      } catch (error) { return toolError(error); }
    });
  }

  if (shouldInclude("prepare_release", include)) {
    server.registerTool(
      "prepare_release",
      {
        title: "Prepare release",
        description:
          "Prepares one exact signed GitHub release tag as the local execution-node candidate using the updater bootstrap embedded in the active release. The caller cannot provide a shell command, repository override, token, URL or filesystem path. " +
          "This is the only supported way to stage a candidate (never run the updater through a shell); follow the returned task with wait_background_task. See get_operation_guide topic=release.",
        inputSchema: prepareReleaseInputSchema,
        outputSchema: prepareReleaseResultSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: true,
          idempotentHint: true,
        },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = prepareReleaseResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.prepareRelease(input, context),
            ),
          );
          return {
            content: [{ type: "text", text: structuredContent.status === "confirmation_required" ? "Release preparation requires confirmation." : `Release preparation started as background task ${structuredContent.task.id}.` }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("promote_release", include)) {
    server.registerTool(
      "promote_release",
      {
        title: "Promote release",
        description:
          "Starts the signed detached cutover for the exact staged candidate release using only persisted local production configuration. The caller cannot provide shell commands, credentials, URLs or filesystem paths. " +
          "This is the only supported cutover route and needs the user's explicit go-ahead; afterwards read get_release_state until the candidate is empty. See get_operation_guide topic=release.",
        inputSchema: promoteReleaseInputSchema,
        outputSchema: promoteReleaseResultSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          openWorldHint: true,
          idempotentHint: false,
        },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = promoteReleaseResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
              (context) => executor.promoteRelease(input, context),
            ),
          );
          return {
            content: [{ type: "text", text: structuredContent.status === "confirmation_required" ? "Release promotion requires confirmation." : `Release cutover started with request ${structuredContent.requestId}.` }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("archive_release_candidate", include)) {
    server.registerTool("archive_release_candidate", {
      title: "Archive failed Oracle release candidate",
      description: "Owner-only administrative operation. Requires explicit owner authorization for the exact candidate, manifest digest, lifecycle state SHA and terminal failed cutover request. Releases the candidate slot without deleting packages, changing active/previous, promoting a contract or transferring write authority. Reuse the same operationId and all arguments after an uncertain result. Never archives a running or unreconciled promotion.",
      inputSchema: archiveReleaseCandidateInputSchema,
      outputSchema: archiveReleaseCandidateResultSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      _meta: meta,
    }, async (input, extra) => {
      const authError = validateAuthentication(options, extra.authInfo);
      if (authError) return authError;
      try {
        if (!options.authenticatedOwner) throw new AppErrorClass("PERMISSION_DENIED", "Authenticated owner is required to archive a release candidate.");
        if (!executor.archiveReleaseCandidate) throw new AppErrorClass("CAPABILITY_UNSUPPORTED", "Release candidate archive is unavailable.");
        const parsed = archiveReleaseCandidateInputSchema.parse(input);
        const structuredContent = archiveReleaseCandidateResultSchema.parse(
          await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
            context => executor.archiveReleaseCandidate!(parsed, context)));
        return { content: [{ type: "text", text: "Oracle candidate archive: " + structuredContent.status }], structuredContent };
      } catch (error) { return toolError(error); }
    });
  }

  if (shouldInclude("prune_releases", include)) {
    server.registerTool(
      "prune_releases",
      {
        title: "Prune obsolete Oracle release artifacts",
        description:
          "Plans or performs a bounded deletion of explicit generated release or staging directories. " +
          "Requires operationId, dry-run plan lifecycle SHA, active/previous/candidate protections, process and task checks. " +
          "Never accepts arbitrary paths or shell commands. Execution is destructive and leaves an unreconciled lock if interrupted.",
        inputSchema: pruneReleasesInputSchema,
        outputSchema: pruneReleasesResultSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: true },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = pruneReleasesResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
              (context) => executor.pruneReleases(input, context),
            ),
          );
          return {
            content: [{ type: "text", text: structuredContent.status === "planned"
              ? "Prune plan validated without filesystem mutation."
              : "Requested obsolete release artifacts removed and receipt persisted." }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("oracle_list_instances", include)) {
    server.registerTool(
      "oracle_list_instances",
      {
        title: "List Oracle Cloud instances",
        description:
          "Read-only OCI instance inventory from the MCP V3 Oracle Linux execution node, without a PC or Oracle console login. " +
          "Uses the node's instance principal (never a user API key). Current-compartment scope is bounded to its region; " +
          "accessible-tenancy scope requires IAM access to region subscriptions and compartments. " +
          "Permission and identity failures are explicit; cannot start, stop or resize VMs.",
        inputSchema: oracleListInstancesInputSchema,
        outputSchema: oracleListInstancesResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = oracleListInstancesResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
              (context) => executor.oracleListInstances(input, context),
            ),
          );
          return {
            content: [{ type: "text", text: structuredContent.status === "ready"
              ? `OCI read completed for ${structuredContent.scope}: ${structuredContent.instances.length} instance(s).`
              : `OCI inventory unavailable: ${structuredContent.diagnostic ?? "unknown"}.` }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("oracle_disk_audit", include)) {
    server.registerTool(
      "oracle_disk_audit",
      {
        title: "Audit Oracle host disk with scoped administrator access",
        description: "Read-only, root-owned disk audit of fixed Oracle Linux paths via a dedicated sudoers permission. " +
          "Accepts only a fixed group, offset and bounded page size. No arbitrary commands, file contents, mutations or shell elevation. " +
          "Returns explicit unavailable/permission_required statuses if host policy is not installed.",
        inputSchema: oracleDiskAuditInputSchema,
        outputSchema: oracleDiskAuditResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = oracleDiskAuditResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory, extra,
              MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
              (context) => executor.oracleDiskAudit(input, context),
            ),
          );
          return {
            content: [{ type: "text", text: structuredContent.status === "ready"
              ? `Disk page ${structuredContent.group} at ${structuredContent.start}: ${structuredContent.targets.length} measured target(s) or explicit errors.`
              : `Disk audit unavailable: ${structuredContent.diagnostic ?? "unknown"}.` }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("oracle_disk_audit_provision", include)) {
    server.registerTool(
      "oracle_disk_audit_provision",
      {
        title: "Provision the fixed Oracle disk auditor through a trusted host-root bootstrap",
        description: "Inspect root bootstrap and audit installation, or install only the pinned disk-audit module after an independently provisioned root-owned bootstrap. " +
          "Fixed paths, fixed source SHA-256, no arbitrary commands, no shell elevation and no claim of root privileges before bootstrap.",
        inputSchema: oracleDiskAuditProvisionInputSchema,
        outputSchema: oracleDiskAuditProvisionResultSchema,
        annotations: {
          readOnlyHint: false, destructiveHint: false,
          idempotentHint: true, openWorldHint: false,
        },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = oracleDiskAuditProvisionResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
              (context) => executor.oracleDiskAuditProvision(input, context),
            ),
          );
          return {
            content: [{ type: "text", text: `Oracle disk provision: ${structuredContent.status}.` }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("oracle_credential_service_provision", include)) {
    server.registerTool("oracle_credential_service_provision", {
      title: "Provision the fixed isolated Oracle qualification service",
      description: "Inspect, install or start only the pre-enrolled synthetic credential qualification service. Requires independently enrolled root-owned socket, fixed helper and verified protected release. The MCP process never elevates itself. No secret input, arbitrary paths, commands, restart, privilege bootstrap or provider access. Install and start require the pinned unit SHA and operationId.",
      inputSchema: z.strictObject({
        workspaceId: z.literal("mcp-access-stack"),
        action: z.enum(["inspect", "install", "start"]),
        operationId: z.uuid().optional(),
        expectedUnitSha256: credentialServiceProvisionInputSchema.options[1].shape.expectedUnitSha256.optional(),
      }),
      outputSchema: credentialServiceProvisionResultSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: meta,
    }, async (input, extra) => {
      const authError = validateAuthentication(options, extra.authInfo);
      if (authError) return authError;
      try {
        if (!options.authenticatedOwner) throw new AppErrorClass("PERMISSION_DENIED", "Authenticated owner is required for Oracle credential service provisioning.");
        if (!executor.credentialServiceProvision) throw new AppErrorClass("CAPABILITY_UNSUPPORTED", "Credential service provision is unavailable.");
        const structuredContent = credentialServiceProvisionResultSchema.parse(
          await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
            context => executor.credentialServiceProvision!(credentialServiceProvisionInputSchema.parse(input), context)));
        return { content: [{ type: "text", text: "Credential qualification service: " + structuredContent.status }], structuredContent };
      } catch (error) { return toolError(error); }
    });
  }

  if (shouldInclude("oracle_admin", include)) {
    server.registerTool("oracle_admin", {
      title: "Execute an enrolled fixed Oracle administrative operation",
      description: "Owner-only OCI Run Command via an independently enrolled, isolated issuer identity. Initial operation ensure_swap_4g targets only the auxiliary VM. Inspect first with operationId: issuer_read_ready proves only enrolled OCI read access, not command creation or target sudo. Submit once after independent host enrollment, then status with the identical binding; uncertain outcomes never permit resubmission. No arbitrary commands, host IDs, paths, credentials or privilege enrollment.",
      inputSchema: oracleAdminInputSchema,
      outputSchema: oracleAdminResultSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      _meta: meta,
    }, async (input, extra) => {
      const authError = validateAuthentication(options, extra.authInfo);
      if (authError) return authError;
      try {
        if (!options.authenticatedOwner) throw new AppErrorClass("PERMISSION_DENIED", "Authenticated owner is required for Oracle administration.");
        if (!executor.oracleAdmin) throw new AppErrorClass("CAPABILITY_UNSUPPORTED", "Oracle administration is unavailable.");
        const parsed = oracleAdminInputSchema.parse(input);
        const structuredContent = oracleAdminResultSchema.parse(
          await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
            context => executor.oracleAdmin!(parsed, context)));
        return { content: [{ type: "text", text: "Oracle administration: " + structuredContent.status }], structuredContent };
      } catch (error) { return toolError(error); }
    });
  }

  if (shouldInclude("remote_host_enrollment", include)) {
    server.registerTool("remote_host_enrollment", {
      title: "Enroll the fixed Oracle inventory channel from the owner companion",
      description: "Owner-only independent Windows companion enrollment with fixed pinned artifacts and owner SSH identity. Inventory preserves its operation ID; auxiliary swap grant uses original ID f66b469e-efcc-4c7b-831a-7c1975c711f3 after OCI reconciliation. Credential actions inspect_credentials, authorize_credentials, bootstrap_credentials, status_credentials, diagnose_credentials, provision_credentials, status_credential_key and activate_credentials bind one primary-host synthetic qualification operation. diagnose_credentials is owner-consented read-only host preflight, returning fixed diagnostic codes without reading key contents; a pass does not establish systemd sandbox readiness or resolve a historical failure. The fixed Node ownership repair uses separate local consent via authorize_node_repair_credentials, one repair_node_credentials dispatch, and read-only status_node_repair_credentials with the same original credential operation ID. It verifies the official pinned distribution and exact existing tree, atomically exchanges it, and retains the old tree. Do not repeat an uncertain repair. Root generates the HMAC, Edge receives only an encrypted enrollment receipt through the authenticated companion, and activation requires a signed service probe. Install/start via oracle_credential_service_provision after key provisioning. For a private Oracle Git receipt rehearsal, inspect_receipt_rehearsal_approval checks the protected approval for the exact owner, repository and registered Oracle materialization. authorize_receipt_rehearsal requests separate Windows consent and publishes a 30-minute approval for that operation. Inspect the same ID after uncertainty. The approval neither invokes the rehearsal nor changes production write authority. For individual pending Git receipts, authorize_receipt_reconciliation obtains separate Windows consent and issues a purpose-bound 30-minute approval for that exact scope. inspect_receipt_reconciliation reads sanitized snapshot-bound evidence as the unprivileged Oracle runtime user and verifies each pending receipt remains blocked in a restored private staging copy. Missing exact terminal evidence stays unknown. replayProtection describes only the staged snapshot; an inspected report does not authorize replay, reconciliation writes, writer transfer or migration. Runtime maintenance: inspect_runtime_maintenance_approval and authorize_runtime_maintenance require the same canonical owner/repository/materialization and exact maintenancePlan. The Windows consent displays both commits, artifact digest, plan digest, expiry and channel-pause choice. Approval stages the package and inscribes the plan, never submits maintenance or stops services. Reconcile by inspecting the same exact plan and operation ID. Never supply secrets, keys, arbitrary commands, paths or targets; never redispatch uncertain mutations.",
      inputSchema: remoteHostEnrollmentInputSchema,
      outputSchema: remoteHostEnrollmentResultSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      _meta: meta,
    }, async (input, extra) => {
      const authError = validateAuthentication(options, extra.authInfo);
      if (authError) return authError;
      try {
        if (!options.authenticatedOwner) throw new AppErrorClass("PERMISSION_DENIED", "Authenticated owner is required for host enrollment.");
        if (!executor.remoteHostEnrollment) throw new AppErrorClass("CAPABILITY_UNSUPPORTED", "Host enrollment is unavailable.");
        const parsed = remoteHostEnrollmentInputSchema.parse(input);
        const structuredContent = remoteHostEnrollmentResultSchema.parse(
          await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
            context => executor.remoteHostEnrollment!(parsed, context)));
        return { content: [{ type: "text", text: "Remote host enrollment: " + structuredContent.status }], structuredContent };
      } catch (error) { return toolError(error); }
    });
  }

  if (shouldInclude("remote_host_admin", include)) {
    server.registerTool("remote_host_admin", {
      title: "Inspect or administer an independently enrolled remote host",
      description: "Owner-only independently enrolled host channel. Inventory works on either host and ensure_swap_4g only on auxiliary. On primary, maintain_oracle_runtime prepares a root-approved package after pausing the read API and verifying a snapshot. Inspect returns the exact approved plan; submit requires explicit maintenance authorization and the inspected planSha256. Reconcile the same operationId and planSha256 with status until terminal. Preparation leaves both Update Control units stopped. Use the existing independently authorized service start for activation.",
      inputSchema: z.strictObject({
        workspaceId: z.literal("mcp-access-stack"),
        target: z.enum(["primary", "auxiliary"]),
        operation: z.enum(["inventory", "ensure_swap_4g", "maintain_oracle_runtime"]),
        action: z.enum(["inspect", "submit", "status"]),
        operationId: remoteHostAdminInputSchema.options[0].shape.operationId,
        planSha256: remoteHostAdminInputSchema.options[2].shape.planSha256.describe("Required for maintenance submit and status. Use the digest returned by inspect."),
      }),
      outputSchema: remoteHostAdminResultSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      _meta: meta,
    }, async (input, extra) => {
      const authError = validateAuthentication(options, extra.authInfo);
      if (authError) return authError;
      try {
        if (!options.authenticatedOwner) throw new AppErrorClass("PERMISSION_DENIED", "Authenticated owner is required for remote host administration.");
        if (!executor.remoteHostAdmin) throw new AppErrorClass("CAPABILITY_UNSUPPORTED", "Remote host administration is unavailable.");
        const parsed = remoteHostAdminInputSchema.parse(input);
        const structuredContent = remoteHostAdminResultSchema.parse(
          await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
            context => executor.remoteHostAdmin!(parsed, context)));
        return { content: [{ type: "text", text: "Remote host administration: " + structuredContent.status +
          (structuredContent.diagnostic ? " (" + structuredContent.diagnostic + ")" : "") }], structuredContent };
      } catch (error) { return toolError(error); }
    });
  }

  if (shouldInclude("workspace_install_dependencies", include)) {
    server.registerTool("workspace_install_dependencies", {
      title: "Resolve or install isolated workspace npm dependencies",
      description: "Linux trusted-workspace only; requires an exact dependencyInstallRoots policy opt-in, private isolated manifest with exact versions, and SHA-256 CAS. Resolve creates only a new lock; install requires the exact lock and absent node_modules. Uses fixed public npm registry, disables scripts and non-registry dependencies, never overwrites existing dependencies. Starts one persisted task with the caller's operationId; reconcile the same ID with wait_background_task. No arbitrary commands or package arguments.",
      inputSchema: workspaceDependencyInstallInputSchema,
      outputSchema: startBackgroundTaskMcpResultSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      _meta: meta,
    }, async (input, extra) => {
      const authError = validateAuthentication(options, extra.authInfo);
      if (authError) return authError;
      try {
        if (!executor.workspaceInstallDependencies) throw new AppErrorClass("CAPABILITY_UNSUPPORTED", "Typed dependency installation is unavailable.");
        const structuredContent = startBackgroundTaskResultSchema.parse(
          await withToolOperationContext(options.operationContextFactory, extra, QUICK_OPERATION_TIMEOUT_MS,
            (context) => executor.workspaceInstallDependencies!(workspaceDependencyInstallInputSchema.parse(input), context)));
        return { content: [{ type: "text", text: "Bounded dependency task accepted; reconcile its task ID." }], structuredContent };
      } catch (error) { return toolError(error); }
    });
  }

  if (shouldInclude("oracle_apt_maintenance", include)) {
    server.registerTool(
      "oracle_apt_maintenance",
      {
        title: "Plan or execute bounded Oracle APT maintenance",
        description: "Oracle-only fixed-scope maintenance: plan repair of missing matching Oracle kernel modules or installation of three fixed Chromium libraries; apply only the exact observed plan SHA and a UUID operation ID, then read status with the same ID. Requires an independently installed root-owned helper. Rejects arbitrary commands, packages, removals and upgrade plans; no reboot or automatic retry.",
        inputSchema: oracleAptMaintenanceInputSchema,
        outputSchema: oracleAptMaintenanceResultSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = oracleAptMaintenanceResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
              (context) => executor.oracleAptMaintenance(input, context),
            ),
          );
          return { content: [{ type: "text", text: `Oracle APT maintenance: ${structuredContent.status}.` }], structuredContent };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("service_get_status", include)) {
    server.registerTool(
      "service_get_status",
      {
        title: "Get managed Linux service status",
        description:
          "Reads bounded status for one allowlisted MCP V3 Linux service. An optional two-hour diagnostic window inspects only sanitized journal event categories and fixed Polkit metadata; unavailable permissions are explicit, never bypassed. " +
          "Only mcp-v3-oracle-read-api.service and mcp-v3-update-control-oracle-channel.service are accepted; arbitrary unit names or shell commands are impossible.",
        inputSchema: serviceGetStatusInputSchema,
        outputSchema: managedServiceSnapshotSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = managedServiceSnapshotSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.serviceGetStatus(input, context),
            ),
          );
          return {
            content: [{
              type: "text",
              text: `${structuredContent.serviceName}: ${structuredContent.activeState}/${structuredContent.subState}; enabled=${structuredContent.unitFileState}; pid=${structuredContent.mainPid}.`,
            }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("service_start", include)) {
    server.registerTool(
      "service_start",
      {
        title: "Start managed Linux service",
        description:
          "Starts one allowlisted MCP V3 Linux service through a fixed privileged systemctl path. " +
          "Requires an explicit operationId and exact expected inactive/enabled state; it cannot stop, restart, reload, enable, disable, target arbitrary units, or execute shell text. " +
          "If the outcome is uncertain, reconcile with service_get_status before any retry.",
        inputSchema: serviceStartInputSchema,
        outputSchema: serviceStartResultSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: false,
          idempotentHint: false,
        },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = serviceStartResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.serviceStart(input, context),
            ),
          );
          return {
            content: [{
              type: "text",
              text: `Started ${structuredContent.serviceName}; operationId=${structuredContent.operationId}; state=${structuredContent.after.activeState}/${structuredContent.after.subState}; pid=${structuredContent.after.mainPid}.`,
            }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("run_workspace_validation", include)) {
    server.registerTool(
      "run_workspace_validation",
      {
        title: "Run workspace validation",
        description:
          "Runs a predefined, read-only validation in an authorized workspace. " +
          "Available validations are diff-check, legacy-format, legacy-compat and secret-scan. " +
          "The validation name selects a fixed implementation; arbitrary commands are not accepted.",
        inputSchema: runWorkspaceValidationInputSchema,
        outputSchema: runWorkspaceValidationResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) {
          return authError;
        }
        try {
          const structuredContent = runWorkspaceValidationResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              input.timeoutMs,
              (context) => executor.runValidation(input, context),
            ),
          );
          const summary = [
            structuredContent.validation,
            structuredContent.executed ? "executed" : "not executed",
            structuredContent.passed ? "passed" : "failed",
            `findings=${structuredContent.findingsCount}`,
          ].join("; ");
          return {
            content: [{ type: "text", text: summary }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("run_workspace_validations", include)) {
    server.registerTool(
      "run_workspace_validations",
      {
        title: "Run workspace validations",
        description:
          "Runs up to four distinct predefined read-only workspace validations sequentially in one MCP call. " +
          "The suite shares root/scope/paths/maxFindings/timeoutMs across validations. " +
          "Results are reported per validation; stopOnFailure can skip remaining validations after the first failed result or execution error. " +
          "Arbitrary commands are not accepted.",
        inputSchema: runWorkspaceValidationsInputSchema,
        outputSchema: runWorkspaceValidationsResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsedInput = runWorkspaceValidationsInputSchema.parse(input);
          const suiteTimeoutMs = Math.min(
            MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
            parsedInput.timeoutMs * parsedInput.validations.length,
          );
          const structuredContent = runWorkspaceValidationsResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              suiteTimeoutMs,
              async (context) => {
                const items: Array<
                  z.infer<typeof runWorkspaceValidationsItemResultSchema>
                > = [];
                let stopped = false;

                for (const validation of parsedInput.validations) {
                  if (stopped) {
                    items.push({
                      validation,
                      status: "skipped_after_failure",
                    });
                    continue;
                  }

                  try {
                    const result = runWorkspaceValidationResultSchema.parse(
                      await executor.runValidation(
                        runWorkspaceValidationInputSchema.parse({
                          workspaceId: parsedInput.workspaceId,
                          root: parsedInput.root,
                          validation,
                          scope: parsedInput.scope,
                          paths: parsedInput.paths,
                          maxFindings: parsedInput.maxFindings,
                          timeoutMs: parsedInput.timeoutMs,
                        }),
                        context,
                      ),
                    );
                    const status = result.passed ? "passed" : "failed";
                    items.push({ validation, status, result });
                    if (!result.passed && parsedInput.stopOnFailure) {
                      stopped = true;
                    }
                  } catch (error) {
                    const appError =
                      error instanceof AppErrorClass ? error : asAppError(error);
                    items.push({
                      validation,
                      status: "error",
                      error: {
                        code: appError.code,
                        message: sanitizeOperationDiagnostic(appError.message),
                      },
                    });
                    if (parsedInput.stopOnFailure) {
                      stopped = true;
                    }
                  }
                }

                const skippedCount = items.filter(
                  (item) => item.status === "skipped_after_failure",
                ).length;
                return {
                  workspaceId: parsedInput.workspaceId,
                  root: parsedInput.root,
                  scope: parsedInput.scope,
                  stopOnFailure: parsedInput.stopOnFailure,
                  completed: skippedCount === 0,
                  passed: items.every((item) => item.status === "passed"),
                  attemptedCount: items.length - skippedCount,
                  skippedCount,
                  items,
                };
              },
            ),
          );

          const passedCount = structuredContent.items.filter(
            (item) => item.status === "passed",
          ).length;
          return {
            content: [
              {
                type: "text",
                text:
                  `Validation suite: passed=${passedCount}/${structuredContent.items.length}; attempted=${structuredContent.attemptedCount}; skipped=${structuredContent.skippedCount}.`,
              },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("run_command", include)) {
    const registeredTool = server.registerTool(
      "run_command",
      {
        title: "Run command",
        description:
          "Preferred general command runner. Executes one explicit command in an allowed shell with the workspace root as the default working directory. " +
          "Use it for PowerShell, pwsh, cmd, wsl or git-bash when the caller needs to choose the shell explicitly. " +
          "Commands classified as potentially destructive return confirmation_required before execution. " +
          "Set elevated=true only when Windows administrator rights are required; elevated commands always require bound confirmation and stay foreground. " +
          "Non-elevated commands with timeoutMs above 60000 are started as persisted background tasks instead of holding the MCP request open. " +
          "For stack operations (releases, cutover, Git and GitHub flows) use the typed tools listed by get_operation_guide instead of shell commands.",
        inputSchema: runCommandTransportInputSchema,
        outputSchema: runCommandMcpResultSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          openWorldHint: false,
          idempotentHint: false,
        },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) {
          return authError;
        }
        try {
          const parsedInput = runCommandInputSchema.parse(normalizeRunCommandToolInput(input));
          const structuredContent = runCommandResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              parsedInput.timeoutMs,
              (context) => executeCommand(executor, parsedInput, context),
            ),
          );
          return {
            content: [{ type: "text", text: formatCommandText(structuredContent) }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
    setMcpPublishedInputSchema(registeredTool, runCommandToolInputSchema);
  }

  if (shouldInclude("start_background_task", include)) {
    server.registerTool(
      "start_background_task",
      {
        title: "Start background task",
        description:
          "Starts a long-running command in an authorized workspace. Risky commands require a bound one-shot confirmation before any task is created. " +
          "Set interactive=true only when persistent stdin is required; interactive start always requires explicit confirmation and can then be controlled with write_background_task_stdin. " +
          "Active duplicate commands are deduplicated.",
        inputSchema: startBackgroundTaskInputSchema,
        outputSchema: startBackgroundTaskMcpResultSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          openWorldHint: false,
          idempotentHint: false,
        },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = startBackgroundTaskResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.startBackgroundTask(input, context),
            ),
          );
          return {
            content: [
              { type: "text", text: formatBackgroundTaskStartText(structuredContent) },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("get_background_task", include)) {
    server.registerTool(
      "get_background_task",
      {
        title: "Get background task",
        description: "Returns the persisted state and result of one background task.",
        inputSchema: getBackgroundTaskInputSchema,
        outputSchema: backgroundTaskResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = backgroundTaskResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.getBackgroundTask(input, context),
            ),
          );
          return {
            content: [
              { type: "text", text: formatBackgroundTaskText(structuredContent, "Found") },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("get_background_tasks", include)) {
    server.registerTool(
      "get_background_tasks",
      {
        title: "Get background tasks",
        description:
          "Returns persisted state for up to 20 background task IDs in one call. " +
          "Output order matches input order; missing or inaccessible IDs return task=null.",
        inputSchema: getBackgroundTasksInputSchema,
        outputSchema: backgroundTasksResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = backgroundTasksResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              async (context) => ({
                items: await Promise.all(
                  input.ids.map(async (id) => {
                    const result = backgroundTaskResultSchema.parse(
                      await executor.getBackgroundTask(
                        { workspaceId: input.workspaceId, id },
                        context,
                      ),
                    );
                    return { id, task: result.task };
                  }),
                ),
              }),
            ),
          );
          const found = structuredContent.items.filter(
            (item) => item.task !== null,
          ).length;
          return {
            content: [
              {
                type: "text",
                text: `Found ${found}/${structuredContent.items.length} background task(s).`,
              },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("wait_background_task", include)) {
    server.registerTool(
      "wait_background_task",
      {
        title: "Wait for background task",
        description:
          "Short-polls one persisted background task for at most 30 seconds. A wait timeout stops waiting only and never cancels the task. For longer work, use get_background_task or get_background_tasks between polls. Returns the current/terminal task plus size-limited redacted stdout/stderr tails.",
        inputSchema: waitBackgroundTaskToolInputSchema,
        outputSchema: backgroundTaskWaitResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsedInput = waitBackgroundTaskToolInputSchema.parse(input);
          const structuredContent = backgroundTaskWaitResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              parsedInput.timeoutMs,
              (context) => executor.waitBackgroundTask(parsedInput, context),
            ),
          );
          return {
            content: [
              { type: "text", text: formatBackgroundTaskWaitText(structuredContent) },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }
  if (shouldInclude("wait_background_tasks", include)) {
    server.registerTool(
      "wait_background_tasks",
      {
        title: "Wait for background tasks",
        description:
          "Short-polls up to eight persisted background tasks concurrently for one shared window of at most 30 seconds. " +
          "A wait timeout stops waiting only and never cancels any task. Results and technical errors are isolated per task id.",
        inputSchema: waitBackgroundTasksToolInputSchema,
        outputSchema: backgroundTasksWaitResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsedInput = waitBackgroundTasksToolInputSchema.parse(input);
          const structuredContent = backgroundTasksWaitResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              parsedInput.timeoutMs,
              async (context) => {
                const items = await Promise.all(
                  parsedInput.ids.map(async (id) => {
                    try {
                      const result = backgroundTaskWaitResultSchema.parse(
                        await executor.waitBackgroundTask(
                          {
                            workspaceId: parsedInput.workspaceId,
                            id,
                            timeoutMs: parsedInput.timeoutMs,
                            maxBytes: parsedInput.maxBytes,
                          },
                          context,
                        ),
                      );
                      return {
                        id,
                        status: "ok" as const,
                        result,
                      };
                    } catch (error) {
                      const appError =
                        error instanceof AppErrorClass ? error : asAppError(error);
                      return {
                        id,
                        status: "error" as const,
                        error: {
                          code: appError.code,
                          message: sanitizeOperationDiagnostic(appError.message),
                        },
                      };
                    }
                  }),
                );
                return {
                  items,
                  timedOutCount: items.filter(
                    (item) =>
                      item.status === "ok" &&
                      item.result?.timedOut === true,
                  ).length,
                  errorCount: items.filter(
                    (item) => item.status === "error",
                  ).length,
                };
              },
            ),
          );
          const okCount = structuredContent.items.length - structuredContent.errorCount;
          return {
            content: [
              {
                type: "text",
                text:
                  `Waited for ${okCount}/${structuredContent.items.length} background task(s); timedOut=${structuredContent.timedOutCount}; errors=${structuredContent.errorCount}. Wait timeouts do not cancel tasks.`,
              },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("list_background_tasks", include)) {
    server.registerTool(
      "list_background_tasks",
      {
        title: "List background tasks",
        description: "Lists persisted background tasks for one authorized workspace.",
        inputSchema: listBackgroundTasksInputSchema,
        outputSchema: backgroundTaskListResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = backgroundTaskListResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.listBackgroundTasks(input, context),
            ),
          );
          return {
            content: [
              {
                type: "text",
                text: "Found " + structuredContent.tasks.length + " background task(s).",
              },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("cancel_background_task", include)) {
    server.registerTool(
      "cancel_background_task",
      {
        title: "Cancel background task",
        description: "Cancels an active background task and terminates its process tree.",
        inputSchema: cancelBackgroundTaskInputSchema,
        outputSchema: backgroundTaskResultSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          openWorldHint: false,
          idempotentHint: true,
        },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = backgroundTaskResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.cancelBackgroundTask(input, context),
            ),
          );
          return {
            content: [
              { type: "text", text: formatBackgroundTaskText(structuredContent, "Cancelled") },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("read_background_task_logs", include)) {
    server.registerTool(
      "read_background_task_logs",
      {
        title: "Read background task logs",
        description: "Reads size-limited, redacted stdout and stderr logs for one background task.",
        inputSchema: readBackgroundTaskLogsInputSchema,
        outputSchema: backgroundTaskLogsLookupResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = backgroundTaskLogsLookupResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.readBackgroundTaskLogs(input, context),
            ),
          );
          return {
            content: [
              { type: "text", text: formatBackgroundTaskLogsText(structuredContent) },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("write_background_task_stdin", include)) {
    server.registerTool(
      "write_background_task_stdin",
      {
        title: "Write background task stdin",
        description:
          "Writes UTF-8 text to an active background task that was explicitly started with interactive=true. " +
          "Can optionally close stdin after the write. Interactive start always requires explicit confirmation.",
        inputSchema: writeBackgroundTaskStdinInputSchema,
        outputSchema: backgroundTaskStdinResultSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          openWorldHint: false,
          idempotentHint: false,
        },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = backgroundTaskStdinResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.writeBackgroundTaskStdin(input, context),
            ),
          );
          return {
            content: [
              {
                type: "text",
                text: structuredContent.task
                  ? "Wrote " + structuredContent.bytesWritten + " byte(s); stdinClosed=" + structuredContent.stdinClosed + "."
                  : "Background task not found.",
              },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("http_get", include)) {
    server.registerTool(
      "http_get",
      {
        title: "HTTPS GET a public URL",
        description:
          "Fetches one public https:// URL from the workspace host, e.g. a health endpoint or a release page. " +
          "Private, loopback and link-local addresses are refused, redirects (at most 3) are re-checked, " +
          "and the body is cut at maxBytes. No credentials or custom headers are sent.",
        inputSchema: httpGetInputSchema,
        outputSchema: httpGetResultSchema,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true, idempotentHint: true },
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          if (!executor.httpGet) throw new AppErrorClass("CAPABILITY_UNSUPPORTED", "http_get is unavailable on this host.");
          const parsed = httpGetInputSchema.parse(input);
          const structuredContent = httpGetResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.httpGet!(parsed, context)),
          );
          return {
            content: [{ type: "text", text: `HTTP ${structuredContent.status} from ${structuredContent.url}` +
              (structuredContent.truncated ? " (body truncated)." : ".") }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("read_background_task_output", include)) {
    server.registerTool(
      "read_background_task_output",
      {
        title: "Read background task output",
        description:
          "Reads redacted stdout and stderr incrementally from explicit byte offsets. " +
          "Returns next offsets so callers can continue without re-reading prior output.",
        inputSchema: readBackgroundTaskOutputInputSchema,
        outputSchema: backgroundTaskOutputResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = backgroundTaskOutputResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.readBackgroundTaskOutput(input, context),
            ),
          );
          const stdout = structuredContent.stdout;
          const stderr = structuredContent.stderr;
          return {
            content: [
              {
                type: "text",
                text: structuredContent.task
                  ? "Read stdout " + (stdout?.offset ?? 0) + "->" + (stdout?.nextOffset ?? 0) +
                    "; stderr " + (stderr?.offset ?? 0) + "->" + (stderr?.nextOffset ?? 0) + "."
                  : "Background task not found.",
              },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("search_files", include)) {
    server.registerTool(
      "search_files",
      {
        title: "Search files",
        description:
          "Searches for a literal string within workspace file contents. Use list_files to enumerate paths instead. " +
          "For aggregate workspaces, never search without a concrete root: if the root is unknown, call list_workspace_roots first; if already known, pass it directly. root=\".\" is equivalent to omitting root. " +
          "Operational artifact directories (runtime, releases, .runtime-tools) are omitted from implicit discovery; set root explicitly to search them.",
        inputSchema: searchFilesInputSchema,
        outputSchema: searchFilesResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) {
          return authError;
        }
        try {
          const structuredContent = searchFilesResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.searchFiles(input, context),
            ),
          );
          return {
            content: [{ type: "text", text: `Found ${structuredContent.matches.length} match(es).` }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("search_files_batch", include)) {
    server.registerTool(
      "search_files_batch",
      {
        title: "Search files batch",
        description:
          "Runs up to 8 independent file-content searches in one workspace call. " +
          "Each search succeeds or fails independently; output order matches input order.",
        inputSchema: searchFilesBatchInputSchema,
        outputSchema: searchFilesBatchResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const structuredContent = searchFilesBatchResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              async (context) => ({
                items: await Promise.all(
                  input.items.map(async (item) => {
                    try {
                      const searchInput = searchFilesInputSchema.parse({
                        workspaceId: input.workspaceId,
                        ...item,
                      });
                      const result = searchFilesResultSchema.parse(
                        await executor.searchFiles(searchInput, context),
                      );
                      return {
                        status: "ok" as const,
                        query: item.query,
                        result,
                      };
                    } catch (error) {
                      const appError =
                        error instanceof AppErrorClass ? error : asAppError(error);
                      return {
                        status: "error" as const,
                        query: item.query,
                        error: {
                          code: appError.code,
                          message: sanitizeOperationDiagnostic(appError.message),
                        },
                      };
                    }
                  }),
                ),
              }),
            ),
          );
          const completed = structuredContent.items.filter(
            (item) => item.status === "ok",
          );
          const matches = completed.reduce(
            (total, item) => total + item.result.matches.length,
            0,
          );
          return {
            content: [
              {
                type: "text",
                text: `Completed ${completed.length}/${structuredContent.items.length} search(es); matches=${matches}.`,
              },
            ],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("git_receipt_inventory", include)) {
    server.registerTool("git_receipt_inventory", {
      title: "Count Git mutation receipts",
      description: "Read-only aggregate receipt counts for one authorized concrete workspace. Set includeDiagnostic for a fixed reason, includeIdentityDetail for the first identity mismatch, or includePendingOperations for pending counts by operation. No paths, receipt contents or keys. Absent, blocked, and unsupported are not interchangeable. This observation does not reserve, migrate or fence the store.",
      inputSchema: gitReceiptInventoryInputSchema,
      outputSchema: gitReceiptInventoryMcpOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: meta,
    }, async (input, extra) => {
      const authError = validateAuthentication(options, extra.authInfo);
      if (authError) return authError;
      try {
        const parsed = gitReceiptInventoryInputSchema.parse(input);
        const structuredContent = gitReceiptInventoryResultSchema.parse(
          await withToolOperationContext(options.operationContextFactory, extra, QUICK_OPERATION_TIMEOUT_MS,
            (context) => executor.gitReceiptInventory?.(parsed, context) ??
              Promise.resolve({ state: "unsupported" as const })),
        );
        const diagnostic = structuredContent.state === "blocked" ? structuredContent.diagnostic : undefined;
        const text = "Receipt inventory: " + structuredContent.state + (diagnostic ? " (" + diagnostic + ")" : "");
        return { content: [{ type: "text", text }], structuredContent };
      } catch (error) {
        return toolError(error);
      }
    });
  }

  if (shouldInclude("git_receipt_origin", include)) {
    server.registerTool("git_receipt_origin", {
      title: "Verify historical Git receipt scope",
      description: "Read-only owner-scoped evidence for the first eligible legacy receipt identity mismatch on an authorized Windows companion workspace and repository. Returns only a fixed status and reason; a positive historical scope observation is not permission to migrate, replay or change the writer. Missing or expired audit history is not proof of origin.",
      inputSchema: gitReceiptOriginInputSchema,
      outputSchema: gitReceiptOriginResultSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: meta,
    }, async (_input, extra) => {
      const authError = validateAuthentication(options, extra.authInfo);
      if (authError) return authError;
      // The authenticated Edge intercepts this tool. Direct host calls cannot
      // access or substitute the account-scoped CloudAuditStore.
      const structuredContent = gitReceiptOriginResultSchema.parse({
        status: "unavailable", reason: "unsupported_or_unavailable",
      });
      return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
    });
  }

  if (shouldInclude("inspect_workspace_git", include)) {
    server.registerTool(
      "inspect_workspace_git",
      {
        title: "Inspect workspace Git",
        description:
          "Inspects an explicit Git root inside an authorized workspace. Use this for exact branch, status and summary/full diffs; " +
          "use get_workspace_context instead when the goal is project instructions, discovered skills or lightweight Git worktree hints.",
        inputSchema: inspectGitInputSchema,
        outputSchema: inspectGitResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) {
          return authError;
        }
        try {
          const structuredContent = inspectGitResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              input.timeoutMs,
              (context) => executor.inspectGit(input, context),
            ),
          );
          return {
            content: [{ type: "text", text: formatInspectGitText(structuredContent) }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("get_workspace_context", include)) {
    server.registerTool(
      "get_workspace_context",
      {
        title: "Get workspace context",
        description:
          "Returns project instruction files (AGENTS.md, CLAUDE.md), discovered skills and lightweight Git worktree hints for a workspace/root. " +
          "Use this after selecting the workspace and, for aggregates, a concrete root. Use inspect_workspace_git when exact branch/status/diff data is required instead of project context.",
        inputSchema: getWorkspaceContextInputSchema,
        outputSchema: getWorkspaceContextResultSchema,
        annotations: toolAnnotations,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) {
          return authError;
        }
        try {
          const structuredContent = getWorkspaceContextResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.getWorkspaceContext(input, context),
            ),
          );
          const summary = [
            `${structuredContent.instructionFiles.length} root instruction file(s)`,
            `${structuredContent.skills.length} skill(s)`,
            structuredContent.git.isGitRepository
              ? `git branch ${structuredContent.git.currentBranch ?? "unknown"}`
              : "not a git repo",
          ].join("; ");
          return {
            content: [{ type: "text", text: summary }],
            structuredContent,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }
}

function validateAuthentication(
  options: RegisterWorkspaceToolsOptions,
  authInfo: AuthInfo | undefined,
): CallToolResult | undefined {
  if (!options.auth) {
    return undefined;
  }
  const { requiredScope, resourceMetadataUrl } = options.auth;
  if (authInfo?.scopes.includes(requiredScope)) {
    return undefined;
  }
  const challenge =
    `Bearer resource_metadata="${resourceMetadataUrl.href}", scope="${requiredScope}", ` +
    `error="insufficient_scope", error_description="Authentication with the ${requiredScope} scope is required."`;
  return {
    isError: true,
    content: [{ type: "text", text: `Authentication with ${requiredScope} is required.` }],
    _meta: { "mcp/www_authenticate": [challenge] },
  };
}

function toolError(error: unknown): CallToolResult {
  const appError = error instanceof AppErrorClass ? error : asAppError(error);
  const lifecycle = appError.lifecycle;
  const diagnostic = lifecycle
    ? `; reason=${lifecycle.reason ?? "unknown"}; layer=${lifecycle.terminatedBy ?? "unknown"}; elapsedMs=${lifecycle.elapsedMs}`
    : "";
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: sanitizeOperationDiagnostic(
          `${appError.code}: ${appError.message}${diagnostic}`,
        ),
      },
    ],
  };
}

function backgroundStartContext(context: OperationContext): OperationContext {
  return {
    ...(context.signal === undefined ? {} : { signal: context.signal }),
    ...(context.correlationId === undefined
      ? {}
      : { correlationId: context.correlationId }),
    ...(context.ownerScope === undefined
      ? {}
      : { ownerScope: context.ownerScope }),
    deadline: createOperationDeadline(QUICK_OPERATION_TIMEOUT_MS, undefined),
  };
}

async function executeCommand(
  executor: WorkspaceExecutor,
  input: RunCommandInput,
  context: OperationContext,
): Promise<RunCommandResult> {
  const direct = directRunCommandInputSchema.safeParse(input);
  if (
    !direct.success ||
    direct.data.elevated ||
    direct.data.timeoutMs <= QUICK_OPERATION_TIMEOUT_MS
  ) {
    return executor.runCommand(input, context);
  }
  const result = await executor.startBackgroundTask(
    {
      workspaceId: direct.data.workspaceId,
      operation: "run_command",
      command: direct.data.command,
      shell: direct.data.shell,
      ...(direct.data.cwd === undefined ? {} : { cwd: direct.data.cwd }),
      ...(direct.data.confirmationId === undefined
        ? {}
        : { confirmationId: direct.data.confirmationId }),
      timeoutMs: direct.data.timeoutMs,
    },
    backgroundStartContext(context),
  );
  return result;
}

export type SourceControlExecutor = GitRepositoryExecutor & GitHubExecutor & GitHubChecksWatchExecutor & Partial<GitHubWorkflowExecutor> & Partial<GitHubExtendedExecutor>;

export interface RegisterSourceControlToolsOptions {
  securitySchemes?: WorkspaceToolSecurityScheme[];
  includeTools?: readonly SourceControlToolName[];
  operationContextFactory?: ToolOperationContextFactory;
  auth?: {
    requiredScope: string;
    resourceMetadataUrl: URL;
  };
}

const mcpSourceControlWorkspaceId = z.string().trim().min(1);
const mcpSourceControlRoot = z.string().trim().min(1).max(4_096);
const mcpSourceControlSha = z.string().regex(/^[a-fA-F0-9]{40}$/u);
const mcpSourceControlBranch = z.string().min(1).max(255);
const mcpSourceControlPath = z.string().min(1).max(4_096);
const mcpSourceControlPaths = z.array(mcpSourceControlPath).min(1).max(200);
const mcpSourceControlConfirmationId = z.string().min(1).max(128);
const mcpGitHubOwner = z.string().min(1).max(100);
const mcpGitHubRepositoryName = z.string().min(1).max(100);
const mcpGitHubRepositoryFullName = z.string().min(3).max(201);
const mcpGitHubUrl = z.string().url();
const mcpGitHubPullRef = z.string().min(1).max(255);
const mcpGitHubVisibility = z.enum(["private", "public", "internal"]);
const mcpGitHubPullRequestState = z.enum(["open", "closed"]);
const mcpGitHubMergeMethod = z.enum(["squash", "rebase"]);

const mcpSourceControlConfirmationFields = {
  confirmationId: mcpSourceControlConfirmationId.optional(),
  expiresAt: z.string().datetime().optional(),
  targetResource: z.string().min(1).max(512).optional(),
} as const;
const mcpGitHubRepositoryResult = z.object({
  owner: mcpGitHubOwner,
  name: mcpGitHubRepositoryName,
  fullName: mcpGitHubRepositoryFullName,
  defaultBranch: mcpSourceControlBranch,
  visibility: mcpGitHubVisibility,
  url: mcpGitHubUrl,
  mergeMethods: z.object({ squash: z.boolean(), rebase: z.boolean(), merge: z.boolean() }).strict().optional(),
}).strict();
const mcpGitHubPullRequestResult = z.object({
  number: z.number().int().positive(),
  state: mcpGitHubPullRequestState,
  title: z.string().min(1).max(256),
  url: mcpGitHubUrl,
  headSha: mcpSourceControlSha,
  baseSha: mcpSourceControlSha,
  merged: z.boolean(),
  overview: githubPullRequestOverviewSchema.optional(),
  mergeReadiness: githubPullRequestMergeReadinessSchema.optional(),
}).strict();
const mcpGitHubCheckStatus = z.enum([
  "queued",
  "in_progress",
  "completed",
  "unknown",
]);
const mcpGitHubCheckConclusion = z.enum([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
  "startup_failure",
  "unknown",
]).nullable();
const mcpGitHubCommitCheck = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1).max(256),
  status: mcpGitHubCheckStatus,
  conclusion: mcpGitHubCheckConclusion,
  detailsUrl: mcpGitHubUrl.nullable(),
  startedAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
}).strict();
const mcpGitHubCommitChecksResult = z.object({
  owner: mcpGitHubOwner,
  repository: mcpGitHubRepositoryName,
  commitSha: mcpSourceControlSha,
  totalCount: z.number().int().nonnegative(),
  returnedCount: z.number().int().nonnegative().max(100),
  pendingCount: z.number().int().nonnegative().max(100),
  successfulCount: z.number().int().nonnegative().max(100),
  failingCount: z.number().int().nonnegative().max(100),
  truncated: z.boolean(),
  allCompleted: z.boolean(),
  passed: z.boolean(),
  checks: z.array(mcpGitHubCommitCheck).max(100),
}).strict();
const mcpGitHubCommitChecksWatchState = z.enum([
  "watching",
  "passed",
  "failed",
  "timed_out",
  "error",
]);
const mcpGitHubCommitChecksWatchRecord = z.object({
  id: z.uuid(),
  workspaceId: mcpSourceControlWorkspaceId,
  root: mcpSourceControlRoot,
  owner: mcpGitHubOwner,
  repository: mcpGitHubRepositoryName,
  commitSha: mcpSourceControlSha,
  state: mcpGitHubCommitChecksWatchState,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  deadlineAt: z.string().datetime(),
  completedAt: z.string().datetime().optional(),
  pollCount: z.number().int().nonnegative(),
  lastChecks: mcpGitHubCommitChecksResult.optional(),
  lastError: z.object({
    code: z.string().min(1),
    message: z.string().min(1).max(2_000),
  }).strict().optional(),
}).strict();

const sourceControlMcpSchemas = {
  git_delete_branch: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId, root: mcpSourceControlRoot.optional(),
      scope: z.enum(["local", "remote"]), branch: mcpSourceControlBranch,
      expectedBranchSha: mcpSourceControlSha, baseBranch: mcpSourceControlBranch,
      expectedBaseSha: mcpSourceControlSha, confirmationId: mcpSourceControlConfirmationId.optional(),
    }).strict(),
    output: z.object({
      status: z.enum(["confirmation_required", "completed"]),
      ...mcpSourceControlConfirmationFields,
      operation: z.literal("git_delete_branch").optional(),
      root: mcpSourceControlRoot.optional(),
      scope: z.enum(["local", "remote"]).optional(), branch: mcpSourceControlBranch.optional(),
      expectedBranchSha: mcpSourceControlSha.optional(), baseBranch: mcpSourceControlBranch.optional(),
      expectedBaseSha: mcpSourceControlSha.optional(), alreadyAbsent: z.boolean().optional(),
    }).strict().refine(value => gitDeleteBranchResultSchema.safeParse(value).success, {
      message: "Invalid git_delete_branch MCP result.",
    }),
  },
  git_create_branch: {
    input: z.object({ workspaceId: mcpSourceControlWorkspaceId, root: mcpSourceControlRoot.optional(), branch: mcpSourceControlBranch, expectedHeadSha: mcpSourceControlSha }).strict(),
    output: z.object({ root: mcpSourceControlRoot, branch: mcpSourceControlBranch, headSha: mcpSourceControlSha }).strict(),
  },
  git_create_worktree: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      root: mcpSourceControlRoot.optional(),
      destination: z.string().regex(/^\.worktrees\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u),
      expectedHeadSha: mcpSourceControlSha,
      expectedRemoteSha: mcpSourceControlSha,
    }).strict(),
    output: z.object({
      root: mcpSourceControlRoot,
      destination: z.string().regex(/^\.worktrees\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u),
      previousHeadSha: mcpSourceControlSha,
      headSha: mcpSourceControlSha,
      detached: z.literal(true),
      created: z.literal(true),
    }).strict(),
  },
  git_remove_worktree: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      root: mcpSourceControlRoot.optional(),
      destination: gitRemoveWorktreeInputSchema.shape.destination,
      expectedSourceHeadSha: mcpSourceControlSha,
      expectedWorktreeHeadSha: mcpSourceControlSha,
      pruneGeneratedArtifacts: z.boolean().optional(),
      pruneMissingRegistration: z.boolean().optional(),
      pruneIgnoredFiles: z.array(z.object({ path: mcpSourceControlPath, expectedSha256: z.string().regex(/^[a-f0-9]{64}$/u) }).strict()).min(1).max(200).optional(),
    }).strict(),
    output: z.object({
      root: mcpSourceControlRoot,
      destination: gitRemoveWorktreeInputSchema.shape.destination,
      sourceHeadSha: mcpSourceControlSha,
      removedWorktreeHeadSha: mcpSourceControlSha,
      removed: z.literal(true),
      removedMissingRegistration: z.literal(true).optional(),
    }).strict(),
  },
  git_detach_worktree: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      root: mcpSourceControlRoot.optional(),
      destination: gitDetachWorktreeInputSchema.shape.destination,
      expectedSourceHeadSha: mcpSourceControlSha,
      expectedWorktreeHeadSha: mcpSourceControlSha,
      expectedBranch: mcpSourceControlBranch,
    }).strict(),
    output: z.object({
      root: mcpSourceControlRoot,
      destination: gitDetachWorktreeInputSchema.shape.destination,
      sourceHeadSha: mcpSourceControlSha,
      headSha: mcpSourceControlSha,
      previousBranch: mcpSourceControlBranch,
      detached: z.literal(true),
    }).strict(),
  },
  git_stash_paths: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      root: mcpSourceControlRoot.optional(),
      expectedHeadSha: mcpSourceControlSha,
      expectedBranch: mcpSourceControlBranch,
      expectedIndexTreeSha: mcpSourceControlSha,
      expectedStashSha: mcpSourceControlSha.nullable(),
      files: z.array(z.object({
        path: mcpSourceControlPath,
        status: z.enum([" M", "M ", "MM", "A ", "AM", "??", " D", "D ", "MD", "AD"]),
        expectedSha256: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
      }).strict()).min(1).max(200),
    }).strict(),
    output: z.object({
      root: mcpSourceControlRoot,
      branch: mcpSourceControlBranch,
      headSha: mcpSourceControlSha,
      previousStashSha: mcpSourceControlSha.nullable(),
      stashSha: mcpSourceControlSha,
      paths: mcpSourceControlPaths,
    }).strict(),
  },
  git_stage_paths: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      root: mcpSourceControlRoot.optional(),
      paths: mcpSourceControlPaths,
      expectedHeadSha: mcpSourceControlSha.optional(),
      requireCleanIndex: z.boolean().optional(),
    }).strict(),
    output: z.object({ root: mcpSourceControlRoot, headSha: mcpSourceControlSha, indexTreeSha: mcpSourceControlSha, paths: mcpSourceControlPaths }).strict(),
  },
  git_unstage_paths: {
    input: z.object({ workspaceId: mcpSourceControlWorkspaceId, root: mcpSourceControlRoot.optional(), paths: mcpSourceControlPaths, expectedHeadSha: mcpSourceControlSha, expectedIndexTreeSha: mcpSourceControlSha }).strict(),
    output: z.object({ root: mcpSourceControlRoot, headSha: mcpSourceControlSha, indexTreeSha: mcpSourceControlSha, paths: mcpSourceControlPaths }).strict(),
  },
  git_commit: {
    input: z.object({ workspaceId: mcpSourceControlWorkspaceId, root: mcpSourceControlRoot.optional(), message: z.string().trim().min(1).max(4_000), expectedHeadSha: mcpSourceControlSha, expectedIndexTreeSha: mcpSourceControlSha }).strict(),
    output: z.object({ root: mcpSourceControlRoot, branch: mcpSourceControlBranch, commitSha: mcpSourceControlSha }).strict(),
  },
  git_commit_paths: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      root: mcpSourceControlRoot.optional(),
      paths: mcpSourceControlPaths,
      message: z.string().trim().min(1).max(4_000),
      expectedHeadSha: mcpSourceControlSha,
    }).strict(),
    output: z.object({
      status: z.enum(["completed", "reconciliation_required"]),
      root: mcpSourceControlRoot,
      branch: mcpSourceControlBranch.optional(),
      previousHeadSha: mcpSourceControlSha.optional(),
      stagedIndexTreeSha: mcpSourceControlSha.optional(),
      commitSha: mcpSourceControlSha.optional(),
      headSha: mcpSourceControlSha.optional(),
      indexTreeSha: mcpSourceControlSha.optional(),
      paths: mcpSourceControlPaths,
      phase: z.enum(["post_stage_head_mismatch", "commit"]).optional(),
      error: z.object({
        code: z.string().min(1),
        message: z.string().min(1),
      }).strict().optional(),
    }).strict().refine((value) => gitCommitPathsResultSchema.safeParse(value).success, {
      message: "Invalid git_commit_paths MCP result.",
    }),
  },
  git_merge_branch: {
    input: z.object({ workspaceId: mcpSourceControlWorkspaceId, root: mcpSourceControlRoot.optional(), sourceBranch: mcpSourceControlBranch, expectedTargetHeadSha: mcpSourceControlSha, expectedSourceHeadSha: mcpSourceControlSha }).strict(),
    output: z.object({ root: mcpSourceControlRoot, branch: mcpSourceControlBranch, previousHeadSha: mcpSourceControlSha, headSha: mcpSourceControlSha, sourceHeadSha: mcpSourceControlSha, fastForwarded: z.literal(true) }).strict(),
  },
  git_sync_branch: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      root: mcpSourceControlRoot.optional(),
      branch: mcpSourceControlBranch,
      remote: z.string().min(1).max(255).optional(),
      expectedRemoteSha: mcpSourceControlSha.optional(),
      mode: z.literal("local").optional().describe("Switch only to an existing local branch; no remote or fetch."),
      expectedCurrentBranch: mcpSourceControlBranch.optional(),
      expectedCurrentHeadSha: mcpSourceControlSha.optional(),
      expectedLocalSha: mcpSourceControlSha.optional(),
    }).strict().refine((value) => gitSyncBranchInputSchema.safeParse(value).success, {
      message: "Use either remote and expectedRemoteSha, or mode=local and all three local checkout preconditions.",
    }),
    output: z.object({
      root: mcpSourceControlRoot,
      remote: z.string().min(1).max(255).optional(),
      mode: z.literal("local").optional(),
      branch: mcpSourceControlBranch,
      previousBranch: mcpSourceControlBranch,
      previousHeadSha: mcpSourceControlSha,
      previousTargetHeadSha: mcpSourceControlSha,
      remoteSha: mcpSourceControlSha.optional(),
      headSha: mcpSourceControlSha,
      switched: z.boolean(),
      fastForwarded: z.boolean(),
      alreadyUpToDate: z.boolean(),
    }).strict().refine((value) => gitSyncBranchResultSchema.safeParse(value).success, {
      message: "Invalid git_sync_branch MCP result.",
    }),
  },
  git_push_branch: {
    input: z.object({ workspaceId: mcpSourceControlWorkspaceId, root: mcpSourceControlRoot.optional(), branch: mcpSourceControlBranch, expectedLocalSha: mcpSourceControlSha, remote: z.string().min(1).max(255).optional(), expectedRemoteSha: mcpSourceControlSha.optional(), rebaseOntoMainSha: mcpSourceControlSha.optional().describe("Explicitly rebase the clean, checked-out divergent feature branch onto this exact origin/main SHA before publishing with an exact remote-head lease. Requires expectedRemoteSha equal to expectedLocalSha."), rebaseOnto: z.object({ branch: mcpSourceControlBranch, sha: mcpSourceControlSha }).strict().optional().describe("Explicit exact origin base branch and SHA (for example dev or main); mutually exclusive with rebaseOntoMainSha. Requires a distinct feature branch and matching expectedLocalSha/expectedRemoteSha."), confirmationId: mcpSourceControlConfirmationId.optional() }).strict(),
    output: z.object({
      status: z.enum(["confirmation_required", "completed"]),
      ...mcpSourceControlConfirmationFields,
      operation: z.literal("git_push_branch").optional(),
      root: mcpSourceControlRoot.optional(),
      remote: z.string().min(1).max(255).optional(),
      branch: mcpSourceControlBranch.optional(),
      localSha: mcpSourceControlSha.optional(),
      remoteSha: mcpSourceControlSha.optional(),
      rebase: z.object({ previousHeadSha: mcpSourceControlSha, baseSha: mcpSourceControlSha, replayedCommits: z.number().int().positive() }).strict().optional(),
    }).strict().refine((value) => gitPushBranchResultSchema.safeParse(value).success, {
      message: "Invalid git_push_branch MCP result.",
    }),
  },
  git_publish_tag: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      root: mcpSourceControlRoot.optional(),
      tag: gitReleaseTagSchema,
      expectedCommitSha: mcpSourceControlSha,
      remote: z.literal("origin").optional(),
      confirmationId: mcpSourceControlConfirmationId.optional(),
    }).strict(),
    output: z.object({
      status: z.enum(["confirmation_required", "completed"]),
      ...mcpSourceControlConfirmationFields,
      operation: z.literal("git_publish_tag").optional(),
      root: mcpSourceControlRoot.optional(),
      remote: z.string().min(1).max(255).optional(),
      tag: gitReleaseTagSchema.optional(),
      commitSha: mcpSourceControlSha.optional(),
      remoteSha: mcpSourceControlSha.optional(),
      alreadyPublished: z.boolean().optional(),
    }).strict().refine((value) => gitPublishTagResultSchema.safeParse(value).success, {
      message: "Invalid git_publish_tag MCP result.",
    }),
  },
  github_get_repository: {
    input: z.object({ workspaceId: mcpSourceControlWorkspaceId, root: mcpSourceControlRoot.optional(), owner: mcpGitHubOwner, repository: mcpGitHubRepositoryName }).strict(),
    output: mcpGitHubRepositoryResult,
  },
  github_get_commit_checks: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      root: mcpSourceControlRoot.optional(),
      owner: mcpGitHubOwner,
      repository: mcpGitHubRepositoryName,
      commitSha: mcpSourceControlSha,
    }).strict(),
    output: mcpGitHubCommitChecksResult,
  },
  github_rerun_failed_jobs: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId, root: mcpSourceControlRoot.optional(),
      owner: mcpGitHubOwner, repository: mcpGitHubRepositoryName,
      runId: z.number().int().positive(), expectedHeadSha: mcpSourceControlSha,
      expectedAttempt: z.literal(1), operationId: z.uuid(), mode: z.enum(["rerun", "reconcile"]),
    }).strict(),
    output: z.object({
      status: z.enum(["submitted", "outcome_unknown", "observed"]), operationId: z.uuid(),
      runId: z.number().int().positive(), headSha: mcpSourceControlSha,
      expectedAttempt: z.literal(1), observedAttempt: z.literal(2).optional(),
      state: z.enum(["queued", "in_progress", "completed"]).optional(),
      conclusion: z.string().nullable().optional(),
    }).strict().refine(value => githubRerunFailedJobsResultSchema.safeParse(value).success),
  },
  github_workflow_operation: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      root: mcpSourceControlRoot.optional(),
      owner: mcpGitHubOwner, repository: mcpGitHubRepositoryName,
      workflow: z.enum(GITHUB_OPERATION_WORKFLOWS),
      tag: z.string().regex(/^v[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/u).optional(),
      mode: z.enum(["dispatch","reconcile"]),
      expectedMainSha: mcpSourceControlSha, operationId: z.uuid(),
      bootstrapOperationId: z.uuid().optional(),
      stageRunId: z.number().int().positive().optional(),
      ciRunId: z.number().int().positive().optional(),
      vm2RolloutLane: z.enum(["native", "launch"]).optional(),
      vm2NativeRotation: z.literal(true).optional(),
      vm2AcquireOnly: z.literal(true).optional(),
      expectedActiveDeploymentId: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/u).optional(),
      expectedActiveVersionId: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/u).optional(),
      expectedContractRevision: z.string().regex(/^[0-9a-f]{64}(?![\s\S])/u).optional(),
    }).strict(),
    // The MCP SDK publishes object schemas, not a discriminated union root.
    // Runtime results still use the strict branch-specific contract.
    output: z.object({
      status: z.enum(["submitted", "outcome_unknown", "observed"]),
      operationId: z.uuid(),
      runId: z.number().int().positive().optional(),
      state: z.enum(["queued", "in_progress", "completed"]).optional(),
      conclusion: z.string().nullable().optional(),
    }).strict().refine(value => githubWorkflowOperationResultSchema.safeParse(value).success, {
      message: "Invalid github_workflow_operation MCP result.",
    }),
  },
  github_materialize_actions_artifact: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      root: mcpSourceControlRoot.optional(),
      owner: mcpGitHubOwner,
      repository: mcpGitHubRepositoryName,
      runId: z.number().int().positive(),
      artifactName: z.string().regex(/^windows-companion-[0-9]+\.[0-9]+\.[0-9]+-companion\.[0-9]+-[a-f0-9]{40}$/u),
      expectedCommitSha: mcpSourceControlSha,
      expectedArtifactSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    }).strict(),
    output: z.object({
      status: z.enum(["materialized", "already_materialized"]),
      runId: z.number().int().positive(),
      commitSha: mcpSourceControlSha,
      artifactName: z.string().min(1),
      archivePath: z.string().min(1),
      archiveSha256: z.string().regex(/^[a-f0-9]{64}$/u),
      sizeBytes: z.number().int().nonnegative().max(300_000_000),
      validation: z.literal("actions_archive_sha256_verified"),
    }).strict(),
  },
  github_start_commit_checks_watch: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      root: mcpSourceControlRoot.optional(),
      owner: mcpGitHubOwner,
      repository: mcpGitHubRepositoryName,
      commitSha: mcpSourceControlSha,
      timeoutMs: z.number().int().min(30_000).max(1_800_000).optional(),
    }).strict(),
    output: z.object({
      status: z.enum(["started", "existing"]),
      watch: mcpGitHubCommitChecksWatchRecord,
    }).strict(),
  },
  github_get_commit_checks_watches: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      ids: z.array(z.uuid()).min(1).max(20).optional(),
      state: mcpGitHubCommitChecksWatchState.optional(),
    }).strict(),
    output: z.object({
      watches: z.array(mcpGitHubCommitChecksWatchRecord).max(50),
      truncated: z.boolean(),
    }).strict(),
  },
  github_wait_commit_checks_watch: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      id: z.uuid(),
      timeoutMs: z.number().int().positive().max(30_000).optional(),
    }).strict(),
    output: z.object({
      watch: mcpGitHubCommitChecksWatchRecord,
      timedOut: z.boolean(),
    }).strict(),
  },
  github_create_repository: {
    input: z.object({ workspaceId: mcpSourceControlWorkspaceId, owner: mcpGitHubOwner, name: mcpGitHubRepositoryName, visibility: mcpGitHubVisibility, description: z.string().max(350).optional(), confirmationId: mcpSourceControlConfirmationId.optional() }).strict(),
    output: z.object({
      status: z.enum(["confirmation_required", "completed"]),
      ...mcpSourceControlConfirmationFields,
      operation: z.literal("github_create_repository").optional(),
      owner: mcpGitHubOwner.optional(),
      name: mcpGitHubRepositoryName.optional(),
      fullName: mcpGitHubRepositoryFullName.optional(),
      defaultBranch: mcpSourceControlBranch.optional(),
      visibility: mcpGitHubVisibility.optional(),
      url: mcpGitHubUrl.optional(),
      mergeMethods: mcpGitHubRepositoryResult.shape.mergeMethods,
    }).strict().refine((value) => githubCreateRepositoryResultSchema.safeParse(value).success, {
      message: "Invalid github_create_repository MCP result.",
    }),
  },
  github_get_pull_request: {
    input: z.object({ workspaceId: mcpSourceControlWorkspaceId, root: mcpSourceControlRoot.optional(), owner: mcpGitHubOwner, repository: mcpGitHubRepositoryName, pullNumber: z.number().int().positive() }).strict(),
    output: mcpGitHubPullRequestResult,
  },
  github_create_pull_request: {
    input: z.object({ workspaceId: mcpSourceControlWorkspaceId, root: mcpSourceControlRoot.optional(), owner: mcpGitHubOwner, repository: mcpGitHubRepositoryName, title: z.string().trim().min(1).max(256), head: mcpGitHubPullRef, base: mcpGitHubPullRef, body: z.string().max(65_536).optional(), draft: z.boolean().optional(), confirmationId: mcpSourceControlConfirmationId.optional() }).strict(),
    output: z.object({
      status: z.enum(["confirmation_required", "completed"]),
      ...mcpSourceControlConfirmationFields,
      operation: z.literal("github_create_pull_request").optional(),
      number: z.number().int().positive().optional(),
      state: mcpGitHubPullRequestState.optional(),
      title: z.string().min(1).max(256).optional(),
      url: mcpGitHubUrl.optional(),
      headSha: mcpSourceControlSha.optional(),
      baseSha: mcpSourceControlSha.optional(),
      merged: z.boolean().optional(),
    }).strict().refine((value) => githubCreatePullRequestResultSchema.safeParse(value).success, {
      message: "Invalid github_create_pull_request MCP result.",
    }),
  },
  github_close_pull_request: {
    input: z.object({ workspaceId: mcpSourceControlWorkspaceId, root: mcpSourceControlRoot.optional(), owner: mcpGitHubOwner, repository: mcpGitHubRepositoryName, pullNumber: z.number().int().positive(), expectedPullRequestHeadSha: mcpSourceControlSha, confirmationId: mcpSourceControlConfirmationId.optional() }).strict(),
    output: z.object({
      status: z.enum(["confirmation_required", "completed"]),
      ...mcpSourceControlConfirmationFields,
      operation: z.literal("github_close_pull_request").optional(),
      number: z.number().int().positive().optional(),
      state: z.literal("closed").optional(),
      title: z.string().min(1).max(256).optional(),
      url: mcpGitHubUrl.optional(),
      headSha: mcpSourceControlSha.optional(),
      baseSha: mcpSourceControlSha.optional(),
      merged: z.literal(false).optional(),
    }).strict().refine((value) => githubClosePullRequestResultSchema.safeParse(value).success, {
      message: "Invalid github_close_pull_request MCP result.",
    }),
  },
  github_mark_pull_request_ready: {
    input: z.object({ workspaceId: mcpSourceControlWorkspaceId, root: mcpSourceControlRoot.optional(),
      owner: mcpGitHubOwner, repository: mcpGitHubRepositoryName, pullNumber: z.number().int().positive(),
      expectedPullRequestHeadSha: mcpSourceControlSha, confirmationId: mcpSourceControlConfirmationId.optional() }).strict(),
    output: z.object({
      status: z.enum(["confirmation_required", "completed"]),
      ...mcpSourceControlConfirmationFields,
      operation: z.literal("github_mark_pull_request_ready").optional(),
      number: z.number().int().positive().optional(),
      headSha: mcpSourceControlSha.optional(),
      ready: z.literal(true).optional(),
    }).strict().refine((value) => githubMarkPullRequestReadyResultSchema.safeParse(value).success, {
      message: "Invalid github_mark_pull_request_ready MCP result.",
    }),
  },
  github_merge_pull_request: {
    input: z.object({ workspaceId: mcpSourceControlWorkspaceId, root: mcpSourceControlRoot.optional(), owner: mcpGitHubOwner, repository: mcpGitHubRepositoryName, pullNumber: z.number().int().positive(), expectedPullRequestHeadSha: mcpSourceControlSha, mergeMethod: mcpGitHubMergeMethod, confirmationId: mcpSourceControlConfirmationId.optional() }).strict(),
    output: z.object({
      status: z.enum(["confirmation_required", "completed"]),
      ...mcpSourceControlConfirmationFields,
      operation: z.literal("github_merge_pull_request").optional(),
      number: z.number().int().positive().optional(),
      merged: z.boolean().optional(),
      mergeSha: mcpSourceControlSha.optional(),
    }).strict().refine((value) => githubMergePullRequestResultSchema.safeParse(value).success, {
      message: "Invalid github_merge_pull_request MCP result.",
    }),
  },
  github_read: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      root: mcpSourceControlRoot.optional(),
      owner: mcpGitHubOwner,
      repository: mcpGitHubRepositoryName,
      kind: z.enum(GITHUB_READ_KINDS).describe("release (tag, or latest when omitted), releases, refs (refType, prefix), workflow_runs (workflow, branch, headSha, status, event), run_jobs (runId), job_logs (jobId, tailBytes), issues (state, labels), issue, issue_comments, pull_request_reviews and pull_request_review_comments (number)."),
      tag: z.string().min(1).max(255).optional(),
      refType: z.enum(["tags", "heads"]).optional(),
      prefix: z.string().min(1).max(255).optional(),
      workflow: z.string().min(1).max(133).optional().describe("Workflow file name, e.g. release.yml."),
      branch: mcpGitHubPullRef.optional(),
      headSha: mcpSourceControlSha.optional(),
      status: z.enum(["queued", "in_progress", "completed", "success", "failure", "cancelled"]).optional(),
      event: z.enum(["push", "pull_request", "workflow_dispatch", "schedule", "release"]).optional(),
      runId: z.number().int().positive().optional(),
      jobId: z.number().int().positive().optional(),
      number: z.number().int().positive().optional().describe("Issue or pull-request number."),
      state: z.enum(["open", "closed", "all"]).optional(),
      labels: z.array(z.string().min(1).max(255)).max(10).optional(),
      tailBytes: z.number().int().min(1_024).max(400_000).optional().describe("job_logs only: bytes kept from the end of the log (default 65536)."),
      page: z.number().int().min(1).max(100).optional(),
      perPage: z.number().int().min(1).max(100).optional(),
    }).strict(),
    output: githubReadResultSchema,
  },
  github_issue_write: {
    input: z.object({
      workspaceId: mcpSourceControlWorkspaceId,
      root: mcpSourceControlRoot.optional(),
      owner: mcpGitHubOwner,
      repository: mcpGitHubRepositoryName,
      action: z.enum(["create_issue", "comment"]),
      number: z.number().int().positive().optional().describe("comment only: issue or pull-request number."),
      title: z.string().trim().min(1).max(256).optional().describe("create_issue only."),
      body: z.string().min(1).max(65_536),
      labels: z.array(z.string().min(1).max(255)).max(10).optional().describe("create_issue only."),
      confirmationId: mcpSourceControlConfirmationId.optional(),
    }).strict(),
    output: z.object({
      status: z.enum(["confirmation_required", "completed"]),
      ...mcpSourceControlConfirmationFields,
      operation: z.literal("github_issue_write").optional(),
      action: z.enum(["create_issue", "comment"]).optional(),
      number: z.number().int().positive().optional(),
      url: mcpGitHubUrl.optional(),
      commentId: z.number().int().positive().optional(),
    }).strict().refine((value) => githubIssueWriteResultSchema.safeParse(value).success, {
      message: "Invalid github_issue_write MCP result.",
    }),
  },
} as const;
const sourceControlAnnotations: Record<SourceControlToolName, {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
  idempotentHint: boolean;
}> = {
  git_delete_branch: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: true },
  git_create_branch: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false },
  git_create_worktree: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: true },
  git_remove_worktree: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: true },
  git_detach_worktree: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  git_stash_paths: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: true },
  git_stage_paths: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  git_unstage_paths: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  git_commit: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false },
  git_commit_paths: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false },
  git_merge_branch: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  git_sync_branch: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: true },
  git_push_branch: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: true },
  git_publish_tag: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: true },
  github_get_repository: { readOnlyHint: true, destructiveHint: false, openWorldHint: true, idempotentHint: true },
  github_materialize_actions_artifact: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: true },
  github_get_commit_checks: { readOnlyHint: true, destructiveHint: false, openWorldHint: true, idempotentHint: true },
  github_rerun_failed_jobs: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: true },
  github_workflow_operation: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: true },
  github_start_commit_checks_watch: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: true },
  github_get_commit_checks_watches: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  github_wait_commit_checks_watch: { readOnlyHint: true, destructiveHint: false, openWorldHint: true, idempotentHint: true },
  github_create_repository: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: true },
  github_get_pull_request: { readOnlyHint: true, destructiveHint: false, openWorldHint: true, idempotentHint: true },
  github_create_pull_request: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: true },
  github_close_pull_request: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: true },
  github_mark_pull_request_ready: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: true },
  github_merge_pull_request: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: true },
  github_read: { readOnlyHint: true, destructiveHint: false, openWorldHint: true, idempotentHint: true },
  github_issue_write: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: true },
};

export function registerSourceControlTools(
  server: McpServer,
  executor: SourceControlExecutor,
  options: RegisterSourceControlToolsOptions = {},
): void {
  const meta = toolMeta(options);
  const include = options.includeTools;

  if (shouldInclude("git_delete_branch", include)) {
    server.registerTool(
      "git_delete_branch",
      {
        title: "Delete exact integrated Git branch",
        description: "Deletes one explicitly authorized local or canonical origin branch at its exact expected SHA, only when integrated into an exact verified base (ancestry or exact tree deltas after rebase or squash). Protected/base/default remote/checked-out branches are refused. No generic force, wildcard or arbitrary remote. Remote deletion uses a ref-specific SHA lease. Absent refs are idempotent; uncertain outcomes require reconciliation.",
        inputSchema: sourceControlMcpSchemas.git_delete_branch.input,
        outputSchema: sourceControlMcpSchemas.git_delete_branch.output,
        annotations: sourceControlAnnotations.git_delete_branch,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = gitDeleteBranchInputSchema.parse(input);
          const structuredContent = gitDeleteBranchResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS, context => executor.deleteBranch(parsed, context)),
          );
          return sourceControlSuccess("Git branch deletion processed.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("git_create_branch", include)) {
    server.registerTool(
      "git_create_branch",
      {
        title: "Create Git branch",
        description: "Creates a local Git branch at the exact expected HEAD in an authorized workspace repository.",
        inputSchema: sourceControlMcpSchemas.git_create_branch.input,
        outputSchema: sourceControlMcpSchemas.git_create_branch.output,
        annotations: sourceControlAnnotations.git_create_branch,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = gitCreateBranchInputSchema.parse(input);
          const structuredContent = gitCreateBranchResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.createBranch(parsed, context)),
          );
          return sourceControlSuccess("Git branch created.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("git_create_worktree", include)) {
    server.registerTool(
      "git_create_worktree",
      {
        title: "Create isolated Git worktree",
        description: "Disabled by policy: creating new worktrees is not supported. Use a branch in the existing checkout.",
        inputSchema: sourceControlMcpSchemas.git_create_worktree.input,
        outputSchema: sourceControlMcpSchemas.git_create_worktree.output,
        annotations: sourceControlAnnotations.git_create_worktree,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = gitCreateWorktreeInputSchema.parse(input);
          const structuredContent = gitCreateWorktreeResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS, (context) => executor.createWorktree(parsed, context)),
          );
          return sourceControlSuccess("Isolated Git worktree created.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("git_remove_worktree", include)) {
    server.registerTool(
      "git_remove_worktree",
      {
        title: "Remove clean Git worktree",
        description: "Removes a registered worktree with exact source/target SHA checks and no force. Opt-in pruneGeneratedArtifacts removes known build caches; pruneIgnoredFiles requires exact SHA-256 approval for every remaining ignored regular file and protects runtime and nested worktrees. pruneMissingRegistration removes only an explicitly absent, unlocked, prunable checkout registration. Preserves local changes and branches. Stop external writers before use.",
        inputSchema: sourceControlMcpSchemas.git_remove_worktree.input,
        outputSchema: sourceControlMcpSchemas.git_remove_worktree.output,
        annotations: sourceControlAnnotations.git_remove_worktree,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = gitRemoveWorktreeInputSchema.parse(input);
          const structuredContent = gitRemoveWorktreeResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS, (context) => executor.removeWorktree(parsed, context)),
          );
          return sourceControlSuccess("Clean Git worktree removed.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("git_detach_worktree", include)) {
    server.registerTool(
      "git_detach_worktree",
      {
        title: "Release a branch from an existing Git worktree",
        description: "Detaches a registered worktree from its exact expected branch and HEAD without deleting directories or changing branch refs. Requires clean tracked and untracked state; ignored files are preserved. Never creates a worktree.",
        inputSchema: sourceControlMcpSchemas.git_detach_worktree.input,
        outputSchema: sourceControlMcpSchemas.git_detach_worktree.output,
        annotations: sourceControlAnnotations.git_detach_worktree,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = gitDetachWorktreeInputSchema.parse(input);
          const structuredContent = gitDetachWorktreeResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS, (context) => executor.detachWorktree(parsed, context)),
          );
          return sourceControlSuccess("Worktree branch released without removing the checkout.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("git_stash_paths", include)) {
    server.registerTool(
      "git_stash_paths",
      {
        title: "Preserve explicit Git changes in a local stash",
        description: "Creates one native Git stash for the exact complete inventory of regular changed files, including explicit untracked files. Requires expected HEAD, branch, index tree, previous stash SHA (null if absent), status and SHA-256 of each file (null only for deleted files). Respects workspace write policy; never includes ignored files, pops, drops, pushes or creates worktrees. Stop concurrent writers before use.",
        inputSchema: sourceControlMcpSchemas.git_stash_paths.input,
        outputSchema: sourceControlMcpSchemas.git_stash_paths.output,
        annotations: sourceControlAnnotations.git_stash_paths,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = gitStashPathsInputSchema.parse(input);
          const structuredContent = gitStashPathsResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS, (context) => executor.stashPaths(parsed, context)),
          );
          return sourceControlSuccess("Explicit Git changes preserved in a local stash.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("git_stage_paths", include)) {
    server.registerTool(
      "git_stage_paths",
      {
        title: "Stage Git paths",
        description: "Stages an explicit bounded list of workspace-relative Git paths.",
        inputSchema: sourceControlMcpSchemas.git_stage_paths.input,
        outputSchema: sourceControlMcpSchemas.git_stage_paths.output,
        annotations: sourceControlAnnotations.git_stage_paths,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = gitStagePathsInputSchema.parse(input);
          const structuredContent = gitStagePathsResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.stagePaths(parsed, context)),
          );
          return sourceControlSuccess("Git paths staged.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("git_unstage_paths", include)) {
    server.registerTool(
      "git_unstage_paths",
      {
        title: "Unstage Git paths",
        description: "Unstages an explicit bounded list of workspace-relative Git paths when HEAD and index preconditions match.",
        inputSchema: sourceControlMcpSchemas.git_unstage_paths.input,
        outputSchema: sourceControlMcpSchemas.git_unstage_paths.output,
        annotations: sourceControlAnnotations.git_unstage_paths,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = gitUnstagePathsInputSchema.parse(input);
          const structuredContent = gitUnstagePathsResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.unstagePaths(parsed, context)),
          );
          return sourceControlSuccess("Git paths unstaged.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("git_commit", include)) {
    server.registerTool(
      "git_commit",
      {
        title: "Commit staged Git changes",
        description: "Creates one local Git commit when the expected HEAD and index-tree preconditions match.",
        inputSchema: sourceControlMcpSchemas.git_commit.input,
        outputSchema: sourceControlMcpSchemas.git_commit.output,
        annotations: sourceControlAnnotations.git_commit,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = gitCommitInputSchema.parse(input);
          const structuredContent = gitCommitResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.commit(parsed, context)),
          );
          return sourceControlSuccess("Git commit created.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("git_commit_paths", include)) {
    server.registerTool(
      "git_commit_paths",
      {
        title: "Stage and commit Git paths",
        description:
          "Stages and commits one explicit bounded path list against an exact expected HEAD. " +
          "The index must be clean before staging, so unrelated pre-staged changes cannot be included. " +
          "If staging succeeds but commit fails, the tool returns reconciliation_required and leaves the index unchanged for explicit inspection; it never performs a silent rollback.",
        inputSchema: sourceControlMcpSchemas.git_commit_paths.input,
        outputSchema: sourceControlMcpSchemas.git_commit_paths.output,
        annotations: sourceControlAnnotations.git_commit_paths,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = gitCommitPathsInputSchema.parse(input);
          const structuredContent = gitCommitPathsResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              async (context) => {
                const staged = gitStagePathsResultSchema.parse(
                  await executor.stagePaths(
                    {
                      workspaceId: parsed.workspaceId,
                      ...(parsed.root === undefined ? {} : { root: parsed.root }),
                      paths: parsed.paths,
                      expectedHeadSha: parsed.expectedHeadSha,
                      requireCleanIndex: true,
                    },
                    context,
                  ),
                );

                if (staged.headSha !== parsed.expectedHeadSha) {
                  return {
                    status: "reconciliation_required" as const,
                    root: staged.root,
                    headSha: staged.headSha,
                    indexTreeSha: staged.indexTreeSha,
                    paths: staged.paths,
                    phase: "post_stage_head_mismatch" as const,
                    error: {
                      code: "GIT_HEAD_MISMATCH" as const,
                      message:
                        "Git HEAD changed after staging; the staged index requires explicit reconciliation.",
                    },
                  };
                }

                try {
                  // Keep the original stage receipt identity for reconciliation,
                  // but give commit its own stable, operation-scoped identity.
                  const parentKey = context.idempotencyKey ?? context.invocationId ?? context.correlationId;
                  const commitContext = parentKey === undefined ? context : {
                    ...context,
                    idempotencyKey: createHash("sha256")
                      .update("git_commit_paths:commit:v1\0")
                      .update(parentKey)
                      .digest("hex"),
                  };
                  const committed = gitCommitResultSchema.parse(
                    await executor.commit(
                      {
                        workspaceId: parsed.workspaceId,
                        ...(parsed.root === undefined ? {} : { root: parsed.root }),
                        message: parsed.message,
                        expectedHeadSha: parsed.expectedHeadSha,
                        expectedIndexTreeSha: staged.indexTreeSha,
                      },
                      commitContext,
                    ),
                  );
                  return {
                    status: "completed" as const,
                    root: committed.root,
                    branch: committed.branch,
                    previousHeadSha: parsed.expectedHeadSha,
                    stagedIndexTreeSha: staged.indexTreeSha,
                    commitSha: committed.commitSha,
                    paths: staged.paths,
                  };
                } catch (error) {
                  const appError =
                    error instanceof AppErrorClass ? error : asAppError(error);
                  return {
                    status: "reconciliation_required" as const,
                    root: staged.root,
                    headSha: staged.headSha,
                    indexTreeSha: staged.indexTreeSha,
                    paths: staged.paths,
                    phase: "commit" as const,
                    error: {
                      code: appError.code,
                      message: sanitizeOperationDiagnostic(appError.message),
                    },
                  };
                }
              },
            ),
          );
          return sourceControlSuccess(
            structuredContent.status === "completed"
              ? "Git paths staged and committed."
              : "Git paths staged but commit did not complete; explicit reconciliation is required.",
            structuredContent,
          );
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("git_merge_branch", include)) {
    server.registerTool(
      "git_merge_branch",
      {
        title: "Fast-forward Git branch",
        description: "Disabled by policy: integrate pull requests with rebase or squash; use git_sync_branch for verified fast-forward synchronization.",
        inputSchema: sourceControlMcpSchemas.git_merge_branch.input,
        outputSchema: sourceControlMcpSchemas.git_merge_branch.output,
        annotations: sourceControlAnnotations.git_merge_branch,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = gitMergeBranchInputSchema.parse(input);
          const structuredContent = gitMergeBranchResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.mergeBranch(parsed, context)),
          );
          return sourceControlSuccess("Git branch fast-forwarded.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("git_sync_branch", include)) {
    server.registerTool(
      "git_sync_branch",
      {
        title: "Synchronize Git branch",
        description:
          "Fetches one explicit remote branch and synchronizes an existing local branch to the exact expected remote SHA using fast-forward only. " +
          "Alternatively mode=local requires expectedCurrentBranch, expectedCurrentHeadSha and expectedLocalSha, omits remote fields, and only switches to an existing local branch without fetching or changing refs. " +
          "Both modes require a completely clean repository and never create/reset/rebase/force branches; protected branches may be checked out without rewriting them.",
        inputSchema: sourceControlMcpSchemas.git_sync_branch.input,
        outputSchema: sourceControlMcpSchemas.git_sync_branch.output,
        annotations: sourceControlAnnotations.git_sync_branch,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = gitSyncBranchInputSchema.parse(input);
          const structuredContent = gitSyncBranchResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
              (context) => executor.syncBranch(parsed, context),
            ),
          );
          return sourceControlSuccess("Git branch synchronized.", structuredContent);
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("git_push_branch", include)) {
    server.registerTool(
      "git_push_branch",
      {
        title: "Push Git branch",
        description: "Pushes one explicit non-protected feature branch normally without force. Optional rebaseOnto identifies the exact origin base branch and SHA; legacy rebaseOntoMainSha selects main. Native linear rebase requires a clean checked-out divergent feature and publishes only that feature with an exact expected-head lease. No generic force, no automatic conflict resolution, no base mutation. Ambiguous outcomes require reconciliation; watch CI on the returned remoteSha.",
        inputSchema: sourceControlMcpSchemas.git_push_branch.input,
        outputSchema: sourceControlMcpSchemas.git_push_branch.output,
        annotations: sourceControlAnnotations.git_push_branch,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = gitPushBranchInputSchema.parse(input);
          const structuredContent = gitPushBranchResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS, (context) => executor.pushBranch(parsed, context)),
          );
          return sourceControlSuccess("Git push processed.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("git_publish_tag", include)) {
    server.registerTool(
      "git_publish_tag",
      {
        title: "Publish exact Git release tag",
        description: "Publishes one existing, exact SemVer tag at the expected commit after matching remote main; fails closed on conflicts and reconciles uncertain outcomes. Never forces or rewrites tags.",
        inputSchema: sourceControlMcpSchemas.git_publish_tag.input,
        outputSchema: sourceControlMcpSchemas.git_publish_tag.output,
        annotations: sourceControlAnnotations.git_publish_tag,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = gitPublishTagInputSchema.parse(input);
          const structuredContent = gitPublishTagResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
              (context) => executor.publishTag(parsed, context),
            ),
          );
          return sourceControlSuccess("Git release tag publication reconciled.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("github_get_repository", include)) {
    server.registerTool(
      "github_get_repository",
      {
        title: "Get GitHub repository",
        description: "Reads typed metadata for an authorized GitHub repository.",
        inputSchema: sourceControlMcpSchemas.github_get_repository.input,
        outputSchema: sourceControlMcpSchemas.github_get_repository.output,
        annotations: sourceControlAnnotations.github_get_repository,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = githubGetRepositoryInputSchema.parse(input);
          const structuredContent = githubRepositoryResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.getRepository(parsed, context)),
          );
          return sourceControlSuccess("GitHub repository read.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("github_get_commit_checks", include)) {
    server.registerTool(
      "github_get_commit_checks",
      {
        title: "Get GitHub commit checks",
        description:
          "Reads up to 100 GitHub check-runs for an exact commit SHA in an authorized repository and returns conservative aggregate CI state.",
        inputSchema: sourceControlMcpSchemas.github_get_commit_checks.input,
        outputSchema: sourceControlMcpSchemas.github_get_commit_checks.output,
        annotations: sourceControlAnnotations.github_get_commit_checks,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = githubGetCommitChecksInputSchema.parse(input);
          const structuredContent = githubCommitChecksResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.getCommitChecks(parsed, context),
            ),
          );
          return sourceControlSuccess(
            "GitHub commit checks read.",
            structuredContent,
          );
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("github_workflow_operation", include)) {
    server.registerTool(
      "github_workflow_operation",
      {
        title: "Run or reconcile guarded release workflow",
        description: "Unified guarded workflow dispatch/reconciliation. Public release dispatch requires bootstrapOperationId from the completed tag-bootstrap step, distinct from its own operationId, plus pinned tag/SHA and no competing run. Reconciliation of a dispatched public release must preserve both IDs. A 204 never proves completion. Edge catalog rollouts use edge-cas-candidate-stage.yml, then edge-catalog-activate.yml with the stage runId as stageRunId, and edge-catalog-recover-prepare.yml with the activation operationId when only its candidate preparation failed. Canonical VM2 metadata stage/activation may select vm2RolloutLane native or launch with exact active deployment and version pins; staging also requires expectedContractRevision. vm2NativeRotation=true is native-only, requires the existing protected atomic rotation witness, and the same pins must be supplied when reconciling the operation. vm2AcquireOnly=true is allowed only for native rotation staging, and acquires one verified signed OFF candidate without uploading or activating Edge or installing. The Windows companion is published with companion-only-distribution.yml and ciRunId = the successful main CI run that built it. Oracle-only publication uses oracle-linux-only-distribution.yml in the canonical repository with a reserved Oracle tag, exact CI run and distinct completed bootstrapOperationId; it publishes source only, not a runtime deployment. The GET-only Cloudflare version inventory is cloudflare-version-inventory.yml with expectedMainSha and one operationId, reconciled by the same ID; it never uploads or deploys a Worker. github-credential-qualification.yml verifies the real job-scoped GitHub installation credential via a fixed read-only broker consumer in the canonical MCP V3 repository, with exact expectedMainSha and one operationId; no credential input or export. Run it in the Linux execution-node workspace; get_operation_guide topic=release, topic=edge_catalog or topic=companion has the full order.",
        inputSchema: sourceControlMcpSchemas.github_workflow_operation.input,
        outputSchema: sourceControlMcpSchemas.github_workflow_operation.output,
        annotations: sourceControlAnnotations.github_workflow_operation,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          if (!executor.githubWorkflowOperation) throw new AppErrorClass("CAPABILITY_UNSUPPORTED", "Trusted GitHub workflow control is unavailable.");
          const parsed = githubWorkflowOperationInputSchema.parse(input);
          const structuredContent = githubWorkflowOperationResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra,
              MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
              context => executor.githubWorkflowOperation!(parsed, context)),
          );
          return sourceControlSuccess("Guarded GitHub release workflow observed.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("github_rerun_failed_jobs", include)) {
    server.registerTool("github_rerun_failed_jobs", {
      title: "Rerun only failed GitHub PR CI jobs",
      description: "One bounded retry of a completed failed first attempt of iFael/mcp-access-stack PR CI (.github/workflows/ci.yml). Requires runId, exact head SHA, expectedAttempt=1 and stable operationId. Uses GitHub rerun-failed-jobs (failed jobs and dependents only). Never dispatches deploy/release or retries an uncertain POST. Do not rerun concurrently from another client. Reconcile with the same identifiers until attempt 2 is observed and completed; an accepted POST is not success.",
      inputSchema: sourceControlMcpSchemas.github_rerun_failed_jobs.input,
      outputSchema: sourceControlMcpSchemas.github_rerun_failed_jobs.output,
      annotations: sourceControlAnnotations.github_rerun_failed_jobs,
      _meta: meta,
    }, async (input, extra) => {
      const authError = validateAuthentication(options, extra.authInfo);
      if (authError) return authError;
      try {
        if (!executor.githubRerunFailedJobs) throw new AppErrorClass("CAPABILITY_UNSUPPORTED", "Typed CI rerun unavailable.");
        const parsed = githubRerunFailedJobsInputSchema.parse(input);
        const result = githubRerunFailedJobsResultSchema.parse(await withToolOperationContext(
          options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
          context => executor.githubRerunFailedJobs!(parsed, context)));
        return sourceControlSuccess("Selective CI rerun status.", result);
      } catch (error) { return toolError(error); }
    });
  }

  if (shouldInclude("github_materialize_actions_artifact", include)) {
    server.registerTool("github_materialize_actions_artifact", {
      title: "Materialize pinned GitHub Actions artifact",
      description: "Downloads one successful main companion Actions archive to a controlled workspace directory with verified SHA-256. It does not install or extract the inner signed ZIP.",
      inputSchema: sourceControlMcpSchemas.github_materialize_actions_artifact.input,
      outputSchema: sourceControlMcpSchemas.github_materialize_actions_artifact.output,
      annotations: sourceControlAnnotations.github_materialize_actions_artifact,
      _meta: meta,
    }, async (input, extra) => {
      const authError = validateAuthentication(options, extra.authInfo);
      if (authError) return authError;
      try {
        const parsed = githubMaterializeActionsArtifactInputSchema.parse(input);
        const structuredContent = githubMaterializeActionsArtifactResultSchema.parse(
          await withToolOperationContext(options.operationContextFactory, extra,
            MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
            context => executor.materializeActionsArtifact(parsed, ".", context)),
        );
        return sourceControlSuccess("Pinned Actions artifact materialization reconciled.", structuredContent);
      } catch (error) { return toolError(error); }
    });
  }

  if (shouldInclude("github_start_commit_checks_watch", include)) {
    server.registerTool(
      "github_start_commit_checks_watch",
      {
        title: "Start GitHub commit checks watch",
        description:
          "Starts or reuses a persistent owner-scoped watch for GitHub check-runs on an exact commit SHA. The watch polls GitHub without shell commands and survives agent restart.",
        inputSchema: sourceControlMcpSchemas.github_start_commit_checks_watch.input,
        outputSchema: sourceControlMcpSchemas.github_start_commit_checks_watch.output,
        annotations: sourceControlAnnotations.github_start_commit_checks_watch,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = githubStartCommitChecksWatchInputSchema.parse(input);
          const structuredContent = githubStartCommitChecksWatchResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.startCommitChecksWatch(parsed, context),
            ),
          );
          return sourceControlSuccess("GitHub commit checks watch started.", structuredContent);
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("github_get_commit_checks_watches", include)) {
    server.registerTool(
      "github_get_commit_checks_watches",
      {
        title: "Get GitHub commit checks watches",
        description:
          "Lists owner-scoped persistent GitHub commit-check watches by workspace, optional IDs and optional state.",
        inputSchema: sourceControlMcpSchemas.github_get_commit_checks_watches.input,
        outputSchema: sourceControlMcpSchemas.github_get_commit_checks_watches.output,
        annotations: sourceControlAnnotations.github_get_commit_checks_watches,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = githubGetCommitChecksWatchesInputSchema.parse(input);
          const structuredContent = githubGetCommitChecksWatchesResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.getCommitChecksWatches(parsed, context),
            ),
          );
          return sourceControlSuccess("GitHub commit checks watches read.", structuredContent);
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("github_wait_commit_checks_watch", include)) {
    server.registerTool(
      "github_wait_commit_checks_watch",
      {
        title: "Wait for GitHub commit checks watch",
        description:
          "Waits up to 30 seconds for one persistent GitHub commit-check watch to reach a terminal state. A wait timeout never cancels the watch.",
        inputSchema: sourceControlMcpSchemas.github_wait_commit_checks_watch.input,
        outputSchema: sourceControlMcpSchemas.github_wait_commit_checks_watch.output,
        annotations: sourceControlAnnotations.github_wait_commit_checks_watch,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = githubWaitCommitChecksWatchInputSchema.parse(input);
          const structuredContent = githubWaitCommitChecksWatchResultSchema.parse(
            await withToolOperationContext(
              options.operationContextFactory,
              extra,
              MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
              (context) => executor.waitCommitChecksWatch(parsed, context),
            ),
          );
          return sourceControlSuccess("GitHub commit checks watch wait completed.", structuredContent);
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (shouldInclude("github_create_repository", include)) {
    server.registerTool(
      "github_create_repository",
      {
        title: "Create GitHub repository",
        description: "Creates a GitHub repository for an explicitly authorized account owner after typed confirmation.",
        inputSchema: sourceControlMcpSchemas.github_create_repository.input,
        outputSchema: sourceControlMcpSchemas.github_create_repository.output,
        annotations: sourceControlAnnotations.github_create_repository,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = githubCreateRepositoryInputSchema.parse(input);
          const structuredContent = githubCreateRepositoryResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS, (context) => executor.createRepository(parsed, context)),
          );
          return sourceControlSuccess("GitHub repository creation processed.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("github_get_pull_request", include)) {
    server.registerTool(
      "github_get_pull_request",
      {
        title: "Get GitHub pull request",
        description: "Reads typed metadata for a pull request in an authorized GitHub repository.",
        inputSchema: sourceControlMcpSchemas.github_get_pull_request.input,
        outputSchema: sourceControlMcpSchemas.github_get_pull_request.output,
        annotations: sourceControlAnnotations.github_get_pull_request,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = githubGetPullRequestInputSchema.parse(input);
          const structuredContent = githubPullRequestResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, QUICK_OPERATION_TIMEOUT_MS, (context) => executor.getPullRequest(parsed, context)),
          );
          return sourceControlSuccess("GitHub pull request read.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("github_create_pull_request", include)) {
    server.registerTool(
      "github_create_pull_request",
      {
        title: "Create GitHub pull request",
        description: "Creates a pull request in an authorized GitHub repository after typed confirmation.",
        inputSchema: sourceControlMcpSchemas.github_create_pull_request.input,
        outputSchema: sourceControlMcpSchemas.github_create_pull_request.output,
        annotations: sourceControlAnnotations.github_create_pull_request,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = githubCreatePullRequestInputSchema.parse(input);
          const structuredContent = githubCreatePullRequestResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS, (context) => executor.createPullRequest(parsed, context)),
          );
          return sourceControlSuccess("GitHub pull-request creation processed.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("github_close_pull_request", include)) {
    server.registerTool(
      "github_close_pull_request",
      {
        title: "Close GitHub pull request",
        description: "Closes an unmerged pull request at an exact expected head SHA after typed confirmation. Repeated close is idempotent when the same PR is already closed at that head.",
        inputSchema: sourceControlMcpSchemas.github_close_pull_request.input,
        outputSchema: sourceControlMcpSchemas.github_close_pull_request.output,
        annotations: sourceControlAnnotations.github_close_pull_request,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = githubClosePullRequestInputSchema.parse(input);
          const structuredContent = githubClosePullRequestResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS, (context) => executor.closePullRequest(parsed, context)),
          );
          return sourceControlSuccess("GitHub pull-request close processed.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("github_mark_pull_request_ready", include)) {
    server.registerTool(
      "github_mark_pull_request_ready",
      {
        title: "Mark GitHub pull request ready for review",
        description: "Marks an open draft pull request ready for review at the expected head SHA; idempotent when already ready.",
        inputSchema: sourceControlMcpSchemas.github_mark_pull_request_ready.input,
        outputSchema: sourceControlMcpSchemas.github_mark_pull_request_ready.output,
        annotations: sourceControlAnnotations.github_mark_pull_request_ready,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = githubMarkPullRequestReadyInputSchema.parse(input);
          const structuredContent = githubMarkPullRequestReadyResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
              (context) => executor.markPullRequestReady(parsed, context)),
          );
          return sourceControlSuccess("GitHub pull-request ready-for-review processed.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("github_merge_pull_request", include)) {
    server.registerTool(
      "github_merge_pull_request",
      {
        title: "Merge GitHub pull request",
        description: "Merges an authorized pull request at an exact expected head SHA after typed confirmation.",
        inputSchema: sourceControlMcpSchemas.github_merge_pull_request.input,
        outputSchema: sourceControlMcpSchemas.github_merge_pull_request.output,
        annotations: sourceControlAnnotations.github_merge_pull_request,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          const parsed = githubMergePullRequestInputSchema.parse(input);
          const structuredContent = githubMergePullRequestResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS, (context) => executor.mergePullRequest(parsed, context)),
          );
          return sourceControlSuccess("GitHub pull-request merge processed.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("github_read", include)) {
    server.registerTool(
      "github_read",
      {
        title: "Read GitHub releases, refs, runs, logs, issues and reviews",
        description: "Read-only typed GitHub views for an authorized repository: releases and assets, tags and branches, workflow runs, run jobs, the tail of a job log, issues, issue or pull-request comments, and pull-request reviews and review comments. Results are paged with page/perPage; nextPage is set while more items may exist.",
        inputSchema: sourceControlMcpSchemas.github_read.input,
        outputSchema: sourceControlMcpSchemas.github_read.output,
        annotations: sourceControlAnnotations.github_read,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          if (!executor.githubRead) throw new AppErrorClass("CAPABILITY_UNSUPPORTED", "Typed GitHub reads are unavailable.");
          const parsed = githubReadInputSchema.parse(input);
          const structuredContent = githubReadResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, QUICK_OPERATION_TIMEOUT_MS,
              (context) => executor.githubRead!(parsed, context)),
          );
          return sourceControlSuccess(
            `GitHub ${structuredContent.kind} read: ${structuredContent.items.length} item(s)` +
              (structuredContent.truncated ? ", log tail truncated." : "."),
            structuredContent,
          );
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldInclude("github_issue_write", include)) {
    server.registerTool(
      "github_issue_write",
      {
        title: "Create GitHub issue or comment",
        description: "Creates an issue, or comments on an issue or pull request, in an authorized GitHub repository after typed confirmation. Retrying with the same arguments never posts twice.",
        inputSchema: sourceControlMcpSchemas.github_issue_write.input,
        outputSchema: sourceControlMcpSchemas.github_issue_write.output,
        annotations: sourceControlAnnotations.github_issue_write,
        _meta: meta,
      },
      async (input, extra) => {
        const authError = validateAuthentication(options, extra.authInfo);
        if (authError) return authError;
        try {
          if (!executor.githubIssueWrite) throw new AppErrorClass("CAPABILITY_UNSUPPORTED", "GitHub issue writes are unavailable.");
          const parsed = githubIssueWriteInputSchema.parse(input);
          const structuredContent = githubIssueWriteResultSchema.parse(
            await withToolOperationContext(options.operationContextFactory, extra, MAX_SYNCHRONOUS_OPERATION_TIMEOUT_MS,
              (context) => executor.githubIssueWrite!(parsed, context)),
          );
          return sourceControlSuccess("GitHub issue write processed.", structuredContent);
        } catch (error) { return toolError(error); }
      },
    );
  }
}

function sourceControlSuccess(
  message: string,
  structuredContent: Record<string, unknown>,
): CallToolResult {
  return {
    content: [{ type: "text", text: message }],
    structuredContent,
  };
}
/** Maps relay operation names to workspace tool names for diagnostics. */
export const relayOperationToToolName: Record<RelayOperation, WorkspaceToolName> = {
  listWorkspaces: "list_workspaces",
  listWorkspaceRoots: "list_workspace_roots",
  listFiles: "list_files",
  readFile: "read_file",
  readBinaryFile: "read_file",
  writeFile: "write_file",
  patchFile: "patch_file",
  deleteFile: "delete_file",
  getReleaseState: "get_release_state",
  oracleListInstances: "oracle_list_instances",
  oracleDiskAudit: "oracle_disk_audit",
  oracleDiskAuditProvision: "oracle_disk_audit_provision",
  credentialServiceProvision: "oracle_credential_service_provision",
  oracleAdmin: "oracle_admin",
  remoteHostAdmin: "remote_host_admin",
  remoteHostEnrollment: "remote_host_enrollment",
  oracleAptMaintenance: "oracle_apt_maintenance",
  workspaceInstallDependencies: "workspace_install_dependencies",
  oracleReleaseAdvance:"release_orchestrator",
  mcpUpdate:"mcp_update",
  prepareRelease: "prepare_release",
  promoteRelease: "promote_release",
  archiveReleaseCandidate: "archive_release_candidate",
  pruneReleases: "prune_releases",
  runValidation: "run_workspace_validation",
  runCommand: "run_command",
  searchFiles: "search_files",
  inspectGit: "inspect_workspace_git",
  gitReceiptInventory: "git_receipt_inventory",
  getWorkspaceContext: "get_workspace_context",
  startBackgroundTask: "start_background_task",
  getBackgroundTask: "get_background_task",
  waitBackgroundTask: "wait_background_task",
  listBackgroundTasks: "list_background_tasks",
  cancelBackgroundTask: "cancel_background_task",
  readBackgroundTaskLogs: "read_background_task_logs",
  writeBackgroundTaskStdin: "write_background_task_stdin",
  readBackgroundTaskOutput: "read_background_task_output",
  gitCreateBranch: "git_create_branch",
  gitDeleteBranch: "git_delete_branch",
  gitCreateWorktree: "git_create_worktree",
  gitRemoveWorktree: "git_remove_worktree",
  gitDetachWorktree: "git_detach_worktree",
  gitStashPaths: "git_stash_paths",
  gitStagePaths: "git_stage_paths",
  gitUnstagePaths: "git_unstage_paths",
  gitCommit: "git_commit",
  gitMergeBranch: "git_merge_branch",
  gitSyncBranch: "git_sync_branch",
  gitPushBranch: "git_push_branch",
  gitPublishTag: "git_publish_tag",
  githubGetRepository: "github_get_repository",
  githubGetCommitChecks: "github_get_commit_checks",
  githubWorkflowOperation: "github_workflow_operation",
  githubRerunFailedJobs: "github_rerun_failed_jobs",
  githubMaterializeActionsArtifact: "github_materialize_actions_artifact",
  githubStartCommitChecksWatch: "github_start_commit_checks_watch",
  githubGetCommitChecksWatches: "github_get_commit_checks_watches",
  githubWaitCommitChecksWatch: "github_wait_commit_checks_watch",
  githubCreateRepository: "github_create_repository",
  githubGetPullRequest: "github_get_pull_request",
  githubCreatePullRequest: "github_create_pull_request",
  githubClosePullRequest: "github_close_pull_request",
  githubMarkPullRequestReady: "github_mark_pull_request_ready",
  githubMergePullRequest: "github_merge_pull_request",
  githubRead: "github_read",
  githubIssueWrite: "github_issue_write",
  httpGet: "http_get",
};
