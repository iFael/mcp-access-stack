import assert from "node:assert/strict";
import {test} from "node:test";
import {DatabaseSync,backup} from "node:sqlite";
import {mkdirSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {describeMigrationBatch,openGitReceiptStaging,openMigrationStaging,projectUpdateJournal} from "./oracle-update-migration-staging.mjs";

const key=n=>"upd_00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const stamp="2026-01-01T00:00:00.000Z";
const base={ownerId:"owner",repositoryId:"repo",materializationId:"installation",state:"succeeded",attempt:1,updatedAt:stamp,pendingEffects:[],approvalState:"recorded"};
const tag="v1.1.0-companion.12345";
const oracle=(n,more={})=>({...base,source:"oracle",updateId:key(n),step:"windows_promote",sourceCommit:"a".repeat(40),companionExpected:true,companionTag:tag,...more});
const win=(n,more={})=>({...base,source:"windows",updateId:key(n),step:"promote",companionTag:tag,...more});
const importIt=(s,rows)=>s.importBatch(rows,describeMigrationBatch(rows));
function memory(t){
 const db=new DatabaseSync(":memory:");
 t.after(()=>db.close());
 return db;
}
test("matches Windows and Oracle by logical ID and preserves stable scoped identities",t=>{
 const db=memory(t),s=openMigrationStaging(db);
 const rows=[oracle(1),win(1),oracle(1,{materializationId:"other"}),win(1,{materializationId:"other"}),oracle(2,{companionExpected:false,companionTag:undefined,step:"oracle_verify"})];
 const a=importIt(s,rows);
 assert.equal(a.inserted,5);
 assert.equal(a.operations,3);
 assert.deepEqual(a.blocked,[]);
 const flipped=rows.reverse().map(row=>Object.fromEntries(Object.entries(row).reverse()));
 const b=importIt(s,flipped);
 assert.deepEqual({inserted:b.inserted,repeated:b.repeated,digest:b.digest},{inserted:0,repeated:5,digest:a.digest});
});
test("manifest, duplicate keys and unexpected sensitive fields are rejected",t=>{
 const db=memory(t),s=openMigrationStaging(db);
 for (const change of [{...describeMigrationBatch([oracle(1)]),count:2},{count:1,digest:"0".repeat(64)}])
  assert.throws(()=>s.importBatch([oracle(1)],change),/MIGRATION_MANIFEST_MISMATCH/u);
 assert.throws(()=>describeMigrationBatch([oracle(1),oracle(1)]),/MIGRATION_DUPLICATE_BATCH_IDENTITY/u);
 assert.throws(()=>describeMigrationBatch([oracle(1,{confirmationId:"not-an-export-field"})]),/MIGRATION_INVALID_RECORD/u);
 assert.throws(()=>describeMigrationBatch([win(1,{sourceCommit:"a".repeat(40)})]),/MIGRATION_INVALID_WINDOWS/u);
 assert.equal(s.reconcile().records,0);
});
test("a late conflict or an interrupted insert rolls back the whole batch",t=>{
 const db=memory(t),s=openMigrationStaging(db);
 importIt(s,[oracle(2)]);
 const start=s.reconcile();
 assert.throws(()=>importIt(s,[oracle(1),oracle(2,{state:"failed"})]),/MIGRATION_IDENTITY_CONFLICT/u);
 assert.deepEqual(s.reconcile(),start);
 db.exec(`CREATE TEMP TRIGGER injected_fault BEFORE INSERT ON migration_shadow WHEN NEW.payload LIKE '%synthetic_fault%' BEGIN SELECT RAISE(ABORT,'injected interruption'); END;`);
 assert.throws(()=>importIt(s,[oracle(1),oracle(3,{pendingEffects:["synthetic_fault"]})]),/injected interruption/u);
 assert.deepEqual(s.reconcile(),start);
});
test("classifies pending operations, missing pairs and divergent attempts as blocked",t=>{
 const s=openMigrationStaging(memory(t));
 const a=importIt(s,[oracle(1,{state:"running",pendingEffects:["pending_operation"]}),win(1,{state:"running"}),win(2),oracle(3),win(3,{attempt:2}),oracle(4,{approvalState:"unknown",companionExpected:false,companionTag:undefined,step:"oracle_verify"})]);
 assert.deepEqual(a.blocked.map(x=>x.reasons),[["pending_state"],["source_pair_mismatch"],["cross_source_mismatch"],["pending_state"]]);
});
test("will not initialize an existing ledger",t=>{
 const db=memory(t);
 db.exec("CREATE TABLE release_runs (id TEXT)");
 assert.throws(()=>openMigrationStaging(db),/MIGRATION_NOT_DEDICATED_STAGING_DATABASE/u);
 assert.equal(db.prepare("PRAGMA application_id").get().application_id,0);
 assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='migration_shadow'").get().n,0);
});
test("reopens the SQLite file and checks a restored snapshot; detects corruption",async t=>{
 const dir=mkdtempSync(join(tmpdir(),"mcp-b-staging-test-"));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,"test.sqlite"),snapshot=join(dir,"snapshot.sqlite");
 const db=new DatabaseSync(file); let expected;
 try {
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
  const s=openMigrationStaging(db);
  importIt(s,[oracle(1),win(1)]);
  expected=s.reconcile();
  await backup(db,snapshot);
 }finally{db.close();}
 for(const path of [file,snapshot]){
  const opened=new DatabaseSync(path);
  try{
   assert.equal(opened.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
   assert.deepEqual(openMigrationStaging(opened).reconcile(),expected);
   opened.exec("UPDATE migration_shadow SET payload='{}'");
   assert.throws(()=>openMigrationStaging(opened).reconcile(),/MIGRATION_STAGING_CORRUPT/u);
  }finally{opened.close();}
 }
});

test("projects host journals under an external binding without exporting approval tokens or host paths",t=>{
 const binding={ownerId:"owner",repositoryId:"repo",materializationId:"installation",oracleOwnerScope:"trusted-owner-scope",companionExpected:true,validatedHistoricalScope:true};
 const common={version:1,updateId:key(1),updatedAt:stamp};
 const or={...common,status:"needs_confirmation",step:"windows_promote",mainSha:"a".repeat(40),ownerScope:"trusted-owner-scope",confirmation:{confirmationId:"LOCAL_ONLY"},data:{companionTag:tag,windowsAttempt:2,promoteRequested:true,cutoverReceipt:{resultPath:"HOST_ONLY"}}};
 const wi={...common,state:"needs_confirmation",phase:"promote",tag,attempt:2,approvedConfirmationId:"LOCAL_ONLY",data:{promoteRequested:true}};
 const pair=[projectUpdateJournal({source:"oracle",binding,record:or}),projectUpdateJournal({source:"windows",binding,record:wi})];
 assert.deepEqual(pair.map(x=>[x.approvalState,x.pendingEffects,x.attempt]),[["pending",["promote"],2],["pending",["promote"],2]]);
 assert.doesNotMatch(JSON.stringify(pair),/LOCAL_ONLY|HOST_ONLY|trusted-owner-scope/u);
 const s=openMigrationStaging(memory(t));
 assert.deepEqual(importIt(s,pair).blocked[0].reasons,["pending_state"]);
 assert.throws(()=>projectUpdateJournal({source:"oracle",binding,record:{...or,ownerScope:"other"}}),/MIGRATION_OWNER_BINDING_MISMATCH/u);
 assert.throws(()=>projectUpdateJournal({source:"windows",binding,record:{...wi,phase:undefined}}),/MIGRATION_INVALID_JOURNAL/u);
 assert.equal(projectUpdateJournal({source:"windows",binding:{...binding,validatedHistoricalScope:false},record:{...wi,state:"succeeded"}}).approvalState,"unknown");
});

const receiptScope = {
  source: "oracle", ownerId: "owner", repositoryId: "repo", materializationId: "oracle-fixture",
  hostId: "host", workspaceId: "fixture-workspace",
};
const receiptHash = value => createHash("sha256").update(value).digest("hex");
const receiptIdentity = key => ({
  workspaceId: receiptScope.workspaceId, operation: "git_push_branch", targetResource: "origin/fixture",
  canonicalArgumentsDigest: "1".repeat(64), idempotencyKey: key,
});

function receiptSnapshot(receipts) {
  const namespace = "f".repeat(64);
  const files = receipts.map(receipt => ({
    name: receiptHash(receipt.identity.idempotencyKey) + ".json",
    content: Buffer.from(JSON.stringify(receipt) + "\n"),
  })).sort((a, b) => a.name.localeCompare(b.name));
  const digest = receiptHash(JSON.stringify([namespace, files.map(file => file.name + ":" + receiptHash(file.content))]));
  return { workspaceId: receiptScope.workspaceId, layout: "external", namespace, digest, files };
}

test("stages exact receipt bytes and proves offline replay after restoring SQLite", async t => {
  const completed = { identity: receiptIdentity("done"), state: "completed", result: { remoteSha: "a".repeat(40) } };
  const pending = { identity: receiptIdentity("pending"), state: "reconciliation_required" };
  const snapshot = receiptSnapshot([completed, pending]);
  const manifest = { count: 2, digest: snapshot.digest };
  const db = memory(t);
  const staging = openGitReceiptStaging(db, receiptScope);
  assert.deepEqual(staging.importSnapshot(snapshot, manifest), {
    inserted: 2, repeated: 0, ...manifest, counts: { reserved: 0, executing: 0, completed: 1, reconciliation_required: 1 },
  });
  const repeated = staging.importSnapshot(snapshot, manifest);
  assert.equal(repeated.inserted, 0);
  assert.equal(repeated.repeated, 2);
  const directory = mkdtempSync(join(tmpdir(), "mcp-receipts-restore-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, "backup.sqlite");
  await backup(db, filename);
  const restored = new DatabaseSync(filename, { readOnly: true });
  try {
    const recovered = openGitReceiptStaging(restored, receiptScope, { readOnly: true });
    assert.throws(() => recovered.importSnapshot(snapshot, manifest), /MIGRATION_STAGING_READ_ONLY/u);
    assert.deepEqual(recovered.verifySnapshot(manifest), { ...manifest, counts: repeated.counts });
    assert.deepEqual(recovered.replay(completed.identity, manifest), { disposition: "replay_completed", receipt: completed });
    assert.deepEqual(recovered.replay(pending.identity, manifest), { disposition: "reconciliation_required", receipt: pending });
    assert.throws(() => recovered.replay(receiptIdentity("absent"), manifest), /GIT_RECEIPT_TARGET_RECONCILIATION_REQUIRED/u);
    assert.throws(() => recovered.replay({ ...receiptIdentity("absent"), targetResource: "unrelated" }, manifest), /GIT_RECEIPT_NOT_FOUND/u);
    assert.throws(() => recovered.replay({ ...completed.identity, targetResource: "another-target" }, manifest), /idempotency/iu);
  } finally {
    restored.close();
  }
});

test("assesses every pending receipt without inferring an effect from a target match", t => {
  const target = "git:fixture-workspace:.:local:refs/heads/obsolete";
  const identity = key => ({ ...receiptIdentity(key), operation: "git_delete_branch", targetResource: target });
  const pending = ["exact", "noop", "conflict", "missing", "ambiguous"].map(key => ({
    identity: identity(key), state: "reconciliation_required",
  }));
  pending.push({ identity: identity("reserved"), state: "reserved" });
  const snapshot = receiptSnapshot(pending);
  const manifest = { count: pending.length, digest: snapshot.digest };
  const db = memory(t);
  const staging = openGitReceiptStaging(db, receiptScope);
  staging.importSnapshot(snapshot, manifest);
  const result = alreadyAbsent => ({
    status: "completed", root: ".", scope: "local", branch: "obsolete",
    expectedBranchSha: "a".repeat(40), baseBranch: "main", expectedBaseSha: "b".repeat(40), alreadyAbsent,
  });
  const proof = receiptSnapshot([
    { identity: identity("exact"), state: "completed", result: result(false) },
    { identity: identity("noop"), state: "completed", result: result(true) },
    { identity: { ...identity("conflict"), canonicalArgumentsDigest: "2".repeat(64) }, state: "completed", result: result(false) },
    { identity: identity("ambiguous"), state: "completed", result: { status: "completed" } },
    { identity: identity("other-key"), state: "completed", result: result(false) },
  ]);
  const evidenceDb = memory(t);
  const evidenceManifest = { count: proof.files.length, digest: proof.digest };
  openGitReceiptStaging(evidenceDb, receiptScope).importSnapshot(proof, evidenceManifest);
  const baseline = staging.assessPending(manifest);
  assert.equal(baseline.length, pending.length);
  assert.ok(baseline.every(row => row.evidenceStatus === "unknown" && row.evidenceReason === "evidence_missing" && row.replayProtection === "preserved"));
  const assessed = staging.assessPending(manifest, { db: evidenceDb, manifest: evidenceManifest });
  const byKey = key => assessed.find(row => row.slot === snapshot.files.findIndex(file => file.name === receiptHash(key) + ".json") + 1);
  assert.equal(byKey("exact").evidenceStatus, "applied");
  assert.equal(byKey("noop").evidenceStatus, "not_applied");
  assert.equal(byKey("conflict").evidenceReason, "identity_conflict");
  assert.equal(byKey("ambiguous").evidenceReason, "terminal_outcome_ambiguous");
  assert.equal(byKey("missing").evidenceReason, "evidence_missing");
  assert.equal(byKey("reserved").evidenceStatus, "unknown");
  assert.ok(assessed.every(row => row.replayProtection === "preserved"));
  assert.doesNotMatch(JSON.stringify(assessed), /idempotencyKey|canonicalArgumentsDigest|obsolete|other-key/u);
  for (const receipt of pending) {
    assert.deepEqual(staging.replay(receipt.identity, manifest), { disposition: "reconciliation_required", receipt });
  }
  assert.throws(() => staging.replay(identity("new-key"), manifest), /GIT_RECEIPT_TARGET_RECONCILIATION_REQUIRED/u);
  assert.throws(() => staging.assessPending(manifest, { db: evidenceDb, manifest: { ...evidenceManifest, digest: "0".repeat(64) } }), /GIT_RECEIPT_MANIFEST_MISMATCH/u);
  const otherDb = memory(t);
  openGitReceiptStaging(otherDb, { ...receiptScope, ownerId: "other-owner" }).importSnapshot(proof, evidenceManifest);
  assert.throws(() => staging.assessPending(manifest, { db: otherDb, manifest: evidenceManifest }), /GIT_RECEIPT_MANIFEST_MISMATCH/u);
  assert.deepEqual(staging.verifySnapshot(manifest).counts, { reserved: 1, executing: 0, completed: 0, reconciliation_required: 5 });
});

test("uses native result contracts and leaves ambiguous terminal outcomes unresolved", t => {
  const a = "a".repeat(40), b = "b".repeat(40);
  const root = "git:" + receiptScope.workspaceId + ":.";
  const target = root + ":.worktrees/fixture";
  const ref = root + ":origin:refs/heads/main";
  const checkout = root + ":local:checkout:refs/heads/main";
  const sync = { root: ".", remote: "origin", branch: "main", previousBranch: "main",
    previousHeadSha: a, previousTargetHeadSha: a, headSha: b, remoteSha: b,
    switched: false, fastForwarded: true, alreadyUpToDate: false };
  const merge = { root: ".", branch: "main", previousHeadSha: a, headSha: b,
    sourceHeadSha: b, fastForwarded: true };
  const cases = [
    ["git_create_branch", root, { root: ".", branch: "fixture", headSha: a }, "applied"],
    ["git_create_worktree", target, { root: ".", destination: ".worktrees/fixture", previousHeadSha: a, headSha: b, detached: true, created: true }, "applied"],
    ["git_remove_worktree", target, { root: ".", destination: ".worktrees/fixture", sourceHeadSha: a, removedWorktreeHeadSha: b, removed: true }, "applied"],
    ["git_commit", root, { root: ".", branch: "fixture", commitSha: b }, "applied"],
    ["git_stash_paths", root, { root: ".", branch: "fixture", headSha: a, previousStashSha: a, stashSha: b, paths: ["file.txt"] }, "applied"],
    ["git_stash_paths", root, { root: ".", branch: "fixture", headSha: a, previousStashSha: b, stashSha: b, paths: ["file.txt"] }, "unknown"],
    ["git_merge_branch", root, merge, "applied"],
    ["git_merge_branch", root, { ...merge, previousHeadSha: b }, "not_applied"],
    ["git_merge_branch", root, { ...merge, sourceHeadSha: a }, "unknown"],
    ["git_sync_branch", ref, sync, "applied"],
    ["git_sync_branch", ref, { ...sync, previousHeadSha: b, previousTargetHeadSha: b, fastForwarded: false, alreadyUpToDate: true }, "not_applied"],
    ["git_sync_branch", ref, { ...sync, fastForwarded: false, alreadyUpToDate: true }, "unknown"],
    ["git_sync_branch", checkout, { root: ".", mode: "local", branch: "main", previousBranch: "fixture",
      previousHeadSha: a, previousTargetHeadSha: b, headSha: b, switched: true, fastForwarded: false, alreadyUpToDate: true }, "applied"],
    ["git_create_worktree", target + "-other", { root: ".", destination: ".worktrees/fixture", previousHeadSha: a, headSha: b, detached: true, created: true }, "unknown"],
    ["git_push_branch", ref, { status: "completed", root: ".", remote: "origin", branch: "main", localSha: b, remoteSha: b }, "unknown"],
    ["github_merge_pull_request", "github:iFael/mcp-access-stack:pull/123", { status: "completed", number: 123, merged: true, mergeSha: b }, "unknown"],
    ["github_workflow_operation", "github:iFael/mcp-access-stack:workflow/release.yml:operation/aa9d1ae1-ad3a-4bc1-8118-be0101d5a021", { status: "submitted", operationId: "aa9d1ae1-ad3a-4bc1-8118-be0101d5a021" }, "unknown"],
  ];
  const rows = cases.map(([operation, targetResource], index) => ({
    identity: { ...receiptIdentity("case-" + index), operation, targetResource }, state: "reconciliation_required",
  }));
  const source = receiptSnapshot(rows);
  const evidence = receiptSnapshot(rows.map((row, index) => ({ ...row, state: "completed", result: cases[index][2] })));
  const manifest = { count: rows.length, digest: source.digest };
  const evidenceManifest = { count: rows.length, digest: evidence.digest };
  const sourceDb = memory(t), evidenceDb = memory(t);
  const staging = openGitReceiptStaging(sourceDb, receiptScope);
  staging.importSnapshot(source, manifest);
  openGitReceiptStaging(evidenceDb, receiptScope).importSnapshot(evidence, evidenceManifest);
  const report = staging.assessPending(manifest, { db: evidenceDb, manifest: evidenceManifest });
  for (const [index, row] of rows.entries()) {
    const slot = source.files.findIndex(file => file.name === receiptHash(row.identity.idempotencyKey) + ".json") + 1;
    assert.equal(report.find(item => item.slot === slot).evidenceStatus, cases[index][3], "case " + index);
  }
  assert.throws(() => staging.replay({ ...rows[15].identity, targetResource: "github:ifael/mcp-access-stack:pull/123", idempotencyKey: "fresh-key" }, manifest),
    /GIT_RECEIPT_TARGET_RECONCILIATION_REQUIRED/u);
  assert.throws(() => staging.assessPending(manifest, { db: sourceDb, manifest }), /GIT_RECEIPT_INVALID_CORROBORATION/u);
  evidenceDb.prepare("UPDATE migration_shadow SET payload=? WHERE key<>''").run("corrupt");
  assert.throws(() => staging.assessPending(manifest, { db: evidenceDb, manifest: evidenceManifest }), /MIGRATION_STAGING_CORRUPT/u);
});

test("preserves the entire pending population at the observed Oracle inventory scale", t => {
  const rows = Array.from({ length: 3967 }, (_, index) => {
    const identity = receiptIdentity("scale-fixture-" + index);
    return index < 3880 ? { identity, state: "completed", result: { remoteSha: "a".repeat(40) } }
      : { identity, state: index === 3880 ? "reserved" : "reconciliation_required" };
  });
  const snapshot = receiptSnapshot(rows);
  const manifest = { count: rows.length, digest: snapshot.digest };
  const staging = openGitReceiptStaging(memory(t), receiptScope);
  const imported = staging.importSnapshot(snapshot, manifest);
  assert.deepEqual(imported.counts, { completed: 3880, reserved: 1, executing: 0, reconciliation_required: 86 });
  const report = staging.assessPending(manifest);
  assert.equal(report.length, 87);
  assert.equal(new Set(report.map(row => row.slot)).size, 87);
  assert.ok(report.every(row => row.evidenceStatus === "unknown" && row.replayProtection === "preserved"));
  assert.equal(report.filter(row => row.state === "reserved").length, 1);
  assert.doesNotMatch(JSON.stringify(report), /scale-fixture-|idempotencyKey|canonicalArgumentsDigest/u);
  assert.deepEqual(staging.verifySnapshot(manifest).counts, imported.counts);
});

test("all pending identities survive restore and changed manifest or corruption fails closed", async t => {
  const rows = ["reserved", "executing", "reconciliation_required", "reconciliation_required"].map((state, index) => ({
    identity: receiptIdentity("preserve-" + index), state,
  }));
  const snapshot = receiptSnapshot(rows);
  const manifest = { count: rows.length, digest: snapshot.digest };
  const db = memory(t);
  const staging = openGitReceiptStaging(db, receiptScope);
  staging.importSnapshot(snapshot, manifest);
  const before = staging.assessPending(manifest);
  const directory = mkdtempSync(join(tmpdir(), "mcp-pending-restore-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, "copy.sqlite");
  await backup(db, filename);
  const restored = new DatabaseSync(filename, { readOnly: true });
  try {
    const copy = openGitReceiptStaging(restored, receiptScope, { readOnly: true });
    assert.deepEqual(copy.assessPending(manifest), before);
    for (const receipt of rows) assert.equal(copy.replay(receipt.identity, manifest).disposition, "reconciliation_required");
    assert.throws(() => copy.replay(receiptIdentity("fresh"), manifest), /GIT_RECEIPT_TARGET_RECONCILIATION_REQUIRED/u);
    assert.throws(() => copy.assessPending({ ...manifest, count: 3 }), /GIT_RECEIPT_MANIFEST_MISMATCH/u);
  } finally { restored.close(); }
  db.prepare("UPDATE migration_shadow SET payload=? WHERE key<>''").run("corrupted");
  assert.throws(() => staging.assessPending(manifest), /MIGRATION_STAGING_CORRUPT/u);
});

test("imports the file store snapshot without mutating it or repeating its Git effect", async t => {
  const { register } = await import("tsx/esm/api");
  const unregister = register();
  let FileMutationReceiptStore;
  try {
    ({ FileMutationReceiptStore } = await import("../services/workspace-agent/src/source-control/file-mutation-receipt-store.ts"));
  } finally {
    unregister();
  }
  const directory = mkdtempSync(join(tmpdir(), "mcp-git-receipt-fixture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const workspaceRoot = join(directory, "checkout");
  mkdirSync(workspaceRoot);
  const store = new FileMutationReceiptStore(workspaceRoot, {
    workspaceId: receiptScope.workspaceId, stateRoot: join(directory, "state"),
  });
  const identity = receiptIdentity("from-file-store");
  await store.reserve(identity);
  await store.markExecuting(identity);
  const original = await store.markCompleted(identity, { remoteSha: "a".repeat(40) });
  const inventory = await store.inventory();
  assert.equal(inventory.state, "ready");

  const staging = openGitReceiptStaging(memory(t), receiptScope);
  assert.equal(staging.importSnapshot(await store.snapshotForMigration(inventory.digest), inventory).inserted, 1);
  assert.deepEqual(staging.replay(identity, inventory), { disposition: "replay_completed", receipt: original });
  assert.deepEqual(await store.inventory(), inventory);
});

test("imports a fenced Oracle snapshot and preserves unresolved receipts after restore", { skip: process.platform !== "linux" }, async t => {
  const { register } = await import("tsx/esm/api");
  const unregister = register();
  let FileMutationReceiptStore;
  try {
    ({ FileMutationReceiptStore } = await import("../services/workspace-agent/src/source-control/file-mutation-receipt-store.ts"));
  } finally {
    unregister();
  }
  const directory = mkdtempSync(join(tmpdir(), "mcp-fenced-receipt-fixture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const workspaceRoot = join(directory, "checkout");
  mkdirSync(workspaceRoot);
  const options = { workspaceId: receiptScope.workspaceId, stateRoot: join(directory, "state") };
  const store = new FileMutationReceiptStore(workspaceRoot, options);
  const pending = receiptIdentity("pending-old-effect");
  const completed = receiptIdentity("completed-old-effect");
  await store.reserve(pending);
  await store.markExecuting(pending);
  const original = await store.markReconciliationRequired(pending);
  await store.reserve(completed);
  await store.markExecuting(completed);
  const terminal = await store.markCompleted(completed, { remoteSha: "a".repeat(40) });
  const inventory = await store.inventory();
  assert.equal(inventory.state, "ready");
  const snapshot = await store.fenceForMigration(inventory.digest);
  const db = memory(t);
  const staging = openGitReceiptStaging(db, receiptScope);
  assert.equal(staging.importSnapshot(snapshot, inventory).inserted, 2);
  assert.equal(staging.importSnapshot(snapshot, inventory).repeated, 2);
  const filename = join(directory, "restore.sqlite");
  await backup(db, filename);
  const restored = new DatabaseSync(filename, { readOnly: true });
  try {
    const copy = openGitReceiptStaging(restored, receiptScope, { readOnly: true });
    assert.deepEqual(copy.verifySnapshot(inventory).counts, inventory.counts);
    assert.deepEqual(copy.replay(pending, inventory), { disposition: "reconciliation_required", receipt: original });
    assert.deepEqual(copy.replay(completed, inventory), { disposition: "replay_completed", receipt: terminal });
    assert.throws(() => copy.replay(receiptIdentity("fresh-key"), inventory), /GIT_RECEIPT_TARGET_RECONCILIATION_REQUIRED/u);
  } finally {
    restored.close();
  }
  const oldWriter = new FileMutationReceiptStore(workspaceRoot, options);
  await assert.rejects(oldWriter.reserve(receiptIdentity("fresh-key")));
  assert.deepEqual(await oldWriter.snapshotForMigration(inventory.digest), snapshot);
});

test("moves a genuinely fenced fixture to canonical ledger admission without repeating its effect", { skip: process.platform !== "linux" }, async t => {
  const { register } = await import("tsx/esm/api");
  const unregister = register();
  let FileMutationReceiptStore, SqliteReleaseLedger, SqliteMutationReceiptStore, activateAuthenticatedReceiptSources;
  try {
    ({ FileMutationReceiptStore } = await import("../services/workspace-agent/src/source-control/file-mutation-receipt-store.ts"));
    ({ SqliteReleaseLedger } = await import("../services/oracle-release-orchestrator/src/storage/sqlite-release-ledger.ts"));
    ({ SqliteMutationReceiptStore } = await import("../services/oracle-release-orchestrator/src/storage/sqlite-mutation-receipt-store.ts"));
    ({ activateAuthenticatedReceiptSources } = await import("../services/oracle-release-orchestrator/src/receipt-migration-coordinator.ts"));
  } finally {
    unregister();
  }
  const native = await import("@vs-code-gpt/shared");
  const directory = mkdtempSync(join(tmpdir(), "mcp-ledger-fence-fixture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const workspaceRoot = join(directory, "checkout");
  mkdirSync(workspaceRoot);
  const binding = {
    ownerScope: "user:usr_00000000-0000-4000-8000-000000000001",
    repositoryId: "repo_00000000-0000-4000-8000-000000000001",
    materializationId: "mat_00000000-0000-4000-8000-000000000001",
    hostId: "oracle-fixture", workspaceId: receiptScope.workspaceId, source: "oracle",
    canonicalRepository: "fixture/repo",
  };
  const options = { workspaceId: binding.workspaceId, stateRoot: join(directory, "state") };
  const legacy = new FileMutationReceiptStore(workspaceRoot, options);
  const pending = { ...receiptIdentity("pending-push"),
    targetResource: "git:" + binding.workspaceId + ":.:origin:refs/heads/fixture" };
  const completed = { ...pending, idempotencyKey: "completed-push" };
  await legacy.reserve(pending);
  await legacy.markExecuting(pending);
  const original = await legacy.markReconciliationRequired(pending);
  await legacy.reserve(completed);
  await legacy.markExecuting(completed);
  const terminal = await legacy.markCompleted(completed, { remoteSha: "a".repeat(40) });
  const inventory = await legacy.inventory();
  assert.equal(inventory.state, "ready");
  const databasePath = join(directory, "ledger.sqlite");
  const ledger = SqliteReleaseLedger.open({ databasePath, releaseRoot: workspaceRoot });
  const principal = { ownerScope:binding.ownerScope, repositoryId:binding.repositoryId, authenticatedActorId:"fixture-owner" };
  const operationId = "00000000-0000-4000-8000-000000000003";
  const activate = () => activateAuthenticatedReceiptSources(ledger,native,principal,operationId,{
    withActivationGate: async (id,work) => { assert.equal(id,operationId); return work(); },
    readApproval: async () => ({...principal,operationId,inventoryRevision:"fixture-1",
      expiresAtMs:200,effectsQuiescent:true,sources:[{binding,digest:inventory.digest}]}),
    readQuiescence: async request => ({
      version:1,purpose:"receipt-writer-quiescence",operationId,scopeSha:receiptHash(JSON.stringify(["receipt-writer-quiescence-v1",request])),
      externalEffectsEvidenceSha:receiptHash("fixture external effects"),retirementEvidenceSha:receiptHash("fixture retirement"),
      observedAtMs:50,expiresAtMs:150,
    }),
    readFencedSnapshot: async (source,digest) => {
      assert.deepEqual(source,binding);
      return legacy.fencedSnapshotForMigration(digest);
    },
    now:()=>100,
  });
  try {
    const adapter = new SqliteMutationReceiptStore(ledger, native, binding);
    await assert.rejects(activate());
    await assert.rejects(adapter.reserve(pending));
    assert.equal(ledger.all("SELECT * FROM mutation_receipt_sources").length,0);
    const snapshot = await legacy.fenceForMigration(inventory.digest);
    // Only this disposable fixture has a complete, independently fenced source set.
    assert.equal((await activate()).activated, true);
    assert.equal((await activate()).activated, false);
    assert.deepEqual(await adapter.reserve(pending), { disposition: "reconciliation_required", receipt: original });
    assert.deepEqual(await adapter.reserve(completed), { disposition: "replay_completed", receipt: terminal });
    await assert.rejects(adapter.reserve({ ...pending, idempotencyKey: "fresh-key",
      targetResource: "git:" + binding.workspaceId + ":.:different-remote:refs/heads/fixture" }));
    await assert.rejects(adapter.markCompleted(pending, { remoteSha: "b".repeat(40) }));
    const independent = { ...pending, idempotencyKey: "independent-issue",
      operation: "github_issue_write", targetResource: "github:Fixture/Repo:issues" };
    assert.equal((await adapter.reserve(independent)).disposition, "execute");
    await adapter.markExecuting(independent);
    await adapter.markCompleted(independent, { ok: true });
    await assert.rejects(new FileMutationReceiptStore(workspaceRoot, options).reserve(independent));
    assert.deepEqual(await legacy.snapshotForMigration(inventory.digest), snapshot);
  } finally { ledger.close(); }
  const reopened = SqliteReleaseLedger.open({ databasePath, releaseRoot: workspaceRoot });
  try {
    const adapter = new SqliteMutationReceiptStore(reopened, native, binding);
    assert.deepEqual(await adapter.reserve(pending), { disposition: "reconciliation_required", receipt: original });
    assert.deepEqual(await adapter.reserve(completed), { disposition: "replay_completed", receipt: terminal });
  } finally { reopened.close(); }
});

test("rejects changed manifests, wrong sources, unbound identities and database corruption", t => {
  const receipt = { identity: receiptIdentity("done"), state: "reserved" };
  const snapshot = receiptSnapshot([receipt]);
  const manifest = { count: 1, digest: snapshot.digest };
  const db = memory(t);
  const staging = openGitReceiptStaging(db, receiptScope);
  const wrongWorkspace = receiptSnapshot([{ ...receipt, identity: { ...receipt.identity, workspaceId: "old-scope" } }]);
  assert.throws(() => staging.importSnapshot(wrongWorkspace, { count: 1, digest: wrongWorkspace.digest }), /GIT_RECEIPT_INVALID_SNAPSHOT/u);
  assert.throws(() => staging.importSnapshot(snapshot, { ...manifest, count: 2 }), /GIT_RECEIPT_MANIFEST_MISMATCH/u);
  assert.throws(() => staging.verifySnapshot(manifest), /GIT_RECEIPT_MANIFEST_MISMATCH/u);
  staging.importSnapshot(snapshot, manifest);
  const changed = receiptSnapshot([{ ...receipt, state: "executing" }]);
  assert.throws(() => staging.importSnapshot(changed, { count: 1, digest: changed.digest }), /MIGRATION_IDENTITY_CONFLICT/u);
  const wrongSource = openGitReceiptStaging(db, { ...receiptScope, hostId: "other-host" });
  assert.throws(() => wrongSource.verifySnapshot(manifest), /GIT_RECEIPT_MANIFEST_MISMATCH/u);
  assert.deepEqual(staging.verifySnapshot(manifest).counts, { reserved: 1, executing: 0, completed: 0, reconciliation_required: 0 });
  db.prepare("UPDATE migration_shadow SET payload=? WHERE key<>''").run("corrupted");
  assert.throws(() => staging.verifySnapshot(manifest), /MIGRATION_STAGING_CORRUPT/u);
  db.exec("DELETE FROM migration_shadow WHERE key<>''");
  assert.throws(() => staging.importSnapshot(snapshot, manifest), /MIGRATION_STAGING_CORRUPT/u);
  assert.throws(() => staging.verifySnapshot(manifest), /GIT_RECEIPT_MANIFEST_MISMATCH/u);
  assert.throws(() => openMigrationStaging(db), /MIGRATION_NOT_DEDICATED_STAGING_DATABASE/u);
});