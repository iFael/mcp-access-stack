import type { OperationContext } from "./contracts.js";
import type {
  GitCommitInput,
  GitCommitResult,
  GitCreateBranchInput,
  GitCreateBranchResult,
  GitDeleteBranchInput,
  GitDeleteBranchResult,
  GitCreateWorktreeInput,
  GitCreateWorktreeResult,
  GitRemoveWorktreeInput,
  GitRemoveWorktreeResult,
  GitDetachWorktreeInput,
  GitDetachWorktreeResult,
  GitStashPathsInput,
  GitStashPathsResult,
  GitHubCreatePullRequestInput,
  GitHubCreatePullRequestResult,
  GitHubClosePullRequestInput,
  GitHubClosePullRequestResult,
  GitHubCreateRepositoryInput,
  GitHubCreateRepositoryResult,
  GitHubCommitChecksResult,
  GitHubGetCommitChecksWatchesInput,
  GitHubGetCommitChecksWatchesResult,
  GitHubGetCommitChecksInput,
  GitHubWorkflowOperationInput,
  GitHubWorkflowOperationResult,
  GitHubRerunFailedJobsInput,
  GitHubRerunFailedJobsResult,
  GitHubMaterializeActionsArtifactInput,
  GitHubMaterializeActionsArtifactResult,
  GitHubGetPullRequestInput,
  GitHubIssueWriteInput,
  GitHubIssueWriteResult,
  GitHubReadInput,
  GitHubReadResult,
  GitHubGetRepositoryInput,
  GitHubMarkPullRequestReadyInput,
  GitHubMarkPullRequestReadyResult,
  GitHubMergePullRequestInput,
  GitHubMergePullRequestResult,
  GitHubPullRequestResult,
  GitHubStartCommitChecksWatchInput,
  GitHubStartCommitChecksWatchResult,
  GitHubWaitCommitChecksWatchInput,
  GitHubWaitCommitChecksWatchResult,
  GitHubRepositoryResult,
  GitMergeBranchInput,
  GitMergeBranchResult,
  GitSyncBranchInput,
  GitSyncBranchResult,
  GitPushBranchInput,
  GitPushBranchResult,
  GitPublishTagInput,
  GitPublishTagResult,
  GitStagePathsInput,
  GitStagePathsResult,
  GitUnstagePathsInput,
  GitUnstagePathsResult,
} from "./source-control-contracts.js";

export interface GitRepositoryExecutor {
  deleteBranch(input: GitDeleteBranchInput, context?: OperationContext): Promise<GitDeleteBranchResult>;
  createBranch(
    input: GitCreateBranchInput,
    context?: OperationContext,
  ): Promise<GitCreateBranchResult>;
  createWorktree(
    input: GitCreateWorktreeInput,
    context?: OperationContext,
  ): Promise<GitCreateWorktreeResult>;
  removeWorktree(
    input: GitRemoveWorktreeInput,
    context?: OperationContext,
  ): Promise<GitRemoveWorktreeResult>;
  detachWorktree(
    input: GitDetachWorktreeInput,
    context?: OperationContext,
  ): Promise<GitDetachWorktreeResult>;
  stashPaths(
    input: GitStashPathsInput,
    context?: OperationContext,
  ): Promise<GitStashPathsResult>;
  stagePaths(
    input: GitStagePathsInput,
    context?: OperationContext,
  ): Promise<GitStagePathsResult>;
  unstagePaths(
    input: GitUnstagePathsInput,
    context?: OperationContext,
  ): Promise<GitUnstagePathsResult>;
  commit(
    input: GitCommitInput,
    context?: OperationContext,
  ): Promise<GitCommitResult>;
  mergeBranch(
    input: GitMergeBranchInput,
    context?: OperationContext,
  ): Promise<GitMergeBranchResult>;
  syncBranch(
    input: GitSyncBranchInput,
    context?: OperationContext,
  ): Promise<GitSyncBranchResult>;
  pushBranch(
    input: GitPushBranchInput,
    context?: OperationContext,
  ): Promise<GitPushBranchResult>;
  publishTag(
    input: GitPublishTagInput,
    context?: OperationContext,
  ): Promise<GitPublishTagResult>;
}

export interface GitHubChecksWatchExecutor {
  startCommitChecksWatch(
    input: GitHubStartCommitChecksWatchInput,
    context?: OperationContext,
  ): Promise<GitHubStartCommitChecksWatchResult>;
  getCommitChecksWatches(
    input: GitHubGetCommitChecksWatchesInput,
    context?: OperationContext,
  ): Promise<GitHubGetCommitChecksWatchesResult>;
  waitCommitChecksWatch(
    input: GitHubWaitCommitChecksWatchInput,
    context?: OperationContext,
  ): Promise<GitHubWaitCommitChecksWatchResult>;
}

/** Unified typed GitHub Actions control, dispatch and reconciliation in one operation. */
export interface GitHubWorkflowExecutor {
  githubRerunFailedJobs(input: GitHubRerunFailedJobsInput,
    context?: OperationContext): Promise<GitHubRerunFailedJobsResult>;
  githubWorkflowOperation(input: GitHubWorkflowOperationInput,
    context?: OperationContext): Promise<GitHubWorkflowOperationResult>;
}

/** Read-only GitHub views and issue/comment writes for the agent. */
export interface GitHubExtendedExecutor {
  githubRead(input: GitHubReadInput, context?: OperationContext): Promise<GitHubReadResult>;
  githubIssueWrite(input: GitHubIssueWriteInput,
    context?: OperationContext): Promise<GitHubIssueWriteResult>;
}

export interface GitHubExecutor {
  getRepository(
    input: GitHubGetRepositoryInput,
    context?: OperationContext,
  ): Promise<GitHubRepositoryResult>;
  getCommitChecks(
    input: GitHubGetCommitChecksInput,
    context?: OperationContext,
  ): Promise<GitHubCommitChecksResult>;
  materializeActionsArtifact(
    input: GitHubMaterializeActionsArtifactInput,
    workspaceRoot: string,
    context?: OperationContext,
  ): Promise<GitHubMaterializeActionsArtifactResult>;
  createRepository(
    input: GitHubCreateRepositoryInput,
    context?: OperationContext,
  ): Promise<GitHubCreateRepositoryResult>;
  getPullRequest(
    input: GitHubGetPullRequestInput,
    context?: OperationContext,
  ): Promise<GitHubPullRequestResult>;
  createPullRequest(
    input: GitHubCreatePullRequestInput,
    context?: OperationContext,
  ): Promise<GitHubCreatePullRequestResult>;
  closePullRequest(
    input: GitHubClosePullRequestInput,
    context?: OperationContext,
  ): Promise<GitHubClosePullRequestResult>;
  markPullRequestReady(
    input: GitHubMarkPullRequestReadyInput,
    context?: OperationContext,
  ): Promise<GitHubMarkPullRequestReadyResult>;
  mergePullRequest(
    input: GitHubMergePullRequestInput,
    context?: OperationContext,
  ): Promise<GitHubMergePullRequestResult>;
}
