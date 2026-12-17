import type {
  BackgroundTaskListResult,
  BackgroundTaskLogsLookupResult,
  BackgroundTaskOutputResult,
  BackgroundTaskResult,
  BackgroundTaskStdinResult,
  BackgroundTaskWaitResult,
  CancelBackgroundTaskInput,
  GetBackgroundTaskInput,
  WaitBackgroundTaskInput,
  GetWorkspaceContextInput,
  GetWorkspaceContextResult,
  InspectGitInput,
  InspectGitResult,
  ListBackgroundTasksInput,
  ListFilesInput,
  ListFilesResult,
  ListWorkspaceRootsInput,
  ListWorkspaceRootsResult,
  OperationContext,
  PatchFileInput,
  PatchFileResult,
  DeleteFileInput,
  DeleteFileResult,
  GetReleaseStateInput,
  GetReleaseStateResult,
  PrepareReleaseInput,
  PrepareReleaseResult,
  PromoteReleaseInput,
  PromoteReleaseResult,
  PruneReleasesInput,
  PruneReleasesResult,
  ArchiveReleaseCandidateInput,
  ArchiveReleaseCandidateResult,
  ReadBackgroundTaskLogsInput,
  ReadBackgroundTaskOutputInput,
  ReadFileInput,
  ReadFileResult,
  ReadBinaryFileInput,
  ReadBinaryFileResult,
  RunWorkspaceValidationInput,
  RunWorkspaceValidationResult,
  SearchFilesInput,
  SearchFilesResult,
  StartBackgroundTaskInput,
  StartBackgroundTaskResult,
  WriteBackgroundTaskStdinInput,
  WriteFileInput,
  WriteFileResult,
  RunCommandInput,
  RunCommandResult,
  WorkspaceExecutor,
  GitRepositoryExecutor,
  GitHubChecksWatchExecutor,
  GitHubExecutor,
  WorkspaceSummary,
} from "@vs-code-gpt/shared";
import type { LocalAgent } from "./local-agent.js";

/** Delegates workspace operations to a LocalAgent running in the same process. */
export class InProcessWorkspaceExecutor implements WorkspaceExecutor, GitRepositoryExecutor, GitHubExecutor, GitHubChecksWatchExecutor {
  constructor(private readonly agent: LocalAgent) {}

  listWorkspaces(context?: OperationContext): Promise<WorkspaceSummary[]> {
    return this.agent.listWorkspaces(context);
  }

  listWorkspaceRoots(
    input: ListWorkspaceRootsInput,
    context?: OperationContext,
  ): Promise<ListWorkspaceRootsResult> {
    return this.agent.listWorkspaceRoots(input, context);
  }

  listFiles(input: ListFilesInput, context?: OperationContext): Promise<ListFilesResult> {
    return this.agent.listFiles(input, context);
  }

  readFile(input: ReadFileInput, context?: OperationContext): Promise<ReadFileResult> {
    return this.agent.readFile(input, context);
  }

  readBinaryFile(
    input: ReadBinaryFileInput,
    context?: OperationContext,
  ): Promise<ReadBinaryFileResult> {
    return this.agent.readBinaryFile(input, context);
  }

  writeFile(input: WriteFileInput, context?: OperationContext): Promise<WriteFileResult> {
    return this.agent.writeFile(input, context);
  }

  patchFile(input: PatchFileInput, context?: OperationContext): Promise<PatchFileResult> {
    return this.agent.patchFile(input, context);
  }

  deleteFile(input: DeleteFileInput, context?: OperationContext): Promise<DeleteFileResult> {
    return this.agent.deleteFile(input, context);
  }

  oracleReleaseAdvance(
    input:import("@vs-code-gpt/shared").OracleReleaseAdvanceInput,
    context?:OperationContext,
  ):Promise<import("@vs-code-gpt/shared").OracleReleaseAdvanceResult>{
    return this.agent.oracleReleaseAdvance(input,context);
  }

  mcpUpdate(
    input:import("@vs-code-gpt/shared").McpUpdateInput,
    context?:OperationContext,
  ):Promise<import("@vs-code-gpt/shared").McpUpdateResult>{
    return this.agent.mcpUpdate(input,context);
  }

  oracleListInstances(
    input: import("@vs-code-gpt/shared").OracleListInstancesInput,
    context?: OperationContext,
  ): Promise<import("@vs-code-gpt/shared").OracleListInstancesResult> {
    return this.agent.oracleListInstances(input, context);
  }

  oracleDiskAudit(
    input: import("@vs-code-gpt/shared").OracleDiskAuditInput,
    context?: OperationContext,
  ): Promise<import("@vs-code-gpt/shared").OracleDiskAuditResult> {
    return this.agent.oracleDiskAudit(input, context);
  }

  oracleAdmin(input: import("@vs-code-gpt/shared").OracleAdminInput, context?: OperationContext) {
    return this.agent.oracleAdmin(input, context);
  }

  remoteHostEnrollment(input: import("@vs-code-gpt/shared").RemoteHostEnrollmentInput, context?: OperationContext) {
    return this.agent.remoteHostEnrollment(input, context);
  }

  remoteHostAdmin(input: import("@vs-code-gpt/shared").RemoteHostAdminInput, context?: OperationContext) {
    return this.agent.remoteHostAdmin(input, context);
  }

  credentialServiceProvision(input: import("@vs-code-gpt/shared").CredentialServiceProvisionInput, context?: OperationContext) {
    return this.agent.credentialServiceProvision(input, context);
  }

  oracleDiskAuditProvision(
    input: import("@vs-code-gpt/shared").OracleDiskAuditProvisionInput,
    context?: OperationContext,
  ): Promise<import("@vs-code-gpt/shared").OracleDiskAuditProvisionResult> {
    return this.agent.oracleDiskAuditProvision(input, context);
  }

  workspaceInstallDependencies(input: import("@vs-code-gpt/shared").WorkspaceDependencyInstallInput, context?: OperationContext) {
    return this.agent.workspaceInstallDependencies(input, context);
  }

  oracleAptMaintenance(
    input: import("@vs-code-gpt/shared").OracleAptMaintenanceInput,
    context?: OperationContext,
  ): Promise<import("@vs-code-gpt/shared").OracleAptMaintenanceResult> {
    return this.agent.oracleAptMaintenance(input, context);
  }

  getReleaseState(
    input: GetReleaseStateInput,
    context?: OperationContext,
  ): Promise<GetReleaseStateResult> {
    return this.agent.getReleaseState(input, context);
  }

  prepareRelease(
    input: PrepareReleaseInput,
    context?: OperationContext,
  ): Promise<PrepareReleaseResult> {
    return this.agent.prepareRelease(input, context);
  }

  promoteRelease(
    input: PromoteReleaseInput,
    context?: OperationContext,
  ): Promise<PromoteReleaseResult> {
    return this.agent.promoteRelease(input, context);
  }

  archiveReleaseCandidate(input: ArchiveReleaseCandidateInput, context?: OperationContext): Promise<ArchiveReleaseCandidateResult> {
    return this.agent.archiveReleaseCandidate(input, context);
  }

  pruneReleases(input: PruneReleasesInput, context?: OperationContext): Promise<PruneReleasesResult> {
    return this.agent.pruneReleases(input, context);
  }

  runValidation(
    input: RunWorkspaceValidationInput,
    context?: OperationContext,
  ): Promise<RunWorkspaceValidationResult> {
    return this.agent.runValidation(input, context);
  }

  runCommand(input: RunCommandInput, context?: OperationContext): Promise<RunCommandResult> {
    return this.agent.runCommand(input, context);
  }

  serviceGetStatus(
    input: import("@vs-code-gpt/shared").ServiceGetStatusInput,
    context?: OperationContext,
  ): Promise<import("@vs-code-gpt/shared").ManagedServiceSnapshot> {
    return this.agent.serviceGetStatus(input, context);
  }

  serviceStart(
    input: import("@vs-code-gpt/shared").ServiceStartInput,
    context?: OperationContext,
  ): Promise<import("@vs-code-gpt/shared").ServiceStartResult> {
    return this.agent.serviceStart(input, context);
  }

  searchFiles(input: SearchFilesInput, context?: OperationContext): Promise<SearchFilesResult> {
    return this.agent.searchFiles(input, context);
  }

  gitReceiptInventory(...args: Parameters<NonNullable<WorkspaceExecutor["gitReceiptInventory"]>>) {
    return this.agent.gitReceiptInventory(...args);
  }

  gitReceiptOriginProbe(...args: Parameters<NonNullable<WorkspaceExecutor["gitReceiptOriginProbe"]>>) {
    return this.agent.gitReceiptOriginProbe(...args);
  }

  receiptSnapshotPage(...args: Parameters<NonNullable<WorkspaceExecutor["receiptSnapshotPage"]>>) {
    return this.agent.receiptSnapshotPage(...args);
  }

  gitReceiptFenceProbe(...args: Parameters<NonNullable<WorkspaceExecutor["gitReceiptFenceProbe"]>>) {
    return this.agent.gitReceiptFenceProbe(...args);
  }

  inspectGit(input: InspectGitInput, context?: OperationContext): Promise<InspectGitResult> {
    return this.agent.inspectGit(input, context);
  }

  getWorkspaceContext(
    input: GetWorkspaceContextInput,
    context?: OperationContext,
  ): Promise<GetWorkspaceContextResult> {
    return this.agent.getWorkspaceContext(input, context);
  }

  startBackgroundTask(
    input: StartBackgroundTaskInput,
    context?: OperationContext,
  ): Promise<StartBackgroundTaskResult> {
    return this.agent.startBackgroundTask(input, context);
  }

  getBackgroundTask(
    input: GetBackgroundTaskInput,
    context?: OperationContext,
  ): Promise<BackgroundTaskResult> {
    return this.agent.getBackgroundTask(input, context);
  }

  waitBackgroundTask(
    input: WaitBackgroundTaskInput,
    context?: OperationContext,
  ): Promise<BackgroundTaskWaitResult> {
    return this.agent.waitBackgroundTask(input, context);
  }
  listBackgroundTasks(
    input: ListBackgroundTasksInput,
    context?: OperationContext,
  ): Promise<BackgroundTaskListResult> {
    return this.agent.listBackgroundTasks(input, context);
  }

  cancelBackgroundTask(
    input: CancelBackgroundTaskInput,
    context?: OperationContext,
  ): Promise<BackgroundTaskResult> {
    return this.agent.cancelBackgroundTask(input, context);
  }

  readBackgroundTaskLogs(
    input: ReadBackgroundTaskLogsInput,
    context?: OperationContext,
  ): Promise<BackgroundTaskLogsLookupResult> {
    return this.agent.readBackgroundTaskLogs(input, context);
  }

  writeBackgroundTaskStdin(
    input: WriteBackgroundTaskStdinInput,
    context?: OperationContext,
  ): Promise<BackgroundTaskStdinResult> {
    return this.agent.writeBackgroundTaskStdin(input, context);
  }

  readBackgroundTaskOutput(
    input: ReadBackgroundTaskOutputInput,
    context?: OperationContext,
  ): Promise<BackgroundTaskOutputResult> {
    return this.agent.readBackgroundTaskOutput(input, context);
  }
  deleteBranch(...args: Parameters<GitRepositoryExecutor["deleteBranch"]>) {
    return this.agent.gitDeleteBranch(...args);
  }
  createBranch(...args: Parameters<GitRepositoryExecutor["createBranch"]>) {
    return this.agent.gitCreateBranch(...args);
  }
  createWorktree(...args: Parameters<GitRepositoryExecutor["createWorktree"]>) {
    return this.agent.gitCreateWorktree(...args);
  }
  removeWorktree(...args: Parameters<GitRepositoryExecutor["removeWorktree"]>) {
    return this.agent.gitRemoveWorktree(...args);
  }
  detachWorktree(...args: Parameters<GitRepositoryExecutor["detachWorktree"]>) {
    return this.agent.gitDetachWorktree(...args);
  }
  stashPaths(...args: Parameters<GitRepositoryExecutor["stashPaths"]>) {
    return this.agent.gitStashPaths(...args);
  }
  stagePaths(...args: Parameters<GitRepositoryExecutor["stagePaths"]>) {
    return this.agent.gitStagePaths(...args);
  }
  unstagePaths(...args: Parameters<GitRepositoryExecutor["unstagePaths"]>) {
    return this.agent.gitUnstagePaths(...args);
  }
  commit(...args: Parameters<GitRepositoryExecutor["commit"]>) {
    return this.agent.gitCommit(...args);
  }
  mergeBranch(...args: Parameters<GitRepositoryExecutor["mergeBranch"]>) {
    return this.agent.gitMergeBranch(...args);
  }
  syncBranch(...args: Parameters<GitRepositoryExecutor["syncBranch"]>) {
    return this.agent.gitSyncBranch(...args);
  }
  pushBranch(...args: Parameters<GitRepositoryExecutor["pushBranch"]>) {
    return this.agent.gitPushBranch(...args);
  }
  publishTag(...args: Parameters<GitRepositoryExecutor["publishTag"]>) {
    return this.agent.gitPublishTag(...args);
  }
  getRepository(...args: Parameters<GitHubExecutor["getRepository"]>) {
    return this.agent.githubGetRepository(...args);
  }
  getCommitChecks(...args: Parameters<GitHubExecutor["getCommitChecks"]>) {
    return this.agent.githubGetCommitChecks(...args);
  }
  githubRerunFailedJobs(...args: Parameters<LocalAgent["githubRerunFailedJobs"]>) {
    return this.agent.githubRerunFailedJobs(...args);
  }
  githubWorkflowOperation(...args: Parameters<LocalAgent["githubWorkflowOperation"]>) {
    return this.agent.githubWorkflowOperation(...args);
  }
  materializeActionsArtifact(...args: Parameters<GitHubExecutor["materializeActionsArtifact"]>) {
    const [input, _workspaceRoot, context] = args;
    return this.agent.githubMaterializeActionsArtifact(input, context);
  }
  startCommitChecksWatch(...args: Parameters<GitHubChecksWatchExecutor["startCommitChecksWatch"]>) {
    return this.agent.githubStartCommitChecksWatch(...args);
  }
  getCommitChecksWatches(...args: Parameters<GitHubChecksWatchExecutor["getCommitChecksWatches"]>) {
    return this.agent.githubGetCommitChecksWatches(...args);
  }
  waitCommitChecksWatch(...args: Parameters<GitHubChecksWatchExecutor["waitCommitChecksWatch"]>) {
    return this.agent.githubWaitCommitChecksWatch(...args);
  }
  createRepository(...args: Parameters<GitHubExecutor["createRepository"]>) {
    return this.agent.githubCreateRepository(...args);
  }
  getPullRequest(...args: Parameters<GitHubExecutor["getPullRequest"]>) {
    return this.agent.githubGetPullRequest(...args);
  }
  createPullRequest(...args: Parameters<GitHubExecutor["createPullRequest"]>) {
    return this.agent.githubCreatePullRequest(...args);
  }
  closePullRequest(...args: Parameters<GitHubExecutor["closePullRequest"]>) {
    return this.agent.githubClosePullRequest(...args);
  }
  markPullRequestReady(...args: Parameters<GitHubExecutor["markPullRequestReady"]>) {
    return this.agent.githubMarkPullRequestReady(...args);
  }
  mergePullRequest(...args: Parameters<GitHubExecutor["mergePullRequest"]>) {
    return this.agent.githubMergePullRequest(...args);
  }
  githubRead(...args: Parameters<LocalAgent["githubRead"]>) {
    return this.agent.githubRead(...args);
  }
  githubIssueWrite(...args: Parameters<LocalAgent["githubIssueWrite"]>) {
    return this.agent.githubIssueWrite(...args);
  }
  httpGet(...args: Parameters<LocalAgent["httpGet"]>) {
    return this.agent.httpGet(...args);
  }
}
