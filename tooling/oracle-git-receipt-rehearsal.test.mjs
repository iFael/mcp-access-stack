import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileMutationReceiptStore } from "../services/workspace-agent/dist/source-control/file-mutation-receipt-store.js";
import { rehearseOracleGitReceipts } from "./oracle-git-receipt-rehearsal.mjs";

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
