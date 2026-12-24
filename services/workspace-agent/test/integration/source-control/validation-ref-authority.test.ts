import { FileMutationReceiptStore } from "../../../src/source-control/file-mutation-receipt-store.js";
import { afterEach, it, jest } from "@jest/globals";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { lstat, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createValidationRefAuthority, openBranchApprovalStore } from "../../../src/source-control/validation-ref-authority.js";
import type { OracleApprovalFileIO } from "@vs-code-gpt/shared";
import { LocalAgent } from "../../../src/local-agent.js";
import { createFixture, makeWorkspacePolicy, writePolicy, type Fixture } from "../../support/helpers.js";

// The production host and file ownership/mode controls require Linux.
const oracleIt = process.platform === "linux" ? it : it.skip;

const actor = "usr_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const context = { ownerScope: "user:" + actor };
const input = {
  workspaceId: "mcp-access-stack" as const, operationId: "aaaaaaaa-1111-4111-8111-111111111111",
  branch: "validation/synthetic", baseSha: "a".repeat(40), commitSha: "b".repeat(40), treeSha: "c".repeat(40),
};
const ref = "refs/heads/" + input.branch;
const repo = "iFael/mcp-access-stack";
const databases: DatabaseSync[] = [];
let fixture: Fixture | undefined;
afterEach(async () => {
  for (const db of databases.splice(0)) if (db.isOpen) db.close();
  await fixture?.cleanup();
  fixture = undefined;
});

async function setup() {
  const f = fixture = await createFixture();
  const now = Date.now();
  // Synthetic independent issuer. No real approval directory or provider access.
  const approval = {
    purpose: "create-only-validation-ref", operationId: input.operationId,
    revision: "bbbbbbbb-2222-4222-8222-222222222222", decision: "approved",
    ...context, authenticatedActorId: actor, workspaceId: input.workspaceId, repository: repo, repositoryId: 42,
    ref, baseSha: input.baseSha, commitSha: input.commitSha, treeSha: input.treeSha,
    issuedAtMs: now - 1000, expiresAtMs: now + 60_000,
  };
  const state = { approval, enrolled: true, removed: false, removeDuringRead: false, uid: 0, mode: 0o640, posts: 0, revokedOnMain: false, resolutions: 0, missingCommit: false, ambiguous: false };
  const bytes = () => Buffer.from(JSON.stringify(approval));
  const stat = (dir: boolean) => ({
    uid: state.uid, mode: dir ? 0o750 : state.mode, nlink: 1, size: bytes().length, dev: 1, ino: 2,
    mtimeMs: 1, ctimeMs: 1, isDirectory: () => dir, isFile: () => !dir,
  });
  const io: OracleApprovalFileIO = {
    async lstat(path) {
      if (state.removed) throw Error("fixture missing");
      return stat(!path.endsWith(".json"));
    },
    async open(path) {
      assert.equal(path, "/etc/mcp-access-stack/create-only-validation-ref/" + input.operationId + ".json");
      return { async stat() { return stat(false); }, async close() {},
        async read(buffer) {
          if (state.removeDuringRead) state.removed = true;
          return { bytesRead: bytes().copy(buffer) };
        } };
    },
  };
  await writeFile(join(f.basePath, "synthetic.db"), "", { flag: "wx", mode: 0o600 });
  const open = () => {
    const db = new DatabaseSync(join(f.basePath, "synthetic.db"));
    databases.push(db);
    return db;
  };
  const db = open();
  db.exec("CREATE TABLE validation_ref_approvals(operation_id TEXT PRIMARY KEY, binding TEXT NOT NULL, state TEXT NOT NULL) STRICT");
  const provision = () => db.prepare("INSERT INTO validation_ref_approvals VALUES (?, ?, 'approved')")
    .run(input.operationId, JSON.stringify(Object.values(approval)));
  provision();
  const authority = (database = db) => createValidationRefAuthority({
    database, authenticatedOwnerId: actor, repositoryId: 42,
    async assertEnrollmentCurrent() { if (!state.enrolled) throw Error("enrollment revoked"); },
    installation: { async getCredential() { state.resolutions++; return {
      source: "github-app-installation" as const, token: "synthetic-only",
      issuance: { repositoryId: 42, expiresAt: now + 90_000, permissions: { contents: "write", workflows: "write" } },
    }; } },
  }, io);
  const claim = (database = db) => authority(database).claim(input.operationId, context, input, async () => {});
  const status = () => db.prepare("SELECT state FROM validation_ref_approvals").get()?.state;
  async function agent(database = db) {
    await writePolicy(f.policyPath, [{
      ...makeWorkspacePolicy(f.workspacePath, { profile: "full-repo-write" }),
      id: input.workspaceId, sourceControl: { capabilities: ["git.remote.push"], additionalRepositories: [], accountOwners: [] },
    }]);
    return LocalAgent.create(f.policyPath, {
      gitOriginResolver: { async canonicalOriginUrl() { return "https://github.com/" + repo + ".git"; } },
      mutationReceiptStateRoot: f.auditPath,
      validationBranch: {
        ...context, authority: authority(database),
        async transport(url, init) {
          const path = String(url);
          const target = { ref, object: { type: "commit", sha: input.commitSha } };
          if (init?.method === "POST") {
            assert.equal(path, "https://api.github.com/repos/" + repo + "/git/refs");
            state.posts++;
            if (state.ambiguous) throw Error("synthetic timeout");
            return Response.json(target, { status: 201 });
          }
          if (path.includes("/installation/repositories")) return Response.json({ total_count: 1,
            repositories: [{ id: 42, full_name: repo, default_branch: "main", fork: false }] });
          if (state.missingCommit && path.includes("/git/commits/")) return Response.json({}, { status: 404 });
          if (path.includes("/git/commits/")) return Response.json({ sha: input.commitSha, tree: { sha: input.treeSha },
            parents: [{ sha: input.baseSha }], message: input.branch });
          if (path.endsWith("/heads/main")) {
            if (state.revokedOnMain) state.removed = true;
            return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: input.baseSha } });
          }
          return Response.json(target, { status: state.posts ? 200 : 404 });
        },
      },
    });
  }
  return { state, db, open, provision, authority, claim, status, agent };
}

for (const remove of [false, true]) oracleIt("runs real LocalAgent with synthetic approval, revoke=" + remove, async () => {
  const s = await setup();
  const agent = await s.agent();
  const confirm = await agent.githubCreateValidationBranch(input, context);
  assert.equal(confirm.status, "confirmation_required");
  assert.equal(s.status(), "approved");
  s.state.revokedOnMain = remove;
  const attempt = agent.githubCreateValidationBranch({ ...input, confirmationId: confirm.confirmationId }, context);
  if (remove) await assert.rejects(attempt);
  else assert.equal((await attempt).status, "created");
  assert.equal(s.status(), remove ? "approved" : "consumed");
  assert.equal(s.state.posts, remove ? 0 : 1);
});

oracleIt("one dispatch across connections, readback only after restart", async () => {
  const s = await setup();
  const second = s.open();
  const grants = await Promise.all([s.claim(), s.claim(second)]);
  assert.deepEqual(grants.map(g => g.mode).sort(), ["create", "readback"]);
  const winner = grants.find(g => g.mode === "create")!;
  assert.equal(await winner.stillApproved(), true);
  assert.equal(await winner.stillApproved(), false);
  s.db.close(); second.close();
  const replay = await s.claim(s.open());
  assert.equal(replay.mode, "readback");
  assert.equal(await replay.stillApproved(), false);
});

for (const [name, override] of Object.entries({
  release: { purpose: "release" }, owner: { ownerScope: "user:other" }, actor: { authenticatedActorId: "other" },
  repo: { repositoryId: 41 }, main: { ref: "refs/heads/main" }, tree: { treeSha: "d".repeat(40) },
  parent: { baseSha: "e".repeat(40) }, commit: { commitSha: "f".repeat(40) }, revoked: { decision: "revoked" },
  expired: { expiresAtMs: 1 }, future: { issuedAtMs: Date.now() + 30_000 }, extra: { unrelated: true },
})) oracleIt("denies a matching ledger row for invalid " + name, async () => {
  const s = await setup();
  Object.assign(s.state.approval, override);
  s.db.exec("DELETE FROM validation_ref_approvals");
  s.provision();
  await assert.rejects(s.claim());
  assert.equal(s.status(), "approved");
});

oracleIt("rejects missing, untrusted or writable approval files", async () => {
  const s = await setup();
  s.state.removed = true;
  await assert.rejects(s.claim());
  s.state.removed = false; s.state.uid = 1000;
  await assert.rejects(s.claim());
  s.state.uid = 0; s.state.mode = 0o666;
  await assert.rejects(s.claim());
  assert.equal(s.status(), "approved");
});

oracleIt("does not create a lost admission or consume a substituted binding", async () => {
  const s = await setup();
  await assert.rejects(s.authority().claim(input.operationId, { ownerScope: "user:other" }, input));
  s.db.exec("UPDATE validation_ref_approvals SET binding='other'");
  await assert.rejects(s.claim());
  assert.equal(s.status(), "approved");
  s.db.exec("DELETE FROM validation_ref_approvals");
  await assert.rejects(s.claim());
  assert.equal(s.status(), undefined);
});

oracleIt("refuses non-durable transactions", async () => {
  const s = await setup();
  const authority = s.authority();
  const claim = () => authority.claim(input.operationId, context, input, async () => {});
  s.db.exec("BEGIN");
  await assert.rejects(claim());
  s.db.exec("ROLLBACK; PRAGMA synchronous=OFF");
  await assert.rejects(claim());
  assert.equal(s.status(), "approved");
});

for (const mode of ["remove", "revision", "ledger"]) oracleIt("denies final recheck after " + mode, async () => {
  const s = await setup();
  const grant = await s.claim();
  if (mode === "remove") s.state.removed = true;
  if (mode === "revision") s.state.approval.revision = input.operationId;
  if (mode === "ledger") s.db.exec("UPDATE validation_ref_approvals SET state='revoked'");
  assert.equal(await grant.stillApproved(), false);
});

oracleIt("denies removal during the final protected read", async () => {
  const s = await setup();
  const grant = await s.claim();
  s.state.removeDuringRead = true;
  assert.equal(await grant.stillApproved(), false);
});

oracleIt("rejects a detached database even if its open handle can still read", async () => {
  const s = await setup();
  const grant = await s.claim();
  const path = s.db.location()!;
  await rename(path, path + ".detached");
  assert.equal(await grant.stillApproved(), false);
});

oracleIt("denies missing consumption storage instead of silently initializing it", async () => {
  const s = await setup();
  s.db.exec("DROP TABLE validation_ref_approvals");
  await assert.rejects(s.claim());
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get()?.n, 0);
});

oracleIt("does not consume approval on missing remote object", async () => {
  const s = await setup();
  s.state.missingCommit = true;
  const agent = await s.agent();
  const p = await agent.githubCreateValidationBranch(input, context);
  assert.equal(p.status, "confirmation_required");
  await assert.rejects(agent.githubCreateValidationBranch({ ...input, confirmationId: p.confirmationId }, context));
  assert.equal(s.status(), "approved");
  assert.equal(s.state.posts, 0);
  assert.equal(s.state.resolutions, 1);
  s.state.missingCommit = false;
  const restarted = await s.agent();
  const retry = await restarted.githubCreateValidationBranch(input, context);
  assert.equal(retry.status, "confirmation_required");
  assert.equal((await restarted.githubCreateValidationBranch({ ...input, confirmationId: retry.confirmationId }, context)).status, "created");
  assert.equal(s.state.resolutions, 2);
  assert.equal(s.status(), "consumed");
  assert.equal(s.state.posts, 1);
});

oracleIt("observes a matching pending operation after restart without another POST", async () => {
  const s = await setup();
  s.state.ambiguous = true;
  const agent = await s.agent();
  const read = { ...input, reconcile: true as const };
  await assert.rejects(agent.githubCreateValidationBranch(read, context));
  const p = await agent.githubCreateValidationBranch(input, context);
  assert.equal(p.status, "confirmation_required");
  await assert.rejects(agent.githubCreateValidationBranch({ ...input, confirmationId: p.confirmationId }, context));
  const restarted = await s.agent();
  await assert.rejects(restarted.githubCreateValidationBranch({ ...read, treeSha: input.baseSha }, context));
  assert.equal((await restarted.githubCreateValidationBranch(read, context)).status, "observed");
  await assert.rejects(restarted.githubCreateValidationBranch(input, context));
  assert.equal(s.state.posts, 1);
});

async function confirmed(agent: LocalAgent) {
  const pending = await agent.githubCreateValidationBranch(input, context);
  assert.equal(pending.status, "confirmation_required");
  return { ...input, confirmationId: pending.confirmationId };
}

for (const phase of ["reserved", "executing", "reconciliation_required"]) {
  oracleIt("resumes " + phase + " only before SQLite consumption, with a fresh confirmation", async () => {
    const s = await setup();
    const agent = await s.agent();
    const request = await confirmed(agent);
    const proto = FileMutationReceiptStore.prototype;
    const original = proto.markExecuting;
    const stop = jest.spyOn(proto, "markExecuting").mockImplementationOnce(async function (this: FileMutationReceiptStore, identity) {
      if (phase === "reserved") throw Error("interrupted");
      const receipt = await original.call(this, identity);
      if (phase === "executing") throw Error("interrupted");
      s.state.removed = true;
      return receipt;
    });
    try { await assert.rejects(agent.githubCreateValidationBranch(request, context)); }
    finally { stop.mockRestore(); }
    assert.equal(s.state.posts, 0);
    assert.equal(s.status(), "approved");
    s.state.removed = false;
    s.db.close();
    const db = s.open();
    const restarted = await s.agent(db);
    await assert.rejects(restarted.githubCreateValidationBranch(request, context));
    await assert.rejects(restarted.githubCreateValidationBranch({ ...input, treeSha: input.baseSha }, context));
    const retry = await confirmed(restarted);
    assert.equal((await restarted.githubCreateValidationBranch(retry, context)).status, "created");
    assert.equal((await restarted.githubCreateValidationBranch(input, context)).status, "created");
    assert.equal(s.state.posts, 1);
    assert.equal(db.prepare("SELECT state FROM validation_ref_approvals").get()?.state, "consumed");
  });
}

oracleIt("does not resume against a replacement revision with the same operation and target", async () => {
  const s = await setup();
  const agent = await s.agent();
  const request = await confirmed(agent);
  const stop = jest.spyOn(FileMutationReceiptStore.prototype, "markExecuting").mockRejectedValueOnce(Error("interrupted"));
  try { await assert.rejects(agent.githubCreateValidationBranch(request, context)); }
  finally { stop.mockRestore(); }
  s.db.exec("DELETE FROM validation_ref_approvals");
  s.state.approval.revision = input.operationId;
  s.provision();
  await assert.rejects((await s.agent()).githubCreateValidationBranch(input, context));
  assert.equal(s.status(), "approved");
  assert.equal(s.state.posts, 0);
});

oracleIt("allows only one POST when the old executor wakes up after recovery on another connection", async () => {
  const s = await setup();
  const first = await s.agent();
  const second = await s.agent(s.open());
  const request = await confirmed(first);
  const proto = FileMutationReceiptStore.prototype;
  const original = proto.markExecuting;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const stop = jest.spyOn(proto, "markExecuting").mockImplementationOnce(async function (this: FileMutationReceiptStore, identity) {
    const receipt = await original.call(this, identity);
    entered.resolve();
    await release.promise;
    return receipt;
  });
  const pending = assert.rejects(first.githubCreateValidationBranch(request, context));
  try {
    await entered.promise;
    assert.equal(s.status(), "approved");
    assert.equal(s.state.posts, 0);
    assert.equal((await second.githubCreateValidationBranch(await confirmed(second), context)).status, "created");
  } finally {
    release.resolve();
    stop.mockRestore();
    await pending;
  }
  assert.equal(s.status(), "consumed");
  assert.equal(s.state.posts, 1);
  assert.equal((await first.githubCreateValidationBranch(input, context)).status, "created");
});

oracleIt("denies enrollment revocation during preflight and after consumption", async () => {
  const s = await setup();
  await assert.rejects(s.authority().claim(input.operationId, context, input, async () => {
    s.state.enrolled = false;
  }));
  assert.equal(s.status(), "approved");
  s.state.enrolled = true;
  const grant = await s.claim();
  s.state.enrolled = false;
  assert.equal(await grant.stillApproved(), false);
  await assert.rejects(s.authority().readback(input.operationId, context, input));
});

oracleIt("shares one pre-existing database without consuming a different purpose or resetting history", async () => {
  const s = await setup();
  const root = fixture!.basePath;
  const dir = join(root, "validation-ref");
  const dbPath = join(dir, "approvals.sqlite");
  await mkdir(dir, { mode: 0o700 });
  await assert.rejects(openBranchApprovalStore(root, "commit"));
  await assert.rejects(lstat(dbPath), {code:"ENOENT"});
  s.db.close();
  await rename(join(root, "synthetic.db"), dbPath);
  const validation = await openBranchApprovalStore(root, "validation");
  databases.push(validation.database);
  // Missing commit table is not an invitation to initialize one.
  await assert.rejects(openBranchApprovalStore(root, "commit"));
  validation.database.exec("CREATE TABLE commit_branch_approvals(operation_id TEXT PRIMARY KEY," +
    " binding_sha256 TEXT NOT NULL, state TEXT NOT NULL, commit_sha TEXT) STRICT");
  validation.database.prepare("INSERT INTO commit_branch_approvals VALUES(?,?,'approved',NULL)")
    .run(input.operationId, "d".repeat(64));
  const commit = await openBranchApprovalStore(root, "commit");
  databases.push(commit.database);
  assert.equal(commit.database.location(), validation.database.location());
  assert.equal((await s.claim(validation.database)).mode, "create");
  assert.equal(commit.database.prepare("SELECT state FROM commit_branch_approvals").get()?.state, "approved");
  commit.assertDurable();
  commit.database.close();
  const reopened = await openBranchApprovalStore(root, "commit");
  databases.push(reopened.database);
  assert.equal((await s.claim(reopened.database)).mode, "readback");
  assert.equal(reopened.database.prepare("SELECT state FROM commit_branch_approvals").get()?.state, "approved");
  await mkdir(join(root, "commit-branch"), { mode: 0o700 });
  assert.throws(reopened.assertDurable);
  await assert.rejects(openBranchApprovalStore(root, "commit"));
});
