import { createHash } from "node:crypto";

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

export function openMigrationStaging(db) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const id=db.prepare("PRAGMA application_id").get().application_id;
    const version=db.prepare("PRAGMA user_version").get().user_version;
    const objects=db.prepare("SELECT type,name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
    if (id===0 && version===0 && objects.length===0) {
      db.exec(`CREATE TABLE migration_shadow (key TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL) STRICT;
        PRAGMA application_id = ${APP_ID}; PRAGMA user_version = 1;`);
    } else if (id!==APP_ID || version!==1 || objects.length!==1 || objects[0].type!=="table" || objects[0].name!=="migration_shadow") {
      invalid("MIGRATION_NOT_DEDICATED_STAGING_DATABASE");
    }
    db.exec("COMMIT");
  } catch(e) { db.exec("ROLLBACK"); throw e; }
  const lookup=db.prepare("SELECT payload,digest FROM migration_shadow WHERE key=?");
  const write=db.prepare("INSERT INTO migration_shadow (key,payload,digest) VALUES (?,?,?)");
  const listing=db.prepare("SELECT key,payload,digest FROM migration_shadow ORDER BY key");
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
    db.exec("BEGIN IMMEDIATE");
    let inserted=0,repeated=0;
    try {
      for(const item of batch.items){
        const old=lookup.get(item.key);
        if(old){
          if(old.digest!==item.digest || old.payload!==item.payload) invalid("MIGRATION_IDENTITY_CONFLICT");
          repeated++;
        } else { write.run(item.key,item.payload,item.digest); inserted++; }
      }
      const state=reconcile();
      db.exec("COMMIT");
      return {inserted,repeated,...state};
    }catch(e){db.exec("ROLLBACK");throw e;}
  }
  return {importBatch,reconcile};
}
