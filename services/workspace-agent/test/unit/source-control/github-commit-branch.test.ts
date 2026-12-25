import { it } from "@jest/globals";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { TypedConfirmationRegistry, type CommitBranchInput } from "@vs-code-gpt/shared";
import { createCommitBranch } from "../../../src/source-control/github-commit-branch.js";
import { commitBranchEnrollment, loadCommitBranchHost } from "../../../src/source-control/commit-branch-host.js";
import type { CommitBranchHost } from "../../../src/source-control/commit-branch-authority.js";
import { commitPurpose, commitRepo, prepareCommitPlan, sha256, verifyCommitTree } from "../../../src/source-control/commit-branch-plan.js";
import { bindScopedInstallation, recoveryPurpose } from "../../../src/source-control/github-credential-provider.js";
import { observeRecoveryPreserveAccess } from "../../../src/source-control/github-http-client.js";

const ownerId = "usr_11111111-1111-4111-8111-111111111111";
const ownerScope = "user:" + ownerId;
const operationId = "22222222-2222-4222-8222-222222222222";
const enrollmentId = "33333333-3333-4333-8333-333333333333";
const enrollmentRevision = "44444444-4444-4444-8444-444444444444";
const baseSha = "a".repeat(40);
const commitSha = "b".repeat(40);
const treeSha = "8b516d3059ddd8eb500e0a240df9c1bfbec1e74a";
const branch = "fix/example";
const ref = "refs/heads/" + branch;
const path = ".github/workflows/check.yml";
const before = "3367afdbbf91e638efe983616377c60477cc6612";
const input: CommitBranchInput = {
  operationId, workspaceId: "mcp-access-stack", branch, baseSha, treeSha,
  files: [{ path, before, content: "new\n", sha256: sha256("new\n") },
    { path: "docs/check.md", before: null, content: "ok\n", sha256: sha256("ok\n") }],
};
const standard = input;
const frame = { sha: "7b49a63c9a6bdd9586b8bbb3b62e824cd1a7eab3", truncated: false, tree: [
  { path: ".github", type: "tree", mode: "040000", sha: "eb8c6e3971529e9c4494d3ba99cc265bf70d55c5" },
  { path: ".github/workflows", type: "tree", mode: "040000", sha: "9a8afb37dcf53a4983e479bb4920cdf255aac4a0" },
  { path, type: "blob", mode: "100644", sha: before },
] };

type Fault = "none" | "rules" | "classic" | "partial" | "graph" | "scope" | "workflow" | "expiry" |
  "existing" | "wrong-tree" | "wrong-commit" | "drift" | "revoked" | "timeout" | "lost" |
  "403" | "409" | "422" | "lost-commit" | "moved" | "post-drift" | "lookup-denied" | "changed-issuance" | "aborted";

function fixture(fault: Fault = "none", input: CommitBranchInput = standard) {
  const { treeSha } = input;
  const control = new AbortController();
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE commit_branch_approvals(operation_id TEXT PRIMARY KEY,binding_sha256 TEXT,state TEXT,commit_sha TEXT)");
  const now = Date.now();
  const approval = {
    purpose: commitPurpose, operationId, revision: "55555555-5555-4555-8555-555555555555", decision: "approved",
    workspaceId: input.workspaceId, repository: commitRepo, repositoryId: 1379020190, ownerScope, authenticatedActorId: ownerId,
    enrollmentId, enrollmentRevision, ref, baseSha, treeSha, manifest: prepareCommitPlan(input).manifest,
    issuedAtMs: now - 100, expiresAtMs: fault === "expiry" ? now - 1 : now + 60_000,
  };
  db.prepare("INSERT INTO commit_branch_approvals VALUES(?,?,'approved',NULL)")
    .run(operationId, sha256(JSON.stringify(Object.values(approval))));
  const slot = () => db.prepare("SELECT * FROM commit_branch_approvals").get()!;
  const writes: string[] = [];
  const confirmations = new TypedConfirmationRegistry();
  const host: CommitBranchHost = {
    database: db, ownerId, repositoryId: 1379020190, enrollmentId, enrollmentRevision,
    async assertCurrent() {}, assertDurable() { assert.equal(db.isTransaction, false); },
    async readApproval() { return approval; },
    installation: { async getCredential() {
      return { source: "github-app-installation", token: fault === "changed-issuance" && slot().state === "consumed" ? "changed" : "fixture-only",
        issuance: { purpose:commitPurpose, repositoryId: 1379020190, expiresAt: now + 60_000,
          permissions: { contents: "write", actions: "none", workflows: fault === "workflow" ? "none" : "write" } } };
    } },
  };
  let target = fault === "existing" ? commitSha : "";
  let current = baseSha;
  const commit = { sha: commitSha, message: branch, tree: { sha: treeSha }, parents: [{ sha: baseSha }] };
  const transport: typeof fetch = async (url, init) => {
    assert.equal(init?.redirect, "error");
    assert.equal(init?.cache, "no-store");
    const api = "https://api.github.com";
    const name = String(url).slice(api.length);
    assert.equal(String(url), api + name);
    const root = "/repos/" + commitRepo;
    const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
    const reference = (name: string, sha: string) => ({ ref: name, object: { type: "commit", sha } });
    if (init?.method === "GET") {
      if (name === "/installation/repositories?per_page=2") return response({
        total_count: fault === "scope" ? 2 : 1, repositories: [{ id: 1379020190, full_name: commitRepo, default_branch: "main",
          fork: false, archived: false, disabled: false }],
      });
      if (name === root + "/git/ref/heads/main") return response(reference("refs/heads/main", current));
      if (name === root + "/git/ref/heads/" + branch) {
        if (fault === "lookup-denied") return response({}, 403);
        return target ? response(reference(ref, target)) : response({}, 404);
      }
      if (name === root + "/rules/branches/fix%2Fexample?per_page=100") return response(fault === "rules" ? [{}] : []);
      if (name === root + "/git/commits/" + baseSha) return response({ sha: baseSha, tree: { sha: frame.sha } });
      if (name === root + "/git/trees/" + frame.sha + "?recursive=1") return response(frame);
      if (name === root + "/git/commits/" + commitSha) return response(fault === "wrong-commit" ?
        { ...commit, parents: [{ sha: "e".repeat(40) }] } : commit);
      assert.fail("unexpected GET");
    }
    assert.equal(init?.method, "POST");
    const body = JSON.parse(String(init?.body));
    if (name === "/graphql") {
      assert.match(body.query, /^query /u);
      return response({ ...(fault === "graph" ? { errors: [{}] } : {}), data: { repository: {
        nameWithOwner: commitRepo, databaseId: 1379020190, branchProtectionRules: { totalCount: 1,
          pageInfo: { hasNextPage: fault === "partial" }, nodes: [{ pattern: fault === "classic" ? "fix/*" : "main" }] },
      } } });
    }
    assert.equal(slot().state, "consumed");
    writes.push(name);
    if (name === root + "/git/trees") {
      assert.deepEqual(body, { base_tree: frame.sha, tree: input.files.map(f =>
        ({ path: f.path, type: "blob", mode: "100644", content: f.content })) });
      if (fault === "revoked") approval.decision = "revoked";
      if (fault === "aborted") control.abort();
      return response({ sha: fault === "wrong-tree" ? baseSha : treeSha }, 201);
    }
    if (name === root + "/git/commits") {
      assert.deepEqual(body, { message: branch, tree: treeSha, parents: [baseSha] });
      if (fault === "lost-commit") throw Error("synthetic unavailable");
      if (fault === "drift") current = "d".repeat(40);
      return response(commit, 201);
    }
    assert.equal(name, root + "/git/refs");
    assert.equal(slot().commit_sha, commitSha);
    assert.deepEqual(body, { ref, sha: commitSha });
    if (fault === "403") return response({ message: "never echo response bodies" }, 403);
    if (fault === "409" || fault === "422") {
      target = fault === "409" ? commitSha : "d".repeat(40);
      return response({}, Number(fault));
    }
    if (fault === "timeout") throw Error("synthetic timeout");
    target = fault === "moved" ? "d".repeat(40) : commitSha;
    if (fault === "post-drift") current = "e".repeat(40);
    if (fault === "lost") throw Error("synthetic dropped response");
    return response(reference(ref, commitSha), 201);
  };
  const run = (args = input, owner = ownerScope) =>
    createCommitBranch(host, confirmations, args, { ownerScope: owner, signal: control.signal }, transport);
  const confirm = async () => {
    const result = await run();
    assert.equal(result.status, "confirmation_required");
    return { ...input, confirmationId: result.confirmationId };
  };
  return { db, host, run, confirm, slot, writes, approval };
}

for (const fault of ["scope", "workflow", "expiry", "existing", "rules", "classic", "partial", "graph",
    "lookup-denied"] as const) it("refuses before writing or consuming: " + fault, async () => {
  const f = fixture(fault);
  try {
    await assert.rejects(f.run());
    assert.deepEqual(f.writes, []);
    assert.equal(f.slot().state, "approved");
  } finally { f.db.close(); }
});

for (const [fault, expected, count] of [
  ["none", "created", 3], ["wrong-tree", "unknown", 1], ["wrong-commit", "unknown", 2],
  ["revoked", "unknown", 1], ["aborted", "unknown", 1], ["changed-issuance", "unknown", 0], ["lost-commit", "unknown", 2], ["drift", "unknown", 2],
  ["403", "rejected", 3], ["409", "observed", 3], ["422", "conflict", 3], ["lost", "observed", 3],
  ["timeout", "unknown", 3], ["moved", "conflict", 3], ["post-drift", "base_changed", 3],
] as const) it("one tree, one commit, no ref update or retry: " + fault, async () => {
  const f = fixture(fault);
  try {
    const confirmed = await f.confirm();
    assert.equal(f.writes.length, 0);
    const result = await f.run(confirmed);
    assert.equal(result.status, expected);
    assert.doesNotMatch(JSON.stringify(result), /fixture-only|never echo|new\\n/u);
    if (fault === "revoked" || fault === "aborted") await assert.rejects(f.run());
    else {
      const replay = await f.run({ ...input, reconcile: true });
      assert.notEqual(replay.status, "created");
      if (expected === "created" || expected === "observed") assert.equal(replay.status, "observed");
    }
    assert.equal(f.slot().state, "consumed");
    assert.deepEqual(f.writes, ["trees", "commits", "refs"].slice(0, count).map(k => "/repos/" + commitRepo + "/git/" + k));
  } finally { f.db.close(); }
});

for (const position of ["trees", "commits", "refs"] as const) {
  it("refuses an issuance changed while checking approval for " + position, async () => {
    const f = fixture();
    try {
      const confirmed = await f.confirm();
      const count = ["trees", "commits", "refs"].indexOf(position);
      const original = f.host.installation.getCredential.bind(f.host.installation);
      let changed = false;
      f.host.installation.getCredential = async context => {
        const item = await original(context);
        return changed ? { ...item, token: "replaced-fixture" } : item;
      };
      f.host.readApproval = async () => {
        const slot = f.slot();
        // At the refs boundary the commit must already be bound, not just written.
        if (slot.state === "consumed" && f.writes.length === count &&
            (position !== "refs" || slot.commit_sha === commitSha)) changed = true;
        return f.approval;
      };
      const result = await f.run(confirmed);
      assert.equal(changed, true);
      assert.equal(result.status, "unknown");
      assert.equal(f.slot().state, "consumed");
      assert.equal(f.writes.length, count);
      await f.run({ ...input, reconcile: true });
      assert.equal(f.writes.length, count);
    } finally { f.db.close(); }
  });
}

it("refuses a durable admission changed during the final issuance check", async () => {
  const f = fixture();
  try {
    const confirmed = await f.confirm();
    const original = f.host.installation.getCredential.bind(f.host.installation);
    let afterApproval = false;
    f.host.readApproval = async () => {
      afterApproval = f.slot().state === "consumed";
      return f.approval;
    };
    f.host.installation.getCredential = async context => {
      const item = await original(context);
      if (afterApproval) {
        afterApproval = false;
        f.db.prepare("UPDATE commit_branch_approvals SET binding_sha256=? WHERE operation_id=?")
          .run("0".repeat(64), operationId);
      }
      return item;
    };
    const result = await f.run(confirmed);
    assert.equal(result.status, "unknown");
    assert.equal(f.slot().binding_sha256, "0".repeat(64));
    assert.equal(f.slot().state, "consumed");
    await assert.rejects(f.run({ ...input, reconcile: true }));
    assert.deepEqual(f.writes, []);
  } finally { f.db.close(); }
});

it("two independent confirmations racing for one approved ID can create only once", async () => {
  const f = fixture();
  try {
    const [a, b] = await Promise.all([f.confirm(), f.confirm()]);
    const results = await Promise.all([f.run(a), f.run(b)]);
    assert.equal(results.filter(r => r.status === "created").length, 1);
    assert.equal(f.writes.length, 3);
    const afterRestart = await createCommitBranch(f.host, new TypedConfirmationRegistry(), { ...input, reconcile: true },
      { ownerScope }, async url => {
        const path = String(url);
        if (path.includes("/installation/repositories")) return Response.json({total_count:1, repositories:[
          {id:1379020190,full_name:commitRepo,default_branch:"main",fork:false,archived:false,disabled:false}]});
        if (path.endsWith("/git/commits/" + commitSha)) return Response.json({ sha: commitSha, message: branch,
          tree: { sha: treeSha }, parents: [{ sha: baseSha }] });
        const main = path.endsWith("/heads/main");
        return Response.json({ ref: main ? "refs/heads/main" : ref, object: { type:"commit", sha:main ? baseSha : commitSha } });
      });
    assert.equal(afterRestart.status, "observed");
  } finally { f.db.close(); }
});

it("binds the approval, typed confirmation, owner and exact manifest before any write", async () => {
  const f = fixture();
  try {
    await assert.rejects(f.run(input, ownerScope + "-other"));
    await assert.rejects(f.run({ ...input, reconcile: true }));
    const approved = await f.confirm();
    await assert.rejects(f.run({ ...approved, branch: "fix/not-approved" }));
    await assert.rejects(f.run({ ...approved, confirmationId: "unknown" }));
    await assert.rejects(f.run({ ...approved, files: input.files.slice(0, 1) }));
    await assert.rejects(f.run({ ...approved, baseSha: "f".repeat(40) }));
    f.approval.revision = "66666666-6666-4666-8666-666666666666";
    await assert.rejects(f.run(approved));
    assert.equal(f.slot().state, "approved");
    assert.deepEqual(f.writes, []);
  } finally { f.db.close(); }
});

it("rejects path aliases, invalid bytes, protected files and base tree drift", () => {
  const f = input.files[0]!;
  for (const name of ["../other", "/tmp/out", "a//b", ".GiT/config", ".env", "target\\.git", "aux.txt", "x."]) {
    assert.throws(() => prepareCommitPlan({ ...input, files: [{ ...f, path: name }] }));
  }
  for (const name of [f.path, f.path.toUpperCase(), ".github", f.path + "/other"]) {
    assert.throws(() => prepareCommitPlan({ ...input, files: [f, { ...f, path: name }] }));
  }
  for (const content of ["\ud800", "\0", "ç".repeat(140_000)]) {
    assert.throws(() => prepareCommitPlan({ ...input, files: [{ ...f, content, sha256: sha256(content) }] }));
  }
  assert.throws(() => prepareCommitPlan({ ...input, files: [{ ...f, content: "not approved" }] }));
  const plan = prepareCommitPlan(input);
  assert.throws(() => verifyCommitTree({ ...frame, truncated: true }, frame.sha, plan));
  assert.throws(() => verifyCommitTree(frame, frame.sha, { ...plan, treeSha: "e".repeat(40) }));
  assert.throws(() => verifyCommitTree(frame, frame.sha, { ...plan, files: [{ ...f, before: null }] }));
  assert.throws(() => verifyCommitTree({ ...frame, tree: frame.tree.slice(1) }, frame.sha, plan));
});

it("requires a separate, live and exactly scoped enrollment", async () => {
  assert.equal(await loadCommitBranchHost({}, "/unavailable"), undefined);
  assert.equal(await loadCommitBranchHost({ MCP_CONNECTOR_HANDOVER:"1", MCP_COMMIT_BRANCH_ENROLLMENT_ID: enrollmentId },
    "/unavailable"), undefined);
  const e = { enrollmentId, revision: enrollmentRevision, ownerId, repositoryId:1379020190, appId:12, installationId:13,
    workspaceId:input.workspaceId, purpose:commitPurpose, repository:commitRepo, state:"active", expiresAt:Date.now()+60_000 };
  const issuance = { ...e, enrollmentRevision, repositoryIds:[e.repositoryId], permissions:{metadata:"read",contents:"write"}, classicProtectionRead:true,
    token: "ghs_" + "test".repeat(6) };
  const bind = (override: object) => commitBranchEnrollment(enrollmentId, async () => e, async () => ({ ...issuance, ...override }));
  for (const override of [{ ownerId:"other" }, { repositoryId:44 }, { appId:9 }, { installationId:1 },
      { permissions: {metadata:"read", contents:"read"} }, { classicProtectionRead:false }, { purpose:"create-only-validation-ref" }, { expiresAt:1 }]) {
    const host = await bind(override);
    await assert.rejects(host.installation.getCredential({ ownerScope }));
  }
  const host = await bind({});
  assert.equal((await host.installation.getCredential({ownerScope})).issuance.permissions.workflows, "none");
  e.state = "revoked";
  await assert.rejects(host.assertCurrent());
});

it("allows a docs-only change with no permission to write workflows", async () => {
  const f = fixture("workflow", { ...input, treeSha: "1e6b34a14ec7639a565b03c89edfdddb2d5a8673", files: input.files.slice(1) });
  try {
    assert.equal((await f.run(await f.confirm())).status, "created");
    assert.equal(f.writes.length, 3);
  } finally { f.db.close(); }
});

it("observes a claim after a crash before the first POST without executing anything", async () => {
  const f = fixture();
  try {
    const confirmation = await f.confirm();
    f.db.exec("UPDATE commit_branch_approvals SET state='consumed'");
    assert.equal((await f.run(confirmation)).status, "unknown");
    assert.equal((await f.run({ ...input, reconcile: true })).status, "unknown");
    assert.deepEqual(f.writes, []);
  } finally { f.db.close(); }
});

it("refuses changed repository, missing durable row, invalid refs and oversized aggregate input", async () => {
  const f = fixture();
  try {
    const original = f.host.repositoryId;
    f.host.repositoryId = 42;
    await assert.rejects(f.run());
    f.host.repositoryId = original;
    f.db.exec("DELETE FROM commit_branch_approvals");
    await assert.rejects(f.run());
    assert.deepEqual(f.writes, []);
  } finally { f.db.close(); }
  for (const branch of ["main", "master", "refs/heads/fix/test", "refs/tags/v1", "fix/2026-12-24", "fix/a/b",
      "fix/name-20261224", "fix/Test", "fix/x.lock", "fix/a\n", "fix/" + "x".repeat(100)]) {
    assert.throws(() => prepareCommitPlan({ ...input, branch }));
  }
  const content = "a".repeat(190_000);
  const files = [1, 2, 3].map(i => ({ path: "docs/" + i, before: null, sha256: sha256(content), content }));
  assert.throws(() => prepareCommitPlan({ ...input, files }));
  assert.throws(() => prepareCommitPlan({ ...input, files: [] }));
  assert.throws(() => prepareCommitPlan({ ...input, baseSha: "0".repeat(40) }));
});

it("won't consume or write through an expired request even with a current owner decision", async () => {
  const f = fixture();
  try {
    await assert.rejects(createCommitBranch(f.host, new TypedConfirmationRegistry(), input,
      { ownerScope, deadline: { requestedTimeoutMs: 10, effectiveTimeoutMs: 0, deadlineAt: new Date(0).toISOString() } },
      async () => { throw Error("unexpected transport"); }), /COMMIT_BRANCH_DENIED/u);
    assert.equal(f.slot().state, "approved");
    assert.deepEqual(f.writes, []);
  } finally { f.db.close(); }
});

it("rejects dispatch grants and broad GitHub rights on the branch channel", async () => {
  const {bind} = protectedFixture(commitPurpose);
  for (const permissions of [
    {metadata:"read", contents:"write", actions:"write"},
    {metadata:"read", contents:"write", administration:"write"},
    {metadata:"read", contents:"write", workflows:"read"},
    {metadata:"read", contents:"read", actions:"write"},
    {contents:"write"},
  ]) {
    const binding = await bind({permissions, classicProtectionRead:true});
    await assert.rejects(binding.installation.getCredential({ownerScope}));
  }
  const f = fixture();
  try {
    Object.assign(f.approval, {purpose:recoveryPurpose});
    await assert.rejects(f.run());
    assert.equal(f.slot().state, "approved");
    assert.equal(f.writes.length, 0);
  } finally { f.db.close(); }
});

it("does not let a commit operation compete with validation-ref for the same branch", () => {
  assert.throws(() => prepareCommitPlan({ ...input, branch: "validation/example" }));
});

it("rejects an unnecessarily privileged workflow token on a docs-only operation", async () => {
  const f = fixture("none", { ...input, treeSha: "1e6b34a14ec7639a565b03c89edfdddb2d5a8673", files: input.files.slice(1) });
  try {
    await assert.rejects(f.run());
    assert.equal(f.slot().state, "approved");
    assert.equal(f.writes.length, 0);
  } finally { f.db.close(); }
});

function protectedFixture(purpose: typeof recoveryPurpose | typeof commitPurpose = recoveryPurpose) {
  const e = { enrollmentId, revision: enrollmentRevision, ownerId, repositoryId:1379020190, appId:12, installationId:13,
    workspaceId:input.workspaceId, purpose, repository:commitRepo, state:"active", expiresAt:Date.now()+60_000 };
  const issuance = { ...e, enrollmentRevision, repositoryIds:[e.repositoryId],
    permissions: {metadata:"read", contents:"read", actions:"write"}, token:"ghs_" + "test".repeat(6) };
  const bind = (overrides: object = {}) =>
    bindScopedInstallation(purpose, enrollmentId, async () => e, async () => ({ ...issuance, ...overrides }));
  return { e, issuance, bind };
}

it("observes recovery access with a single repo-scoped identity and GETs only", async () => {
  const { bind, issuance } = protectedFixture();
  const access = await bind();
  const paths: string[] = [];
  const transport: typeof fetch = async (url, init) => {
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.cache, "no-store");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + issuance.token);
    const path = String(url).slice("https://api.github.com".length);
    paths.push(path);
    if (path === "/installation/repositories?per_page=2") return Response.json({ total_count:1,
      repositories:[{id:1379020190,full_name:commitRepo,default_branch:"main",fork:false,archived:false,disabled:false}] });
    if (path.includes("/actions/workflows/")) return Response.json({
      path:".github/workflows/" + path.split("/").at(-1), state:"active" });
    return Response.json({ref:"refs/heads/main",object:{type:"commit",sha:baseSha}});
  };
  const result = await observeRecoveryPreserveAccess(access,baseSha,{ownerScope},transport);
  assert.deepEqual(paths, ["/installation/repositories?per_page=2",
    "/repos/" + commitRepo + "/actions/workflows/edge-cas-candidate-stage.yml",
    "/repos/" + commitRepo + "/actions/workflows/edge-catalog-activate.yml",
    "/repos/" + commitRepo + "/git/ref/heads/main"]);
  assert.deepEqual(result, {purpose:recoveryPurpose, source:"github-app-installation", repository:commitRepo,
    permissions:{actions:"write",contents:"read",workflows:"none"},expiresAt:issuance.expiresAt});
  for (const fault of ["drift", "second-repo", "disabled", "403", "rotated", "cancelled"] as const) {
    const control = new AbortController();
    const original = issuance.token;
    const fail: typeof fetch = async (url, init) => {
      const response = await transport(url,init);
      if (fault === "403") return new Response("do not echo", { status:403 });
      if (fault === "second-repo") return Response.json({total_count:2,repositories:[]});
      if (fault === "disabled" && String(url).includes("/actions/")) return Response.json({state:"disabled_manually"});
      if (fault === "rotated") issuance.token = original + "x";
      if (fault === "cancelled") control.abort();
      return response;
    };
    await assert.rejects(observeRecoveryPreserveAccess(access, fault === "drift" ? commitSha : baseSha,
      {ownerScope,signal:control.signal}, fail), {code:"CAPABILITY_UNSUPPORTED",
        message:"Protected recovery workflow access unverified."});
    issuance.token = original;
  }
});

it("denies cross-purpose, incomplete and overbroad issuance before I/O", async () => {
  const { bind, issuance, e } = protectedFixture();
  let sent = 0;
  const transport: typeof fetch = async () => { sent++; throw Error("unexpected I/O"); };
  for (const mismatch of [{ purpose:commitPurpose }, { purpose:"create-only-validation-ref" },
      { repositoryIds:[e.repositoryId,1] }, { repositoryIds:undefined }, { permissions:undefined },
      { permissions:{...issuance.permissions,actions:"read"} }, { permissions:{...issuance.permissions,contents:"write"} },
      { permissions:{...issuance.permissions,workflows:"write"} }, { permissions:{...issuance.permissions,administration:"read"} },
      { ownerId:"wrong" }, { expiresAt:1 }, { enrollmentRevision:operationId }]) {
    const bound = await bind(mismatch);
    await assert.rejects(observeRecoveryPreserveAccess(bound,baseSha,{ownerScope},transport));
  }
  const branch = await protectedFixture(commitPurpose).bind({ permissions:{metadata:"read",contents:"write"},
    classicProtectionRead:true });
  await assert.rejects(observeRecoveryPreserveAccess(branch,baseSha,{ownerScope},transport));
  await assert.rejects(observeRecoveryPreserveAccess(await bind(),baseSha,{ownerScope:"user:another"},transport));
  e.state = "revoked";
  await assert.rejects(bind());
  assert.equal(sent,0);
});
