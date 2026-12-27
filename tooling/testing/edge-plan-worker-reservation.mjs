import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdtemp,readFile,readdir,rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import test from "node:test";
import {reservation} from "./edge-plan-inheritance.mjs";
import {assessInheritedReservation} from "../update-control-code-only.mjs";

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

async function laboratory(t){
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
  async function launch(records,inherited=false){
    const port=await unusedLoopbackPort();
    const fixture=new URL("./edge-plan-runtime-fixture.mjs",import.meta.url).href;
    const child=fork(serverEntry,[],{cwd:root,execArgv:["--import",fixture],silent:true,
      env:{UC_FIXTURE_PROCESS:"test-only",UC_TEST_WORKER:"1",UC_TEST_INHERIT:inherited?"1":"0",UC_FIXTURE_RECORDS:JSON.stringify(records),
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
  return {common,decision,files,stop,launch,count,db,file,root,hash,slot,ownerId,randomUUID,once,
    ReleaseOrchestrator,SqliteReleaseLedger};
}

test("the inherited review schema is absent from workflows and the installed reservation reader",async()=>{
  const workflows=path.join(repositoryRoot,".github/workflows");
  const paths=(await readdir(workflows)).filter(f=>/\.ya?ml$/.test(f)).map(f=>path.join(workflows,f));
  assert.ok(paths.some(f=>f.endsWith("update-control-deploy.yml")));
  paths.push(path.join(orchestratorDist,"worker-reservation.js"),serverEntry);
  for(const file of paths){
    assert.doesNotMatch(await readFile(file,"utf8"),
      /uc-worker-inherited-review|uc-worker-private-inherited-module|stage-inherited-module|UC_TEST_INHERIT|matchesInheritedDecision/);
  }
});

test("OFF inherited module uses the existing v5 fence and a distinct non-executable receipt",
  {skip:process.platform!=="linux"},async t=>{
  const {decision,files,stop,launch,count,db,file,hash,slot,ownerId,randomUUID,once}=await laboratory(t);
  function prepare(runId=60000000003){
    const trial=reservation(undefined,Date.now());
    trial.run.id=trial.decision.runId=runId;
    Object.assign(trial.scope,{ledgerPath:file,ownerId,decisionId:randomUUID(),
      operationId:randomUUID(),publisherLeaseId:randomUUID()});
    Object.assign(trial.decision,trial.scope);
    Object.assign(trial.binding,{ownerId,decisionId:trial.decision.decisionId,
      decisionSha256:hash(JSON.stringify(trial.decision))});
    const records=[[slot,{raw:JSON.stringify(trial.binding)}],
      [trial.decision.decisionId,{raw:JSON.stringify(trial.decision)}]];
    return {trial,records};
  }

  const first=prepare(),second=prepare(60000000004);
  const {trial,records}=first;
  // The ordinary installed reader must not recognize either the lab binding
  // or the new purpose, even under a correctly hashed standard binding.
  for(const set of [records,files(trial.decision)]){
    const app=await launch(set);
    assert.equal(count(),0);
    assert.equal((await app.read(trial.scope.operationId)).status,404);
    await stop(app.child);
  }

  for(const patch of [{uid:1000},{symlink:true},{revokeAt:3},
    {raw:records[1][1].raw+" "}]){
    const invalid=structuredClone(records);
    Object.assign(invalid[1][1],patch);
    const app=await launch(invalid,true);
    assert.equal(count(),0);
    await stop(app.child);
  }
  const pair=await Promise.all([launch(records,true),launch(second.records,true)]);
  assert.equal(count(),1);
  const id=db.prepare("SELECT run_id FROM release_runs").get().run_id;
  const winner=id===trial.scope.operationId?first:second;
  assert.equal(winner.trial.scope.operationId,id);
  await Promise.all(pair.map(app=>stop(app.child))); // Lost reply after commit. No receipt was cached.
  const other=winner===first?second:first;
  for(const [set,alternate] of [[files(decision(60000000005)),false],[other.records,true],
    [winner.records,false]]){
    const app=await launch(set,alternate);
    assert.equal((await app.read(id)).status,404);
    assert.equal(count(),1);
    await stop(app.child);
  }
  const changed={...winner.trial.decision,archiveSha256:hash("different package")};
  const changedBinding={...winner.trial.binding,decisionSha256:hash(JSON.stringify(changed))};
  const replaced=await launch([[slot,{raw:JSON.stringify(changedBinding)}],
    [changed.decisionId,{raw:JSON.stringify(changed)}]],true);
  assert.equal((await replaced.read(id)).status,404);
  await stop(replaced.child);
  const restored=await launch(winner.records,true);
  assert.equal((await restored.read(id,"wrong")).status,401);
  const result=await restored.read(id);
  assert.equal(result.status,200);
  winner.trial.receipt=(await result.json()).run;
  winner.trial.now=Date.now();
  const report=assessInheritedReservation(winner.trial);
  assert.equal(report.reservation,"matching");
  assert.equal(report.authorizes,false);
  assert.equal(report.attempted,false);
  assert.equal(report.exclusivePublisher,"unverified");
  assert.equal(count(),1);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_log").get().n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM run_steps").get().n,0);
  const ack=once(restored.child,"message");
  restored.child.send({kind:"put",id:slot});
  await ack;
  assert.equal((await restored.read(id)).status,404);
  await stop(restored.child);
  assert.equal(db.prepare("SELECT status FROM release_runs").get().status,"planned");
  assert.equal(count(),1);
  assert.equal(db.prepare("SELECT max(version) v FROM schema_migrations").get().v,5);
});

test(process.platform==="linux"
  ? "protected Worker reservation survives lost ACK and excludes concurrent writers on v5"
  : "non-Linux readers reject even a valid protected Worker reservation", async t => {
  const {common,decision,files,stop,launch,count,db,file,root,hash,slot,ownerId,randomUUID,once,
    ReleaseOrchestrator,SqliteReleaseLedger}=await laboratory(t);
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
  assert.deepEqual(result.run.gates,[]);
  for(const field of [ownerId,winner.decisionId,"payload_json","actor_id","create_idempotency_key"])
    assert.ok(!JSON.stringify(result).includes(field));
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
  const terminal=(await (await closed.read(id)).json()).run;
  assert.equal(terminal.status,"failed");
  assert.equal(terminal.targetRelease,"uc-"+digest);
  assert.equal(terminal.lastSeq,2);
  for(const field of [ownerId,close.decisionId,close.evidenceSha256,"actor_id","payload_json"])
    assert.ok(!JSON.stringify(terminal).includes(field));
  await stop(closed.child);
  for(const d of [close,winner,{...decision(winner.runId)},{...decision(492),decisionId:winner.decisionId}]){
    await stop((await launch(files(d))).child);
    assert.equal(count(),2);
  }
  // The immutable scope identifies the reservation even if its run's
  // mutable blueprint reference disagrees. Use a disposable snapshot.
  const copy=path.join(root,"mismatch.sqlite");
  db.prepare("VACUUM INTO ?").run(copy);
  const alternate=SqliteReleaseLedger.open({databasePath:copy,releaseRoot:path.join(root,"artifacts"),existingSchema:5});
  const isolated=new ReleaseOrchestrator(alternate);
  try{
    alternate.run("UPDATE release_runs SET blueprint_id='mcp-v3-public-release' WHERE run_id=?",[id]);
    assert.throws(()=>isolated.createRun({blueprintId:"mcp-v3-public-release",blueprintVersion:1,
      sourceCommitSha:winner.sourceSha,idempotencyKey:"held-on-mismatch",targetRelease:"test",actorId:"actor"}),
      {code:"RECONCILIATION_REQUIRED"});
  }finally{isolated.close()}
  const pending=decision(999);
  await stop((await launch(files(pending))).child);
  assert.equal(count(),3);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_log").get().n,3);
  assert.equal(db.prepare("SELECT count(*) n FROM step_attempts").get().n,0);
  assert.equal(db.prepare("SELECT max(version) v FROM schema_migrations").get().v,5);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);

  // Applied or uncertain outcomes have no verified terminal record here.
  // Neither a proposed success nor a new reservation may release the first.
  const applied={...close,operationId:pending.operationId,decisionId:randomUUID(),
    receiptSha256:hash(JSON.stringify(pending)),purpose:"uc-worker-confirm-staged",
    evidenceSha256:hash("staging-observation")};
  for(const d of [applied,decision(1000)]){
    await stop((await launch(files(d))).child);
    assert.equal(count(),3);
  }
  const held=await launch(files(pending));
  assert.equal((await (await held.read(pending.operationId)).json()).run.status,"planned");
  await stop(held.child);

  // A complete pair must still match the original action and canonical payload.
  // Roll back each synthetic case. The append-only triggers remain in force.
  const probe=SqliteReleaseLedger.open({databasePath:file,releaseRoot:path.join(root,"artifacts"),existingSchema:5});
  const view=new ReleaseOrchestrator(probe);
  try{
    const undo=new Error("undo synthetic gate");
    assert.throws(()=>probe.transaction(()=>{
      probe.run("INSERT INTO run_health_gates VALUES(?, 'extra', 'deployment', 'passed', '[]', '[]')",
        [pending.operationId]);
      assert.throws(()=>view.readRunReceipt(pending.operationId),{code:"RECONCILIATION_REQUIRED"});
      throw undo;
    }),e=>e===undo);
    const receipt=hash(JSON.stringify(pending));
    const event={decisionId:randomUUID(),digest:hash("close"),evidence:hash("review"),receipt};
    const stamp=new Date().toISOString(), action="worker.confirmed_no_effect";
    for(const [body,actor,date] of [
      [JSON.stringify(event),ownerId,stamp],
      [JSON.stringify({...event,extra:true}),ownerId,stamp],
      [JSON.stringify({...event,receipt:hash("other")}),ownerId,stamp],
      [JSON.stringify({...event,decisionId:pending.operationId}),ownerId,stamp],
      [JSON.stringify(event),"usr_"+randomUUID(),stamp],
      [JSON.stringify(event),ownerId,"different"],
    ]){
      const rollback=new Error("undo synthetic transaction");
      assert.throws(()=>probe.transaction(()=>{
        probe.run("UPDATE release_runs SET status='failed',last_seq=2,updated_at=? WHERE run_id=?",
          [stamp,pending.operationId]);
        probe.run("INSERT INTO run_events VALUES(?,2,?,?,?,?)",[pending.operationId,randomUUID(),action,body,stamp]);
        probe.run("INSERT INTO audit_log VALUES(?,?,2,?,?,?,?)",[randomUUID(),pending.operationId,actor,action,body,date]);
        const intact=body===JSON.stringify(event)&&actor===ownerId&&date===stamp;
        assert.throws(()=>view.readRunReceipt(pending.operationId),
          {code:intact?"RUN_NOT_FOUND":"RECONCILIATION_REQUIRED"});
        throw rollback;
      }),e=>e===rollback);
      assert.equal(count(),3);
    }
  }finally{view.close()}

  // An event without an audit partner is invisible to an inner join.
  // This fixture remains valid to SQLite but its receipt must be withheld.
  db.prepare("INSERT INTO run_events VALUES(?,2,?,?,?,?)").run(pending.operationId,randomUUID(),
    "worker.confirmed_no_effect","{}",new Date().toISOString());
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  const inconsistent=await launch(files(pending));
  const response=await inconsistent.read(pending.operationId);
  assert.equal(response.status,503);
  assert.deepEqual(await response.json(),{error:"orchestrator_unavailable"});
  assert.deepEqual((await (await inconsistent.read()).json()).runs,[]);
  await stop(inconsistent.child);
  assert.equal(count(),4);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_log").get().n,3);
});
