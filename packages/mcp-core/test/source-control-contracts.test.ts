import { describe, expect, test } from "@jest/globals";
import * as core from "../src/index.js";
import { errorCodes } from "../src/errors.js";
import {
  confirmableSourceControlOperationNameSchema,
  gitBranchSchema,
  gitCommitInputSchema,
  gitCommitPathsInputSchema,
  gitCommitPathsResultSchema,
  gitCreateBranchInputSchema,
  gitDeleteBranchInputSchema,
  gitCreateWorktreeInputSchema,
  gitRemoveWorktreeInputSchema,
  gitDetachWorktreeInputSchema,
  gitStashPathsInputSchema,
  gitMergeBranchInputSchema,
  gitMergeBranchResultSchema,
  gitSyncBranchInputSchema,
  gitSyncBranchResultSchema,
  gitPathSchema,
  gitPushBranchInputSchema,
  gitPushBranchResultSchema,
  gitPublishTagInputSchema,
  gitPublishTagResultSchema,
  gitShaSchema,
  gitStagePathsInputSchema,
  gitUnstagePathsInputSchema,
  gitUnstagePathsResultSchema,
  githubCreatePullRequestInputSchema,
  githubCreatePullRequestResultSchema,
  githubClosePullRequestInputSchema,
  githubClosePullRequestResultSchema,
  githubCreateRepositoryInputSchema,
  githubCreateRepositoryResultSchema,
  githubCommitChecksResultSchema,
  githubGetCommitChecksInputSchema,
  githubMaterializeActionsArtifactInputSchema,
  githubGetPullRequestInputSchema,
  githubGetRepositoryInputSchema,
  githubMarkPullRequestReadyInputSchema,
  githubMarkPullRequestReadyResultSchema,
  githubMergePullRequestInputSchema,
  githubMergePullRequestResultSchema,
  sourceControlCapabilities,
  sourceControlCapabilitySchema,
  sourceControlConfirmationRequiredSchema,
  sourceControlOperationNameSchema,
} from "../src/source-control-contracts.js";

const shaA = "a".repeat(40);
const shaB = "b".repeat(40);
const shaC = "c".repeat(40);
const confirmation = {
  status: "confirmation_required" as const,
  confirmationId: "confirmation-1",
  expiresAt: "2026-08-31T23:59:59.000Z",
  operation: "git_push_branch" as const,
  targetResource: "git:branch/feature/x",
};

describe("source-control contracts", () => {
  test("publishes eighteen source-control capabilities", () => {
    expect(sourceControlCapabilities).toEqual([
      "git.branch.write",
      "git.worktree.write",
      "git.index.write",
      "git.commit.write",
      "git.merge.write",
      "git.remote.push",
      "github.repository.read",
      "github.artifact.materialize",
      "github.workflow.dispatch",
      "github.workflow.bootstrap",
      "github.workflow.public_release",
      "github.repository.create",
      "github.pull_request.read",
      "github.pull_request.create",
      "github.pull_request.close",
      "github.pull_request.ready",
      "github.pull_request.merge",
      "github.issue.write",
    ]);
    expect(sourceControlCapabilitySchema.options).toEqual(sourceControlCapabilities);
  });

  test("publishes Task 1 contracts and typed error codes through the core boundary", () => {
    expect(core.gitCreateBranchInputSchema).toBe(gitCreateBranchInputSchema);
    expect(core.gitCreateWorktreeInputSchema).toBe(gitCreateWorktreeInputSchema);
    expect(core.gitRemoveWorktreeInputSchema).toBe(gitRemoveWorktreeInputSchema);
    expect(core.gitDetachWorktreeInputSchema).toBe(gitDetachWorktreeInputSchema);
    expect(core.gitStashPathsInputSchema).toBe(gitStashPathsInputSchema);
    expect(core.gitMergeBranchInputSchema).toBe(gitMergeBranchInputSchema);
    expect(core.githubMergePullRequestInputSchema).toBe(githubMergePullRequestInputSchema);
    expect(errorCodes).toEqual(expect.arrayContaining([
      "SOURCE_CONTROL_CAPABILITY_DENIED",
      "SOURCE_CONTROL_CONFIRMATION_INVALID",
      "SOURCE_CONTROL_IDEMPOTENCY_CONFLICT",
      "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
      "GIT_HEAD_MISMATCH",
      "GIT_BRANCH_CONFLICT",
      "GIT_INDEX_CHANGED",
      "GIT_REMOTE_CHANGED",
      "GIT_MERGE_NOT_FAST_FORWARD",
      "GIT_PROTECTED_BRANCH",
    ]));
  });

  test("keeps host-only validation confirmable without publishing it as a tool", () => {
    expect(sourceControlOperationNameSchema.options).toEqual([
      "git_create_branch",
      "git_delete_branch",
      "git_create_worktree",
      "git_remove_worktree",
      "git_detach_worktree",
      "git_stash_paths",
      "git_stage_paths",
      "git_unstage_paths",
      "git_commit",
      "git_merge_branch",
      "git_sync_branch",
      "git_push_branch",
      "git_publish_tag",
      "github_get_repository",
      "github_get_commit_checks",
      "github_materialize_actions_artifact",
      "github_start_commit_checks_watch",
      "github_get_commit_checks_watches",
      "github_wait_commit_checks_watch",
      "github_workflow_operation",
      "github_rerun_failed_jobs",
      "github_create_repository",
      "github_get_pull_request",
      "github_create_pull_request",
      "github_close_pull_request",
      "github_mark_pull_request_ready",
      "github_merge_pull_request",
      "github_read",
      "github_issue_write",
    ]);
    expect(confirmableSourceControlOperationNameSchema.options).toEqual([
      "git_delete_branch",
      "git_push_branch",
      "git_publish_tag",
      "github_create_repository",
      "github_create_validation_branch",
      "github_create_commit_branch",
      "github_create_pull_request",
      "github_close_pull_request",
      "github_mark_pull_request_ready",
      "github_merge_pull_request",
      "github_issue_write",
    ]);
  });

  test("commit branch confirms only the manifest, never client-supplied authority", () => {
    const input = { operationId: "eeeeeeee-aaaa-4aaa-8aaa-111111111111", workspaceId: "mcp-access-stack",
      branch: "fix/example", baseSha: "a".repeat(40), treeSha: "b".repeat(40),
      files: [{ path: "docs/test.md", before: null, content: "fixture", sha256: "d".repeat(64) }] };
    expect(core.commitBranchInputSchema.parse(input)).toEqual(input);
    expect(core.sourceControlOperationNameSchema.safeParse("github_create_commit_branch").success).toBe(false);
    for (const change of [{ ownerScope: "owner" }, { repositoryId: 1 }, { approved: true }, { force: false },
        { branch: "main" }, { branch: "validation/example" }, { baseSha: "0".repeat(40) }, { files: Array(33).fill(input.files[0]) },
        { files: [{ ...input.files[0], mode: "120000" }] }]) {
      expect(core.commitBranchInputSchema.safeParse({ ...input, ...change }).success).toBe(false);
    }
  });

  test("validates ready-for-review CAS and typed results", () => {
    const input = { workspaceId: "repo", owner: "acme", repository: "app",
      pullNumber: 7, expectedPullRequestHeadSha: shaA };
    expect(githubMarkPullRequestReadyInputSchema.parse(input)).toEqual(input);
    expect(githubMarkPullRequestReadyInputSchema.safeParse({ ...input, pullNumber: -1 }).success).toBe(false);
    expect(githubMarkPullRequestReadyInputSchema.safeParse({ ...input, expectedPullRequestHeadSha: "main" }).success).toBe(false);
    expect(githubMarkPullRequestReadyResultSchema.parse({
      status: "completed", number: 7, headSha: shaA, ready: true,
    })).toMatchObject({ ready: true });
    expect(githubMarkPullRequestReadyResultSchema.safeParse({
      status: "completed", number: 7, headSha: shaA, ready: false,
    }).success).toBe(false);
  });

  test("restricts published release tags to safe SemVer refs and exact commit hashes", () => {
    expect(gitPublishTagInputSchema.parse({
      workspaceId: "repo", tag: "v1.1.0-beta.83", expectedCommitSha: shaA,
    })).toMatchObject({ tag: "v1.1.0-beta.83", remote: "origin", expectedCommitSha: shaA });
    for (const tag of ["main", "-bad", "v1.2.3..bad", "v1.2.3/evil", "v1.2.3@{1}",
      "v1.2.3.lock", "v1.2.3 ", "v1.2.3;sh", "v1.2.3\\evil"]) {
      expect(gitPublishTagInputSchema.safeParse({
        workspaceId: "repo", tag, expectedCommitSha: shaA,
      }).success).toBe(false);
    }
    expect(gitPublishTagInputSchema.safeParse({
      workspaceId: "repo", tag: "v1.1.0-beta.83", expectedCommitSha: shaA, remote: "untrusted",
    }).success).toBe(false);
    expect(gitPublishTagResultSchema.safeParse({
      status: "completed", root: ".", remote: "origin", tag: "v1.1.0-beta.83",
      commitSha: shaA, remoteSha: shaA, alreadyPublished: false,
    }).success).toBe(true);
    expect(gitPublishTagResultSchema.safeParse({
      status: "completed", root: ".", remote: "origin", tag: "v1.1.0-beta.83",
      commitSha: shaA, remoteSha: shaB, alreadyPublished: false,
    }).success).toBe(false);
  });

  test("normalizes Git SHA and rejects invalid branch/path primitives", () => {
    expect(gitShaSchema.parse("A".repeat(40))).toBe(shaA);

    for (const invalid of [
      "../main",
      "-main",
      "feature..x",
      "feature@{x",
      "feature\\x",
      "feature~x",
      "feature^x",
      "feature:x",
      "feature?x",
      "feature*x",
      "feature[x",
      "feature.",
      "feature/",
      "feature/x.lock",
      "/feature",
      "feature/.hidden",
      "@",
    ]) {
      expect(() => gitBranchSchema.parse(invalid)).toThrow();
    }

    expect(gitPathSchema.parse("src\\feature\\a.ts")).toBe("src/feature/a.ts");
    expect(gitPathSchema.parse("./src/./a.ts")).toBe("src/a.ts");
    for (const invalid of ["../secret.txt", "/absolute.txt", "C:/absolute.txt", ".git/config"] ) {
      expect(() => gitPathSchema.parse(invalid)).toThrow();
    }
  });

  test("keeps create branch strict and preconditioned by expected HEAD", () => {
    expect(gitCreateBranchInputSchema.parse({
      workspaceId: "repo",
      branch: "feature/x",
      expectedHeadSha: shaA,
    })).toEqual({
      workspaceId: "repo",
      branch: "feature/x",
      expectedHeadSha: shaA,
    });

    expect(() => gitCreateBranchInputSchema.parse({
      workspaceId: "repo",
      branch: "feature/x",
      expectedHeadSha: shaA,
      command: "git switch -c feature/x",
    })).toThrow();
  });

  test("stages only a bounded unique set of explicit paths", () => {
    expect(gitStagePathsInputSchema.parse({
      workspaceId: "repo",
      paths: ["src/a.ts", "src/b.ts"],
    })).toEqual({
      workspaceId: "repo",
      paths: ["src/a.ts", "src/b.ts"],
    });

    expect(() => gitStagePathsInputSchema.parse({
      workspaceId: "repo",
      paths: ["src/a.ts", "src/a.ts"],
    })).toThrow();
    expect(() => gitStagePathsInputSchema.parse({
      workspaceId: "repo",
      paths: Array.from({ length: 201 }, (_, index) => `src/${index}.ts`),
    })).toThrow();
    expect(gitStagePathsInputSchema.parse({
      workspaceId: "repo",
      paths: ["src/A.ts", "src/a.ts"],
    })).toMatchObject({ paths: ["src/A.ts", "src/a.ts"] });

    expect(gitStagePathsInputSchema.parse({
      workspaceId: "repo",
      paths: ["src/a.ts"],
      expectedHeadSha: shaA,
      requireCleanIndex: true,
    })).toMatchObject({
      expectedHeadSha: shaA,
      requireCleanIndex: true,
    });
  });

  test("defines a bounded explicit-path commit composite with reconciliation result", () => {
    expect(gitCommitPathsInputSchema.parse({
      workspaceId: "repo",
      paths: ["src/a.ts"],
      message: "typed commit",
      expectedHeadSha: shaA,
    })).toEqual({
      workspaceId: "repo",
      paths: ["src/a.ts"],
      message: "typed commit",
      expectedHeadSha: shaA,
    });

    expect(gitCommitPathsResultSchema.parse({
      status: "completed",
      root: ".",
      branch: "feature/task",
      previousHeadSha: shaA,
      stagedIndexTreeSha: shaB,
      commitSha: shaC,
      paths: ["src/a.ts"],
    })).toMatchObject({ status: "completed", commitSha: shaC });

    expect(gitCommitPathsResultSchema.parse({
      status: "reconciliation_required",
      root: ".",
      headSha: shaA,
      indexTreeSha: shaB,
      paths: ["src/a.ts"],
      phase: "commit",
      error: {
        code: "GIT_ERROR",
        message: "commit failed",
      },
    })).toMatchObject({ status: "reconciliation_required", phase: "commit" });
  });

  test("unstages only explicit paths with HEAD and index preconditions", () => {
    expect(gitUnstagePathsInputSchema.parse({
      workspaceId: "repo",
      paths: ["src/a.ts"],
      expectedHeadSha: shaA,
      expectedIndexTreeSha: shaB,
    })).toEqual({
      workspaceId: "repo",
      paths: ["src/a.ts"],
      expectedHeadSha: shaA,
      expectedIndexTreeSha: shaB,
    });

    expect(() => gitUnstagePathsInputSchema.parse({
      workspaceId: "repo",
      paths: ["src/a.ts"],
      expectedHeadSha: shaA,
      expectedIndexTreeSha: shaB,
      reset: true,
    })).toThrow();

    expect(gitUnstagePathsResultSchema.parse({
      root: ".",
      headSha: shaA,
      indexTreeSha: shaC,
      paths: ["src/a.ts"],
    })).toEqual({
      root: ".",
      headSha: shaA,
      indexTreeSha: shaC,
      paths: ["src/a.ts"],
    });
  });

  test("keeps commit strict and excludes amend/config escape hatches", () => {
    expect(gitCommitInputSchema.parse({
      workspaceId: "repo",
      message: "feat: add typed source control",
      expectedHeadSha: shaA,
      expectedIndexTreeSha: shaB,
    })).toMatchObject({ message: "feat: add typed source control" });

    for (const field of ["amend", "sign", "config", "argv"] as const) {
      expect(() => gitCommitInputSchema.parse({
        workspaceId: "repo",
        message: "feat: add typed source control",
        expectedHeadSha: shaA,
        expectedIndexTreeSha: shaB,
        [field]: true,
      })).toThrow();
    }
  });

  test("defines local merge as current-target fast-forward-only with exact source/target SHA", () => {
    expect(gitMergeBranchInputSchema.parse({
      workspaceId: "repo",
      sourceBranch: "feature/x",
      expectedTargetHeadSha: shaA,
      expectedSourceHeadSha: shaB,
    })).toEqual({
      workspaceId: "repo",
      sourceBranch: "feature/x",
      expectedTargetHeadSha: shaA,
      expectedSourceHeadSha: shaB,
    });

    for (const forbidden of [
      { targetBranch: "main" },
      { strategy: "ours" },
      { noFf: true },
      { squash: true },
      { rebase: true },
      { force: true },
      { argv: ["merge", "--no-ff"] },
    ]) {
      expect(() => gitMergeBranchInputSchema.parse({
        workspaceId: "repo",
        sourceBranch: "feature/x",
        expectedTargetHeadSha: shaA,
        expectedSourceHeadSha: shaB,
        ...forbidden,
      })).toThrow();
    }

    expect(gitMergeBranchResultSchema.parse({
      root: ".",
      branch: "feature/target",
      previousHeadSha: shaA,
      headSha: shaB,
      sourceHeadSha: shaB,
      fastForwarded: true,
    })).toMatchObject({ fastForwarded: true, headSha: shaB });
  });

  test("keeps branch synchronization strict, remote-SHA-pinned and free of reset/rebase/force escape hatches", () => {
    expect(
      gitSyncBranchInputSchema.parse({
        workspaceId: "repo",
        branch: "main",
        remote: "origin",
        expectedRemoteSha: shaB,
      }),
    ).toEqual({
      workspaceId: "repo",
      branch: "main",
      remote: "origin",
      expectedRemoteSha: shaB,
    });

    for (const forbidden of [
      { force: true },
      { reset: true },
      { rebase: true },
      { create: true },
      { strategy: "ours" },
      { argv: ["fetch", "--force"] },
    ]) {
      expect(() =>
        gitSyncBranchInputSchema.parse({
          workspaceId: "repo",
          branch: "main",
          remote: "origin",
          expectedRemoteSha: shaB,
          ...forbidden,
        }),
      ).toThrow();
    }

    expect(
      gitSyncBranchResultSchema.parse({
        root: ".",
        remote: "origin",
        branch: "main",
        previousBranch: "feature/x",
        previousHeadSha: shaA,
        previousTargetHeadSha: shaA,
        remoteSha: shaB,
        headSha: shaB,
        switched: true,
        fastForwarded: true,
        alreadyUpToDate: false,
      }),
    ).toMatchObject({
      branch: "main",
      remoteSha: shaB,
      headSha: shaB,
      switched: true,
      fastForwarded: true,
      alreadyUpToDate: false,
    });
    expect(() =>
      gitSyncBranchResultSchema.parse({
        root: ".",
        remote: "origin",
        branch: "main",
        previousBranch: "main",
        previousHeadSha: shaB,
        previousTargetHeadSha: shaB,
        remoteSha: shaB,
        headSha: shaB,
        switched: false,
        fastForwarded: false,
        alreadyUpToDate: false,
      }),
    ).toThrow();
  });

  test("requires exact and mutually exclusive local checkout preconditions", () => {
    const input = { workspaceId: "repo", branch: "feature/local", mode: "local",
      expectedCurrentBranch: "main", expectedCurrentHeadSha: shaA, expectedLocalSha: shaB };
    expect(gitSyncBranchInputSchema.parse(input)).toEqual(input);
    for (const invalid of [
      { ...input, mode: undefined }, { ...input, expectedCurrentBranch: undefined },
      { ...input, expectedCurrentHeadSha: undefined }, { ...input, expectedLocalSha: undefined },
      { ...input, remote: "origin" }, { ...input, expectedRemoteSha: shaB },
      { ...input, force: true }, { ...input, rebase: true }, { ...input, branch: "-bad" },
    ]) expect(gitSyncBranchInputSchema.safeParse(invalid).success).toBe(false);
    const result = { root: ".", mode: "local", branch: input.branch, previousBranch: "main",
      previousHeadSha: shaA, previousTargetHeadSha: shaB, headSha: shaB,
      switched: true, fastForwarded: false, alreadyUpToDate: true };
    expect(gitSyncBranchResultSchema.parse(result)).toEqual(result);
    for (const invalid of [
      { ...result, headSha: shaA }, { ...result, fastForwarded: true },
      { ...result, remote: "origin" }, { ...result, switched: false },
    ]) expect(gitSyncBranchResultSchema.safeParse(invalid).success).toBe(false);
  });

  test("keeps push confirmation typed and forbids force/config/env escape hatches", () => {
    expect(gitPushBranchInputSchema.parse({
      workspaceId: "repo",
      branch: "feature/x",
      expectedLocalSha: shaA,
    })).toEqual({
      workspaceId: "repo",
      branch: "feature/x",
      expectedLocalSha: shaA,
      remote: "origin",
    });

    for (const forbidden of [
      { force: true },
      { forceWithLease: true },
      { argv: ["push"] },
      { config: { credential: "helper" } },
      { env: { GH_TOKEN: "opaque" } },
    ]) {
      expect(() => gitPushBranchInputSchema.parse({
        workspaceId: "repo",
        branch: "feature/x",
        expectedLocalSha: shaA,
        ...forbidden,
      })).toThrow();
    }

    expect(sourceControlConfirmationRequiredSchema.parse(confirmation)).toEqual(confirmation);
    expect(gitPushBranchResultSchema.parse(confirmation)).toEqual(confirmation);
    expect(() => gitPushBranchResultSchema.parse({ ...confirmation, operation: "github_create_repository" })).toThrow();
    expect(gitPushBranchResultSchema.parse({
      status: "completed",
      root: ".",
      remote: "origin",
      branch: "feature/x",
      localSha: shaA,
      remoteSha: shaA,
    })).toMatchObject({ status: "completed", remoteSha: shaA });
  });

  test("requires an exact local and remote feature head and origin for explicit rebase", () => {
    const input = { workspaceId: "repo", branch: "feature/x", expectedLocalSha: shaA, expectedRemoteSha: shaA, rebaseOntoMainSha: shaB };
    expect(gitPushBranchInputSchema.parse(input)).toMatchObject({ ...input, remote: "origin" });
    for (const invalid of [
      { expectedRemoteSha: undefined },
      { expectedRemoteSha: shaB },
      { remote: "upstream" },
      { rebaseOntoMainSha: "main" },
    ]) {
      expect(() => gitPushBranchInputSchema.parse({ ...input, ...invalid })).toThrow();
    }
  });

  test("accepts an explicit rebase base without changing the legacy input shape", () => {
    const input = { workspaceId: "repo", branch: "feature/x", expectedLocalSha: shaA, expectedRemoteSha: shaA, rebaseOnto: { branch: "dev", sha: shaB } };
    expect(gitPushBranchInputSchema.parse(input)).toEqual({ ...input, remote: "origin" });
    for (const invalid of [
      { rebaseOntoMainSha: shaB },
      { expectedRemoteSha: undefined },
      { expectedRemoteSha: shaB },
      { remote: "upstream" },
      { rebaseOnto: { branch: "feature/x", sha: shaB } },
      { rebaseOnto: { branch: "HEAD", sha: shaB } },
      { rebaseOnto: { branch: "dev" } },
      { rebaseOnto: { branch: "../dev", sha: shaB } },
    ]) {
      expect(() => gitPushBranchInputSchema.parse({ ...input, ...invalid })).toThrow();
    }
    expect(() => gitPushBranchInputSchema.parse({ ...input, rebaseOnto: undefined, branch: "main", rebaseOntoMainSha: shaB })).toThrow();
  });

  test("keeps GitHub repository operations on strict typed owner/repository fields", () => {
    expect(githubGetRepositoryInputSchema.parse({
      workspaceId: "repo",
      owner: "acme",
      repository: "app",
    })).toEqual({ workspaceId: "repo", owner: "acme", repository: "app" });

    for (const forbidden of [
      { url: "https://example.invalid/api" },
      { headers: { authorization: "Bearer opaque" } },
      { token: "opaque" },
      { method: "DELETE" },
    ]) {
      expect(() => githubGetRepositoryInputSchema.parse({
        workspaceId: "repo",
        owner: "acme",
        repository: "app",
        ...forbidden,
      })).toThrow();
    }

    expect(githubCreateRepositoryInputSchema.parse({
      workspaceId: "repo",
      owner: "acme",
      name: "app",
      visibility: "private",
    })).toMatchObject({ owner: "acme", name: "app", visibility: "private" });

    expect(githubCreateRepositoryResultSchema.parse({
      status: "confirmation_required",
      confirmationId: "confirmation-2",
      expiresAt: "2026-08-31T23:59:59.000Z",
      operation: "github_create_repository",
      targetResource: "github:repository/acme/app",
    })).toMatchObject({ status: "confirmation_required" });
  });

  test("keeps GitHub commit-check reads strict and aggregate state invariant", () => {
    expect(githubGetCommitChecksInputSchema.parse({
      workspaceId: "repo",
      owner: "acme",
      repository: "app",
      commitSha: shaA,
    })).toMatchObject({ commitSha: shaA });

    expect(githubCommitChecksResultSchema.parse({
      owner: "acme",
      repository: "app",
      commitSha: shaA,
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
    })).toMatchObject({ allCompleted: true, passed: true });

    expect(() => githubCommitChecksResultSchema.parse({
      owner: "acme",
      repository: "app",
      commitSha: shaA,
      totalCount: 1,
      returnedCount: 1,
      pendingCount: 1,
      successfulCount: 0,
      failingCount: 0,
      truncated: false,
      allCompleted: true,
      passed: true,
      checks: [{
        id: 1,
        name: "check",
        status: "in_progress",
        conclusion: null,
        detailsUrl: null,
        startedAt: null,
        completedAt: null,
      }],
    })).toThrow();
  });

  test("keeps GitHub pull-request operations strict and close/merge SHA-preconditioned", () => {
    expect(githubGetPullRequestInputSchema.parse({
      workspaceId: "repo",
      owner: "acme",
      repository: "app",
      pullNumber: 7,
    })).toMatchObject({ pullNumber: 7 });

    expect(githubCreatePullRequestInputSchema.parse({
      workspaceId: "repo",
      owner: "acme",
      repository: "app",
      title: "Ship feature",
      head: "feature/x",
      base: "main",
    })).toMatchObject({ head: "feature/x", base: "main", draft: false });

    expect(githubCreatePullRequestResultSchema.parse({
      status: "confirmation_required",
      confirmationId: "confirmation-3",
      expiresAt: "2026-08-31T23:59:59.000Z",
      operation: "github_create_pull_request",
      targetResource: "github:pull-request/acme/app:feature/x->main",
    })).toMatchObject({ status: "confirmation_required" });

    expect(githubClosePullRequestInputSchema.parse({
      workspaceId: "repo",
      owner: "acme",
      repository: "app",
      pullNumber: 7,
      expectedPullRequestHeadSha: shaA,
    })).toMatchObject({ expectedPullRequestHeadSha: shaA });

    expect(githubClosePullRequestResultSchema.parse({
      status: "completed",
      number: 7,
      state: "closed",
      title: "Ship feature",
      url: "https://github.com/acme/app/pull/7",
      headSha: shaA,
      baseSha: shaB,
      merged: false,
    })).toMatchObject({ status: "completed", state: "closed", merged: false });

    expect(githubMergePullRequestInputSchema.parse({
      workspaceId: "repo",
      owner: "acme",
      repository: "app",
      pullNumber: 7,
      expectedPullRequestHeadSha: shaA,
      mergeMethod: "squash",
    })).toMatchObject({ expectedPullRequestHeadSha: shaA, mergeMethod: "squash" });

    expect(githubMergePullRequestInputSchema.parse({
      workspaceId: "repo",
      owner: "acme",
      repository: "app",
      pullNumber: 7,
      expectedPullRequestHeadSha: shaA,
      mergeMethod: "rebase",
    })).toMatchObject({ expectedPullRequestHeadSha: shaA, mergeMethod: "rebase" });

    for (const mergeMethod of ["merge", "fast-forward"]) {
      expect(() => githubMergePullRequestInputSchema.parse({ workspaceId: "repo", owner: "acme", repository: "app", pullNumber: 7, expectedPullRequestHeadSha: shaA, mergeMethod })).toThrow();
    }

    expect(githubMergePullRequestResultSchema.parse({
      status: "completed",
      number: 7,
      merged: true,
      mergeSha: shaB,
    })).toMatchObject({ status: "completed", merged: true, mergeSha: shaB });
  });

  test("stash requires literal unique files, complete CAS inputs and deletion-specific null hashes", () => {
    const input = { workspaceId: "repo", expectedHeadSha: shaA, expectedBranch: "main",
      expectedIndexTreeSha: shaB, expectedStashSha: null,
      files: [{ path: "src/a.ts", status: " M", expectedSha256: "a".repeat(64) }] };
    expect(gitStashPathsInputSchema.safeParse(input).success).toBe(true);
    expect(gitStashPathsInputSchema.safeParse({ ...input, expectedStashSha: undefined }).success).toBe(false);
    expect(gitStashPathsInputSchema.safeParse({ ...input, files: [...input.files, ...input.files] }).success).toBe(false);
    expect(gitStashPathsInputSchema.safeParse({ ...input, files: [{ path: "../outside", status: "??", expectedSha256: "a".repeat(64) }] }).success).toBe(false);
    expect(gitStashPathsInputSchema.safeParse({ ...input, files: [{ ...input.files[0], expectedSha256: null }] }).success).toBe(false);
    expect(gitStashPathsInputSchema.safeParse({ ...input, files: [{ path: "src/a.ts", status: " D", expectedSha256: null }] }).success).toBe(true);
    expect(gitStashPathsInputSchema.safeParse({ ...input, files: [{ ...input.files[0], status: "UU" }] }).success).toBe(false);
  });

  test("rejects unknown fields across every public input schema", () => {
    const fixtures: Array<[string, { parse(value: unknown): unknown }, Record<string, unknown>]> = [
      ["git_delete_branch", gitDeleteBranchInputSchema, { workspaceId: "repo", scope: "remote", branch: "feature/x", expectedBranchSha: shaA, baseBranch: "main", expectedBaseSha: shaB }],
      ["git_create_branch", gitCreateBranchInputSchema, { workspaceId: "repo", branch: "feature/x", expectedHeadSha: shaA }],
      ["git_create_worktree", gitCreateWorktreeInputSchema, { workspaceId: "repo", destination: ".worktrees/clean-main", expectedHeadSha: shaA, expectedRemoteSha: shaB }],
      ["git_remove_worktree", gitRemoveWorktreeInputSchema, { workspaceId: "repo", destination: ".worktrees/clean-main", expectedSourceHeadSha: shaA, expectedWorktreeHeadSha: shaB }],
      ["git_detach_worktree", gitDetachWorktreeInputSchema, { workspaceId: "repo", destination: ".worktrees/clean-main", expectedSourceHeadSha: shaA, expectedWorktreeHeadSha: shaB, expectedBranch: "main" }],
      ["git_stash_paths", gitStashPathsInputSchema, { workspaceId: "repo", expectedHeadSha: shaA, expectedBranch: "main", expectedIndexTreeSha: shaB, expectedStashSha: null, files: [{ path: "src/a.ts", status: " M", expectedSha256: "a".repeat(64) }] }],
      ["git_stage_paths", gitStagePathsInputSchema, { workspaceId: "repo", paths: ["src/a.ts"] }],
      ["git_unstage_paths", gitUnstagePathsInputSchema, { workspaceId: "repo", paths: ["src/a.ts"], expectedHeadSha: shaA, expectedIndexTreeSha: shaB }],
      ["git_commit", gitCommitInputSchema, { workspaceId: "repo", message: "commit", expectedHeadSha: shaA, expectedIndexTreeSha: shaB }],
      ["git_merge_branch", gitMergeBranchInputSchema, { workspaceId: "repo", sourceBranch: "feature/x", expectedTargetHeadSha: shaA, expectedSourceHeadSha: shaB }],
      ["git_sync_branch", gitSyncBranchInputSchema, { workspaceId: "repo", branch: "main", remote: "origin", expectedRemoteSha: shaB }],
      ["git_push_branch", gitPushBranchInputSchema, { workspaceId: "repo", branch: "feature/x", expectedLocalSha: shaA }],
      ["git_publish_tag", gitPublishTagInputSchema, { workspaceId: "repo", tag: "v1.1.0-beta.83", expectedCommitSha: shaA }],
      ["github_get_repository", githubGetRepositoryInputSchema, { workspaceId: "repo", owner: "acme", repository: "app" }],
      ["github_get_commit_checks", githubGetCommitChecksInputSchema, { workspaceId: "repo", owner: "acme", repository: "app", commitSha: shaA }],
      ["github_materialize_actions_artifact", githubMaterializeActionsArtifactInputSchema, {
        workspaceId: "repo", owner: "acme", repository: "app", runId: 37777047603,
        artifactName: "windows-companion-1.1.0-companion.37776640817-" + shaA,
        expectedCommitSha: shaA, expectedArtifactSha256: "b".repeat(64),
      }],
      ["github_create_repository", githubCreateRepositoryInputSchema, { workspaceId: "repo", owner: "acme", name: "app", visibility: "private" }],
      ["github_get_pull_request", githubGetPullRequestInputSchema, { workspaceId: "repo", owner: "acme", repository: "app", pullNumber: 7 }],
      ["github_create_pull_request", githubCreatePullRequestInputSchema, { workspaceId: "repo", owner: "acme", repository: "app", title: "Ship", head: "feature/x", base: "main" }],
      ["github_close_pull_request", githubClosePullRequestInputSchema, { workspaceId: "repo", owner: "acme", repository: "app", pullNumber: 7, expectedPullRequestHeadSha: shaA }],
      ["github_mark_pull_request_ready", githubMarkPullRequestReadyInputSchema, { workspaceId: "repo", owner: "acme", repository: "app", pullNumber: 7, expectedPullRequestHeadSha: shaA }],
      ["github_merge_pull_request", githubMergePullRequestInputSchema, { workspaceId: "repo", owner: "acme", repository: "app", pullNumber: 7, expectedPullRequestHeadSha: shaA, mergeMethod: "squash" }],
    ];

    for (const [name, schema, fixture] of fixtures) {
      expect(() => schema.parse({ ...fixture, rawArgs: [name] })).toThrow();
    }
  });
});
