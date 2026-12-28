import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdtemp,readFile,readdir,rm,symlink} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import test from "node:test";
import {checkInheritedPreflight, checkInheritedReturn} from "./edge-plan-inherited-return-tests.mjs";
import {assessInheritedHistory} from "./edge-plan-inherited-history.mjs";
import {recordInheritedEvent} from "./edge-plan-inherited-journal.mjs";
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
  async function launch(records,trial,configuredLedger=file){
    const port=await unusedLoopbackPort();
    const fixture=new URL("./edge-plan-runtime-fixture.mjs",import.meta.url).href;
    const {before,build,change,scope,run,artifact}=trial??{};
    const child=fork(serverEntry,[],{cwd:root,execArgv:["--import",fixture],silent:true,
      env:{UC_FIXTURE_PROCESS:"test-only",UC_TEST_WORKER:"1",UC_TEST_INHERIT:trial?"1":"0",
        UC_FIXTURE_RECORDS:JSON.stringify(records),
        UC_FIXTURE_ORIGIN:JSON.stringify({before,build,change,scope,run,artifact}),
        ORCHESTRATOR_LEDGER_PATH:configuredLedger,ORCHESTRATOR_RELEASE_ROOT:path.join(root,"artifacts"),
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
      /uc-worker-inherited-review|uc-worker-private-inherited-module|stage-inherited-module|UC_TEST_INHERIT|UC_FIXTURE_ORIGIN|matchesInherited(?:Decision|Review)|assessInheritedHistory|recordInheritedEvent|worker\.inherited_/);
  }
});

test("OFF inherited module uses the existing v5 fence and a distinct non-executable receipt",
  {skip:process.platform!=="linux"},async t=>{
  const {common,decision,files,stop,launch,count,db,file,hash,slot,ownerId,randomUUID,once}=await laboratory(t);
  function prepare(runId=60000000003,alter=()=>{}){
    const trial=reservation(undefined,Date.now());
    trial.run.id=trial.decision.runId=runId;
    Object.assign(trial.scope,{ledgerPath:file,ownerId,decisionId:randomUUID(),
      operationId:randomUUID(),publisherLeaseId:randomUUID()});
    alter(trial);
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
    const app=await launch(invalid,trial);
    assert.equal(count(),0);
    await stop(app.child);
  }
  // Even coherent private files must not create a v5 reservation when the
  // independent origin, package, dispatch, configuration or identity differs.
  for(const change of [
    x=>x.scope.publisherLeaseId=x.before.deployment.id,
    x=>x.scope.operationId=x.before.inventory.versions[20].id,
    x=>x.scope.decisionId=x.before.version.id,
    x=>x.before.version.bindings[1].text=x.before.version.env.UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL.text="other@example.test",
    x=>delete x.before.version.assets.config.base_path,
    x=>x.artifact.expired=true, x=>x.run.attempt++, x=>delete x.before,
    x=>{x.binding.kind="uc-worker-inherited-review-v1";delete x.decision.settingsSha256;},
  ]){
    const invalid=prepare(undefined,change);
    await stop((await launch(invalid.records,invalid.trial)).child);
    assert.equal(count(),0);
    for(const table of ["release_runs","release_run_scopes","audit_log"]){
      assert.equal(db.prepare("SELECT count(*) n FROM "+table).get().n,0);
    }
  }
  const pair=await Promise.all([launch(records,trial),launch(second.records,second.trial)]);
  assert.equal(count(),1);
  const id=db.prepare("SELECT run_id FROM release_runs").get().run_id;
  const winner=id===trial.scope.operationId?first:second;
  assert.equal(winner.trial.scope.operationId,id);
  await Promise.all(pair.map(app=>stop(app.child))); // Lost reply after commit. No receipt was cached.
  const other=winner===first?second:first;
  for(const [set,alternate] of [[files(decision(60000000005))],[other.records,other.trial],
    [winner.records]]){
    const app=await launch(set,alternate);
    assert.equal((await app.read(id)).status,404);
    assert.equal(count(),1);
    await stop(app.child);
  }
  const changed={...winner.trial.decision,archiveSha256:hash("different package")};
  const changedBinding={...winner.trial.binding,decisionSha256:hash(JSON.stringify(changed))};
  const replaced=await launch([[slot,{raw:JSON.stringify(changedBinding)}],
    [changed.decisionId,{raw:JSON.stringify(changed)}]],winner.trial);
  assert.equal((await replaced.read(id)).status,404);
  await stop(replaced.child);
  const restored=await launch(winner.records,winner.trial);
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
  await checkInheritedHistory({db,file,trial:winner.trial,launch,stop,randomUUID,common,files,decision,hash});
});

// Only this throwaway child-process database. All possible provider observations are synthetic.
async function checkInheritedHistory({db, file, trial, launch, stop, randomUUID, common, files, decision, hash}) {
  assert.equal(path.basename(file), "v5.sqlite");
  assert.ok(path.basename(path.dirname(file)).startsWith("uc-reserve-"));
  assert.equal(db.location(), file);
  const {decision:d, binding, before, build} = trial;
  const id = d.operationId, at = trial.now;
  const report = (history) => ({
    mode: "offline", history, authorizes: false, mayRetry: false, mayRelease: false,
    providerManifest: "unknown", aliasInventory: "unknown", exclusivePublisher: "unverified",
  });
  const capture = () => {
    db.exec("BEGIN");
    try {
      const rows = query => db.prepare(query).all().map(row => ({...row}));
      return {
        runs: rows("SELECT * FROM release_runs"),
        scopes: rows("SELECT * FROM release_run_scopes"),
        blueprints: rows("SELECT * FROM workflow_blueprints WHERE blueprint_id='uc-worker-reservation'"),
        events: rows("SELECT * FROM run_events ORDER BY seq"),
        audit: rows("SELECT * FROM audit_log ORDER BY event_seq"),
        steps: rows("SELECT step_id FROM run_steps"),
        attempts: rows("SELECT attempt_id FROM step_attempts"),
        gates: rows("SELECT gate_id FROM run_health_gates"),
      };
    } finally { db.exec("ROLLBACK"); }
  };
  const snapshot = () => ({trial, history:capture(), observedAt:Date.now()});
  const assertState = (data, expected) => {
    const prior = structuredClone(data);
    assert.deepEqual(assessInheritedHistory(data), report(expected));
    assert.deepEqual(data, prior);
  };
  const digest = binding.decisionSha256;
  const {SqliteReleaseLedger} = await import(pathToFileURL(path.join(orchestratorDist, "storage/sqlite-release-ledger.js")).href);
  const open = () => SqliteReleaseLedger.open({
    databasePath:file, releaseRoot:path.join(path.dirname(file),"artifacts"), existingSchema:5,
  });
  async function race(request) {
    const {fork} = await import("node:child_process");
    const {once} = await import("node:events");
    const url=new URL("./edge-plan-inherited-race.mjs",import.meta.url);
    const children=Array.from({length:4},()=>fork(url,[],{silent:true,execArgv:[],serialization:"advanced",
      cwd:path.dirname(file),env:{TMPDIR:os.tmpdir(),UC_FIXTURE_PROCESS:"test-only"}}));
    const exited=children.map(child=>once(child,"exit"));
    function receive(child,index) {
      return Promise.race([once(child,"message"),exited[index].then(()=>{throw Error("Missing fixture reply")})]);
    }
    try {
      const ready=children.map(receive);
      for(const child of children)child.send(request);
      for(const [status] of await Promise.all(ready))assert.equal(status,"ready");
      const results=children.map(receive);
      for(const child of children)child.send("start");
      const replies=(await Promise.all(results)).map(([reply])=>reply);
      assert.deepEqual(replies.map(r=>r.reads).sort(),[0,0,0,3]);
      for (const {reads,report} of replies) {
        assert.deepEqual(report,expected(request.kind==="observe" && reads===3?"recorded":"unconfirmed"));
      }
      for(const [code] of await Promise.all(exited))assert.equal(code,0);
    } finally {
      for(const child of children)if(child.exitCode===null && !child.signalCode)child.kill();
      await Promise.allSettled(exited);
    }
  }
  const claimed = {kind:"claim",trial};
  const expected = journal => ({mode:"offline",journal,authorizes:false,attempted:false,mayRetry:false,
    mayRelease:false,providerManifest:"unknown",aliasInventory:"unknown",exclusivePublisher:"unverified"});
  function exercise(request, outcome, change=()=>{}, interrupt=0) {
    const original=structuredClone(request), seen=new Set();
    const ledger=open();
    const beforeWrite=capture();
    let round=0, writes=0;
    if(interrupt) {
      const run=ledger.run.bind(ledger);
      ledger.run=(...args)=>{
        run(...args);
        if(++writes===interrupt)throw Error("interrupted write");
      };
    }
    try {
      const result=recordInheritedEvent(ledger,request,challenge=>{
        assert.match(challenge,/^[a-f0-9]{64}$/);
        assert.ok(!seen.has(challenge));
        seen.add(challenge);
        const review=structuredClone({challenge,ownerId:d.ownerId,decision:d,binding,
          publisherLeaseId:d.publisherLeaseId,held:true,run:trial.run,artifact:trial.artifact,
          current:request.after??before});
        change(review,++round,ledger);
        return review;
      });
      assert.deepEqual(result,expected(outcome==="rejected"?"unconfirmed":outcome));
      assert.deepEqual(request,original);
      if(interrupt)assert.equal(writes,interrupt);
      if(outcome==="rejected")assert.deepEqual(capture(),beforeWrite);
      return round;
    } finally { ledger.close(); }
  }

  // A real restart must not treat the new history as a legacy reservation,
  // even with a separate, well-formed no-effect decision or a new operation.
  async function stillHeld(expected) {
    const close={...common,operationId:id,purpose:"uc-worker-confirm-no-effect",decisionId:randomUUID(),
      expectedLastSeq:1,receiptSha256:digest,evidenceSha256:hash("cannot-disprove-an-attempt")};
    for(const records of [[],files(close),files(decision(60000000009))]) {
      const ordinary=await launch(records);
      assert.equal((await ordinary.read(id)).status,503);
      await stop(ordinary.child);
      assert.deepEqual(capture(),expected);
    }
    assert.equal(db.prepare("SELECT count(*) n FROM release_runs WHERE status IN "+
      "('planned','running','paused_outcome_unknown')").get().n,1);
  }

  assertState(snapshot(), "reserved");
  checkInheritedPreflight(snapshot(), "preflight");
  const firstRegistration = structuredClone(snapshot());
  const registered = Date.parse(trial.receipt.createdAt)+1;
  firstRegistration.trial.now = firstRegistration.observedAt = Math.max(firstRegistration.observedAt, registered);
  firstRegistration.history.blueprints[0].registered_at = new Date(registered).toISOString();
  assertState(firstRegistration, "reserved");
  firstRegistration.observedAt++;
  firstRegistration.history.blueprints[0].registered_at = new Date(firstRegistration.observedAt).toISOString();
  assertState(firstRegistration, "blocked");
  for(const interrupt of [1,2,3])exercise(claimed,"rejected",undefined,interrupt);
  // A withdrawal after either insert must roll back the status and both audit streams.
  for (const change of [
    r=>r.ownerId="usr_"+randomUUID(), r=>r.held=false, r=>r.publisherLeaseId=randomUUID(),
    r=>r.run.status="completed", r=>r.artifact.expired=true, r=>r.binding.decisionSha256=hash("changed"),
    r=>r.decision.sourceSha="0".repeat(40), r=>r.current.inventory.total++, r=>r.challenge=hash("old"),
    r=>r.current.subdomain.previews_enabled=true, r=>r.extra=true, ()=>{throw Error("private")},
  ]) for (const atRound of [1,2]) {
    assert.equal(exercise(claimed,"rejected",(r,n)=>{if(n===atRound)change(r)}),atRound);
  }
  for (const mutation of [
    t=>t.receipt.lastSeq++, t=>t.now=d.expiresAt, t=>t.scope.operationId=randomUUID(),
    t=>t.decision.runId++, t=>t.receipt.status="failed", t=>t.build.sha="0".repeat(40),
  ]) {
    const wrong=structuredClone(claimed);
    mutation(wrong.trial);
    exercise(wrong,"rejected");
  }
  exercise({kind:"observe",trial,after:before},"rejected");
  exercise({...claimed,extra:true},"rejected");
  exercise({...claimed,kind:"close"},"rejected");
  exercise({...claimed,kind:"retry"},"rejected");
  // A connection may have passed the schema check before another writer changed the ledger.
  assert.equal(exercise(claimed,"rejected",(_r,n,ledger)=>{
    if(n===1)ledger.run("UPDATE schema_migrations SET checksum='different' WHERE version=5");
  }),2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM schema_migrations WHERE checksum='different'").get().n,0);
  // Lose the independent observation after the transaction commits. Never send or repeat it.
  await race(claimed);
  exercise(claimed,"rejected");
  const unknown = snapshot();
  assertState(unknown, "unknown");
  checkInheritedPreflight(unknown, "blocked");
  for (const ms of [at-1, d.expiresAt]) {
    const drift=structuredClone(unknown);
    const {events,audit,runs}=drift.history;
    drift.observedAt=d.expiresAt+1;
    events[1].occurred_at=audit[1].occurred_at=runs[0].updated_at=new Date(ms).toISOString();
    assertState(drift, "blocked");
  }
  assertState({...unknown, observedAt:d.expiresAt+1}, "unknown");
  await stillHeld(unknown.history);
  const after = structuredClone(before);
  after.version.id = randomUUID();
  after.version.number++;
  after.version.modules[0].sha256 = build.jsSha256;
  after.inventory.versions.unshift({id:after.version.id, number:after.version.number});
  after.inventory.total++;
  assertState({...unknown, after}, "blocked");
  const observed={kind:"observe",trial,after};
  for(const interrupt of [1,2,3])exercise(observed,"rejected",undefined,interrupt);
  const wrong=structuredClone(observed);
  wrong.after.version.bindings.pop();
  exercise(wrong,"rejected");
  assert.equal(exercise(observed,"rejected",(row,n)=>{if(n===2)row.current.routes.push({})}),2);
  await race(observed);
  exercise(observed,"rejected");
  exercise(claimed,"rejected");
  const projection = {...snapshot(), after};
  assertState(projection, "candidate_observed");
  const rejected = checkInheritedReturn(projection);
  assert.equal(rejected, 237);
  await stillHeld(projection.history);
  assertState({...projection, observedAt:d.expiresAt+1}, "candidate_observed");
  // Review can be late. The stored observation must still predate expiry.
  for (const delta of [-1,0,1]) {
    const later=structuredClone(projection);
    const {events,audit,runs}=later.history;
    later.observedAt=d.expiresAt+1000;
    events[2].occurred_at=audit[2].occurred_at=runs[0].updated_at=new Date(d.expiresAt+delta).toISOString();
    assertState(later,delta<0?"candidate_observed":"blocked");
  }
  assertState(snapshot(), "blocked");
  for (const change of [
    h=>h.audit.pop(), h=>h.events.pop(), h=>h.events.push(h.events[2]), h=>h.audit.push(h.audit[2]),
    h=>h.scopes.pop(), h=>h.scopes[0].scope_json="[]", h=>h.steps.push({}), h=>h.attempts.push({}), h=>h.gates.push({}),
    h=>h.events[0].event_id=h.audit[2].audit_id, h=>h.audit[1].actor_id="other", h=>h.audit[1].event_seq=2.1,
    h=>h.events[1].event_id=after.version.id,
    h=>h.audit[0].audit_id=before.deployment.id,
    h=>h.audit[2].audit_id=before.version.id,
    h=>h.events[1].event_id="68a4c956-49c6-42f7-97e2-3cdfa40956ed",
    h=>h.events[1].payload_json=h.audit[1].details_json=h.events[1].payload_json.replace(digest,hash("substituted")),
    h=>h.blueprints[0].registered_at=new Date(at+1).toISOString(), (h,x)=>x.observedAt=Number.MAX_SAFE_INTEGER,
    h=>h.events[1].seq=4, h=>h.blueprints[0].definition_json+=" ", h=>h.runs[0].status="succeeded",
    h=>h.runs[0].status="failed", h=>h.runs[0].last_seq=2, h=>h.runs[0].create_idempotency_key+="x",
    h=>h.runs[0].updated_at=h.runs[0].created_at, h=>h.events[2].payload_json=h.audit[2].details_json="{}",
    h=>h.events[1].occurred_at=h.audit[1].occurred_at=h.runs[0].created_at+"x",
    h=>h.events[1].occurred_at=h.audit[1].occurred_at=new Date(d.expiresAt).toISOString(),
    h=>h.events[1].event_type=h.audit[1].action="worker.confirmed_no_effect",
    (h,x)=>x.trial.decision.operationId=randomUUID(), (h,x)=>x.trial.binding=null,
    (h,x)=>x.trial.scope.publisherLeaseId=randomUUID(), (h,x)=>x.after.version.bindings.pop(),
    (h,x)=>x.after.namespaces.local[0].sqlite=false, (h,x)=>x.after.deployment.versions[0].percentage=99,
    (h,x)=>x.after.version.id=x.after.inventory.versions[0].id=randomUUID(), (h,x)=>x.observedAt=at,
    (h,x)=>x.proof=true, h=>h.runs.push(h.runs[0]), h=>h.audit[2].action="worker.confirmed_no_effect",
  ]) {
    const input=structuredClone(projection);
    change(input.history,input);
    assertState(input, "blocked");
  }
  await stillHeld(projection.history);
  // Neither observation nor expiry turns the database into a settled ledger.
  assert.equal(db.prepare("SELECT status FROM release_runs").get().status,"paused_outcome_unknown");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
}

test("the private reservation requires the canonical v5 path behind a state directory alias",
  {skip: process.platform !== "linux"}, async t => {
    const {decision, files, stop, launch, count, db, file, root} = await laboratory(t);
    const alias = path.join(root, "state");
    await symlink(root, alias, "dir");
    const installed = path.join(alias, path.basename(file));
    const input = decision(458);
    const wrong = await launch(files({...input, ledgerPath:installed}), undefined, installed);
    assert.equal((await wrong.read(input.operationId)).status,404);
    await stop(wrong.child);
    assert.equal(count(),0);
    const held = await launch(files(input), undefined, installed);
    assert.equal((await held.read(input.operationId)).status,200);
    await stop(held.child);
    assert.equal(count(),1);
    const other = await launch(files({...input, ledgerPath:installed}), undefined, installed);
    assert.equal((await other.read(input.operationId)).status,404);
    await stop(other.child);
    assert.equal(count(),1);
    assert.equal(db.prepare("SELECT count(*) n FROM audit_log").get().n,1);
    assert.equal(db.prepare("SELECT count(*) n FROM run_steps").get().n,0);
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
