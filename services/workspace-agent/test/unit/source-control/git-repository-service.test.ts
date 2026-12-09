import { lstat, mkdir, readFile, readdir, rm, rmdir, symlink, unlink } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { AppError, type GitStashPathsInput } from "@vs-code-gpt/shared";
import { GitRepositoryService } from "../../../src/source-control/git-repository-service.js";
import { HardenedGitProcessRunner, type GitProcessExecutor } from "../../../src/source-control/git-process-runner.js";
import { GitHubHttpClient } from "../../../src/source-control/github-http-client.js";
import { WorkspaceRegistry } from "../../../src/workspace-registry.js";
import {
  createFixture,
  git,
  initializeGitRepository,
  makeWorkspacePolicy,
  type Fixture,
  writePolicy,
  writeWorkspaceFile,
} from "../../support/helpers.js";

jest.setTimeout(30_000);

let fixture: Fixture | undefined;

afterEach(async () => {
  await fixture?.cleanup();
  fixture = undefined;
}, 30_000);

async function setupRepository(options: { branch?: string } = {}): Promise<{
  service: GitRepositoryService;
  registry: WorkspaceRegistry;
  headSha: string;
}> {
  fixture = await createFixture({ profile: "full-repo-write" });
  initializeGitRepository(fixture.workspacePath);
  // These fixtures assert exact LF bytes, independent of the runner's global Git config.
  git(fixture.workspacePath, ["config", "core.autocrlf", "false"]);
  git(fixture.workspacePath, ["checkout", "-b", options.branch ?? "main"]);
  await writeWorkspaceFile(fixture.workspacePath, "base.txt", "base\n");
  git(fixture.workspacePath, ["add", "base.txt"]);
  git(fixture.workspacePath, ["commit", "-m", "baseline"]);
  const registry = await WorkspaceRegistry.load(fixture.policyPath);
  return {
    service: await GitRepositoryService.create(registry),
    registry,
    headSha: git(fixture.workspacePath, ["rev-parse", "HEAD"]).trim(),
  };
}

function writeTree(): string {
  return git(fixture!.workspacePath, ["write-tree"]).trim();
}

function head(): string {
  return git(fixture!.workspacePath, ["rev-parse", "HEAD"]).trim();
}

function currentBranch(): string {
  return git(fixture!.workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
}

describe("GitRepositoryService remote branch protection", () => {
  it("rejects direct commit and both push modes for a remotely protected dev branch", async () => {
    const { headSha } = await setupRepository({ branch: "dev" });
    const root = fixture!.workspacePath;
    git(root, ["remote", "add", "origin", "https://github.com/octo/repo.git"]);
    await writePolicy(fixture!.policyPath, [{
      ...makeWorkspacePolicy(root, { profile: "full-repo-write" }),
      sourceControl: { capabilities: ["git.commit.write", "git.remote.push", "github.repository.read"], accountOwners: [], additionalRepositories: [] },
    }]);
    const read = jest.fn(async (_owner: string, _repository: string, _branch: string, _context?: import("@vs-code-gpt/shared").OperationContext) => ({ exists: true, protected: true }));
    const service = await GitRepositoryService.create(await WorkspaceRegistry.load(fixture!.policyPath), read);
    await expect(service.commit({ workspaceId: "test", message: "blocked", expectedHeadSha: headSha, expectedIndexTreeSha: writeTree() }))
      .rejects.toMatchObject({ code: "GIT_PROTECTED_BRANCH" });
    for (const rebase of [undefined, { branch: "main", sha: "a".repeat(40) }]) {
      await expect(service.pushBranch({
        workspaceId: "test", branch: "dev", expectedLocalSha: headSha, expectedRemoteSha: headSha,
        ...(rebase === undefined ? {} : { rebaseOnto: rebase }),
      })).rejects.toMatchObject({ code: "GIT_PROTECTED_BRANCH" });
    }
    expect(read).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenCalledWith("octo", "repo", "dev", expect.any(Object));
    expect(head()).toBe(headSha);
  });

  it("commits a new branch when GitHub explicitly lacks plan support, only after confirming remote absence", async () => {
    const { headSha } = await setupRepository({ branch: "chore/add-ci" });
    const root = fixture!.workspacePath;
    git(root, ["remote", "add", "origin", "https://github.com/octo/repo.git"]);
    await writePolicy(fixture!.policyPath, [{
      ...makeWorkspacePolicy(root, { profile: "full-repo-write" }),
      sourceControl: { capabilities: ["git.commit.write", "github.repository.read"], accountOwners: [], additionalRepositories: [] },
    }]);
    await writeWorkspaceFile(root, "change.txt", "change");
    git(root, ["add", "change.txt"]);
    const input = { workspaceId: "test", message: "chore/add-ci", expectedHeadSha: headSha, expectedIndexTreeSha: writeTree() };
    const client = new GitHubHttpClient({
      credentialProvider: { getCredential: async () => ({ token: "unit-test-token", source: "gh-cli-user" }) },
      fetchImpl: (async (url) => {
        const endpoint = String(url);
        if (endpoint.endsWith("/rules/branches/chore%2Fadd-ci")) {
          return Response.json({ message: "Upgrade to GitHub Pro or make this repository public to enable this feature." }, { status: 403 });
        }
        if (endpoint.endsWith("/branches/chore%2Fadd-ci")) return Response.json({}, { status: 404 });
        return Response.json({ full_name: "octo/repo", visibility: "private", private: true, fork: false });
      }) as typeof fetch,
    });
    const runner = await HardenedGitProcessRunner.create();
    const remoteRead = jest.spyOn(runner, "remoteBranchSha")
      .mockResolvedValueOnce(headSha)
      .mockResolvedValueOnce(undefined);
    const service = new GitRepositoryService(await WorkspaceRegistry.load(fixture!.policyPath), runner, client.getBranchProtection.bind(client));
    await expect(service.commit(input)).rejects.toMatchObject({ code: "GIT_REMOTE_CHANGED" });
    expect(head()).toBe(headSha);
    expect(writeTree()).toBe(input.expectedIndexTreeSha);
    await expect(service.commit(input)).resolves.toMatchObject({ branch: "chore/add-ci" });
    expect(head()).not.toBe(headSha);
    expect(remoteRead).toHaveBeenCalledTimes(2);
  });

  it("allows a verified unprotected feature and rejects protection reads without workspace authorization", async () => {
    const { headSha } = await setupRepository({ branch: "feature/task" });
    const root = fixture!.workspacePath;
    git(root, ["remote", "add", "origin", "https://github.com/octo/repo.git"]);
    await writeWorkspaceFile(root, "change.txt", "change");
    git(root, ["add", "change.txt"]);
    const read = jest.fn(async () => ({ exists: true, protected: false }));
    const input = { workspaceId: "test", message: "feature/task", expectedHeadSha: headSha, expectedIndexTreeSha: writeTree() };
    const denied = await GitRepositoryService.create(await WorkspaceRegistry.load(fixture!.policyPath), read);
    await expect(denied.commit(input)).rejects.toMatchObject({ code: "SOURCE_CONTROL_CAPABILITY_DENIED" });
    expect(read).not.toHaveBeenCalled();
    await writePolicy(fixture!.policyPath, [{
      ...makeWorkspacePolicy(root, { profile: "full-repo-write" }),
      sourceControl: { capabilities: ["git.commit.write", "github.repository.read"], accountOwners: [], additionalRepositories: [] },
    }]);
    const service = await GitRepositoryService.create(await WorkspaceRegistry.load(fixture!.policyPath), read);
    await expect(service.commit(input)).resolves.toMatchObject({ branch: "feature/task" });
    expect(head()).not.toBe(headSha);
  });
});

describe("GitRepositoryService repository isolation", () => {
  it("fails closed when the selected workspace is nested inside a larger Git worktree", async () => {
    fixture = await createFixture({ profile: "full-repo-write" });
    const repositoryRoot = path.join(fixture.basePath, "repository");
    const nestedWorkspace = path.join(repositoryRoot, "workspace");
    await mkdir(nestedWorkspace, { recursive: true });
    initializeGitRepository(repositoryRoot);
    git(repositoryRoot, ["checkout", "-b", "feature/task4"]);
    await writeWorkspaceFile(nestedWorkspace, "inside.txt", "inside\n");
    await writeWorkspaceFile(repositoryRoot, "outside.txt", "outside\n");
    git(repositoryRoot, ["add", "."]);
    git(repositoryRoot, ["commit", "-m", "baseline"]);
    await writePolicy(fixture.policyPath, [
      makeWorkspacePolicy(nestedWorkspace, { profile: "full-repo-write" }),
    ]);
    const registry = await WorkspaceRegistry.load(fixture.policyPath);
    const service = await GitRepositoryService.create(registry);

    await expect(
      service.stagePaths({ workspaceId: "test", paths: ["inside.txt"] }),
    ).rejects.toMatchObject({ code: "NOT_GIT_REPOSITORY" });
    expect(git(repositoryRoot, ["diff", "--cached", "--name-only"]).trim()).toBe("");
  });
});

describe("GitRepositoryService isolated worktrees", () => {
  async function setupRemote() {
    const { service, headSha } = await setupRepository();
    const source = fixture!.workspacePath;
    const remote = path.join(fixture!.basePath, "origin.git");
    git(fixture!.basePath, ["init", "--bare", remote]);
    git(source, ["remote", "add", "origin", remote]);
    git(source, ["push", "origin", "main"]);
    await mkdir(path.join(source, ".worktrees"));
    return { service, headSha, source };
  }

  it("creates a detached, clean worktree from verified origin/main without changing dirty source", async () => {
    const { service, headSha, source } = await setupRemote();
    await writeWorkspaceFile(source, "base.txt", "unsaved local edit\n");
    await writeWorkspaceFile(source, "private-untracked.txt", "preserve me\n");

    const result = await service.createWorktree({
      workspaceId: "test",
      destination: ".worktrees/clean-main",
      expectedHeadSha: headSha,
      expectedRemoteSha: headSha,
    });
    const target = path.join(source, ".worktrees", "clean-main");
    expect(result).toEqual({
      root: ".", destination: ".worktrees/clean-main",
      previousHeadSha: headSha, headSha, detached: true, created: true,
    });
    expect(git(target, ["rev-parse", "HEAD"]).trim()).toBe(headSha);
    expect(git(target, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("HEAD");
    expect(git(target, ["status", "--porcelain"]).trim()).toBe("");
    expect(git(source, ["rev-parse", "HEAD"]).trim()).toBe(headSha);
    expect(await readFile(path.join(source, "base.txt"), "utf8")).toBe("unsaved local edit\n");
    expect(await readFile(path.join(source, "private-untracked.txt"), "utf8")).toBe("preserve me\n");
    expect((await readFile(path.join(target, "base.txt"), "utf8")).replace(/\r\n/gu, "\n")).toBe("base\n");
  });

  it("rejects a stale local SHA or different remote SHA without creating a destination", async () => {
    const { service, headSha, source } = await setupRemote();
    const input = { workspaceId: "test", destination: ".worktrees/clean-main",
      expectedHeadSha: headSha, expectedRemoteSha: headSha };
    await expect(service.createWorktree({ ...input, expectedHeadSha: "f".repeat(40) }))
      .rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    await expect(service.createWorktree({ ...input, expectedRemoteSha: "e".repeat(40) }))
      .rejects.toMatchObject({ code: "GIT_REMOTE_CHANGED" });
    await expect(readFile(path.join(source, ".worktrees/clean-main/.git"), "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
    expect(git(source, ["rev-parse", "HEAD"]).trim()).toBe(headSha);
  });

  it("rejects an existing destination, preserving its contents", async () => {
    const { service, headSha, source } = await setupRemote();
    await mkdir(path.join(source, ".worktrees/clean-main"));
    await writeWorkspaceFile(source, ".worktrees/clean-main/sentinel.txt", "keep this\n");
    await expect(service.createWorktree({
      workspaceId: "test", destination: ".worktrees/clean-main",
      expectedHeadSha: headSha, expectedRemoteSha: headSha,
    })).rejects.toMatchObject({ code: "GIT_BRANCH_CONFLICT" });
    expect(await readFile(path.join(source, ".worktrees/clean-main/sentinel.txt"), "utf8")).toBe("keep this\n");
  });

  it("rejects an invalid destination before any filesystem writes", async () => {
    const { service, headSha } = await setupRemote();
    for (const destination of ["../escape", ".worktrees/../escape", ".worktrees/a/b", ".worktrees/.git", "/tmp/escape"]) {
      await expect(service.createWorktree({
        workspaceId: "test", destination,
        expectedHeadSha: headSha, expectedRemoteSha: headSha,
      })).rejects.toThrow();
    }
  });

  it("rejects a symlinked worktree parent without touching the target", async () => {
    if (process.platform === "win32") return;
    const { service, headSha, source } = await setupRemote();
    const external = path.join(fixture!.basePath, "external");
    await mkdir(external);
    const linked = path.join(source, ".worktrees", "nested");
    await symlink(external, linked);
    await expect(service.createWorktree({
      workspaceId: "test", destination: ".worktrees/nested",
      expectedHeadSha: headSha, expectedRemoteSha: headSha,
    })).rejects.toMatchObject({ code: "GIT_BRANCH_CONFLICT" });
    expect(await readdir(external)).toEqual([]);
  });

  it("rejects a symlinked .worktrees parent before a fetch or write", async () => {
    if (process.platform === "win32") return;
    const { service, headSha, source } = await setupRemote();
    const external = path.join(fixture!.basePath, "external-parent");
    await mkdir(external);
    await rmdir(path.join(source, ".worktrees"));
    await symlink(external, path.join(source, ".worktrees"));
    await expect(service.createWorktree({
      workspaceId: "test", destination: ".worktrees/clean-main",
      expectedHeadSha: headSha, expectedRemoteSha: headSha,
    })).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
    expect(await readdir(external)).toEqual([]);
  });
  it("detaches a clean registered worktree at the same SHA, preserving its branch and ignored runtime", async () => {
    const { service, headSha, source } = await setupRemote();
    const destination = ".worktrees/old-main";
    const target = path.join(source, destination);
    git(source, ["switch", "-c", "feature/current"]);
    git(source, ["worktree", "add", target, "main"]);
    await writeWorkspaceFile(source, ".git/info/exclude", ".worktrees/\nruntime/\n");
    await writeWorkspaceFile(target, "runtime/keep.txt", "preserve\n");
    const input = { workspaceId: "test", destination, expectedSourceHeadSha: headSha,
      expectedWorktreeHeadSha: headSha, expectedBranch: "main" };

    await expect(service.detachWorktree(input)).resolves.toEqual({
      root: ".", destination, sourceHeadSha: headSha, headSha,
      previousBranch: "main", detached: true,
    });
    expect(git(target, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("HEAD");
    expect(git(target, ["rev-parse", "HEAD"]).trim()).toBe(headSha);
    expect(git(source, ["rev-parse", "refs/heads/main"]).trim()).toBe(headSha);
    expect(currentBranch()).toBe("feature/current");
    expect(await readFile(path.join(target, "runtime/keep.txt"), "utf8")).toBe("preserve\n");
    expect(await readFile(path.join(target, "base.txt"), "utf8")).toBe("base\n");
    git(source, ["switch", "main"]);
    expect(currentBranch()).toBe("main");
  });

  it("refuses detach for stale source, target or branch identity and for dirty worktrees", async () => {
    const { service, headSha, source } = await setupRemote();
    const destination = ".worktrees/old-feature";
    const target = path.join(source, destination);
    git(source, ["worktree", "add", "-b", "feature/old", target, headSha]);
    const input = { workspaceId: "test", destination, expectedSourceHeadSha: headSha,
      expectedWorktreeHeadSha: headSha, expectedBranch: "feature/old" };

    await expect(service.detachWorktree({ ...input, expectedSourceHeadSha: "f".repeat(40) }))
      .rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    await expect(service.detachWorktree({ ...input, expectedWorktreeHeadSha: "e".repeat(40) }))
      .rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    await expect(service.detachWorktree({ ...input, expectedBranch: "feature/wrong" }))
      .rejects.toMatchObject({ code: "GIT_BRANCH_CONFLICT" });
    await writeWorkspaceFile(target, "base.txt", "local change\n");
    await expect(service.detachWorktree(input)).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
    expect(await readFile(path.join(target, "base.txt"), "utf8")).toBe("local change\n");
    await writeWorkspaceFile(target, "base.txt", "base\n");
    await writeWorkspaceFile(target, "untracked.txt", "local file\n");
    await expect(service.detachWorktree(input)).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
    expect(git(target, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("feature/old");
    expect(await readFile(path.join(target, "untracked.txt"), "utf8")).toBe("local file\n");
  });

  it("removes only a registered clean worktree without changing a dirty source checkout", async () => {
    const { service, headSha, source } = await setupRemote();
    const destination = ".worktrees/clean-main";
    await service.createWorktree({ workspaceId: "test", destination,
      expectedHeadSha: headSha, expectedRemoteSha: headSha });
    const target = path.join(source, destination);
    await writeWorkspaceFile(source, "base.txt", "unsaved source change\n");
    await writeWorkspaceFile(source, "untracked-source.txt", "keep me\n");
    const removed = await service.removeWorktree({
      workspaceId: "test", destination,
      expectedSourceHeadSha: headSha, expectedWorktreeHeadSha: headSha,
    });
    expect(removed).toEqual({ root: ".", destination,
      sourceHeadSha: headSha, removedWorktreeHeadSha: headSha, removed: true });
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect(git(source, ["worktree", "list", "--porcelain"])).not.toContain(target);
    expect(head()).toBe(headSha);
    expect(await readFile(path.join(source, "base.txt"), "utf8")).toBe("unsaved source change\n");
    expect(await readFile(path.join(source, "untracked-source.txt"), "utf8")).toBe("keep me\n");
  });

  it("refuses a stale SHA, modified files, untracked files and ignored files", async () => {
    const { service, headSha, source } = await setupRemote();
    const destination = ".worktrees/clean-main";
    await service.createWorktree({ workspaceId: "test", destination,
      expectedHeadSha: headSha, expectedRemoteSha: headSha });
    const target = path.join(source, destination);
    const input = { workspaceId: "test", destination,
      expectedSourceHeadSha: headSha, expectedWorktreeHeadSha: headSha };
    await expect(service.removeWorktree({ ...input, expectedSourceHeadSha: "f".repeat(40) }))
      .rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    await expect(service.removeWorktree({ ...input, expectedWorktreeHeadSha: "e".repeat(40) }))
      .rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    await writeWorkspaceFile(target, "base.txt", "changed\n");
    await expect(service.removeWorktree(input)).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
    await writeWorkspaceFile(target, "base.txt", "base\n");
    await writeWorkspaceFile(target, "untracked.txt", "preserve\n");
    await expect(service.removeWorktree(input)).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
    await unlink(path.join(target, "untracked.txt"));
    await writeWorkspaceFile(source, ".git/info/exclude", "ignored-cache/\n");
    await mkdir(path.join(target, "ignored-cache"));
    await writeWorkspaceFile(target, "ignored-cache/cache.txt", "preserve\n");
    await expect(service.removeWorktree(input)).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
    expect(await readFile(path.join(target, "ignored-cache/cache.txt"), "utf8")).toBe("preserve\n");
  }, 120_000);

  it("prunes only allowlisted ignored build caches when explicitly requested", async () => {
    const { service, headSha, source } = await setupRemote();
    const destination = ".worktrees/clean-main";
    await service.createWorktree({ workspaceId: "test", destination,
      expectedHeadSha: headSha, expectedRemoteSha: headSha });
    const target = path.join(source, destination);
    await writeWorkspaceFile(source, ".git/info/exclude", "node_modules/\npackages/*/dist/\n");
    await writeWorkspaceFile(target, "node_modules/cache.txt", "generated\n");
    await writeWorkspaceFile(target, "packages/mcp-core/dist/index.js", "generated\n");

    await expect(service.removeWorktree({ workspaceId: "test", destination,
      expectedSourceHeadSha: headSha, expectedWorktreeHeadSha: headSha,
    })).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });

    const removed = await service.removeWorktree({ workspaceId: "test", destination,
      expectedSourceHeadSha: headSha, expectedWorktreeHeadSha: headSha,
      pruneGeneratedArtifacts: true,
    });
    expect(removed.removed).toBe(true);
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes only an explicitly approved missing worktree registration and preserves its branch", async () => {
    const { service, headSha, source } = await setupRemote();
    const destination = ".worktrees/missing-checkout";
    const target = path.join(source, destination);
    git(source, ["worktree", "add", "-b", "feature/missing", target, headSha]);
    await rm(target, { recursive: true });
    const input = { workspaceId: "test", destination, expectedSourceHeadSha: headSha, expectedWorktreeHeadSha: headSha };
    await expect(service.removeWorktree(input)).rejects.toMatchObject({ code: "GIT_BRANCH_CONFLICT" });
    await expect(service.removeWorktree({ ...input, expectedWorktreeHeadSha: "f".repeat(40), pruneMissingRegistration: true }))
      .rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    const removed = await service.removeWorktree({ ...input, pruneMissingRegistration: true });
    expect(removed).toMatchObject({ removed: true, removedMissingRegistration: true, removedWorktreeHeadSha: headSha });
    expect(git(source, ["worktree", "list", "--porcelain"])).not.toContain(target);
    expect(git(source, ["rev-parse", "refs/heads/feature/missing"]).trim()).toBe(headSha);
  });

  it("refuses a missing-registration request when the checkout still exists", async () => {
    const { service, headSha, source } = await setupRemote();
    const destination = ".worktrees/still-present";
    await service.createWorktree({ workspaceId: "test", destination, expectedHeadSha: headSha, expectedRemoteSha: headSha });
    await expect(service.removeWorktree({ workspaceId: "test", destination,
      expectedSourceHeadSha: headSha, expectedWorktreeHeadSha: headSha, pruneMissingRegistration: true }))
      .rejects.toMatchObject({ code: "GIT_BRANCH_CONFLICT" });
    expect(await readFile(path.join(source, destination, "base.txt"), "utf8")).toContain("base");
  });

  it("prunes exactly approved ignored historical files together with known caches", async () => {
    if (process.platform !== "linux") return;
    const { headSha, source } = await setupRemote();
    await writePolicy(fixture!.policyPath, [{ ...makeWorkspacePolicy(source, { profile: "full-repo-write" }), allowWrites: ["."] }]);
    const service = await GitRepositoryService.create(await WorkspaceRegistry.load(fixture!.policyPath));
    const destination = ".worktrees/historical";
    await service.createWorktree({ workspaceId: "test", destination, expectedHeadSha: headSha, expectedRemoteSha: headSha });
    const target = path.join(source, destination);
    await writeWorkspaceFile(source, ".git/info/exclude", "node_modules/\n.codex/\nruntime/\n");
    await writeWorkspaceFile(target, "node_modules/cache.txt", "generated\n");
    await writeWorkspaceFile(target, ".codex/HANDOFF.md", "historical\n");
    const input = { workspaceId: "test", destination, expectedSourceHeadSha: headSha, expectedWorktreeHeadSha: headSha,
      pruneGeneratedArtifacts: true, pruneIgnoredFiles: [{ path: ".codex/HANDOFF.md",
        expectedSha256: createHash("sha256").update("historical\n").digest("hex") }] };
    await writeWorkspaceFile(target, ".codex/UNKNOWN.md", "not approved\n");
    await expect(service.removeWorktree(input)).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
    await unlink(path.join(target, ".codex/UNKNOWN.md"));
    await writeWorkspaceFile(target, "runtime/keep.txt", "runtime\n");
    await expect(service.removeWorktree({ ...input, pruneIgnoredFiles: [...input.pruneIgnoredFiles,
      { path: "runtime/keep.txt", expectedSha256: createHash("sha256").update("runtime\n").digest("hex") }] })).rejects.toThrow();
    expect(await readFile(path.join(target, "runtime/keep.txt"), "utf8")).toBe("runtime\n");
    await unlink(path.join(target, "runtime/keep.txt"));
    await expect(service.removeWorktree(input)).rejects.toMatchObject({ code: "BLOCKED_PATH" });
    expect((await lstat(path.join(target, "runtime"))).isDirectory()).toBe(true);
    await rmdir(path.join(target, "runtime"));
    await expect(service.removeWorktree({ ...input, pruneIgnoredFiles: [{ path: input.pruneIgnoredFiles[0]!.path, expectedSha256: "f".repeat(64) }] }))
      .rejects.toThrow();
    expect(await readFile(path.join(target, "node_modules/cache.txt"), "utf8")).toBe("generated\n");
    expect(await readFile(path.join(target, ".codex/HANDOFF.md"), "utf8")).toBe("historical\n");
    await expect(service.removeWorktree(input)).resolves.toMatchObject({ removed: true });
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not prune any generated cache when protected ignored data is present", async () => {
    const { service, headSha, source } = await setupRemote();
    const destination = ".worktrees/clean-main";
    await service.createWorktree({ workspaceId: "test", destination,
      expectedHeadSha: headSha, expectedRemoteSha: headSha });
    const target = path.join(source, destination);
    await writeWorkspaceFile(source, ".git/info/exclude", "node_modules/\n.codex/\n");
    await writeWorkspaceFile(target, "node_modules/cache.txt", "preserve until safe\n");
    await writeWorkspaceFile(target, ".codex/HANDOFF.md", "historical data\n");
    await expect(service.removeWorktree({ workspaceId: "test", destination,
      expectedSourceHeadSha: headSha, expectedWorktreeHeadSha: headSha,
      pruneGeneratedArtifacts: true,
    })).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
    expect(await readFile(path.join(target, "node_modules/cache.txt"), "utf8")).toBe("preserve until safe\n");
    expect(await readFile(path.join(target, ".codex/HANDOFF.md"), "utf8")).toBe("historical data\n");
  });

  it("does not prune with untracked source files inside the worktree", async () => {
    const { service, headSha, source } = await setupRemote();
    const destination = ".worktrees/clean-main";
    await service.createWorktree({ workspaceId: "test", destination,
      expectedHeadSha: headSha, expectedRemoteSha: headSha });
    const target = path.join(source, destination);
    await writeWorkspaceFile(source, ".git/info/exclude", "node_modules/\n");
    await writeWorkspaceFile(target, "node_modules/cache.txt", "cache\n");
    await writeWorkspaceFile(target, "user-data.txt", "retain\n");
    await expect(service.removeWorktree({ workspaceId: "test", destination,
      expectedSourceHeadSha: headSha, expectedWorktreeHeadSha: headSha,
      pruneGeneratedArtifacts: true,
    })).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
    expect(await readFile(path.join(target, "node_modules/cache.txt"), "utf8")).toBe("cache\n");
  });

  it("preserves tracked files co-located with ignored generated output", async () => {
    const { service, source } = await setupRemote();
    await writeWorkspaceFile(source, "packages/mcp-core/dist/tracked.txt", "tracked data\n");
    git(source, ["add", "packages/mcp-core/dist/tracked.txt"]);
    git(source, ["commit", "-m", "tracked artifact fixture"]);
    git(source, ["push", "origin", "main"]);
    const updatedHead = head();
    const destination = ".worktrees/clean-main";
    await service.createWorktree({ workspaceId: "test", destination,
      expectedHeadSha: updatedHead, expectedRemoteSha: updatedHead });
    const target = path.join(source, destination);
    await writeWorkspaceFile(source, ".git/info/exclude", "packages/*/dist/\n");
    await writeWorkspaceFile(target, "packages/mcp-core/dist/generated.js", "ignored\n");
    await expect(service.removeWorktree({ workspaceId: "test", destination,
      expectedSourceHeadSha: updatedHead, expectedWorktreeHeadSha: updatedHead,
      pruneGeneratedArtifacts: true,
    })).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
    expect((await readFile(path.join(target, "packages/mcp-core/dist/tracked.txt"), "utf8")).replace(/\r\n/gu, "\n")).toBe("tracked data\n");
    expect(await readFile(path.join(target, "packages/mcp-core/dist/generated.js"), "utf8")).toBe("ignored\n");
  });

  it("blocks symlinked generated directories before deleting external files", async () => {
    if (process.platform === "win32") return;
    const { service, headSha, source } = await setupRemote();
    const destination = ".worktrees/clean-main";
    await service.createWorktree({ workspaceId: "test", destination,
      expectedHeadSha: headSha, expectedRemoteSha: headSha });
    const target = path.join(source, destination);
    const external = path.join(fixture!.basePath, "external-cache");
    await mkdir(external);
    await writeWorkspaceFile(external, "sentinel.txt", "never delete\n");
    await writeWorkspaceFile(source, ".git/info/exclude", "node_modules\n");
    await symlink(external, path.join(target, "node_modules"), "dir");
    await expect(service.removeWorktree({ workspaceId: "test", destination,
      expectedSourceHeadSha: headSha, expectedWorktreeHeadSha: headSha,
      pruneGeneratedArtifacts: true,
    })).rejects.toMatchObject({ code: "INVALID_PATH" });
    expect(await readFile(path.join(external, "sentinel.txt"), "utf8")).toBe("never delete\n");
  });

  it("rejects a missing Git marker, unsafe destination or target registration", async () => {
    const { service, headSha, source } = await setupRemote();
    const destination = ".worktrees/clean-main";
    const input = { workspaceId: "test", destination,
      expectedSourceHeadSha: headSha, expectedWorktreeHeadSha: headSha };
    await expect(service.removeWorktree(input)).rejects.toMatchObject({ code: "GIT_BRANCH_CONFLICT" });
    await service.createWorktree({ workspaceId: "test", destination,
      expectedHeadSha: headSha, expectedRemoteSha: headSha });
    await unlink(path.join(source, destination, ".git"));
    await expect(service.removeWorktree(input)).rejects.toMatchObject({ code: "GIT_BRANCH_CONFLICT" });
    for (const bad of ["../outside", ".worktrees/../escape", ".worktrees/a/b", ".worktrees/.git"]) {
      await expect(service.removeWorktree({ ...input, destination: bad })).rejects.toThrow();
    }
    expect(await readFile(path.join(source, destination, "base.txt"), "utf8")).toContain("base");
  });

});

describe("GitRepositoryService native branch deletion", () => {
  const input = (headSha: string, branch = "feature/obsolete") => ({
    workspaceId: "test", branch, scope: "local" as const,
    expectedBranchSha: headSha, baseBranch: "main", expectedBaseSha: headSha,
  });

  it("deletes only the exact integrated local branch and reports an already absent ref", async () => {
    const { service, headSha } = await setupRepository();
    const root = fixture!.workspacePath;
    git(root, ["branch", "feature/obsolete", headSha]);
    await expect(service.deleteBranch(input(headSha))).resolves.toMatchObject({ status: "completed", alreadyAbsent: false });
    expect(git(root, ["branch", "--list", "feature/obsolete"]).trim()).toBe("");
    await expect(service.deleteBranch(input(headSha))).resolves.toMatchObject({ status: "completed", alreadyAbsent: true });
    expect(head()).toBe(headSha);
  });

  it("preserves protected, checked-out, stale and unintegrated refs", async () => {
    const { service, headSha } = await setupRepository();
    const root = fixture!.workspacePath;
    await expect(service.deleteBranch(input(headSha, "main"))).rejects.toMatchObject({ code: "GIT_PROTECTED_BRANCH" });
    git(root, ["checkout", "-b", "feature/obsolete"]);
    await expect(service.deleteBranch(input(headSha))).rejects.toMatchObject({ code: "GIT_BRANCH_CONFLICT" });
    await writeWorkspaceFile(root, "unique.txt", "unique");
    git(root, ["add", "unique.txt"]);
    git(root, ["commit", "-m", "unique"]);
    const uniqueSha = head();
    git(root, ["checkout", "main"]);
    await expect(service.deleteBranch(input(headSha))).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    await expect(service.deleteBranch({ ...input(headSha), expectedBranchSha: uniqueSha })).rejects.toMatchObject({ code: "GIT_BRANCH_CONFLICT" });
    expect(git(root, ["rev-parse", "refs/heads/feature/obsolete"]).trim()).toBe(uniqueSha);
  });

  it("recognizes a feature integrated by rebase with identical patches", async () => {
    const { service } = await setupRepository();
    const root = fixture!.workspacePath;
    git(root, ["checkout", "-b", "feature/obsolete"]);
    await writeWorkspaceFile(root, "feature.txt", "feature");
    git(root, ["add", "feature.txt"]);
    git(root, ["commit", "-m", "feature"]);
    const featureSha = head();
    git(root, ["checkout", "main"]);
    await writeWorkspaceFile(root, "other.txt", "other");
    git(root, ["add", "other.txt"]);
    git(root, ["commit", "-m", "other"]);
    git(root, ["cherry-pick", featureSha]);
    const baseSha = head();
    await expect(service.deleteBranch({ ...input(baseSha), expectedBranchSha: featureSha })).resolves.toMatchObject({ status: "completed", alreadyAbsent: false });
  });

  it("recognizes an exact multi-commit squash and refuses whitespace-different changes", async () => {
    const { service } = await setupRepository();
    const root = fixture!.workspacePath;
    git(root, ["checkout", "-b", "feature/obsolete"]);
    await writeWorkspaceFile(root, "feature.txt", "one\n");
    git(root, ["add", "feature.txt"]);
    git(root, ["commit", "-m", "one"]);
    await writeWorkspaceFile(root, "feature.txt", "one\ntwo\n");
    git(root, ["add", "feature.txt"]);
    git(root, ["commit", "-m", "two"]);
    const featureSha = head();
    git(root, ["checkout", "main"]);
    await writeWorkspaceFile(root, "feature.txt", "one\n two\n");
    git(root, ["add", "feature.txt"]);
    git(root, ["commit", "-m", "different whitespace"]);
    await expect(service.deleteBranch({ ...input(head()), expectedBranchSha: featureSha })).rejects.toMatchObject({ code: "GIT_BRANCH_CONFLICT" });
    // Return the file to its fork state before an exact squash-equivalent commit.
    git(root, ["revert", "--no-edit", "HEAD"]);
    await writeWorkspaceFile(root, "feature.txt", "one\ntwo\n");
    git(root, ["add", "feature.txt"]);
    git(root, ["commit", "-m", "squash feature"]);
    await expect(service.deleteBranch({ ...input(head()), expectedBranchSha: featureSha })).resolves.toMatchObject({ status: "completed", alreadyAbsent: false });
  });

  it("preserves branches checked out in another worktree", async () => {
    const { service, headSha } = await setupRepository();
    const root = fixture!.workspacePath;
    git(root, ["branch", "feature/obsolete", headSha]);
    git(root, ["worktree", "add", path.join(fixture!.basePath, "linked"), "feature/obsolete"]);
    await expect(service.deleteBranch(input(headSha))).rejects.toMatchObject({ code: "GIT_BRANCH_CONFLICT" });
    expect(git(root, ["rev-parse", "refs/heads/feature/obsolete"]).trim()).toBe(headSha);
  });

  it("refuses to infer integration from replacement objects", async () => {
    const { service, headSha } = await setupRepository();
    const root = fixture!.workspacePath;
    git(root, ["checkout", "-b", "feature/obsolete"]);
    await writeWorkspaceFile(root, "unique.txt", "unique");
    git(root, ["add", "unique.txt"]);
    git(root, ["commit", "-m", "unique"]);
    const featureSha = head();
    git(root, ["checkout", "main"]);
    git(root, ["commit", "--allow-empty", "-m", "base"]);
    const baseSha = head();
    git(root, ["replace", baseSha, featureSha]);
    await expect(service.deleteBranch({ ...input(baseSha), expectedBranchSha: featureSha })).rejects.toMatchObject({ code: "GIT_BRANCH_CONFLICT" });
    expect(git(root, ["rev-parse", "refs/heads/feature/obsolete"]).trim()).toBe(featureSha);
  });

  it("reconciles a lost remote deletion response without a second mutation", async () => {
    const { registry, headSha } = await setupRepository();
    const root = fixture!.workspacePath;
    const remote = path.join(fixture!.basePath, "remote.git");
    git(fixture!.basePath, ["init", "--bare", remote]);
    git(root, ["remote", "add", "origin", remote]);
    git(root, ["branch", "feature/obsolete", headSha]);
    git(root, ["push", "origin", "main", "feature/obsolete"]);
    git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    const runner = await HardenedGitProcessRunner.create();
    const remove = runner.deleteRemoteBranch.bind(runner);
    const deletion = jest.spyOn(runner, "deleteRemoteBranch").mockImplementation(async (...args) => {
      await remove(...args);
      throw new AppError("GIT_ERROR", "Response lost", { details: { outcome: "unknown" } });
    });
    const service = new GitRepositoryService(registry, runner);
    await expect(service.deleteBranch({ ...input(headSha), scope: "remote" })).resolves.toMatchObject({ status: "completed", alreadyAbsent: false });
    expect(deletion).toHaveBeenCalledTimes(1);
    expect(git(root, ["ls-remote", "--heads", "origin", "refs/heads/feature/obsolete"]).trim()).toBe("");
  });

  it("does not delete a remote branch advanced concurrently after the preflight", async () => {
    const { registry, headSha } = await setupRepository();
    const root = fixture!.workspacePath;
    const remote = path.join(fixture!.basePath, "remote.git");
    git(fixture!.basePath, ["init", "--bare", remote]);
    git(root, ["remote", "add", "origin", remote]);
    git(root, ["branch", "feature/obsolete", headSha]);
    git(root, ["push", "origin", "main", "feature/obsolete"]);
    git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    git(root, ["commit", "--allow-empty", "-m", "concurrent"]);
    const nextSha = head();
    git(root, ["push", "origin", nextSha + ":refs/heads/fixture-next"]);
    const runner = await HardenedGitProcessRunner.create();
    const remove = runner.deleteRemoteBranch.bind(runner);
    const deletion = jest.spyOn(runner, "deleteRemoteBranch").mockImplementation(async (...args) => {
      git(remote, ["update-ref", "refs/heads/feature/obsolete", nextSha, headSha]);
      return remove(...args);
    });
    const service = new GitRepositoryService(registry, runner);
    await expect(service.deleteBranch({ ...input(headSha), scope: "remote" })).rejects.toMatchObject({ code: "SOURCE_CONTROL_RECONCILIATION_REQUIRED" });
    expect(deletion).toHaveBeenCalledTimes(1);
    expect(git(remote, ["rev-parse", "refs/heads/feature/obsolete"]).trim()).toBe(nextSha);
  });

  it("deletes an integrated remote ref with a SHA lease without deleting the local ref", async () => {
    const { service, headSha } = await setupRepository();
    const root = fixture!.workspacePath;
    const remote = path.join(fixture!.basePath, "remote.git");
    git(fixture!.basePath, ["init", "--bare", remote]);
    git(root, ["remote", "add", "origin", remote]);
    git(root, ["branch", "feature/obsolete", headSha]);
    git(root, ["push", "origin", "main", "feature/obsolete"]);
    git(remote, ["symbolic-ref", "HEAD", "refs/heads/feature/obsolete"]);
    const request = { ...input(headSha), scope: "remote" as const };
    await expect(service.deleteBranch(request)).rejects.toMatchObject({ code: "GIT_PROTECTED_BRANCH" });
    git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    await expect(service.deleteBranch({ ...request, expectedBranchSha: "f".repeat(40) })).rejects.toMatchObject({ code: "GIT_REMOTE_CHANGED" });
    await expect(service.deleteBranch(request)).resolves.toMatchObject({ status: "completed", alreadyAbsent: false });
    expect(git(root, ["ls-remote", "--heads", "origin", "refs/heads/feature/obsolete"]).trim()).toBe("");
    expect(git(root, ["rev-parse", "refs/heads/feature/obsolete"]).trim()).toBe(headSha);
    await expect(service.deleteBranch(request)).resolves.toMatchObject({ status: "completed", alreadyAbsent: true });
  });
});

describe("GitRepositoryService create/stage/unstage", () => {
  it("rejects stale create-branch HEAD and existing branch, but allows feature branch from main", async () => {
    const { service, headSha } = await setupRepository();

    await expect(
      service.createBranch({
        workspaceId: "test",
        branch: "feature/stale",
        expectedHeadSha: "f".repeat(40),
      }),
    ).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });

    const created = await service.createBranch({
      workspaceId: "test",
      branch: "feature/task4",
      expectedHeadSha: headSha,
    });
    expect(created).toEqual({
      root: ".",
      branch: "feature/task4",
      headSha,
    });
    expect(currentBranch()).toBe("feature/task4");

    git(fixture!.workspacePath, ["checkout", "main"]);
    await expect(
      service.createBranch({
        workspaceId: "test",
        branch: "feature/task4",
        expectedHeadSha: headSha,
      }),
    ).rejects.toMatchObject({ code: "GIT_BRANCH_CONFLICT" });
  });

  it("stages only explicit authorized paths and returns the index tree SHA", async () => {
    const { service } = await setupRepository({ branch: "feature/task4" });
    await writeWorkspaceFile(fixture!.workspacePath, "a.txt", "a\n");
    await writeWorkspaceFile(fixture!.workspacePath, "b.txt", "b\n");

    const expectedHeadSha = head();
    const result = await service.stagePaths({
      workspaceId: "test",
      paths: ["a.txt"],
      expectedHeadSha,
      requireCleanIndex: true,
    });

    expect(result.paths).toEqual(["a.txt"]);
    expect(result.headSha).toBe(head());
    expect(result.indexTreeSha).toMatch(/^[a-f0-9]{40}$/u);
    expect(git(fixture!.workspacePath, ["diff", "--cached", "--name-only"]).trim()).toBe(
      "a.txt",
    );
  });

  it("checks HEAD and a clean index before staging explicit commit paths", async () => {
    const { service } = await setupRepository({ branch: "feature/task4" });
    await writeWorkspaceFile(fixture!.workspacePath, "a.txt", "a\n");
    await writeWorkspaceFile(fixture!.workspacePath, "b.txt", "b\n");
    git(fixture!.workspacePath, ["add", "b.txt"]);
    const expectedHeadSha = head();

    await expect(
      service.stagePaths({
        workspaceId: "test",
        paths: ["a.txt"],
        expectedHeadSha,
        requireCleanIndex: true,
      }),
    ).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
    expect(
      git(fixture!.workspacePath, ["diff", "--cached", "--name-only"]).trim(),
    ).toBe("b.txt");

    git(fixture!.workspacePath, ["restore", "--staged", "b.txt"]);
    await expect(
      service.stagePaths({
        workspaceId: "test",
        paths: ["a.txt"],
        expectedHeadSha: "f".repeat(40),
        requireCleanIndex: true,
      }),
    ).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    expect(
      git(fixture!.workspacePath, ["diff", "--cached", "--name-only"]).trim(),
    ).toBe("");
  });

  it("blocks mandatory private paths before staging", async () => {
    const { service } = await setupRepository({ branch: "feature/task4" });
    await writeWorkspaceFile(fixture!.workspacePath, ".env", "TOP_SECRET=value\n");

    await expect(
      service.stagePaths({ workspaceId: "test", paths: [".env"] }),
    ).rejects.toMatchObject({ code: "BLOCKED_PATH" });
    expect(git(fixture!.workspacePath, ["diff", "--cached", "--name-only"]).trim()).toBe("");
  });

  it("unstages only explicit paths after exact HEAD and index checks", async () => {
    const { service } = await setupRepository({ branch: "feature/task4" });
    await writeWorkspaceFile(fixture!.workspacePath, "a.txt", "a\n");
    await writeWorkspaceFile(fixture!.workspacePath, "b.txt", "b\n");
    git(fixture!.workspacePath, ["add", "a.txt", "b.txt"]);
    const expectedHeadSha = head();
    const expectedIndexTreeSha = writeTree();

    await expect(
      service.unstagePaths({
        workspaceId: "test",
        paths: ["a.txt"],
        expectedHeadSha: "e".repeat(40),
        expectedIndexTreeSha,
      }),
    ).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    await expect(
      service.unstagePaths({
        workspaceId: "test",
        paths: ["a.txt"],
        expectedHeadSha,
        expectedIndexTreeSha: "d".repeat(40),
      }),
    ).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });

    const result = await service.unstagePaths({
      workspaceId: "test",
      paths: ["a.txt"],
      expectedHeadSha,
      expectedIndexTreeSha,
    });
    expect(result.paths).toEqual(["a.txt"]);
    expect(git(fixture!.workspacePath, ["diff", "--cached", "--name-only"]).trim()).toBe(
      "b.txt",
    );
  });
});

describe("GitRepositoryService commit", () => {
  it("blocks commit on protected main before creating a commit", async () => {
    const { service, headSha } = await setupRepository();
    await writeWorkspaceFile(fixture!.workspacePath, "base.txt", "changed\n");
    git(fixture!.workspacePath, ["add", "base.txt"]);
    const before = head();

    await expect(
      service.commit({
        workspaceId: "test",
        message: "blocked",
        expectedHeadSha: headSha,
        expectedIndexTreeSha: writeTree(),
      }),
    ).rejects.toMatchObject({ code: "GIT_PROTECTED_BRANCH" });
    expect(head()).toBe(before);
  });

  it("checks expected HEAD and index tree before a normal commit", async () => {
    const { service } = await setupRepository({ branch: "feature/task4" });
    await writeWorkspaceFile(fixture!.workspacePath, "base.txt", "changed\n");
    git(fixture!.workspacePath, ["add", "base.txt"]);
    const expectedHeadSha = head();
    const expectedIndexTreeSha = writeTree();

    await expect(
      service.commit({
        workspaceId: "test",
        message: "stale head",
        expectedHeadSha: "a".repeat(40),
        expectedIndexTreeSha,
      }),
    ).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    await expect(
      service.commit({
        workspaceId: "test",
        message: "stale index",
        expectedHeadSha,
        expectedIndexTreeSha: "b".repeat(40),
      }),
    ).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });

    const result = await service.commit({
      workspaceId: "test",
      message: "feat: typed git commit",
      expectedHeadSha,
      expectedIndexTreeSha,
    });
    expect(result.root).toBe(".");
    expect(result.branch).toBe("feature/task4");
    expect(result.commitSha).toBe(head());
    expect(result.commitSha).not.toBe(expectedHeadSha);
  });
});

describe("GitRepositoryService fast-forward merge", () => {
  async function prepareFastForward(): Promise<{
    service: GitRepositoryService;
    targetSha: string;
    sourceSha: string;
  }> {
    const { service } = await setupRepository();
    git(fixture!.workspacePath, ["checkout", "-b", "dev"]);
    const targetSha = head();
    git(fixture!.workspacePath, ["checkout", "-b", "feature/source"]);
    await writeWorkspaceFile(fixture!.workspacePath, "feature.txt", "feature\n");
    git(fixture!.workspacePath, ["add", "feature.txt"]);
    git(fixture!.workspacePath, ["commit", "-m", "feature commit"]);
    const sourceSha = head();
    git(fixture!.workspacePath, ["checkout", "dev"]);
    return { service, targetSha, sourceSha };
  }

  it("fast-forwards only when target/source SHAs and cleanliness match", async () => {
    const { service, targetSha, sourceSha } = await prepareFastForward();

    await expect(
      service.mergeBranch({
        workspaceId: "test",
        sourceBranch: "feature/source",
        expectedTargetHeadSha: "a".repeat(40),
        expectedSourceHeadSha: sourceSha,
      }),
    ).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    await expect(
      service.mergeBranch({
        workspaceId: "test",
        sourceBranch: "feature/source",
        expectedTargetHeadSha: targetSha,
        expectedSourceHeadSha: "b".repeat(40),
      }),
    ).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });

    const result = await service.mergeBranch({
      workspaceId: "test",
      sourceBranch: "feature/source",
      expectedTargetHeadSha: targetSha,
      expectedSourceHeadSha: sourceSha,
    });
    expect(result).toEqual({
      root: ".",
      branch: "dev",
      previousHeadSha: targetSha,
      headSha: sourceSha,
      sourceHeadSha: sourceSha,
      fastForwarded: true,
    });
    expect(head()).toBe(sourceSha);
  });

  it("enforces dirty/non-fast-forward guards and permits exact fast-forward to main", async () => {
    const { service, targetSha, sourceSha } = await prepareFastForward();
    await writeWorkspaceFile(fixture!.workspacePath, "base.txt", "dirty\n");
    await expect(
      service.mergeBranch({
        workspaceId: "test",
        sourceBranch: "feature/source",
        expectedTargetHeadSha: targetSha,
        expectedSourceHeadSha: sourceSha,
      }),
    ).rejects.toMatchObject({ code: "GIT_MERGE_NOT_FAST_FORWARD" });

    git(fixture!.workspacePath, ["checkout", "--", "base.txt"]);
    await writeWorkspaceFile(fixture!.workspacePath, "dev.txt", "dev\n");
    git(fixture!.workspacePath, ["add", "dev.txt"]);
    git(fixture!.workspacePath, ["commit", "-m", "diverge dev"]);
    await expect(
      service.mergeBranch({
        workspaceId: "test",
        sourceBranch: "feature/source",
        expectedTargetHeadSha: head(),
        expectedSourceHeadSha: sourceSha,
      }),
    ).rejects.toMatchObject({ code: "GIT_MERGE_NOT_FAST_FORWARD" });

    git(fixture!.workspacePath, ["checkout", "main"]);
    const mainSha = head();
    await expect(service.mergeBranch({
      workspaceId: "test",
      sourceBranch: "feature/source",
      expectedTargetHeadSha: "f".repeat(40),
      expectedSourceHeadSha: sourceSha,
    })).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });

    const merged = await service.mergeBranch({
      workspaceId: "test",
      sourceBranch: "feature/source",
      expectedTargetHeadSha: mainSha,
      expectedSourceHeadSha: sourceSha,
    });
    expect(merged).toEqual({
      root: ".",
      branch: "main",
      previousHeadSha: mainSha,
      headSha: sourceSha,
      sourceHeadSha: sourceSha,
      fastForwarded: true,
    });
    expect(head()).toBe(sourceSha);
  });
});

describe("GitRepositoryService explicit stash", () => {
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

  async function setupStash() {
    const { headSha } = await setupRepository({ branch: "feature/stash" });
    const root = fixture!.workspacePath;
    await writePolicy(fixture!.policyPath, [{
      ...makeWorkspacePolicy(root, { profile: "full-repo-write" }),
      allowWrites: ["."],
    }]);
    const service = await GitRepositoryService.create(await WorkspaceRegistry.load(fixture!.policyPath));
    await writeWorkspaceFile(root, ".git/info/exclude", "runtime/\n");
    await writeWorkspaceFile(root, "runtime/keep.txt", "ignored\n");
    await writeWorkspaceFile(root, "base.txt", "staged\n");
    git(root, ["add", "base.txt"]);
    await writeWorkspaceFile(root, "base.txt", "unstaged\n");
    await writeWorkspaceFile(root, "note[1].txt", "untracked\n");
    const input: GitStashPathsInput = {
      workspaceId: "test", expectedHeadSha: headSha, expectedBranch: "feature/stash",
      expectedIndexTreeSha: writeTree(), expectedStashSha: null,
      files: [{ path: "base.txt", status: "MM", expectedSha256: sha256("unstaged\n") },
        { path: "note[1].txt", status: "??", expectedSha256: sha256("untracked\n") }],
    };
    return { service, root, input };
  }

  it("preserves staged, unstaged and explicit untracked files in one native stash without touching ignored files", async () => {
    const { service, root, input } = await setupStash();
    const result = await service.stashPaths(input);
    expect(result).toMatchObject({ root: ".", branch: input.expectedBranch, headSha: input.expectedHeadSha,
      paths: ["base.txt", "note[1].txt"], previousStashSha: null, stashSha: expect.stringMatching(/^[a-f0-9]{40}$/u) });
    expect(git(root, ["rev-parse", "refs/stash"]).trim()).toBe(result.stashSha);
    expect(git(root, ["status", "--porcelain"]).trim()).toBe("");
    expect(await readFile(path.join(root, "runtime/keep.txt"), "utf8")).toBe("ignored\n");
    expect(head()).toBe(input.expectedHeadSha);
    expect(currentBranch()).toBe(input.expectedBranch);
    git(root, ["stash", "apply", "--index", result.stashSha]);
    expect(await readFile(path.join(root, "base.txt"), "utf8")).toBe("unstaged\n");
    expect(git(root, ["show", ":base.txt"])).toBe("staged\n");
    expect(await readFile(path.join(root, "note[1].txt"), "utf8")).toBe("untracked\n");
  });

  it("preserves Git's native CRLF checkout and LF index semantics with autocrlf enabled", async () => {
    const { service, root, input } = await setupStash();
    git(root, ["config", "core.autocrlf", "true"]);
    await writeWorkspaceFile(root, "base.txt", "unstaged\r\n");
    await writeWorkspaceFile(root, "note[1].txt", "untracked\r\n");
    const result = await service.stashPaths({ ...input, files: [
      { path: "base.txt", status: "MM", expectedSha256: sha256("unstaged\r\n") },
      { path: "note[1].txt", status: "??", expectedSha256: sha256("untracked\r\n") },
    ] });
    git(root, ["stash", "apply", "--index", result.stashSha]);
    expect(await readFile(path.join(root, "base.txt"), "utf8")).toBe("unstaged\r\n");
    expect(git(root, ["show", ":base.txt"])).toBe("staged\n");
    expect(await readFile(path.join(root, "note[1].txt"), "utf8")).toBe("untracked\r\n");
  });

  it("preserves a previously existing stash and checkpoints an explicit deletion", async () => {
    const { service, root, input } = await setupStash();
    const first = await service.stashPaths(input);
    await unlink(path.join(root, "base.txt"));
    const deletion: GitStashPathsInput = {
      ...input, expectedIndexTreeSha: writeTree(), expectedStashSha: first.stashSha,
      files: [{ path: "base.txt", status: " D", expectedSha256: null }],
    };
    const second = await service.stashPaths(deletion);
    expect(second.previousStashSha).toBe(first.stashSha);
    expect(second.stashSha).not.toBe(first.stashSha);
    expect(git(root, ["rev-parse", "stash@{1}"]).trim()).toBe(first.stashSha);
    expect(await readFile(path.join(root, "base.txt"), "utf8")).toBe("base\n");
    git(root, ["stash", "apply", "--index", second.stashSha]);
    await expect(lstat(path.join(root, "base.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(root, "runtime/keep.txt"), "utf8")).toBe("ignored\n");
  });

  it("refuses incomplete inventory, stale hashes, index, branch and stash CAS without clearing changes", async () => {
    const { service, root, input } = await setupStash();
    for (const invalid of [
      { ...input, files: input.files.slice(0, 1) },
      { ...input, expectedIndexTreeSha: "a".repeat(40) },
      { ...input, expectedHeadSha: "b".repeat(40) },
      { ...input, expectedBranch: "feature/wrong" },
      { ...input, expectedStashSha: "c".repeat(40) },
      { ...input, files: input.files.map((file) => ({ ...file, expectedSha256: "d".repeat(64) })) },
    ]) {
      await expect(service.stashPaths(invalid)).rejects.toThrow();
      expect(git(root, ["stash", "list"])).toBe("");
      expect(await readFile(path.join(root, "base.txt"), "utf8")).toBe("unstaged\n");
      expect(await readFile(path.join(root, "note[1].txt"), "utf8")).toBe("untracked\n");
      expect(writeTree()).toBe(input.expectedIndexTreeSha);
    }
  });

  it("refuses blocked and symbolic link paths before native stash", async () => {
    const { service, root, input } = await setupStash();
    await writeWorkspaceFile(root, ".env", "private\n");
    await expect(service.stashPaths({ ...input, files: [...input.files,
      { path: ".env", status: "??", expectedSha256: sha256("private\n") }] })).rejects.toMatchObject({ code: "BLOCKED_PATH" });
    await unlink(path.join(root, ".env"));
    if (process.platform !== "win32") {
      await symlink(path.join(root, "base.txt"), path.join(root, "link.txt"));
      await expect(service.stashPaths({ ...input, files: [...input.files,
        { path: "link.txt", status: "??", expectedSha256: sha256("unstaged\n") }] })).rejects.toThrow();
      expect((await lstat(path.join(root, "link.txt"))).isSymbolicLink()).toBe(true);
    }
    expect(git(root, ["stash", "list"])).toBe("");
  });
});

describe("GitRepositoryService local checkout", () => {
  async function prepareLocal() {
    const { service, headSha: baseSha } = await setupRepository();
    const root = fixture!.workspacePath;
    git(root, ["checkout", "-b", "feature/local"]);
    await writeWorkspaceFile(root, "local.txt", "local only\n");
    git(root, ["add", "local.txt"]);
    git(root, ["commit", "-m", "local change"]);
    const targetSha = head();
    git(root, ["checkout", "main"]);
    const input = { workspaceId: "test", mode: "local" as const, branch: "feature/local",
      expectedCurrentBranch: "main", expectedCurrentHeadSha: baseSha, expectedLocalSha: targetSha };
    return { service, root, input, baseSha, targetSha };
  }

  it("switches to an unpublished branch without a remote and keeps both refs unchanged", async () => {
    const { service, root, input, baseSha, targetSha } = await prepareLocal();
    expect(git(root, ["remote"])).toBe("");
    const result = await service.syncBranch(input);
    expect(result).toEqual({ root: ".", mode: "local", branch: "feature/local", previousBranch: "main",
      previousHeadSha: baseSha, previousTargetHeadSha: targetSha, headSha: targetSha,
      switched: true, fastForwarded: false, alreadyUpToDate: true });
    expect(currentBranch()).toBe("feature/local");
    expect(await readFile(path.join(root, "local.txt"), "utf8")).toBe("local only\n");
    await expect(service.syncBranch({ ...input, expectedCurrentBranch: "feature/local",
      expectedCurrentHeadSha: targetSha })).resolves.toMatchObject({ switched: false });
    await expect(service.syncBranch({ ...input, branch: "main", expectedCurrentBranch: "feature/local",
      expectedCurrentHeadSha: targetSha, expectedLocalSha: baseSha })).resolves.toMatchObject({ headSha: baseSha });
    expect(git(root, ["rev-parse", "feature/local"]).trim()).toBe(targetSha);
    expect(currentBranch()).toBe("main");
    expect(git(root, ["status", "--porcelain"])).toBe("");
  });

  it("rejects stale current branch, current SHA, target SHA and absent target", async () => {
    const { service, root, input, baseSha, targetSha } = await prepareLocal();
    for (const changed of [
      { expectedCurrentBranch: "wrong" }, { expectedCurrentHeadSha: targetSha },
      { expectedLocalSha: baseSha }, { branch: "missing" },
    ]) await expect(service.syncBranch({ ...input, ...changed })).rejects.toThrow();
    expect(currentBranch()).toBe("main");
    expect(head()).toBe(baseSha);
    expect(git(root, ["rev-parse", "feature/local"]).trim()).toBe(targetSha);
  });

  it.each(["untracked", "unstaged", "staged"] as const)("preserves %s changes", async (dirty) => {
    const { service, root, input, baseSha } = await prepareLocal();
    const file = dirty === "untracked" ? "private.txt" : "base.txt";
    await writeWorkspaceFile(root, file, "preserve\n");
    if (dirty === "staged") git(root, ["add", file]);
    const before = git(root, ["status", "--porcelain"]);
    await expect(service.syncBranch(input)).rejects.toMatchObject({ code: "GIT_MERGE_NOT_FAST_FORWARD" });
    expect(head()).toBe(baseSha);
    expect(currentBranch()).toBe("main");
    expect(git(root, ["status", "--porcelain"])).toBe(before);
    expect(await readFile(path.join(root, file), "utf8")).toBe("preserve\n");
  });

  it("does not take a branch checked out by another worktree", async () => {
    const { service, root, input, baseSha, targetSha } = await prepareLocal();
    const other = path.join(fixture!.basePath, "other-checkout");
    git(root, ["worktree", "add", other, "feature/local"]);
    await expect(service.syncBranch(input)).rejects.toThrow();
    expect(currentBranch()).toBe("main");
    expect(head()).toBe(baseSha);
    expect(git(other, ["rev-parse", "HEAD"]).trim()).toBe(targetSha);
  });

  it("rejects ignored-file collision before checkout", async () => {
    const { service } = await setupRepository();
    const root = fixture!.workspacePath;
    await writeWorkspaceFile(root, ".gitignore", "/cache/\n");
    git(root, ["add", ".gitignore"]);
    git(root, ["commit", "-m", "ignore cache"]);
    const baseSha = head();
    git(root, ["checkout", "-b", "feature/local"]);
    await writeWorkspaceFile(root, "cache/private.txt", "tracked\n");
    git(root, ["add", "-f", "cache/private.txt"]);
    git(root, ["commit", "-m", "track cache"]);
    const targetSha = head();
    git(root, ["checkout", "main"]);
    await writeWorkspaceFile(root, "cache/private.txt", "preserve\n");
    await expect(service.syncBranch({ workspaceId: "test", mode: "local", branch: "feature/local",
      expectedCurrentBranch: "main", expectedCurrentHeadSha: baseSha, expectedLocalSha: targetSha }))
      .rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
    expect(currentBranch()).toBe("main");
    expect(head()).toBe(baseSha);
    expect(await readFile(path.join(root, "cache/private.txt"), "utf8")).toBe("preserve\n");
  });
});

describe("GitRepositoryService sync", () => {
  async function addBareOriginForSync(): Promise<string> {
    const remoteRoot = path.join(fixture!.basePath, "sync-remote.git");
    await mkdir(remoteRoot, { recursive: true });
    git(remoteRoot, ["init", "--bare"]);
    git(fixture!.workspacePath, ["remote", "add", "origin", remoteRoot]);
    return remoteRoot;
  }

  it("switches to an existing main branch and fast-forwards only to the exact remote SHA", async () => {
    const { service, headSha: baseSha } = await setupRepository();
    await addBareOriginForSync();
    git(fixture!.workspacePath, ["push", "origin", "main:refs/heads/main"]);

    git(fixture!.workspacePath, ["checkout", "-b", "remote-main"]);
    await writeWorkspaceFile(fixture!.workspacePath, "remote.txt", "remote\n");
    git(fixture!.workspacePath, ["add", "remote.txt"]);
    git(fixture!.workspacePath, ["commit", "-m", "remote main"]);
    const remoteSha = head();
    git(fixture!.workspacePath, ["push", "origin", "HEAD:refs/heads/main"]);

    git(fixture!.workspacePath, ["checkout", "main"]);
    git(fixture!.workspacePath, ["checkout", "-b", "feature/work"]);

    const result = await service.syncBranch({
      workspaceId: "test",
      branch: "main",
      remote: "origin",
      expectedRemoteSha: remoteSha,
    });

    expect(result).toEqual({
      root: ".",
      remote: "origin",
      branch: "main",
      previousBranch: "feature/work",
      previousHeadSha: baseSha,
      previousTargetHeadSha: baseSha,
      remoteSha,
      headSha: remoteSha,
      switched: true,
      fastForwarded: true,
      alreadyUpToDate: false,
    });
    expect(currentBranch()).toBe("main");
    expect(head()).toBe(remoteSha);
  }, 30_000);

  it.each(["switch", "fast-forward", "switch-and-fast-forward"] as const)(
    "refuses %s before changing HEAD when a target removes ignore rules",
    async (mode) => {
      const { service } = await setupRepository();
      const root = fixture!.workspacePath;
      await addBareOriginForSync();
      await writeWorkspaceFile(root, ".gitignore", "/plans/\n");
      git(root, ["add", ".gitignore"]);
      git(root, ["commit", "-m", "ignore plans"]);
      const originalSha = head();
      git(root, ["branch", "dev"]);
      git(root, ["checkout", "-b", "remote-dev"]);
      git(root, ["rm", ".gitignore"]);
      git(root, ["commit", "-m", "remove ignore"]);
      const targetSha = head();
      const targetBranch = mode === "fast-forward" ? "main" : "dev";
      git(root, ["push", "origin", "HEAD:refs/heads/" + targetBranch]);
      if (mode === "switch") git(root, ["branch", "-f", "dev", targetSha]);
      git(root, ["checkout", "main"]);
      await writeWorkspaceFile(root, "plans/task.txt", "preserve\n");

      await expect(service.syncBranch({
        workspaceId: "test", branch: targetBranch, remote: "origin", expectedRemoteSha: targetSha,
      })).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
      expect(currentBranch()).toBe("main");
      expect(head()).toBe(originalSha);
      expect(await readFile(path.join(root, "plans/task.txt"), "utf8")).toBe("preserve\n");
      expect(git(root, ["status", "--porcelain"])).toBe("");
      expect(git(root, ["rev-parse", targetBranch]).trim()).toBe(mode === "switch" ? targetSha : originalSha);
    },
  );

  it("rejects an unsafe intermediate checkout even if the remote restores the ignore rule", async () => {
    const { service } = await setupRepository();
    const root = fixture!.workspacePath;
    await addBareOriginForSync();
    await writeWorkspaceFile(root, ".gitignore", "/plans/\n");
    git(root, ["add", ".gitignore"]);
    git(root, ["commit", "-m", "ignore plans"]);
    const originalSha = head();
    git(root, ["checkout", "-b", "dev"]);
    git(root, ["rm", ".gitignore"]);
    git(root, ["commit", "-m", "remove ignore"]);
    const intermediateSha = head();
    git(root, ["checkout", "-b", "remote-dev"]);
    await writeWorkspaceFile(root, ".gitignore", "/plans/\n");
    git(root, ["add", ".gitignore"]);
    git(root, ["commit", "-m", "restore ignore"]);
    const remoteSha = head();
    git(root, ["push", "origin", "HEAD:refs/heads/dev"]);
    git(root, ["checkout", "main"]);
    await writeWorkspaceFile(root, "plans/task.txt", "preserve\n");
    await expect(service.syncBranch({
      workspaceId: "test", branch: "dev", remote: "origin", expectedRemoteSha: remoteSha,
    })).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
    expect(currentBranch()).toBe("main");
    expect(head()).toBe(originalSha);
    expect(git(root, ["rev-parse", "dev"]).trim()).toBe(intermediateSha);
    expect(await readFile(path.join(root, "plans/task.txt"), "utf8")).toBe("preserve\n");
  });

  it.each([true, false])("preserves ignored files during sync (collision=%s)", async (collision) => {
    const { service } = await setupRepository();
    const root = fixture!.workspacePath;
    await addBareOriginForSync();
    await writeWorkspaceFile(root, ".gitignore", "/cache/\n");
    git(root, ["add", ".gitignore"]);
    git(root, ["commit", "-m", "ignore cache"]);
    const originalSha = head();
    git(root, ["checkout", "-b", "dev"]);
    const targetPath = collision ? "cache/private.txt" : "remote.txt";
    await writeWorkspaceFile(root, targetPath, "remote\n");
    git(root, ["add", "-f", targetPath]);
    git(root, ["commit", "-m", "remote change"]);
    const targetSha = head();
    git(root, ["push", "origin", "dev"]);
    git(root, ["checkout", "main"]);
    await writeWorkspaceFile(root, "cache/private.txt", "preserve\n");
    const input = { workspaceId: "test", branch: "dev", remote: "origin", expectedRemoteSha: targetSha };
    if (collision) {
      await expect(service.syncBranch(input)).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
      expect(currentBranch()).toBe("main");
      expect(head()).toBe(originalSha);
    } else {
      await expect(service.syncBranch(input)).resolves.toMatchObject({ headSha: targetSha, switched: true });
    }
    expect(await readFile(path.join(root, "cache/private.txt"), "utf8")).toBe("preserve\n");
    expect(git(root, ["status", "--porcelain"])).toBe("");
  });

  it("refuses synchronization when the repository has untracked files", async () => {
    const { service, headSha } = await setupRepository();
    await addBareOriginForSync();
    git(fixture!.workspacePath, ["push", "origin", "main:refs/heads/main"]);
    git(fixture!.workspacePath, ["checkout", "-b", "feature/work"]);
    await writeWorkspaceFile(fixture!.workspacePath, "untracked.txt", "dirty\n");

    await expect(
      service.syncBranch({
        workspaceId: "test",
        branch: "main",
        remote: "origin",
        expectedRemoteSha: headSha,
      }),
    ).rejects.toMatchObject({ code: "GIT_MERGE_NOT_FAST_FORWARD" });
    expect(currentBranch()).toBe("feature/work");
  }, 30_000);

  it("rejects a stale expected remote SHA before switching branches", async () => {
    const { service } = await setupRepository();
    await addBareOriginForSync();
    git(fixture!.workspacePath, ["push", "origin", "main:refs/heads/main"]);
    git(fixture!.workspacePath, ["checkout", "-b", "feature/work"]);

    await expect(
      service.syncBranch({
        workspaceId: "test",
        branch: "main",
        remote: "origin",
        expectedRemoteSha: "b".repeat(40),
      }),
    ).rejects.toMatchObject({ code: "GIT_REMOTE_CHANGED" });
    expect(currentBranch()).toBe("feature/work");
  }, 30_000);
});

describe("GitRepositoryService exact release tag publication", () => {
  async function prepareBareMain() {
    const setup = await setupRepository();
    const remoteRoot = path.join(fixture!.basePath, "tag-remote.git");
    await mkdir(remoteRoot, { recursive: true });
    git(remoteRoot, ["init", "--bare"]);
    git(fixture!.workspacePath, ["remote", "add", "origin", remoteRoot]);
    git(fixture!.workspacePath, ["push", "origin", "main:refs/heads/main"]);
    return { ...setup, remoteRoot };
  }

  const tag = "v1.1.0-beta.83";

  it("publishes exact local tag to matching remote main, and treats an identical remote tag as idempotent", async () => {
    const { service, headSha, remoteRoot } = await prepareBareMain();
    git(fixture!.workspacePath, ["tag", tag, headSha]);
    const input = { workspaceId: "test", tag, expectedCommitSha: headSha };
    const first = await service.publishTag(input);
    expect(first).toEqual({ status: "completed", root: ".", remote: "origin", tag,
      commitSha: headSha, remoteSha: headSha, alreadyPublished: false });
    expect(git(remoteRoot, ["rev-parse", `refs/tags/${tag}`]).trim()).toBe(headSha);
    const again = await service.publishTag(input);
    expect(again).toMatchObject({ status: "completed", alreadyPublished: true, remoteSha: headSha });
  }, 30_000);

  it("rejects incorrect local SHA and does not create a remote tag", async () => {
    const { service, headSha, remoteRoot } = await prepareBareMain();
    git(fixture!.workspacePath, ["tag", tag, headSha]);
    await expect(service.publishTag({
      workspaceId: "test", tag, expectedCommitSha: "a".repeat(40),
    })).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    expect(git(remoteRoot, ["tag", "--list", tag]).trim()).toBe("");
  });

  it("blocks stale remote main even if the local tag points to the expected SHA", async () => {
    const { service, headSha, remoteRoot } = await prepareBareMain();
    git(fixture!.workspacePath, ["tag", tag, headSha]);
    await writeWorkspaceFile(fixture!.workspacePath, "later.txt", "later\n");
    git(fixture!.workspacePath, ["add", "later.txt"]);
    git(fixture!.workspacePath, ["commit", "-m", "advance main"]);
    git(fixture!.workspacePath, ["push", "origin", "main:refs/heads/main"]);
    await expect(service.publishTag({
      workspaceId: "test", tag, expectedCommitSha: headSha,
    })).rejects.toMatchObject({ code: "GIT_REMOTE_CHANGED" });
    expect(git(remoteRoot, ["tag", "--list", tag]).trim()).toBe("");
  }, 30_000);

  it("never overwrites a conflicting remote tag", async () => {
    const { service, headSha, remoteRoot } = await prepareBareMain();
    git(fixture!.workspacePath, ["tag", tag, headSha]);
    await writeWorkspaceFile(fixture!.workspacePath, "new.txt", "new\n");
    git(fixture!.workspacePath, ["add", "new.txt"]);
    git(fixture!.workspacePath, ["commit", "-m", "other commit"]);
    const otherSha = head();
    git(fixture!.workspacePath, ["push", "origin", `${otherSha}:refs/tags/${tag}`]);
    await expect(service.publishTag({
      workspaceId: "test", tag, expectedCommitSha: headSha,
    })).rejects.toMatchObject({ code: "GIT_REMOTE_CHANGED" });
    expect(git(remoteRoot, ["rev-parse", `refs/tags/${tag}`]).trim()).toBe(otherSha);
  }, 30_000);

  it("does not retry when push outcome is unknown and remote tag is absent", async () => {
    const { registry, headSha } = await prepareBareMain();
    const runner = {
      isInsideWorkTree: async () => true,
      showTopLevel: async () => fixture!.workspacePath,
      localTagSha: async () => headSha,
      remoteTagSha: async () => undefined,
      remoteBranchSha: async () => headSha,
      pushTag: async () => {
        throw new AppError("GIT_ERROR", "Git command outcome unknown.", { details: { outcome: "unknown" } });
      },
    } as unknown as GitProcessExecutor;
    const service = new GitRepositoryService(registry, runner);
    await expect(service.publishTag({
      workspaceId: "test", tag, expectedCommitSha: headSha,
    })).rejects.toMatchObject({ code: "SOURCE_CONTROL_RECONCILIATION_REQUIRED" });
  });
});

describe("GitRepositoryService push", () => {
  async function addBareOrigin(): Promise<string> {
    const remoteRoot = path.join(fixture!.basePath, "remote.git");
    await mkdir(remoteRoot, { recursive: true });
    git(remoteRoot, ["init", "--bare"]);
    git(fixture!.workspacePath, ["remote", "add", "origin", remoteRoot]);
    return remoteRoot;
  }

  async function setupDivergence(conflict = false) {
    const { service } = await setupRepository();
    const remoteRoot = await addBareOrigin();
    const root = fixture!.workspacePath;
    await writeWorkspaceFile(root, ".gitignore", "cache/\n");
    git(root, ["add", ".gitignore"]);
    git(root, ["commit", "-m", "ignore cache"]);
    git(root, ["push", "origin", "main"]);
    git(root, ["checkout", "-b", "feature/rebase"]);
    await writeWorkspaceFile(root, "feature.txt", "feature\n");
    git(root, ["add", "feature.txt"]);
    git(root, ["commit", "-m", "feature/rebase"]);
    git(root, ["commit", "--allow-empty", "-m", "feature/rebase"]);
    const oldSha = head();
    git(root, ["push", "origin", "feature/rebase"]);
    git(root, ["checkout", "main"]);
    const changedPath = conflict ? "feature.txt" : "main.txt";
    await writeWorkspaceFile(root, changedPath, "main\n");
    git(root, ["add", changedPath]);
    git(root, ["commit", "-m", "main advancement"]);
    const baseSha = head();
    git(root, ["push", "origin", "main"]);
    git(root, ["checkout", "feature/rebase"]);
    const input = {
      workspaceId: "test",
      branch: "feature/rebase",
      remote: "origin",
      expectedLocalSha: oldSha,
      expectedRemoteSha: oldSha,
      rebaseOntoMainSha: baseSha,
    };
    return { service, root, remoteRoot, oldSha, baseSha, input };
  }

  it("rebases and publishes exactly the divergent feature while preserving empty commits and ignored files", async () => {
    const { service, root, remoteRoot, oldSha, baseSha, input } = await setupDivergence();
    await writeWorkspaceFile(root, "cache/keep.txt", "keep\n");
    const result = await service.pushBranch(input);
    const newSha = head();
    expect(newSha).not.toBe(oldSha);
    expect(result).toMatchObject({
      status: "completed", localSha: newSha, remoteSha: newSha,
      rebase: { previousHeadSha: oldSha, baseSha, replayedCommits: 2 },
    });
    expect(currentBranch()).toBe("feature/rebase");
    expect(git(remoteRoot, ["rev-parse", "refs/heads/main"]).trim()).toBe(baseSha);
    expect(git(remoteRoot, ["rev-parse", "refs/heads/feature/rebase"]).trim()).toBe(newSha);
    expect(git(root, ["rev-parse", "HEAD~2"]).trim()).toBe(baseSha);
    expect(git(root, ["rev-list", "--count", "--merges", baseSha + "..HEAD"]).trim()).toBe("0");
    expect(await readFile(path.join(root, "feature.txt"), "utf8")).toBe("feature\n");
    expect(await readFile(path.join(root, "main.txt"), "utf8")).toBe("main\n");
    expect(await readFile(path.join(root, "cache/keep.txt"), "utf8")).toBe("keep\n");
    expect(git(root, ["status", "--porcelain"]).trim()).toBe("");
  }, 30_000);

  it("rebases onto the exact dev base without modifying main or dev", async () => {
    const { service, root, remoteRoot, oldSha, baseSha, input } = await setupDivergence();
    git(root, ["branch", "dev", baseSha]);
    git(root, ["push", "origin", "dev"]);
    git(root, ["checkout", "main"]);
    git(root, ["commit", "--allow-empty", "-m", "main only"]);
    git(root, ["push", "origin", "main"]);
    git(root, ["checkout", "feature/rebase"]);
    const mainSha = git(remoteRoot, ["rev-parse", "refs/heads/main"]).trim();
    expect(mainSha).not.toBe(baseSha);
    const { rebaseOntoMainSha: _legacy, ...explicit } = input;
    await expect(service.pushBranch({ ...explicit, rebaseOnto: { branch: "dev", sha: mainSha } })).rejects.toMatchObject({ code: "GIT_REMOTE_CHANGED" });
    const result = await service.pushBranch({ ...explicit, rebaseOnto: { branch: "dev", sha: baseSha } });
    expect(result).toMatchObject({ status: "completed", rebase: { previousHeadSha: oldSha, baseSha, replayedCommits: 2 } });
    expect(git(root, ["rev-parse", "HEAD~2"]).trim()).toBe(baseSha);
    expect(git(remoteRoot, ["rev-parse", "refs/heads/main"]).trim()).toBe(mainSha);
    expect(git(remoteRoot, ["rev-parse", "refs/heads/dev"]).trim()).toBe(baseSha);
    expect(git(remoteRoot, ["rev-parse", "refs/heads/feature/rebase"]).trim()).toBe(head());
  }, 30_000);

  it("rejects stale base, stale feature and dirty checkout without changing either remote ref", async () => {
    const { service, root, remoteRoot, oldSha, baseSha, input } = await setupDivergence();
    await expect(service.pushBranch({ ...input, rebaseOntoMainSha: oldSha })).rejects.toMatchObject({ code: "GIT_REMOTE_CHANGED" });
    git(root, ["commit", "--allow-empty", "-m", "concurrent local"]);
    const localSha = head();
    await expect(service.pushBranch({ ...input, expectedLocalSha: localSha, expectedRemoteSha: localSha })).rejects.toMatchObject({ code: "GIT_REMOTE_CHANGED" });
    await writeWorkspaceFile(root, "untracked.txt", "keep\n");
    await expect(service.pushBranch({ ...input, expectedLocalSha: localSha, expectedRemoteSha: localSha })).rejects.toMatchObject({ code: "GIT_INDEX_CHANGED" });
    expect(head()).toBe(localSha);
    expect(git(remoteRoot, ["rev-parse", "refs/heads/feature/rebase"]).trim()).toBe(oldSha);
    expect(git(remoteRoot, ["rev-parse", "refs/heads/main"]).trim()).toBe(baseSha);
    expect(await readFile(path.join(root, "untracked.txt"), "utf8")).toBe("keep\n");
  }, 30_000);

  it("fails closed on a rebase conflict without rewriting the feature ref or publishing", async () => {
    const { service, root, remoteRoot, oldSha, baseSha, input } = await setupDivergence(true);
    await expect(service.pushBranch(input)).rejects.toMatchObject({ code: "SOURCE_CONTROL_RECONCILIATION_REQUIRED" });
    expect(git(root, ["rev-parse", "refs/heads/feature/rebase"]).trim()).toBe(oldSha);
    expect(git(remoteRoot, ["rev-parse", "refs/heads/feature/rebase"]).trim()).toBe(oldSha);
    expect(git(remoteRoot, ["rev-parse", "refs/heads/main"]).trim()).toBe(baseSha);
  }, 30_000);

  it("pushes only the explicit feature branch and checks local/remote SHA preconditions", async () => {
    const { service } = await setupRepository();
    await addBareOrigin();
    git(fixture!.workspacePath, ["checkout", "-b", "feature/push"]);
    await writeWorkspaceFile(fixture!.workspacePath, "push.txt", "push\n");
    git(fixture!.workspacePath, ["add", "push.txt"]);
    git(fixture!.workspacePath, ["commit", "-m", "push commit"]);
    const localSha = head();

    await expect(
      service.pushBranch({
        workspaceId: "test",
        branch: "feature/push",
        expectedLocalSha: "a".repeat(40),
        remote: "origin",
      }),
    ).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });

    const pushed = await service.pushBranch({
      workspaceId: "test",
      branch: "feature/push",
      expectedLocalSha: localSha,
      remote: "origin",
    });
    expect(pushed).toEqual({
      status: "completed",
      root: ".",
      remote: "origin",
      branch: "feature/push",
      localSha,
      remoteSha: localSha,
    });

    await writeWorkspaceFile(fixture!.workspacePath, "push.txt", "push again\n");
    git(fixture!.workspacePath, ["add", "push.txt"]);
    git(fixture!.workspacePath, ["commit", "-m", "push again"]);
    await expect(
      service.pushBranch({
        workspaceId: "test",
        branch: "feature/push",
        expectedLocalSha: head(),
        remote: "origin",
        expectedRemoteSha: "b".repeat(40),
      }),
    ).rejects.toMatchObject({ code: "GIT_REMOTE_CHANGED" });
  }, 30_000);

  it("blocks direct push to protected main", async () => {
    const { service, headSha } = await setupRepository();
    await addBareOrigin();

    await expect(
      service.pushBranch({
        workspaceId: "test",
        branch: "main",
        expectedLocalSha: headSha,
        remote: "origin",
      }),
    ).rejects.toMatchObject({ code: "GIT_PROTECTED_BRANCH" });
  });

  it("reconciles an ambiguous push before deciding completion", async () => {
    const { registry } = await setupRepository({ branch: "feature/push" });
    const localSha = head();
    const oldRemoteSha = "c".repeat(40);
    let remoteReads = 0;
    const runner = {
      isInsideWorkTree: async () => true,
      showTopLevel: async () => fixture!.workspacePath,
      branchSha: async () => localSha,
      remoteBranchSha: async () => (++remoteReads === 1 ? oldRemoteSha : localSha),
      pushBranch: async () => {
        throw new AppError("GIT_ERROR", "Git command failed.", {
          details: { outcome: "unknown" },
        });
      },
    } as unknown as GitProcessExecutor;
    const service = new GitRepositoryService(registry, runner);

    const result = await service.pushBranch({
      workspaceId: "test",
      branch: "feature/push",
      expectedLocalSha: localSha,
      remote: "origin",
      expectedRemoteSha: oldRemoteSha,
    });

    expect(result).toMatchObject({ status: "completed", remoteSha: localSha });
    expect(remoteReads).toBe(2);
  });

  it.each(["permission_denied", "untrusted provider text"])(
    "preserves only safe diagnostic %s when a push cannot be reconciled",
    async (gitDiagnostic) => {
      const { registry } = await setupRepository({ branch: "feature/push" });
      const localSha = head();
      let pushes = 0;
      let reads = 0;
      const runner = {
        isInsideWorkTree: async () => true,
        showTopLevel: async () => fixture!.workspacePath,
        branchSha: async () => localSha,
        remoteBranchSha: async () => { reads++; return undefined; },
        pushBranch: async () => {
          pushes++;
          throw new AppError("GIT_ERROR", "Git command failed.", {
            details: { outcome: "unknown", reason: gitDiagnostic },
          });
        },
      } as unknown as GitProcessExecutor;
      const service = new GitRepositoryService(registry, runner);
      const error = await service.pushBranch({
        workspaceId: "test", branch: "feature/push", expectedLocalSha: localSha, remote: "origin",
      }).catch((error: unknown) => error);
      expect(error).toMatchObject({
        code: "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        message: `Git push outcome requires reconciliation. Git diagnostic: ${gitDiagnostic === "permission_denied" ? "permission_denied" : "unknown"}.`,
      });
      expect(JSON.stringify(error)).not.toContain("untrusted provider text");
      expect(pushes).toBe(1);
      expect(reads).toBe(2);
    },
  );

  it("requires reconciliation when an ambiguous push resolves to a third SHA", async () => {
    const { registry } = await setupRepository({ branch: "feature/push" });
    const localSha = head();
    const oldRemoteSha = "c".repeat(40);
    const thirdSha = "d".repeat(40);
    let remoteReads = 0;
    const runner = {
      isInsideWorkTree: async () => true,
      showTopLevel: async () => fixture!.workspacePath,
      branchSha: async () => localSha,
      remoteBranchSha: async () => (++remoteReads === 1 ? oldRemoteSha : thirdSha),
      pushBranch: async () => {
        throw new AppError("GIT_ERROR", "Git command failed.", {
          details: { outcome: "unknown" },
        });
      },
    } as unknown as GitProcessExecutor;
    const service = new GitRepositoryService(registry, runner);

    await expect(
      service.pushBranch({
        workspaceId: "test",
        branch: "feature/push",
        expectedLocalSha: localSha,
        remote: "origin",
        expectedRemoteSha: oldRemoteSha,
      }),
    ).rejects.toMatchObject({ code: "SOURCE_CONTROL_RECONCILIATION_REQUIRED" });
    expect(remoteReads).toBe(2);
  });
});
