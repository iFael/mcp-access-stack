import "./testing/edge-plan-worker-reservation.mjs";
import "./testing/edge-plan-off-assets.test.mjs";
import "./testing/edge-plan-publication-guard.test.mjs";
import "./testing/edge-plan-return-gate.test.mjs";
import "./testing/edge-plan-return-evidence.test.mjs";
import "./update-control-return-provider.test.mjs";
import {test} from "node:test";
import {mkdtempSync,mkdirSync,readFileSync,rmSync} from "node:fs";
import {join,posix} from "node:path";
import {parse} from "yaml";
import {tmpdir} from "node:os";
import {SqliteReleaseLedger} from "../services/oracle-release-orchestrator/dist/storage/sqlite-release-ledger.js";
import {LEDGER_MIGRATIONS} from "../services/oracle-release-orchestrator/dist/storage/migrations.js";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {createHash,randomUUID} from "node:crypto";
import {
  ORACLE_CONTROL_CONNECT_PATH,ORACLE_CONTROL_DISPATCH_PATH,ORACLE_CONTROL_RPC_PATH,
  ORACLE_CONTROL_ORIGIN,EDGE_PLAN_ORIGIN,EDGE_PLAN_ADMIN_PATH,EDGE_PLAN_REPOSITORY,parseEdgePlanCommand,parseEdgePlanResult,
} from "../packages/update-control-contract/dist/index.js";
import {setup,session,plan,accepted,reserve,lookup,cancel,release,row,issuer,uncertain,user,
  joinUser,login,grant} from "./testing/edge-plan-harness.mjs";

test("a VM1 maintenance change qualifies the Worker bundle at the same commit", () => {
  const file = new URL("../.github/workflows/update-control-edge-planning.yml", import.meta.url);
  const {on} = parse(readFileSync(file, "utf8"));
  for (const event of [on.pull_request, on.push]) {
    assert.deepEqual(event.branches, ["main"]);
    const included = path => event.paths.some(glob => posix.matchesGlob(path, glob));
    for (const path of [
      ".github/workflows/update-control-rollback-read.yml", ".github/workflows/update-control-rollback-evidence.yml",
      "tooling/update-control-return-evidence-gate.mjs", "tooling/update-control-return-evidence.mjs", "tooling/update-control-return-provider.mjs",
      "tooling/update-control-return-gate.mjs", "tooling/update-control-return-read.mjs",
      "tooling/vm1_reader_probe.py", "tooling/vm1_handover.py", "tooling/sealed_admin_observer.py",
      "tooling/maintenance_with_sealed_slot.py", "tooling/oracle-runtime-maintenance.py",
      "tooling/preparer-contract.mjs", "tooling/preparer-worker.mjs",
      "deploy/linux/mcp-v3-oracle-sealed-preparer.service",
      "deploy/linux/mcp-v3-oracle-sealed-maintenance-deny.rules",
    ]) assert.ok(included(path), path);
    assert.equal(included("tooling/vm1-coordinator-cutover.md"), false);
    assert.equal(included("deploy/linux/vm2-off-approval/test_vm2_off_approval.py"), false);
  }
});

test("only the canonical planning form sends same-origin referrers and requires an exact Origin", async () => {
  for (const enabled of [true, false]) {
    const a = await session(enabled);
    for (const path of ["/admin", "/admin?query=private", "/user"]) {
      const response = await a.app(new Request(issuer + path, {headers: {cookie: a.admin.cookie}}));
      const planning = enabled && path === "/admin";
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("referrer-policy"), planning ? "same-origin" : "no-referrer");
      assert.match(response.headers.get("content-security-policy"), /form-action 'self'/);
      assert.equal((await response.text()).includes('action="/admin/edge-plans"'), planning);
    }
    if (!enabled) continue;
    for (const origin of ["null", "https://other.invalid"]) {
      const result = await a.post({action:"lookup",decisionId:randomUUID()},
        {headers:{origin, referer:issuer+"/admin","sec-fetch-site":"same-origin"}});
      assert.equal(result.status, 403);
    }
    assert.equal(a.frames.length, 0);
  }
});

test("packaged planning-only entry, authenticated form, same scoped v5 IDs and safe return",async t=>{
  const s=await setup(t),p=plan(s.link);
  await s.allow(p);
  const r=await accepted(s,reserve(p));
  assert.deepEqual(s.check(),[1,2,0,1,1]);
  assert.equal((await s.current.http("/"+r.runId)).status,404);
  assert.equal((await s.current.http("/"+r.runId+"/events")).status,404);
  await s.start({standby:true});
  assert.deepEqual(s.check(),[1,2,0,1,1]);
  await s.start();
  const q=await accepted(s,lookup(p));
  assert.equal(q.stageId,r.stageId);assert.equal(q.activationId,r.activationId);
  const c=cancel(s.link,r);await s.allow(c);
  await accepted(s,release(p,c),"cancelled");
  assert.deepEqual(s.check(),[1,2,0,2,2]);
});

test("expired or missing host binding at restart leaves GET online and never opens a plan socket",async t=>{
  const s=await setup(t);
  for(const records of [[],[[s.link.bindingId,row({...s.link,expiresAt:1})]]]){
    await s.start({passive:true,extra:{UC_FIXTURE_RECORDS:JSON.stringify(records)}});
    assert.deepEqual(s.check(),[0,0,0,0,0]);
  }
});
test("legacy connection or missing profile cannot receive a human plan",async()=>{
  const a=await session(),frames=[];
  const handshake=()=>a.app(new Request(issuer+ORACLE_CONTROL_CONNECT_PATH,{headers:{
    origin:EDGE_PLAN_ORIGIN,upgrade:"websocket",authorization:"Bearer "+"C".repeat(48)}}));
  assert.notEqual((await handshake()).status,200);
  a.env.UPDATE_CONTROL_ORACLE_PLAN_ENABLED="0";
  await a.connect(raw=>frames.push(raw),false);
  a.env.UPDATE_CONTROL_ORACLE_PLAN_ENABLED="1";
  assert.equal((await a.post({action:"lookup",decisionId:randomUUID()})).status,503);
  assert.equal(frames.length,0);
});
test("a stalled channel cannot lock the serialized administrator session indefinitely",async()=>{
  const a=await session();
  a.env.UPDATE_CONTROL_ORACLE_CHANNEL.get=()=>({fetch:()=>new Promise(()=>{})});
  const blocked=a.post({action:"lookup",decisionId:randomUUID()});
  const next=a.app(new Request(issuer+"/admin",{headers:{cookie:a.admin.cookie}}));
  let timer;
  const both=await Promise.race([Promise.all([blocked,next]),new Promise(resolve=>timer=setTimeout(()=>resolve(null),6300))]);
  clearTimeout(timer);
  assert.ok(both);assert.equal(both[0].status,503);assert.equal(both[1].status,200);
});
test("a stray effect attempt is neither a clean plan nor a confirmed cancellation",async t=>{
  const s=await setup(t),p=plan(s.link);await s.allow(p);
  const result=await accepted(s,reserve(p));
  const db=new DatabaseSync(s.file);
  try{
    db.prepare("INSERT INTO step_attempts(attempt_id,run_id,step_id,attempt_number,operation_id,idempotency_key,status,intent_recorded_at) VALUES(?,?,'stage',1,?,'mock','outcome_unknown',?)").run(randomUUID(),result.runId,result.stageId,new Date().toISOString());
    await uncertain(s,lookup(p));
    db.prepare("UPDATE release_runs SET status='failed',last_seq=2 WHERE run_id=?").run(result.runId);
    await uncertain(s,lookup(p));
  } finally {db.close()}
});

test("admin form rejects forged identities, extra fields, cross-origin and read credentials before a frame",async()=>{
  const a=await session(),request={decisionId:randomUUID(),action:"lookup"};
  const send=(args,options)=>a.post(args,options);
  assert.equal((await a.app(new Request(issuer+EDGE_PLAN_ADMIN_PATH))).status,405);
  assert.equal((await send(request,{headers:{cookie:""}})).status,401);
  assert.equal((await send(request,{headers:{cookie:"update_control_admin_session="+"a".repeat(60)}})).status,401);
  assert.equal((await send({...request,csrf:"f".repeat(60)})).status,403);
  assert.equal((await send(request,{headers:{origin:"https://other.example"}})).status,403);
  assert.equal((await send(request,{headers:{"content-type":"application/json"}})).status,415);
  assert.equal((await send(request,{headers:{authorization:"Bearer "+"R".repeat(48)}})).status,403);
  assert.equal((await send(request,{tail:"?owner=chosen"})).status,403);
  const dup=new URLSearchParams({csrf:a.admin.csrf,...request});
  dup.append("decisionId",request.decisionId);
  assert.equal((await send(request,{body:dup})).status,400);
  for(const changes of [{subject:a.account.userId},{ownerId:user()},{scope:"trusted:release-operator"},
    {repositoryId:EDGE_PLAN_REPOSITORY},{workspaceId:"mcp-access-stack"},{lane:"recovery-preserve"},
    {decisionId:"bad"},{action:"activate"},{action:"advance_release"},{action:"dispatch"},
    {action:"cancel"},{action:"cancel",cancellationId:request.decisionId},{cancellationId:randomUUID()}])
    assert.equal((await send({...request,...changes})).status,400);
  const forbidden=await a.app(new Request(issuer+ORACLE_CONTROL_RPC_PATH,{
    method:"POST",headers:{origin:issuer,cookie:a.admin.cookie,"content-type":"application/json",
    "x-update-control-internal-admin-operation-authenticated":"v1"},body:JSON.stringify(request)}));
  assert.equal(forbidden.status,404);
  assert.equal((await a.app(new Request(issuer+ORACLE_CONTROL_DISPATCH_PATH,{method:"POST"}))).status,503);
  const invited=await joinUser(a.browser,a.storage,a.admin.cookie,"other@example.invalid");
  const guest=await login(a.browser,invited);
  assert.ok(!guest.html.includes(EDGE_PLAN_ADMIN_PATH));
  assert.equal((await send(request,{context:guest})).status,401);
  const out=await a.app(new Request(issuer+"/admin/logout",{method:"POST",
    headers:{cookie:a.admin.cookie,"content-type":"application/x-www-form-urlencoded"},
    body:new URLSearchParams({csrf:a.admin.csrf})}));
  assert.ok([200,302,303].includes(out.status));
  assert.equal((await send(request)).status,401);
  assert.equal(a.frames.length,0);
});
test("default Worker does not publish the private form or allow a planning socket",async()=>{
  const a=await session(false);
  assert.equal((await a.post({action:"lookup",decisionId:randomUUID()})).status,404);
  const result=await a.app(new Request(issuer+ORACLE_CONTROL_CONNECT_PATH,{headers:{
    origin:EDGE_PLAN_ORIGIN,upgrade:"websocket",authorization:"Bearer "+"C".repeat(48),
    "x-oracle-control-profile":"edge-plan-v1"}}));
  assert.equal(result.status,403);assert.equal(a.frames.length,0);
});
test("owner binding has separate subject, scope and grant checks even after restart",async t=>{
  const s=await setup(t),p=plan(s.link),a=s.app;
  const policy=(changes)=>s.current.put(s.link.bindingId,{...s.link,...changes});
  await s.allow(p);
  for(const bad of [{subject:s.link.ownerId},{issuer:"https://other.workers.dev"},{ownerId:s.link.subject},
    {expiresAt:0},{workspaceId:"other"},{repositoryId:"repo_"+randomUUID()},
    {actions:["lookup"]},{actions:["lookup","advance_release"]},{extra:true}]){
    await policy(bad);await uncertain(s,reserve(p));assert.deepEqual(s.check(),[0,0,0,0,0]);
  }
  await policy({});
  const result=await accepted(s,reserve(p));
  const other=user();
  await policy({subject:other});
  await uncertain(s,lookup(p));
  const alternate=await session();
  await s.start({session:alternate,extra:{UC_FIXTURE_RECORDS:JSON.stringify([[s.link.bindingId,
    row({...s.link,subject:alternate.account.userId})]])}});
  await uncertain({app:alternate},lookup(p));
  await s.start();
  await policy({});
  await s.current.put(s.link.bindingId,undefined);await uncertain(s,lookup(p));
  await policy({actions:["lookup"]});
  const recovered=await accepted(s,lookup(p));
  assert.equal(recovered.runId,result.runId);
  await uncertain(s,reserve(p));
  const c=cancel(s.link,result);await s.allow(c);await uncertain(s,release(p,c));
  assert.deepEqual(s.check(),[1,2,0,1,1]);
});

test("fresh decision, protected metadata and approval at commit are mandatory for both writes",async t=>{
  const s=await setup(t),p=plan(s.link),original=grant(s.link,p);
  await uncertain(s,reserve(p));
  for(const opts of [{uid:1000},{mode:0o644},{mode:0o777},{nlink:2},{symlink:true},{replaceOnRead:true},
    {raw:"["},{raw:"x".repeat(4200)},{raw:JSON.stringify(original).replace("{",'{"kind":"other",')},
    {revokeAt:3}]){
    await s.allow(p,opts);await uncertain(s,reserve(p));assert.deepEqual(s.check(),[0,0,0,0,0]);
  }
  for(const bad of [{authenticatedActorId:s.link.subject},{purpose:"advance_release"},{issuer:"human"},
      {lane:"none"},{lane:undefined},{expectedDeploymentId:p.expectedVersionId},{ciRunId:"17"},
      {issuedAt:Date.now()+90000},{expiresAt:Date.now()-1},{expiresAt:Date.now()+2000000}]){
    await s.allow({...p,...bad});await uncertain(s,reserve(p));
  }
  await s.current.put(p.decisionId,{...original,bindingDigest:"a".repeat(64)});
  await uncertain(s,reserve(p));assert.deepEqual(s.check(),[0,0,0,0,0]);
  await s.allow(p);const r=await accepted(s,reserve(p));
  const c=cancel(s.link,r);
  for(const bad of [{runId:randomUUID()},{authenticatedActorId:s.link.subject},
      {planDigest:"f".repeat(64)},{expectedLastSeq:98},{expiresAt:Date.now()-1}]){
    await s.allow({...c,...bad});await uncertain(s,release(p,c));
  }
  await s.allow(c,{revokeAt:3});await uncertain(s,release(p,c));
  assert.deepEqual(s.check(),[1,2,0,1,1]);
  await s.allow(c);await accepted(s,release(p,c),"cancelled");
  assert.deepEqual(s.check(),[1,2,0,2,2]);
});
test("missed replies recover by decision ID without replay even when the original grants are gone",async t=>{
  const s=await setup(t),p=plan(s.link);await s.allow(p);
  s.app.drop();await uncertain(s,reserve(p));
  assert.equal(s.app.frames.length,1);assert.deepEqual(s.check(),[1,2,0,1,1]);
  const created=s.app.replies[0].result;
  await s.start();
  assert.equal(s.app.frames.length,1);
  const recovered=await accepted(s,lookup(p));
  assert.equal(recovered.stageId,created.stageId);
  assert.equal(recovered.activationId,created.activationId);
  assert.equal(recovered.runId,created.runId);
  const c=cancel(s.link,recovered);
  await s.allow(c);
  s.app.drop();await uncertain(s,release(p,c));
  assert.equal(s.app.frames.length,3);
  await s.start();
  const closed=await accepted(s,lookup(p),"cancelled");
  const db=new DatabaseSync(s.file,{readOnly:true});
  try{
    const log=db.prepare("SELECT e.payload_json,a.details_json FROM run_events e JOIN audit_log a "+
      "ON e.run_id=a.run_id AND e.seq=a.event_seq WHERE e.run_id=? ORDER BY e.seq").all(closed.runId);
    assert.equal(log.length,2);
    for(const [index,decision] of [p,c].entries()){
      const entry=log[index],event=JSON.parse(entry.payload_json);
      assert.equal(entry.payload_json,entry.details_json);
      assert.ok(!entry.payload_json.includes(s.link.subject)&&!entry.payload_json.includes(s.link.ownerId));
      const {authenticatedActorId,...pins}=decision;
      assert.deepEqual(event.approval,pins);
      const digest=createHash("sha256").update(JSON.stringify(decision,Object.keys(decision).sort())).digest("hex");
      assert.equal(index===0?closed.planDigest:event.digest,digest);
    }
  }finally{db.close()}
  assert.equal(closed.stageId,recovered.stageId);assert.equal(closed.activationId,recovered.activationId);
  assert.deepEqual(s.app.frames.map(f=>f.arguments.action),["register","lookup","cancel","lookup"]);
  assert.deepEqual(s.check(),[1,2,0,2,2]);
});
test("concurrent duplicate and different authorizations cannot fork a run or consume an ID twice",async t=>{
  const s=await setup(t),p=plan(s.link),q=plan(s.link);await s.allow(p);await s.allow(q);
  const both=await Promise.all([s.app.post(reserve(p)),s.app.post(reserve(p))]);
  assert.ok(both.every(r=>r.status===200));
  const [one,two]=s.app.replies.map(f=>f.result);
  assert.notEqual(one.nonce,two.nonce);
  for(const k of ["stageId","activationId","runId","planDigest"])assert.equal(one[k],two[k]);
  await uncertain(s,reserve(q));await s.allow({...p,mainSha:"b".repeat(40)});await uncertain(s,reserve(p));
  const c=cancel(s.link,one);await s.allow(c);
  await uncertain(s,release(q,c));assert.deepEqual(s.check(),[1,2,0,1,1]);
  const canceled=await Promise.all([s.app.post(release(p,c)),s.app.post(release(p,c))]);
  assert.ok(canceled.every(r=>r.status===200));assert.deepEqual(s.check(),[1,2,0,2,2]);
  const next=await accepted(s,reserve(q));assert.notEqual(next.stageId,one.stageId);
  await s.allow({...cancel(s.link,next),decisionId:c.decisionId});await uncertain(s,release(q,c));
  assert.deepEqual(s.check(),[2,4,0,3,3]);
});
test("altered or unrelated replies are withheld and no service principal can cross into planning",async t=>{
  const s=await setup(t),p=plan(s.link);await s.allow(p);
  const result=await accepted(s,reserve(p));
  const {version,type,requestId,...cmd}=s.app.frames.at(-1);
  for(const bad of [{subject:"mcp:v3-release-control"},{audience:"advance_release"},{nonce:p.decisionId},
      {expiresAt:Date.now()-1},{expiresAt:Date.now()+20000},{ownerScope:"trusted:release-operator"}])
    assert.throws(()=>parseEdgePlanCommand({...cmd,principal:{...cmd.principal,...bad}},issuer));
  assert.throws(()=>parseEdgePlanCommand({...cmd,method:"advance_release"},issuer));
  for(const changes of [{action:"lookup"},{nonce:randomUUID()},{activationId:result.stageId},{decisionId:randomUUID()},
      {ownerId:s.link.ownerId},{status:"cancelled"},{status:"running"},{lastSeq:99}]){
    assert.throws(()=>parseEdgePlanResult({...result,...changes},cmd));
  }
  for(const changes of [{nonce:randomUUID()},{action:"register"},{stageId:result.activationId},{extra:true}]){
    s.app.mutate(frame=>({...frame,result:{...frame.result,...changes}}));
    await uncertain(s,lookup(p));
  }
  assert.deepEqual(s.check(),[1,2,0,1,1]);
});

test("mixed execution and planning, unpinned storage and credential reuse fail before a write",async t=>{
  const s=await setup(t);
  for(const extra of [
    {UPDATE_CONTROL_ORACLE_CONTROL_ENABLED:"1"},{ORCHESTRATOR_EXISTING_SCHEMA:"6"},
    {ORCHESTRATOR_EXISTING_SCHEMA:undefined},{UPDATE_CONTROL_ORACLE_PLAN_ENABLED:"0"},
    {UPDATE_CONTROL_ORACLE_CONTROL_TOKEN_FILE:s.root+"/synthetic-read"},
    {UPDATE_CONTROL_ORACLE_PLAN_DIRECTORY:undefined},{UPDATE_CONTROL_ORACLE_PLAN_BINDING_ID:"not-an-id"},
    {UPDATE_CONTROL_ORACLE_CONTROL_URL:"wss://uc-test.workers.dev/_internal/oracle-channel"},
  ]){
    await s.start({reject:true,extra});assert.deepEqual(s.check(),[0,0,0,0,0]);
  }
  await s.start({standby:true});assert.deepEqual(s.check(),[0,0,0,0,0]);
});
test("the read bearer and legacy handshakes cannot displace the approved socket",async t=>{
  const s=await setup(t),p=plan(s.link);await s.allow(p);
  for(const headers of [
    {authorization:"Bearer "+"C".repeat(48)},
    {authorization:"Bearer "+"R".repeat(48),"x-oracle-control-profile":"edge-plan-v1"},
    {authorization:"Bearer "+"C".repeat(48),"x-oracle-control-profile":"advance_release"},
    {origin:ORACLE_CONTROL_ORIGIN,authorization:"Bearer "+"C".repeat(48),"x-oracle-control-profile":"edge-plan-v1"},
  ]){
    const bad=await s.app.app(new Request(issuer+ORACLE_CONTROL_CONNECT_PATH,{headers:{
      origin:EDGE_PLAN_ORIGIN,upgrade:"websocket",...headers}}));
    assert.ok([401,403].includes(bad.status));
  }
  await accepted(s,reserve(p));assert.deepEqual(s.check(),[1,2,0,1,1]);
});

test("two distinct simultaneous form submissions admit one open plan and release it only by approved cancellation",async t=>{
  const s=await setup(t),plans=[plan(s.link),plan(s.link)];
  for(const p of plans)await s.allow(p);
  const posts=await Promise.all(plans.map(p=>s.app.post(reserve(p))));
  assert.deepEqual(posts.map(r=>r.status).sort(),[200,503]);
  const i=posts.findIndex(r=>r.status===200);
  const winner=plans[i],other=plans[1-i];
  const found=await accepted(s,lookup(winner));
  await uncertain(s,lookup(other));
  assert.deepEqual(s.check(),[1,2,0,1,1]);
  const c=cancel(s.link,found);await s.allow(c);
  await accepted(s,release(winner,c),"cancelled");
  const next=await accepted(s,reserve(other));
  assert.notEqual(next.runId,found.runId);
  assert.deepEqual(s.check(),[2,4,0,3,3]);
});

test("session reads stalled before or after RPC cannot lock logout and never leak a late acknowledgement",async t=>{
  await Promise.all([2,3].map(async stopAt=>{
    const s=await setup(t),p=plan(s.link),a=s.app;
    await s.allow(p);
    let count=0;
    const get=a.storage.get.bind(a.storage);
    const parked=Promise.withResolvers();
    a.storage.get=k=>{
      if(k.startsWith("update-control:identity:session:") && ++count===stopAt){
        parked.resolve();return new Promise(()=>{});
      }
      return get(k);
    };
    const blocked=a.post(reserve(p));
    await parked.promise;
    const out=a.app(new Request(issuer+"/admin/logout",{method:"POST",
      headers:{cookie:a.admin.cookie,"content-type":"application/x-www-form-urlencoded"},
      body:new URLSearchParams({csrf:a.admin.csrf})}));
    let timer;
    const both=await Promise.race([Promise.all([blocked,out]),new Promise(resolve=>timer=setTimeout(()=>resolve(null),6300))]);
    clearTimeout(timer);
    assert.ok(both);assert.equal(both[0].status,503);assert.ok([200,302,303].includes(both[1].status));
    assert.equal(a.frames.length,stopAt===2?0:1);
    assert.equal((await a.post(lookup(p))).status,401);
    if(stopAt===3)assert.ok(!(await both[0].text()).includes(a.replies.at(-1).result.runId));
    assert.deepEqual(s.check(),stopAt===2?[0,0,0,0,0]:[1,2,0,1,1]);
  }));
});

test("a withdrawn binding plus unavailable control transport leaves GET in standby without a planner",async t=>{
  const s=await setup(t);
  const missing=s.root+"/not-present";
  await s.start({passive:true,extra:{UC_FIXTURE_RECORDS:"[]",UPDATE_CONTROL_ORACLE_CONTROL_TOKEN_FILE:missing}});
  assert.deepEqual(s.check(),[0,0,0,0,0]);
  await s.start({reject:true,extra:{UPDATE_CONTROL_ORACLE_CONTROL_TOKEN_FILE:missing}});
  assert.deepEqual(s.check(),[0,0,0,0,0]);
});

test("planning rejects an alias of another Worker service or administrative credential",async()=>{
  const a=await session();
  for(const field of ["UPDATE_CONTROL_ORACLE_SOURCE_PROVIDER_TOKEN","UPDATE_CONTROL_ORACLE_WORKFLOW_PROVIDER_TOKEN",
     "UPDATE_CONTROL_ORACLE_CHANNEL_TOKEN","UPDATE_CONTROL_ORACLE_CONTROL_HMAC_KEY","UPDATE_CONTROL_ORACLE_SOURCE_HMAC_KEY",
     "UPDATE_CONTROL_ORACLE_WORKFLOW_HMAC_KEY","UPDATE_CONTROL_ADMIN_HMAC_KEY","UPDATE_CONTROL_TOTP_ENCRYPTION_KEY"]){
    const value=a.env[field];
    a.env[field]=a.env.UPDATE_CONTROL_ORACLE_CONTROL_TOKEN;
    try{
      const response=await a.app(new Request(issuer+ORACLE_CONTROL_CONNECT_PATH,{headers:{
        origin:EDGE_PLAN_ORIGIN,upgrade:"websocket",authorization:"Bearer "+"C".repeat(48),
        "x-oracle-control-profile":"edge-plan-v1"}}));
      assert.equal(response.status,503,field);
    } finally {a.env[field]=value}
  }
  assert.equal(a.frames.length,0);
});

test("standby preserves installed v5 while earlier healthy ledgers keep the normal migration path",()=>{
  const root=mkdtempSync(join(tmpdir(),"uc-schema-off-"));
  const releaseRoot=join(root,"release");
  try {
    mkdirSync(releaseRoot);
    for(const version of [4,0,1,2,3,5,6]){
      const databasePath=join(root,"v"+version+".sqlite");
      const db=new DatabaseSync(databasePath);
      try{
        db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (\n        version INTEGER PRIMARY KEY,\n        checksum TEXT NOT NULL,\n        applied_at TEXT NOT NULL\n      );");
        for(const migration of LEDGER_MIGRATIONS.slice(0,version)){
          db.exec(migration.sql);
          db.prepare("INSERT INTO schema_migrations VALUES(?,?,?)").run(migration.version,
            createHash("sha256").update(migration.sql).digest("hex"),new Date().toISOString());
        }
        if(version>=1)db.prepare("INSERT INTO workflow_blueprints VALUES (?,?,?,?,?)")
          .run("preserved",1,"a".repeat(64),"{}",new Date().toISOString());
      } finally { db.close() }
      const options={databasePath,releaseRoot,preserveInstalledV5:true};
      if(version!==5)assert.throws(()=>SqliteReleaseLedger.open({...options,existingSchema:5}),
        error=>error.code==="LEDGER_SCHEMA_INVALID");
      const ledger=SqliteReleaseLedger.open(options);
      try {
        assert.equal(ledger.isPinnedV5,version===5);
        assert.equal(ledger.get("SELECT max(version) AS v FROM schema_migrations").v,version===5?5:6);
        if(version>=1)assert.equal(ledger.get("SELECT count(*) AS n FROM workflow_blueprints").n,1);
      } finally { ledger.close() }
      if(version===5){
        const broken=new DatabaseSync(databasePath);
        try { broken.exec("DELETE FROM schema_migrations WHERE version=5") } finally { broken.close() }
        assert.throws(()=>SqliteReleaseLedger.open(options),error=>error.code==="LEDGER_SCHEMA_INVALID");
      }
    }
  } finally { rmSync(root,{recursive:true,force:true}) }
});
