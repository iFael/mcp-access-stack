import assert from "node:assert/strict";
import {test} from "node:test";
import {DatabaseSync,backup} from "node:sqlite";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {describeMigrationBatch,openMigrationStaging,projectUpdateJournal} from "./oracle-update-migration-staging.mjs";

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
