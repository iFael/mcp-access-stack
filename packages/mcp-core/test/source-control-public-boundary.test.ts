import { describe, expect, it } from "@jest/globals";
import {
  SOURCE_CONTROL_TOOL_NAMES,
  WORKSPACE_TOOL_NAMES,
} from "../src/mcp-workspace-tools.js";
import {
  gitCommitInputSchema,
  gitCommitPathsInputSchema,
  gitCreateBranchInputSchema,
  gitDeleteBranchInputSchema,
  gitCreateWorktreeInputSchema,
  gitRemoveWorktreeInputSchema,
  gitDetachWorktreeInputSchema,
  gitStashPathsInputSchema,
  gitMergeBranchInputSchema,
  gitSyncBranchInputSchema,
  gitPushBranchInputSchema,
  gitPublishTagInputSchema,
  gitStagePathsInputSchema,
  gitUnstagePathsInputSchema,
  githubCreatePullRequestInputSchema,
  githubClosePullRequestInputSchema,
  githubMarkPullRequestReadyInputSchema,
  githubCreateRepositoryInputSchema,
  githubGetCommitChecksInputSchema,
  githubWorkflowOperationInputSchema,
  githubRerunFailedJobsInputSchema,
  githubMaterializeActionsArtifactInputSchema,
  githubGetCommitChecksWatchesInputSchema,
  githubStartCommitChecksWatchInputSchema,
  githubWaitCommitChecksWatchInputSchema,
  githubGetPullRequestInputSchema,
  githubPullRequestResultSchema,
  githubGetRepositoryInputSchema,
  githubMergePullRequestInputSchema,
  githubIssueWriteInputSchema,
  githubReadInputSchema,
  sourceControlCapabilities,
  sourceControlOperationNameSchema,
} from "../src/source-control-contracts.js";

const shaA = "a".repeat(40);
const shaB = "b".repeat(40);

describe("pull request diagnostic result compatibility", () => {
  const legacy = { number: 7, state: "open", title: "PR", url: "https://github.com/octo/repo/pull/7",
    headSha: shaA, baseSha: shaB, merged: false };
  it("accepts the old result without diagnostics and the new additive result", () => {
    expect(githubPullRequestResultSchema.parse(legacy)).toEqual(legacy);
    const mergeReadiness = { status: "blocked", mergeable: true, githubState: "BEHIND",
      aheadBy: 2, behindBy: 1, blockers: ["branch_out_of_date"], limitations: [] };
    expect(githubPullRequestResultSchema.parse({ ...legacy, mergeReadiness })).toEqual({ ...legacy, mergeReadiness });
    const current = { ...mergeReadiness, comparisonBaseSha: "d".repeat(40) };
    expect(githubPullRequestResultSchema.parse({ ...legacy, mergeReadiness: current })).toEqual({ ...legacy, mergeReadiness: current });
    expect(githubPullRequestResultSchema.safeParse({ ...legacy, mergeReadiness: { ...current, comparisonBaseSha: "invalid" } }).success).toBe(false);
    expect(githubPullRequestResultSchema.safeParse({ ...legacy, mergeReadiness: { ...mergeReadiness, behindBy: -1 } }).success).toBe(false);
    expect(githubPullRequestResultSchema.safeParse({ ...legacy, mergeReadiness: { ...mergeReadiness, rawProviderResponse: {} } }).success).toBe(false);
  });
});

const expectedPublicSourceControlNames = [
  "git_commit",
  "git_commit_paths",
  "git_create_branch",
  "git_delete_branch",
  "git_create_worktree",
  "git_remove_worktree",
  "git_detach_worktree",
  "git_stash_paths",
  "git_merge_branch",
  "git_sync_branch",
  "git_push_branch",
  "git_publish_tag",
  "git_stage_paths",
  "git_unstage_paths",
  "github_close_pull_request",
  "github_create_pull_request",
  "github_create_repository",
  "github_get_commit_checks",
  "github_workflow_operation",
  "github_rerun_failed_jobs",
  "github_materialize_actions_artifact",
  "github_get_commit_checks_watches",
  "github_start_commit_checks_watch",
  "github_wait_commit_checks_watch",
  "github_get_pull_request",
  "github_get_repository",
  "github_mark_pull_request_ready",
  "github_merge_pull_request",
  "github_read",
  "github_issue_write",
] as const;

const expectedRelaySourceControlNames = expectedPublicSourceControlNames.filter(
  (name) => name !== "git_commit_paths",
);

const expectedSourceControlCapabilities = [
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
] as const;

describe("unified workflow bootstrap provenance",()=>{
  const base={workspaceId:"repo",owner:"octo",repository:"app",
    workflow:"release.yml" as const,mode:"dispatch" as const,
    tag:"v1.1.0-beta.90",expectedMainSha:shaA,
    operationId:"11111111-2222-4333-8444-555555555556"};
  it("requires prior Oracle bootstrap UUID for public release dispatch",()=>{
    expect(githubWorkflowOperationInputSchema.safeParse(base).success).toBe(false);
    expect(githubWorkflowOperationInputSchema.safeParse({...base,
      bootstrapOperationId:"11111111-2222-4333-8444-555555555555"}).success).toBe(true);
    expect(githubWorkflowOperationInputSchema.safeParse({...base,mode:"reconcile"}).success).toBe(true);
  });
  it("refuses foreign bootstrap identities on other workflows",()=>{
    const bootstrapOperationId="11111111-2222-4333-8444-555555555555";
    expect(githubWorkflowOperationInputSchema.safeParse({...base,
      workflow:"edge-f09-guarded-rollout.yml",tag:undefined,
      bootstrapOperationId}).success).toBe(false);
    expect(githubWorkflowOperationInputSchema.safeParse({...base,
      workflow:"release-tag-bootstrap.yml",bootstrapOperationId}).success).toBe(false);
  });
  it("accepts the Edge catalog workflows without tag or bootstrap, and stageRunId only on activation",()=>{
    const edge={workspaceId:"repo",owner:"octo",repository:"app",mode:"dispatch" as const,
      expectedMainSha:shaA,operationId:"11111111-2222-4333-8444-555555555557"};
    for (const workflow of ["edge-cas-candidate-stage.yml","edge-catalog-recover-prepare.yml"] as const) {
      expect(githubWorkflowOperationInputSchema.safeParse({...edge,workflow}).success).toBe(true);
      expect(githubWorkflowOperationInputSchema.safeParse({...edge,workflow,stageRunId:40033066092}).success).toBe(false);
      expect(githubWorkflowOperationInputSchema.safeParse({...edge,workflow,tag:"v1.1.0-beta.90"}).success).toBe(false);
    }
    const activation={...edge,workflow:"edge-catalog-activate.yml" as const};
    expect(githubWorkflowOperationInputSchema.safeParse(activation).success).toBe(false);
    expect(githubWorkflowOperationInputSchema.safeParse({...activation,stageRunId:40033066092}).success).toBe(true);
    expect(githubWorkflowOperationInputSchema.safeParse({...activation,mode:"reconcile"}).success).toBe(true);
    expect(githubWorkflowOperationInputSchema.safeParse({...activation,stageRunId:0}).success).toBe(false);
    expect(githubWorkflowOperationInputSchema.safeParse({...activation,workflow:"deploy.yml",stageRunId:1}).success).toBe(false);
  });
  it("pins VM2 rotation only to the canonical stage/activation and forbids other dispatch inputs",()=>{
    const stage={workspaceId:"mcp-access-stack",owner:"iFael",repository:"mcp-access-stack",
      workflow:"edge-cas-candidate-stage.yml",mode:"dispatch",expectedMainSha:shaA,
      operationId:"11111111-2222-4333-8444-555555555557",vm2RolloutLane:"native",vm2NativeRotation:true,
      expectedActiveDeploymentId:"11111111-2222-4333-8444-555555555555",
      expectedActiveVersionId:"11111111-2222-4333-8444-555555555556",expectedContractRevision:"b".repeat(64)};
    expect(githubWorkflowOperationInputSchema.safeParse(stage).success).toBe(true);
    expect(githubWorkflowOperationInputSchema.safeParse({...stage,mode:"reconcile"}).success).toBe(true);
    for(const changed of [{owner:"other"},{workspaceId:"other"},{workflow:"release.yml"},
      {vm2RolloutLane:"launch"},{vm2RolloutLane:undefined},{vm2NativeRotation:false},
      {expectedActiveVersionId:undefined},{expectedContractRevision:undefined},
      {expectedActiveDeploymentId:stage.expectedActiveDeploymentId+"!"},{token:"fixture"}]){
      expect(githubWorkflowOperationInputSchema.safeParse({...stage,...changed}).success).toBe(false);
    }
    const activation={...stage,workflow:"edge-catalog-activate.yml",expectedContractRevision:undefined,stageRunId:123};
    expect(githubWorkflowOperationInputSchema.safeParse(activation).success).toBe(true);
    expect(githubWorkflowOperationInputSchema.safeParse({...stage,vm2AcquireOnly:true}).success).toBe(true);
    expect(githubWorkflowOperationInputSchema.safeParse({...stage,vm2AcquireOnly:true,vm2NativeRotation:undefined}).success).toBe(false);
    expect(githubWorkflowOperationInputSchema.safeParse({...activation,vm2AcquireOnly:true}).success).toBe(false);
    expect(githubWorkflowOperationInputSchema.safeParse({...activation,stageRunId:undefined,mode:"reconcile"}).success).toBe(false);
    expect(githubWorkflowOperationInputSchema.safeParse({...activation,expectedContractRevision:stage.expectedContractRevision}).success).toBe(false);
  });
  it("allows only the pinned read-only Cloudflare inventory workflow with a one-use operation ID",()=>{
    const inventory={workspaceId:"repo",owner:"octo",repository:"app",
      workflow:"cloudflare-version-inventory.yml" as const,mode:"dispatch" as const,
      expectedMainSha:shaA,operationId:"11111111-2222-4333-8444-555555555558"};
    expect(githubWorkflowOperationInputSchema.safeParse(inventory).success).toBe(true);
    expect(githubWorkflowOperationInputSchema.safeParse({...inventory,mode:"reconcile"}).success).toBe(true);
    for (const disallowed of [
      {tag:"v1.1.0-beta.150"}, {ciRunId:123}, {stageRunId:123},
      {bootstrapOperationId:"11111111-2222-4333-8444-555555555559"},
      {workflow:"arbitrary.yml"}, {expectedMainSha:"not-a-sha"},
    ]) expect(githubWorkflowOperationInputSchema.safeParse({...inventory,...disallowed}).success).toBe(false);
  });
  it("accepts only the canonical repository for real credential qualification, with no secret input",()=>{
    const qualification={workspaceId:"mcp-access-stack",owner:"iFael",repository:"mcp-access-stack",
      workflow:"github-credential-qualification.yml" as const,mode:"dispatch" as const,
      expectedMainSha:shaA,operationId:"11111111-2222-4333-8444-555555555558"};
    expect(githubWorkflowOperationInputSchema.safeParse(qualification).success).toBe(true);
    expect(githubWorkflowOperationInputSchema.safeParse({...qualification,mode:"reconcile"}).success).toBe(true);
    for(const invalid of [{workspaceId:"other"},{owner:"other"},{repository:"other"},
      {token:"synthetic-fixture"},{tag:"v1.0.0"},{ciRunId:1},{stageRunId:1}])
      expect(githubWorkflowOperationInputSchema.safeParse({...qualification,...invalid}).success).toBe(false);
  });
  it("restricts Oracle-only publication to the canonical repository, reserved tag and exact CI/bootstrap identity",()=>{
    const oracle={...base,workspaceId:"mcp-access-stack",owner:"iFael",repository:"mcp-access-stack",
      workflow:"oracle-linux-only-distribution.yml",tag:"v1.1.0-oracle.1",ciRunId:123,
      bootstrapOperationId:"11111111-2222-4333-8444-555555555555"};
    expect(githubWorkflowOperationInputSchema.safeParse(oracle).success).toBe(true);
    expect(githubWorkflowOperationInputSchema.safeParse({...oracle,mode:"reconcile"}).success).toBe(true);
    for(const invalid of [{workspaceId:"other"},{owner:"other"},{repository:"other"},
      {tag:"v1.1.0-beta.90"},{tag:"v1.1.0-companion.1"},{tag:"v1.1.0-oracle.0"},
      {ciRunId:undefined},{ciRunId:0},{stageRunId:1},{bootstrapOperationId:undefined},
      {bootstrapOperationId:oracle.operationId}])
      expect(githubWorkflowOperationInputSchema.safeParse({...oracle,...invalid}).success).toBe(false);
    const bootstrap={...oracle,workflow:"release-tag-bootstrap.yml",ciRunId:undefined,bootstrapOperationId:undefined};
    expect(githubWorkflowOperationInputSchema.safeParse(bootstrap).success).toBe(true);
    expect(githubWorkflowOperationInputSchema.safeParse({...bootstrap,workspaceId:"other"}).success).toBe(false);
    expect(githubWorkflowOperationInputSchema.safeParse({...oracle,workflow:"release.yml",ciRunId:undefined}).success).toBe(false);
  });
  it("accepts the companion publication with ciRunId only, and ciRunId nowhere else",()=>{
    const companion={workspaceId:"repo",owner:"octo",repository:"app",mode:"dispatch" as const,
      workflow:"companion-only-distribution.yml" as const,
      expectedMainSha:shaA,operationId:"11111111-2222-4333-8444-555555555558"};
    expect(githubWorkflowOperationInputSchema.safeParse(companion).success).toBe(false);
    expect(githubWorkflowOperationInputSchema.safeParse({...companion,ciRunId:40612230756}).success).toBe(true);
    expect(githubWorkflowOperationInputSchema.safeParse({...companion,mode:"reconcile"}).success).toBe(true);
    expect(githubWorkflowOperationInputSchema.safeParse({...companion,ciRunId:0}).success).toBe(false);
    expect(githubWorkflowOperationInputSchema.safeParse({...companion,ciRunId:1,tag:"v1.1.0-companion.1"}).success).toBe(false);
    expect(githubWorkflowOperationInputSchema.safeParse({...companion,ciRunId:1,stageRunId:1}).success).toBe(false);
    expect(githubWorkflowOperationInputSchema.safeParse({...companion,workflow:"edge-cas-candidate-stage.yml",ciRunId:1}).success).toBe(false);
  });
});

describe("opt-in generated worktree cleanup contract", () => {
  const input = { workspaceId: "repo", destination: ".worktrees/old-task",
    expectedSourceHeadSha: shaA, expectedWorktreeHeadSha: shaB };
  it("preserves legacy removal and permits only the explicit boolean option", () => {
    expect(gitRemoveWorktreeInputSchema.safeParse(input).success).toBe(true);
    expect(gitRemoveWorktreeInputSchema.safeParse({ ...input, pruneGeneratedArtifacts: true }).success).toBe(true);
    expect(gitRemoveWorktreeInputSchema.safeParse({ ...input, pruneGeneratedArtifacts: "all" }).success).toBe(false);
    expect(gitRemoveWorktreeInputSchema.safeParse({ ...input, pruneMissingRegistration: true }).success).toBe(true);
    expect(gitRemoveWorktreeInputSchema.safeParse({ ...input, pruneMissingRegistration: true, pruneGeneratedArtifacts: true }).success).toBe(false);
    const files = [{ path: ".codex/HANDOFF.md", expectedSha256: "a".repeat(64) }];
    expect(gitRemoveWorktreeInputSchema.safeParse({ ...input, pruneIgnoredFiles: files }).success).toBe(true);
    expect(gitRemoveWorktreeInputSchema.safeParse({ ...input, pruneIgnoredFiles: [...files, ...files] }).success).toBe(false);
    expect(gitRemoveWorktreeInputSchema.safeParse({ ...input, pruneMissingRegistration: true, pruneIgnoredFiles: files }).success).toBe(false);
    expect(gitRemoveWorktreeInputSchema.safeParse({ ...input, pruneIgnoredFiles: [{ ...files[0], path: "../escape" }] }).success).toBe(false);
    expect(gitRemoveWorktreeInputSchema.safeParse({ ...input, force: true }).success).toBe(false);
    expect(gitRemoveWorktreeInputSchema.safeParse({ ...input, destination: ".worktrees/../../outside",
      pruneGeneratedArtifacts: true }).success).toBe(false);
  });
});

const forbiddenEscapeHatchValues = {
  command: "git status",
  args: ["status"],
  argv: ["status"],
  force: true,
  forceWithLease: true,
  url: "https://example.invalid/api",
  headers: { authorization: "Bearer caller-controlled" },
  authorization: "Bearer caller-controlled",
  token: "caller-controlled-token",
  strategy: "merge",
  rebase: true,
  reset: true,
} as const;

const inputCases = [
  { name: "git_delete_branch", schema: gitDeleteBranchInputSchema, input: { workspaceId: "repo", scope: "remote", branch: "feature/x", expectedBranchSha: shaA, baseBranch: "main", expectedBaseSha: shaB } },
  {
    name: "git_create_branch",
    schema: gitCreateBranchInputSchema,
    input: { workspaceId: "repo", branch: "feature/task8", expectedHeadSha: shaA },
  },
  {
    name: "git_create_worktree",
    schema: gitCreateWorktreeInputSchema,
    input: { workspaceId: "repo", destination: ".worktrees/clean-main", expectedHeadSha: shaA, expectedRemoteSha: shaB },
  },
  {
    name: "git_remove_worktree",
    schema: gitRemoveWorktreeInputSchema,
    input: { workspaceId: "repo", destination: ".worktrees/clean-main", expectedSourceHeadSha: shaA, expectedWorktreeHeadSha: shaB },
  },
  {
    name: "git_detach_worktree",
    schema: gitDetachWorktreeInputSchema,
    input: { workspaceId: "repo", destination: ".worktrees/clean-main", expectedSourceHeadSha: shaA, expectedWorktreeHeadSha: shaB, expectedBranch: "main" },
  },
  {
    name: "git_stash_paths",
    schema: gitStashPathsInputSchema,
    input: { workspaceId: "repo", expectedHeadSha: shaA, expectedBranch: "main", expectedIndexTreeSha: shaB, expectedStashSha: null, files: [{ path: "src/a.ts", status: " M", expectedSha256: "a".repeat(64) }] },
  },
  {
    name: "git_stage_paths",
    schema: gitStagePathsInputSchema,
    input: { workspaceId: "repo", paths: ["src/a.ts"] },
  },
  {
    name: "git_unstage_paths",
    schema: gitUnstagePathsInputSchema,
    input: {
      workspaceId: "repo",
      paths: ["src/a.ts"],
      expectedHeadSha: shaA,
      expectedIndexTreeSha: shaB,
    },
  },
  {
    name: "git_commit",
    schema: gitCommitInputSchema,
    input: {
      workspaceId: "repo",
      message: "task 8 invariant",
      expectedHeadSha: shaA,
      expectedIndexTreeSha: shaB,
    },
  },
  {
    name: "git_commit_paths",
    schema: gitCommitPathsInputSchema,
    input: {
      workspaceId: "repo",
      paths: ["src/a.ts"],
      message: "task 8 explicit paths",
      expectedHeadSha: shaA,
    },
  },
  {
    name: "git_merge_branch",
    schema: gitMergeBranchInputSchema,
    input: {
      workspaceId: "repo",
      sourceBranch: "feature/source",
      expectedTargetHeadSha: shaA,
      expectedSourceHeadSha: shaB,
    },
  },
  {
    name: "git_sync_branch",
    schema: gitSyncBranchInputSchema,
    input: {
      workspaceId: "repo",
      branch: "main",
      remote: "origin",
      expectedRemoteSha: shaB,
    },
  },
  {
    name: "git_push_branch",
    schema: gitPushBranchInputSchema,
    input: {
      workspaceId: "repo",
      branch: "feature/task8",
      expectedLocalSha: shaA,
    },
  },
  {
    name: "git_publish_tag",
    schema: gitPublishTagInputSchema,
    input: { workspaceId: "repo", tag: "v1.1.0-beta.83", expectedCommitSha: shaA },
  },
  {
    name: "github_get_repository",
    schema: githubGetRepositoryInputSchema,
    input: { workspaceId: "repo", owner: "octo", repository: "app" },
  },
  {
    name: "github_get_commit_checks",
    schema: githubGetCommitChecksInputSchema,
    input: {
      workspaceId: "repo",
      owner: "octo",
      repository: "app",
      commitSha: shaA,
    },
  },
  {
    name: "github_workflow_operation",
    schema: githubWorkflowOperationInputSchema,
    input: { workspaceId: "repo", owner: "octo", repository: "app",
      workflow: "edge-f09-guarded-rollout.yml", mode: "reconcile",
      expectedMainSha: shaA, operationId: "11111111-2222-4333-8444-555555555555" },
  },
  {
    name: "github_rerun_failed_jobs",
    schema: githubRerunFailedJobsInputSchema,
    input: { workspaceId: "repo", owner: "iFael", repository: "mcp-access-stack",
      runId: 123, expectedHeadSha: shaA, expectedAttempt: 1, mode: "rerun",
      operationId: "11111111-2222-4333-8444-555555555555" },
  },
  {
    name: "github_materialize_actions_artifact",
    schema: githubMaterializeActionsArtifactInputSchema,
    input: {
      workspaceId: "repo", owner: "octo", repository: "app",
      runId: 123, artifactName: "windows-companion-1.1.0-companion.123-" + shaA,
      expectedCommitSha: shaA, expectedArtifactSha256: "a".repeat(64),
    },
  },
  {
    name: "github_start_commit_checks_watch",
    schema: githubStartCommitChecksWatchInputSchema,
    input: {
      workspaceId: "repo",
      owner: "octo",
      repository: "app",
      commitSha: shaA,
      timeoutMs: 60_000,
    },
  },
  {
    name: "github_get_commit_checks_watches",
    schema: githubGetCommitChecksWatchesInputSchema,
    input: {
      workspaceId: "repo",
      ids: ["11111111-1111-4111-8111-111111111111"],
    },
  },
  {
    name: "github_wait_commit_checks_watch",
    schema: githubWaitCommitChecksWatchInputSchema,
    input: {
      workspaceId: "repo",
      id: "11111111-1111-4111-8111-111111111111",
      timeoutMs: 1_000,
    },
  },
  {
    name: "github_create_repository",
    schema: githubCreateRepositoryInputSchema,
    input: {
      workspaceId: "repo",
      owner: "octo",
      name: "app",
      visibility: "private" as const,
    },
  },
  {
    name: "github_get_pull_request",
    schema: githubGetPullRequestInputSchema,
    input: {
      workspaceId: "repo",
      owner: "octo",
      repository: "app",
      pullNumber: 7,
    },
  },
  {
    name: "github_create_pull_request",
    schema: githubCreatePullRequestInputSchema,
    input: {
      workspaceId: "repo",
      owner: "octo",
      repository: "app",
      title: "Task 8",
      head: "feature/task8",
      base: "main",
    },
  },
  {
    name: "github_close_pull_request",
    schema: githubClosePullRequestInputSchema,
    input: {
      workspaceId: "repo",
      owner: "octo",
      repository: "app",
      pullNumber: 7,
      expectedPullRequestHeadSha: shaB,
    },
  },
  {
    name: "github_mark_pull_request_ready",
    schema: githubMarkPullRequestReadyInputSchema,
    input: { workspaceId: "repo", owner: "octo", repository: "app", pullNumber: 7, expectedPullRequestHeadSha: shaB },
  },
  {
    name: "github_merge_pull_request",
    schema: githubMergePullRequestInputSchema,
    input: {
      workspaceId: "repo",
      owner: "octo",
      repository: "app",
      pullNumber: 7,
      expectedPullRequestHeadSha: shaB,
      mergeMethod: "rebase" as const,
    },
  },
  {
    name: "github_read",
    schema: githubReadInputSchema,
    input: { workspaceId: "repo", owner: "octo", repository: "app", kind: "job_logs" as const, jobId: 9 },
  },
  {
    name: "github_issue_write",
    schema: githubIssueWriteInputSchema,
    input: { workspaceId: "repo", owner: "octo", repository: "app", action: "create_issue" as const, title: "Bug", body: "Steps" },
  },
] as const;

function collectObjectKeys(value: unknown, output = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const entry of value) collectObjectKeys(entry, output);
    return output;
  }
  if (value === null || typeof value !== "object") return output;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    output.add(key);
    collectObjectKeys(entry, output);
  }
  return output;
}

describe("typed source-control public boundary", () => {
  it("exposes thirty public tools and eighteen capabilities", () => {
    expect([...SOURCE_CONTROL_TOOL_NAMES].sort()).toEqual(
      [...expectedPublicSourceControlNames].sort(),
    );
    expect([...sourceControlOperationNameSchema.options].sort()).toEqual(
      [...expectedRelaySourceControlNames].sort(),
    );
    expect([...sourceControlCapabilities].sort()).toEqual(
      [...expectedSourceControlCapabilities].sort(),
    );
    expect(SOURCE_CONTROL_TOOL_NAMES).toHaveLength(30);
    expect(sourceControlCapabilities).toHaveLength(18);

    for (const forbiddenName of [
      "source_control",
      "git_execute",
      "github_execute",
      "gh_api",
    ]) {
      expect(WORKSPACE_TOOL_NAMES).not.toContain(forbiddenName);
    }
  });

  it("keeps escape-hatch keys out of every typed input and rejects plausible values for them", () => {
    expect(inputCases.map(({ name }) => name).sort()).toEqual(
      [...expectedPublicSourceControlNames].sort(),
    );

    for (const { schema, input } of inputCases) {
      const fixtureKeys = collectObjectKeys(input);
      for (const [forbiddenKey, forbiddenValue] of Object.entries(forbiddenEscapeHatchValues)) {
        expect(fixtureKeys).not.toContain(forbiddenKey);
        expect(schema.safeParse({ ...input, [forbiddenKey]: forbiddenValue }).success).toBe(false);
      }
      expect(schema.safeParse(input).success).toBe(true);
    }
  });

  it("keeps optional legacy confirmationId accepted on confirmable inputs", () => {
    const confirmationId = "legacy-confirmation-id";
    const confirmableCases = [
      [gitPushBranchInputSchema, {
        workspaceId: "repo",
        branch: "feature/task8",
        expectedLocalSha: shaA,
        confirmationId,
      }],
      [githubCreateRepositoryInputSchema, {
        workspaceId: "repo",
        owner: "octo",
        name: "app",
        visibility: "private",
        confirmationId,
      }],
      [githubCreatePullRequestInputSchema, {
        workspaceId: "repo",
        owner: "octo",
        repository: "app",
        title: "Task 8",
        head: "feature/task8",
        base: "main",
        confirmationId,
      }],
      [githubClosePullRequestInputSchema, {
        workspaceId: "repo",
        owner: "octo",
        repository: "app",
        pullNumber: 7,
        expectedPullRequestHeadSha: shaB,
        confirmationId,
      }],
      [githubMergePullRequestInputSchema, {
        workspaceId: "repo",
        owner: "octo",
        repository: "app",
        pullNumber: 7,
        expectedPullRequestHeadSha: shaB,
        mergeMethod: "squash",
        confirmationId,
      }],
    ] as const;

    for (const [schema, input] of confirmableCases) {
      expect(schema.safeParse(input).success).toBe(true);
    }
  });
});
