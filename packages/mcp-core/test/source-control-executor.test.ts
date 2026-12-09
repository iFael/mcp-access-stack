import { describe, expect, test } from "@jest/globals";
import type {
  GitHubCreatePullRequestInput,
  GitHubClosePullRequestInput,
  GitHubCreateRepositoryInput,
  GitHubGetCommitChecksInput,
  GitHubMaterializeActionsArtifactInput,
  GitHubGetPullRequestInput,
  GitHubGetRepositoryInput,
  GitHubMarkPullRequestReadyInput,
  GitHubMergePullRequestInput,
  GitCommitInput,
  GitCreateBranchInput,
  GitDeleteBranchInput,
  GitCreateWorktreeInput,
  GitRemoveWorktreeInput,
  GitDetachWorktreeInput,
  GitStashPathsInput,
  GitMergeBranchInput,
  GitSyncBranchInput,
  GitPushBranchInput,
  GitPublishTagInput,
  GitStagePathsInput,
  GitUnstagePathsInput,
} from "../src/source-control-contracts.js";
import * as sourceControlExecutorModule from "../src/source-control-executor.js";
import type {
  GitHubExecutor,
  GitRepositoryExecutor,
} from "../src/source-control-executor.js";

const shaA = "a".repeat(40);
const shaB = "b".repeat(40);

describe("source-control executor ports", () => {
  test("publishes the source-control executor module", () => {
    expect(sourceControlExecutorModule).toBeDefined();
  });

  test("keeps GitRepositoryExecutor limited to exactly thirteen typed methods", async () => {
    const calls: string[] = [];
    const executor: GitRepositoryExecutor = {
      async deleteBranch(input: GitDeleteBranchInput) {
        calls.push("deleteBranch");
        return { status: "completed", root: input.root ?? ".", scope: input.scope, branch: input.branch, expectedBranchSha: input.expectedBranchSha, baseBranch: input.baseBranch, expectedBaseSha: input.expectedBaseSha, alreadyAbsent: false };
      },
      async createBranch(input: GitCreateBranchInput) {
        calls.push("createBranch");
        return { root: input.root ?? ".", branch: input.branch, headSha: input.expectedHeadSha };
      },
      async createWorktree(input: GitCreateWorktreeInput) {
        calls.push("createWorktree");
        return { root: input.root ?? ".", destination: input.destination,
          previousHeadSha: input.expectedHeadSha, headSha: input.expectedRemoteSha,
          detached: true as const, created: true as const };
      },
      async removeWorktree(input: GitRemoveWorktreeInput) {
        calls.push("removeWorktree");
        return { root: input.root ?? ".", destination: input.destination, sourceHeadSha: input.expectedSourceHeadSha,
          removedWorktreeHeadSha: input.expectedWorktreeHeadSha, removed: true as const };
      },
      async detachWorktree(input: GitDetachWorktreeInput) {
        calls.push("detachWorktree");
        return { root: input.root ?? ".", destination: input.destination, sourceHeadSha: input.expectedSourceHeadSha,
          headSha: input.expectedWorktreeHeadSha, previousBranch: input.expectedBranch, detached: true as const };
      },
      async stashPaths(input: GitStashPathsInput) {
        calls.push("stashPaths");
        return { root: input.root ?? ".", branch: input.expectedBranch, headSha: input.expectedHeadSha,
          previousStashSha: input.expectedStashSha, stashSha: shaB, paths: input.files.map((file) => file.path) };
      },
      async stagePaths(input: GitStagePathsInput) {
        calls.push("stagePaths");
        return { root: input.root ?? ".", headSha: shaA, indexTreeSha: shaB, paths: input.paths };
      },
      async unstagePaths(input: GitUnstagePathsInput) {
        calls.push("unstagePaths");
        return { root: input.root ?? ".", headSha: input.expectedHeadSha, indexTreeSha: shaA, paths: input.paths };
      },
      async commit(input: GitCommitInput) {
        calls.push("commit");
        return { root: input.root ?? ".", branch: "feature/x", commitSha: shaB };
      },
      async mergeBranch(input: GitMergeBranchInput) {
        calls.push("mergeBranch");
        return {
          root: input.root ?? ".",
          branch: "feature/target",
          previousHeadSha: input.expectedTargetHeadSha,
          headSha: input.expectedSourceHeadSha,
          sourceHeadSha: input.expectedSourceHeadSha,
          fastForwarded: true,
        };
      },
      async syncBranch(input: GitSyncBranchInput) {
        calls.push("syncBranch");
        if ("mode" in input) return {
          root: input.root ?? ".", mode: "local" as const, branch: input.branch,
          previousBranch: input.expectedCurrentBranch, previousHeadSha: input.expectedCurrentHeadSha,
          previousTargetHeadSha: input.expectedLocalSha, headSha: input.expectedLocalSha,
          switched: input.expectedCurrentBranch !== input.branch,
          fastForwarded: false as const, alreadyUpToDate: true as const,
        };
        return {
          root: input.root ?? ".",
          remote: input.remote,
          branch: input.branch,
          previousBranch: "feature/x",
          previousHeadSha: shaA,
          previousTargetHeadSha: shaA,
          remoteSha: input.expectedRemoteSha,
          headSha: input.expectedRemoteSha,
          switched: true,
          fastForwarded: true,
          alreadyUpToDate: false,
        };
      },
      async pushBranch(input: GitPushBranchInput) {
        calls.push("pushBranch");
        return {
          status: "completed",
          root: input.root ?? ".",
          remote: input.remote ?? "origin",
          branch: input.branch,
          localSha: input.expectedLocalSha,
          remoteSha: input.expectedLocalSha,
        };
      },
      async publishTag(input: GitPublishTagInput) {
        calls.push("publishTag");
        return {
          status: "completed",
          root: input.root ?? ".",
          remote: input.remote ?? "origin",
          tag: input.tag,
          commitSha: input.expectedCommitSha,
          remoteSha: input.expectedCommitSha,
          alreadyPublished: false,
        };
      },
    };

    expect(Object.keys(executor).sort()).toEqual([
      "commit",
      "createBranch",
      "createWorktree",
      "deleteBranch",
      "detachWorktree",
      "mergeBranch",
      "publishTag",
      "pushBranch",
      "removeWorktree",
      "stagePaths",
      "stashPaths",
      "syncBranch",
      "unstagePaths",
    ]);

    await executor.deleteBranch({ workspaceId: "repo", scope: "remote", branch: "feature/obsolete", expectedBranchSha: shaA, baseBranch: "main", expectedBaseSha: shaB });
    await executor.createBranch({ workspaceId: "repo", branch: "feature/x", expectedHeadSha: shaA });
    await executor.createWorktree({ workspaceId: "repo", destination: ".worktrees/clean-main", expectedHeadSha: shaA, expectedRemoteSha: shaB });
    await executor.removeWorktree({ workspaceId: "repo", destination: ".worktrees/clean-main", expectedSourceHeadSha: shaA, expectedWorktreeHeadSha: shaB });
    await executor.detachWorktree({ workspaceId: "repo", destination: ".worktrees/clean-main", expectedSourceHeadSha: shaA, expectedWorktreeHeadSha: shaB, expectedBranch: "main" });
    await executor.stashPaths({ workspaceId: "repo", expectedHeadSha: shaA, expectedBranch: "main", expectedIndexTreeSha: shaB, expectedStashSha: null, files: [{ path: "src/a.ts", status: " M", expectedSha256: "a".repeat(64) }] });
    await executor.stagePaths({ workspaceId: "repo", paths: ["src/a.ts"] });
    await executor.unstagePaths({ workspaceId: "repo", paths: ["src/a.ts"], expectedHeadSha: shaA, expectedIndexTreeSha: shaB });
    await executor.commit({ workspaceId: "repo", message: "commit", expectedHeadSha: shaA, expectedIndexTreeSha: shaB });
    await executor.mergeBranch({ workspaceId: "repo", sourceBranch: "feature/x", expectedTargetHeadSha: shaA, expectedSourceHeadSha: shaB });
    await executor.syncBranch({ workspaceId: "repo", branch: "main", remote: "origin", expectedRemoteSha: shaB });
    await executor.pushBranch({ workspaceId: "repo", branch: "feature/x", expectedLocalSha: shaB });
    await executor.publishTag({ workspaceId: "repo", tag: "v1.1.0-beta.83", expectedCommitSha: shaB });

    expect(calls).toEqual([
      "deleteBranch",
      "createBranch",
      "createWorktree",
      "removeWorktree",
      "detachWorktree",
      "stashPaths",
      "stagePaths",
      "unstagePaths",
      "commit",
      "mergeBranch",
      "syncBranch",
      "pushBranch",
      "publishTag",
    ]);
  });

  test("keeps GitHubExecutor limited to exactly nine typed methods", async () => {
    const calls: string[] = [];
    const executor: GitHubExecutor = {
      async getRepository(input: GitHubGetRepositoryInput) {
        calls.push("getRepository");
        return {
          owner: input.owner,
          name: input.repository,
          fullName: `${input.owner}/${input.repository}`,
          defaultBranch: "main",
          visibility: "private",
          url: `https://github.com/${input.owner}/${input.repository}`,
        };
      },
      async getCommitChecks(input: GitHubGetCommitChecksInput) {
        calls.push("getCommitChecks");
        return {
          owner: input.owner,
          repository: input.repository,
          commitSha: input.commitSha,
          totalCount: 1,
          returnedCount: 1,
          pendingCount: 0,
          successfulCount: 1,
          failingCount: 0,
          truncated: false,
          allCompleted: true,
          passed: true,
          checks: [{
            id: 1,
            name: "check",
            status: "completed",
            conclusion: "success",
            detailsUrl: null,
            startedAt: null,
            completedAt: null,
          }],
        };
      },
      async materializeActionsArtifact(input: GitHubMaterializeActionsArtifactInput, workspaceRoot: string) {
        calls.push("materializeActionsArtifact");
        return {
          status: "materialized",
          runId: input.runId,
          commitSha: input.expectedCommitSha,
          artifactName: input.artifactName,
          archivePath: workspaceRoot + "/.runtime-tools/github-actions-artifacts/sample.zip",
          archiveSha256: input.expectedArtifactSha256,
          sizeBytes: 128,
          validation: "actions_archive_sha256_verified",
        };
      },
      async createRepository(input: GitHubCreateRepositoryInput) {
        calls.push("createRepository");
        return {
          status: "completed",
          owner: input.owner,
          name: input.name,
          fullName: `${input.owner}/${input.name}`,
          defaultBranch: "main",
          visibility: input.visibility,
          url: `https://github.com/${input.owner}/${input.name}`,
        };
      },
      async getPullRequest(input: GitHubGetPullRequestInput) {
        calls.push("getPullRequest");
        return {
          number: input.pullNumber,
          state: "open",
          title: "Feature",
          url: `https://github.com/${input.owner}/${input.repository}/pull/${input.pullNumber}`,
          headSha: shaA,
          baseSha: shaB,
          merged: false,
        };
      },
      async createPullRequest(input: GitHubCreatePullRequestInput) {
        calls.push("createPullRequest");
        return {
          status: "completed",
          number: 7,
          state: "open",
          title: input.title,
          url: `https://github.com/${input.owner}/${input.repository}/pull/7`,
          headSha: shaA,
          baseSha: shaB,
          merged: false,
        };
      },
      async closePullRequest(input: GitHubClosePullRequestInput) {
        calls.push("closePullRequest");
        return {
          status: "completed",
          number: input.pullNumber,
          state: "closed",
          title: "Feature",
          url: `https://github.com/${input.owner}/${input.repository}/pull/${input.pullNumber}`,
          headSha: input.expectedPullRequestHeadSha,
          baseSha: shaB,
          merged: false,
        };
      },
      async markPullRequestReady(input: GitHubMarkPullRequestReadyInput) {
        calls.push("markPullRequestReady");
        return { status: "completed" as const, number: input.pullNumber,
          headSha: input.expectedPullRequestHeadSha, ready: true as const };
      },
      async mergePullRequest(input: GitHubMergePullRequestInput) {
        calls.push("mergePullRequest");
        return {
          status: "completed",
          number: input.pullNumber,
          merged: true,
          mergeSha: shaB,
        };
      },
    };

    expect(Object.keys(executor).sort()).toEqual([
      "closePullRequest",
      "createPullRequest",
      "createRepository",
      "getCommitChecks",
      "getPullRequest",
      "getRepository",
      "markPullRequestReady",
      "materializeActionsArtifact",
      "mergePullRequest",
    ]);

    await executor.getRepository({ workspaceId: "repo", owner: "acme", repository: "app" });
    await executor.getCommitChecks({ workspaceId: "repo", owner: "acme", repository: "app", commitSha: shaA });
    await executor.materializeActionsArtifact({
      workspaceId: "repo", owner: "acme", repository: "app", runId: 37777047603,
      artifactName: "windows-companion-1.1.0-companion.37776640817-" + shaA,
      expectedCommitSha: shaA, expectedArtifactSha256: "d".repeat(64),
    }, ".");
    await executor.createRepository({ workspaceId: "repo", owner: "acme", name: "app-2", visibility: "private" });
    await executor.getPullRequest({ workspaceId: "repo", owner: "acme", repository: "app", pullNumber: 7 });
    await executor.createPullRequest({ workspaceId: "repo", owner: "acme", repository: "app", title: "Feature", head: "feature/x", base: "main" });
    await executor.closePullRequest({ workspaceId: "repo", owner: "acme", repository: "app", pullNumber: 7, expectedPullRequestHeadSha: shaA });
    await executor.markPullRequestReady({ workspaceId: "repo", owner: "acme", repository: "app", pullNumber: 7, expectedPullRequestHeadSha: shaA });
    await executor.mergePullRequest({ workspaceId: "repo", owner: "acme", repository: "app", pullNumber: 7, expectedPullRequestHeadSha: shaA, mergeMethod: "squash" });

    expect(calls).toEqual([
      "getRepository",
      "getCommitChecks",
      "materializeActionsArtifact",
      "createRepository",
      "getPullRequest",
      "createPullRequest",
      "closePullRequest",
      "markPullRequestReady",
      "mergePullRequest",
    ]);
  });
});
