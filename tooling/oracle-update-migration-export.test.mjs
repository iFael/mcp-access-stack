import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportUpdateJournal } from "./oracle-update-migration-export.mjs";
import { createJournalBindingResolver } from "./oracle-update-migration-binding.mjs";
import { openMigrationStaging } from "./oracle-update-migration-staging.mjs";

const id=n=>"upd_00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const updatedAt="2026-01-01T00:00:00.000Z";
const tag="v1.1.0-companion.123";
const base=n=>({version:1,updateId:id(n),updatedAt,data:{}});
const oracle=(n,changes={})=>({...base(n),status:"succeeded",step:"windows_promote",mainSha:"a".repeat(40),ownerScope:"scope",data:{windowsAttempt:2,companionTag:tag},...changes});
const win=(n,changes={})=>({...base(n),state:"succeeded",phase:"promote",attempt:2,tag,...changes});
const binding={ownerId:"owner",repositoryId:"repo",materializationId:"target",companionExpected:true,oracleOwnerScope:"scope",validatedHistoricalScope:true};
async function fixture(t) {
 const tmp=await realpath(await mkdtemp(join(tmpdir(),"mcp-b-export-")));
 t.after(()=>rm(tmp,{recursive:true,force:true}));
 const dirs={oracle:join(tmp,"oracle"),windows:join(tmp,"windows")};
 await mkdir(dirs.oracle);await mkdir(dirs.windows);
 const file=(src,n)=>join(dirs[src],id(n)+".json");
 const save=(src,record)=>writeFile(join(dirs[src],record.updateId+".json"),JSON.stringify(record));
 const run=(source,resolveBinding=()=>binding)=>exportUpdateJournal({directory:dirs[source],source,resolveBinding});
 return {tmp,dirs,file,save,run};
}

test("exports both host snapshots directly into dedicated staging without leaking private fields",async t=>{
 const f=await fixture(t);
 await f.save("oracle",oracle(1));
 await f.save("windows",win(1,{approvedConfirmationId:"LOCAL_APPROVAL",data:{cutoverReceipt:{resultPath:"HOST_ONLY"}}}));
 await f.save("oracle",oracle(2,{status:"running",data:{windowsAttempt:2,companionTag:tag,promoteRequested:true}}));
 const a=await f.run("oracle"),b=await f.run("windows");
 assert.equal(a.state,"ready");assert.equal(b.state,"ready");
 assert.equal(a.manifest.count,2);assert.equal(b.manifest.count,1);
 assert.doesNotMatch(JSON.stringify([a,b]),/LOCAL_APPROVAL|HOST_ONLY/u);
 const db=new DatabaseSync(":memory:");
 t.after(()=>db.close());
 const staging=openMigrationStaging(db);
 staging.importBatch(a.records,a.manifest);
 const state=staging.importBatch(b.records,b.manifest);
 assert.equal(state.records,3);
 assert.equal(state.operations,2);
 assert.deepEqual(state.blocked.map(x=>x.reasons),[["source_pair_mismatch","pending_state"]]);
 const again=await f.run("oracle");
 assert.equal(again.manifest.digest,a.manifest.digest);
 assert.equal(staging.importBatch(again.records,again.manifest).inserted,0);
 assert.equal(staging.reconcile().digest,state.digest);
 const untouched=JSON.parse(await readFile(f.file("windows",1),"utf8"));
 assert.equal(untouched.approvedConfirmationId,"LOCAL_APPROVAL");
});

test("distinguishes an existing empty source from a missing source",async t=>{
 const f=await fixture(t);
 assert.equal((await f.run("oracle")).state,"empty");
 await assert.rejects(()=>exportUpdateJournal({directory:join(f.tmp,"missing"),source:"oracle",resolveBinding:()=>binding}),/MIGRATION_SOURCE_ABSENT/u);
});

test("returns no partial export for malformed files, wrong record IDs, or missing bindings",async t=>{
 const f=await fixture(t);
 await f.save("oracle",oracle(1));
 await writeFile(f.file("oracle",2),"{");
 await assert.rejects(()=>f.run("oracle"),/MIGRATION_MALFORMED_SOURCE_RECORD/u);
 await writeFile(f.file("oracle",2),JSON.stringify(oracle(3)));
 await assert.rejects(()=>f.run("oracle"),/MIGRATION_MISMATCHED_SOURCE_ID/u);
 await f.save("oracle",oracle(2));
 await assert.rejects(()=>f.run("oracle",({updateId})=>updateId===id(1)?binding:null),/MIGRATION_MISSING_SOURCE_BINDING/u);
});

test("rejects a file rewrite or an added record during export",async t=>{
 const f=await fixture(t);
 await f.save("oracle",oracle(1));
 await assert.rejects(()=>f.run("oracle",async()=>{await f.save("oracle",oracle(1,{status:"failed"}));return binding;}),/MIGRATION_SOURCE_CHANGED/u);
 await assert.rejects(()=>f.run("oracle",async()=>{await f.save("oracle",oracle(2));return binding;}),/MIGRATION_SOURCE_CHANGED/u);
});

test("fails closed for a transient save, oversized record and linked record",async t=>{
 const f=await fixture(t);
 const leftover=join(f.dirs.oracle,"update.tmp");
 await writeFile(leftover,"anything");
 await assert.rejects(()=>f.run("oracle"),/MIGRATION_UNEXPECTED_SOURCE_ENTRY/u);
 await rm(leftover);
 await writeFile(f.file("oracle",1),"a".repeat(128*1024+1));
 await assert.rejects(()=>f.run("oracle"),/MIGRATION_EXPORT_LIMIT/u);
 if(process.platform!=="win32"){
  await rm(f.file("oracle",1));
  await f.save("windows",win(1));
  await symlink(f.file("windows",1),f.file("oracle",1));
  await assert.rejects(()=>f.run("oracle"),/MIGRATION_UNEXPECTED_SOURCE_ENTRY/u);
 }
});

test("binds snapshots to explicit host, materialization, owner and workspace evidence",async t=>{
 const f=await fixture(t);
 const entry={updateId:id(1),ownerId:"owner",repositoryId:"repo",oracleHostId:"host-primary",
  oracleWorkspaceId:"oracle-ws",oracleOwnerScope:"scope",windowsHostId:"win-primary",windowsWorkspaceId:"windows-ws",
  targetMaterializationId:"stable-installation-id",verifiedHistoricalScope:true};
 const context={source:"oracle",hostId:"host-primary",workspaceId:"oracle-ws",ownerId:"owner",repositoryId:"repo"};
 const windows={...context,source:"windows",hostId:"win-primary",workspaceId:"windows-ws"};
 await f.save("oracle",oracle(1,{workspaceId:"oracle-ws"}));
 await f.save("windows",win(1));
 const source=createJournalBindingResolver(context,[entry]);
 const a=await f.run("oracle",source), b=await f.run("windows",createJournalBindingResolver(windows,[entry]));
 assert.equal(a.records[0].materializationId,b.records[0].materializationId);
 assert.equal(a.records[0].ownerId,"owner");
 assert.equal(source({source:"windows",updateId:id(1)}),undefined);
 assert.throws(()=>createJournalBindingResolver(windows,[{...entry,windowsHostId:"unrelated-companion"}]),/MIGRATION_HOST_BINDING_MISMATCH/u);
 assert.throws(()=>createJournalBindingResolver(context,[{...entry,verifiedHistoricalScope:false}]),/MIGRATION_INVALID_BINDING_INVENTORY/u);
 assert.throws(()=>createJournalBindingResolver(context,[entry,{...entry,targetMaterializationId:"ambiguous"}]),/MIGRATION_INVALID_BINDING_INVENTORY/u);
 await f.save("oracle",oracle(1,{workspaceId:"other-workspace"}));
 await assert.rejects(()=>f.run("oracle",source),/MIGRATION_WORKSPACE_BINDING_MISMATCH/u);
});
