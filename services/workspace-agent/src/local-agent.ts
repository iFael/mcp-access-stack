import { createHash } from "node:crypto";
import path from "node:path";
import {
  AppError,
  asAppError,
  cancelBackgroundTaskInputSchema,
  getBackgroundTaskInputSchema,
  waitBackgroundTaskInputSchema,
  listBackgroundTasksInputSchema,
  readBackgroundTaskLogsInputSchema,
  readBackgroundTaskOutputInputSchema,
  startBackgroundTaskInputSchema,
  workspaceDependencyInstallInputSchema,
  type WorkspaceDependencyInstallInput,
  writeBackgroundTaskStdinInputSchema,
  inspectGitInputSchema,
  gitReceiptInventoryInputSchema,
  gitReceiptInventoryResultSchema,
  type GitReceiptInventoryInput,
  type GitReceiptInventoryResult,
  gitReceiptOriginProbeInputSchema,
  gitReceiptOriginProbeResultSchema,
  type GitReceiptOriginProbeInput,
  type GitReceiptOriginProbeResult,
  gitReceiptFenceProbeInputSchema,
  gitReceiptFenceProbeResultSchema,
  type GitReceiptFenceProbeInput,
  type GitReceiptFenceProbeResult,
  getWorkspaceContextInputSchema,
  listFilesInputSchema,
  listWorkspaceRootsInputSchema,
  patchFileInputSchema,
  deleteFileInputSchema,
  getReleaseStateInputSchema,
  prepareReleaseInputSchema,
  promoteReleaseInputSchema,
  archiveReleaseCandidateInputSchema,
  type ArchiveReleaseCandidateInput,
  type ArchiveReleaseCandidateResult,
  pruneReleasesInputSchema,
  readFileInputSchema,
  readBinaryFileInputSchema,
  runWorkspaceValidationInputSchema,
  runCommandInputSchema,
  serviceGetStatusInputSchema,
  oracleListInstancesInputSchema,
  type OracleListInstancesInput,
  type OracleListInstancesResult,
  oracleDiskAuditInputSchema,
  type OracleDiskAuditInput,
  type OracleDiskAuditResult,
  oracleDiskAuditProvisionInputSchema,
  oracleAptMaintenanceInputSchema,
  type OracleAptMaintenanceInput,
  type OracleAptMaintenanceResult,
  type OracleDiskAuditProvisionInput,
  type OracleDiskAuditProvisionResult,
  serviceStartInputSchema,
  writeFileInputSchema,
  searchFilesInputSchema,
  type BackgroundTaskListResult,
  type BackgroundTaskLogsLookupResult,
  type BackgroundTaskOutputResult,
  type BackgroundTaskResult,
  type BackgroundTaskStdinResult,
  type BackgroundTaskWaitResult,
  type CancelBackgroundTaskInput,
  type GetBackgroundTaskInput,
  type WaitBackgroundTaskInput,
  type ListBackgroundTasksInput,
  type ReadBackgroundTaskLogsInput,
  type ReadBackgroundTaskOutputInput,
  type StartBackgroundTaskInput,
  type StartBackgroundTaskResult,
  type WriteBackgroundTaskStdinInput,
  type PolicyFile,
  type AuditEntry,
  type InspectGitInput,
  type InspectGitResult,
  type GetWorkspaceContextInput,
  type GetWorkspaceContextResult,
  type ListFilesInput,
  type ListFilesResult,
  type ListWorkspaceRootsInput,
  type ListWorkspaceRootsResult,
  type OperationContext,
  type PatchFileInput,
  type PatchFileResult,
  type DeleteFileInput,
  type DeleteFileResult,
  type GetReleaseStateInput,
  type GetReleaseStateResult,
  type PrepareReleaseInput,
  type PrepareReleaseResult,
  type PromoteReleaseInput,
  type PromoteReleaseResult,
  type PruneReleasesInput,
  type PruneReleasesResult,
  type ReadFileInput,
  type ReadFileResult,
  type ReadBinaryFileInput,
  type ReadBinaryFileResult,
  type RunWorkspaceValidationInput,
  type RunWorkspaceValidationResult,
  type RunCommandInput,
  type RunCommandResult,
  type ManagedServiceSnapshot,
  type ServiceGetStatusInput,
  type ServiceStartInput,
  type ServiceStartResult,
  type SearchFilesInput,
  type SearchFilesResult,
  type WriteFileInput,
  type WriteFileResult,
  type WorkspaceSummary,
} from "@vs-code-gpt/shared";
import {
  TypedConfirmationRegistry,
  assertSourceControlCapability,
  assertTypedGitBranchMutationAllowed,
  canonicalSourceControlArgumentsDigest,
  gitCommitInputSchema,
  gitCommitResultSchema,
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
  gitStagePathsInputSchema,
  gitStagePathsResultSchema,
  gitUnstagePathsInputSchema,
  gitUnstagePathsResultSchema,
  githubCreatePullRequestInputSchema,
  githubCreatePullRequestResultSchema,
  githubClosePullRequestInputSchema,
  githubClosePullRequestResultSchema,
  githubCreateRepositoryInputSchema,
  commitBranchInputSchema, commitBranchResultSchema, type CommitBranchInput,
  validationBranchInputSchema, validationBranchResultSchema, type ValidationBranchInput,
  githubCreateRepositoryResultSchema,
  githubCommitChecksResultSchema,
  githubGetCommitChecksInputSchema,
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
  githubIssueWriteInputSchema,
  githubIssueWriteResultSchema,
  githubReadInputSchema,
  githubReadResultSchema,
  httpGetInputSchema,
  githubGetRepositoryInputSchema,
  githubMarkPullRequestReadyInputSchema,
  githubMarkPullRequestReadyResultSchema,
  githubMergePullRequestInputSchema,
  githubMergePullRequestResultSchema,
  githubPullRequestResultSchema,
  githubRepositoryResultSchema,
  type GitCommitInput,
  type GitCommitResult,
  type GitCreateBranchInput,
  type GitCreateBranchResult,
  type GitDeleteBranchInput,
  type GitDeleteBranchResult,
  type GitCreateWorktreeInput,
  type GitCreateWorktreeResult,
  type GitRemoveWorktreeInput,
  type GitRemoveWorktreeResult,
  type GitDetachWorktreeInput,
  type GitDetachWorktreeResult,
  type GitStashPathsInput,
  type GitStashPathsResult,
  type GitHubCreatePullRequestInput,
  type GitHubCreatePullRequestResult,
  type GitHubClosePullRequestInput,
  type GitHubClosePullRequestResult,
  type GitHubCreateRepositoryInput,
  type GitHubCreateRepositoryResult,
  type GitHubCommitChecksResult,
  type GitHubExecutor,
  type GitHubExtendedExecutor,
  type GitHubIssueWriteInput,
  type GitHubIssueWriteResult,
  type GitHubReadInput,
  type GitHubReadResult,
  type HttpGetInput,
  type HttpGetResult,
  type GitHubGetCommitChecksInput,
  type GitHubWorkflowOperationInput,
  type GitHubWorkflowOperationResult,
  type GitHubRerunFailedJobsInput,
  type GitHubRerunFailedJobsResult,
  type GitHubMaterializeActionsArtifactInput,
  type GitHubMaterializeActionsArtifactResult,
  type GitHubGetCommitChecksWatchesInput,
  type GitHubGetCommitChecksWatchesResult,
  type GitHubStartCommitChecksWatchInput,
  type GitHubStartCommitChecksWatchResult,
  type GitHubWaitCommitChecksWatchInput,
  type GitHubWaitCommitChecksWatchResult,
  type GitHubGetPullRequestInput,
  type GitHubGetRepositoryInput,
  type GitHubMarkPullRequestReadyInput,
  type GitHubMarkPullRequestReadyResult,
  type GitHubMergePullRequestInput,
  type GitHubMergePullRequestResult,
  type GitHubPullRequestResult,
  type GitHubRepositoryResult,
  type GitMergeBranchInput,
  type GitMergeBranchResult,
  type GitSyncBranchInput,
  type GitSyncBranchResult,
  type GitPushBranchInput,
  type GitPushBranchResult,
  type GitPublishTagInput,
  type GitPublishTagResult,
  type GitRepositoryExecutor,
  type GitStagePathsInput,
  type GitStagePathsResult,
  type GitUnstagePathsInput,
  type GitUnstagePathsResult,
  type MutationReceiptStore,
  type SourceControlCapability,
  type SourceControlOperationName,
  type ConfirmableSourceControlOperationName,
} from "@vs-code-gpt/shared";
import { AuditLogger, detachedAuditSink, type AuditSink } from "./audit-log.js";
import type { ResolvedWorkspace } from "./internal-types.js";
import { FileService } from "./filesystem/service.js";
import { GitService } from "./git/service.js";
import { CommandConfirmationRegistry } from "./shell/confirmation.js";
import { ShellService } from "./shell/service.js";
import type { ElevationBroker } from "./shell/elevation-broker.js";
import { LinuxServiceControlService } from "./service-control/service.js";
import { OracleInstanceInventoryService } from "./oracle/oracle-instance-inventory.js";
import { OracleDiskAuditService } from "./oracle/oracle-disk-audit.js";
import { OracleDiskAuditProvisionService } from "./oracle/oracle-disk-audit-provision.js";
import { CredentialServiceProvision } from "./oracle/credential-service-provision.js";
import { OracleAdminService } from "./oracle/oracle-admin.js";
import { RemoteHostAdminService } from "./oracle/remote-host-admin.js";
import { RemoteHostEnrollmentService } from "./oracle/remote-host-enrollment.js";
import { remoteHostEnrollmentInputSchema, type RemoteHostEnrollmentInput, type RemoteHostEnrollmentResult } from "@vs-code-gpt/shared";
import { remoteHostAdminInputSchema, type RemoteHostAdminInput, type RemoteHostAdminResult } from "@vs-code-gpt/shared";
import { oracleAdminInputSchema, type OracleAdminInput, type OracleAdminResult } from "@vs-code-gpt/shared";
import { credentialServiceProvisionInputSchema, type CredentialServiceProvisionInput, type CredentialServiceProvisionResult } from "@vs-code-gpt/shared";
import { OracleAptMaintenanceService } from "./oracle/oracle-apt-maintenance.js";
import { authorizeDependencyRoot, createDependencyInstallRunner } from "./tasks/dependency-install.js";
import { terminateProcessTreeByPid } from "./shell/process-runner.js";
import {
  BackgroundTaskManager,
  type BackgroundTaskFinishedEvent,
} from "./tasks/background-task-manager.js";
import { ValidationService } from "./validation/service.js";
import { ReleaseLifecycleService } from "./release/release-lifecycle-service.js";
import {
  OracleControlCaller, type OracleControlCallerInput,
  type OracleControlCallerBinding,
} from "./release/oracle-control-caller.js";
import { parseOracleControlAdvance } from "@mcp-access-stack/update-control-contract";
import {oracleReleaseAdvanceResultSchema,type OracleReleaseAdvanceResult} from "@vs-code-gpt/shared";
import { assertPermission, type WorkspaceOperation } from "./permission-profile.js";
import { httpGet } from "./network/http-get.js";
import { buildWorkspaceContext } from "./workspace-context-service.js";
import { WorkspaceRegistry } from "./workspace-registry.js";
import {
  TrustedCampaignAgentLifecycle,
  type TrustedCampaignEnrollment,
  type TrustedCampaignHostOptions,
} from "./campaign/trusted-campaign-agent-lifecycle.js";
import {
  TrustedCampaignEnrollmentCatalog,
  type TrustedCampaignBindingFactories,
} from "./campaign/trusted-campaign-enrollment-catalog.js";
import { FileMutationReceiptStore } from "./source-control/file-mutation-receipt-store.js";
import { GhCliUserCredentialProvider } from "./source-control/gh-cli-user-credential-provider.js";
import { GitHubHttpClient, parseGitHubRepositoryOrigin, type GitHubWorkflowApiClient } from "./source-control/github-http-client.js";
import { GitHubReleaseWorkflowOperation } from "./source-control/github-release-workflow-operation.js";
import { activationWorkflow, preservationSchema, stageWorkflow, type PreservationContext, type PreservationRequest } from "./source-control/github-preservation.js";
import { GitHubCiRerun } from "./source-control/github-ci-rerun.js";
import {inspectGitHubPublicReleaseAssets,
  type GitHubPublicDistributionInspection} from "./release/github-public-distribution-inspection.js";
import { GitHubCommitChecksWatchManager, type GitHubCommitChecksWatchFinishedEvent } from "./source-control/github-checks-watch-manager.js";
import { GitHubService } from "./source-control/github-service.js";
import type { EdgeRolloutTarget, McpUpdateRecord } from "./mcp-update/mcp-update-runner.js";
import { mcpUpdateInputSchema, mcpUpdateResultSchema, type McpUpdateInput, type McpUpdateResult } from "@vs-code-gpt/shared";
import { GitHubActionsArtifactIngestor } from "./source-control/github-actions-artifact-ingestor.js";
import { GitRepositoryService } from "./source-control/git-repository-service.js";

import { pinValidationInstallation } from "./source-control/github-http-client.js";
import { PathSecurity } from "./path-security.js";
import { commitRepo } from "./source-control/commit-branch-plan.js";
import type { CommitBranchHost } from "./source-control/commit-branch-authority.js";
import { createCommitBranch } from "./source-control/github-commit-branch.js";
import { previewValidationRef, createGitHubValidationBranchClient, type ValidationBranchAuthority } from "./source-control/github-validation-branch.js";

interface AuditMetadata {
  path?: string;
  query?: string;
  sourceControlCapability?: SourceControlCapability;
  targetResource?: string;
  expectedSha?: string;
  resultSha?: string;
  idempotencyOutcome?: "executed" | "completed_replay" | "confirmation_required";
}

interface GitOriginResolver {
  canonicalOriginUrl(workspaceId: string, root?: string, signal?: AbortSignal): Promise<string>;
}

export interface LocalAgentOptions {
  /** Called when a background task's process ends, for example to wake the agent. */
  onBackgroundTaskFinished?: (event: BackgroundTaskFinishedEvent) => void;
  /** Called when a GitHub checks watch ends, for example to wake the agent. */
  onCommitChecksWatchFinished?: (event: GitHubCommitChecksWatchFinishedEvent) => void;
  /**
   * The execution node's update runner, shared by every policy generation of
   * this process so one update is never driven twice. Absent: no mcp_update.
   */
  mcpUpdates?: {
    start(input: { mainSha: string; planId?: string; ownerScope?: string }): Promise<McpUpdateRecord>;
    confirm(updateId: string, confirmationId: string, ownerScope?: string): Promise<McpUpdateRecord>;
    resume(updateId: string, ownerScope?: string): Promise<McpUpdateRecord>;
    read(updateId?: string, ownerScope?: string): Promise<McpUpdateRecord | null>;
  };
  gitRepositoryExecutor?: GitRepositoryExecutor;
  gitOriginResolver?: GitOriginResolver;
  githubExecutor?: GitHubExecutor;
  /** Host-only enrollment. No ambient CLI credentials or default authority. */
  commitBranch?: CommitBranchHost;
  validationBranch?: { ownerScope: string; authority: ValidationBranchAuthority; transport?: typeof fetch };
  /** Test seam for http_get; production uses the public-only HTTPS fetcher. */
  httpGetter?: (input: HttpGetInput, context: OperationContext) => Promise<HttpGetResult>;
  workflowClient?: GitHubWorkflowApiClient;
  commandConfirmationRegistry?: CommandConfirmationRegistry;
  typedConfirmationRegistry?: TypedConfirmationRegistry;
  mutationReceiptStore?: MutationReceiptStore;
  /** Host-owned persistent directory, shared by active and handover runtimes. */
  mutationReceiptStateRoot?: string;
  elevationBroker?: ElevationBroker;
  /** Host-owned control capability: absent unless explicitly enrolled. */
  oracleControl?: OracleControlCallerBinding;
  /** An authenticated companion may send operational telemetry to the cloud. */
  auditSink?: AuditSink;
}

function backgroundTaskAccess(
  context: OperationContext,
): { ownerScope?: string } {
  return context.ownerScope === undefined
    ? {}
    : { ownerScope: context.ownerScope };
}

export class LocalAgent {
  private readonly fileService = new FileService();
  private readonly gitService = new GitService();
  private readonly shellService: ShellService;
  private readonly validationService = new ValidationService();
  private readonly backgroundTaskManager: BackgroundTaskManager;
  private readonly releaseLifecycleService: ReleaseLifecycleService;
  private readonly oracleControlCaller: OracleControlCaller | undefined;
  private readonly serviceControlService = new LinuxServiceControlService();
  private readonly githubChecksWatchManager: GitHubCommitChecksWatchManager;
  private readonly mcpUpdates: LocalAgentOptions["mcpUpdates"];
  private readonly injectedGitRepositoryExecutor: GitRepositoryExecutor | undefined;
  private readonly injectedGitOriginResolver: GitOriginResolver | undefined;
  private readonly commitBranch: LocalAgentOptions["commitBranch"];
  private readonly validationBranch: LocalAgentOptions["validationBranch"];
  private readonly injectedGitHubExecutor: GitHubExecutor | undefined;
  private readonly httpGetter: (input: HttpGetInput, context: OperationContext) => Promise<HttpGetResult>;
  private readonly typedConfirmationRegistry: TypedConfirmationRegistry;
  private readonly injectedMutationReceiptStore: MutationReceiptStore | undefined;
  private readonly mutationReceiptStateRoot: string | undefined;
  private readonly mutationReceiptStores = new Map<string, MutationReceiptStore>();
  private gitRepositoryServicePromise: Promise<GitRepositoryService> | undefined;
  private gitHubExecutorPromise: Promise<GitHubExecutor> | undefined;
  private workflowClientPromise: Promise<GitHubWorkflowApiClient> | undefined;
  private readonly injectedWorkflowClient: GitHubWorkflowApiClient | undefined;

  private constructor(
    private readonly registry: WorkspaceRegistry,
    private readonly audit: AuditSink,
    options: LocalAgentOptions = {},
  ) {
    this.shellService = new ShellService(
      options.elevationBroker,
      options.commandConfirmationRegistry,
    );
    this.injectedGitRepositoryExecutor = options.gitRepositoryExecutor;
    this.injectedGitOriginResolver = options.gitOriginResolver;
    this.injectedGitHubExecutor = options.githubExecutor;
    this.commitBranch = options.commitBranch;
    this.validationBranch = options.validationBranch;
    this.httpGetter = options.httpGetter ?? ((input, context) => httpGet(input, context));
    this.injectedWorkflowClient = options.workflowClient;
    this.typedConfirmationRegistry = options.typedConfirmationRegistry ?? new TypedConfirmationRegistry();
    this.injectedMutationReceiptStore = options.mutationReceiptStore;
    this.mutationReceiptStateRoot = options.mutationReceiptStateRoot;
    this.backgroundTaskManager = new BackgroundTaskManager({
      stateDirectory: resolveBackgroundTaskStateDirectory(),
      ...(options.onBackgroundTaskFinished === undefined
        ? {}
        : { onTaskFinished: options.onBackgroundTaskFinished }),
      runner: {
        start: (input, signal, execution) => {
          const workspace = this.registry.get(input.workspaceId);
          return this.shellService.runAuthorizedCommandToFiles(
            workspace,
            input,
            {
              stdoutPath: execution.stdoutPath,
              stderrPath: execution.stderrPath,
              onPid: execution.onPid,
              interactive: execution.interactive,
              onStdinControl: execution.onStdinControl,
              ...(execution.transformOutput === undefined
                ? {}
                : { transformOutput: execution.transformOutput }),
            },
            signal,
          );
        },
        terminate: terminateProcessTreeByPid,
      },
    });
    this.oracleControlCaller = options.oracleControl === undefined
      ? undefined : new OracleControlCaller(options.oracleControl);
    this.releaseLifecycleService = new ReleaseLifecycleService(
      this.shellService,
      this.backgroundTaskManager,
    );
    this.githubChecksWatchManager = new GitHubCommitChecksWatchManager({
      stateDirectory: path.join(resolveBackgroundTaskStateDirectory(), "github-check-watches"),
      poll: (input, context) => this.githubGetCommitChecks(input, context),
      ...(options.onCommitChecksWatchFinished === undefined
        ? {}
        : { onFinished: options.onCommitChecksWatchFinished }),
    });
    this.mcpUpdates = options.mcpUpdates;
  }

  static async create(
    policyPath: string,
    options: LocalAgentOptions = {},
  ): Promise<LocalAgent> {
    const registry = await WorkspaceRegistry.load(policyPath);
    return LocalAgent.createFromRegistry(registry, options);
  }

  static async createFromPolicy(
    policy: PolicyFile,
    options: LocalAgentOptions = {},
  ): Promise<LocalAgent> {
    const registry = await WorkspaceRegistry.fromPolicy(policy);
    return LocalAgent.createFromRegistry(registry, options);
  }


  private static async createFromRegistry(
    registry: WorkspaceRegistry,
    options: LocalAgentOptions,
  ): Promise<LocalAgent> {
    const audit = options.auditSink === undefined
      ? await AuditLogger.create(registry.all())
      : detachedAuditSink(options.auditSink);
    const agent = new LocalAgent(registry, audit, options);
    await agent.githubChecksWatchManager.recover();
    return agent;
  }

  /**
   * Opt-in lifecycle integration for a trusted local service only.
   * Creating LocalAgent never autostarts a campaign or broadens MCP tools.
   * The caller must provide code-owned typed bindings and explicit state root.
   */
  createTrustedCampaignHost(
    enrollments: readonly TrustedCampaignEnrollment[],
    options: TrustedCampaignHostOptions,
  ): TrustedCampaignAgentLifecycle {
    return new TrustedCampaignAgentLifecycle(this, enrollments, options);
  }

  /**
   * Trusted-process startup hook. The on-disk catalog holds only enrollment
   * identity/digests, never executable commands or credentials. Fresh code
   * factories are mandatory on every restart. No execution until serve().
   */
  async createTrustedCampaignHostFromCatalog(
    catalog: TrustedCampaignEnrollmentCatalog,
    factories: TrustedCampaignBindingFactories,
    options: TrustedCampaignHostOptions,
  ): Promise<TrustedCampaignAgentLifecycle> {
    const enrollments = await catalog.load(this, factories);
    if (enrollments.length === 0) {
      throw new Error("CAMPAIGN_CATALOG_EMPTY: no authorized enrollments");
    }
    return this.createTrustedCampaignHost(enrollments, options);
  }

  resolveWorkspaceConcurrencyKey(workspaceId: string): string {
    const workspace = this.registry.get(workspaceId);
    const canonical = path.resolve(workspace.canonicalRootPath);
    return process.platform === "win32"
      ? canonical.toLocaleLowerCase("en-US")
      : canonical;
  }

  async listWorkspaces(context: OperationContext = {}): Promise<WorkspaceSummary[]> {
    const startedAt = performance.now();
    try {
      const result = this.registry.listEnabled();
      await this.audit.write({
        timestamp: new Date().toISOString(),
        operation: "listWorkspaces",
        workspaceId: "-",
        ...(context.correlationId === undefined
          ? {}
          : { correlationId: context.correlationId }),
        resultSize: serializedSize(result),
        durationMs: elapsed(startedAt),
        status: "allowed",
      });
      return result;
    } catch (error) {
      const appError = asAppError(error);
      await this.audit.write({
        timestamp: new Date().toISOString(),
        operation: "listWorkspaces",
        workspaceId: "-",
        ...(context.correlationId === undefined
          ? {}
          : { correlationId: context.correlationId }),
        durationMs: elapsed(startedAt),
        status: "error",
        reason: appError.code,
        ...(appError.lifecycle === undefined
          ? {}
          : { lifecycle: appError.lifecycle }),
      });
      throw appError;
    }
  }

  async listWorkspaceRoots(
    input: ListWorkspaceRootsInput,
    context: OperationContext = {},
  ): Promise<ListWorkspaceRootsResult> {
    return this.runValidatedAudited(
      "listWorkspaceRoots",
      "list",
      listWorkspaceRootsInputSchema,
      input,
      context,
      () => ({}),
      (workspace, _parsed, activeContext) =>
        this.fileService.listWorkspaceRoots(workspace, activeContext.signal),
    );
  }

  async listFiles(
    input: ListFilesInput,
    context: OperationContext = {},
  ): Promise<ListFilesResult> {
    return this.runValidatedAudited(
      "listFiles",
      "list",
      listFilesInputSchema,
      input,
      context,
      (parsed) => (parsed.root === undefined ? {} : { path: parsed.root }),
      (workspace, parsed, activeContext) =>
        this.fileService.listFiles(workspace, parsed, activeContext.signal),
    );
  }

  async readFile(
    input: ReadFileInput,
    context: OperationContext = {},
  ): Promise<ReadFileResult> {
    return this.runValidatedAudited(
      "readFile",
      "read",
      readFileInputSchema,
      input,
      context,
      (parsed) => ({ path: parsed.path }),
      (workspace, parsed) => this.fileService.readFile(workspace, parsed),
    );
  }

  async readBinaryFile(
    input: ReadBinaryFileInput,
    context: OperationContext = {},
  ): Promise<ReadBinaryFileResult> {
    return this.runValidatedAudited(
      "readBinaryFile",
      "read",
      readBinaryFileInputSchema,
      input,
      context,
      (parsed) => ({ path: parsed.path }),
      (workspace, parsed) => this.fileService.readBinaryFile(workspace, parsed),
    );
  }

  async writeFile(
    input: WriteFileInput,
    context: OperationContext = {},
  ): Promise<WriteFileResult> {
    return this.runValidatedAudited(
      "writeFile",
      "write",
      writeFileInputSchema,
      input,
      context,
      (parsed) => ({ path: parsed.path,
        ...(typeof parsed.expectedSha256 === "string" ? { expectedSha: parsed.expectedSha256 } : {}),
        ...(parsed.sourcePath === undefined && parsed.backupPath === undefined ? {} : {
          query: JSON.stringify({ sourcePath: parsed.sourcePath, backupPath: parsed.backupPath }),
        }),
      }),
      (workspace, parsed, activeContext) => this.fileService.writeFile(workspace, parsed, activeContext.signal),
    );
  }

  async patchFile(
    input: PatchFileInput,
    context: OperationContext = {},
  ): Promise<PatchFileResult> {
    return this.runValidatedAudited(
      "patchFile",
      "write",
      patchFileInputSchema,
      input,
      context,
      (parsed) => ({ path: parsed.path }),
      (workspace, parsed, activeContext) => this.fileService.patchFile(workspace, parsed, activeContext.signal),
    );
  }

  async deleteFile(
    input: DeleteFileInput,
    context: OperationContext = {},
  ): Promise<DeleteFileResult> {
    return this.runValidatedAudited(
      "deleteFile",
      "write",
      deleteFileInputSchema,
      input,
      context,
      (parsed) => ({ path: parsed.path }),
      (workspace, parsed, activeContext) => this.fileService.deleteFile(workspace, parsed, activeContext.signal),
    );
  }

  async getReleaseState(
    input: GetReleaseStateInput,
    context: OperationContext = {},
  ): Promise<GetReleaseStateResult> {
    return this.runValidatedAudited(
      "getReleaseState",
      "read",
      getReleaseStateInputSchema,
      input,
      context,
      () => ({}),
      (workspace) => this.releaseLifecycleService.getState(workspace),
    );
  }

  /** Private typed binding for the future unified release tool. No MCP catalog
   * entry or automatic dispatch is created by this enrollment. */
  async oracleReleaseAdvance(
    input: OracleControlCallerInput,
    context: OperationContext = {},
  ): Promise<OracleReleaseAdvanceResult> {
    const schema = {safeParse:(value:unknown) => {
      try {
        if(!value || typeof value!=="object" || Array.isArray(value) ||
          Object.keys(value).length!==5 || !Object.hasOwn(value,"workspaceId") ||
          (value as {workspaceId?:unknown}).workspaceId!=="mcp-access-stack") {
          return {success:false as const};
        }
        const v=value as OracleControlCallerInput;
        const parsed=parseOracleControlAdvance({
          runId:v.runId,expectedSourceSha:v.expectedSourceSha,
          expectedLastSeq:v.expectedLastSeq,operationId:v.operationId,
        });
        return {success:true as const,data:{workspaceId:v.workspaceId,...parsed}};
      } catch {return {success:false as const};}
    }};
    return this.runValidatedAudited(
      "oracleReleaseAdvance","shell",schema,input,context,
      parsed=>({query:parsed.operationId,
        targetResource:`oracle:${parsed.workspaceId}:run/${parsed.runId}`,
        expectedSha:parsed.expectedSourceSha}),
      async(workspace,parsed,activeContext)=>{
        if(!this.oracleControlCaller ||
          workspace.id!=="mcp-access-stack" ||
          workspace.permissionProfile!=="full-repo-write" ||
          workspace.confirmationMode!=="trusted-workspace") {
          throw new AppError("CAPABILITY_UNSUPPORTED",
            "Oracle control is not enrolled for this trusted workspace.");
        }
        return oracleReleaseAdvanceResultSchema.parse(await this.oracleControlCaller.advance(
          parsed,this.mutationReceiptStoreFor(workspace),activeContext));
      },
    );
  }

  /** The execution node publishes MAIN to itself; see McpUpdateRunner. */
  async mcpUpdate(input: McpUpdateInput, context: OperationContext = {}): Promise<McpUpdateResult> {
    return this.runValidatedAudited(
      "mcpUpdate", "shell", mcpUpdateInputSchema, input, context,
      (parsed) => ({ query: parsed.action, ...(parsed.action === "start" ? { expectedSha: parsed.expectedMainSha } : {}) }),
      async (workspace, parsed) => {
        const updates = this.mcpUpdates;
        if (!updates || workspace.id !== MCP_UPDATE_WORKSPACE || workspace.permissionProfile !== "full-repo-write" ||
            workspace.confirmationMode !== "trusted-workspace") {
          throw new AppError("CAPABILITY_UNSUPPORTED", "mcp_update runs only on the trusted execution node workspace.");
        }
        try {
          const record = parsed.action === "start"
            ? await updates.start({ mainSha: parsed.expectedMainSha, ...(parsed.planId === undefined ? {} : { planId: parsed.planId }),
              ...(context.ownerScope === undefined ? {} : { ownerScope: context.ownerScope }) })
            : parsed.action === "confirm"
              ? await updates.confirm(parsed.updateId, parsed.confirmationId, context.ownerScope)
              : parsed.action === "resume"
                ? await updates.resume(parsed.updateId, context.ownerScope)
                : await updates.read(parsed.updateId, context.ownerScope);
          return mcpUpdateResultSchema.parse({ update: record === null ? null : publicMcpUpdate(record) });
        } catch (error) {
          if (error instanceof Error && "code" in error && typeof error.code === "string" && !(error instanceof AppError)) {
            const code = error.code === "INVALID_ARGUMENT" ? "INVALID_ARGUMENT" : error.code === "NOT_FOUND" ? "EXECUTION_NOT_FOUND" : "EXECUTION_STATE_INVALID";
            throw new AppError(code, `${error.code}: ${error.message}`);
          }
          throw error;
        }
      },
    );
  }

  /** tooling/release/edge-catalog-rollout.json of MAIN, read for mcp_update. */
  async readEdgeCatalogRollout(sha: string): Promise<EdgeRolloutTarget> {
    const client = await this.getGitHubWorkflowApiClient() as Partial<Pick<GitHubHttpClient, "readRepositoryResource">>;
    if (!client.readRepositoryResource) throw new AppError("CAPABILITY_UNSUPPORTED", "Repository contents unavailable.");
    const file = await client.readRepositoryResource(MCP_UPDATE_OWNER, MCP_UPDATE_REPOSITORY,
      ["contents", "tooling", "release", "edge-catalog-rollout.json"], { ref: sha }) as { content?: unknown; encoding?: unknown };
    if (typeof file.content !== "string" || file.encoding !== "base64") throw new AppError("INTERNAL_ERROR", "Unreadable rollout file.");
    const rollout = JSON.parse(Buffer.from(file.content, "base64").toString("utf8")) as Record<string, unknown>;
    const revision = /^[0-9a-f]{64}$/u;
    if (typeof rollout.origin !== "string" || !rollout.origin.startsWith("https://") ||
        typeof rollout.previousRevision !== "string" || !revision.test(rollout.previousRevision) ||
        typeof rollout.targetRevision !== "string" || !revision.test(rollout.targetRevision) ||
        typeof rollout.previousToolCount !== "number" || !Number.isSafeInteger(rollout.previousToolCount) || rollout.previousToolCount < 1 ||
        typeof rollout.targetToolCount !== "number" || !Number.isSafeInteger(rollout.targetToolCount) || rollout.targetToolCount < 1 ||
        (rollout.mode !== undefined && rollout.mode !== "catalog" && rollout.mode !== "code-only") ||
        (rollout.mode === "code-only"
          ? rollout.previousRevision !== rollout.targetRevision || rollout.previousToolCount !== rollout.targetToolCount
          : rollout.previousRevision === rollout.targetRevision)) {
      throw new AppError("INTERNAL_ERROR", "edge-catalog-rollout.json has an invalid contract transition or mode.");
    }
    // requiredTools is only a subset. Its omissions cannot establish
    // that an existing code-only deployment has no protected bindings.
    return { origin: rollout.origin, previousRevision: rollout.previousRevision,
      ...(rollout.mode === "code-only" ? { requiresGuardedEdge: true } : {}),
      targetRevision: rollout.targetRevision, targetToolCount: rollout.targetToolCount,
      ...(rollout.mode === "catalog" || rollout.mode === "code-only" ? { mode: rollout.mode } : {}) };
  }

  async prepareRelease(
    input: PrepareReleaseInput,
    context: OperationContext = {},
  ): Promise<PrepareReleaseResult> {
    return this.runValidatedAudited(
      "prepareRelease",
      "shell",
      prepareReleaseInputSchema,
      input,
      context,
      (parsed) => ({ query: parsed.tag }),
      async (workspace, parsed, activeContext) => {
        const repository = await this.canonicalGitHubRepository(
          workspace.id,
          ".",
          activeContext.signal,
        );
        if (repository === undefined) {
          throw new AppError(
            "CAPABILITY_UNSUPPORTED",
            "Release preparation requires the canonical workspace origin to be a GitHub repository.",
          );
        }
        return this.releaseLifecycleService.prepare(
          workspace,
          repository,
          parsed,
          activeContext,
        );
      },
    );
  }

  async promoteRelease(
    input: PromoteReleaseInput,
    context: OperationContext = {},
  ): Promise<PromoteReleaseResult> {
    return this.runValidatedAudited(
      "promoteRelease",
      "shell",
      promoteReleaseInputSchema,
      input,
      context,
      (parsed) => ({ query: parsed.releaseId }),
      (workspace, parsed, activeContext) =>
        this.releaseLifecycleService.promote(workspace, parsed, activeContext),
    );
  }

  async archiveReleaseCandidate(input: ArchiveReleaseCandidateInput, context: OperationContext = {}): Promise<ArchiveReleaseCandidateResult> {
    return this.runValidatedAudited(
      "archiveReleaseCandidate", "shell", archiveReleaseCandidateInputSchema, input, context,
      parsed => ({ query: parsed.operationId, targetResource: "oracle-release-candidate:" + parsed.releaseId }),
      (workspace, parsed, activeContext) => this.releaseLifecycleService.archive(workspace, parsed, activeContext),
    );
  }

  async pruneReleases(input: PruneReleasesInput, context: OperationContext = {}): Promise<PruneReleasesResult> {
    return this.runValidatedAudited(
      "pruneReleases", "shell", pruneReleasesInputSchema, input, context,
      (parsed) => ({ query: parsed.operationId, targetResource: "oracle-release-retention" }),
      (workspace, parsed, activeContext) => this.releaseLifecycleService.prune(workspace, parsed, activeContext.signal),
    );
  }

  async runValidation(
    input: RunWorkspaceValidationInput,
    context: OperationContext = {},
  ): Promise<RunWorkspaceValidationResult> {
    return this.runValidatedAudited(
      "runValidation",
      "shell",
      runWorkspaceValidationInputSchema,
      input,
      context,
      (parsed) => ({ path: parsed.root, query: parsed.validation }),
      (workspace, parsed, activeContext) =>
        this.validationService.run(workspace, parsed, activeContext.signal),
    );
  }

  async runCommand(
    input: RunCommandInput,
    context: OperationContext = {},
  ): Promise<RunCommandResult> {
    return this.runValidatedAudited(
      "runCommand",
      "shell",
      runCommandInputSchema,
      input,
      context,
      (parsed) => (parsed.cwd === undefined ? {} : { path: parsed.cwd }),
      (workspace, parsed, activeContext) =>
        this.shellService.runCommand(workspace, parsed, activeContext),
    );
  }

  async oracleListInstances(
    input: OracleListInstancesInput,
    context: OperationContext = {},
  ): Promise<OracleListInstancesResult> {
    return this.runValidatedAudited(
      "oracleListInstances", "read", oracleListInstancesInputSchema, input, context,
      (parsed) => ({ targetResource: "oci:instances", query: parsed.scope }),
      (_workspace, parsed, activeContext) =>
        new OracleInstanceInventoryService().list(parsed, activeContext.signal),
    );
  }

  async oracleDiskAudit(
    input: OracleDiskAuditInput,
    context: OperationContext = {},
  ): Promise<OracleDiskAuditResult> {
    return this.runValidatedAudited(
      "oracleDiskAudit", "read", oracleDiskAuditInputSchema, input, context,
      (parsed) => ({ targetResource: "oracle:host-disk", query: `${parsed.group}:${parsed.start}` }),
      (_workspace, parsed, activeContext) =>
        new OracleDiskAuditService().audit(parsed, activeContext.signal),
    );
  }

  async oracleDiskAuditProvision(
    input: OracleDiskAuditProvisionInput,
    context: OperationContext = {},
  ): Promise<OracleDiskAuditProvisionResult> {
    return this.runValidatedAudited(
      "oracleDiskAuditProvision", input.action === "inspect" ? "read" : "write",
      oracleDiskAuditProvisionInputSchema, input, context,
      (parsed) => ({ targetResource: "oracle:disk-audit-provision", query: parsed.action }),
      (_workspace, parsed, activeContext) =>
        new OracleDiskAuditProvisionService().execute(parsed, activeContext.signal),
    );
  }

  async credentialServiceProvision(input: CredentialServiceProvisionInput, context: OperationContext = {}): Promise<CredentialServiceProvisionResult> {
    return this.runValidatedAudited("credentialServiceProvision", input.action === "inspect" ? "read" : "write",
      credentialServiceProvisionInputSchema, input, context,
      parsed => ({ targetResource: "oracle:credential-qualification-provision", query: parsed.action }),
      (_workspace, parsed, activeContext) => new CredentialServiceProvision().execute(parsed, activeContext.signal));
  }

  async oracleAdmin(input: OracleAdminInput, context: OperationContext = {}): Promise<OracleAdminResult> {
    return this.runValidatedAudited("oracleAdmin", input.action === "submit" ? "shell" : "read",
      oracleAdminInputSchema, input, context,
      parsed => ({ targetResource: "oracle:auxiliary:admin", query: parsed.operationId }),
      (_workspace, parsed, activeContext) => new OracleAdminService().execute(parsed, activeContext.signal));
  }

  async remoteHostEnrollment(input: RemoteHostEnrollmentInput, context: OperationContext = {}): Promise<RemoteHostEnrollmentResult> {
    return this.runValidatedAudited("remoteHostEnrollment", input.action === "inspect" || input.action === "status" ? "read" : "shell",
      remoteHostEnrollmentInputSchema, input, context,
      parsed => ({ targetResource: "host:enrollment", query: parsed.operationId }),
      (_workspace, parsed, activeContext) => new RemoteHostEnrollmentService().execute(parsed, activeContext.signal));
  }

  async remoteHostAdmin(input: RemoteHostAdminInput, context: OperationContext = {}): Promise<RemoteHostAdminResult> {
    return this.runValidatedAudited("remoteHostAdmin", input.action === "submit" ? "shell" : "read",
      remoteHostAdminInputSchema, input, context,
      parsed => ({ targetResource: "host:" + parsed.target + ":" + parsed.operation, query: parsed.operationId }),
      (_workspace, parsed, activeContext) => new RemoteHostAdminService().execute(parsed, activeContext.signal));
  }

  async oracleAptMaintenance(
    input: OracleAptMaintenanceInput,
    context: OperationContext = {},
  ): Promise<OracleAptMaintenanceResult> {
    return this.runValidatedAudited(
      "oracleAptMaintenance", input.action === "apply" ? "shell" : "read",
      oracleAptMaintenanceInputSchema, input, context,
      (parsed) => ({ targetResource: "oracle:apt-maintenance", query: parsed.action === "plan" ? parsed.operation : parsed.operationId }),
      (_workspace, parsed, activeContext) =>
        new OracleAptMaintenanceService().execute(parsed, activeContext.signal),
    );
  }

  async serviceGetStatus(
    input: ServiceGetStatusInput,
    context: OperationContext = {},
  ): Promise<ManagedServiceSnapshot> {
    return this.runValidatedAudited(
      "serviceGetStatus",
      "read",
      serviceGetStatusInputSchema,
      input,
      context,
      (parsed) => ({ targetResource: parsed.serviceName }),
      (_workspace, parsed, activeContext) =>
        this.serviceControlService.getStatus(parsed.serviceName, activeContext.signal, parsed.diagnostics),
    );
  }

  async serviceStart(
    input: ServiceStartInput,
    context: OperationContext = {},
  ): Promise<ServiceStartResult> {
    return this.runValidatedAudited(
      "serviceStart",
      "shell",
      serviceStartInputSchema,
      input,
      context,
      (parsed) => ({
        targetResource: parsed.serviceName,
        query: parsed.operationId,
      }),
      (_workspace, parsed, activeContext) =>
        this.serviceControlService.start(parsed, activeContext.signal),
    );
  }

  async workspaceInstallDependencies(input: WorkspaceDependencyInstallInput,
    context: OperationContext = {}): Promise<StartBackgroundTaskResult> {
    return this.runValidatedAudited("workspaceInstallDependencies", "shell", workspaceDependencyInstallInputSchema,
      input, context, (parsed) => ({ path: parsed.root, query: parsed.action, targetResource: parsed.operationId }),
      async (workspace, parsed, activeContext) => {
        await authorizeDependencyRoot(workspace, parsed);
        const taskInput: StartBackgroundTaskInput = {
          workspaceId: workspace.id,
          operation: "workspace_install_dependencies:" + parsed.action,
          command: "typed npm " + parsed.action + " " + parsed.expectedManifestSha256 + " " + (parsed.expectedLockSha256 ?? "absent"),
          cwd: parsed.root, shell: "bash", timeoutMs: 300_000,
        };
        const access = backgroundTaskAccess(activeContext);
        const store = this.mutationReceiptStoreFor(workspace);
        const identity = {
          workspaceId: workspace.id, operation: "workspace_install_dependencies" as const,
          targetResource: parsed.root,
          canonicalArgumentsDigest: canonicalSourceControlArgumentsDigest(parsed),
          idempotencyKey: createHash("sha256").update("workspace_install_dependencies:" + parsed.operationId).digest("hex"),
        };
        const reservation = await store.reserve(identity);
        if (reservation.disposition !== "execute") {
          const task = await this.backgroundTaskManager.getTypedTask(taskInput, parsed.operationId, access);
          if (!task) throw new AppError("EXECUTION_OUTCOME_UNKNOWN", "Dependency operation receipt exists without a retained task; inspect before retrying.");
          return { status: "background_task_started" as const, task };
        }
        await store.markExecuting(identity);
        try {
          const task = await this.backgroundTaskManager.startTypedTask(taskInput, parsed.operationId,
            createDependencyInstallRunner(workspace, parsed), access);
          await store.markCompleted(identity, { taskId: task.id });
          return { status: "background_task_started" as const, task };
        } catch (error) {
          await store.markReconciliationRequired(identity);
          throw error;
        }
      });
  }

  async startBackgroundTask(
    input: StartBackgroundTaskInput,
    context: OperationContext = {},
  ): Promise<StartBackgroundTaskResult> {
    return this.runValidatedAudited(
      "startBackgroundTask",
      "shell",
      startBackgroundTaskInputSchema,
      input,
      context,
      (parsed) => ({ path: parsed.cwd ?? ".", query: parsed.operation }),
      async (workspace, parsed, activeContext) => {
        const authorization = await this.shellService.authorizeBackgroundCommand(
          workspace,
          parsed,
          activeContext.signal,
        );
        if ("status" in authorization) return authorization;
        return {
          status: "background_task_started" as const,
          task: await this.backgroundTaskManager.start_background_task(
            {
              workspaceId: parsed.workspaceId,
              operation: parsed.operation,
              command: parsed.command,
              shell: parsed.shell,
              cwd: authorization.logicalCwd,
              timeoutMs: parsed.timeoutMs,
              interactive: parsed.interactive,
            },
            backgroundTaskAccess(activeContext),
          ),
        };
      },
    );
  }

  async getBackgroundTask(
    input: GetBackgroundTaskInput,
    context: OperationContext = {},
  ): Promise<BackgroundTaskResult> {
    return this.runValidatedAudited(
      "getBackgroundTask",
      "read",
      getBackgroundTaskInputSchema,
      input,
      context,
      (parsed) => ({ query: parsed.id }),
      async (_workspace, parsed, activeContext) => {
        const task = await this.backgroundTaskManager.get_background_task(
          parsed.id,
          backgroundTaskAccess(activeContext),
        );
        return { task: task?.workspaceId === parsed.workspaceId ? task : null };
      },
    );
  }

  async waitBackgroundTask(
    input: WaitBackgroundTaskInput,
    context: OperationContext = {},
  ): Promise<BackgroundTaskWaitResult> {
    return this.runValidatedAudited(
      "waitBackgroundTask",
      "read",
      waitBackgroundTaskInputSchema,
      input,
      context,
      (parsed) => ({ query: parsed.id }),
      async (_workspace, parsed, activeContext) => {
        const access = backgroundTaskAccess(activeContext);
        const current = await this.backgroundTaskManager.get_background_task(
          parsed.id,
          access,
        );
        if (current?.workspaceId !== parsed.workspaceId) {
          return { task: null, logs: null, timedOut: false, elapsedMs: 0 };
        }
        return this.backgroundTaskManager.wait_background_task(
          parsed.id,
          {
            timeoutMs: parsed.timeoutMs,
            maxBytes: parsed.maxBytes,
            ...(activeContext.signal === undefined
              ? {}
              : { signal: activeContext.signal }),
          },
          access,
        );
      },
    );
  }

  async listBackgroundTasks(
    input: ListBackgroundTasksInput,
    context: OperationContext = {},
  ): Promise<BackgroundTaskListResult> {
    return this.runValidatedAudited(
      "listBackgroundTasks",
      "read",
      listBackgroundTasksInputSchema,
      input,
      context,
      () => ({}),
      async (_workspace, parsed, activeContext) => ({
        tasks: await this.backgroundTaskManager.list_background_tasks(
          {
            workspaceId: parsed.workspaceId,
            ...(parsed.state === undefined ? {} : { state: parsed.state }),
          },
          backgroundTaskAccess(activeContext),
        ),
      }),
    );
  }

  async cancelBackgroundTask(
    input: CancelBackgroundTaskInput,
    context: OperationContext = {},
  ): Promise<BackgroundTaskResult> {
    return this.runValidatedAudited(
      "cancelBackgroundTask",
      "shell",
      cancelBackgroundTaskInputSchema,
      input,
      context,
      (parsed) => ({ query: parsed.id }),
      async (_workspace, parsed, activeContext) => {
        const access = backgroundTaskAccess(activeContext);
        const current = await this.backgroundTaskManager.get_background_task(
          parsed.id,
          access,
        );
        if (current?.workspaceId !== parsed.workspaceId) return { task: null };
        return {
          task: await this.backgroundTaskManager.cancel_background_task(
            parsed.id,
            access,
          ),
        };
      },
    );
  }

  async readBackgroundTaskLogs(
    input: ReadBackgroundTaskLogsInput,
    context: OperationContext = {},
  ): Promise<BackgroundTaskLogsLookupResult> {
    return this.runValidatedAudited(
      "readBackgroundTaskLogs",
      "read",
      readBackgroundTaskLogsInputSchema,
      input,
      context,
      (parsed) => ({ query: parsed.id }),
      async (_workspace, parsed, activeContext) => {
        const access = backgroundTaskAccess(activeContext);
        const current = await this.backgroundTaskManager.get_background_task(
          parsed.id,
          access,
        );
        if (current?.workspaceId !== parsed.workspaceId) return { logs: null };
        return {
          logs: await this.backgroundTaskManager.read_background_task_logs(
            parsed.id,
            parsed.maxBytes,
            access,
          ),
        };
      },
    );
  }

  async writeBackgroundTaskStdin(
    input: WriteBackgroundTaskStdinInput,
    context: OperationContext = {},
  ): Promise<BackgroundTaskStdinResult> {
    return this.runValidatedAudited(
      "writeBackgroundTaskStdin",
      "shell",
      writeBackgroundTaskStdinInputSchema,
      input,
      context,
      (parsed) => ({ query: parsed.id }),
      async (_workspace, parsed, activeContext) => {
        const access = backgroundTaskAccess(activeContext);
        const current = await this.backgroundTaskManager.get_background_task(
          parsed.id,
          access,
        );
        if (current?.workspaceId !== parsed.workspaceId) {
          return { task: null, bytesWritten: 0, stdinClosed: false };
        }
        return this.backgroundTaskManager.write_background_task_stdin(
          parsed.id,
          parsed.input,
          parsed.close,
          access,
        );
      },
    );
  }

  async readBackgroundTaskOutput(
    input: ReadBackgroundTaskOutputInput,
    context: OperationContext = {},
  ): Promise<BackgroundTaskOutputResult> {
    return this.runValidatedAudited(
      "readBackgroundTaskOutput",
      "read",
      readBackgroundTaskOutputInputSchema,
      input,
      context,
      (parsed) => ({ query: parsed.id }),
      async (_workspace, parsed, activeContext) => {
        const access = backgroundTaskAccess(activeContext);
        const current = await this.backgroundTaskManager.get_background_task(
          parsed.id,
          access,
        );
        if (current?.workspaceId !== parsed.workspaceId) {
          return { task: null, stdout: null, stderr: null };
        }
        return this.backgroundTaskManager.read_background_task_output(
          parsed.id,
          {
            stdoutOffset: parsed.stdoutOffset,
            stderrOffset: parsed.stderrOffset,
            maxBytes: parsed.maxBytes,
          },
          access,
        );
      },
    );
  }

  async searchFiles(
    input: SearchFilesInput,
    context: OperationContext = {},
  ): Promise<SearchFilesResult> {
    return this.runValidatedAudited(
      "searchFiles",
      "search",
      searchFilesInputSchema,
      input,
      context,
      (parsed) => ({
        ...(parsed.root === undefined ? {} : { path: parsed.root }),
        query: parsed.query,
      }),
      (workspace, parsed, activeContext) =>
        this.fileService.searchFiles(workspace, parsed, activeContext.signal),
    );
  }

  async gitReceiptInventory(
    input: GitReceiptInventoryInput,
    context: OperationContext = {},
  ): Promise<GitReceiptInventoryResult> {
    return this.runValidatedAudited(
      "gitReceiptInventory", "read", gitReceiptInventoryInputSchema, input, context,
      () => ({}),
      async (workspace, parsed) => {
        if (workspace.workspaceKind === "aggregate") return { state: "unsupported" };
        const store = this.mutationReceiptStoreFor(workspace);
        if (!(store instanceof FileMutationReceiptStore)) return { state: "unsupported" };
        const result = await store.inventory({ includePendingOperations: parsed.includePendingOperations === true });
        if (result.state === "blocked" && !parsed.includeIdentityDetail) {
          const { state, reason, diagnostic } = result;
          return parsed.includeDiagnostic && diagnostic ? { state, reason, diagnostic } : { state, reason };
        }
        if (result.state !== "ready") return result;
        // Do not expose the local fingerprint, paths, or receipt identities.
        return gitReceiptInventoryResultSchema.parse({
          state: result.state, layout: result.layout, count: result.count, counts: result.counts,
          ...(result.pendingByOperation === undefined ? {} : { pendingByOperation: result.pendingByOperation }),
        });
      },
    );
  }

  /** Internal companion read; public calls are resolved by the Edge audit authority. */
  async gitReceiptOriginProbe(
    input: GitReceiptOriginProbeInput,
    context: OperationContext = {},
  ): Promise<GitReceiptOriginProbeResult> {
    return this.runValidatedAudited(
      "gitReceiptOriginProbe", "read", gitReceiptOriginProbeInputSchema, input, context,
      () => ({}),
      async (workspace, _parsed, activeContext) => {
        if (workspace.workspaceKind === "aggregate") return { state: "unavailable" };
        const store = this.mutationReceiptStoreFor(workspace);
        if (!(store instanceof FileMutationReceiptStore)) return { state: "unavailable" };
        const repository = await this.canonicalGitHubRepository(workspace.id, ".", activeContext.signal);
        if (!repository) return { state: "scope_unresolved" };
        const probe = await store.legacyOriginProbe(repository);
        if (repository !== await this.canonicalGitHubRepository(workspace.id, ".", activeContext.signal)) {
          return { state: "scope_unresolved" };
        }
        return gitReceiptOriginProbeResultSchema.parse(probe);
      },
    );
  }

  /** A private read-only page, encrypted for the admission reader. */
  async receiptSnapshotPage(input: import("@vs-code-gpt/shared").ReceiptSnapshotPageInput,
    context: OperationContext = {}): Promise<import("@vs-code-gpt/shared").ReceiptSnapshotPageResult> {
    const { receiptSnapshotPageInputSchema, sealReceiptSnapshotPage } = await import("@vs-code-gpt/shared");
    return this.runValidatedAudited("receiptSnapshotPage", "read", receiptSnapshotPageInputSchema, input, context,
      () => ({}), async (workspace, parsed, activeContext) => {
        const unavailable = { state: "unavailable" as const };
        if (workspace.workspaceKind === "aggregate" || !activeContext.ownerScope?.startsWith("user:") ||
            !path.isAbsolute(parsed.materializationPath) || path.relative(workspace.canonicalRootPath, parsed.materializationPath) !== "" ||
            (parsed.layout === "unattributed-legacy" && process.platform !== "win32")) return unavailable;
        const store = this.mutationReceiptStoreFor(workspace);
        if (!(store instanceof FileMutationReceiptStore)) return unavailable;
        const expected = parsed.canonicalRepository.toLowerCase();
        try {
          if ((await this.canonicalGitHubRepository(workspace.id, ".", activeContext.signal))?.toLowerCase() !== expected) return unavailable;
          const snapshot = parsed.layout === "external"
            ? await store.fencedSnapshotForMigration(parsed.digest)
            : await store.snapshotForUnattributedLegacyRehearsal(parsed.digest);
          if (snapshot.layout !== parsed.layout || snapshot.digest !== parsed.digest ||
              ("workspaceId" in snapshot ? snapshot.workspaceId : snapshot.observedWorkspaceId) !== workspace.id ||
              (await this.canonicalGitHubRepository(workspace.id, ".", activeContext.signal))?.toLowerCase() !== expected ||
              activeContext.signal?.aborted) return unavailable;
          return sealReceiptSnapshotPage(parsed, activeContext.ownerScope.slice("user:".length), { ...snapshot, layout: parsed.layout });
        } catch { return unavailable; }
      });
  }

  /** Verify an already durable fence; never create one or transfer receipt bytes. */
  async gitReceiptFenceProbe(
    input: GitReceiptFenceProbeInput,
    context: OperationContext = {},
  ): Promise<GitReceiptFenceProbeResult> {
    return this.runValidatedAudited(
      "gitReceiptFenceProbe", "read", gitReceiptFenceProbeInputSchema, input, context,
      () => ({}),
      async (workspace, parsed, activeContext) => {
        const unavailable = { state: "unavailable" as const };
        if (workspace.workspaceKind === "aggregate" || !activeContext.ownerScope?.startsWith("user:")) return unavailable;
        // The registered path is an additional binding, not a path to open.
        if (!path.isAbsolute(parsed.materializationPath) ||
            path.relative(workspace.canonicalRootPath, parsed.materializationPath) !== "") return unavailable;
        const store = this.mutationReceiptStoreFor(workspace);
        if (!(store instanceof FileMutationReceiptStore)) return unavailable;
        const expected = parsed.canonicalRepository.toLowerCase();
        const repository = await this.canonicalGitHubRepository(workspace.id, ".", activeContext.signal);
        if (repository?.toLowerCase() !== expected) return unavailable;
        try {
          const snapshot = await store.fencedSnapshotForMigration(parsed.digest);
          if (snapshot.layout !== "external" || snapshot.workspaceId !== workspace.id ||
              snapshot.digest !== parsed.digest ||
              (await this.canonicalGitHubRepository(workspace.id, ".", activeContext.signal))?.toLowerCase() !== expected ||
              activeContext.signal?.aborted) return unavailable;
          return gitReceiptFenceProbeResultSchema.parse({ state: "verified", workspaceId: workspace.id,
            canonicalRepository: expected, digest: snapshot.digest, count: snapshot.files.length });
        } catch {
          return unavailable;
        }
      },
    );
  }

  async inspectGit(
    input: InspectGitInput,
    context: OperationContext = {},
  ): Promise<InspectGitResult> {
    return this.runValidatedAudited(
      "inspectGit",
      "diff",
      inspectGitInputSchema,
      input,
      context,
      (parsed) => ({ path: parsed.root }),
      (workspace, parsed, activeContext) =>
        this.gitService.inspect(workspace, parsed, activeContext.signal),
    );
  }

  async getWorkspaceContext(
    input: GetWorkspaceContextInput,
    context: OperationContext = {},
  ): Promise<GetWorkspaceContextResult> {
    return this.runValidatedAudited(
      "getWorkspaceContext",
      "list",
      getWorkspaceContextInputSchema,
      input,
      context,
      (parsed) => (parsed.root === undefined ? {} : { path: parsed.root }),
      (workspace, parsed, activeContext) =>
        buildWorkspaceContext(workspace, parsed.root, activeContext.signal),
    );
  }

  async gitDeleteBranch(input: GitDeleteBranchInput, context: OperationContext = {}): Promise<GitDeleteBranchResult> {
    return this.runSourceControlValidatedAudited(
      "gitDeleteBranch", gitDeleteBranchInputSchema, input, context,
      async (workspace, parsed, activeContext, metadata) => {
        const capability = parsed.scope === "remote" ? "git.remote.push" : "git.branch.write";
        const targetResource = `${localGitRepositoryTarget(workspace.id, parsed.root ?? ".")}:${parsed.scope === "remote" ? "origin" : "local"}:refs/heads/${parsed.branch}`;
        metadata.sourceControlCapability = capability;
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedBranchSha;
        return this.executeSourceControlMutation({
          workspace, operation: "git_delete_branch", capability, targetResource,
          input: parsed, context: activeContext, metadata,
          confirmableOperation: "git_delete_branch",
          requireConfirmation: !sourceControlAutonomyEnabled(workspace),
          beforeReceipt: () => {
            assertTypedGitBranchMutationAllowed({ operation: "git_delete_branch", branch: parsed.branch, protectedBranches: workspace.sourceControl?.protectedBranches });
            if (parsed.branch.toLowerCase() === parsed.baseBranch.toLowerCase()) {
              throw new AppError("GIT_PROTECTED_BRANCH", "Cannot delete the integration base branch.");
            }
          },
          resultSchema: gitDeleteBranchResultSchema,
          backend: async () => (await this.getGitRepositoryExecutor()).deleteBranch(parsed, activeContext),
        });
      },
    );
  }

  async gitCreateBranch(
    input: GitCreateBranchInput,
    context: OperationContext = {},
  ): Promise<GitCreateBranchResult> {
    return this.runSourceControlValidatedAudited(
      "gitCreateBranch",
      gitCreateBranchInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const root = parsed.root ?? ".";
        const targetResource = localGitRepositoryTarget(workspace.id, root);
        metadata.sourceControlCapability = "git.branch.write";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedHeadSha;
        return this.executeSourceControlMutation({
          workspace,
          operation: "git_create_branch",
          capability: "git.branch.write",
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          resultSchema: gitCreateBranchResultSchema,
          backend: async () => (await this.getGitRepositoryExecutor()).createBranch(parsed, activeContext),
          resultSha: (result) => result.headSha,
        });
      },
    );
  }

  async gitCreateWorktree(
    input: GitCreateWorktreeInput,
    context: OperationContext = {},
  ): Promise<GitCreateWorktreeResult> {
    return this.runSourceControlValidatedAudited(
      "gitCreateWorktree",
      gitCreateWorktreeInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const root = parsed.root ?? ".";
        const targetResource = localGitRepositoryTarget(workspace.id, root) + ":" + parsed.destination;
        metadata.sourceControlCapability = "git.worktree.write";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedRemoteSha;
        return this.executeSourceControlMutation({
          workspace,
          operation: "git_create_worktree",
          capability: "git.worktree.write",
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          beforeReceipt: () => { throw new AppError("SOURCE_CONTROL_CAPABILITY_DENIED", "New worktrees are disabled; use the existing checkout."); },
          resultSchema: gitCreateWorktreeResultSchema,
          backend: async () => (await this.getGitRepositoryExecutor()).createWorktree(parsed, activeContext),
          resultSha: (result) => result.headSha,
        });
      },
    );
  }

  async gitRemoveWorktree(
    input: GitRemoveWorktreeInput,
    context: OperationContext = {},
  ): Promise<GitRemoveWorktreeResult> {
    return this.runSourceControlValidatedAudited(
      "gitRemoveWorktree",
      gitRemoveWorktreeInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const root = parsed.root ?? ".";
        const targetResource = localGitRepositoryTarget(workspace.id, root) + ":" + parsed.destination;
        metadata.sourceControlCapability = "git.worktree.write";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedWorktreeHeadSha;
        return this.executeSourceControlMutation({
          workspace,
          operation: "git_remove_worktree",
          capability: "git.worktree.write",
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          resultSchema: gitRemoveWorktreeResultSchema,
          backend: async () => {
            if (await this.backgroundTaskManager.hasActiveTasksForWorkspace(workspace.id)) {
              throw new AppError("GIT_INDEX_CHANGED", "Worktree removal requires no active workspace background tasks.");
            }
            return (await this.getGitRepositoryExecutor()).removeWorktree(parsed, activeContext);
          },
          resultSha: (result) => result.removedWorktreeHeadSha,
        });
      },
    );
  }

  async gitDetachWorktree(
    input: GitDetachWorktreeInput,
    context: OperationContext = {},
  ): Promise<GitDetachWorktreeResult> {
    return this.runSourceControlValidatedAudited(
      "gitDetachWorktree",
      gitDetachWorktreeInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const root = parsed.root ?? ".";
        const targetResource = localGitRepositoryTarget(workspace.id, root) + ":" + parsed.destination;
        metadata.sourceControlCapability = "git.worktree.write";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedWorktreeHeadSha;
        return this.executeSourceControlMutation({
          workspace,
          operation: "git_detach_worktree",
          capability: "git.worktree.write",
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          resultSchema: gitDetachWorktreeResultSchema,
          backend: async () => (await this.getGitRepositoryExecutor()).detachWorktree(parsed, activeContext),
          resultSha: (result) => result.headSha,
        });
      },
    );
  }

  async gitStashPaths(
    input: GitStashPathsInput,
    context: OperationContext = {},
  ): Promise<GitStashPathsResult> {
    return this.runSourceControlValidatedAudited(
      "gitStashPaths",
      gitStashPathsInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const targetResource = localGitRepositoryTarget(workspace.id, parsed.root ?? ".");
        metadata.sourceControlCapability = "git.worktree.write";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedHeadSha;
        return this.executeSourceControlMutation({
          workspace,
          operation: "git_stash_paths",
          capability: "git.worktree.write",
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          beforeReceipt: () => assertSourceControlCapability({
            policy: workspace, capability: "git.index.write", mutation: true,
          }),
          resultSchema: gitStashPathsResultSchema,
          backend: async () => (await this.getGitRepositoryExecutor()).stashPaths(parsed, activeContext),
          resultSha: (result) => result.stashSha,
        });
      },
    );
  }

  async gitStagePaths(
    input: GitStagePathsInput,
    context: OperationContext = {},
  ): Promise<GitStagePathsResult> {
    return this.runSourceControlValidatedAudited(
      "gitStagePaths",
      gitStagePathsInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const root = parsed.root ?? ".";
        const targetResource = localGitRepositoryTarget(workspace.id, root);
        metadata.sourceControlCapability = "git.index.write";
        metadata.targetResource = targetResource;
        if (parsed.expectedHeadSha !== undefined) {
          metadata.expectedSha = parsed.expectedHeadSha;
        }
        return this.executeSourceControlMutation({
          workspace,
          operation: "git_stage_paths",
          capability: "git.index.write",
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          resultSchema: gitStagePathsResultSchema,
          backend: async () => (await this.getGitRepositoryExecutor()).stagePaths(parsed, activeContext),
          resultSha: (result) => result.indexTreeSha,
        });
      },
    );
  }

  async gitUnstagePaths(
    input: GitUnstagePathsInput,
    context: OperationContext = {},
  ): Promise<GitUnstagePathsResult> {
    return this.runSourceControlValidatedAudited(
      "gitUnstagePaths",
      gitUnstagePathsInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const root = parsed.root ?? ".";
        const targetResource = localGitRepositoryTarget(workspace.id, root);
        metadata.sourceControlCapability = "git.index.write";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedHeadSha;
        return this.executeSourceControlMutation({
          workspace,
          operation: "git_unstage_paths",
          capability: "git.index.write",
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          resultSchema: gitUnstagePathsResultSchema,
          backend: async () => (await this.getGitRepositoryExecutor()).unstagePaths(parsed, activeContext),
          resultSha: (result) => result.indexTreeSha,
        });
      },
    );
  }

  async gitCommit(
    input: GitCommitInput,
    context: OperationContext = {},
  ): Promise<GitCommitResult> {
    return this.runSourceControlValidatedAudited(
      "gitCommit",
      gitCommitInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const root = parsed.root ?? ".";
        const targetResource = localGitRepositoryTarget(workspace.id, root);
        metadata.sourceControlCapability = "git.commit.write";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedHeadSha;
        return this.executeSourceControlMutation({
          workspace,
          operation: "git_commit",
          capability: "git.commit.write",
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          beforeReceipt: async () => {
            const branch = await this.currentGitBranch(workspace, root, activeContext.signal);
            assertTypedGitBranchMutationAllowed({ operation: "git_commit", currentBranch: branch, protectedBranches: workspace.sourceControl?.protectedBranches });
          },
          resultSchema: gitCommitResultSchema,
          backend: async () => (await this.getGitRepositoryExecutor()).commit(parsed, activeContext),
          resultSha: (result) => result.commitSha,
        });
      },
    );
  }

  async gitMergeBranch(
    input: GitMergeBranchInput,
    context: OperationContext = {},
  ): Promise<GitMergeBranchResult> {
    return this.runSourceControlValidatedAudited(
      "gitMergeBranch",
      gitMergeBranchInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const root = parsed.root ?? ".";
        const targetResource = localGitRepositoryTarget(workspace.id, root);
        metadata.sourceControlCapability = "git.merge.write";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedTargetHeadSha;
        return this.executeSourceControlMutation({
          workspace,
          operation: "git_merge_branch",
          capability: "git.merge.write",
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          beforeReceipt: () => { throw new AppError("SOURCE_CONTROL_CAPABILITY_DENIED", "Direct branch integration is disabled; use a rebase or squash pull request and git_sync_branch."); },
          resultSchema: gitMergeBranchResultSchema,
          backend: async () => (await this.getGitRepositoryExecutor()).mergeBranch(parsed, activeContext),
          resultSha: (result) => result.headSha,
        });
      },
    );
  }

  async gitSyncBranch(
    input: GitSyncBranchInput,
    context: OperationContext = {},
  ): Promise<GitSyncBranchResult> {
    return this.runSourceControlValidatedAudited(
      "gitSyncBranch",
      gitSyncBranchInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const root = parsed.root ?? ".";
        const local = "mode" in parsed;
        const targetResource =
          `${localGitRepositoryTarget(workspace.id, root)}:${local ? "local:checkout" : parsed.remote}:refs/heads/${parsed.branch}`;
        metadata.sourceControlCapability = "git.merge.write";
        metadata.targetResource = targetResource;
        metadata.expectedSha = local ? parsed.expectedLocalSha : parsed.expectedRemoteSha;
        return this.executeSourceControlMutation({
          workspace,
          operation: "git_sync_branch",
          capability: "git.merge.write",
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          beforeReceipt: () => {
            assertTypedGitBranchMutationAllowed({
              operation: "git_sync_branch",
              branch: parsed.branch,
            });
          },
          resultSchema: gitSyncBranchResultSchema,
          backend: async () =>
            (await this.getGitRepositoryExecutor()).syncBranch(
              parsed,
              activeContext,
            ),
          resultSha: (result) => result.headSha,
        });
      },
    );
  }

  async gitPushBranch(
    input: GitPushBranchInput,
    context: OperationContext = {},
  ): Promise<GitPushBranchResult> {
    return this.runSourceControlValidatedAudited(
      "gitPushBranch",
      gitPushBranchInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const root = parsed.root ?? ".";
        const remote = parsed.remote ?? "origin";
        const targetResource = `${localGitRepositoryTarget(workspace.id, root)}:${remote}:refs/heads/${parsed.branch}`;
        metadata.sourceControlCapability = "git.remote.push";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedLocalSha;
        return this.executeSourceControlMutation({
          workspace,
          operation: "git_push_branch",
          confirmableOperation: "git_push_branch",
          requireConfirmation: !sourceControlAutonomyEnabled(workspace),
          capability: "git.remote.push",
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          beforeReceipt: () => {
            assertTypedGitBranchMutationAllowed({ operation: "git_push_branch", branch: parsed.branch, protectedBranches: workspace.sourceControl?.protectedBranches });
            if (parsed.rebaseOntoMainSha !== undefined || parsed.rebaseOnto !== undefined) {
              for (const capability of ["git.branch.write", "git.commit.write", "git.merge.write"] as const) {
                assertSourceControlCapability({ policy: workspace, capability, mutation: true });
              }
            }
          },
          resultSchema: gitPushBranchResultSchema,
          backend: async () => (await this.getGitRepositoryExecutor()).pushBranch(parsed, activeContext),
          resultSha: (result) => result.status === "completed" ? result.remoteSha : undefined,
        });
      },
    );
  }

  async gitPublishTag(
    input: GitPublishTagInput,
    context: OperationContext = {},
  ): Promise<GitPublishTagResult> {
    return this.runSourceControlValidatedAudited(
      "gitPublishTag",
      gitPublishTagInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const root = parsed.root ?? ".";
        const remote = parsed.remote ?? "origin";
        const targetResource =
          `${localGitRepositoryTarget(workspace.id, root)}:${remote}:refs/tags/${parsed.tag}`;
        metadata.sourceControlCapability = "git.remote.push";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedCommitSha;
        return this.executeSourceControlMutation({
          workspace,
          operation: "git_publish_tag",
          confirmableOperation: "git_publish_tag",
          requireConfirmation: !sourceControlAutonomyEnabled(workspace),
          capability: "git.remote.push",
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          resultSchema: gitPublishTagResultSchema,
          backend: async () => (await this.getGitRepositoryExecutor()).publishTag(parsed, activeContext),
          resultSha: (result) => result.status === "completed" ? result.remoteSha : undefined,
        });
      },
    );
  }

  async githubGetRepository(
    input: GitHubGetRepositoryInput,
    context: OperationContext = {},
  ): Promise<GitHubRepositoryResult> {
    return this.runSourceControlValidatedAudited(
      "githubGetRepository",
      githubGetRepositoryInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const repository = `${parsed.owner}/${parsed.repository}`;
        const targetResource = `github:${repository}`;
        metadata.sourceControlCapability = "github.repository.read";
        metadata.targetResource = targetResource;
        await this.assertGitHubRepositoryCapability(
          workspace,
          "github.repository.read",
          repository,
          parsed.root ?? ".",
          false,
          activeContext.signal,
        );
        return githubRepositoryResultSchema.parse(
          await (await this.getGitHubExecutor()).getRepository(parsed, activeContext),
        );
      },
    );
  }

  /** Internal release-provider read. Uses the same authenticated GitHub
   * client, repository ACL and audit path as existing typed source-control
   * tools, without introducing a general-purpose public GitHub-ref tool. */
  async releaseReadGitHubMainHead(
    input: GitHubGetRepositoryInput,
    context: OperationContext = {},
  ): Promise<string> {
    return this.runSourceControlValidatedAudited(
      "releaseReadGitHubMainHead",
      githubGetRepositoryInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const repository = parsed.owner + "/" + parsed.repository;
        metadata.sourceControlCapability = "github.repository.read";
        metadata.targetResource = "github:" + repository + ":ref/heads/main";
        await this.assertGitHubRepositoryCapability(
          workspace, "github.repository.read", repository,
          parsed.root ?? ".", false, activeContext.signal,
        );
        const ref = await (await this.getGitHubWorkflowApiClient()).getMainRef(
          parsed.owner, parsed.repository, activeContext,
        );
        if (ref.ref !== "refs/heads/main" || ref.object.type !== "commit" ||
          !/^[a-f0-9]{40}$/u.test(ref.object.sha)) {
          throw new AppError("EXECUTION_STATE_INVALID",
            "Canonical GitHub main ref is not a commit.");
        }
        metadata.resultSha = ref.object.sha;
        return ref.object.sha;
      },
    );
  }

  /** Internal fixed CI proof; identical ACL/identity/audit as existing GitHub reads. */
  async releaseReadCanonicalMainCi(input:GitHubGetRepositoryInput,commitSha:string,context:OperationContext={}) {
    return this.runSourceControlValidatedAudited("releaseReadCanonicalMainCi",githubGetRepositoryInputSchema,
      input,context,async(workspace,parsed,activeContext,metadata)=>{
        const repository=parsed.owner+"/"+parsed.repository;
        metadata.sourceControlCapability="github.repository.read";
        metadata.targetResource="github:"+repository+":workflow/ci.yml";
        metadata.expectedSha=commitSha;
        await this.assertGitHubRepositoryCapability(workspace,"github.repository.read",repository,
          parsed.root??".",false,activeContext.signal);
        const client = await this.getGitHubWorkflowApiClient();
        if (!client.readCanonicalMainCi) {
          throw new AppError("CAPABILITY_UNSUPPORTED", "Canonical CI observation unavailable.");
        }
        const result = await client.readCanonicalMainCi(parsed.owner, parsed.repository, commitSha, activeContext);
        activeContext.signal?.throwIfAborted();
        metadata.resultSha=result.headSha;
        return result;
      });
  }

  /** Internal Oracle release tag verifier. GitHub lightweight refs alone
   * qualify; annotated tags and any unexpected commit are refused. Reuses the
   * existing source-control policy, authenticated client and audit trail. */
  async releaseVerifyGitHubLightweightTag(
    input: GitHubGetRepositoryInput,
    tag: string,
    commitSha: string,
    context: OperationContext = {},
  ): Promise<boolean> {
    return this.runSourceControlValidatedAudited(
      "releaseVerifyGitHubLightweightTag",
      githubGetRepositoryInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        if (!/^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/u.test(tag) ||
            tag.includes("-oracle.") || tag.includes("-companion.") ||
            !/^[a-f0-9]{40}$/u.test(commitSha)) {
          throw new AppError("INVALID_ARGUMENT", "Invalid immutable public release tag identity.");
        }
        const repository = parsed.owner + "/" + parsed.repository;
        metadata.sourceControlCapability = "github.repository.read";
        metadata.targetResource = "github:" + repository + ":ref/tags/" + tag;
        metadata.expectedSha = commitSha;
        await this.assertGitHubRepositoryCapability(
          workspace, "github.repository.read", repository,
          parsed.root ?? ".", false, activeContext.signal,
        );
        const client = await this.getGitHubWorkflowApiClient();
        if (!client.getTagRef) {
          throw new AppError("CAPABILITY_UNSUPPORTED", "Authenticated tag ref read unavailable.");
        }
        const ref = await client.getTagRef(parsed.owner, parsed.repository, tag, activeContext);
        const verified = ref.ref === "refs/tags/" + tag &&
          ref.object.type === "commit" && ref.object.sha === commitSha;
        if (verified) metadata.resultSha = commitSha;
        return verified;
      },
    );
  }

  /** Authenticated, audited postcondition for fixed public release assets.
   * Integrity and publication are checked against authenticated GitHub metadata. */
  async releaseInspectGitHubPublicDistribution(
    input:GitHubGetRepositoryInput,runId:number,tag:string,commitSha:string,
    context:OperationContext={},
  ):Promise<GitHubPublicDistributionInspection>{
    return this.runSourceControlValidatedAudited(
      "releaseInspectGitHubPublicDistribution",githubGetRepositoryInputSchema,
      input,context,
      async(workspace,parsed,activeContext,metadata)=>{
        const repository=parsed.owner+"/"+parsed.repository;
        metadata.sourceControlCapability="github.repository.read";
        metadata.targetResource="github:"+repository+":release/"+tag+":run/"+runId;
        metadata.expectedSha=commitSha;
        await this.assertGitHubRepositoryCapability(
          workspace,"github.repository.read",repository,parsed.root??".",
          false,activeContext.signal,
        );
        const client=await this.getGitHubWorkflowApiClient();
        if(!client.getWorkflowRun || !client.getReleaseByTag ||
          !client.getTagRef || !client.getReleaseAssetChecksum)
          throw new AppError("CAPABILITY_UNSUPPORTED",
            "Authenticated GitHub public release inspection unavailable.");
        const observation=await inspectGitHubPublicReleaseAssets(
          client,parsed.owner,parsed.repository,runId,tag,commitSha,activeContext);
        metadata.resultSha=observation.assetInventorySha256;
        return observation;
      },
    );
  }

  async githubMaterializeActionsArtifact(input: GitHubMaterializeActionsArtifactInput, context: OperationContext = {}): Promise<GitHubMaterializeActionsArtifactResult> {
    return this.runSourceControlValidatedAudited(
      "githubMaterializeActionsArtifact",
      githubMaterializeActionsArtifactInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const repository = parsed.owner + "/" + parsed.repository;
        const targetResource = "github:" + repository + ":actions-run/" + parsed.runId + ":artifact/" + parsed.artifactName;
        metadata.sourceControlCapability = "github.artifact.materialize";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedCommitSha;
        await this.assertGitHubRepositoryCapability(
          workspace, "github.artifact.materialize", repository,
          parsed.root ?? ".", true, activeContext.signal,
        );
        return this.executeSourceControlMutation({
          workspace, operation: "github_materialize_actions_artifact",
          capability: "github.artifact.materialize", repository,
          canonicalRepositoryAlreadyAuthorized: true, targetResource,
          input: parsed, context: activeContext, metadata,
          resultSchema: githubMaterializeActionsArtifactResultSchema,
          backend: async () => (await this.getGitHubExecutor()).materializeActionsArtifact(
            parsed, workspace.canonicalRootPath, activeContext,
          ),
          resultSha: result => result.archiveSha256,
        });
      },
    );
  }

  async githubGetCommitChecks(
    input: GitHubGetCommitChecksInput,
    context: OperationContext = {},
  ): Promise<GitHubCommitChecksResult> {
    return this.runSourceControlValidatedAudited(
      "githubGetCommitChecks",
      githubGetCommitChecksInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const repository = `${parsed.owner}/${parsed.repository}`;
        metadata.sourceControlCapability = "github.repository.read";
        metadata.targetResource =
          `github:${repository}:commit/${parsed.commitSha}:checks`;
        await this.assertGitHubRepositoryCapability(
          workspace,
          "github.repository.read",
          repository,
          parsed.root ?? ".",
          false,
          activeContext.signal,
        );
        return githubCommitChecksResultSchema.parse(
          await (await this.getGitHubExecutor()).getCommitChecks(
            parsed,
            activeContext,
          ),
        );
      },
    );
  }

  async githubRerunFailedJobs(input: GitHubRerunFailedJobsInput, context: OperationContext = {}): Promise<GitHubRerunFailedJobsResult> {
    return this.runSourceControlValidatedAudited("githubRerunFailedJobs", githubRerunFailedJobsInputSchema, input, context,
      async (workspace, parsed, activeContext, metadata) => {
        const repository = parsed.owner + "/" + parsed.repository;
        const mutation = parsed.mode === "rerun";
        const capability = mutation ? "github.workflow.dispatch" as const : "github.repository.read" as const;
        metadata.sourceControlCapability = capability;
        metadata.targetResource = "github:" + repository + ":run/" + parsed.runId + ":attempt/1";
        metadata.expectedSha = parsed.expectedHeadSha;
        await this.assertGitHubRepositoryCapability(workspace, capability, repository, parsed.root ?? ".", mutation, activeContext.signal);
        return githubRerunFailedJobsResultSchema.parse(await new GitHubCiRerun(
          await this.getGitHubWorkflowApiClient(), this.mutationReceiptStoreFor(workspace)).execute(parsed, activeContext));
      });
  }

  async githubWorkflowOperation(input: PreservationRequest, context: OperationContext,
    preservation: PreservationContext): Promise<GitHubWorkflowOperationResult>;
  async githubWorkflowOperation(input: GitHubWorkflowOperationInput,
    context?: OperationContext): Promise<GitHubWorkflowOperationResult>;
  async githubWorkflowOperation(
    input: GitHubWorkflowOperationInput | PreservationRequest,
    context: OperationContext = {},
    preservation?: PreservationContext,
  ): Promise<GitHubWorkflowOperationResult> {
    return this.runSourceControlValidatedAudited<typeof input, GitHubWorkflowOperationResult>(
      "githubWorkflowOperation", preservation ? preservationSchema : githubWorkflowOperationInputSchema, input, context,
      async (workspace, parsed, activeContext, metadata) => {
        const repository = parsed.owner + "/" + parsed.repository;
        const capability = parsed.mode !== "dispatch"
          ? "github.repository.read" as const
          : parsed.workflow === "release-tag-bootstrap.yml"
            ? "github.workflow.bootstrap" as const
            // The companion publication creates a public GitHub release too.
            : parsed.workflow === "release.yml" || parsed.workflow === "companion-only-distribution.yml" || parsed.workflow === "oracle-linux-only-distribution.yml"
              ? "github.workflow.public_release" as const
              : "github.workflow.dispatch" as const;
        metadata.sourceControlCapability = capability;
        metadata.targetResource = "github:" + repository + ":workflow/" + parsed.workflow +
          ":operation/" + parsed.operationId;
        metadata.expectedSha = parsed.expectedMainSha;
        await this.assertGitHubRepositoryCapability(workspace, capability, repository,
          parsed.root ?? ".", parsed.mode === "dispatch", activeContext.signal);
        if (!preservation && parsed.mode === "dispatch" && parsed.vm2RolloutLane === undefined &&
            (parsed.workflow === stageWorkflow || parsed.workflow === activationWorkflow) &&
            parsed.owner.toLowerCase() === MCP_UPDATE_OWNER.toLowerCase() &&
            parsed.repository.toLowerCase() === MCP_UPDATE_REPOSITORY &&
            (await this.readEdgeCatalogRollout(parsed.expectedMainSha)).requiresGuardedEdge) {
          throw new AppError("CAPABILITY_UNSUPPORTED", "Guarded Edge update cannot use ordinary dispatch.");
        }
        const ordinary = preservation ? undefined : await this.getGitHubWorkflowApiClient();
        const coordinator = new GitHubReleaseWorkflowOperation({
          ...(preservation ? { preservation } : {}),
          get client() {
            if (!ordinary) throw new AppError("CAPABILITY_UNSUPPORTED", "No fallback for protected workflows.");
            return ordinary;
          },
          receipts: this.mutationReceiptStoreFor(workspace),
          authorize: async () => {
            await this.assertGitHubRepositoryCapability(workspace,
              parsed.workflow === "release-tag-bootstrap.yml"
                ? "github.workflow.bootstrap"
                : parsed.workflow === "release.yml" || parsed.workflow === "companion-only-distribution.yml" || parsed.workflow === "oracle-linux-only-distribution.yml"
                  ? "github.workflow.public_release" : "github.workflow.dispatch",
              repository, parsed.root ?? ".", true, activeContext.signal);
            return true;
          },
        });
        const outcome = parsed.mode === "dispatch"
          ? await coordinator.dispatch(parsed, activeContext)
          : await coordinator.reconcile(parsed, activeContext);
        return githubWorkflowOperationResultSchema.parse(outcome);
      },
    );
  }

  async githubStartCommitChecksWatch(
    input: GitHubStartCommitChecksWatchInput,
    context: OperationContext = {},
  ): Promise<GitHubStartCommitChecksWatchResult> {
    return this.runSourceControlValidatedAudited(
      "githubStartCommitChecksWatch",
      githubStartCommitChecksWatchInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const repository = `${parsed.owner}/${parsed.repository}`;
        metadata.sourceControlCapability = "github.repository.read";
        metadata.targetResource =
          `github:${repository}:commit/${parsed.commitSha}:checks-watch`;
        await this.assertGitHubRepositoryCapability(
          workspace,
          "github.repository.read",
          repository,
          parsed.root ?? ".",
          false,
          activeContext.signal,
        );
        return githubStartCommitChecksWatchResultSchema.parse(
          await this.githubChecksWatchManager.start(parsed, activeContext),
        );
      },
    );
  }

  async githubGetCommitChecksWatches(
    input: GitHubGetCommitChecksWatchesInput,
    context: OperationContext = {},
  ): Promise<GitHubGetCommitChecksWatchesResult> {
    return this.runSourceControlValidatedAudited(
      "githubGetCommitChecksWatches",
      githubGetCommitChecksWatchesInputSchema,
      input,
      context,
      async (_workspace, parsed, activeContext, metadata) => {
        metadata.sourceControlCapability = "github.repository.read";
        metadata.targetResource = "github:commit-check-watches";
        return githubGetCommitChecksWatchesResultSchema.parse(
          await this.githubChecksWatchManager.get(
            parsed,
            backgroundTaskAccess(activeContext),
          ),
        );
      },
    );
  }

  async githubWaitCommitChecksWatch(
    input: GitHubWaitCommitChecksWatchInput,
    context: OperationContext = {},
  ): Promise<GitHubWaitCommitChecksWatchResult> {
    return this.runSourceControlValidatedAudited(
      "githubWaitCommitChecksWatch",
      githubWaitCommitChecksWatchInputSchema,
      input,
      context,
      async (_workspace, parsed, activeContext, metadata) => {
        metadata.sourceControlCapability = "github.repository.read";
        metadata.targetResource = `github:commit-check-watch/${parsed.id}`;
        return githubWaitCommitChecksWatchResultSchema.parse(
          await this.githubChecksWatchManager.wait(
            parsed,
            backgroundTaskAccess(activeContext),
          ),
        );
      },
    );
  }

  async githubCreateRepository(
    input: GitHubCreateRepositoryInput,
    context: OperationContext = {},
  ): Promise<GitHubCreateRepositoryResult> {
    return this.runSourceControlValidatedAudited(
      "githubCreateRepository",
      githubCreateRepositoryInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const targetResource = `github:${parsed.owner}/${parsed.name}`;
        metadata.sourceControlCapability = "github.repository.create";
        metadata.targetResource = targetResource;
        return this.executeSourceControlMutation({
          workspace,
          operation: "github_create_repository",
          confirmableOperation: "github_create_repository",
          requireConfirmation: !sourceControlAutonomyEnabled(workspace),
          capability: "github.repository.create",
          accountOwner: parsed.owner,
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          resultSchema: githubCreateRepositoryResultSchema,
          backend: async () => (await this.getGitHubExecutor()).createRepository(parsed, activeContext),
        });
      },
    );
  }

  async githubGetPullRequest(
    input: GitHubGetPullRequestInput,
    context: OperationContext = {},
  ): Promise<GitHubPullRequestResult> {
    return this.runSourceControlValidatedAudited(
      "githubGetPullRequest",
      githubGetPullRequestInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const repository = `${parsed.owner}/${parsed.repository}`;
        metadata.sourceControlCapability = "github.pull_request.read";
        metadata.targetResource = `github:${repository}:pull/${parsed.pullNumber}`;
        await this.assertGitHubRepositoryCapability(
          workspace,
          "github.pull_request.read",
          repository,
          parsed.root ?? ".",
          false,
          activeContext.signal,
        );
        return githubPullRequestResultSchema.parse(
          await (await this.getGitHubExecutor()).getPullRequest(parsed, activeContext),
        );
      },
    );
  }

  /** Remote Git Data only. Workspace policy remains authoritative without a Git checkout. */
  async githubCreateCommitBranch(input: CommitBranchInput, context: OperationContext = {}) {
    return this.runSourceControlValidatedAudited(
      "githubCreateCommitBranch", commitBranchInputSchema, input, { ...context },
      async (workspace, parsed, active, metadata) => {
        const host = this.commitBranch;
        if (!host || !workspace.enabled || workspace.id !== parsed.workspaceId ||
            workspace.workspaceKind !== "repository" || active.ownerScope !== "user:" + host.ownerId) {
          throw new AppError("CAPABILITY_UNSUPPORTED", "Commit branch host unavailable.");
        }
        for (const capability of ["github.repository.read", "git.branch.write", "git.commit.write", "git.remote.push"] as const) {
          assertSourceControlCapability({ policy: workspace, capability, mutation: true,
            repository: commitRepo, canonicalRepository: commitRepo });
        }
        assertTypedGitBranchMutationAllowed({ operation: "git_push_branch", branch: parsed.branch,
          protectedBranches: workspace.sourceControl?.protectedBranches });
        const paths = new PathSecurity(workspace);
        let bytes = 0;
        for (const file of parsed.files) {
          const size = Buffer.byteLength(file.content);
          bytes += size;
          if (paths.authorizeWriteLogical(file.path) !== file.path || size > workspace.limits.maxFileBytes ||
              bytes > workspace.limits.maxDiffBytes) throw new AppError("LIMIT_EXCEEDED", "Commit branch file refused.");
        }
        metadata.sourceControlCapability = "git.remote.push";
        metadata.targetResource = "github:" + commitRepo + ":refs/heads/" + parsed.branch;
        metadata.expectedSha = parsed.baseSha;
        metadata.query = "github_create_commit_branch:" + parsed.operationId;
        const result = commitBranchResultSchema.parse(
          await createCommitBranch(host, this.typedConfirmationRegistry, parsed, active));
        if (result.status === "confirmation_required") metadata.idempotencyOutcome = "confirmation_required";
        else {
          if (result.status === "created") metadata.idempotencyOutcome = "executed";
          if (result.status === "observed" && parsed.reconcile) metadata.idempotencyOutcome = "completed_replay";
          if (result.commitSha) metadata.resultSha = result.commitSha;
        }
        return result;
      },
    );
  }

  /** Internal entry only. The gateway supplies user:<authenticatedUserId> in context. */
  async githubCreateValidationBranch(input: ValidationBranchInput, context: OperationContext = {}) {
    const trustedContext = { ...context };
    return this.runSourceControlValidatedAudited(
      "githubCreateValidationBranch", validationBranchInputSchema, input, trustedContext,
      async (workspace, parsed, active, metadata) => {
        const host = this.validationBranch;
        const ownerScope = active.ownerScope;
        if (!host || !ownerScope || !/^user:[^\s]+$/u.test(ownerScope) || ownerScope !== host.ownerScope ||
            this.injectedMutationReceiptStore || !this.mutationReceiptStateRoot) {
          throw new AppError("CAPABILITY_UNSUPPORTED", "Validation branch host binding unavailable.");
        }
        const repository = "iFael/mcp-access-stack";
        const canonical = await this.canonicalGitHubRepository(workspace.id, ".", active.signal);
        if (canonical !== repository) throw new AppError("INVALID_ARGUMENT", "Canonical origin mismatch.");
        assertTypedGitBranchMutationAllowed({ operation: "git_push_branch", branch: parsed.branch,
          protectedBranches: workspace.sourceControl?.protectedBranches });
        const targetResource = "github:" + repository + ":refs/heads/" + parsed.branch;
        metadata.sourceControlCapability = "git.remote.push";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.commitSha;
        const operation = "github_create_validation_branch";
        assertSourceControlCapability({ policy: workspace, capability: "git.remote.push", mutation: true });
        const snapshot = host.authority.inspect?.(parsed.operationId, active);
        if (snapshot && !/^[0-9a-f]{64}$/u.test(snapshot.approvalDigest)) {
          throw new AppError("INVALID_ARGUMENT", "Invalid approval binding.");
        }
        const revision = snapshot ? { approvalDigest: snapshot.approvalDigest } : {};
        const expected = { ...revision, branch: parsed.branch, baseSha: parsed.baseSha, commitSha: parsed.commitSha, treeSha: parsed.treeSha };
        if (parsed.reconcile) {
          const key = operation + ":" + parsed.operationId;
          const receipt = await this.mutationReceiptStoreFor(workspace).get(key);
          const { reconcile, ...original } = parsed;
          if (!host.authority.readback || parsed.confirmationId || !receipt ||
              !["executing", "reconciliation_required"].includes(receipt.state) ||
              receipt.identity.workspaceId !== workspace.id || receipt.identity.operation !== operation ||
              receipt.identity.idempotencyKey !== key || receipt.identity.targetResource !== targetResource ||
              receipt.identity.canonicalArgumentsDigest !== canonicalSourceControlArgumentsDigest({ ...original, ownerScope, ...revision })) {
            throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED", "No matching pending operation.");
          }
          const grant = await host.authority.readback(parsed.operationId, active, expected);
          if (grant.mode !== "readback" || grant.branch !== parsed.branch || grant.baseSha !== parsed.baseSha ||
              grant.commitSha !== parsed.commitSha || grant.treeSha !== parsed.treeSha) {
            throw new AppError("INVALID_ARGUMENT", "Readback binding mismatch.");
          }
          const observe = createGitHubValidationBranchClient({ claim: async () => grant }, (url, init) => {
            if (init?.method !== "GET" || init.body !== undefined) throw new Error("READ_ONLY_REQUIRED");
            return (host.transport ?? fetch)(url, init);
          });
          return validationBranchResultSchema.parse(await observe(parsed.operationId, active));
        }
        return this.executeSourceControlMutation({
          workspace, operation, confirmableOperation: operation, requireConfirmation: true,
          capability: "git.remote.push", targetResource, metadata,
          // Bind both the single-use confirmation and receipt to the authenticated actor.
          input: { ...parsed, ownerScope, ...revision },
          resumeValidationReservation: snapshot?.unconsumed === true,
          context: { ...active, idempotencyKey: operation + ":" + parsed.operationId },
          resultSchema: validationBranchResultSchema,
          resultSha: result => result.status === "created" ? result.commitSha : undefined,
          backend: async reserve => {
            const client = createGitHubValidationBranchClient({
              async claim(id, ctx) {
                let prepared: { repositoryId: number; provider: import("./source-control/github-http-client.js").ValidationInstallation;
                  pinned: Awaited<ReturnType<typeof pinValidationInstallation>> } | undefined;
                const grant = await host.authority.claim(id, ctx, expected, async (repositoryId, installation) => {
                  const pinned = await pinValidationInstallation(installation, ctx);
                  await previewValidationRef({ ownerScope, repositoryId, installation: pinned }, expected, ctx, host.transport);
                  await reserve();
                  prepared = { repositoryId, provider: installation, pinned };
                });
                if (grant.branch !== parsed.branch || grant.baseSha !== parsed.baseSha ||
                    grant.commitSha !== parsed.commitSha || grant.treeSha !== parsed.treeSha) {
                  throw new AppError("INVALID_ARGUMENT", "Validation branch approval mismatch.");
                }
                if (!prepared || prepared.repositoryId !== grant.repositoryId ||
                    prepared.provider !== grant.installation || grant.mode !== "create") {
                  throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED", "No matching preflight.");
                }
                return { ...grant, installation: prepared.pinned };
              },
            }, host.transport);
            const result = await client(parsed.operationId, active);
            if (result.status !== "created") {
              throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED",
                "Validation branch status: " + result.status);
            }
            return result;
          },
        });
      },
    );
  }

  async githubCreatePullRequest(
    input: GitHubCreatePullRequestInput,
    context: OperationContext = {},
  ): Promise<GitHubCreatePullRequestResult> {
    return this.runSourceControlValidatedAudited(
      "githubCreatePullRequest",
      githubCreatePullRequestInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const repository = `${parsed.owner}/${parsed.repository}`;
        const targetResource = `github:${repository}:pulls:${parsed.head}->${parsed.base}`;
        metadata.sourceControlCapability = "github.pull_request.create";
        metadata.targetResource = targetResource;
        await this.assertGitHubRepositoryCapability(
          workspace,
          "github.pull_request.create",
          repository,
          parsed.root ?? ".",
          true,
          activeContext.signal,
        );
        return this.executeSourceControlMutation({
          workspace,
          operation: "github_create_pull_request",
          confirmableOperation: "github_create_pull_request",
          requireConfirmation: !sourceControlAutonomyEnabled(workspace),
          capability: "github.pull_request.create",
          repository,
          canonicalRepositoryAlreadyAuthorized: true,
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          resultSchema: githubCreatePullRequestResultSchema,
          backend: async () => (await this.getGitHubExecutor()).createPullRequest(parsed, activeContext),
          resultSha: (result) => result.status === "completed" ? result.headSha : undefined,
        });
      },
    );
  }

  async githubClosePullRequest(
    input: GitHubClosePullRequestInput,
    context: OperationContext = {},
  ): Promise<GitHubClosePullRequestResult> {
    return this.runSourceControlValidatedAudited(
      "githubClosePullRequest",
      githubClosePullRequestInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const repository = `${parsed.owner}/${parsed.repository}`;
        const targetResource = `github:${repository}:pull/${parsed.pullNumber}`;
        metadata.sourceControlCapability = "github.pull_request.close";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedPullRequestHeadSha;
        await this.assertGitHubRepositoryCapability(
          workspace,
          "github.pull_request.close",
          repository,
          parsed.root ?? ".",
          true,
          activeContext.signal,
        );
        return this.executeSourceControlMutation({
          workspace,
          operation: "github_close_pull_request",
          confirmableOperation: "github_close_pull_request",
          requireConfirmation: !sourceControlAutonomyEnabled(workspace),
          capability: "github.pull_request.close",
          repository,
          canonicalRepositoryAlreadyAuthorized: true,
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          resultSchema: githubClosePullRequestResultSchema,
          backend: async () => (await this.getGitHubExecutor()).closePullRequest(parsed, activeContext),
          resultSha: (result) => result.status === "completed" ? result.headSha : undefined,
        });
      },
    );
  }

  async githubMarkPullRequestReady(
    input: GitHubMarkPullRequestReadyInput,
    context: OperationContext = {},
  ): Promise<GitHubMarkPullRequestReadyResult> {
    return this.runSourceControlValidatedAudited(
      "githubMarkPullRequestReady",
      githubMarkPullRequestReadyInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const repository = `${parsed.owner}/${parsed.repository}`;
        const targetResource = `github:${repository}:pull/${parsed.pullNumber}`;
        metadata.sourceControlCapability = "github.pull_request.ready";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedPullRequestHeadSha;
        await this.assertGitHubRepositoryCapability(
          workspace,
          "github.pull_request.ready",
          repository,
          parsed.root ?? ".",
          true,
          activeContext.signal,
        );
        return this.executeSourceControlMutation({
          workspace,
          operation: "github_mark_pull_request_ready",
          confirmableOperation: "github_mark_pull_request_ready",
          requireConfirmation: !sourceControlAutonomyEnabled(workspace),
          capability: "github.pull_request.ready",
          repository,
          canonicalRepositoryAlreadyAuthorized: true,
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          resultSchema: githubMarkPullRequestReadyResultSchema,
          backend: async () => (await this.getGitHubExecutor()).markPullRequestReady(parsed, activeContext),
          resultSha: (result) => result.status === "completed" ? result.headSha : undefined,
        });
      },
    );
  }

  async githubMergePullRequest(
    input: GitHubMergePullRequestInput,
    context: OperationContext = {},
  ): Promise<GitHubMergePullRequestResult> {
    return this.runSourceControlValidatedAudited(
      "githubMergePullRequest",
      githubMergePullRequestInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const repository = `${parsed.owner}/${parsed.repository}`;
        const targetResource = `github:${repository}:pull/${parsed.pullNumber}`;
        metadata.sourceControlCapability = "github.pull_request.merge";
        metadata.targetResource = targetResource;
        metadata.expectedSha = parsed.expectedPullRequestHeadSha;
        await this.assertGitHubRepositoryCapability(
          workspace,
          "github.pull_request.merge",
          repository,
          parsed.root ?? ".",
          true,
          activeContext.signal,
        );
        return this.executeSourceControlMutation({
          workspace,
          operation: "github_merge_pull_request",
          confirmableOperation: "github_merge_pull_request",
          requireConfirmation: !sourceControlAutonomyEnabled(workspace),
          capability: "github.pull_request.merge",
          repository,
          canonicalRepositoryAlreadyAuthorized: true,
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          resultSchema: githubMergePullRequestResultSchema,
          backend: async () => (await this.getGitHubExecutor()).mergePullRequest(parsed, activeContext),
          resultSha: (result) => result.status === "completed" ? result.mergeSha : undefined,
        });
      },
    );
  }
  async githubRead(
    input: GitHubReadInput,
    context: OperationContext = {},
  ): Promise<GitHubReadResult> {
    return this.runSourceControlValidatedAudited(
      "githubRead",
      githubReadInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const repository = `${parsed.owner}/${parsed.repository}`;
        metadata.sourceControlCapability = "github.repository.read";
        metadata.targetResource = `github:${repository}:${parsed.kind}`;
        await this.assertGitHubRepositoryCapability(
          workspace,
          "github.repository.read",
          repository,
          parsed.root ?? ".",
          false,
          activeContext.signal,
        );
        const executor = await this.getGitHubExecutor() as GitHubExecutor & Partial<GitHubExtendedExecutor>;
        if (!executor.githubRead) throw new AppError("CAPABILITY_UNSUPPORTED", "Typed GitHub reads are unavailable.");
        return githubReadResultSchema.parse(await executor.githubRead(parsed, activeContext));
      },
    );
  }

  async githubIssueWrite(
    input: GitHubIssueWriteInput,
    context: OperationContext = {},
  ): Promise<GitHubIssueWriteResult> {
    return this.runSourceControlValidatedAudited(
      "githubIssueWrite",
      githubIssueWriteInputSchema,
      input,
      context,
      async (workspace, parsed, activeContext, metadata) => {
        const repository = `${parsed.owner}/${parsed.repository}`;
        const targetResource = parsed.action === "comment"
          ? `github:${repository}:issues/${parsed.number}/comments`
          : `github:${repository}:issues`;
        metadata.sourceControlCapability = "github.issue.write";
        metadata.targetResource = targetResource;
        await this.assertGitHubRepositoryCapability(
          workspace,
          "github.issue.write",
          repository,
          parsed.root ?? ".",
          true,
          activeContext.signal,
        );
        const executor = await this.getGitHubExecutor() as GitHubExecutor & Partial<GitHubExtendedExecutor>;
        if (!executor.githubIssueWrite) throw new AppError("CAPABILITY_UNSUPPORTED", "GitHub issue writes are unavailable.");
        return this.executeSourceControlMutation({
          workspace,
          operation: "github_issue_write",
          confirmableOperation: "github_issue_write",
          requireConfirmation: !sourceControlAutonomyEnabled(workspace),
          capability: "github.issue.write",
          repository,
          canonicalRepositoryAlreadyAuthorized: true,
          targetResource,
          input: parsed,
          context: activeContext,
          metadata,
          resultSchema: githubIssueWriteResultSchema,
          backend: async () => executor.githubIssueWrite!(parsed, activeContext),
        });
      },
    );
  }

  async httpGet(input: HttpGetInput, context: OperationContext = {}): Promise<HttpGetResult> {
    return this.runValidatedAudited(
      "httpGet",
      "read",
      httpGetInputSchema,
      input,
      context,
      () => ({}),
      (_workspace, parsed, activeContext) => this.httpGetter(parsed, activeContext),
    );
  }

  private async runSourceControlValidatedAudited<
    TInput extends { workspaceId: string },
    TResult,
  >(
    operationName: string,
    schema: {
      safeParse(value: unknown):
        | { success: true; data: TInput }
        | { success: false };
    },
    input: unknown,
    context: OperationContext,
    action: (
      workspace: ResolvedWorkspace,
      parsed: TInput,
      context: OperationContext,
      metadata: AuditMetadata,
    ) => Promise<TResult>,
  ): Promise<TResult> {
    const startedAt = performance.now();
    let workspaceId = getUntrustedWorkspaceId(input);
    let permissionProfile: ResolvedWorkspace["permissionProfile"] | undefined;
    const metadata: AuditMetadata = {};
    try {
      const parsed = parseInput(schema, input);
      workspaceId = parsed.workspaceId;
      const workspace = this.registry.get(workspaceId);
      permissionProfile = workspace.permissionProfile;
      const result = await action(workspace, parsed, context, metadata);
      await this.audit.write(
        makeAuditEntry({
          operationName,
          workspaceId,
          ...(context.correlationId === undefined ? {} : { correlationId: context.correlationId }),
          permissionProfile,
          metadata,
          resultSize: serializedSize(result),
          startedAt,
          status: "allowed",
        }),
      );
      return result;
    } catch (error) {
      const appError = asAppError(error);
      await this.audit.write(
        makeAuditEntry({
          operationName,
          workspaceId,
          ...(context.correlationId === undefined ? {} : { correlationId: context.correlationId }),
          permissionProfile,
          metadata,
          startedAt,
          status: isDenied(appError) ? "denied" : "error",
          reason: appError.code,
          ...(appError.lifecycle === undefined
            ? {}
            : { lifecycle: appError.lifecycle }),
        }),
      );
      throw appError;
    }
  }

  private async executeSourceControlMutation<TInput extends { workspaceId: string }, TResult>(
    options: {
      workspace: ResolvedWorkspace;
      operation: SourceControlOperationName | "github_create_validation_branch";
      confirmableOperation?: ConfirmableSourceControlOperationName;
      requireConfirmation?: boolean;
      capability: SourceControlCapability;
      repository?: string;
      canonicalRepositoryAlreadyAuthorized?: boolean;
      accountOwner?: string;
      targetResource: string;
      input: TInput;
      context: OperationContext;
      metadata: AuditMetadata;
      beforeReceipt?: () => void | Promise<void>;
      resultSchema: { parse(value: unknown): TResult };
      resumeValidationReservation?: boolean;
      backend: (reserve: () => Promise<void>) => Promise<unknown>;
      resultSha?: (result: TResult) => string | undefined;
    },
  ): Promise<TResult> {
    if (!options.canonicalRepositoryAlreadyAuthorized) {
      assertSourceControlCapability({
        policy: options.workspace,
        capability: options.capability,
        ...(options.repository === undefined ? {} : { repository: options.repository }),
        ...(options.accountOwner === undefined ? {} : { accountOwner: options.accountOwner }),
        mutation: true,
      });
    }
    await options.beforeReceipt?.();

    const digest = canonicalSourceControlArgumentsDigest(options.input);
    const idempotencyKey = deriveSourceControlIdempotencyKey(options.input, options.context);
    const identity = {
      workspaceId: options.workspace.id,
      operation: options.operation,
      targetResource: options.targetResource,
      canonicalArgumentsDigest: digest,
      idempotencyKey,
    };
    const store = this.mutationReceiptStoreFor(options.workspace);
    let resume = false;
    const existing = await store.get(idempotencyKey);
    if (existing !== undefined) {
      const reservation = await store.reserve(identity);
      if (reservation.disposition === "replay_completed") {
        options.metadata.idempotencyOutcome = "completed_replay";
        const result = options.resultSchema.parse(reservation.receipt.result);
        const resultSha = options.resultSha?.(result);
        if (resultSha !== undefined) options.metadata.resultSha = resultSha;
        return result;
      }
      // reserve() has checked the complete identity, including the approval
      // digest. Only the protected SQLite CAS can authorize a new dispatch.
      resume = options.operation === "github_create_validation_branch" && options.resumeValidationReservation === true;
      if (!resume) throw new AppError(
        "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        "The source-control mutation requires reconciliation before another backend invocation.",
      );
    }

    if (options.confirmableOperation !== undefined) {
      const binding = {
        workspaceId: options.workspace.id,
        operation: options.confirmableOperation,
        targetResource: options.targetResource,
        canonicalArgumentsDigest: digest,
      };
      const confirmationId = readConfirmationId(options.input);
      if (confirmationId === undefined && options.requireConfirmation !== false) {
        const confirmation = this.typedConfirmationRegistry.create(binding);
        options.metadata.idempotencyOutcome = "confirmation_required";
        return options.resultSchema.parse({
          status: "confirmation_required",
          confirmationId: confirmation.confirmationId,
          expiresAt: confirmation.expiresAt,
          operation: options.confirmableOperation,
          targetResource: options.targetResource,
        });
      }
      if (confirmationId !== undefined) {
        this.typedConfirmationRegistry.consume(confirmationId, binding);
      }
    }

    // Only the validation authority can defer reservation until its read-only
    // preflight succeeds. It must reserve before its atomic consume and POST.
    let executing = false;
    const deferred = options.operation === "github_create_validation_branch";
    const reserve = async () => {
      if (executing) throw new AppError("INVALID_ARGUMENT", "Duplicate reservation.");
      const reservation = await store.reserve(identity);
      if (!deferred && reservation.disposition === "replay_completed") {
        options.metadata.idempotencyOutcome = "completed_replay";
        return { result: options.resultSchema.parse(reservation.receipt.result) };
      }
      if (resume && reservation.disposition === "reconciliation_required") {
        if (reservation.receipt.state === "reserved") await store.markExecuting(identity);
        executing = true;
        return;
      }
      if (resume || reservation.disposition !== "execute") {
        throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED",
          "The source-control mutation requires reconciliation before another backend invocation.");
      }
      await store.markExecuting(identity);
      executing = true;
    };
    if (!deferred) {
      const replay = await reserve();
      if (replay) return replay.result;
    }
    try {
      const result = options.resultSchema.parse(await options.backend(async () => { await reserve(); }));
      if (!executing) throw new AppError("INVALID_ARGUMENT", "Missing reservation.");
      await store.markCompleted(identity, result);
      options.metadata.idempotencyOutcome = "executed";
      const resultSha = options.resultSha?.(result);
      if (resultSha !== undefined) options.metadata.resultSha = resultSha;
      return result;
    } catch (error) {
      if (!executing) throw error;
      try {
        await store.markReconciliationRequired(identity);
      } catch {}
      throw error;
    }
  }

  private async assertGitHubRepositoryCapability(
    workspace: ResolvedWorkspace,
    capability: SourceControlCapability,
    repository: string,
    root: string,
    mutation: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const configuredAdditional = workspace.sourceControl?.additionalRepositories.some(
      (candidate) => candidate.toLocaleLowerCase("en-US") === repository.toLocaleLowerCase("en-US"),
    ) ?? false;
    const canonicalRepository = configuredAdditional
      ? undefined
      : await this.canonicalGitHubRepository(workspace.id, root, signal);
    assertSourceControlCapability({
      policy: workspace,
      capability,
      repository,
      ...(canonicalRepository === undefined ? {} : { canonicalRepository }),
      mutation,
    });
  }

  private async canonicalGitHubRepository(
    workspaceId: string,
    root: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    try {
      const origin = await (await this.getGitOriginResolver()).canonicalOriginUrl(
        workspaceId,
        root,
        signal,
      );
      return parseGitHubRepositoryOrigin(origin);
    } catch {
      return undefined;
    }
  }

  private async currentGitBranch(
    workspace: ResolvedWorkspace,
    root: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const result = await this.gitService.inspect(
      workspace,
      inspectGitInputSchema.parse({
        workspaceId: workspace.id,
        root,
        diffMode: "none",
      }),
      signal,
    );
    return result.branch;
  }

  private mutationReceiptStoreFor(workspace: ResolvedWorkspace): MutationReceiptStore {
    if (this.injectedMutationReceiptStore !== undefined) {
      return this.injectedMutationReceiptStore;
    }
    const existing = this.mutationReceiptStores.get(workspace.id);
    if (existing !== undefined) return existing;
    const store = new FileMutationReceiptStore(workspace.canonicalRootPath, {
      workspaceId: workspace.id,
      aggregate: workspace.workspaceKind === "aggregate",
      ...(this.mutationReceiptStateRoot === undefined ? {} : { stateRoot: this.mutationReceiptStateRoot }),
    });
    this.mutationReceiptStores.set(workspace.id, store);
    return store;
  }

  private async getGitRepositoryService(): Promise<GitRepositoryService> {
    this.gitRepositoryServicePromise ??= GitRepositoryService.create(this.registry);
    return this.gitRepositoryServicePromise;
  }

  private async getGitRepositoryExecutor(): Promise<GitRepositoryExecutor> {
    return this.injectedGitRepositoryExecutor ?? this.getGitRepositoryService();
  }

  private async getGitOriginResolver(): Promise<GitOriginResolver> {
    return this.injectedGitOriginResolver ?? this.getGitRepositoryService();
  }

  private async getGitHubWorkflowApiClient(): Promise<GitHubWorkflowApiClient> {
    if (this.injectedWorkflowClient) return this.injectedWorkflowClient;
    this.workflowClientPromise ??= (async () => new GitHubHttpClient({
      credentialProvider: await GhCliUserCredentialProvider.create(),
    }))();
    return this.workflowClientPromise;
  }

  private async getGitHubExecutor(): Promise<GitHubExecutor> {
    if (this.injectedGitHubExecutor !== undefined) return this.injectedGitHubExecutor;
    this.gitHubExecutorPromise ??= (async () => {
      const credentialProvider = await GhCliUserCredentialProvider.create();
      return new GitHubService(new GitHubHttpClient({ credentialProvider }), new GitHubActionsArtifactIngestor({ credentialProvider }));
    })();
    return this.gitHubExecutorPromise;
  }
  private async runValidatedAudited<TInput extends { workspaceId: string }, TResult>(
    operationName: string,
    operation: WorkspaceOperation,
    schema: {
      safeParse(value: unknown):
        | { success: true; data: TInput }
        | { success: false };
    },
    input: unknown,
    context: OperationContext,
    getMetadata: (parsed: TInput) => AuditMetadata,
    action: (
      workspace: ReturnType<WorkspaceRegistry["get"]>,
      parsed: TInput,
      context: OperationContext,
    ) => Promise<TResult>,
  ): Promise<TResult> {
    const startedAt = performance.now();
    let workspaceId = getUntrustedWorkspaceId(input);
    let metadata: AuditMetadata = {};
    let permissionProfile: ReturnType<WorkspaceRegistry["get"]>["permissionProfile"] | undefined;
    try {
      const parsed = parseInput(schema, input);
      workspaceId = parsed.workspaceId;
      metadata = getMetadata(parsed);
      const workspace = this.registry.get(workspaceId);
      permissionProfile = workspace.permissionProfile;
      assertPermission(permissionProfile, operation);
      const result = await action(workspace, parsed, context);
      await this.audit.write(
        makeAuditEntry({
          operationName,
          workspaceId,
          ...(context.correlationId === undefined
            ? {}
            : { correlationId: context.correlationId }),
          permissionProfile,
          metadata,
          resultSize: serializedSize(result),
          startedAt,
          status: "allowed",
        }),
      );
      return result;
    } catch (error) {
      const appError = asAppError(error);
      await this.audit.write(
        makeAuditEntry({
          operationName,
          workspaceId,
          ...(context.correlationId === undefined
            ? {}
            : { correlationId: context.correlationId }),
          permissionProfile,
          metadata,
          startedAt,
          status: isDenied(appError) ? "denied" : "error",
          reason: appError.code,
          ...(appError.lifecycle === undefined
            ? {}
            : { lifecycle: appError.lifecycle }),
        }),
      );
      throw appError;
    }
  }
}

function localGitRepositoryTarget(workspaceId: string, root: string): string {
  return `git:${workspaceId}:${root}`;
}

function deriveSourceControlIdempotencyKey(
  input: unknown,
  context: OperationContext,
): string {
  const confirmationId = readConfirmationId(input);
  const value =
    context.idempotencyKey ??
    confirmationId ??
    context.invocationId ??
    context.correlationId;
  if (value === undefined) {
    throw new AppError(
      "INVALID_ARGUMENT",
      "Source-control mutation requires an idempotency, invocation, correlation or confirmation identity.",
    );
  }
  return value;
}

function sourceControlAutonomyEnabled(workspace: ResolvedWorkspace): boolean {
  return (
    workspace.confirmationMode === "trusted-workspace" &&
    workspace.permissionProfile === "full-repo-write"
  );
}

function readConfirmationId(input: unknown): string | undefined {
  if (
    typeof input === "object" &&
    input !== null &&
    "confirmationId" in input &&
    typeof input.confirmationId === "string" &&
    input.confirmationId.length > 0
  ) {
    return input.confirmationId;
  }
  return undefined;
}


function resolveBackgroundTaskStateDirectory(): string {
  const explicit = process.env.VS_CODE_GPT_BACKGROUND_TASKS_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  const dataDirectory = process.env.VS_CODE_GPT_DATA_DIR?.trim();
  const runtimeRoot = dataDirectory ? path.resolve(dataDirectory) : path.resolve("runtime");
  return path.join(runtimeRoot, "background-tasks");
}

function getUntrustedWorkspaceId(input: unknown): string {
  if (
    typeof input === "object" &&
    input !== null &&
    "workspaceId" in input &&
    typeof input.workspaceId === "string" &&
    input.workspaceId.length > 0
  ) {
    return input.workspaceId;
  }
  return "-";
}

function parseInput<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new AppError("INVALID_ARGUMENT", "Input does not match the operation schema.");
  }
  return result.data;
}

function serializedSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function elapsed(startedAt: number): number {
  return Math.max(0, Math.round((performance.now() - startedAt) * 1000) / 1000);
}

function isDenied(error: AppError): boolean {
  return [
    "WORKSPACE_NOT_FOUND",
    "WORKSPACE_DISABLED",
    "PERMISSION_DENIED",
    "INVALID_PATH",
    "PATH_OUTSIDE_WORKSPACE",
    "PATH_OUTSIDE_ALLOWED_ROOTS",
    "BLOCKED_PATH",
    "WRITE_NOT_ALLOWED",
    "SHELL_NOT_ALLOWED",
    "COMMAND_CONFIRMATION_INVALID",
    "SOURCE_CONTROL_CAPABILITY_DENIED",
    "SOURCE_CONTROL_CONFIRMATION_INVALID",
    "GIT_PROTECTED_BRANCH",
  ].includes(error.code);
}

function makeAuditEntry(input: {
  operationName: string;
  workspaceId: string;
  correlationId?: string;
  permissionProfile: ReturnType<WorkspaceRegistry["get"]>["permissionProfile"] | undefined;
  metadata: AuditMetadata;
  resultSize?: number;
  startedAt: number;
  status: AuditEntry["status"];
  reason?: string;
  lifecycle?: AuditEntry["lifecycle"];
}): AuditEntry {
  return {
    timestamp: new Date().toISOString(),
    operation: input.operationName,
    workspaceId: input.workspaceId,
    ...(input.correlationId === undefined
      ? {}
      : { correlationId: input.correlationId }),
    ...(input.permissionProfile === undefined
      ? {}
      : { permissionProfile: input.permissionProfile }),
    ...(input.metadata.path === undefined ? {} : { path: input.metadata.path }),
    ...(input.metadata.sourceControlCapability === undefined ? {} : { sourceControlCapability: input.metadata.sourceControlCapability }),
    ...(input.metadata.targetResource === undefined ? {} : { targetResource: input.metadata.targetResource }),
    ...(input.metadata.expectedSha === undefined ? {} : { expectedSha: input.metadata.expectedSha }),
    ...(input.metadata.resultSha === undefined ? {} : { resultSha: input.metadata.resultSha }),
    ...(input.metadata.idempotencyOutcome === undefined ? {} : { idempotencyOutcome: input.metadata.idempotencyOutcome }),
    ...(input.metadata.query === undefined
      ? {}
      : {
          queryHash: createHash("sha256").update(input.metadata.query).digest("hex"),
          queryLength: input.metadata.query.length,
        }),
    ...(input.resultSize === undefined ? {} : { resultSize: input.resultSize }),
    durationMs: elapsed(input.startedAt),
    status: input.status,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    ...(input.lifecycle === undefined ? {} : { lifecycle: input.lifecycle }),
  };
}

const MCP_UPDATE_WORKSPACE = "mcp-access-stack";
const MCP_UPDATE_OWNER = "iFael";
const MCP_UPDATE_REPOSITORY = "mcp-access-stack";

function publicMcpUpdate(record: McpUpdateRecord) {
  const { stage, activate, bootstrap, release, companion } = record.data;
  const publicRun = ({ operationId, runId }: NonNullable<typeof stage>) =>
    ({ operationId, ...(runId === undefined ? {} : { runId }) });
  return {
    updateId: record.updateId,
    mainSha: record.mainSha,
    ...(record.planId === undefined ? {} : { planId: record.planId }),
    status: record.status,
    step: record.step,
    skipped: record.skipped,
    ...(record.error === undefined ? {} : { error: record.error }),
    ...(record.confirmation === undefined ? {} : { confirmation: record.confirmation }),
    ...(record.data.tag === undefined ? {} : { tag: record.data.tag }),
    ...(record.data.activeBefore === undefined ? {} : { activeBefore: record.data.activeBefore }),
    ...(record.data.companionTag === undefined ? {} : { companionTag: record.data.companionTag }),
    workflows: {
      ...(stage === undefined ? {} : { stage: publicRun(stage) }),
      ...(activate === undefined ? {} : { activate: publicRun(activate) }),
      ...(bootstrap === undefined ? {} : { bootstrap }),
      ...(release === undefined ? {} : { release }),
      ...(companion === undefined ? {} : { companion }),
    },
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}
