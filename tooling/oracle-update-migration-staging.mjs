import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  parseMutationReceipt, reserveMutationReceipt, gitDeleteBranchCompletedResultSchema,
  gitCreateBranchResultSchema, gitCreateWorktreeResultSchema, gitRemoveWorktreeResultSchema,
  gitCommitResultSchema, gitStashPathsResultSchema, gitMergeBranchResultSchema, gitSyncBranchResultSchema,
} from "@vs-code-gpt/shared";

const APP_ID = 0x4d435042; // MCPB; never initialize an existing runtime database.
const ALLOWED = {
  oracle: new Set(["precheck","edge_stage","edge_activate","connector_tag","connector_release","oracle_prepare","oracle_promote","oracle_verify","companion_release","windows_prepare","windows_promote"]),
  windows: new Set(["prepare","promote"]),
};
const STATES = new Set(["running","succeeded","failed","needs_confirmation"]);
const TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;
const UPDATE = /^upd_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const SHA = /^[a-f0-9]{64}$/u;
const COMMIT = /^[a-f0-9]{40}$/u;
const TAG = /^v\d+\.\d+\.\d+-companion\.\d+$/u;
const FIELDS = new Set(["source","ownerId","repositoryId","materializationId","updateId","state","step","attempt","updatedAt","companionExpected","companionTag","sourceCommit","pendingEffects","approvalState"]);
const REQUIRED = ["source","ownerId","repositoryId","materializationId","updateId","state","step","attempt","updatedAt","pendingEffects","approvalState"];
const hash = (value) => createHash("sha256").update(value).digest("hex");

function invalid(message) { throw new Error(message); }
function clean(record) {
  if (!record || Object.getPrototypeOf(record)!==Object.prototype ||
    Object.keys(record).some(key=>!FIELDS.has(key)) || REQUIRED.some(key=>!Object.hasOwn(record,key))) invalid("MIGRATION_INVALID_RECORD");
  const { source, ownerId, repositoryId, materializationId, updateId, state, step, attempt, updatedAt,
    companionExpected, companionTag, sourceCommit, pendingEffects, approvalState }=record;
  if (typeof source!=="string" || !Object.hasOwn(ALLOWED,source) || !ALLOWED[source].has(step) || !STATES.has(state) ||
    ![ownerId,repositoryId,materializationId].every(id=>typeof id==="string" && TOKEN.test(id)) ||
    typeof updateId!=="string" || !UPDATE.test(updateId) || !Number.isSafeInteger(attempt) || attempt < 0 ||
    typeof updatedAt!=="string" || updatedAt.length!==24 || !Number.isFinite(Date.parse(updatedAt)) ||
    new Date(updatedAt).toISOString()!==updatedAt || !["not_required","pending","recorded","unknown"].includes(approvalState) ||
    !Array.isArray(pendingEffects) || pendingEffects.length>100 || new Set(pendingEffects).size!==pendingEffects.length ||
    !pendingEffects.every(id=>typeof id==="string" && TOKEN.test(id))) invalid("MIGRATION_INVALID_RECORD");
  if (source==="oracle") {
    if (typeof companionExpected!=="boolean" || typeof sourceCommit!=="string" || !COMMIT.test(sourceCommit) ||
      (companionTag!==undefined && (typeof companionTag!=="string" || !TAG.test(companionTag) || !companionExpected))) invalid("MIGRATION_INVALID_ORACLE");
  } else if (Object.hasOwn(record,"companionExpected") || Object.hasOwn(record,"sourceCommit") || typeof companionTag!=="string" ||
    !TAG.test(companionTag)) invalid("MIGRATION_INVALID_WINDOWS");
  // Fixed shape; a historical approval is a classification, not a credential or a grant.
  return {source,ownerId,repositoryId,materializationId,updateId,state,step,attempt,updatedAt,
    pendingEffects:[...pendingEffects].sort(),approvalState,
    ...(source==="oracle"?{companionExpected,sourceCommit}:{}),...(companionTag===undefined?{}:{companionTag})};
}

// Project one already-read journal to the staging contract. The caller must
// obtain the shared binding from trusted repository/device inventory, not the journal.
export function projectUpdateJournal({source,binding,record}) {
  if (!binding || !record || record.version!==1 || !record.data ||
    Object.getPrototypeOf(record)!==Object.prototype || Object.getPrototypeOf(record.data)!==Object.prototype ||
    (source!=="oracle" && source!=="windows")) invalid("MIGRATION_INVALID_JOURNAL");
  const data=record.data;
  const state=source==="oracle"?record.status:record.state;
  const step=source==="oracle"?record.step:record.phase;
  if (!ALLOWED[source].has(step) || !STATES.has(state)) invalid("MIGRATION_INVALID_JOURNAL");
  const live=state==="running" || state==="needs_confirmation";
  const pendingEffects=[];
  if(live && step.endsWith("prepare") && data.prepareRequested) pendingEffects.push("prepare");
  if(live && step.endsWith("promote") && data.promoteRequested) pendingEffects.push("promote");
  const workflow=({edge_stage:"stage",edge_activate:"activate",connector_tag:"bootstrap",connector_release:"release",companion_release:"companion"})[step];
  if(source==="oracle" && live && typeof workflow==="string" && Object.hasOwn(data,workflow)) pendingEffects.push(workflow);
  const identity={ownerId:binding.ownerId,repositoryId:binding.repositoryId,materializationId:binding.materializationId};
  // Missing legacy owner binding or uncertainty in a live gate fails closed.
  // Approval tokens and host cutover receipt filesystem paths are not portable.
  if(source==="oracle" && binding.oracleWorkspaceId!==undefined && record.workspaceId!==binding.oracleWorkspaceId) {
    invalid("MIGRATION_WORKSPACE_BINDING_MISMATCH");
  }
  if(source==="oracle" && record.ownerScope!==undefined && record.ownerScope!==binding.oracleOwnerScope) {
    invalid("MIGRATION_OWNER_BINDING_MISMATCH");
  }
  const approvalState=state==="needs_confirmation" || record.confirmation?"pending":
    live || binding.validatedHistoricalScope!==true?"unknown":"not_required";
  return clean({...identity, source, updateId:record.updateId, state, step,
    updatedAt:record.updatedAt, attempt:source==="oracle"?(data.windowsAttempt??0):(record.attempt??0),
    pendingEffects,approvalState,
    ...(source==="oracle"?{companionExpected:binding.companionExpected,sourceCommit:record.mainSha,companionTag:data.companionTag}:{companionTag:record.tag})});
}

export function describeMigrationBatch(records) {
  if (!Array.isArray(records) || records.length===0 || records.length>10000) invalid("MIGRATION_INVALID_BATCH");
  const items=records.map(value=>{
    const data=clean(value);
    const key=JSON.stringify([data.ownerId,data.repositoryId,data.materializationId,data.updateId,data.source]);
    const payload=JSON.stringify(data);
    return {key,payload,digest:hash(payload)};
  }).sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0);
  if (items.some((x,i)=>i>0 && x.key===items[i-1].key)) invalid("MIGRATION_DUPLICATE_BATCH_IDENTITY");
  return {count:items.length,digest:hash(JSON.stringify(items)),items};
}

function openStagingTable(db, appId, readOnly = false) {
  db.exec(readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    const id=db.prepare("PRAGMA application_id").get().application_id;
    const version=db.prepare("PRAGMA user_version").get().user_version;
    const objects=db.prepare("SELECT type,name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
    if (!readOnly && id===0 && version===0 && objects.length===0) {
      db.exec(`CREATE TABLE migration_shadow (key TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL) STRICT;
        PRAGMA application_id = ${appId}; PRAGMA user_version = 1;`);
    } else if (id!==appId || version!==1 || objects.length!==1 || objects[0].type!=="table" || objects[0].name!=="migration_shadow") {
      invalid("MIGRATION_NOT_DEDICATED_STAGING_DATABASE");
    }
    db.exec("COMMIT");
  } catch(e) { db.exec("ROLLBACK"); throw e; }
  const lookup=db.prepare("SELECT payload,digest FROM migration_shadow WHERE key=?");
  const write=db.prepare("INSERT INTO migration_shadow (key,payload,digest) VALUES (?,?,?)");
  const listing=db.prepare("SELECT key,payload,digest FROM migration_shadow ORDER BY key");
  return { lookup, write, listing };
}

function insertStagingItems(db, { lookup, write }, items, verify) {
  db.exec("BEGIN IMMEDIATE");
  let inserted = 0;
  let repeated = 0;
  try {
    for (const item of items) {
      const old = lookup.get(item.key);
      if (old) {
        if (old.digest !== item.digest || old.payload !== item.payload) invalid("MIGRATION_IDENTITY_CONFLICT");
        repeated++;
      } else {
        write.run(item.key, item.payload, item.digest);
        inserted++;
      }
    }
    const state = verify({ inserted, repeated });
    db.exec("COMMIT");
    return { inserted, repeated, ...state };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function openMigrationStaging(db) {
  const table = openStagingTable(db, APP_ID);
  const { listing } = table;
  function reconcile(){
    const rows=listing.all();
    const paired=new Map();
    for (const {key,payload,digest} of rows) {
      if (hash(payload)!==digest) invalid("MIGRATION_STAGING_CORRUPT");
      const row=clean(JSON.parse(payload));
      const group=[row.ownerId,row.repositoryId,row.materializationId,row.updateId];
      if (key!==JSON.stringify([...group,row.source])) invalid("MIGRATION_STAGING_CORRUPT");
      const id=JSON.stringify(group);
      const pair=paired.get(id)??{};
      pair[row.source]=row;
      paired.set(id,pair);
    }
    const blocked=[];
    for (const [id,{oracle,windows}] of paired) {
      const reasons=[];
      if (!oracle || (oracle.companionExpected && !windows) || (!oracle.companionExpected && windows)) reasons.push("source_pair_mismatch");
      if ([oracle,windows].some(r=>r && (r.state==="running" || r.state==="needs_confirmation" || r.pendingEffects.length ||
        r.approvalState==="pending" || r.approvalState==="unknown"))) reasons.push("pending_state");
      if (oracle && windows && (oracle.state!==windows.state || oracle.attempt!==windows.attempt ||
        oracle.companionTag!==windows.companionTag)) reasons.push("cross_source_mismatch");
      if(reasons.length) blocked.push({identity:JSON.parse(id),reasons});
    }
    return {records:rows.length,operations:paired.size,digest:hash(JSON.stringify(rows)),blocked};
  }
  function importBatch(records, expected) {
    const batch=describeMigrationBatch(records);
    if (!expected || typeof expected.digest!=="string" || !SHA.test(expected.digest) || batch.count!==expected.count || batch.digest!==expected.digest) invalid("MIGRATION_MANIFEST_MISMATCH");
    return insertStagingItems(db, table, batch.items, reconcile);
  }
  return {importBatch,reconcile};
}

// Only an independently verified receipt for the complete original identity
// can corroborate a terminal outcome. A native result may describe an
// already-existing remote effect rather than this invocation's change.
// Applied/not_applied describe the exact native receipt's verified target
// outcome, not attribution of an external actor or permission to retry.
// Evidence never authorizes replay or changes the production receipt.
function assessTerminalOutcome(original, evidence) {
  const unknown = evidenceReason => ({ evidenceStatus: "unknown", evidenceReason });
  if (evidence === undefined) return unknown("evidence_missing");
  if (!isDeepStrictEqual(evidence.identity, original.identity)) return unknown("identity_conflict");
  if (evidence.state !== "completed") return unknown("evidence_pending");
  const { operation, targetResource } = original.identity;
  const schemas = {
    git_create_branch: gitCreateBranchResultSchema,
    git_create_worktree: gitCreateWorktreeResultSchema,
    git_remove_worktree: gitRemoveWorktreeResultSchema,
    git_delete_branch: gitDeleteBranchCompletedResultSchema,
    git_commit: gitCommitResultSchema,
    git_stash_paths: gitStashPathsResultSchema,
    git_merge_branch: gitMergeBranchResultSchema,
    git_sync_branch: gitSyncBranchResultSchema,
  };
  const parsed = Object.hasOwn(schemas, operation) ? schemas[operation].safeParse(evidence.result) : undefined;
  if (!parsed?.success) return unknown("terminal_outcome_ambiguous");
  const result = parsed.data;
  const root = "git:" + original.identity.workspaceId + ":" + result.root;
  let expectedTarget = root;
  if (operation === "git_delete_branch") {
    expectedTarget += ":" + (result.scope === "remote" ? "origin" : "local") + ":refs/heads/" + result.branch;
  } else if (operation === "git_create_worktree" || operation === "git_remove_worktree") {
    expectedTarget += ":" + result.destination;
  } else if (operation === "git_sync_branch") {
    expectedTarget += result.mode === "local" ? ":local:checkout:refs/heads/" + result.branch
      : ":" + result.remote + ":refs/heads/" + result.branch;
  }
  if (targetResource !== expectedTarget) return unknown("terminal_outcome_ambiguous");
  if (operation === "git_merge_branch" && result.headSha !== result.sourceHeadSha) {
    return unknown("terminal_outcome_ambiguous");
  }
  if (operation === "git_sync_branch" && result.mode !== "local" &&
      (result.headSha !== result.remoteSha ||
        result.switched !== (result.previousBranch !== result.branch) ||
        result.fastForwarded !== (result.previousTargetHeadSha !== result.headSha) ||
        (!result.switched && result.previousHeadSha !== result.previousTargetHeadSha))) {
    return unknown("terminal_outcome_ambiguous");
  }
  if (operation === "git_stash_paths" && result.previousStashSha === result.stashSha) {
    return unknown("terminal_outcome_ambiguous");
  }
  const noTargetChange = (operation === "git_delete_branch" && result.alreadyAbsent) ||
    (operation === "git_merge_branch" && result.previousHeadSha === result.headSha) ||
    (operation === "git_sync_branch" && !result.switched && !result.fastForwarded);
  return noTargetChange
    ? { evidenceStatus: "not_applied", evidenceReason: "verified_no_target_change" }
    : { evidenceStatus: "applied", evidenceReason: "verified_terminal_effect" };
}

// Repository names on GitHub are case-insensitive, branch names are not.
function canonicalReceiptTarget(target) {
  return target.replace(/^github:([^:]+):/u, (_, repository) => "github:" + repository.toLowerCase() + ":");
}

/**
 * Offline rehearsal for one independently verified source materialization.
 * The caller supplies a trusted binding and inventory manifest. This database
 * stores receipt bytes privately and does not acquire any writer authority.
 */
export function openGitReceiptStaging(db, binding, { readOnly = false } = {}) {
  const scope = [binding?.source, binding?.ownerId, binding?.repositoryId, binding?.materializationId,
    binding?.hostId, binding?.workspaceId];
  if (!["oracle", "windows"].includes(scope[0]) ||
      !scope.every(id => typeof id === "string" && TOKEN.test(id))) {
    invalid("GIT_RECEIPT_INVALID_BINDING");
  }
  const table = openStagingTable(db, 0x4d435047, readOnly); // MCPG, separate from update journals.
  const workspaceId = scope[5];
  const maxFiles = 10_000;
  const maxFileBytes = 512 * 1024;
  const maxTotalBytes = 32 * 1024 * 1024;

  function headerFor(snapshot, manifest) {
    if (!manifest || !Number.isSafeInteger(manifest.count) || manifest.count < 0 || manifest.count > maxFiles ||
        typeof manifest.digest !== "string" || !SHA.test(manifest.digest) ||
        snapshot.workspaceId !== workspaceId || !["legacy", "external"].includes(snapshot.layout) ||
        typeof snapshot.namespace !== "string" || !SHA.test(snapshot.namespace) || snapshot.digest !== manifest.digest) {
      invalid("GIT_RECEIPT_MANIFEST_MISMATCH");
    }
    return { scope, layout: snapshot.layout, namespace: snapshot.namespace, digest: manifest.digest, count: manifest.count };
  }

  function checkFiles(files, header, visit) {
    const hashes = [];
    const counts = { reserved: 0, executing: 0, completed: 0, reconciliation_required: 0 };
    let previous = "";
    let budget = maxTotalBytes;
    for (const { name, content } of files) {
      if (typeof name !== "string" || name <= previous || !/^[a-f0-9]{64}\.json$/u.test(name) ||
          !Buffer.isBuffer(content) || content.length === 0 || content.length > Math.min(maxFileBytes, budget) ||
          hashes.length >= header.count) invalid("GIT_RECEIPT_INVALID_SNAPSHOT");
      let receipt;
      try {
        receipt = parseMutationReceipt(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content)));
      } catch {
        invalid("GIT_RECEIPT_INVALID_SNAPSHOT");
      }
      if (receipt.identity.workspaceId !== workspaceId || name !== hash(receipt.identity.idempotencyKey) + ".json") {
        invalid("GIT_RECEIPT_INVALID_SNAPSHOT");
      }
      budget -= content.length;
      previous = name;
      counts[receipt.state]++;
      hashes.push(name + ":" + hash(content));
      visit(receipt, hashes.length);
    }
    if (hashes.length !== header.count || hash(JSON.stringify([header.namespace, hashes])) !== header.digest) {
      invalid("GIT_RECEIPT_MANIFEST_MISMATCH");
    }
    return { count: header.count, digest: header.digest, counts };
  }

  function checkedRecord(row) {
    if (row.digest !== hash(row.payload)) invalid("MIGRATION_STAGING_CORRUPT");
    return row;
  }

  function inspect(manifest, visit = () => {}, source = table, checkHeader = () => {}) {
    const rows = source.listing.iterate();
    try {
      const first = rows.next().value;
      if (first?.key !== "") invalid("GIT_RECEIPT_MANIFEST_MISMATCH");
      const { payload } = checkedRecord(first);
      let metadata;
      try { metadata = JSON.parse(payload); }
      catch { invalid("MIGRATION_STAGING_CORRUPT"); }
      const header = headerFor({ ...metadata, workspaceId }, manifest);
      if (payload !== JSON.stringify(header)) invalid("GIT_RECEIPT_MANIFEST_MISMATCH");
      checkHeader(header);
      function* files() {
        for (const row of rows) {
          if (row.payload.length > Math.ceil(maxFileBytes / 3) * 4) invalid("MIGRATION_STAGING_CORRUPT");
          const { key, payload: encoded } = checkedRecord(row);
          const content = Buffer.from(encoded, "base64");
          if (content.toString("base64") !== encoded) invalid("MIGRATION_STAGING_CORRUPT");
          yield { name: key, content };
        }
      }
      return checkFiles(files(), header, visit);
    } finally {
      rows.return();
    }
  }

  function importSnapshot(snapshot, manifest) {
    if (readOnly) invalid("MIGRATION_STAGING_READ_ONLY");
    if (!snapshot || !Array.isArray(snapshot.files) || snapshot.files.length > maxFiles) {
      invalid("GIT_RECEIPT_INVALID_SNAPSHOT");
    }
    const header = headerFor(snapshot, manifest);
    checkFiles(snapshot.files, header, () => {});
    const items = [
      { key: "", payload: JSON.stringify(header) },
      ...snapshot.files.map(file => ({ key: file.name, payload: file.content.toString("base64") })),
    ].map(item => ({ ...item, digest: hash(item.payload) }));
    const { repeated, ...state } = insertStagingItems(db, table, items, ({ inserted, repeated }) => {
      if (inserted !== 0 && repeated !== 0) invalid("MIGRATION_STAGING_CORRUPT");
      return inspect(manifest);
    });
    return { ...state, inserted: repeated === 0 ? header.count : 0, repeated: repeated === 0 ? 0 : header.count };
  }

  // Optional corroboration is a separately obtained private snapshot whose
  // manifest and host binding were authenticated by the trusted caller.
  // It is not a public MCP input, user assertion or live Git observation.
  // Check both complete snapshots before returning any sanitized assessment.
  function assessPending(manifest, corroboration) {
    const pending = new Map();
    let sourceHeader;
    inspect(manifest, (receipt, slot) => {
      if (receipt.state === "completed") return;
      const replay = reserveMutationReceipt(receipt, receipt.identity);
      if (replay.disposition !== "reconciliation_required" || !isDeepStrictEqual(replay.receipt, receipt)) {
        invalid("GIT_RECEIPT_REPLAY_VERIFICATION_FAILED");
      }
      pending.set(receipt.identity.idempotencyKey, { receipt, slot });
    }, table, header => { sourceHeader = header; });

    const evidence = new Map();
    if (corroboration !== undefined) {
      if (!corroboration?.db || corroboration.db === db) invalid("GIT_RECEIPT_INVALID_CORROBORATION");
      const source = openStagingTable(corroboration.db, 0x4d435047, true);
      inspect(corroboration.manifest, receipt => {
        if (pending.has(receipt.identity.idempotencyKey)) evidence.set(receipt.identity.idempotencyKey, receipt);
      }, source, header => {
        if (header.namespace !== sourceHeader.namespace || header.layout !== sourceHeader.layout) {
          invalid("GIT_RECEIPT_MANIFEST_MISMATCH");
        }
      });
    }
    return [...pending.values()].map(({ receipt, slot }) => ({
      slot, operation: receipt.identity.operation, state: receipt.state,
      ...assessTerminalOutcome(receipt, evidence.get(receipt.identity.idempotencyKey)),
      replayProtection: "preserved",
    }));
  }

  function replay(identity, manifest) {
    let existing;
    let pendingTarget = false;
    inspect(manifest, receipt => {
      if (identity?.idempotencyKey === receipt.identity.idempotencyKey) existing = receipt;
      if (receipt.state !== "completed" && typeof identity?.targetResource === "string" &&
          canonicalReceiptTarget(identity.targetResource) === canonicalReceiptTarget(receipt.identity.targetResource)) {
        pendingTarget = true;
      }
    });
    if (!existing) {
      // A fresh key must not bypass an unresolved receipt on the same target.
      // This offline reader never admits new effects, even on another target.
      if (pendingTarget) invalid("GIT_RECEIPT_TARGET_RECONCILIATION_REQUIRED");
      invalid("GIT_RECEIPT_NOT_FOUND");
    }
    return reserveMutationReceipt(existing, identity);
  }

  return { importSnapshot, verifySnapshot: manifest => inspect(manifest), assessPending, replay };
}