import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import * as native from "@vs-code-gpt/shared";
import type { MutationReceipt, MutationReceiptIdentity } from "@vs-code-gpt/shared";
import { SqliteReleaseLedger } from "../../src/storage/sqlite-release-ledger.js";
import { SqliteMutationReceiptStore, type ReceiptSourceBinding } from "../../src/storage/sqlite-mutation-receipt-store.js";
import { activateAuthenticatedReceiptSources, activatePrivateReceiptMigration, type PrivateReceiptMigrationPorts } from "../../src/receipt-migration-coordinator.js";
import { receiptQuiescenceScopeSha, type ReceiptQuiescenceRequest } from "../../src/receipt-quiescence.js";

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const fixtureProof = (request: ReceiptQuiescenceRequest) => ({
  version:1,purpose:"receipt-writer-quiescence",operationId:request.operationId,scopeSha:receiptQuiescenceScopeSha(request),
  externalEffectsEvidenceSha:hash("fixture external evidence"),retirementEvidenceSha:hash("fixture retirement evidence"),
  observedAtMs:50,expiresAtMs:150,
});
const oracle: ReceiptSourceBinding = {
  ownerScope: "user:usr_00000000-0000-4000-8000-000000000001",
  repositoryId: "repo_00000000-0000-4000-8000-000000000001",
  materializationId: "mat_00000000-0000-4000-8000-000000000001",
  hostId: "oracle-fixture", workspaceId: "oracle-workspace", source: "oracle",
  canonicalRepository: "fixture/repo",
};
const windows: ReceiptSourceBinding = {
  ...oracle, materializationId: "mat_00000000-0000-4000-8000-000000000002",
  hostId: "windows-fixture", workspaceId: "windows-workspace", source: "windows",
};
const otherRepo: ReceiptSourceBinding = {
  ...oracle, repositoryId: "repo_00000000-0000-4000-8000-000000000002",
  canonicalRepository: "fixture/other",
};
const identity = (key: string, source = oracle, overrides: Partial<MutationReceiptIdentity> = {}): MutationReceiptIdentity => ({
  workspaceId: source.workspaceId, operation: "git_commit", targetResource: "git:" + source.workspaceId + ":.",
  canonicalArgumentsDigest: "a".repeat(64), idempotencyKey: key, ...overrides,
});
const snapshot = (source: ReceiptSourceBinding, receipts: readonly MutationReceipt[]) => {
  const namespace = hash(source.materializationId);
  const files = receipts.map(receipt => ({
    name: hash(receipt.identity.idempotencyKey) + ".json",
    content: Buffer.from(JSON.stringify(receipt) + "\n"),
  })).sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const digest = hash(JSON.stringify([namespace, files.map(file => file.name + ":" + hash(file.content))]));
  return { workspaceId: source.workspaceId, layout: "external" as const, namespace, digest, count: files.length, files };
};

describe("canonical SQLite mutation receipt admission", () => {
  let root: string;
  let releaseRoot: string;
  let databasePath: string;
  let ledger: SqliteReleaseLedger;
  let store: SqliteMutationReceiptStore;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "mcp-receipt-ledger-"));
    releaseRoot = path.join(root, "release");
    mkdirSync(releaseRoot);
    databasePath = path.join(root, "state", "ledger.sqlite");
    ledger = SqliteReleaseLedger.open({ databasePath, releaseRoot });
    store = new SqliteMutationReceiptStore(ledger, native, oracle);
  });
  afterEach(() => {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  });
  const activate = (source: ReceiptSourceBinding, receipts: readonly MutationReceipt[], adapter: SqliteMutationReceiptStore) => {
    const batch = snapshot(source, receipts);
    adapter.importSnapshot(batch, batch);
    adapter.activateVerifiedSources([{ binding: source, digest: batch.digest }]);
    return batch;
  };

  it("imports immutable exact bytes but denies admission before the complete expected source set is verified", async () => {
    const reserved = { identity: identity("reserved"), state: "reserved" as const };
    const done = { identity: identity("done"), state: "completed" as const, result: { ok: true } };
    const a = snapshot(oracle, [reserved, done]);
    const b = snapshot(windows, []);
    const second = new SqliteMutationReceiptStore(ledger, native, windows);
    expect(store.importSnapshot(a,a)).toMatchObject({ inserted: 2, counts: { reserved: 1, completed: 1 } });
    expect(store.importSnapshot(a,a)).toMatchObject({ repeated: 2, inserted: 0 });
    expect(() => ledger.run("INSERT OR REPLACE INTO mutation_receipt_sources SELECT * FROM mutation_receipt_sources")).toThrow();
    await expect(store.reserve(identity("fresh"))).rejects.toMatchObject({ code: "RECONCILIATION_REQUIRED" });
    await expect(store.get("done")).rejects.toThrow();
    const expected = [{ binding: oracle, digest: a.digest }, { binding: windows, digest: b.digest }];
    expect(() => store.activateVerifiedSources(expected)).toThrow();
    second.importSnapshot(b,b);
    expect(() => store.activateVerifiedSources([expected[0]!])).toThrow();
    expect(() => store.activateVerifiedSources([expected[0]!, {...expected[1]!, digest: "0".repeat(64)}])).toThrow();
    expect(store.activateVerifiedSources(expected).activated).toBe(true);
    expect(store.activateVerifiedSources(expected).activated).toBe(false);
    expect(await store.reserve(done.identity)).toEqual({ disposition: "replay_completed", receipt: done });
    expect(await store.reserve(reserved.identity)).toEqual({ disposition: "reconciliation_required", receipt: reserved });
    await expect(store.markExecuting(reserved.identity)).rejects.toThrow();
    await expect(store.markCompleted(reserved.identity, { ok: true })).rejects.toThrow();
    await expect(store.reserve(identity("fresh"))).rejects.toThrow();
    expect((await second.reserve(identity("fresh", windows))).disposition).toBe("execute");
    const saved = ledger.all<{ key_sha: string; payload: Uint8Array }>("SELECT key_sha, payload FROM mutation_receipts WHERE historical = 1 ORDER BY key_sha");
    expect(saved.map(row => [row.key_sha + ".json", Buffer.from(row.payload)])).toEqual(a.files.map(file => [file.name,file.content]));
    expect(() => ledger.run("UPDATE mutation_receipts SET state='completed' WHERE historical=1")).toThrow();
    expect(() => ledger.run("DELETE FROM mutation_receipts WHERE historical=1")).toThrow();
    expect(() => ledger.run(`INSERT OR REPLACE INTO mutation_receipts
      SELECT owner_scope, repository_id, materialization_id, key_sha, payload, payload_sha, state, 0
      FROM mutation_receipts WHERE historical = 1`)).toThrow();
    expect(() => ledger.run("INSERT OR REPLACE INTO mutation_receipt_authorities SELECT * FROM mutation_receipt_authorities")).toThrow();
    expect(() => ledger.run("INSERT OR REPLACE INTO mutation_receipt_events SELECT * FROM mutation_receipt_events")).toThrow();
  });

  it("preserves an approved Windows historical identity without permitting new replay under the old identity", async () => {
    const oldWorkspace = "previous-windows-workspace";
    const legacyBinding = { ...windows, workspaceId: oldWorkspace };
    const approvedWindows = { ...windows, historicalWorkspaceDigest: hash(JSON.stringify(["receipt-origin-workspace-v1", oldWorkspace])) };
    const receipt = { identity: identity("historical-completed", legacyBinding), state: "completed" as const, result: { ok: true } };
    const batch = snapshot(legacyBinding, [receipt]);
    const receiver = new SqliteMutationReceiptStore(ledger, native, approvedWindows);
    // A legacy rehearsal is NOT a retired/fenced source. Only the fixture's
    // independently asserted external snapshot is used for import.
    expect(() => receiver.importSnapshot({ ...batch, layout: "legacy" }, batch)).toThrow();
    const unapproved = new SqliteMutationReceiptStore(ledger, native, windows);
    expect(() => unapproved.importSnapshot(batch,batch)).toThrow();
    const wrong = new SqliteMutationReceiptStore(ledger, native, { ...windows, historicalWorkspaceDigest: "0".repeat(64) });
    expect(() => wrong.importSnapshot(batch,batch)).toThrow();
    expect(() => new SqliteMutationReceiptStore(ledger, native, { ...oracle, historicalWorkspaceDigest: approvedWindows.historicalWorkspaceDigest })).toThrow();
    expect(() => new SqliteMutationReceiptStore(ledger, native, { ...windows, historicalWorkspaceDigest: hash(JSON.stringify(["receipt-origin-workspace-v1", windows.workspaceId])) })).toThrow();
    expect(ledger.all("SELECT * FROM mutation_receipt_sources")).toHaveLength(0);
    expect(receiver.importSnapshot(batch,batch)).toMatchObject({ inserted: 1 });
    expect(receiver.importSnapshot(batch,batch)).toMatchObject({ repeated: 1 });
    const expected = [{ binding: approvedWindows, digest: batch.digest }];
    expect(receiver.activateVerifiedSources(expected).activated).toBe(true);
    const saved = ledger.all<{ payload: Uint8Array }>("SELECT payload FROM mutation_receipts WHERE historical = 1");
    expect(saved.map(row => Buffer.from(row.payload))).toEqual(batch.files.map(file => file.content));
    await expect(receiver.get(receipt.identity.idempotencyKey)).rejects.toThrow();
    await expect(receiver.reserve(receipt.identity)).rejects.toThrow();
    await expect(receiver.reserve(identity(receipt.identity.idempotencyKey, windows))).rejects.toThrow();
    const fresh = identity("fresh-current-identity", windows);
    const reopened = new SqliteMutationReceiptStore(ledger, native, approvedWindows);
    expect((await reopened.reserve(fresh)).disposition).toBe("execute");
    await reopened.markExecuting(fresh);
    await reopened.markCompleted(fresh,{ ok: true });
    expect((await reopened.reserve(fresh)).disposition).toBe("replay_completed");
  });

  it("requires a complete source set and stable historical digest in the trusted coordinator", async () => {
    const oldWorkspace = "previous-windows-workspace";
    const legacyBinding = { ...windows, workspaceId: oldWorkspace };
    const approvedWindows = { ...windows, historicalWorkspaceDigest: hash(JSON.stringify(["receipt-origin-workspace-v1", oldWorkspace])) };
    const a = snapshot(oracle, []);
    const b = snapshot(legacyBinding, [{identity: identity("pending-old", legacyBinding), state: "reconciliation_required"}]);
    const principal = { ownerScope: oracle.ownerScope, repositoryId: oracle.repositoryId, authenticatedActorId: "fixture-owner" };
    const operationId = "00000000-0000-4000-8000-000000000003";
    const approval = { ...principal, operationId, inventoryRevision: "fixture-revision",
      expiresAtMs: 200, effectsQuiescent: true, sources: [{ binding: oracle, digest: a.digest }, { binding: approvedWindows, digest: b.digest }] };
    let current = approval;
    let retired = false;
    const run = () => activateAuthenticatedReceiptSources(ledger,native,principal,operationId,{
      readApproval: async () => current, readQuiescence: async request=>fixtureProof(request), withActivationGate: async (_id, work) => work(),
      readFencedSnapshot: async binding => binding.materializationId === windows.materializationId ?
        (retired ? b : { ...b, layout: "legacy" }) : a, now: () => 100,
    });
    await expect(run()).rejects.toThrow();
    expect(ledger.all("SELECT * FROM mutation_receipt_sources")).toHaveLength(0);
    retired = true; // isolated fixture, not a real Windows fence
    current = { ...approval, sources: [{ binding: oracle,digest: a.digest },
      { binding: { ...approvedWindows, historicalWorkspaceDigest: "0".repeat(64) }, digest: b.digest }] };
    await expect(run()).rejects.toThrow();
    expect(ledger.all("SELECT * FROM mutation_receipt_sources")).toHaveLength(0);
    current = approval;
    expect(await run()).toMatchObject({ activated: true });
    expect(await run()).toMatchObject({ activated: false });
    // Unresolved old-local identities conservatively block new work; no
    // rewrite, completion, deletion, or automatic reconciliation is attempted.
    await expect(store.reserve(identity("new-oracle-operation"))).rejects.toThrow();
    const receiver = new SqliteMutationReceiptStore(ledger,native,approvedWindows);
    await expect(receiver.reserve(identity("new-windows-operation",windows))).rejects.toThrow();
  });

  it("rejects an executing, corrupt, changed or wrong-workspace snapshot without partial import", () => {
    const invalid = snapshot(oracle, [
      { identity: identity("prior"), state: "completed", result: null },
      { identity: identity("executing"), state: "executing" },
    ]);
    expect(() => store.importSnapshot(invalid,invalid)).toThrow();
    expect(ledger.all("SELECT * FROM mutation_receipt_sources")).toHaveLength(0);
    expect(ledger.all("SELECT * FROM mutation_receipts")).toHaveLength(0);
    const mismatch = snapshot(oracle, [{ identity: identity("foreign", windows), state: "reserved" }]);
    expect(() => store.importSnapshot(mismatch,mismatch)).toThrow();
    const good = snapshot(oracle, [{ identity: identity("good"), state: "reconciliation_required" }]);
    expect(() => store.importSnapshot(good, {...good, count: 2})).toThrow();
    expect(ledger.all("SELECT * FROM mutation_receipt_sources")).toHaveLength(0);
    store.importSnapshot(good,good);
    const changed = snapshot(oracle, [{ identity: identity("good"), state: "completed", result: null }]);
    expect(() => store.importSnapshot(changed,changed)).toThrow();
    expect(ledger.all("SELECT * FROM mutation_receipts")).toHaveLength(1);
    const wrongHost = new SqliteMutationReceiptStore(ledger, native, {...oracle, hostId: "unverified"});
    expect(() => wrongHost.activateVerifiedSources([{binding:oracle,digest:good.digest}])).toThrow();
  });

  it("blocks equivalent remote effects across materializations, UUIDs and GitHub name case, not independent local scopes or repositories", async () => {
    const pending = identity("old-workflow", oracle, {
      operation: "github_workflow_operation", targetResource: "github:Fixture/Repo:workflow/release-tag-bootstrap.yml:operation/old",
    });
    const a = snapshot(oracle, [{identity:pending,state:"reconciliation_required"}]);
    const b = snapshot(windows, []);
    const second = new SqliteMutationReceiptStore(ledger,native,windows);
    store.importSnapshot(a,a); second.importSnapshot(b,b);
    store.activateVerifiedSources([{binding:oracle,digest:a.digest},{binding:windows,digest:b.digest}]);
    await expect(second.reserve(identity("new-id",windows,{
      operation:"github_workflow_operation",targetResource:"github:fixture/repo:workflow/release-tag-bootstrap.yml:operation/new",
    }))).rejects.toThrow();
    await expect(second.reserve(identity("new-push",windows,{
      operation:"git_push_branch",targetResource:"git:"+windows.workspaceId+":.:another-remote:refs/heads/main",
    }))).rejects.toThrow();
    expect((await second.reserve(identity("local-ok",windows))).disposition).toBe("execute");
    const independent = new SqliteMutationReceiptStore(ledger,native,otherRepo);
    activate(otherRepo,[],independent);
    expect((await independent.reserve(identity("new-id",otherRepo,{
      operation:"github_workflow_operation",targetResource:"github:fixture/other:workflow/release-tag-bootstrap.yml:operation/new",
    }))).disposition).toBe("execute");
    await expect(second.reserve(identity("foreign",windows,{
      operation:"github_merge_pull_request",targetResource:"github:fixture/other:pull/1",
    }))).rejects.toThrow();
  });

  it("persists native reservations and events atomically, prevents competing admission and survives an offline restore", async () => {
    activate(oracle,[],store);
    const request = identity("new-operation");
    const competing = identity("competing-key");
    const other = SqliteReleaseLedger.open({databasePath,releaseRoot});
    const second = new SqliteMutationReceiptStore(other,native,oracle);
    try {
      const results = await Promise.allSettled([store.reserve(request),second.reserve(competing)]);
      expect(results[0]).toMatchObject({status:"fulfilled",value:{disposition:"execute"}});
      expect(results[1]).toMatchObject({status:"rejected"});
      expect((await second.reserve(request)).disposition).toBe("reconciliation_required");
      await store.markExecuting(request);
      await expect(second.markExecuting(request)).rejects.toThrow();
      await store.markReconciliationRequired(request);
      await store.markReconciliationRequired(request);
      expect(ledger.all("SELECT state FROM mutation_receipt_events ORDER BY seq")).toEqual([
        {state:"reserved"},{state:"executing"},{state:"reconciliation_required"},
      ]);
    } finally { other.close(); }
    ledger.close();
    const backup = path.join(root,"offline.sqlite");
    copyFileSync(databasePath,backup);
    ledger = SqliteReleaseLedger.open({databasePath:backup,releaseRoot});
    store = new SqliteMutationReceiptStore(ledger,native,oracle);
    expect((await store.reserve(request)).disposition).toBe("reconciliation_required");
    await expect(store.reserve(competing)).rejects.toThrow();
    await store.markCompleted(request,{ok:true});
    expect((await store.reserve(request)).disposition).toBe("replay_completed");
    expect((await store.reserve(competing)).disposition).toBe("execute");
    expect(ledger.all("SELECT state FROM mutation_receipt_events ORDER BY seq")).toEqual([
      {state:"reserved"},{state:"executing"},{state:"reconciliation_required"},{state:"completed"},{state:"reserved"},
    ]);
  });

  it("requires exact independent approval and every fenced source, then activates the one ledger", async () => {
    const a = snapshot(oracle, [{identity:identity("prior"),state:"reconciliation_required"}]);
    const b = snapshot(windows, []);
    const principal = { ownerScope:oracle.ownerScope,repositoryId:oracle.repositoryId,authenticatedActorId:"fixture-owner" };
    const operationId = "00000000-0000-4000-8000-000000000003";
    const approved = { ...principal, operationId, inventoryRevision:"fixture-revision-1",
      expiresAtMs:200, effectsQuiescent:true,
      sources:[{binding:oracle,digest:a.digest},{binding:windows,digest:b.digest}] };
    let approval = approved;
    let missing = true;
    let drift = false;
    let gateAvailable = false;
    let proofMode: "valid" | "missing" | "foreign" | "revoked" | "changed" = "valid";
    let proofReads = 0;
    const activate = () => activateAuthenticatedReceiptSources(ledger,native,principal,operationId,{
      readApproval: async () => approval,
      readQuiescence: async request => {
        proofReads++;
        if (proofMode === "missing" || (proofMode === "revoked" && proofReads > 1)) return undefined;
        const proof=fixtureProof(request);
        if (proofMode === "foreign") return {...proof,scopeSha:hash("wrong inventory")};
        if (proofMode === "changed" && proofReads > 1) return {...proof,externalEffectsEvidenceSha:hash("changed evidence")};
        return proof;
      },
      withActivationGate: async (id, work) => {
        expect(id).toBe(operationId);
        if (!gateAvailable) throw new Error("fixture gate unavailable");
        return work();
      },
      readFencedSnapshot: async binding => {
        if (binding.materializationId === windows.materializationId) {
          if (drift) approval = {...approved,inventoryRevision:"fixture-revision-2"};
          return missing ? undefined : b;
        }
        return a;
      },
      now:()=>100,
    });
    await expect(activate()).rejects.toThrow();
    expect(ledger.all("SELECT * FROM mutation_receipt_sources")).toHaveLength(0);
    missing = false;
    await expect(activate()).rejects.toThrow("fixture gate unavailable");
    expect(ledger.all("SELECT * FROM mutation_receipt_sources")).toHaveLength(0);
    gateAvailable = true;
    approval = {...approved,authenticatedActorId:"other-owner"};
    await expect(activate()).rejects.toThrow();
    approval = {...approved,expiresAtMs:100};
    await expect(activate()).rejects.toThrow();
    approval = {...approved,effectsQuiescent:false};
    await expect(activate()).rejects.toThrow();
    approval = approved;
    drift = true;
    await expect(activate()).rejects.toThrow();
    expect(ledger.all("SELECT * FROM mutation_receipt_authorities")).toHaveLength(0);
    expect(ledger.all("SELECT * FROM mutation_receipt_sources")).toHaveLength(0);
    drift = false;
    approval = approved;
    for (const mode of ["missing","foreign","revoked","changed"] as const) {
      proofMode=mode; proofReads=0;
      await expect(activate()).rejects.toThrow();
      expect(ledger.all("SELECT * FROM mutation_receipt_sources")).toHaveLength(0);
      expect(store.observeActivation(operationId)).toEqual({state:"absent"});
    }
    proofMode="valid"; proofReads=0;
    expect(store.observeActivation(operationId)).toEqual({state:"absent"});
    const committed = await activate();
    expect(committed).toMatchObject({activated:true});
    expect(store.observeActivation(operationId)).toMatchObject({state:"committed",sourceSetSha:committed.sourceSetSha});
    expect(await activate()).toMatchObject({activated:false});
    expect(() => store.observeActivation("00000000-0000-4000-8000-000000000004")).toThrow();
    approval = {...approved,expiresAtMs:300};
    await expect(activate()).rejects.toThrow();
    expect(ledger.all("SELECT * FROM mutation_receipt_activation_operations")).toHaveLength(1);
    expect(() => ledger.run("DELETE FROM mutation_receipt_activation_operations", [])).toThrow();
    await expect(store.reserve(identity("new"))).rejects.toThrow();
    const second = new SqliteMutationReceiptStore(ledger,native,windows);
    expect((await second.reserve(identity("independent",windows))).disposition).toBe("execute");
  });

  it("connects the encrypted private reader to the exact held inventory and reconciles the original activation", async () => {
    const batch = snapshot(oracle,[{identity:identity("old"),state:"completed",result:null}]);
    const principal = { ownerScope:oracle.ownerScope,repositoryId:oracle.repositoryId,authenticatedActorId:"fixture-owner" };
    const operationId = "00000000-0000-4000-8000-000000000005";
    const inventoryRevision = "a".repeat(64);
    const approval = { ...principal, operationId, inventoryRevision, expiresAtMs:200, effectsQuiescent:true,
      sources:[{binding:oracle,digest:batch.digest}] };
    const item = { id:oracle.materializationId, userId:oracle.ownerScope.slice(5), repositoryId:oracle.repositoryId,
      runtimeId:oracle.hostId, workspaceId:oracle.workspaceId, path:"/fixture",platform:"linux" };
    let phase: "held" | "activation_started" = "held";
    let wrongCount = true, wrongHost = false, corrupt = false, intentCount = 0, evidenceMissing = false;
    const ports: PrivateReceiptMigrationPorts = {
      now:()=>100,
      readApproval: async()=>approval,
      readQuiescence: async request=>{
        expect(request.sources).toHaveLength(1);
        expect(request.sources[0]!.effects).toEqual([{receiptSha:hash(batch.files[0]!.content),operation:"git_commit",state:"completed"}]);
        return evidenceMissing ? undefined : fixtureProof(request);
      },
      inspectHold: async()=>({phase,inventory:{revision:inventoryRevision,materializations:[wrongHost ? {...item,runtimeId:"different"} : item]}}),
      verifySources: async()=>[{materializationId:item.id,inventoryRevision,digest:batch.digest,count:wrongCount ? 0 : 1}],
      readPage: async request=>{
        const response = native.sealReceiptSnapshotPage({...request,workspaceId:item.workspaceId,materializationPath:item.path,
          canonicalRepository:oracle.canonicalRepository}, item.userId, batch);
        return corrupt && response.state === "encrypted" ? {...response,tag:"AAAAAAAAAAAAAAAAAAAAAA=="} : response;
      },
      beginActivation: async()=>{ intentCount++; if (phase !== "held") return false; phase="activation_started"; return true; },
    };
    const run=()=>activatePrivateReceiptMigration(ledger,native,principal,operationId,ports);
    await expect(run()).rejects.toThrow();
    wrongCount=false; wrongHost=true;
    await expect(run()).rejects.toThrow();
    wrongHost=false; corrupt=true;
    await expect(run()).rejects.toThrow();
    expect(intentCount).toBe(0);
    expect(store.observeActivation(operationId)).toEqual({state:"absent"});
    corrupt=false; evidenceMissing=true;
    await expect(run()).rejects.toThrow();
    expect(intentCount).toBe(0);
    evidenceMissing=false;
    const result=await run();
    expect(result.activated).toBe(true);
    expect(store.observeActivation(operationId)).toMatchObject({state:"committed",sourceSetSha:result.sourceSetSha});
    await expect(run()).rejects.toThrow();
    expect(intentCount).toBe(1);
  });

  it("rejects later source additions and corrupt persisted snapshot bytes on reopen", async () => {
    const a = activate(oracle,[{identity:identity("done"),state:"completed",result:null}],store);
    const second = new SqliteMutationReceiptStore(ledger,native,windows);
    const b = snapshot(windows,[]);
    expect(() => second.importSnapshot(b,b)).toThrow();
    expect(store.importSnapshot(a,a).repeated).toBe(1);
    // Simulate physical/logical corruption in a disposable copy, not an operation the API permits.
    ledger.run("DROP TRIGGER mutation_receipts_no_rewrite_history");
    ledger.run("UPDATE mutation_receipts SET payload_sha = ? WHERE historical = 1", ["0".repeat(64)]);
    ledger.close();
    ledger = SqliteReleaseLedger.open({databasePath,releaseRoot});
    store = new SqliteMutationReceiptStore(ledger,native,oracle);
    await expect(store.reserve(identity("new"))).rejects.toThrow();
  });
});
