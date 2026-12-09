import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { remoteHostEnrollmentResultSchema } from "@vs-code-gpt/shared";
import { test } from "node:test";
import { FileMutationReceiptStore } from "../services/workspace-agent/dist/source-control/file-mutation-receipt-store.js";
import { rehearseOracleGitReceipts, inspectOraclePendingGitReceipts } from "./oracle-git-receipt-rehearsal.mjs";

const operationId = "aa9d1ae1-ad3a-4bc1-8118-be0101d5a021";
const now = 1796600000000;
const workspaceId = "mcp-access-stack";
const fixtureKey = "private-fixture-idempotency";
const identity = key => ({
  workspaceId, operation: "git_push_branch", targetResource: "origin/fixture",
  canonicalArgumentsDigest: "a".repeat(64), idempotencyKey: key,
});

async function fixture(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "mcp-oracle-rehearsal-test-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspaceRoot = join(base, "checkout");
  const stateRoot = join(base, "state");
  const temporaryRoot = join(base, "temporary");
  await mkdir(workspaceRoot);
  await mkdir(temporaryRoot);
  const git = (...args) => execFileSync("git", args, { cwd: workspaceRoot, stdio: "ignore" });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/iFael/mcp-access-stack.git");
  const store = new FileMutationReceiptStore(workspaceRoot, { workspaceId, stateRoot });
  const done = identity(fixtureKey);
  await store.reserve(done);
  await store.markExecuting(done);
  await store.markCompleted(done, { branch: "fixture-result" });
  await store.reserve(identity("pending-fixture-idempotency"));
  const plan = {
    operationId, workspaceId, workspaceRoot, stateRoot, hostId: "mcp-access-stack",
    ownerId: "usr_03213eaa-17e2-4d5c-83ee-fc441f784514",
    repositoryId: "repo_a1abbd90-c16f-4044-aaf7-82181d1a2825",
    materializationId: "mat_8ad2f6f3-3eca-4fe9-8092-7a5313824adb",
    issuedAtMs: now - 10_000, expiresAtMs: now + 10_000,
  };
  const options = { readApproval: async () => plan, hostName: () => plan.hostId, now: () => now, temporaryRoot };
  return { store, plan, options, git, temporaryRoot };
}

test("CLI emits a fail-closed JSON result through the installed release symlink", { skip: process.platform !== "linux" }, async t => {
  const base = await mkdtemp(join(tmpdir(), "mcp-receipt-entrypoint-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const current = join(base, "current");
  await symlink(fileURLToPath(new URL("..", import.meta.url)), current, "dir");
  const entry = join(current, "tooling", "oracle-git-receipt-rehearsal.mjs");
  for (const args of [["invalid-fixture"], ["--pending", "invalid-fixture"]]) {
    const result = spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", timeout: 15000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { status: "blocked", reason: "approval_unavailable" });
  }
});

test("checks the enrolled Oracle source and restores a private SQLite copy without replaying an effect", async t => {
  const { store, options, temporaryRoot } = await fixture(t);
  const before = await store.inventory();
  const result = await rehearseOracleGitReceipts(operationId, options);
  assert.deepEqual(result, {
    status: "verified", count: 2,
    counts: { reserved: 1, executing: 0, completed: 1, reconciliation_required: 0 },
    testedStates: ["completed", "reserved"],
  });
  assert.equal(JSON.stringify(result).includes(fixtureKey), false);
  assert.deepEqual(await store.inventory(), before);
  assert.deepEqual(await readdir(temporaryRoot), []);
});

test("individual inspection requires a distinct purpose and returns only snapshot-bound evidence locators", async t => {
  const { store, plan, options, temporaryRoot } = await fixture(t);
  const add = async (key, operation, targetResource, state) => {
    const item = { ...identity(key), operation, targetResource };
    await store.reserve(item);
    if (state === "reconciliation_required") {
      await store.markExecuting(item);
      await store.markReconciliationRequired(item);
    }
  };
  await add("private-merge-key", "github_merge_pull_request", "github:iFael/mcp-access-stack:pull/123", "reconciliation_required");
  await add("private-second-merge-key", "github_merge_pull_request", "github:iFael/mcp-access-stack:pull/123", "reconciliation_required");
  await add("private-other-repo-key", "github_merge_pull_request", "github:another-owner/another-repo:pull/456", "reconciliation_required");
  await add("private-workflow-key", "github_workflow_operation",
    "github:iFael/mcp-access-stack:workflow/release.yml:operation/aa9d1ae1-ad3a-4bc1-8118-be0101d5a021", "reserved");
  await add("private-worktree-key", "git_create_worktree", "git:mcp-access-stack:.:.worktrees/fixture", "reconciliation_required");
  await add("private-traversal-key", "git_remove_worktree", "git:mcp-access-stack:.:.worktrees/../other", "reconciliation_required");
  await add("private-create-key", "github_create_pull_request", "github:iFael/mcp-access-stack:pulls:feat/fixture->main", "reconciliation_required");
  await add("private-delete-remote", "git_delete_branch", "git:mcp-access-stack:.:origin:refs/heads/feat/obsolete", "reconciliation_required");
  await add("private-delete-local", "git_delete_branch", "git:mcp-access-stack:.:local:refs/heads/feat/obsolete", "reconciliation_required");
  await add("private-local-checkout", "git_sync_branch", "git:mcp-access-stack:.:local:checkout:refs/heads/feat/local", "reconciliation_required");
  const before = await store.inventory();
  assert.deepEqual(await inspectOraclePendingGitReceipts(operationId, options), {
    status: "blocked", reason: "approval_unavailable",
  });
  const approval = { ...plan, purpose: "pending-receipt-reconciliation" };
  const scoped = { ...options, readApproval: async () => approval };
  const report = await inspectOraclePendingGitReceipts(operationId, scoped);
  assert.equal(report.status, "inspected");
  const publicResult = remoteHostEnrollmentResultSchema.safeParse({
    workspaceId: "mcp-access-stack-local-e3b4a051", operationId, status: "inspected", report,
  });
  assert.equal(publicResult.success, true, publicResult.error?.message);
  assert.deepEqual(report.scope, {
    source: "oracle", workspaceId, hostId: plan.hostId, ownerId: plan.ownerId,
    repositoryId: plan.repositoryId, materializationId: plan.materializationId,
  });
  assert.equal(report.snapshotDigest, before.digest);
  assert.equal(report.pending.length, 11);
  assert.deepEqual(report.counts, before.counts);
  assert.equal(new Set(report.pending.map(row => row.slot)).size, 11);
  assert.deepEqual(await inspectOraclePendingGitReceipts(operationId, scoped), report);
  assert.ok(report.pending.every(row => row.evidenceStatus === "unknown" && row.evidenceReason === "evidence_missing" && row.replayProtection === "preserved"));
  assert.equal(report.pending.filter(row => row.locator?.kind === "github_pull" && row.locator.pullNumber === 123).length, 2);
  assert.ok(report.pending.every(row => row.locator?.pullNumber !== 456));
  assert.ok(report.pending.some(row => row.locator?.kind === "github_workflow" && row.locator.workflow === "release.yml"));
  assert.ok(report.pending.some(row => row.locator?.kind === "git_worktree" && row.locator.destination === ".worktrees/fixture"));
  assert.ok(report.pending.some(row => row.locator?.kind === "github_pull_create" && row.locator.head === "feat/fixture"));
  assert.ok(report.pending.some(row => row.locator?.kind === "git_branch" && row.locator.scope === "remote" && row.locator.branch === "feat/obsolete"));
  assert.ok(report.pending.some(row => row.locator?.kind === "git_branch" && row.locator.scope === "local" && row.locator.branch === "feat/obsolete"));
  assert.ok(report.pending.some(row => row.operation === "git_sync_branch" && row.locator?.kind === "git_root" && row.locator.root === "."));
  const serialized = JSON.stringify(report);
  for (const privateValue of ["private-", "pending-fixture-idempotency", "another-owner", "another-repo", "../other", "origin/fixture", "canonicalArgumentsDigest", "idempotencyKey", plan.workspaceRoot, plan.stateRoot]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
  assert.ok(report.pending.filter(row => row.operation === "github_merge_pull_request").some(row => row.locator === undefined));
  assert.deepEqual(await store.inventory(), before);
  assert.deepEqual(await readdir(temporaryRoot), []);
  let reads = 0;
  assert.deepEqual(await inspectOraclePendingGitReceipts(operationId, {
    ...scoped, readApproval: async () => ++reads < 3 ? approval : undefined,
  }), { status: "blocked", reason: "approval_unavailable" });
  assert.deepEqual(await rehearseOracleGitReceipts(operationId, scoped), {
    status: "blocked", reason: "approval_unavailable",
  });
});

test("rejects missing, changed, expired and wrong-host approvals before returning any receipt data", async t => {
  const { plan, options, git, temporaryRoot } = await fixture(t);
  for (const overrides of [
    { readApproval: async () => undefined },
    { readApproval: async () => ({ ...plan, expiresAtMs: now }) },
    { readApproval: async () => ({ ...plan, operationId: "bbbbbbbb-ad3a-4bc1-8118-be0101d5a021" }) },
    { hostName: () => "another-host" },
  ]) {
    assert.deepEqual(await rehearseOracleGitReceipts(operationId, { ...options, ...overrides }), {
      status: "blocked", reason: "approval_unavailable",
    });
  }
  let reads = 0;
  const revoked = await rehearseOracleGitReceipts(operationId, {
    ...options, readApproval: async () => ++reads === 1 ? plan : undefined,
  });
  assert.deepEqual(revoked, { status: "blocked", reason: "approval_unavailable" });
  git("remote", "set-url", "origin", "https://github.com/another-owner/mcp-access-stack.git");
  assert.deepEqual(await rehearseOracleGitReceipts(operationId, options), {
    status: "blocked", reason: "scope_unverified",
  });
  assert.deepEqual(await readdir(temporaryRoot), []);
});
