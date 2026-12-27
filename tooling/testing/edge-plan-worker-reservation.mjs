import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdtemp,rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import test from "node:test";

const repositoryRoot=fileURLToPath(new URL("../../",import.meta.url));
const orchestratorDist=path.join(repositoryRoot,"services/oracle-release-orchestrator/dist");
const serverEntry=path.join(orchestratorDist,"server.js");

async function unusedLoopbackPort(){
  const s=createServer();
  await new Promise((resolve,reject)=>{s.once("error",reject);s.listen(0,"127.0.0.1",resolve)});
  const {port}=s.address();
  await new Promise((resolve,reject)=>s.close(e=>e?reject(e):resolve()));
  return port;
}

test(process.platform==="linux"
  ? "protected Worker reservation survives lost ACK and excludes concurrent writers on v5"
  : "non-Linux readers reject even a valid protected Worker reservation", async t => {
  const {DatabaseSync}=await import("node:sqlite");
  const {createHash,randomUUID}=await import("node:crypto");
  const {fork}=await import("node:child_process");
  const {once}=await import("node:events");
  const {realpath}=await import("node:fs/promises");
  const runtime=name=>import(pathToFileURL(path.join(orchestratorDist,name)).href);
  const {LEDGER_MIGRATIONS}=await runtime("storage/migrations.js");
  const {SqliteReleaseLedger}=await runtime("storage/sqlite-release-ledger.js");
  const {ReleaseOrchestrator}=await runtime("engine/release-orchestrator.js");
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),"uc-reserve-")));
  const file=path.join(root,"v5.sqlite"), hash=s=>createHash("sha256").update(s).digest("hex");
  const slot="68a4c956-49c6-42f7-97e2-3cdfa40956ed", ownerId="usr_"+randomUUID();
  const token="synthetic-read-token-".padEnd(48,"x");
  const db=new DatabaseSync(file);
  const children=new Set();
  t.after(async()=>{
    await Promise.all([...children].map(stop));
    db.close();
    await rm(root,{recursive:true,force:true});
  });
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (\n        version INTEGER PRIMARY KEY,\n        checksum TEXT NOT NULL,\n        applied_at TEXT NOT NULL\n      );");
  for(const m of LEDGER_MIGRATIONS.slice(0,5)){
    db.exec(m.sql);
    db.prepare("INSERT INTO schema_migrations VALUES(?,?,?)").run(m.version,hash(m.sql),new Date().toISOString());
  }
  const common={ownerId,ledgerPath:file,repositoryId:"repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767",
    account:"e88f25a38c797ebbbd20f470ca988083",worker:"mcp-v3-update-control",
    issuedAt:Date.now()-100,expiresAt:Date.now()+60000};
  const decision=runId=>({...common,workflowId:374299629,purpose:"uc-worker-private-module-assets",
    decisionId:randomUUID(),operationId:randomUUID(),sourceSha:"a".repeat(40),ciRunId:234,
    moduleSha256:hash("module"),manifestSha256:hash("manifest"),configSha256:hash("config"),
    archiveSha256:hash("archive"),baseVersionId:randomUUID(),deploymentId:randomUUID(),runId,attempt:1});
  function files(d,overrides={}){
    return [[slot,{raw:JSON.stringify({kind:"uc-worker-authority-v1",ownerId,decisionId:d.decisionId,
      decisionSha256:hash(JSON.stringify(d))})}],[d.decisionId,{raw:JSON.stringify(d),...overrides}]];
  }
  async function stop(child){
    if(child.exitCode===null && !child.signalCode){
      const ended=once(child,"exit");
      child.kill("SIGTERM");
      await ended;
    }
    children.delete(child);
  }
  async function launch(records){
    const port=await unusedLoopbackPort();
    const fixture=new URL("./edge-plan-runtime-fixture.mjs",import.meta.url).href;
    const child=fork(serverEntry,[],{cwd:root,execArgv:["--import",fixture],silent:true,
      env:{UC_FIXTURE_PROCESS:"test-only",UC_TEST_WORKER:"1",UC_FIXTURE_RECORDS:JSON.stringify(records),
        ORCHESTRATOR_LEDGER_PATH:file,ORCHESTRATOR_RELEASE_ROOT:path.join(root,"artifacts"),
        ORCHESTRATOR_EXISTING_SCHEMA:"5",ORCHESTRATOR_READ_API_PORT:String(port),
        UPDATE_CONTROL_ORCHESTRATOR_TOKEN:token}});
    children.add(child);
    let err="";
    child.stderr.on("data",data=>{err+=data});
    const read=(id="",auth=token)=>fetch("http://127.0.0.1:"+port+"/internal/v1/runs"+(id?"/"+id:""),
      {headers:{authorization:"Bearer "+auth},signal:AbortSignal.timeout(1000)});
    for(let i=0;i<150;i++){
      if(child.exitCode!==null)assert.fail("entrypoint stopped "+err);
      const response=await read().catch(()=>null);
      if(response?.ok){
        assert.deepEqual((await response.json()).runs,[]);
        return {child,read};
      }
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    assert.fail("entrypoint startup timeout "+err);
  }
  const count=()=>db.prepare("SELECT count(*) n FROM run_events").get().n;
  const a=decision(456),b=decision(457);
  // Completed deployments, qualifications, unsuccessful and skipped reads
  // cannot be repurposed under a freshly bound decision, even as the CI ID.
  for(const runId of [47439311710,51835815448,52037028664,52040300637,52045214185]){
    for(const input of [decision(runId),{...decision(456),ciRunId:runId}]){
      const denied=await launch(files(input));
      assert.equal(count(),0);
      assert.equal((await denied.read(input.operationId)).status,404);
      await stop(denied.child);
    }
  }
  assert.equal(db.prepare("SELECT count(*) n FROM release_runs").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_log").get().n,0);
  for(const records of [files({...a,worker:"other"}),files({...a,workflowId:9}),files({...a,purpose:"deploy"}),
    files({...a,attempt:2}),files({...a,expiresAt:Date.now()-1}),files({...a,ownerId:"usr_"+randomUUID()}),
    files({...a,ledgerPath:file+".other"}),files(a,{uid:1000}),files(a,{symlink:true}),files(a,{revokeAt:3})]){
    const denied=await launch(records);
    assert.equal(count(),0);
    await stop(denied.child);
  }
  const pair=await Promise.all([launch(files(a)),launch(files(b))]);
  if(process.platform!=="linux"){
    // The production approval reader refuses host claims outside Linux.
    assert.equal(count(),0);
    for(const session of pair){
      for(const d of [a,b])assert.equal((await session.read(d.operationId)).status,404);
    }
    assert.equal(db.prepare("SELECT count(*) n FROM release_runs").get().n,0);
    assert.equal(db.prepare("SELECT count(*) n FROM audit_log").get().n,0);
    assert.equal(db.prepare("SELECT max(version) n FROM schema_migrations").get().n,5);
    return;
  }
  assert.equal(count(),1);
  const row=db.prepare("SELECT run_id FROM release_runs").get();
  const winner=row.run_id===a.operationId?a:b;
  const loser=winner===a?b:a;
  assert.equal((await pair[winner===a?1:0].read(loser.operationId)).status,404);
  const id=winner.operationId, digest=hash(JSON.stringify(winner));
  await Promise.all(pair.map(x=>stop(x.child))); // ACK lost, restart on same ledger.
  const {read,child}=await launch(files(winner));
  assert.equal(count(),1);
  assert.equal((await read(id,"wrong")).status,401);
  const result=await (await read(id)).json();
  assert.equal(result.run.targetRelease,"uc-"+digest);
  assert.equal(result.run.sourceCommitSha,winner.sourceSha);
  assert.equal(result.run.status,"planned");
  assert.deepEqual(result.run.steps,[]);
  assert.ok(!JSON.stringify(result).includes(ownerId));
  assert.equal((await read(id+"/events")).status,404);
  const ack=once(child,"message");
  child.send({kind:"put",id:slot});
  await ack;
  assert.equal((await read(id)).status,404);
  await stop(child);
  const engine=new ReleaseOrchestrator(SqliteReleaseLedger.open({
    databasePath:file,releaseRoot:path.join(root,"artifacts"),existingSchema:5}));
  try{
    assert.throws(()=>engine.startRun(id,"actor"),{code:"INVALID_TRANSITION"});
    assert.throws(()=>engine.createRun({blueprintId:"mcp-v3-public-release",blueprintVersion:1,
      sourceCommitSha:winner.sourceSha,idempotencyKey:"blocked",targetRelease:"test",actorId:"actor"}),
      {code:"RECONCILIATION_REQUIRED"});
  }finally{engine.close()}
  for(const key of ["sourceSha","manifestSha256","baseVersionId","deploymentId"]){
    const bad=await launch(files({...winner,[key]:key==="sourceSha"?"b".repeat(40):
      key==="manifestSha256"?hash("other"):randomUUID()}));
    assert.equal((await bad.read(id)).status,404);
    await stop(bad.child);
  }
  const close={...common,operationId:id,purpose:"uc-worker-confirm-no-effect",decisionId:randomUUID(),
    expectedLastSeq:1,receiptSha256:digest,evidenceSha256:hash("independent-no-effect")};
  await stop((await launch(files({...close,receiptSha256:hash("wrong")}))).child);
  assert.equal(count(),1);
  const closed=await launch(files(close));
  assert.equal((await (await closed.read(id)).json()).run.status,"failed");
  await stop(closed.child);
  for(const d of [close,winner,{...decision(winner.runId)},{...decision(492),decisionId:winner.decisionId}]){
    await stop((await launch(files(d))).child);
    assert.equal(count(),2);
  }
  await stop((await launch(files(decision(999)))).child);
  assert.equal(count(),3);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_log").get().n,3);
  assert.equal(db.prepare("SELECT count(*) n FROM step_attempts").get().n,0);
  assert.equal(db.prepare("SELECT max(version) v FROM schema_migrations").get().v,5);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
});
