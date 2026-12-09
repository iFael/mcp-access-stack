import { lstat, mkdir, open, opendir, realpath, rm, rmdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import path from "node:path";
import {
  AppError,
  assertTypedGitBranchMutationAllowed,
  assertSourceControlCapability,
  gitPathSchema,
  gitCommitInputSchema,
  gitCreateBranchInputSchema,
  gitDeleteBranchInputSchema,
  type GitDeleteBranchInput,
  type GitDeleteBranchResult,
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
  type GitCommitInput,
  type GitCommitResult,
  type GitCreateBranchInput,
  type GitCreateBranchResult,
  type GitCreateWorktreeInput,
  type GitCreateWorktreeResult,
  type GitRemoveWorktreeInput,
  type GitRemoveWorktreeResult,
  type GitDetachWorktreeInput,
  type GitDetachWorktreeResult,
  type GitStashPathsInput,
  type GitStashPathsResult,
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
  type OperationContext,
} from "@vs-code-gpt/shared";
import { authorizeGitMutationPath, authorizeGitOperationalRoot } from "../git/operational-root.js";
import { FileService } from "../filesystem/service.js";
import { isContained, PathSecurity } from "../path-security.js";
import type { ResolvedWorkspace } from "../internal-types.js";
import { WorkspaceRegistry } from "../workspace-registry.js";
import { GitHubHttpClient, parseGitHubRepositoryOrigin, type GitHubBranchProtection } from "./github-http-client.js";
import { GhCliUserCredentialProvider } from "./gh-cli-user-credential-provider.js";
import {
  HardenedGitProcessRunner,
  safeGitDiagnostic,
  type GitProcessExecutor,
} from "./git-process-runner.js";

interface MutationRepositoryContext {
  workspace: ResolvedWorkspace;
  security: PathSecurity;
  logicalRoot: string;
  repositoryRoot: string;
}

type BranchProtectionReader = (owner: string, repository: string, branch: string,
  context?: OperationContext) => Promise<GitHubBranchProtection>;

export class GitRepositoryService implements GitRepositoryExecutor {
  constructor(
    private readonly registry: WorkspaceRegistry,
    private readonly runner: GitProcessExecutor,
    private readonly branchProtectionReader?: BranchProtectionReader,
  ) {}

  static async create(registry: WorkspaceRegistry, reader?: BranchProtectionReader): Promise<GitRepositoryService> {
    let client: Promise<GitHubHttpClient> | undefined;
    const read = reader ?? (async (owner, repository, branch, context) => {
      client ??= GhCliUserCredentialProvider.create().then(credentialProvider => new GitHubHttpClient({ credentialProvider }));
      return (await client).getBranchProtection(owner, repository, branch, context);
    });
    return new GitRepositoryService(registry, await HardenedGitProcessRunner.create(), read);
  }

  private async assertRemoteBranchAllowed(repository: MutationRepositoryContext, remote: string,
    branch: string, signal?: AbortSignal): Promise<void> {
    if (!this.branchProtectionReader) return; // Injected test runners only.
    const cwd = repository.repositoryRoot;
    const urls = await this.runner.remoteUrls(cwd, remote, signal);
    const targets = [...urls.fetch, ...urls.push].map(parseGitHubRepositoryOrigin);
    const github = targets.find((target): target is string => target !== undefined);
    if (github === undefined) return; // Local or non-GitHub remotes use configured policy.
    if (targets.some(target => target?.toLowerCase() !== github.toLowerCase())) {
      throw new AppError("GIT_REMOTE_CHANGED", "GitHub remote protection target is ambiguous.");
    }
    const canonical = remote === "origin" ? github :
      (await this.runner.remoteUrls(cwd, "origin", signal)).fetch.map(parseGitHubRepositoryOrigin)[0];
    assertSourceControlCapability({
      policy: repository.workspace, capability: "github.repository.read", repository: github,
      ...(canonical === undefined ? {} : { canonicalRepository: canonical }), mutation: false,
    });
    const [owner, name] = github.split("/") as [string, string];
    const protection = await this.branchProtectionReader(owner, name, branch, { ...(signal ? { signal } : {}) });
    if (protection.protected) {
      throw new AppError("GIT_PROTECTED_BRANCH", "GitHub protects the target branch; direct typed mutation is not allowed.");
    }
    if (!protection.exists && await this.runner.remoteBranchSha(cwd, remote, branch, signal) !== undefined) {
      throw new AppError("GIT_REMOTE_CHANGED", "GitHub branch existence disagrees with the remote Git ref.");
    }
    const current = await this.runner.remoteUrls(cwd, remote, signal);
    if (JSON.stringify(current) !== JSON.stringify(urls)) {
      throw new AppError("GIT_REMOTE_CHANGED", "GitHub remote changed during branch protection verification.");
    }
  }

  async deleteBranch(input: GitDeleteBranchInput, context?: OperationContext): Promise<GitDeleteBranchResult> {
    const parsed = gitDeleteBranchInputSchema.parse(input);
    const repository = await this.resolveRepository(parsed.workspaceId, parsed.root ?? ".", context?.signal);
    const cwd = repository.repositoryRoot;
    const signal = context?.signal;
    assertTypedGitBranchMutationAllowed({ operation: "git_delete_branch", branch: parsed.branch,
      protectedBranches: repository.workspace.sourceControl?.protectedBranches });
    if (parsed.branch.toLowerCase() === parsed.baseBranch.toLowerCase()) {
      throw new AppError("GIT_PROTECTED_BRANCH", "Cannot delete the integration base branch.");
    }
    // Only the canonical origin can be mutated. Fetch and push must identify
    // the same single destination; never accept a caller-supplied refspec.
    const remote = parsed.scope === "remote";
    const origin = remote ? await this.runner.assertSingleOrigin(cwd, signal) : undefined;
    if (remote) await this.runner.assertRemoteDefaultBranchPreserved(cwd, parsed.branch, signal);
    const assertOrigin = async () => {
      if (remote && await this.runner.assertSingleOrigin(cwd, signal) !== origin) {
        throw new AppError("GIT_REMOTE_CHANGED", "Branch deletion origin changed.");
      }
    };
    const readRef = (branch: string) => remote
      ? this.runner.remoteBranchSha(cwd, "origin", branch, signal)
      : this.runner.branchSha(cwd, branch, signal);
    const complete = (alreadyAbsent: boolean): GitDeleteBranchResult => ({
      status: "completed", root: repository.logicalRoot, scope: parsed.scope,
      branch: parsed.branch, expectedBranchSha: parsed.expectedBranchSha,
      baseBranch: parsed.baseBranch, expectedBaseSha: parsed.expectedBaseSha, alreadyAbsent,
    });
    const assertBase = async () => {
      await assertOrigin();
      if (await readRef(parsed.baseBranch) !== parsed.expectedBaseSha) {
        throw new AppError(remote ? "GIT_REMOTE_CHANGED" : "GIT_HEAD_MISMATCH", "Integration base changed before branch deletion.");
      }
    };
    await this.runner.assertBranchNotCheckedOut(cwd, parsed.branch, signal);
    await assertBase();
    const actual = await readRef(parsed.branch);
    if (actual === undefined) return complete(true);
    if (actual !== parsed.expectedBranchSha) {
      throw new AppError(remote ? "GIT_REMOTE_CHANGED" : "GIT_HEAD_MISMATCH", "Branch SHA changed before deletion.");
    }
    // Local branches also respect configured protection and known GitHub
    // protection when a matching canonical origin is configured.
    if (remote || (await this.runner.remoteUrls(cwd, "origin", signal)).fetch.length > 0) {
      await this.assertRemoteBranchAllowed(repository, "origin", parsed.branch, signal);
    }
    if (remote) {
      for (const [branch, sha] of [[parsed.baseBranch, parsed.expectedBaseSha], [parsed.branch, parsed.expectedBranchSha]] as const) {
        if (await this.runner.fetchBranch(cwd, "origin", branch, signal) !== sha) {
          throw new AppError("GIT_REMOTE_CHANGED", "Fetched branch differs from its authorized SHA.");
        }
      }
    }
    if (!(await this.runner.branchIntegrated(cwd, parsed.expectedBranchSha, parsed.expectedBaseSha, signal))) {
      throw new AppError("GIT_BRANCH_CONFLICT", "Branch contains commits not integrated into the authorized base.");
    }
    await this.runner.assertBranchNotCheckedOut(cwd, parsed.branch, signal);
    if (remote) await this.runner.assertRemoteDefaultBranchPreserved(cwd, parsed.branch, signal);
    await assertBase();
    if (await readRef(parsed.branch) !== parsed.expectedBranchSha) {
      throw new AppError(remote ? "GIT_REMOTE_CHANGED" : "GIT_HEAD_MISMATCH", "Branch changed during deletion preflight.");
    }
    try {
      if (remote) await this.runner.deleteRemoteBranch(cwd, parsed.branch, parsed.expectedBranchSha, signal);
      else await this.runner.deleteLocalBranch(cwd, parsed.branch, parsed.expectedBranchSha, signal);
    } catch (error) {
      if (!isAmbiguousGitMutation(error)) throw error;
      // Never repeat the deletion after a lost response.
    }
    try {
      await assertBase();
      if (await readRef(parsed.branch) === undefined) return complete(false);
    } catch {
      // No fresh proof of absence: retain the receipt for reconciliation.
    }
    throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED", "Branch deletion outcome could not be verified. Reconcile the same operation; do not retry blindly.");
  }

  async createBranch(
    input: GitCreateBranchInput,
    context?: OperationContext,
  ): Promise<GitCreateBranchResult> {
    const parsed = gitCreateBranchInputSchema.parse(input);
    const repository = await this.resolveRepository(parsed.workspaceId, parsed.root ?? ".", context?.signal);
    const actualHead = await this.runner.headSha(repository.repositoryRoot, context?.signal);
    assertSha("GIT_HEAD_MISMATCH", parsed.expectedHeadSha, actualHead, "Git HEAD changed before branch creation.");
    if ((await this.runner.branchSha(repository.repositoryRoot, parsed.branch, context?.signal)) !== undefined) {
      throw new AppError("GIT_BRANCH_CONFLICT", "Git branch already exists.");
    }
    await this.runner.createBranch(
      repository.repositoryRoot,
      parsed.branch,
      parsed.expectedHeadSha,
      context?.signal,
    );
    const headSha = await this.runner.headSha(repository.repositoryRoot, context?.signal);
    assertSha("GIT_HEAD_MISMATCH", parsed.expectedHeadSha, headSha, "Git branch creation produced an unexpected HEAD.");
    return { root: repository.logicalRoot, branch: parsed.branch, headSha };
  }

  async createWorktree(
    input: GitCreateWorktreeInput,
    context?: OperationContext,
  ): Promise<GitCreateWorktreeResult> {
    const parsed = gitCreateWorktreeInputSchema.parse(input);
    const repository = await this.resolveRepository(parsed.workspaceId, parsed.root ?? ".", context?.signal);
    const sourceHead = await this.runner.headSha(repository.repositoryRoot, context?.signal);
    assertSha("GIT_HEAD_MISMATCH", parsed.expectedHeadSha, sourceHead, "Source checkout changed before creating a worktree.");
    if (await this.runner.currentBranch(repository.repositoryRoot, context?.signal) !== "main") {
      throw new AppError("GIT_BRANCH_CONFLICT", "Isolated main worktree requires the source checkout on main.");
    }

    const parentLogical = repository.logicalRoot === "." ? ".worktrees" : repository.logicalRoot + "/.worktrees";
    const parent = await repository.security.authorizeExisting(parentLogical, "directory", true);
    const expectedParent = path.join(repository.repositoryRoot, ".worktrees");
    if (!samePath(parent.canonicalPath, expectedParent) ||
        !isContained(repository.repositoryRoot, parent.canonicalPath)) {
      throw new AppError("PATH_OUTSIDE_WORKSPACE", "Worktree parent must be a real directory under the selected repository.");
    }
    const destination = path.join(parent.canonicalPath, parsed.destination.slice(".worktrees/".length));
    const assertAbsent = async () => {
      try {
        await lstat(destination);
        throw new AppError("GIT_BRANCH_CONFLICT", "Worktree destination already exists; preserving its contents.");
      } catch (error) {
        if (error instanceof AppError) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new AppError("INVALID_PATH", "Could not verify the worktree destination.");
        }
      }
    };
    await assertAbsent();

    // Fetch only the fixed origin/main ref; a dirty source index or worktree is never reset.
    const fetched = await this.runner.fetchBranch(repository.repositoryRoot, "origin", "main", context?.signal);
    if (fetched !== parsed.expectedRemoteSha) {
      throw new AppError("GIT_REMOTE_CHANGED", "Fetched origin/main differs from the authorized SHA.");
    }
    assertSha("GIT_HEAD_MISMATCH", parsed.expectedHeadSha,
      await this.runner.headSha(repository.repositoryRoot, context?.signal), "Source checkout changed during fetch.");
    await assertAbsent();
    try {
      await mkdir(destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new AppError("GIT_BRANCH_CONFLICT", "Worktree destination was created concurrently.");
      }
      throw error;
    }
    // On any uncertain Git failure, leave the reserved destination for reconciliation, never clean it.
    try {
      await this.runner.createDetachedWorktree(repository.repositoryRoot, destination, fetched, context?.signal);
      const actual = await realpath(destination);
      if (!samePath(actual, destination) ||
          !samePath(await this.runner.showTopLevel(actual, context?.signal), actual) ||
          await this.runner.headSha(actual, context?.signal) !== parsed.expectedRemoteSha ||
          await this.runner.currentBranch(actual, context?.signal) !== "HEAD" ||
          !(await this.runner.repositoryIsClean(actual, context?.signal)) ||
          await this.runner.headSha(repository.repositoryRoot, context?.signal) !== sourceHead) {
        throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED", "Isolated worktree requires Git state reconciliation.");
      }
    } catch {
      throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        "Worktree creation could not be verified; inspect the destination and Git metadata before retrying.");
    }
    return {
      root: repository.logicalRoot,
      destination: parsed.destination,
      previousHeadSha: sourceHead,
      headSha: fetched,
      detached: true,
      created: true,
    };
  }

  async removeWorktree(
    input: GitRemoveWorktreeInput,
    context?: OperationContext,
  ): Promise<GitRemoveWorktreeResult> {
    const parsed = gitRemoveWorktreeInputSchema.parse(input);
    const repository = await this.resolveRepository(parsed.workspaceId, parsed.root ?? ".", context?.signal);
    const sourceHead = await this.runner.headSha(repository.repositoryRoot, context?.signal);
    assertSha("GIT_HEAD_MISMATCH", parsed.expectedSourceHeadSha, sourceHead,
      "Source HEAD changed before worktree removal.");

    const missing = parsed.pruneMissingRegistration === true;
    const destination = missing
      ? await this.resolveMissingWorktree(repository, parsed.destination, parsed.expectedWorktreeHeadSha, context?.signal)
      : await this.resolveRegisteredWorktree(repository, parsed.destination, parsed.expectedWorktreeHeadSha, context?.signal);
    const registered = await this.runner.listWorktrees(repository.repositoryRoot, context?.signal);
    if (registered.some((entry) => !samePath(entry.path, destination) && isContained(destination, entry.path))) {
      throw new AppError("GIT_BRANCH_CONFLICT", "Cannot remove a checkout containing another registered worktree.");
    }
    if (!missing) {
      if (parsed.pruneIgnoredFiles || (parsed.pruneGeneratedArtifacts &&
          !(await this.runner.worktreeIsCompletelyClean(destination, context?.signal)))) {
        await this.pruneWorktreeArtifacts(repository, destination, parsed, context?.signal);
      }
      if (!(await this.runner.worktreeIsCompletelyClean(destination, context?.signal))) {
        throw new AppError("GIT_INDEX_CHANGED", "Worktree contains modified, untracked or ignored files; removal denied.");
      }
    } else {
      await this.resolveMissingWorktree(repository, parsed.destination, parsed.expectedWorktreeHeadSha, context?.signal);
    }
    assertSha("GIT_HEAD_MISMATCH", parsed.expectedSourceHeadSha,
      await this.runner.headSha(repository.repositoryRoot, context?.signal),
      "Source HEAD changed during removal preflight.");

    // Git performs its own non-forced cleanliness check. Failure after this point
    // may have altered metadata, so always require reconciliation before retrying.
    try {
      await this.runner.removeWorktree(repository.repositoryRoot, destination, context?.signal);
      try {
        await lstat(destination);
        throw new Error("Worktree directory still exists.");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if ((await this.runner.listWorktrees(repository.repositoryRoot, context?.signal))
        .some((entry) => samePath(entry.path, destination)) ||
          await this.runner.headSha(repository.repositoryRoot, context?.signal) !== sourceHead) {
        throw new Error("Worktree removal could not be reconciled.");
      }
    } catch {
      throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        "Worktree removal outcome is uncertain; inspect Git metadata before attempting another removal.");
    }
    return {
      root: repository.logicalRoot,
      destination: parsed.destination,
      sourceHeadSha: sourceHead,
      removedWorktreeHeadSha: parsed.expectedWorktreeHeadSha,
      removed: true,
      ...(missing ? { removedMissingRegistration: true as const } : {}),
    };
  }

  async detachWorktree(
    input: GitDetachWorktreeInput,
    context?: OperationContext,
  ): Promise<GitDetachWorktreeResult> {
    const parsed = gitDetachWorktreeInputSchema.parse(input);
    const signal = context?.signal;
    const repository = await this.resolveRepository(parsed.workspaceId, parsed.root ?? ".", signal);
    const sourceHead = await this.runner.headSha(repository.repositoryRoot, signal);
    assertSha("GIT_HEAD_MISMATCH", parsed.expectedSourceHeadSha, sourceHead,
      "Source HEAD changed before worktree detach.");
    const destination = await this.resolveRegisteredWorktree(
      repository, parsed.destination, parsed.expectedWorktreeHeadSha, signal);
    const logicalDestination = repository.logicalRoot === "." ? parsed.destination : repository.logicalRoot + "/" + parsed.destination;
    await repository.security.authorizeExisting(logicalDestination, "directory", true);
    const validateTarget = async () => {
      if (await this.runner.currentBranch(destination, signal) !== parsed.expectedBranch ||
          await this.runner.branchSha(repository.repositoryRoot, parsed.expectedBranch, signal) !== parsed.expectedWorktreeHeadSha) {
        throw new AppError("GIT_BRANCH_CONFLICT", "Worktree branch differs from the expected branch.");
      }
      if (!(await this.runner.repositoryIsClean(destination, signal))) {
        throw new AppError("GIT_INDEX_CHANGED", "Worktree contains modified or untracked files; preserve them before detach.");
      }
    };
    await validateTarget();
    await this.resolveRegisteredWorktree(repository, parsed.destination, parsed.expectedWorktreeHeadSha, signal);
    assertSha("GIT_HEAD_MISMATCH", sourceHead, await this.runner.headSha(repository.repositoryRoot, signal),
      "Source HEAD changed during detach preflight.");
    await validateTarget();
    try {
      await this.runner.detachHead(destination, parsed.expectedWorktreeHeadSha, signal);
      await this.resolveRegisteredWorktree(repository, parsed.destination, parsed.expectedWorktreeHeadSha, signal);
      if (await this.runner.currentBranch(destination, signal) !== "HEAD" ||
          await this.runner.branchSha(repository.repositoryRoot, parsed.expectedBranch, signal) !== parsed.expectedWorktreeHeadSha ||
          await this.runner.headSha(repository.repositoryRoot, signal) !== sourceHead ||
          !(await this.runner.repositoryIsClean(destination, signal))) {
        throw new Error("Worktree detach could not be reconciled.");
      }
    } catch {
      throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        "Worktree detach outcome is uncertain; inspect Git metadata before attempting another mutation.");
    }
    return { root: repository.logicalRoot, destination: parsed.destination, sourceHeadSha: sourceHead,
      headSha: parsed.expectedWorktreeHeadSha, previousBranch: parsed.expectedBranch, detached: true };
  }

  private async resolveRegisteredWorktree(
    repository: MutationRepositoryContext,
    relativeDestination: string,
    expectedWorktreeHeadSha: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const destination = await this.resolveWorktreeDestination(repository, relativeDestination);
    let targetStat: Awaited<ReturnType<typeof lstat>>;
    let markerStat: Awaited<ReturnType<typeof lstat>>;
    try {
      targetStat = await lstat(destination);
      markerStat = await lstat(path.join(destination, ".git"));
    } catch {
      throw new AppError("GIT_BRANCH_CONFLICT", "Worktree or its Git registration marker is missing.");
    }
    if (!targetStat.isDirectory() || targetStat.isSymbolicLink() ||
        !markerStat.isFile() || markerStat.isSymbolicLink() ||
        !samePath(await realpath(destination), destination)) {
      throw new AppError("INVALID_PATH", "Worktree must be a real directory with an intact Git marker.");
    }

    const registrations = (await this.runner.listWorktrees(repository.repositoryRoot, signal))
      .filter((entry) => samePath(entry.path, destination));
    if (registrations.length !== 1 || registrations[0]!.prunable || registrations[0]!.locked) {
      throw new AppError("GIT_BRANCH_CONFLICT", "Worktree is missing or prunable; repair it separately before mutation.");
    }
    assertSha("GIT_HEAD_MISMATCH", expectedWorktreeHeadSha, registrations[0]!.headSha,
      "Registered worktree HEAD differs from the expected SHA.");
    if (!samePath(await this.runner.showTopLevel(destination, signal), destination) ||
        await this.runner.headSha(destination, signal) !== expectedWorktreeHeadSha) {
      throw new AppError("GIT_HEAD_MISMATCH", "Worktree HEAD or Git root changed.");
    }
    return destination;
  }

  private async resolveWorktreeDestination(repository: MutationRepositoryContext, relativeDestination: string): Promise<string> {
    const parentLogical = repository.logicalRoot === "." ? ".worktrees" : repository.logicalRoot + "/.worktrees";
    const parent = await repository.security.authorizeExisting(parentLogical, "directory", true);
    if (!samePath(parent.canonicalPath, path.join(repository.repositoryRoot, ".worktrees")) ||
        !isContained(repository.repositoryRoot, parent.canonicalPath)) {
      throw new AppError("PATH_OUTSIDE_WORKSPACE", "Worktree parent must be within the selected repository.");
    }
    const destination = path.join(parent.canonicalPath, relativeDestination.slice(".worktrees/".length));
    return destination;
  }

  private async resolveMissingWorktree(repository: MutationRepositoryContext, relativeDestination: string,
    expectedWorktreeHeadSha: string, signal?: AbortSignal): Promise<string> {
    const destination = await this.resolveWorktreeDestination(repository, relativeDestination);
    try {
      await lstat(destination);
      throw new AppError("GIT_BRANCH_CONFLICT", "Missing-registration cleanup requires an absent checkout.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const matches = (await this.runner.listWorktrees(repository.repositoryRoot, signal))
      .filter((entry) => samePath(entry.path, destination));
    if (matches.length !== 1 || !matches[0]!.prunable || matches[0]!.locked) {
      throw new AppError("GIT_BRANCH_CONFLICT", "Expected one unlocked prunable registration.");
    }
    assertSha("GIT_HEAD_MISMATCH", expectedWorktreeHeadSha, matches[0]!.headSha,
      "Missing worktree registration HEAD differs from expected SHA.");
    return destination;
  }

  private async pruneWorktreeArtifacts(
    repository: MutationRepositoryContext, destination: string, parsed: GitRemoveWorktreeInput, signal?: AbortSignal,
  ): Promise<void> {
    const source = repository.repositoryRoot;
    const expectedHead = parsed.expectedWorktreeHeadSha;
    if (!(await this.runner.repositoryIsClean(destination, signal))) {
      throw new AppError("GIT_INDEX_CHANGED", "Modified or untracked worktree content cannot be pruned.");
    }
    const ignored = (await this.runner.listIgnoredPaths(destination, signal)).sort();
    const roots = new Set<string>();
    const explicitRoots: string[] = [];
    for (const entry of ignored) {
      const root = parsed.pruneGeneratedArtifacts ? generatedArtifactRoot(entry) : undefined;
      if (root !== undefined) roots.add(root);
      else explicitRoots.push(entry.replace(/\/$/u, ""));
    }
    const explicit = parsed.pruneIgnoredFiles ?? [];
    if (explicitRoots.length > 0 && explicit.length === 0) {
      throw new AppError("GIT_INDEX_CHANGED", "Ignored worktree content is not an allowlisted generated artifact.");
    }
    const inspectExplicit = async () => {
      const files: string[] = [];
      const directories: string[] = [];
      const visit = async (relative: string): Promise<void> => {
        if (signal?.aborted) throw signal.reason;
        if (relative.split("/").some((part) => ["runtime", ".runtime-private", ".worktrees", "releases", ".wrangler", ".git"].includes(part.toLowerCase()))) {
          throw new AppError("BLOCKED_PATH", "Runtime and nested worktree data are not eligible for ignored-file pruning.");
        }
        const absolute = path.join(destination, relative);
        const checked = gitPathSchema.safeParse(relative);
        if (!checked.success || checked.data !== relative || !isContained(destination, absolute)) {
          throw new AppError("INVALID_PATH", "Ignored artifact inventory requires literal contained paths.");
        }
        const info = await lstat(absolute);
        if (info.isSymbolicLink() || !samePath(await realpath(absolute), absolute)) {
          throw new AppError("INVALID_PATH", "Ignored artifact inventory must not traverse links.");
        }
        if (info.isDirectory()) {
          directories.push(relative);
          if (directories.length > 1000) throw new AppError("GIT_INDEX_CHANGED", "Ignored directory inventory exceeds its bound.");
          for await (const entry of await opendir(absolute)) await visit(relative + "/" + entry.name);
        } else if (info.isFile() && info.nlink === 1) {
          files.push(relative);
          if (files.length > 200) throw new AppError("GIT_INDEX_CHANGED", "Ignored file inventory exceeds its bound.");
        } else {
          throw new AppError("INVALID_PATH", "Ignored artifact inventory requires regular, unlinked files.");
        }
      };
      for (const root of explicitRoots) {
        const before = files.length;
        await visit(root);
        if (files.length === before) throw new AppError("GIT_INDEX_CHANGED", "An ignored root has no explicitly approved file.");
      }
      return { files: files.sort(), directories: directories.sort((a, b) => b.length - a.length || a.localeCompare(b)) };
    };
    const explicitInventory = await inspectExplicit();
    const actualFiles = explicitInventory.files;
    const expectedFiles = explicit.map((file) => file.path).sort();
    if (actualFiles.length !== expectedFiles.length || actualFiles.some((file, i) => file !== expectedFiles[i])) {
      throw new AppError("GIT_INDEX_CHANGED", "Explicit ignored-file approval must match the entire remaining inventory.");
    }
    if (roots.size === 0 && explicit.length === 0) {
      throw new AppError("GIT_INDEX_CHANGED", "Worktree cannot be safely classified for pruning.");
    }
    const fileService = new FileService();
    const deletes = [];
    for (const file of explicit) {
      if (file.path.split("/").some((part) => ["runtime", ".runtime-private", ".worktrees", "releases", ".wrangler"].includes(part.toLowerCase()))) {
        throw new AppError("BLOCKED_PATH", "Runtime and nested worktree data are not eligible for ignored-file pruning.");
      }
      const absolute = path.join(destination, file.path);
      if (!isContained(destination, absolute) || !samePath(await realpath(absolute), absolute) ||
          !(await lstat(absolute)).isFile() || await this.runner.hasTrackedPaths(destination, file.path, signal)) {
        throw new AppError("INVALID_PATH", "Explicit ignored-file cleanup requires an untracked regular file without links.");
      }
      const logical = repository.logicalRoot === "." ? parsed.destination + "/" + file.path :
        repository.logicalRoot + "/" + parsed.destination + "/" + file.path;
      const input = { workspaceId: parsed.workspaceId, path: logical, expectedSha256: file.expectedSha256 };
      await fileService.deleteFile(repository.workspace, { ...input, dryRun: true });
      deletes.push(input);
    }
    const registered = await this.runner.listWorktrees(source, signal);
    const targets: string[] = [];
    for (const root of roots) {
      const target = path.join(destination, root);
      if (!isContained(destination, target) ||
          registered.some((entry) => !samePath(entry.path, destination) &&
            (samePath(entry.path, target) || isContained(target, entry.path)))) {
        throw new AppError("PATH_OUTSIDE_WORKSPACE", "Generated artifacts overlap another registered worktree.");
      }
      let current = destination;
      for (const segment of root.split("/")) {
        current = path.join(current, segment);
        const stat = await lstat(current);
        if (stat.isSymbolicLink() || !stat.isDirectory() || !samePath(await realpath(current), current)) {
          throw new AppError("INVALID_PATH", "Generated artifact path must contain only real directories.");
        }
      }
      if (await this.runner.hasTrackedPaths(destination, root, signal)) {
        throw new AppError("GIT_INDEX_CHANGED", "Generated artifact directory includes tracked files.");
      }
      targets.push(target);
    }
    assertSha("GIT_HEAD_MISMATCH", expectedHead, await this.runner.headSha(destination, signal),
      "Worktree HEAD changed before artifact pruning.");
    assertSha("GIT_HEAD_MISMATCH", parsed.expectedSourceHeadSha, await this.runner.headSha(source, signal),
      "Source HEAD changed before artifact pruning.");
    const rechecked = (await this.runner.listIgnoredPaths(destination, signal)).sort();
    if (!(await this.runner.repositoryIsClean(destination, signal)) ||
        rechecked.length !== ignored.length || rechecked.some((entry, i) => entry !== ignored[i])) {
      throw new AppError("GIT_INDEX_CHANGED", "Worktree content changed during pruning preflight.");
    }
    const recheckedExplicit = await inspectExplicit();
    if (JSON.stringify(recheckedExplicit) !== JSON.stringify(explicitInventory)) {
      throw new AppError("GIT_INDEX_CHANGED", "Ignored file inventory changed during pruning preflight.");
    }
    try {
      for (const input of deletes) {
        if (signal?.aborted) throw signal.reason;
        await fileService.deleteFile(repository.workspace, { ...input, dryRun: false });
      }
      for (const relative of explicitInventory.directories) {
        if (signal?.aborted) throw signal.reason;
        const directory = path.join(destination, relative);
        if (!samePath(await realpath(directory), directory)) throw new Error("Ignored directory redirected.");
        await rmdir(directory);
      }
      for (const target of targets) {
        if (signal?.aborted) throw signal.reason;
        await rm(target, { recursive: true });
      }
    } catch {
      throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        "Worktree artifact pruning may be partial; inspect before retrying.");
    }
    if (!(await this.runner.worktreeIsCompletelyClean(destination, signal))) {
      throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        "Worktree is not completely clean after artifact pruning.");
    }
  }

  async stashPaths(input: GitStashPathsInput, context?: OperationContext): Promise<GitStashPathsResult> {
    const parsed = gitStashPathsInputSchema.parse(input);
    const signal = context?.signal;
    const repository = await this.resolveRepository(parsed.workspaceId, parsed.root ?? ".", signal);
    const cwd = repository.repositoryRoot;
    const paths = parsed.files.map((file) => file.path);
    const expected = parsed.files.map((file) => file.status + " " + file.path).sort();
    const validateInventory = async () => {
      assertSha("GIT_HEAD_MISMATCH", parsed.expectedHeadSha, await this.runner.headSha(cwd, signal),
        "Git HEAD changed before stash.");
      if (await this.runner.currentBranch(cwd, signal) !== parsed.expectedBranch) {
        throw new AppError("GIT_BRANCH_CONFLICT", "Git branch changed before stash.");
      }
      assertSha("GIT_INDEX_CHANGED", parsed.expectedIndexTreeSha, await this.runner.writeTree(cwd, signal),
        "Git index changed before stash.");
      if (await this.runner.stashSha(cwd, signal) !== parsed.expectedStashSha) {
        throw new AppError("GIT_INDEX_CHANGED", "Git stash reference changed before checkpoint.");
      }
      const actual = (await this.runner.stashStatus(cwd, signal)).sort();
      if (actual.length !== expected.length || actual.some((entry, index) => entry !== expected[index])) {
        throw new AppError("GIT_INDEX_CHANGED", "Stash requires the exact complete inventory of changed files.");
      }
    };
    const validateFiles = async () => {
      let remaining = 64 * 1024 * 1024;
      const limit = repository.workspace.limits.maxDeleteFileBytes ?? repository.workspace.limits.maxFileBytes;
      for (const file of parsed.files) {
        const logical = repository.logicalRoot === "." ? file.path : repository.logicalRoot + "/" + file.path;
        repository.security.authorizeWriteLogical(logical);
        await authorizeGitMutationPath(repository.security, repository.logicalRoot, file.path);
        const absolute = path.join(cwd, file.path);
        if (!samePath(await realpath(path.dirname(absolute)), path.dirname(absolute))) {
          throw new AppError("INVALID_PATH", "Stash paths must not traverse links.");
        }
        if (file.expectedSha256 === null) {
          try {
            await lstat(absolute);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw error;
          }
          throw new AppError("GIT_INDEX_CHANGED", "A deleted stash path is present.");
        }
        const observed = await lstat(absolute);
        if (!observed.isFile() || observed.isSymbolicLink() || observed.nlink !== 1 ||
            !samePath(await realpath(absolute), absolute)) {
          throw new AppError("INVALID_PATH", "Stash paths must be regular, unlinked files.");
        }
        if (observed.size > limit || observed.size > remaining) {
          throw new AppError("FILE_TOO_LARGE", "Stash file exceeds the bounded checkpoint size.");
        }
        const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const sameFile = (stat: typeof observed) => stat.isFile() && stat.dev === observed.dev &&
            stat.ino === observed.ino && stat.size === observed.size && stat.mode === observed.mode &&
            stat.mtimeMs === observed.mtimeMs && stat.ctimeMs === observed.ctimeMs && stat.nlink === 1;
          if (!sameFile(await handle.stat())) throw new AppError("GIT_INDEX_CHANGED", "Stash file changed before hashing.");
          const hash = createHash("sha256");
          const buffer = Buffer.allocUnsafe(64 * 1024);
          let offset = 0;
          while (offset < observed.size) {
            if (signal?.aborted) throw signal.reason;
            const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, observed.size - offset), offset);
            if (!bytesRead) throw new AppError("GIT_INDEX_CHANGED", "Stash file shrank during hashing.");
            hash.update(buffer.subarray(0, bytesRead));
            offset += bytesRead;
          }
          if ((await handle.read(buffer, 0, 1, offset)).bytesRead !== 0 ||
              hash.digest("hex") !== file.expectedSha256 || !sameFile(await handle.stat()) ||
              !sameFile(await lstat(absolute))) {
            throw new AppError("GIT_INDEX_CHANGED", "Stash file changed or its expected hash differs.");
          }
          remaining -= observed.size;
        } finally {
          await handle.close();
        }
      }
      await this.runner.assertStashRegularPaths(cwd, paths, signal);
    };
    await validateInventory();
    await validateFiles();
    await validateInventory();
    await validateFiles();
    try {
      await this.runner.stashPaths(cwd, paths, signal);
      const stashSha = await this.runner.stashSha(cwd, signal);
      if (!stashSha || stashSha === parsed.expectedStashSha ||
          await this.runner.headSha(cwd, signal) !== parsed.expectedHeadSha ||
          await this.runner.currentBranch(cwd, signal) !== parsed.expectedBranch ||
          (await this.runner.stashStatus(cwd, signal)).length !== 0) {
        throw new Error("Git stash could not be reconciled.");
      }
      const parents = await this.runner.stashParents(cwd, stashSha, signal);
      if (parents.headSha !== parsed.expectedHeadSha || parents.indexTreeSha !== parsed.expectedIndexTreeSha) {
        throw new Error("Git stash parents do not match the expected checkpoint.");
      }
      return { root: repository.logicalRoot, branch: parsed.expectedBranch, headSha: parsed.expectedHeadSha,
        previousStashSha: parsed.expectedStashSha, stashSha, paths };
    } catch {
      throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        "Stash outcome is uncertain; inspect the stash reference and checkout before another mutation. Do not pop automatically.");
    }
  }

  async stagePaths(
    input: GitStagePathsInput,
    context?: OperationContext,
  ): Promise<GitStagePathsResult> {
    const parsed = gitStagePathsInputSchema.parse(input);
    const repository = await this.resolveRepository(parsed.workspaceId, parsed.root ?? ".", context?.signal);
    if (parsed.expectedHeadSha !== undefined) {
      const actualHead = await this.runner.headSha(repository.repositoryRoot, context?.signal);
      assertSha(
        "GIT_HEAD_MISMATCH",
        parsed.expectedHeadSha,
        actualHead,
        "Git HEAD changed before staging.",
      );
    }
    if (
      parsed.requireCleanIndex &&
      !(await this.runner.indexIsClean(repository.repositoryRoot, context?.signal))
    ) {
      throw new AppError(
        "GIT_INDEX_CHANGED",
        "Git index must be clean before staging explicit commit paths.",
      );
    }
    const paths = await this.authorizePaths(repository, parsed.paths);
    await this.runner.stagePaths(repository.repositoryRoot, paths, context?.signal);
    return {
      root: repository.logicalRoot,
      headSha: await this.runner.headSha(repository.repositoryRoot, context?.signal),
      indexTreeSha: await this.runner.writeTree(repository.repositoryRoot, context?.signal),
      paths,
    };
  }

  async unstagePaths(
    input: GitUnstagePathsInput,
    context?: OperationContext,
  ): Promise<GitUnstagePathsResult> {
    const parsed = gitUnstagePathsInputSchema.parse(input);
    const repository = await this.resolveRepository(parsed.workspaceId, parsed.root ?? ".", context?.signal);
    const actualHead = await this.runner.headSha(repository.repositoryRoot, context?.signal);
    assertSha("GIT_HEAD_MISMATCH", parsed.expectedHeadSha, actualHead, "Git HEAD changed before unstage.");
    const actualIndex = await this.runner.writeTree(repository.repositoryRoot, context?.signal);
    assertSha("GIT_INDEX_CHANGED", parsed.expectedIndexTreeSha, actualIndex, "Git index changed before unstage.");
    const paths = await this.authorizePaths(repository, parsed.paths);
    await this.runner.unstagePaths(repository.repositoryRoot, paths, context?.signal);
    return {
      root: repository.logicalRoot,
      headSha: await this.runner.headSha(repository.repositoryRoot, context?.signal),
      indexTreeSha: await this.runner.writeTree(repository.repositoryRoot, context?.signal),
      paths,
    };
  }

  async commit(input: GitCommitInput, context?: OperationContext): Promise<GitCommitResult> {
    const parsed = gitCommitInputSchema.parse(input);
    const repository = await this.resolveRepository(parsed.workspaceId, parsed.root ?? ".", context?.signal);
    const branch = await this.runner.currentBranch(repository.repositoryRoot, context?.signal);
    assertTypedGitBranchMutationAllowed({ operation: "git_commit", currentBranch: branch, protectedBranches: repository.workspace.sourceControl?.protectedBranches });
    await this.assertRemoteBranchAllowed(repository, "origin", branch, context?.signal);
    const actualHead = await this.runner.headSha(repository.repositoryRoot, context?.signal);
    assertSha("GIT_HEAD_MISMATCH", parsed.expectedHeadSha, actualHead, "Git HEAD changed before commit.");
    const actualIndex = await this.runner.writeTree(repository.repositoryRoot, context?.signal);
    assertSha("GIT_INDEX_CHANGED", parsed.expectedIndexTreeSha, actualIndex, "Git index changed before commit.");
    if (await this.runner.currentBranch(repository.repositoryRoot, context?.signal) !== branch) {
      throw new AppError("GIT_HEAD_MISMATCH", "Git branch changed before commit.");
    }
    await this.runner.commit(repository.repositoryRoot, parsed.message, context?.signal);
    return {
      root: repository.logicalRoot,
      branch,
      commitSha: await this.runner.headSha(repository.repositoryRoot, context?.signal),
    };
  }

  async mergeBranch(
    input: GitMergeBranchInput,
    context?: OperationContext,
  ): Promise<GitMergeBranchResult> {
    const parsed = gitMergeBranchInputSchema.parse(input);
    const repository = await this.resolveRepository(parsed.workspaceId, parsed.root ?? ".", context?.signal);
    const branch = await this.runner.currentBranch(repository.repositoryRoot, context?.signal);
    assertTypedGitBranchMutationAllowed({ operation: "git_merge_branch", currentBranch: branch });
    const targetHead = await this.runner.headSha(repository.repositoryRoot, context?.signal);
    assertSha(
      "GIT_HEAD_MISMATCH",
      parsed.expectedTargetHeadSha,
      targetHead,
      "Git target HEAD changed before merge.",
    );
    const sourceHead = await this.runner.branchSha(
      repository.repositoryRoot,
      parsed.sourceBranch,
      context?.signal,
    );
    if (sourceHead === undefined || sourceHead !== parsed.expectedSourceHeadSha) {
      throw new AppError("GIT_HEAD_MISMATCH", "Git source branch changed before merge.");
    }
    if (
      !(await this.runner.indexIsClean(repository.repositoryRoot, context?.signal)) ||
      !(await this.runner.worktreeIsClean(repository.repositoryRoot, context?.signal))
    ) {
      throw new AppError(
        "GIT_MERGE_NOT_FAST_FORWARD",
        "Git repository must have a clean index and worktree before merge.",
      );
    }
    if (
      !(await this.runner.mergeBaseIsAncestor(
        repository.repositoryRoot,
        targetHead,
        sourceHead,
        context?.signal,
      ))
    ) {
      throw new AppError(
        "GIT_MERGE_NOT_FAST_FORWARD",
        "Git source branch cannot fast-forward the current branch.",
      );
    }
    await this.runner.mergeFastForward(repository.repositoryRoot, sourceHead, context?.signal);
    const headSha = await this.runner.headSha(repository.repositoryRoot, context?.signal);
    if (headSha !== sourceHead) {
      throw new AppError(
        "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        "Git merge completed with an unexpected repository state.",
      );
    }
    return {
      root: repository.logicalRoot,
      branch,
      previousHeadSha: targetHead,
      headSha,
      sourceHeadSha: sourceHead,
      fastForwarded: true,
    };
  }

  async syncBranch(
    input: GitSyncBranchInput,
    context?: OperationContext,
  ): Promise<GitSyncBranchResult> {
    const parsed = gitSyncBranchInputSchema.parse(input);
    const local = "mode" in parsed;
    const expectedTargetSha = local ? parsed.expectedLocalSha : parsed.expectedRemoteSha;
    const repository = await this.resolveRepository(
      parsed.workspaceId,
      parsed.root ?? ".",
      context?.signal,
    );
    if (!(await this.runner.repositoryIsClean(repository.repositoryRoot, context?.signal))) {
      throw new AppError(
        "GIT_MERGE_NOT_FAST_FORWARD",
        "Git repository must be completely clean before branch synchronization.",
      );
    }

    const previousBranch = await this.runner.currentBranch(
      repository.repositoryRoot,
      context?.signal,
    );
    if (previousBranch === "HEAD") {
      throw new AppError(
        "GIT_BRANCH_CONFLICT",
        "Git branch synchronization requires an attached current branch.",
      );
    }
    const previousHeadSha = await this.runner.headSha(
      repository.repositoryRoot,
      context?.signal,
    );
    const previousTargetHeadSha = await this.runner.branchSha(
      repository.repositoryRoot,
      parsed.branch,
      context?.signal,
    );
    if (previousTargetHeadSha === undefined) {
      throw new AppError(
        "GIT_BRANCH_CONFLICT",
        "Git synchronization target branch does not exist locally.",
      );
    }

    if (local) {
      if (previousBranch !== parsed.expectedCurrentBranch ||
          previousHeadSha !== parsed.expectedCurrentHeadSha ||
          previousTargetHeadSha !== expectedTargetSha) {
        throw new AppError("GIT_HEAD_MISMATCH", "Git local checkout preconditions changed.");
      }
    } else {
      const fetchedSha = await this.runner.fetchBranch(
        repository.repositoryRoot, parsed.remote, parsed.branch, context?.signal,
      );
      if (fetchedSha !== expectedTargetSha) {
        throw new AppError("GIT_REMOTE_CHANGED", "Git remote branch changed before synchronization.");
      }
      const remoteSha = await this.runner.remoteBranchSha(
        repository.repositoryRoot, parsed.remote, parsed.branch, context?.signal,
      );
      if (remoteSha !== expectedTargetSha) {
        throw new AppError("GIT_REMOTE_CHANGED", "Git remote branch changed during synchronization preflight.");
      }
    }

    const recheckedTargetHeadSha = await this.runner.branchSha(
      repository.repositoryRoot,
      parsed.branch,
      context?.signal,
    );
    if (recheckedTargetHeadSha !== previousTargetHeadSha) {
      throw new AppError(
        "GIT_HEAD_MISMATCH",
        "Git synchronization target branch changed during preflight.",
      );
    }
    if (!(await this.runner.repositoryIsClean(repository.repositoryRoot, context?.signal))) {
      throw new AppError(
        "GIT_MERGE_NOT_FAST_FORWARD",
        "Git repository changed during synchronization preflight.",
      );
    }
    if (
      previousTargetHeadSha !== expectedTargetSha &&
      !(await this.runner.mergeBaseIsAncestor(
        repository.repositoryRoot,
        previousTargetHeadSha,
        expectedTargetSha,
        context?.signal,
      ))
    ) {
      throw new AppError(
        "GIT_MERGE_NOT_FAST_FORWARD",
        "Git synchronization target cannot fast-forward to the expected remote SHA.",
      );
    }

    const switched = previousBranch !== parsed.branch;
    const fastForwarded = previousTargetHeadSha !== expectedTargetSha;
    if (switched || fastForwarded) {
      await this.runner.assertSyncCheckoutSafe(repository.repositoryRoot, previousHeadSha,
        previousTargetHeadSha, expectedTargetSha, context?.signal);
    }
    if (!(await this.runner.repositoryIsClean(repository.repositoryRoot, context?.signal))) {
      throw new AppError("GIT_INDEX_CHANGED", "Git repository changed before checkout.");
    }
    if (await this.runner.currentBranch(repository.repositoryRoot, context?.signal) !== previousBranch ||
        await this.runner.headSha(repository.repositoryRoot, context?.signal) !== previousHeadSha ||
        await this.runner.branchSha(repository.repositoryRoot, parsed.branch, context?.signal) !== previousTargetHeadSha) {
      throw new AppError("GIT_HEAD_MISMATCH", "Git checkout changed during synchronization preflight.");
    }
    try {
      if (switched) {
        await this.runner.switchBranch(
          repository.repositoryRoot,
          parsed.branch,
          context?.signal,
        );
        const switchedBranch = await this.runner.currentBranch(
          repository.repositoryRoot,
          context?.signal,
        );
        const switchedHead = await this.runner.headSha(
          repository.repositoryRoot,
          context?.signal,
        );
        if (
          switchedBranch !== parsed.branch ||
          switchedHead !== previousTargetHeadSha
        ) {
          throw new AppError(
            "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
            "Git branch switch completed with an unexpected repository state.",
          );
        }
      } else if (previousHeadSha !== previousTargetHeadSha) {
        throw new AppError(
          "GIT_HEAD_MISMATCH",
          "Current Git branch HEAD changed during synchronization preflight.",
        );
      }

      if (!local && fastForwarded) {
        await this.runner.mergeFastForward(
          repository.repositoryRoot,
          expectedTargetSha,
          context?.signal,
        );
      }

      const currentBranch = await this.runner.currentBranch(
        repository.repositoryRoot,
        context?.signal,
      );
      const headSha = await this.runner.headSha(
        repository.repositoryRoot,
        context?.signal,
      );
      if (
        currentBranch !== parsed.branch ||
        headSha !== expectedTargetSha ||
        !(await this.runner.repositoryIsClean(repository.repositoryRoot, context?.signal))
      ) {
        throw new AppError(
          "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
          "Git branch synchronization completed with an unexpected repository state.",
        );
      }

      const result = {
        root: repository.logicalRoot,
        branch: parsed.branch,
        previousBranch,
        previousHeadSha,
        previousTargetHeadSha,
        headSha,
        switched,
      };
      return local
        ? { ...result, mode: "local", fastForwarded: false, alreadyUpToDate: true }
        : { ...result, remote: parsed.remote, remoteSha: expectedTargetSha, fastForwarded, alreadyUpToDate: !fastForwarded };
    } catch (error) {
      if (
        error instanceof AppError &&
        error.code === "SOURCE_CONTROL_RECONCILIATION_REQUIRED"
      ) {
        throw error;
      }
      throw new AppError(
        "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        "Git branch synchronization may have partially changed the repository; explicit reconciliation is required.",
      );
    }
  }

  async pushBranch(
    input: GitPushBranchInput,
    context?: OperationContext,
  ): Promise<GitPushBranchResult> {
    const parsed = gitPushBranchInputSchema.parse(input);
    assertTypedGitBranchMutationAllowed({ operation: "git_push_branch", branch: parsed.branch, protectedBranches: this.registry.get(parsed.workspaceId).sourceControl?.protectedBranches });
    const repository = await this.resolveRepository(parsed.workspaceId, parsed.root ?? ".", context?.signal);
    await this.assertRemoteBranchAllowed(repository, parsed.remote, parsed.branch, context?.signal);
    const base = parsed.rebaseOnto ?? (parsed.rebaseOntoMainSha === undefined
      ? undefined
      : { branch: "main", sha: parsed.rebaseOntoMainSha });
    if (base !== undefined) {
      return this.rebaseAndPush(repository, parsed.branch, parsed.expectedLocalSha, base.branch, base.sha, context?.signal);
    }
    const localSha = await this.runner.branchSha(
      repository.repositoryRoot,
      parsed.branch,
      context?.signal,
    );
    if (localSha === undefined || localSha !== parsed.expectedLocalSha) {
      throw new AppError("GIT_HEAD_MISMATCH", "Git branch changed before push.");
    }
    const remoteSha = await this.runner.remoteBranchSha(
      repository.repositoryRoot,
      parsed.remote,
      parsed.branch,
      context?.signal,
    );
    if (parsed.expectedRemoteSha !== undefined && remoteSha !== parsed.expectedRemoteSha) {
      throw new AppError("GIT_REMOTE_CHANGED", "Git remote branch changed before push.");
    }

    try {
      await this.runner.pushBranch(
        repository.repositoryRoot,
        parsed.remote,
        parsed.branch,
        localSha,
        context?.signal,
      );
    } catch (error) {
      if (!isAmbiguousGitMutation(error)) throw error;
      return this.reconcilePush(repository, parsed.remote, parsed.branch, localSha, context?.signal, safeGitDiagnostic(error));
    }
    return this.reconcilePush(repository, parsed.remote, parsed.branch, localSha, context?.signal);
  }

  private async rebaseAndPush(
    repository: MutationRepositoryContext,
    branch: string,
    oldSha: string,
    baseBranch: string,
    baseSha: string,
    signal?: AbortSignal,
  ): Promise<GitPushBranchResult> {
    const cwd = repository.repositoryRoot;
    const origin = await this.runner.assertSingleOrigin(cwd, signal);
    const assertOrigin = async () => {
      if (await this.runner.assertSingleOrigin(cwd, signal) !== origin) {
        throw new AppError("GIT_REMOTE_CHANGED", "Native rebase origin changed.");
      }
    };
    const assertRemote = async () => {
      await assertOrigin();
      if (await this.runner.remoteBranchSha(cwd, "origin", branch, signal) !== oldSha ||
          await this.runner.remoteBranchSha(cwd, "origin", baseBranch, signal) !== baseSha) {
        throw new AppError("GIT_REMOTE_CHANGED", "Native rebase remote feature or base SHA changed.");
      }
    };
    const assertCheckout = async (expectedBranch: string, expectedSha: string) => {
      await this.runner.assertRebaseCheckoutIdle(cwd, signal);
      if (await this.runner.currentBranch(cwd, signal) !== expectedBranch ||
          await this.runner.headSha(cwd, signal) !== expectedSha) {
        throw new AppError("GIT_HEAD_MISMATCH", "Native rebase checkout is not the exact authorized branch and HEAD.");
      }
    };
    await assertCheckout(branch, oldSha);
    await assertRemote();
    if (await this.runner.fetchBranch(cwd, "origin", branch, signal) !== oldSha ||
        await this.runner.fetchBranch(cwd, "origin", baseBranch, signal) !== baseSha) {
      throw new AppError("GIT_REMOTE_CHANGED", "Native rebase fetched a different feature or base SHA.");
    }
    const plan = await this.runner.planLinearRebase(cwd, oldSha, baseSha, signal);
    await assertRemote();
    await assertCheckout(branch, oldSha);

    let publicationAttempted = false;
    try {
      // Replay exactly the pinned commit, not a mutable branch name.
      await this.runner.rebaseExactHead(cwd, oldSha, plan.forkSha, baseSha, signal);
      const newSha = await this.runner.headSha(cwd, signal);
      await assertCheckout("HEAD", newSha);
      if (newSha === oldSha ||
          await this.runner.branchSha(cwd, branch, signal) !== oldSha ||
          !(await this.runner.mergeBaseIsAncestor(cwd, baseSha, newSha, signal)) ||
          await this.runner.countLinearCommits(cwd, baseSha, newSha, signal) !== plan.commits) {
        throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED", "Native rebase did not preserve the authorized linear commit range.");
      }

      await assertRemote();
      await assertCheckout("HEAD", newSha);
      await this.runner.attachRebasedBranch(cwd, branch, oldSha, newSha, signal);
      await assertCheckout(branch, newSha);
      await assertRemote();
      await assertCheckout(branch, newSha);

      await this.assertRemoteBranchAllowed(repository, "origin", branch, signal);
      await assertRemote();
      await assertCheckout(branch, newSha);
      publicationAttempted = true;
      let diagnostic = safeGitDiagnostic(undefined);
      try {
        await this.runner.pushRebasedBranch(cwd, branch, oldSha, newSha, signal);
      } catch (error) {
        if (!isAmbiguousGitMutation(error)) throw error;
        diagnostic = safeGitDiagnostic(error);
      }
      const pushed = await this.reconcilePush(repository, "origin", branch, newSha, signal, diagnostic);
      await assertOrigin();
      if (await this.runner.remoteBranchSha(cwd, "origin", baseBranch, signal) !== baseSha) {
        throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED", "Remote base advanced during publication; the feature was rebased onto the exact authorized base. Reconcile the new remote head.");
      }
      await assertCheckout(branch, newSha);
      if (pushed.status !== "completed") {
        throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED", "Native rebase publication requires reconciliation.");
      }
      return { ...pushed, rebase: { previousHeadSha: oldSha, baseSha, replayedCommits: plan.commits } };
    } catch (error) {
      if (error instanceof AppError && error.code === "SOURCE_CONTROL_RECONCILIATION_REQUIRED") throw error;
      throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED", publicationAttempted
        ? "Native rebase publication may have changed local or remote state. Reconcile the same operation before retrying."
        : "Native rebase stopped before remote push. Inspect the checkout, original branch and any in-progress rebase; no automatic abort or retry was performed.");
    }
  }

  async publishTag(
    input: GitPublishTagInput,
    context?: OperationContext,
  ): Promise<GitPublishTagResult> {
    const parsed = gitPublishTagInputSchema.parse(input);
    const repository = await this.resolveRepository(parsed.workspaceId, parsed.root ?? ".", context?.signal);
    const localTagSha = await this.runner.localTagSha(repository.repositoryRoot, parsed.tag, context?.signal);
    if (localTagSha !== parsed.expectedCommitSha) {
      throw new AppError("GIT_HEAD_MISMATCH", "Local lightweight release tag does not match the expected commit SHA.");
    }

    const remoteTagSha = await this.runner.remoteTagSha(
      repository.repositoryRoot, parsed.remote, parsed.tag, context?.signal,
    );
    if (remoteTagSha !== undefined) {
      if (remoteTagSha !== parsed.expectedCommitSha) {
        throw new AppError("GIT_REMOTE_CHANGED", "Remote tag already exists at a different object.");
      }
      return this.completedTagPublication(repository, parsed, true);
    }

    const remoteMainSha = await this.runner.remoteBranchSha(
      repository.repositoryRoot, parsed.remote, "main", context?.signal,
    );
    if (remoteMainSha !== parsed.expectedCommitSha) {
      throw new AppError("GIT_REMOTE_CHANGED", "Remote main does not match the expected release commit.");
    }
    try {
      await this.runner.pushTag(
        repository.repositoryRoot, parsed.remote, parsed.tag, parsed.expectedCommitSha, context?.signal,
      );
    } catch (error) {
      if (!isAmbiguousGitMutation(error)) throw error;
      return this.reconcileTagPublication(repository, parsed, false, context?.signal, safeGitDiagnostic(error));
    }
    return this.reconcileTagPublication(repository, parsed, false, context?.signal);
  }

  private completedTagPublication(
    repository: MutationRepositoryContext,
    parsed: ReturnType<typeof gitPublishTagInputSchema.parse>,
    alreadyPublished: boolean,
  ): GitPublishTagResult {
    return {
      status: "completed",
      root: repository.logicalRoot,
      remote: parsed.remote,
      tag: parsed.tag,
      commitSha: parsed.expectedCommitSha,
      remoteSha: parsed.expectedCommitSha,
      alreadyPublished,
    };
  }

  private async reconcileTagPublication(
    repository: MutationRepositoryContext,
    parsed: ReturnType<typeof gitPublishTagInputSchema.parse>,
    alreadyPublished: boolean,
    signal?: AbortSignal,
    diagnostic = safeGitDiagnostic(undefined),
  ): Promise<GitPublishTagResult> {
    let remoteSha: string | undefined;
    try {
      remoteSha = await this.runner.remoteTagSha(repository.repositoryRoot, parsed.remote, parsed.tag, signal);
    } catch {
      throw new AppError(
        "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        `Remote release tag could not be verified after a publish attempt. Git diagnostic: ${diagnostic}.`,
      );
    }
    if (remoteSha === undefined) {
      throw new AppError(
        "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        `Release tag publishing outcome is unresolved; do not retry without reconciliation. Git diagnostic: ${diagnostic}.`,
      );
    }
    if (remoteSha !== parsed.expectedCommitSha) {
      throw new AppError("GIT_REMOTE_CHANGED", "Remote release tag differs from expected commit after publishing.");
    }
    return this.completedTagPublication(repository, parsed, alreadyPublished);
  }

  async canonicalOriginUrl(
    workspaceId: string,
    root = ".",
    signal?: AbortSignal,
  ): Promise<string> {
    const repository = await this.resolveRepository(workspaceId, root, signal);
    return this.runner.remoteUrl(repository.repositoryRoot, signal);
  }

  private async reconcilePush(
    repository: MutationRepositoryContext,
    remote: string,
    branch: string,
    localSha: string,
    signal?: AbortSignal,
    diagnostic = safeGitDiagnostic(undefined),
  ): Promise<GitPushBranchResult> {
    let reconciledRemoteSha: string | undefined;
    try {
      reconciledRemoteSha = await this.runner.remoteBranchSha(
        repository.repositoryRoot,
        remote,
        branch,
        signal,
      );
    } catch {
      throw new AppError(
        "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        `Git remote verification failed after push. Git diagnostic: ${diagnostic}.`,
      );
    }
    if (reconciledRemoteSha !== localSha) {
      throw new AppError(
        "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        `Git push outcome requires reconciliation. Git diagnostic: ${diagnostic}.`,
      );
    }
    return {
      status: "completed",
      root: repository.logicalRoot,
      remote,
      branch,
      localSha,
      remoteSha: reconciledRemoteSha,
    };
  }

  private async resolveRepository(
    workspaceId: string,
    root: string,
    signal?: AbortSignal,
  ): Promise<MutationRepositoryContext> {
    const workspace = this.registry.get(workspaceId);
    const security = new PathSecurity(workspace);
    const authorizedRoot = await authorizeGitOperationalRoot(workspace, security, root);
    if (!(await this.runner.isInsideWorkTree(authorizedRoot.canonicalPath, signal))) {
      throw new AppError("NOT_GIT_REPOSITORY", "The selected workspace root is not inside a Git worktree.");
    }
    let canonicalTopLevel: string;
    try {
      canonicalTopLevel = await realpath(
        await this.runner.showTopLevel(authorizedRoot.canonicalPath, signal),
      );
    } catch (error) {
      if (error instanceof AppError && error.code !== "GIT_ERROR") throw error;
      throw new AppError("NOT_GIT_REPOSITORY", "Unable to resolve the selected Git repository.");
    }
    if (!samePath(canonicalTopLevel, authorizedRoot.canonicalPath)) {
      throw new AppError(
        "NOT_GIT_REPOSITORY",
        "Git mutations require the selected authorized root to be the repository top-level.",
      );
    }
    return {
      workspace,
      security,
      logicalRoot: authorizedRoot.logicalPath,
      repositoryRoot: canonicalTopLevel,
    };
  }

  private async authorizePaths(
    repository: MutationRepositoryContext,
    paths: readonly string[],
  ): Promise<string[]> {
    return Promise.all(
      paths.map((candidate) =>
        authorizeGitMutationPath(repository.security, repository.logicalRoot, candidate),
      ),
    );
  }
}

function generatedArtifactRoot(entry: string): string | undefined {
  const segments = entry.replace(/\/$/u, "").split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || segment.includes("\\"))) return undefined;
  if (segments[0] === "node_modules") return "node_modules";
  if ((segments[0] === "packages" || segments[0] === "services") &&
      segments.length >= 3 && /^[a-z0-9][a-z0-9._-]*$/iu.test(segments[1]!) &&
      (segments[2] === "dist" || segments[2] === "node_modules")) {
    return segments.slice(0, 3).join("/");
  }
  return undefined;
}

function assertSha(
  code: "GIT_HEAD_MISMATCH" | "GIT_INDEX_CHANGED",
  expected: string,
  actual: string,
  message: string,
): void {
  if (expected !== actual) throw new AppError(code, message);
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = path.normalize(left);
  const normalizedRight = path.normalize(right);
  return process.platform === "win32"
    ? normalizedLeft.toLocaleLowerCase("en-US") === normalizedRight.toLocaleLowerCase("en-US")
    : normalizedLeft === normalizedRight;
}

function isAmbiguousGitMutation(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.code === "GIT_ERROR" &&
    error.details?.outcome === "unknown"
  );
}
