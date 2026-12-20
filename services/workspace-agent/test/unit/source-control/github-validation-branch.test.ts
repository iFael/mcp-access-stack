import { it } from "@jest/globals";
import assert from "node:assert/strict";
import { previewValidationRef, createGitHubValidationBranchClient, type ValidationBranchAuthority } from "../../../src/source-control/github-validation-branch.js";

type Grant = Awaited<ReturnType<ValidationBranchAuthority["claim"]>>;
const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const context = { ownerScope: "authenticated:test" };
const branch = "validation/vm2-browser-integration";
const baseSha = "a".repeat(40), commitSha = "b".repeat(40), treeSha = "c".repeat(40);
const root = "https://api.github.com/repos/iFael/mcp-access-stack";
const target = (name = branch, sha = commitSha) => ({
  ref: "refs/heads/" + name, object: { type: "commit", sha },
});
const repository = { id: 42, full_name: "iFael/mcp-access-stack", default_branch: "main", fork: false };
const commit = { sha: commitSha, tree: { sha: treeSha }, parents: [{ sha: baseSha }], message: branch + "\n" };

function installation(contents = "write", workflows = "write", repositoryId = 42, expiresAt = Date.now() + 60_000,
  source: "github-app-installation" | "gh-cli-user" = "github-app-installation"): Grant["installation"] {
  return { async getCredential() {
    return { source, token: "synthetic", issuance: { repositoryId, expiresAt, permissions: { contents, workflows } } };
  } };
}

function setup(options: {
  grant?: Partial<Grant>; existing?: number; post?: number | "timeout"; remaining?: number | "different";
  repo?: object; candidate?: object; main?: string; count?: number; malformed?: boolean;
} = {}) {
  let posts = 0;
  let claimed = false;
  const calls: string[] = [];
  const authority: ValidationBranchAuthority = { async claim() {
    const replay = claimed;
    claimed = true;
    return {
      operation: "github_create_validation_branch", operationId: id, ...context, workspaceId: "mcp-access-stack",
      repository: repository.full_name, repositoryId: 42, branch, baseSha, commitSha, treeSha,
      async stillApproved() { return true; },
      approved: true, mode: "create", expiresAt: Date.now() + 60_000,
      installation: installation(), ...options.grant, ...(replay ? { mode: "readback" as const } : {}),
    };
  } };
  const transport: typeof fetch = async (url, init) => {
    calls.push(String(init?.method) + " " + String(url));
    assert.equal(init?.redirect, "error");
    if (init?.method === "POST") {
      posts++;
      assert.equal(url, root + "/git/refs");
      assert.deepEqual(JSON.parse(String(init.body)), { ref: target().ref, sha: commitSha });
      if (options.post === "timeout") throw Error("timeout");
      return Response.json(options.malformed ? {} : target(), { status: options.post ?? 201 });
    }
    assert.equal(init?.method, "GET");
    if (url === "https://api.github.com/installation/repositories?per_page=2")
      return Response.json({ total_count: options.count ?? 1, repositories: [options.repo ?? repository] });
    if (url === root + "/git/ref/heads/" + branch) {
      if (!posts && options.grant?.mode !== "readback") return Response.json(target(), { status: options.existing ?? 404 });
      if (options.remaining === "different") return Response.json(target(branch, baseSha));
      return Response.json(target(), { status: options.remaining ?? 200 });
    }
    if (url === root + "/git/commits/" + commitSha) return Response.json(options.candidate ?? commit);
    if (url === root + "/git/ref/heads/main") return Response.json(target("main", options.main ?? baseSha));
    throw Error("unexpected route");
  };
  const client = createGitHubValidationBranchClient(authority, transport);
  const preview = () => previewValidationRef({
    ownerScope: "user:fixture", repositoryId: 42, installation: options.grant?.installation ?? installation(),
  }, { branch, commitSha, baseSha, treeSha }, { ownerScope: "user:fixture" }, transport);
  return { run: () => client(id, context), calls, posts: () => posts, preview, claimed: () => claimed };
}

it("creates exactly once and verifies the ref", async () => {
  const s = setup();
  assert.equal((await s.run()).status, "created");
  assert.equal(s.posts(), 1);
  assert.equal(s.calls.length, 6);
  assert.equal(s.calls.at(-1), "GET " + root + "/git/ref/heads/" + branch);
});

for (const [key, grant] of Object.entries<Partial<Grant>>({
  actor: { ownerScope: "another" }, workspace: { workspaceId: "another" }, repo: { repository: "another" },
  approval: { approved: false }, operation: { operationId: "other" }, expired: { expiresAt: 0 },
  workflows: { installation: installation("write", "read") },
  wrongInstallation: { installation: installation("write", "write", 99) },
  expiredInstallation: { installation: installation("write", "write", 42, 0) },
  contents: { installation: installation("read") },
  source: { installation: installation("write", "write", 42, undefined, "gh-cli-user") }, sha: { commitSha: "abc" },
  default: { branch: "main" }, tag: { branch: "refs/tags/v1" }, path: { branch: "validation/../main" },
  dated: { branch: "validation/test-2026-12-20" }, unsafe: { branch: "validation/test%2fmain" },
})) it("denies before transport: " + key, async () => {
  const s = setup({ grant });
  await assert.rejects(s.run());
  assert.deepEqual(s.calls, []);
});

for (const [key, options] of Object.entries({
  exists: { existing: 200 }, forbidden: { existing: 403 }, unavailable: { existing: 500 },
  broadened: { count: 2 }, renamed: { repo: { ...repository, id: 43 } },
  default: { repo: { ...repository, default_branch: branch } }, drift: { main: commitSha },
  parent: { candidate: { ...commit, parents: [] } }, tree: { candidate: { ...commit, tree: { sha: baseSha } } },
  message: { candidate: { ...commit, message: "other" } },
})) it("does not write on preflight failure: " + key, async () => {
  const s = setup(options);
  await assert.rejects(s.run());
  assert.equal(s.posts(), 0);
});

for (const post of [401, 403, 409, 422]) it("rejects denial or concurrent creation " + post, async () => {
  const s = setup({ post });
  await assert.rejects(s.run(), new RegExp("GITHUB_CREATE_" + post));
  assert.equal(s.posts(), 1);
  assert.equal(s.calls.length, 5);
});

for (const [options, expected] of [
  [{ post: "timeout" }, "observed"], [{ post: 502 }, "observed"], [{ malformed: true }, "observed"],
  [{ post: "timeout", remaining: 404 }, "unknown"], [{ remaining: 403 }, "unknown"],
  [{ remaining: "different" }, "conflict"],
] as const) it("uses readback only after " + JSON.stringify(options), async () => {
  const s = setup(options);
  assert.equal((await s.run()).status, expected);
  assert.equal(s.posts(), 1);
  assert.equal(s.calls.length, 6);
});

it("replays the operation as read-only even when the ref is absent", async () => {
  const s = setup({ grant: { mode: "readback" }, remaining: 404 });
  assert.equal((await s.run()).status, "unknown");
  assert.equal(s.posts(), 0);
  assert.equal(s.calls.length, 2);
});

it("refuses an unconfigured host", async () => {
  const client = createGitHubValidationBranchClient(undefined, async () => assert.fail("unexpected network"));
  await assert.rejects(client(id, context), /VALIDATION_BRANCH_AUTHORITY_UNAVAILABLE/);
});

it("does not claim an operation for an unauthenticated caller or an invalid ID", async () => {
  const client = createGitHubValidationBranchClient({ async claim() { return assert.fail("unexpected claim"); } });
  await assert.rejects(client(id, {}), /APPROVAL_REQUIRED/);
  await assert.rejects(client("bad", context), /APPROVAL_REQUIRED/);
});

it("reconciles the same operation after a lost response without another POST", async () => {
  const s = setup({ post: "timeout" });
  assert.equal((await s.run()).status, "observed");
  assert.equal((await s.run()).status, "observed");
  assert.equal(s.posts(), 1);
  assert.equal(s.calls.length, 8);
});

it("requires a fresh approval after preflight and before dispatch", async () => {
  const s = setup({ grant: { async stillApproved() {
    assert.equal(s.calls.at(-1), "GET " + root + "/git/ref/heads/main");
    return false;
  } } });
  await assert.rejects(s.run(), /APPROVAL_NOT_CURRENT/);
  assert.equal(s.calls.length, 4);
  assert.equal(s.posts(), 0);
});

it("denies an unavailable approval reader without disclosing its error", async () => {
  const s = setup({ grant: { async stillApproved() { throw Error("private diagnostic"); } } });
  await assert.rejects(s.run(), { message: "APPROVAL_NOT_CURRENT" });
  assert.equal(s.posts(), 0);
});

it("previews the exact request without consuming authority or issuing writes", async () => {
  const s = setup();
  assert.deepEqual(await s.preview(), {
    purpose: "create-only-validation-ref", status: "review_required", repository: repository.full_name,
    repositoryId: 42, ref: "refs/heads/" + branch, baseSha, commitSha, treeSha,
  });
  assert.equal(s.calls.length, 4);
  assert.ok(s.calls.every(call => call.startsWith("GET ")));
  assert.equal(s.claimed(), false);
});

for (const [name, options] of Object.entries({
  workflow: { grant: { installation: installation("write", "read") } },
  contents: { grant: { installation: installation("read") } },
  repository: { repo: { ...repository, id: 99 } },
  scope: { count: 2 }, existing: { existing: 200 }, forbidden: { existing: 403 },
  object: { candidate: {} }, tree: { candidate: { ...commit, tree: { sha: baseSha } } },
  base: { main: commitSha },
})) it("blocks preview without claiming approval: " + name, async () => {
  const s = setup(options);
  await assert.rejects(s.preview());
  assert.equal(s.claimed(), false);
  assert.equal(s.posts(), 0);
});
