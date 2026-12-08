import {
  AppError,
  githubCreatePullRequestInputSchema,
  githubCreatePullRequestResultSchema,
  githubClosePullRequestInputSchema,
  githubClosePullRequestResultSchema,
  githubCreateRepositoryInputSchema,
  githubCreateRepositoryResultSchema,
  githubCommitChecksResultSchema,
  githubGetCommitChecksInputSchema,
  githubMaterializeActionsArtifactInputSchema,
  githubMaterializeActionsArtifactResultSchema,
  githubGetPullRequestInputSchema,
  githubGetRepositoryInputSchema,
  githubMarkPullRequestReadyInputSchema,
  githubMarkPullRequestReadyResultSchema,
  githubMergePullRequestInputSchema,
  githubMergePullRequestResultSchema,
  githubPullRequestResultSchema,
  githubPullRequestOverviewSchema,
  githubPullRequestMergeReadinessSchema,
  type GitHubPullRequestMergeReadiness,
  type GitHubPullRequestOverview,
  githubRepositoryResultSchema,
  type GitHubCreatePullRequestInput,
  type GitHubCreatePullRequestResult,
  type GitHubClosePullRequestInput,
  type GitHubClosePullRequestResult,
  type GitHubCreateRepositoryInput,
  type GitHubCreateRepositoryResult,
  type GitHubCommitChecksResult,
  type GitHubExecutor,
  type GitHubGetCommitChecksInput,
  type GitHubMaterializeActionsArtifactInput,
  type GitHubMaterializeActionsArtifactResult,
  type GitHubGetPullRequestInput,
  type GitHubGetRepositoryInput,
  type GitHubIssueWriteInput,
  type GitHubIssueWriteResult,
  type GitHubReadInput,
  type GitHubReadResult,
  type GitHubMarkPullRequestReadyInput,
  type GitHubMarkPullRequestReadyResult,
  type GitHubMergePullRequestInput,
  type GitHubMergePullRequestResult,
  type GitHubPullRequestResult,
  type GitHubRepositoryResult,
  type OperationContext,
} from "@vs-code-gpt/shared";
import type {
  GitHubApiClient,
  GitHubCreatePullRequestRequest,
  GitHubCreateRepositoryRequest,
  GitHubMergePullRequestRequest,
} from "./github-http-client.js";
import { GitHubActionsArtifactIngestor } from "./github-actions-artifact-ingestor.js";
import { readGitHub, writeGitHubIssue } from "./github-read.js";

export class GitHubService implements GitHubExecutor {
  constructor(private readonly client: GitHubApiClient, private readonly artifactIngestor?: GitHubActionsArtifactIngestor) {}

  async materializeActionsArtifact(input: GitHubMaterializeActionsArtifactInput, workspaceRoot: string, context?: OperationContext): Promise<GitHubMaterializeActionsArtifactResult> {
    const parsed = githubMaterializeActionsArtifactInputSchema.parse(input);
    if (!this.artifactIngestor) throw new AppError("CAPABILITY_UNSUPPORTED", "Native GitHub Actions artifact materialization is not configured.");
    const result = await this.artifactIngestor.materialize(parsed, workspaceRoot, context);
    return githubMaterializeActionsArtifactResultSchema.parse(result);
  }

  async getRepository(
    input: GitHubGetRepositoryInput,
    context?: OperationContext,
  ): Promise<GitHubRepositoryResult> {
    const parsed = githubGetRepositoryInputSchema.parse(input);
    const operationContext = context ?? {};
    const raw = await this.client.getRepository(
      parsed.owner,
      parsed.repository,
      operationContext,
    );
    return mapRepository(raw);
  }

  async getCommitChecks(
    input: GitHubGetCommitChecksInput,
    context?: OperationContext,
  ): Promise<GitHubCommitChecksResult> {
    const parsed = githubGetCommitChecksInputSchema.parse(input);
    const raw = await this.client.getCommitCheckRuns(
      parsed.owner,
      parsed.repository,
      parsed.commitSha,
      context ?? {},
    );
    return mapCommitChecks(
      parsed.owner,
      parsed.repository,
      parsed.commitSha,
      raw,
    );
  }

  async createRepository(
    input: GitHubCreateRepositoryInput,
    context?: OperationContext,
  ): Promise<GitHubCreateRepositoryResult> {
    const parsed = githubCreateRepositoryInputSchema.parse(input);
    const operationContext = context ?? {};
    const currentUser = await this.client.getCurrentUser(operationContext);
    const currentLogin = readStringField(currentUser, "login");
    const request: GitHubCreateRepositoryRequest = {
      name: parsed.name,
      private: parsed.visibility === "private",
      visibility: parsed.visibility,
      ...(parsed.description === undefined ? {} : { description: parsed.description }),
    };

    try {
      const raw = sameName(currentLogin, parsed.owner)
        ? await this.client.createUserRepository(request, operationContext)
        : await this.client.createOrganizationRepository(
            parsed.owner,
            request,
            operationContext,
          );
      return mapCreatedRepository(raw);
    } catch (error) {
      if (!isAmbiguousMutation(error)) throw error;
      return this.reconcileRepositoryCreation(
        parsed.owner,
        parsed.name,
        parsed.visibility,
        operationContext,
      );
    }
  }

  githubRead(input: GitHubReadInput, context?: OperationContext): Promise<GitHubReadResult> {
    return readGitHub(this.client, input, context);
  }

  githubIssueWrite(input: GitHubIssueWriteInput, context?: OperationContext): Promise<GitHubIssueWriteResult> {
    return writeGitHubIssue(this.client, input, context);
  }

  async getPullRequest(
    input: GitHubGetPullRequestInput,
    context?: OperationContext,
  ): Promise<GitHubPullRequestResult> {
    const parsed = githubGetPullRequestInputSchema.parse(input);
    const operationContext = context ?? {};
    const raw = await this.client.getPullRequest(
      parsed.owner,
      parsed.repository,
      parsed.pullNumber,
      operationContext,
    );
    const pullRequest = mapPullRequest(raw);
    const [overview, mergeReadiness] = await Promise.all([
      this.readPullRequestOverview(parsed.owner, parsed.repository, raw, pullRequest, operationContext),
      this.readPullRequestMergeReadiness(parsed.owner, parsed.repository, raw, pullRequest, operationContext),
    ]);
    return { ...pullRequest, ...(overview ? { overview } : {}), mergeReadiness };
  }

  private async readPullRequestMergeReadiness(owner: string, repository: string, raw: unknown,
    pr: GitHubPullRequestResult, context: OperationContext): Promise<GitHubPullRequestMergeReadiness> {
    const result: GitHubPullRequestMergeReadiness = {
      status: pr.state === "closed" ? "closed" : "unknown",
      mergeable: null, blockers: [], limitations: [],
    };
    if (pr.state === "closed") return result;

    const record = readObject(raw);
    if (record.draft === true) result.blockers.push("draft");
    if (typeof record.mergeable === "boolean") result.mergeable = record.mergeable;
    const readState = () => this.client.getPullRequestMergeState?.(owner, repository, pr.number, context).catch(() => undefined);
    const mergeState = await readState();
    const changed: GitHubPullRequestMergeReadiness = {
      status: "unknown", mergeable: null, blockers: [], limitations: ["snapshot_changed"],
    };
    if (!mergeState || typeof mergeState !== "object" || Array.isArray(mergeState)) {
      result.limitations.push("comparison_unavailable", "github_state_unavailable");
    } else {
      const state = mergeState as Record<string, unknown>;
      const matchesPullRequest = (snapshot: Record<string, unknown>) =>
        snapshot.number === pr.number && snapshot.headRefOid === pr.headSha &&
        snapshot.baseRefOid === pr.baseSha && snapshot.state === "OPEN" && snapshot.isDraft === record.draft;
      if (!matchesPullRequest(state)) return changed;

      // baseRefOid can describe the PR's historical base rather than the current branch tip.
      const baseName = readObject(record.base).ref;
      const headName = readObject(record.head).ref;
      const baseTip = readRefTip(state.baseRef, baseName);
      const headTip = readRefTip(state.headRef, headName);
      if (headTip !== undefined && headTip !== pr.headSha) return changed;
      if (baseTip !== undefined && headTip === pr.headSha && this.client.readRepositoryResource) {
        const comparison = await this.client.readRepositoryResource(owner, repository,
          ["compare", `${baseTip}...${pr.headSha}`], { per_page: "1" }, context).catch(() => undefined);
        const compare = comparison && typeof comparison === "object" && !Array.isArray(comparison)
          ? comparison as Record<string, unknown> : {};
        const baseCommit = compare.base_commit as { sha?: unknown } | undefined;
        const observed = await readState();
        if (observed && typeof observed === "object" && !Array.isArray(observed)) {
          const current = observed as Record<string, unknown>;
          if (!matchesPullRequest(current) || readRefTip(current.baseRef, baseName) !== baseTip ||
              readRefTip(current.headRef, headName) !== headTip ||
              current.mergeable !== state.mergeable || current.mergeStateStatus !== state.mergeStateStatus ||
              current.reviewDecision !== state.reviewDecision) return changed;
          if (baseCommit?.sha === baseTip &&
              typeof compare.ahead_by === "number" && Number.isSafeInteger(compare.ahead_by) && compare.ahead_by >= 0 &&
              typeof compare.behind_by === "number" && Number.isSafeInteger(compare.behind_by) && compare.behind_by >= 0 &&
              !(state.mergeStateStatus === "BEHIND" && compare.behind_by === 0)) {
            result.comparisonBaseSha = baseTip;
            result.aheadBy = compare.ahead_by;
            result.behindBy = compare.behind_by;
          }
        }
      }
      if (result.comparisonBaseSha === undefined) result.limitations.push("comparison_unavailable");
      const parsedState = githubPullRequestMergeReadinessSchema.shape.githubState.safeParse(state.mergeStateStatus);
      const parsedReview = githubPullRequestMergeReadinessSchema.shape.reviewDecision.safeParse(state.reviewDecision);
      if (parsedState.success && parsedState.data !== undefined) result.githubState = parsedState.data;
      else result.limitations.push("github_state_unavailable");
      if (parsedReview.success && parsedReview.data !== undefined) result.reviewDecision = parsedReview.data;
      result.mergeable = state.mergeable === "MERGEABLE" ? true : state.mergeable === "CONFLICTING" ? false : null;
      if (result.githubState === "UNKNOWN" || result.mergeable === null) result.limitations.push("github_processing");
      if (result.githubState === "BEHIND") result.blockers.push("branch_out_of_date");
      if (result.githubState === "BLOCKED") result.blockers.push("github_reported_block");
      if (result.reviewDecision === "REVIEW_REQUIRED") result.blockers.push("review_required");
      if (result.reviewDecision === "CHANGES_REQUESTED") result.blockers.push("changes_requested");
      if (result.githubState === "DRAFT" && !result.blockers.includes("draft")) result.blockers.push("draft");
    }
    if (result.mergeable === false || result.githubState === "DIRTY") result.blockers.push("merge_conflict");
    result.status = result.blockers.length ? "blocked"
      : result.githubState === "CLEAN" && result.mergeable === true ? "no_known_blockers" : "unknown";
    return githubPullRequestMergeReadinessSchema.parse(result);
  }

  // What the pull request card in the chat shows. Best effort: the pull
  // request itself is the answer, the files and the CI only add to it.
  private async readPullRequestOverview(
    owner: string,
    repository: string,
    raw: unknown,
    pullRequest: GitHubPullRequestResult,
    context: OperationContext,
  ): Promise<GitHubPullRequestOverview | undefined> {
    const record = readObject(raw);
    const base = {
      headRef: readObject(record.head).ref,
      baseRef: readObject(record.base).ref,
      draft: record.draft === true,
      additions: record.additions,
      deletions: record.deletions,
      changedFiles: record.changed_files,
    };
    if (!githubPullRequestOverviewSchema.safeParse(base).success) return undefined;
    const [files, checks] = await Promise.all([
      this.client.readRepositoryResource
        ? this.client.readRepositoryResource(owner, repository, ["pulls", pullRequest.number, "files"], { per_page: "100" }, context)
          .then(mapPullRequestFiles, () => undefined)
        : Promise.resolve(undefined),
      this.client.getCommitCheckRuns(owner, repository, pullRequest.headSha, context)
        .then((runs) => summarizeChecks(mapCommitChecks(owner, repository, pullRequest.headSha, runs)), () => undefined),
    ]);
    const parsed = githubPullRequestOverviewSchema.safeParse({
      ...base,
      ...(files === undefined ? {} : { files }),
      ...(checks === undefined ? {} : { checks }),
    });
    return parsed.success ? parsed.data : githubPullRequestOverviewSchema.parse(base);
  }

  async createPullRequest(
    input: GitHubCreatePullRequestInput,
    context?: OperationContext,
  ): Promise<GitHubCreatePullRequestResult> {
    const parsed = githubCreatePullRequestInputSchema.parse(input);
    const operationContext = context ?? {};
    const request: GitHubCreatePullRequestRequest = {
      title: parsed.title,
      head: parsed.head,
      base: parsed.base,
      ...(parsed.body === undefined ? {} : { body: parsed.body }),
      draft: parsed.draft,
    };
    try {
      const raw = await this.client.createPullRequest(
        parsed.owner,
        parsed.repository,
        request,
        operationContext,
      );
      return mapCreatedPullRequest(raw);
    } catch (error) {
      if (!isAmbiguousMutation(error)) throw error;
      return this.reconcilePullRequestCreation(
        parsed.owner,
        parsed.repository,
        parsed.head,
        parsed.base,
        operationContext,
      );
    }
  }

  async closePullRequest(
    input: GitHubClosePullRequestInput,
    context?: OperationContext,
  ): Promise<GitHubClosePullRequestResult> {
    const parsed = githubClosePullRequestInputSchema.parse(input);
    const operationContext = context ?? {};
    const beforeRaw = await this.client.getPullRequest(
      parsed.owner,
      parsed.repository,
      parsed.pullNumber,
      operationContext,
    );
    const before = mapPullRequest(beforeRaw);
    if (before.headSha !== parsed.expectedPullRequestHeadSha) {
      throw new AppError("GIT_HEAD_MISMATCH", "GitHub pull-request head changed before close.");
    }
    if (before.merged) {
      throw new AppError("INVALID_ARGUMENT", "Merged pull requests cannot be closed as unmerged.");
    }
    if (before.state === "closed") {
      return parseCloseResult({ status: "completed", ...before });
    }
    try {
      const raw = await this.client.closePullRequest(
        parsed.owner,
        parsed.repository,
        parsed.pullNumber,
        operationContext,
      );
      return mapClosedPullRequest(raw);
    } catch (error) {
      if (!isAmbiguousMutation(error)) throw error;
      return this.reconcileClose(
        parsed.owner,
        parsed.repository,
        parsed.pullNumber,
        parsed.expectedPullRequestHeadSha,
        operationContext,
      );
    }
  }

  async markPullRequestReady(
    input: GitHubMarkPullRequestReadyInput,
    context?: OperationContext,
  ): Promise<GitHubMarkPullRequestReadyResult> {
    const parsed = githubMarkPullRequestReadyInputSchema.parse(input);
    const activeContext = context ?? {};
    const beforeRaw = await this.client.getPullRequest(parsed.owner, parsed.repository,
      parsed.pullNumber, activeContext);
    const before = mapPullRequest(beforeRaw);
    if (before.headSha !== parsed.expectedPullRequestHeadSha) {
      throw new AppError("GIT_HEAD_MISMATCH", "GitHub pull-request head changed before ready-for-review.");
    }
    if (before.state !== "open" || before.merged) {
      throw new AppError("INVALID_ARGUMENT", "Only open unmerged pull requests can become ready for review.");
    }
    if (beforeRaw.draft === false) {
      return githubMarkPullRequestReadyResultSchema.parse({
        status: "completed", number: before.number, headSha: before.headSha, ready: true,
      });
    }
    const nodeId = beforeRaw.node_id;
    if (beforeRaw.draft !== true || typeof nodeId !== "string" ||
        !/^[A-Za-z0-9_=-]{1,255}$/u.test(nodeId)) {
      throw invalidGitHubResponse();
    }
    try {
      await this.client.markPullRequestReadyForReview(nodeId, parsed.pullNumber, activeContext);
    } catch (error) {
      if (!isAmbiguousMutation(error)) throw error;
    }
    return this.reconcileReadyForReview(parsed.owner, parsed.repository, parsed.pullNumber,
      parsed.expectedPullRequestHeadSha, activeContext);
  }

  private async reconcileReadyForReview(
    owner: string, repository: string, pullNumber: number,
    expectedHeadSha: string, context: OperationContext,
  ): Promise<GitHubMarkPullRequestReadyResult> {
    let raw;
    try {
      raw = await this.client.getPullRequest(owner, repository, pullNumber, context);
    } catch {
      throw reconciliationRequired();
    }
    const result = mapPullRequest(raw);
    if (result.headSha !== expectedHeadSha) {
      throw new AppError("GIT_HEAD_MISMATCH", "GitHub pull-request head changed during ready-for-review.");
    }
    if (result.state !== "open" || result.merged || raw.draft !== false) {
      throw reconciliationRequired();
    }
    return githubMarkPullRequestReadyResultSchema.parse({
      status: "completed", number: pullNumber, headSha: result.headSha, ready: true,
    });
  }

  async mergePullRequest(
    input: GitHubMergePullRequestInput,
    context?: OperationContext,
  ): Promise<GitHubMergePullRequestResult> {
    const parsed = githubMergePullRequestInputSchema.parse(input);
    const operationContext = context ?? {};
    const beforeRaw = await this.client.getPullRequest(
      parsed.owner,
      parsed.repository,
      parsed.pullNumber,
      operationContext,
    );
    const before = mapPullRequest(beforeRaw);
    if (before.headSha !== parsed.expectedPullRequestHeadSha) {
      throw new AppError(
        "GIT_HEAD_MISMATCH",
        "GitHub pull-request head changed before merge.",
      );
    }
    const request: GitHubMergePullRequestRequest = {
      sha: parsed.expectedPullRequestHeadSha,
      merge_method: parsed.mergeMethod,
    };
    try {
      const raw = await this.client.mergePullRequest(
        parsed.owner,
        parsed.repository,
        parsed.pullNumber,
        request,
        operationContext,
      );
      return mapMergeResult(parsed.pullNumber, raw);
    } catch (error) {
      if (!isAmbiguousMutation(error)) throw error;
      return this.reconcileMerge(
        parsed.owner,
        parsed.repository,
        parsed.pullNumber,
        operationContext,
      );
    }
  }

  private async reconcileRepositoryCreation(
    owner: string,
    repository: string,
    visibility: "private" | "public" | "internal",
    context: OperationContext,
  ): Promise<GitHubCreateRepositoryResult> {
    try {
      const raw = await this.client.getRepository(owner, repository, context);
      const mapped = mapRepository(raw);
      if (mapped.visibility !== visibility) throw reconciliationRequired();
      return parseCreateRepositoryResult({ status: "completed", ...mapped });
    } catch (error) {
      if (error instanceof AppError && error.code === "SOURCE_CONTROL_RECONCILIATION_REQUIRED") {
        throw error;
      }
      throw reconciliationRequired();
    }
  }

  private async reconcilePullRequestCreation(
    owner: string,
    repository: string,
    head: string,
    base: string,
    context: OperationContext,
  ): Promise<GitHubCreatePullRequestResult> {
    let matches: unknown[];
    try {
      matches = await this.client.findPullRequests(
        owner,
        repository,
        head,
        base,
        context,
      );
    } catch {
      throw reconciliationRequired();
    }
    if (matches.length !== 1) throw reconciliationRequired();
    return mapCreatedPullRequest(matches[0]);
  }

  private async reconcileClose(
    owner: string,
    repository: string,
    pullNumber: number,
    expectedHeadSha: string,
    context: OperationContext,
  ): Promise<GitHubClosePullRequestResult> {
    let raw: unknown;
    try {
      raw = await this.client.getPullRequest(owner, repository, pullNumber, context);
    } catch {
      throw reconciliationRequired();
    }
    const mapped = mapPullRequest(raw);
    if (mapped.headSha !== expectedHeadSha || mapped.state !== "closed" || mapped.merged) {
      throw reconciliationRequired();
    }
    return parseCloseResult({ status: "completed", ...mapped });
  }

  private async reconcileMerge(
    owner: string,
    repository: string,
    pullNumber: number,
    context: OperationContext,
  ): Promise<GitHubMergePullRequestResult> {
    let raw: unknown;
    try {
      raw = await this.client.getPullRequest(owner, repository, pullNumber, context);
    } catch {
      throw reconciliationRequired();
    }
    const record = readObject(raw);
    if (record.merged !== true) throw reconciliationRequired();
    const mergeSha = record.merge_commit_sha;
    if (typeof mergeSha !== "string") throw reconciliationRequired();
    return parseMergeResult({
      status: "completed",
      number: pullNumber,
      merged: true,
      mergeSha,
    });
  }
}

function mapRepository(raw: unknown): GitHubRepositoryResult {
  const record = readObject(raw);
  const owner = readObject(record.owner);
  const candidate = {
    owner: readStringField(owner, "login"),
    name: readStringField(record, "name"),
    fullName: readStringField(record, "full_name"),
    defaultBranch: readStringField(record, "default_branch"),
    visibility: readStringField(record, "visibility"),
    url: readStringField(record, "html_url"),
    ...(typeof record.allow_squash_merge === "boolean" && typeof record.allow_rebase_merge === "boolean" && typeof record.allow_merge_commit === "boolean"
      ? { mergeMethods: { squash: record.allow_squash_merge, rebase: record.allow_rebase_merge, merge: record.allow_merge_commit } } : {}),
  };
  const parsed = githubRepositoryResultSchema.safeParse(candidate);
  if (!parsed.success) throw invalidGitHubResponse();
  return parsed.data;
}

function mapPullRequestFiles(raw: unknown): GitHubPullRequestOverview["files"] {
  if (!Array.isArray(raw)) return undefined;
  return raw.slice(0, 100).map((entry) => {
    const file = readObject(entry);
    return { path: file.filename, status: file.status, additions: file.additions, deletions: file.deletions };
  }) as GitHubPullRequestOverview["files"];
}

function summarizeChecks(result: GitHubCommitChecksResult): GitHubPullRequestOverview["checks"] {
  const skipped = result.checks.filter((check) => check.status === "completed" &&
    (check.conclusion === "skipped" || check.conclusion === "neutral"));
  const failing = result.checks.filter((check) => check.status === "completed" && check.conclusion !== null &&
    !["success", "skipped", "neutral"].includes(check.conclusion));
  return {
    pending: result.pendingCount,
    passed: result.checks.filter((check) => check.status === "completed" && check.conclusion === "success").length,
    failed: failing.length,
    skipped: skipped.length,
    failing: failing.slice(0, 20).map((check) => check.name),
  };
}

function mapCommitChecks(
  owner: string,
  repository: string,
  commitSha: string,
  raw: unknown,
): GitHubCommitChecksResult {
  const record = readObject(raw);
  const totalCount = record.total_count;
  const rawChecks = record.check_runs;
  if (
    !Number.isSafeInteger(totalCount) ||
    Number(totalCount) < 0 ||
    !Array.isArray(rawChecks)
  ) {
    throw invalidGitHubResponse();
  }

  const checks = rawChecks.slice(0, 100).map((candidate) => {
    const check = readObject(candidate);
    const status = normalizeCheckStatus(check.status);
    const conclusion = normalizeCheckConclusion(check.conclusion);
    const mapped = {
      id: check.id,
      name: check.name,
      status,
      conclusion,
      detailsUrl: nullableUrl(check.details_url),
      startedAt: nullableIsoDate(check.started_at),
      completedAt: nullableIsoDate(check.completed_at),
    };
    return mapped;
  });

  let pendingCount = 0;
  let successfulCount = 0;
  let failingCount = 0;
  for (const check of checks) {
    if (check.status !== "completed") {
      pendingCount += 1;
    } else if (
      check.conclusion === "success" ||
      check.conclusion === "neutral" ||
      check.conclusion === "skipped"
    ) {
      successfulCount += 1;
    } else {
      failingCount += 1;
    }
  }

  const truncated = Number(totalCount) > checks.length;
  const allCompleted =
    Number(totalCount) > 0 && !truncated && pendingCount === 0;
  return githubCommitChecksResultSchema.parse({
    owner,
    repository,
    commitSha,
    totalCount: Number(totalCount),
    returnedCount: checks.length,
    pendingCount,
    successfulCount,
    failingCount,
    truncated,
    allCompleted,
    passed: allCompleted && failingCount === 0,
    checks,
  });
}

function normalizeCheckStatus(value: unknown):
  | "queued"
  | "in_progress"
  | "completed"
  | "unknown" {
  return value === "queued" ||
    value === "in_progress" ||
    value === "completed"
    ? value
    : "unknown";
}

function normalizeCheckConclusion(value: unknown):
  | "success"
  | "failure"
  | "neutral"
  | "cancelled"
  | "skipped"
  | "timed_out"
  | "action_required"
  | "stale"
  | "startup_failure"
  | "unknown"
  | null {
  if (value === null || value === undefined) return null;
  return value === "success" ||
    value === "failure" ||
    value === "neutral" ||
    value === "cancelled" ||
    value === "skipped" ||
    value === "timed_out" ||
    value === "action_required" ||
    value === "stale" ||
    value === "startup_failure"
    ? value
    : "unknown";
}

function nullableUrl(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw invalidGitHubResponse();
  try {
    return new URL(value).toString();
  } catch {
    throw invalidGitHubResponse();
  }
}

function nullableIsoDate(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw invalidGitHubResponse();
  }
  return new Date(value).toISOString();
}

function mapCreatedRepository(raw: unknown): GitHubCreateRepositoryResult {
  return parseCreateRepositoryResult({ status: "completed", ...mapRepository(raw) });
}

function parseCreateRepositoryResult(value: unknown): GitHubCreateRepositoryResult {
  const parsed = githubCreateRepositoryResultSchema.safeParse(value);
  if (!parsed.success) throw invalidGitHubResponse();
  return parsed.data;
}

function mapPullRequest(raw: unknown): GitHubPullRequestResult {
  const record = readObject(raw);
  const head = readObject(record.head);
  const base = readObject(record.base);
  const candidate = {
    number: record.number,
    state: record.state,
    title: record.title,
    url: record.html_url,
    headSha: head.sha,
    baseSha: base.sha,
    merged: record.merged,
  };
  const parsed = githubPullRequestResultSchema.safeParse(candidate);
  if (!parsed.success) throw invalidGitHubResponse();
  return parsed.data;
}

function mapCreatedPullRequest(raw: unknown): GitHubCreatePullRequestResult {
  const parsed = githubCreatePullRequestResultSchema.safeParse({
    status: "completed",
    ...mapPullRequest(raw),
  });
  if (!parsed.success) throw invalidGitHubResponse();
  return parsed.data;
}

function mapClosedPullRequest(raw: unknown): GitHubClosePullRequestResult {
  return parseCloseResult({ status: "completed", ...mapPullRequest(raw) });
}

function parseCloseResult(value: unknown): GitHubClosePullRequestResult {
  const parsed = githubClosePullRequestResultSchema.safeParse(value);
  if (!parsed.success) throw invalidGitHubResponse();
  return parsed.data;
}

function mapMergeResult(
  pullNumber: number,
  raw: unknown,
): GitHubMergePullRequestResult {
  const record = readObject(raw);
  return parseMergeResult({
    status: "completed",
    number: pullNumber,
    merged: record.merged,
    mergeSha: record.sha,
  });
}

function parseMergeResult(value: unknown): GitHubMergePullRequestResult {
  const parsed = githubMergePullRequestResultSchema.safeParse(value);
  if (!parsed.success) throw invalidGitHubResponse();
  return parsed.data;
}

function readRefTip(value: unknown, expectedName: unknown): string | undefined {
  if (typeof expectedName !== "string" || !value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const ref = value as Record<string, unknown>;
  if (ref.name !== expectedName || !ref.target || typeof ref.target !== "object" || Array.isArray(ref.target)) return undefined;
  const oid = (ref.target as Record<string, unknown>).oid;
  return typeof oid === "string" && /^[a-f0-9]{40}$/i.test(oid) ? oid : undefined;
}

function readObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidGitHubResponse();
  }
  return value as Record<string, unknown>;
}

function readStringField(record: unknown, field: string): string {
  const value = readObject(record)[field];
  if (typeof value !== "string") throw invalidGitHubResponse();
  return value;
}

function sameName(left: string, right: string): boolean {
  return left.toLocaleLowerCase("en-US") === right.toLocaleLowerCase("en-US");
}

function isAmbiguousMutation(error: unknown): boolean {
  return error instanceof AppError && error.details?.outcome === "unknown";
}

function reconciliationRequired(): AppError {
  return new AppError(
    "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
    "GitHub mutation outcome requires reconciliation.",
  );
}

function invalidGitHubResponse(): AppError {
  return new AppError("INTERNAL_ERROR", "GitHub returned an invalid response.");
}
