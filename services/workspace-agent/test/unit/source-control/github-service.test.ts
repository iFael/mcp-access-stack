import { describe, expect, it, jest } from "@jest/globals";
import { AppError } from "@vs-code-gpt/shared";
import type { GitHubApiClient } from "../../../src/source-control/github-http-client.js";
import { GitHubService } from "../../../src/source-control/github-service.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const mergeSha = "c".repeat(40);

function repositoryRecord(overrides: Record<string, unknown> = {}) {
  return {
    owner: { login: "octo" },
    name: "repo",
    full_name: "octo/repo",
    default_branch: "main",
    visibility: "private",
    html_url: "https://github.com/octo/repo",
    ...overrides,
  };
}

function pullRequestRecord(overrides: Record<string, unknown> = {}) {
  return {
    number: 7,
    state: "open",
    title: "Typed PR",
    html_url: "https://github.com/octo/repo/pull/7",
    head: { sha: headSha },
    base: { sha: baseSha },
    merged: false,
    merge_commit_sha: null,
    node_id: "PR_kwTyped7",
    draft: true,
    ...overrides,
  };
}

function ambiguousError(): AppError {
  return new AppError("AGENT_UNAVAILABLE", "GitHub mutation outcome is unknown.", {
    details: { outcome: "unknown" },
  });
}

function client(overrides: Partial<GitHubApiClient> = {}): GitHubApiClient {
  return {
    getCurrentUser: jest.fn(async () => ({ login: "octo" })),
    getRepository: jest.fn(async () => repositoryRecord()),
    getCommitCheckRuns: jest.fn(async () => ({ total_count: 0, check_runs: [] })),
    createUserRepository: jest.fn(async () => repositoryRecord()),
    createOrganizationRepository: jest.fn(async () => repositoryRecord()),
    getPullRequest: jest.fn(async () => pullRequestRecord()),
    findPullRequests: jest.fn(async () => [pullRequestRecord()]),
    createPullRequest: jest.fn(async () => pullRequestRecord()),
    closePullRequest: jest.fn(async () => pullRequestRecord({ state: "closed" })),
    markPullRequestReadyForReview: jest.fn(async () => undefined),
    mergePullRequest: jest.fn(async () => ({ sha: mergeSha, merged: true, message: "merged" })),
    ...overrides,
  } as GitHubApiClient;
}

describe("GitHubService read mapping", () => {
  it("reports merge settings only when GitHub returns all three booleans", async () => {
    const input = { workspaceId: "repo", owner: "octo", repository: "repo" };
    const full = new GitHubService(client({
      getRepository: jest.fn(async () => repositoryRecord({ allow_squash_merge: true, allow_rebase_merge: true, allow_merge_commit: false })),
    }));
    await expect(full.getRepository(input)).resolves.toMatchObject({ mergeMethods: { squash: true, rebase: true, merge: false } });
    const partial = new GitHubService(client({
      getRepository: jest.fn(async () => repositoryRecord({ allow_squash_merge: true })),
    }));
    expect(await partial.getRepository(input)).not.toHaveProperty("mergeMethods");
  });
  it("maps repository and pull-request reads into exact Task 1 result shapes", async () => {
    const api = client();
    const service = new GitHubService(api);

    await expect(
      service.getRepository({ workspaceId: "repo", owner: "octo", repository: "repo" }),
    ).resolves.toEqual({
      owner: "octo",
      name: "repo",
      fullName: "octo/repo",
      defaultBranch: "main",
      visibility: "private",
      url: "https://github.com/octo/repo",
    });
    await expect(
      service.getPullRequest({
        workspaceId: "repo",
        owner: "octo",
        repository: "repo",
        pullNumber: 7,
      }),
    ).resolves.toEqual({
      number: 7,
      state: "open",
      title: "Typed PR",
      url: "https://github.com/octo/repo/pull/7",
      headSha,
      baseSha,
      merged: false,
      mergeReadiness: { status: "blocked", mergeable: null, blockers: ["draft"], limitations: ["comparison_unavailable", "github_state_unavailable"] },
    });
  });
});

describe("GitHubService merge readiness", () => {
  const input = { workspaceId: "repo", owner: "octo", repository: "repo", pullNumber: 7 };
  const currentBaseSha = "d".repeat(40);
  function api(state: Record<string, unknown> = {}, comparison: unknown = { base_commit: { sha: currentBaseSha }, ahead_by: 2, behind_by: 1 }) {
    return client({
      getPullRequest: jest.fn(async () => pullRequestRecord({ draft: false, mergeable: true,
        base: { sha: baseSha, ref: "release/next" }, head: { sha: headSha, ref: "feat/x" } })),
      getPullRequestMergeState: jest.fn(async () => ({
        number: 7, state: "OPEN", isDraft: false, headRefOid: headSha, baseRefOid: baseSha,
        baseRef: { name: "release/next", target: { oid: currentBaseSha } },
        headRef: { name: "feat/x", target: { oid: headSha } },
        mergeable: "MERGEABLE", mergeStateStatus: "BEHIND", reviewDecision: null, ...state,
      })),
      readRepositoryResource: jest.fn(async () => comparison),
    });
  }
  it("reports a confirmed outdated branch and compares immutable SHAs", async () => {
    const github = api();
    const result = await new GitHubService(github).getPullRequest(input);
    expect(result.mergeReadiness).toEqual({
      status: "blocked", mergeable: true, githubState: "BEHIND", reviewDecision: null,
      comparisonBaseSha: currentBaseSha, aheadBy: 2, behindBy: 1, blockers: ["branch_out_of_date"], limitations: [],
    });
    expect(result.baseSha).toBe(baseSha);
    expect(github.readRepositoryResource).toHaveBeenCalledWith("octo", "repo", ["compare", currentBaseSha + "..." + headSha], { per_page: "1" }, {});
    expect(github.getPullRequestMergeState).toHaveBeenCalledTimes(2);
  });
  it("distinguishes divergence from a confirmed required update", async () => {
    const result = await new GitHubService(api({ mergeStateStatus: "CLEAN" })).getPullRequest(input);
    expect(result.mergeReadiness).toMatchObject({ status: "no_known_blockers", behindBy: 1, blockers: [] });
  });
  it.each([
    ["DIRTY", "CONFLICTING", null, ["merge_conflict"]],
    ["BLOCKED", "MERGEABLE", "REVIEW_REQUIRED", ["github_reported_block", "review_required"]],
    ["BLOCKED", "MERGEABLE", "CHANGES_REQUESTED", ["github_reported_block", "changes_requested"]],
  ])("reports %s without claiming all rules are known", async (mergeStateStatus, mergeable, reviewDecision, blockers) => {
    const result = await new GitHubService(api({ mergeStateStatus, mergeable, reviewDecision })).getPullRequest(input);
    expect(result.mergeReadiness).toMatchObject({ status: "blocked", blockers });
  });
  it.each(["UNSTABLE", "HAS_HOOKS", "UNKNOWN"])("does not infer readiness from %s", async mergeStateStatus => {
    const result = await new GitHubService(api({ mergeStateStatus })).getPullRequest(input);
    expect(result.mergeReadiness).toMatchObject({ status: "unknown", blockers: [] });
  });
  it.each([{ headRefOid: mergeSha }, { baseRefOid: mergeSha }, { state: "CLOSED" }, { isDraft: true }])(
    "does not combine concurrent snapshots (%j)", async override => {
      const result = await new GitHubService(api(override)).getPullRequest(input);
      expect(result.mergeReadiness).toEqual({ status: "unknown", mergeable: null, blockers: [], limitations: ["snapshot_changed"] });
    });
  it("keeps missing/denied diagnostics explicit without exposing provider text", async () => {
    const github = api();
    github.getPullRequestMergeState = jest.fn(async () => { throw new Error("private provider error"); });
    github.readRepositoryResource = jest.fn(async () => { throw new Error("denied"); });
    expect((await new GitHubService(github).getPullRequest(input)).mergeReadiness).toEqual({
      status: "unknown", mergeable: true, blockers: [], limitations: ["comparison_unavailable", "github_state_unavailable"],
    });
  });
  it("rejects comparison for the wrong base or malformed counts", async () => {
    for (const comparison of [{ base_commit: { sha: mergeSha }, ahead_by: 2, behind_by: 1 }, { base_commit: { sha: currentBaseSha }, ahead_by: -1, behind_by: 1 }]) {
      expect((await new GitHubService(api({}, comparison)).getPullRequest(input)).mergeReadiness)
        .toMatchObject({ limitations: ["comparison_unavailable"] });
    }
  });
  it.each([null, { name: "wrong", target: { oid: currentBaseSha } }, { name: "release/next", target: { oid: "invalid" } }])(
    "omits comparison when the current destination ref is unavailable (%j)", async baseRef => {
      const github = api({ baseRef });
      const result = await new GitHubService(github).getPullRequest(input);
      expect(result.mergeReadiness).toMatchObject({ status: "blocked", limitations: ["comparison_unavailable"] });
      expect(result.mergeReadiness?.behindBy).toBeUndefined();
      expect(github.readRepositoryResource).not.toHaveBeenCalledWith("octo", "repo", ["compare", baseSha + "..." + headSha], { per_page: "1" }, {});
    });
  it("omits contradictory BEHIND counts", async () => {
    const result = await new GitHubService(api({}, { base_commit: { sha: currentBaseSha }, ahead_by: 1, behind_by: 0 })).getPullRequest(input);
    expect(result.mergeReadiness).toMatchObject({ status: "blocked", limitations: ["comparison_unavailable"] });
    expect(result.mergeReadiness?.behindBy).toBeUndefined();
    expect(result.mergeReadiness?.comparisonBaseSha).toBeUndefined();
  });
  it.each([{ baseRef: { name: "release/next", target: { oid: mergeSha } } }, { headRef: { name: "feat/x", target: { oid: mergeSha } } }, { state: "CLOSED" }])(
    "discards comparison when the snapshot changes during the request (%j)", async change => {
      const github = api();
      const stable = await github.getPullRequestMergeState!("octo", "repo", 7);
      github.getPullRequestMergeState = jest.fn()
        .mockResolvedValueOnce(stable as never)
        .mockResolvedValueOnce({ ...(stable as object), ...change } as never) as NonNullable<GitHubApiClient["getPullRequestMergeState"]>;
      expect((await new GitHubService(github).getPullRequest(input)).mergeReadiness)
        .toEqual({ status: "unknown", mergeable: null, blockers: [], limitations: ["snapshot_changed"] });
    });
  it("omits counts when the second snapshot cannot be read", async () => {
    const github = api();
    const stable = await github.getPullRequestMergeState!("octo", "repo", 7);
    github.getPullRequestMergeState = jest.fn()
      .mockResolvedValueOnce(stable as never)
      .mockRejectedValueOnce(new Error("unavailable") as never) as NonNullable<GitHubApiClient["getPullRequestMergeState"]>;
    const result = await new GitHubService(github).getPullRequest(input);
    expect(result.mergeReadiness).toMatchObject({ status: "blocked", limitations: ["comparison_unavailable"] });
    expect(result.mergeReadiness?.aheadBy).toBeUndefined();
  });
  it("does not diagnose closed PRs as eligible", async () => {
    const github = api();
    github.getPullRequest = jest.fn(async () => pullRequestRecord({ state: "closed" }));
    expect((await new GitHubService(github).getPullRequest(input)).mergeReadiness)
      .toEqual({ status: "closed", mergeable: null, blockers: [], limitations: [] });
    expect(github.getPullRequestMergeState).not.toHaveBeenCalled();
  });
});

describe("GitHubService pull request card", () => {
  const run = (id: number, name: string, status: string, conclusion: string | null) => ({
    id, name, status, conclusion, details_url: null, started_at: null, completed_at: null,
  });

  it("adds the branches, size, files and CI the chat card shows", async () => {
    const readRepositoryResource = jest.fn<NonNullable<GitHubApiClient["readRepositoryResource"]>>(async () => [
      { filename: "src/a.ts", status: "modified", additions: 10, deletions: 2 },
      { filename: "src/b.ts", status: "added", additions: 5, deletions: 0 },
    ]);
    const service = new GitHubService(client({
      getPullRequest: jest.fn(async () => pullRequestRecord({
        head: { sha: headSha, ref: "feat/x" }, base: { sha: baseSha, ref: "main" },
        draft: true, additions: 15, deletions: 2, changed_files: 2,
      })),
      readRepositoryResource,
      getCommitCheckRuns: jest.fn(async () => ({ total_count: 4, check_runs: [
        run(1, "build", "completed", "success"),
        run(2, "lint", "completed", "failure"),
        run(3, "mac", "completed", "skipped"),
        run(4, "e2e", "in_progress", null),
      ] })),
    }));

    const result = await service.getPullRequest({ workspaceId: "repo", owner: "octo", repository: "repo", pullNumber: 7 });
    expect(result.overview).toEqual({
      headRef: "feat/x", baseRef: "main", draft: true, additions: 15, deletions: 2, changedFiles: 2,
      files: [
        { path: "src/a.ts", status: "modified", additions: 10, deletions: 2 },
        { path: "src/b.ts", status: "added", additions: 5, deletions: 0 },
      ],
      checks: { pending: 1, passed: 1, failed: 1, skipped: 1, failing: ["lint"] },
    });
    expect(readRepositoryResource).toHaveBeenCalledWith("octo", "repo", ["pulls", 7, "files"], { per_page: "100" }, {});
  });

  it("still answers with the pull request when the files and CI cannot be read", async () => {
    const service = new GitHubService(client({
      getPullRequest: jest.fn(async () => pullRequestRecord({
        head: { sha: headSha, ref: "feat/x" }, base: { sha: baseSha, ref: "main" },
        draft: false, additions: 1, deletions: 1, changed_files: 1,
      })),
      readRepositoryResource: jest.fn(async () => { throw new Error("rate limited"); }),
      getCommitCheckRuns: jest.fn(async () => { throw new Error("rate limited"); }),
    }));
    await expect(service.getPullRequest({ workspaceId: "repo", owner: "octo", repository: "repo", pullNumber: 7 }))
      .resolves.toMatchObject({ number: 7, overview: { headRef: "feat/x", additions: 1, changedFiles: 1 } });
  });
});

describe("GitHubService commit check mapping", () => {
  it("aggregates pending, successful and failing checks conservatively", async () => {
    const service = new GitHubService(client({
      getCommitCheckRuns: jest.fn(async () => ({
        total_count: 3,
        check_runs: [
          {
            id: 1,
            name: "build",
            status: "completed",
            conclusion: "success",
            details_url: "https://github.com/octo/repo/runs/1",
            started_at: "2026-09-23T20:00:00Z",
            completed_at: "2026-09-23T20:01:00Z",
          },
          {
            id: 2,
            name: "lint",
            status: "in_progress",
            conclusion: null,
            details_url: null,
            started_at: null,
            completed_at: null,
          },
          {
            id: 3,
            name: "test",
            status: "completed",
            conclusion: "failure",
            details_url: null,
            started_at: null,
            completed_at: null,
          },
        ],
      })),
    }));

    await expect(service.getCommitChecks({
      workspaceId: "repo",
      owner: "octo",
      repository: "repo",
      commitSha: headSha,
    })).resolves.toMatchObject({
      totalCount: 3,
      returnedCount: 3,
      pendingCount: 1,
      successfulCount: 1,
      failingCount: 1,
      truncated: false,
      allCompleted: false,
      passed: false,
    });
  });

  it("treats unknown completed conclusions and truncated results as non-passing", async () => {
    const service = new GitHubService(client({
      getCommitCheckRuns: jest.fn(async () => ({
        total_count: 101,
        check_runs: Array.from({ length: 101 }, (_, index) => ({
          id: index + 1,
          name: `check-${index + 1}`,
          status: "completed",
          conclusion: index === 0 ? "future_conclusion" : "success",
          details_url: null,
          started_at: null,
          completed_at: null,
        })),
      })),
    }));

    const result = await service.getCommitChecks({
      workspaceId: "repo",
      owner: "octo",
      repository: "repo",
      commitSha: headSha,
    });
    expect(result.returnedCount).toBe(100);
    expect(result.truncated).toBe(true);
    expect(result.allCompleted).toBe(false);
    expect(result.passed).toBe(false);
    expect(result.failingCount).toBe(1);
    expect(result.checks[0]?.conclusion).toBe("unknown");
  });
});

describe("GitHubService repository creation", () => {
  it("reconciles an ambiguous personal repository creation with repository lookup", async () => {
    const createUserRepository = jest.fn<GitHubApiClient["createUserRepository"]>(async () => {
      throw ambiguousError();
    });
    const getRepository = jest.fn<GitHubApiClient["getRepository"]>(async () => repositoryRecord());
    const api = client({ createUserRepository, getRepository });
    const service = new GitHubService(api);

    await expect(
      service.createRepository({
        workspaceId: "repo",
        owner: "octo",
        name: "repo",
        visibility: "private",
        description: "typed repo",
      }),
    ).resolves.toEqual({
      status: "completed",
      owner: "octo",
      name: "repo",
      fullName: "octo/repo",
      defaultBranch: "main",
      visibility: "private",
      url: "https://github.com/octo/repo",
    });
    expect(createUserRepository).toHaveBeenCalledWith({
      name: "repo",
      private: true,
      description: "typed repo",
      visibility: "private",
    }, expect.anything());
    expect(getRepository).toHaveBeenCalledWith("octo", "repo", expect.anything());
  });

  it("uses the fixed organization repository path when owner differs from current user", async () => {
    const createOrganizationRepository = jest.fn<GitHubApiClient["createOrganizationRepository"]>(async () =>
      repositoryRecord({ owner: { login: "octo-org" }, full_name: "octo-org/repo" }),
    );
    const createUserRepository = jest.fn<GitHubApiClient["createUserRepository"]>();
    const api = client({
      getCurrentUser: jest.fn(async () => ({ login: "octo" })),
      createOrganizationRepository,
      createUserRepository,
    });
    const service = new GitHubService(api);

    const result = await service.createRepository({
      workspaceId: "repo",
      owner: "octo-org",
      name: "repo",
      visibility: "public",
    });

    expect(result).toMatchObject({ status: "completed", owner: "octo-org", visibility: "private" });
    expect(createUserRepository).not.toHaveBeenCalled();
    expect(createOrganizationRepository).toHaveBeenCalledWith(
      "octo-org",
      expect.objectContaining({ name: "repo", private: false, visibility: "public" }),
      expect.anything(),
    );
  });
});

describe("GitHubService pull request creation", () => {
  it("reconciles ambiguous PR creation by exact head/base query", async () => {
    const createPullRequest = jest.fn<GitHubApiClient["createPullRequest"]>(async () => {
      throw ambiguousError();
    });
    const findPullRequests = jest.fn<GitHubApiClient["findPullRequests"]>(async () => [pullRequestRecord()]);
    const api = client({ createPullRequest, findPullRequests });
    const service = new GitHubService(api);

    const result = await service.createPullRequest({
      workspaceId: "repo",
      owner: "octo",
      repository: "repo",
      title: "Typed PR",
      head: "octo:feature/task5",
      base: "main",
      body: "body",
      draft: false,
    });

    expect(result).toMatchObject({ status: "completed", number: 7, headSha, baseSha });
    expect(findPullRequests).toHaveBeenCalledWith(
      "octo",
      "repo",
      "octo:feature/task5",
      "main",
      expect.anything(),
    );
  });

  it("does not reconcile deterministic validation failures", async () => {
    const createPullRequest = jest.fn<GitHubApiClient["createPullRequest"]>(async () => {
      throw new AppError("INVALID_ARGUMENT", "GitHub rejected the request.");
    });
    const findPullRequests = jest.fn<GitHubApiClient["findPullRequests"]>();
    const service = new GitHubService(client({ createPullRequest, findPullRequests }));

    await expect(
      service.createPullRequest({
        workspaceId: "repo",
        owner: "octo",
        repository: "repo",
        title: "Typed PR",
        head: "feature/task5",
        base: "main",
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(findPullRequests).not.toHaveBeenCalled();
  });
});

describe("GitHubService pull request close", () => {
  it("re-reads PR head before close and returns the closed typed PR", async () => {
    const closePullRequest = jest.fn<GitHubApiClient["closePullRequest"]>(async () =>
      pullRequestRecord({ state: "closed" }),
    );
    const service = new GitHubService(client({ closePullRequest }));

    await expect(service.closePullRequest({
      workspaceId: "repo",
      owner: "octo",
      repository: "repo",
      pullNumber: 7,
      expectedPullRequestHeadSha: headSha,
    })).resolves.toMatchObject({
      status: "completed",
      number: 7,
      state: "closed",
      headSha,
      merged: false,
    });
    expect(closePullRequest).toHaveBeenCalledWith("octo", "repo", 7, expect.anything());
  });

  it("is idempotent when the same unmerged PR is already closed", async () => {
    const closePullRequest = jest.fn<GitHubApiClient["closePullRequest"]>();
    const service = new GitHubService(client({
      getPullRequest: jest.fn(async () => pullRequestRecord({ state: "closed" })),
      closePullRequest,
    }));

    await expect(service.closePullRequest({
      workspaceId: "repo",
      owner: "octo",
      repository: "repo",
      pullNumber: 7,
      expectedPullRequestHeadSha: headSha,
    })).resolves.toMatchObject({ status: "completed", state: "closed", merged: false });
    expect(closePullRequest).not.toHaveBeenCalled();
  });

  it("fails before close when the PR head changed or the PR is already merged", async () => {
    const closePullRequest = jest.fn<GitHubApiClient["closePullRequest"]>();
    const changed = new GitHubService(client({
      getPullRequest: jest.fn(async () => pullRequestRecord({ head: { sha: "d".repeat(40) } })),
      closePullRequest,
    }));
    await expect(changed.closePullRequest({
      workspaceId: "repo", owner: "octo", repository: "repo", pullNumber: 7,
      expectedPullRequestHeadSha: headSha,
    })).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });

    const merged = new GitHubService(client({
      getPullRequest: jest.fn(async () => pullRequestRecord({ state: "closed", merged: true, merge_commit_sha: mergeSha })),
      closePullRequest,
    }));
    await expect(merged.closePullRequest({
      workspaceId: "repo", owner: "octo", repository: "repo", pullNumber: 7,
      expectedPullRequestHeadSha: headSha,
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(closePullRequest).not.toHaveBeenCalled();
  });

  it("reconciles an ambiguous close only when the same head is observed closed and unmerged", async () => {
    const getPullRequest = jest
      .fn<GitHubApiClient["getPullRequest"]>()
      .mockResolvedValueOnce(pullRequestRecord())
      .mockResolvedValueOnce(pullRequestRecord({ state: "closed" }));
    const closePullRequest = jest.fn<GitHubApiClient["closePullRequest"]>(async () => {
      throw ambiguousError();
    });
    const service = new GitHubService(client({ getPullRequest, closePullRequest }));

    await expect(service.closePullRequest({
      workspaceId: "repo", owner: "octo", repository: "repo", pullNumber: 7,
      expectedPullRequestHeadSha: headSha,
    })).resolves.toMatchObject({ status: "completed", state: "closed", headSha, merged: false });
    expect(getPullRequest).toHaveBeenCalledTimes(2);
  });
});

describe("GitHubService ready for review", () => {
  const input = { workspaceId: "repo", owner: "octo", repository: "repo", pullNumber: 7,
    expectedPullRequestHeadSha: headSha };

  it("validates SHA, marks a draft ready and reads the resulting state", async () => {
    const getPullRequest = jest.fn<GitHubApiClient["getPullRequest"]>()
      .mockResolvedValueOnce(pullRequestRecord())
      .mockResolvedValueOnce(pullRequestRecord({ draft: false }));
    const markPullRequestReadyForReview = jest.fn<GitHubApiClient["markPullRequestReadyForReview"]>(async () => undefined);
    const service = new GitHubService(client({ getPullRequest, markPullRequestReadyForReview }));
    await expect(service.markPullRequestReady(input)).resolves.toEqual({
      status: "completed", number: 7, headSha, ready: true,
    });
    expect(markPullRequestReadyForReview).toHaveBeenCalledWith("PR_kwTyped7", 7, expect.anything());
    expect(getPullRequest).toHaveBeenCalledTimes(2);
  });

  it("is idempotent when already ready at the same head", async () => {
    const markPullRequestReadyForReview = jest.fn<GitHubApiClient["markPullRequestReadyForReview"]>();
    const service = new GitHubService(client({
      getPullRequest: jest.fn(async () => pullRequestRecord({ draft: false })),
      markPullRequestReadyForReview,
    }));
    await expect(service.markPullRequestReady(input)).resolves.toMatchObject({ ready: true, headSha });
    expect(markPullRequestReadyForReview).not.toHaveBeenCalled();
  });

  it("fails closed on head mismatch, closed or merged PR", async () => {
    const markPullRequestReadyForReview = jest.fn<GitHubApiClient["markPullRequestReadyForReview"]>();
    for (const [overrides, code] of [
      [{ head: { sha: "d".repeat(40) } }, "GIT_HEAD_MISMATCH"],
      [{ state: "closed" }, "INVALID_ARGUMENT"],
      [{ state: "closed", merged: true }, "INVALID_ARGUMENT"],
    ] as const) {
      const service = new GitHubService(client({
        getPullRequest: jest.fn(async () => pullRequestRecord(overrides)),
        markPullRequestReadyForReview,
      }));
      await expect(service.markPullRequestReady(input)).rejects.toMatchObject({ code });
    }
    expect(markPullRequestReadyForReview).not.toHaveBeenCalled();
  });

  it("reconciles ambiguous transport outcome without repeating mutation", async () => {
    const getPullRequest = jest.fn<GitHubApiClient["getPullRequest"]>()
      .mockResolvedValueOnce(pullRequestRecord())
      .mockResolvedValueOnce(pullRequestRecord({ draft: false }));
    const markPullRequestReadyForReview = jest.fn<GitHubApiClient["markPullRequestReadyForReview"]>(async () => {
      throw ambiguousError();
    });
    const service = new GitHubService(client({ getPullRequest, markPullRequestReadyForReview }));
    await expect(service.markPullRequestReady(input)).resolves.toMatchObject({ ready: true });
    expect(markPullRequestReadyForReview).toHaveBeenCalledTimes(1);
  });

  it("fails reconciliation when still draft or expected head changes", async () => {
    for (const [after, code] of [
      [pullRequestRecord(), "SOURCE_CONTROL_RECONCILIATION_REQUIRED"],
      [pullRequestRecord({ draft: false, head: { sha: "d".repeat(40) } }), "GIT_HEAD_MISMATCH"],
    ] as const) {
      const getPullRequest = jest.fn<GitHubApiClient["getPullRequest"]>()
        .mockResolvedValueOnce(pullRequestRecord()).mockResolvedValueOnce(after);
      const service = new GitHubService(client({ getPullRequest, markPullRequestReadyForReview: jest.fn(async () => undefined) }));
      await expect(service.markPullRequestReady(input)).rejects.toMatchObject({ code });
    }
  });
});

describe("GitHubService pull request merge", () => {
  it("rejects merge commits before contacting GitHub", async () => {
    const api = client();
    const service = new GitHubService(api);
    await expect(service.mergePullRequest({
      workspaceId: "repo", owner: "octo", repository: "repo", pullNumber: 7,
      expectedPullRequestHeadSha: headSha, mergeMethod: "merge" as never,
    })).rejects.toThrow();
    expect(api.getPullRequest).not.toHaveBeenCalled();
    expect(api.mergePullRequest).not.toHaveBeenCalled();
  });
  it.each(["squash", "rebase"] as const)("re-reads PR head before %s and sends exact expected sha + merge_method", async (mergeMethod) => {
    const mergePullRequest = jest.fn<GitHubApiClient["mergePullRequest"]>(async () => ({ sha: mergeSha, merged: true, message: "merged" }));
    const api = client({ mergePullRequest });
    const service = new GitHubService(api);

    const result = await service.mergePullRequest({
      workspaceId: "repo",
      owner: "octo",
      repository: "repo",
      pullNumber: 7,
      expectedPullRequestHeadSha: headSha,
      mergeMethod,
    });

    expect(result).toEqual({ status: "completed", number: 7, merged: true, mergeSha });
    expect(mergePullRequest).toHaveBeenCalledWith(
      "octo",
      "repo",
      7,
      { sha: headSha, merge_method: mergeMethod },
      expect.anything(),
    );
  });

  it.each(["squash", "rebase"] as const)("fails before %s when the PR head changed", async (mergeMethod) => {
    const mergePullRequest = jest.fn<GitHubApiClient["mergePullRequest"]>();
    const api = client({
      getPullRequest: jest.fn(async () =>
        pullRequestRecord({ head: { sha: "d".repeat(40) } }),
      ),
      mergePullRequest,
    });
    const service = new GitHubService(api);

    await expect(
      service.mergePullRequest({
        workspaceId: "repo",
        owner: "octo",
        repository: "repo",
        pullNumber: 7,
        expectedPullRequestHeadSha: headSha,
        mergeMethod,
      }),
    ).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    expect(mergePullRequest).not.toHaveBeenCalled();
  });

  it.each(["squash", "rebase"] as const)("reconciles ambiguous %s by re-reading merged PR state and merge SHA", async (mergeMethod) => {
    const getPullRequest = jest
      .fn<GitHubApiClient["getPullRequest"]>()
      .mockResolvedValueOnce(pullRequestRecord())
      .mockResolvedValueOnce(
        pullRequestRecord({
          state: "closed",
          merged: true,
          merge_commit_sha: mergeSha,
        }),
      );
    const mergePullRequest = jest.fn<GitHubApiClient["mergePullRequest"]>(async () => {
      throw ambiguousError();
    });
    const service = new GitHubService(client({ getPullRequest, mergePullRequest }));

    await expect(
      service.mergePullRequest({
        workspaceId: "repo",
        owner: "octo",
        repository: "repo",
        pullNumber: 7,
        expectedPullRequestHeadSha: headSha,
        mergeMethod,
      }),
    ).resolves.toEqual({ status: "completed", number: 7, merged: true, mergeSha });
    expect(getPullRequest).toHaveBeenCalledTimes(2);
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
  });

  it("does not retry an ambiguous rebase when the PR is still open", async () => {
    const getPullRequest = jest.fn<GitHubApiClient["getPullRequest"]>()
      .mockResolvedValue(pullRequestRecord());
    const mergePullRequest = jest.fn<GitHubApiClient["mergePullRequest"]>(async () => {
      throw ambiguousError();
    });
    const service = new GitHubService(client({ getPullRequest, mergePullRequest }));
    await expect(service.mergePullRequest({
      workspaceId: "repo", owner: "octo", repository: "repo", pullNumber: 7,
      expectedPullRequestHeadSha: headSha, mergeMethod: "rebase",
    })).rejects.toMatchObject({ code: "SOURCE_CONTROL_RECONCILIATION_REQUIRED" });
    expect(getPullRequest).toHaveBeenCalledTimes(2);
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
  });
});
