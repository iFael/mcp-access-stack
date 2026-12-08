import { AppError, type GitHubChecksWatchExecutor, type GitHubExecutor, type GitRepositoryExecutor, type WorkspaceExecutor } from "@vs-code-gpt/shared";

type SubprocessFallback = WorkspaceExecutor & Partial<GitRepositoryExecutor> & Partial<GitHubExecutor> & Partial<GitHubChecksWatchExecutor>;

/**
 * Future offload path for heavy operations (`searchFiles`, `listFiles`, `inspectGit`).
 * PoC keeps all work in-process via {@link InProcessWorkspaceExecutor}.
 */
export class SubprocessWorkspaceExecutor implements WorkspaceExecutor, GitRepositoryExecutor, GitHubExecutor, GitHubChecksWatchExecutor {
  constructor(private readonly fallback?: SubprocessFallback) {}

  private notImplemented(operation: string): never {
    throw new AppError(
      "INTERNAL_ERROR",
      `SubprocessWorkspaceExecutor is not implemented yet (${operation}). Use InProcessWorkspaceExecutor for the PoC.`,
    );
  }

  listWorkspaces(...args: Parameters<WorkspaceExecutor["listWorkspaces"]>) {
    return this.fallback?.listWorkspaces(...args) ??
      Promise.reject(this.notImplemented("listWorkspaces"));
  }

  listWorkspaceRoots(...args: Parameters<WorkspaceExecutor["listWorkspaceRoots"]>) {
    return this.fallback?.listWorkspaceRoots(...args) ??
      Promise.reject(this.notImplemented("listWorkspaceRoots"));
  }

  listFiles(...args: Parameters<WorkspaceExecutor["listFiles"]>) {
    return this.fallback?.listFiles(...args) ??
      Promise.reject(this.notImplemented("listFiles"));
  }

  readFile(...args: Parameters<WorkspaceExecutor["readFile"]>) {
    return this.fallback?.readFile(...args) ??
      Promise.reject(this.notImplemented("readFile"));
  }

  readBinaryFile(...args: Parameters<WorkspaceExecutor["readBinaryFile"]>) {
    return this.fallback?.readBinaryFile(...args) ??
      Promise.reject(this.notImplemented("readBinaryFile"));
  }

  writeFile(...args: Parameters<WorkspaceExecutor["writeFile"]>) {
    return this.fallback?.writeFile(...args) ??
      Promise.reject(this.notImplemented("writeFile"));
  }

  patchFile(...args: Parameters<WorkspaceExecutor["patchFile"]>) {
    return this.fallback?.patchFile(...args) ??
      Promise.reject(this.notImplemented("patchFile"));
  }

  deleteFile(...args: Parameters<WorkspaceExecutor["deleteFile"]>) {
    return this.fallback?.deleteFile(...args) ??
      Promise.reject(this.notImplemented("deleteFile"));
  }

  oracleReleaseAdvance(...args:Parameters<WorkspaceExecutor["oracleReleaseAdvance"]>){
    return this.fallback?.oracleReleaseAdvance(...args) ??
      Promise.reject(this.notImplemented("oracleReleaseAdvance"));
  }

  mcpUpdate(...args:Parameters<WorkspaceExecutor["mcpUpdate"]>){
    return this.fallback?.mcpUpdate(...args) ??
      Promise.reject(this.notImplemented("mcpUpdate"));
  }

  oracleListInstances(...args: Parameters<WorkspaceExecutor["oracleListInstances"]>) {
    return this.fallback?.oracleListInstances(...args) ??
      Promise.reject(this.notImplemented("oracleListInstances"));
  }

  oracleDiskAudit(...args: Parameters<WorkspaceExecutor["oracleDiskAudit"]>) {
    return this.fallback?.oracleDiskAudit(...args) ??
      Promise.reject(this.notImplemented("oracleDiskAudit"));
  }

  oracleAdmin(...args: Parameters<NonNullable<WorkspaceExecutor["oracleAdmin"]>>) {
    return this.fallback?.oracleAdmin?.(...args) ?? Promise.reject(this.notImplemented("oracleAdmin"));
  }

  remoteHostEnrollment(...args: Parameters<NonNullable<WorkspaceExecutor["remoteHostEnrollment"]>>) {
    return this.fallback?.remoteHostEnrollment?.(...args) ?? Promise.reject(this.notImplemented("remoteHostEnrollment"));
  }

  remoteHostAdmin(...args: Parameters<NonNullable<WorkspaceExecutor["remoteHostAdmin"]>>) {
    return this.fallback?.remoteHostAdmin?.(...args) ?? Promise.reject(this.notImplemented("remoteHostAdmin"));
  }

  credentialServiceProvision(...args: Parameters<NonNullable<WorkspaceExecutor["credentialServiceProvision"]>>) {
    return this.fallback?.credentialServiceProvision?.(...args) ?? Promise.reject(this.notImplemented("credentialServiceProvision"));
  }

  oracleDiskAuditProvision(...args: Parameters<WorkspaceExecutor["oracleDiskAuditProvision"]>) {
    return this.fallback?.oracleDiskAuditProvision(...args) ??
      Promise.reject(this.notImplemented("oracleDiskAuditProvision"));
  }

  workspaceInstallDependencies(...args: Parameters<NonNullable<WorkspaceExecutor["workspaceInstallDependencies"]>>) {
    return this.fallback?.workspaceInstallDependencies?.(...args) ?? Promise.reject(this.notImplemented("workspaceInstallDependencies"));
  }

  oracleAptMaintenance(...args: Parameters<WorkspaceExecutor["oracleAptMaintenance"]>) {
    return this.fallback?.oracleAptMaintenance(...args) ??
      Promise.reject(this.notImplemented("oracleAptMaintenance"));
  }

  getReleaseState(...args: Parameters<WorkspaceExecutor["getReleaseState"]>) {
    return this.fallback?.getReleaseState(...args) ??
      Promise.reject(this.notImplemented("getReleaseState"));
  }

  prepareRelease(...args: Parameters<WorkspaceExecutor["prepareRelease"]>) {
    return this.fallback?.prepareRelease(...args) ??
      Promise.reject(this.notImplemented("prepareRelease"));
  }

  promoteRelease(...args: Parameters<WorkspaceExecutor["promoteRelease"]>) {
    return this.fallback?.promoteRelease(...args) ??
      Promise.reject(this.notImplemented("promoteRelease"));
  }

  archiveReleaseCandidate(...args: Parameters<NonNullable<WorkspaceExecutor["archiveReleaseCandidate"]>>) {
    return this.fallback?.archiveReleaseCandidate?.(...args) ??
      Promise.reject(this.notImplemented("archiveReleaseCandidate"));
  }

  pruneReleases(...args: Parameters<WorkspaceExecutor["pruneReleases"]>) {
    return this.fallback?.pruneReleases(...args) ?? Promise.reject(this.notImplemented("pruneReleases"));
  }

  runValidation(...args: Parameters<WorkspaceExecutor["runValidation"]>) {
    return this.fallback?.runValidation(...args) ??
      Promise.reject(this.notImplemented("runValidation"));
  }

  runCommand(...args: Parameters<WorkspaceExecutor["runCommand"]>) {
    return this.fallback?.runCommand(...args) ??
      Promise.reject(this.notImplemented("runCommand"));
  }

  serviceGetStatus(...args: Parameters<WorkspaceExecutor["serviceGetStatus"]>) {
    return this.fallback?.serviceGetStatus(...args) ??
      Promise.reject(this.notImplemented("serviceGetStatus"));
  }

  serviceStart(...args: Parameters<WorkspaceExecutor["serviceStart"]>) {
    return this.fallback?.serviceStart(...args) ??
      Promise.reject(this.notImplemented("serviceStart"));
  }

  searchFiles(...args: Parameters<WorkspaceExecutor["searchFiles"]>) {
    return this.fallback?.searchFiles(...args) ??
      Promise.reject(this.notImplemented("searchFiles"));
  }

  gitReceiptInventory(...args: Parameters<NonNullable<WorkspaceExecutor["gitReceiptInventory"]>>) {
    return this.fallback?.gitReceiptInventory?.(...args) ?? Promise.resolve({ state: "unsupported" as const });
  }

  inspectGit(...args: Parameters<WorkspaceExecutor["inspectGit"]>) {
    return this.fallback?.inspectGit(...args) ??
      Promise.reject(this.notImplemented("inspectGit"));
  }

  getWorkspaceContext(
    ...args: Parameters<WorkspaceExecutor["getWorkspaceContext"]>
  ) {
    return this.fallback?.getWorkspaceContext(...args) ??
      Promise.reject(this.notImplemented("getWorkspaceContext"));
  }

  startBackgroundTask(
    ...args: Parameters<WorkspaceExecutor["startBackgroundTask"]>
  ) {
    return this.fallback?.startBackgroundTask(...args) ??
      Promise.reject(this.notImplemented("startBackgroundTask"));
  }

  getBackgroundTask(
    ...args: Parameters<WorkspaceExecutor["getBackgroundTask"]>
  ) {
    return this.fallback?.getBackgroundTask(...args) ??
      Promise.reject(this.notImplemented("getBackgroundTask"));
  }

  waitBackgroundTask(
    ...args: Parameters<WorkspaceExecutor["waitBackgroundTask"]>
  ) {
    return this.fallback?.waitBackgroundTask(...args) ??
      Promise.reject(this.notImplemented("waitBackgroundTask"));
  }
  listBackgroundTasks(
    ...args: Parameters<WorkspaceExecutor["listBackgroundTasks"]>
  ) {
    return this.fallback?.listBackgroundTasks(...args) ??
      Promise.reject(this.notImplemented("listBackgroundTasks"));
  }

  cancelBackgroundTask(
    ...args: Parameters<WorkspaceExecutor["cancelBackgroundTask"]>
  ) {
    return this.fallback?.cancelBackgroundTask(...args) ??
      Promise.reject(this.notImplemented("cancelBackgroundTask"));
  }

  readBackgroundTaskLogs(
    ...args: Parameters<WorkspaceExecutor["readBackgroundTaskLogs"]>
  ) {
    return this.fallback?.readBackgroundTaskLogs(...args) ??
      Promise.reject(this.notImplemented("readBackgroundTaskLogs"));
  }

  writeBackgroundTaskStdin(
    ...args: Parameters<WorkspaceExecutor["writeBackgroundTaskStdin"]>
  ) {
    return this.fallback?.writeBackgroundTaskStdin(...args) ??
      Promise.reject(this.notImplemented("writeBackgroundTaskStdin"));
  }

  readBackgroundTaskOutput(
    ...args: Parameters<WorkspaceExecutor["readBackgroundTaskOutput"]>
  ) {
    return this.fallback?.readBackgroundTaskOutput(...args) ??
      Promise.reject(this.notImplemented("readBackgroundTaskOutput"));
  }
  deleteBranch(...args: Parameters<GitRepositoryExecutor["deleteBranch"]>) {
    return this.fallback?.deleteBranch?.(...args) ?? Promise.reject(this.notImplemented("deleteBranch"));
  }
  createBranch(...args: Parameters<GitRepositoryExecutor["createBranch"]>) {
    return this.fallback?.createBranch?.(...args) ?? Promise.reject(this.notImplemented("createBranch"));
  }
  createWorktree(...args: Parameters<GitRepositoryExecutor["createWorktree"]>) {
    return this.fallback?.createWorktree?.(...args) ?? Promise.reject(this.notImplemented("createWorktree"));
  }
  removeWorktree(...args: Parameters<GitRepositoryExecutor["removeWorktree"]>) {
    return this.fallback?.removeWorktree?.(...args) ?? Promise.reject(this.notImplemented("removeWorktree"));
  }
  detachWorktree(...args: Parameters<GitRepositoryExecutor["detachWorktree"]>) {
    return this.fallback?.detachWorktree?.(...args) ?? Promise.reject(this.notImplemented("detachWorktree"));
  }
  stashPaths(...args: Parameters<GitRepositoryExecutor["stashPaths"]>) {
    return this.fallback?.stashPaths?.(...args) ?? Promise.reject(this.notImplemented("stashPaths"));
  }
  stagePaths(...args: Parameters<GitRepositoryExecutor["stagePaths"]>) {
    return this.fallback?.stagePaths?.(...args) ?? Promise.reject(this.notImplemented("stagePaths"));
  }
  unstagePaths(...args: Parameters<GitRepositoryExecutor["unstagePaths"]>) {
    return this.fallback?.unstagePaths?.(...args) ?? Promise.reject(this.notImplemented("unstagePaths"));
  }
  commit(...args: Parameters<GitRepositoryExecutor["commit"]>) {
    return this.fallback?.commit?.(...args) ?? Promise.reject(this.notImplemented("commit"));
  }
  mergeBranch(...args: Parameters<GitRepositoryExecutor["mergeBranch"]>) {
    return this.fallback?.mergeBranch?.(...args) ?? Promise.reject(this.notImplemented("mergeBranch"));
  }
  syncBranch(...args: Parameters<GitRepositoryExecutor["syncBranch"]>) {
    return this.fallback?.syncBranch?.(...args) ?? Promise.reject(this.notImplemented("syncBranch"));
  }
  pushBranch(...args: Parameters<GitRepositoryExecutor["pushBranch"]>) {
    return this.fallback?.pushBranch?.(...args) ?? Promise.reject(this.notImplemented("pushBranch"));
  }
  publishTag(...args: Parameters<GitRepositoryExecutor["publishTag"]>) {
    return this.fallback?.publishTag?.(...args) ?? Promise.reject(this.notImplemented("publishTag"));
  }
  getRepository(...args: Parameters<GitHubExecutor["getRepository"]>) {
    return this.fallback?.getRepository?.(...args) ?? Promise.reject(this.notImplemented("getRepository"));
  }
  getCommitChecks(...args: Parameters<GitHubExecutor["getCommitChecks"]>) {
    return this.fallback?.getCommitChecks?.(...args) ?? Promise.reject(this.notImplemented("getCommitChecks"));
  }
  materializeActionsArtifact(...args: Parameters<GitHubExecutor["materializeActionsArtifact"]>) {
    return this.fallback?.materializeActionsArtifact?.(...args) ?? Promise.reject(this.notImplemented("materializeActionsArtifact"));
  }
  startCommitChecksWatch(...args: Parameters<GitHubChecksWatchExecutor["startCommitChecksWatch"]>) {
    return this.fallback?.startCommitChecksWatch?.(...args) ?? Promise.reject(this.notImplemented("startCommitChecksWatch"));
  }
  getCommitChecksWatches(...args: Parameters<GitHubChecksWatchExecutor["getCommitChecksWatches"]>) {
    return this.fallback?.getCommitChecksWatches?.(...args) ?? Promise.reject(this.notImplemented("getCommitChecksWatches"));
  }
  waitCommitChecksWatch(...args: Parameters<GitHubChecksWatchExecutor["waitCommitChecksWatch"]>) {
    return this.fallback?.waitCommitChecksWatch?.(...args) ?? Promise.reject(this.notImplemented("waitCommitChecksWatch"));
  }
  createRepository(...args: Parameters<GitHubExecutor["createRepository"]>) {
    return this.fallback?.createRepository?.(...args) ?? Promise.reject(this.notImplemented("createRepository"));
  }
  getPullRequest(...args: Parameters<GitHubExecutor["getPullRequest"]>) {
    return this.fallback?.getPullRequest?.(...args) ?? Promise.reject(this.notImplemented("getPullRequest"));
  }
  createPullRequest(...args: Parameters<GitHubExecutor["createPullRequest"]>) {
    return this.fallback?.createPullRequest?.(...args) ?? Promise.reject(this.notImplemented("createPullRequest"));
  }
  closePullRequest(...args: Parameters<GitHubExecutor["closePullRequest"]>) {
    return this.fallback?.closePullRequest?.(...args) ?? Promise.reject(this.notImplemented("closePullRequest"));
  }
  markPullRequestReady(...args: Parameters<GitHubExecutor["markPullRequestReady"]>) {
    return this.fallback?.markPullRequestReady?.(...args) ?? Promise.reject(this.notImplemented("markPullRequestReady"));
  }
  mergePullRequest(...args: Parameters<GitHubExecutor["mergePullRequest"]>) {
    return this.fallback?.mergePullRequest?.(...args) ?? Promise.reject(this.notImplemented("mergePullRequest"));
  }
}
