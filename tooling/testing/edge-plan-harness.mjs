// OFF only. No live credentials, external sockets or provider operations.
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {createServer} from "node:net";
import {EventEmitter,once} from "node:events";
import {mkdtempSync,mkdirSync,symlinkSync,writeFileSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync,fork} from "node:child_process";
import {setTimeout as delay} from "node:timers/promises";
const {default:worker,UpdateControlAuthState,UpdateControlOracleChannel} =
  process.env.UC_TEST_BUNDLE==="1"
    ? await import("../../services/update-control-worker/.wrangler/dry-run/worker.js")
    : await import("../../services/update-control-worker/src/worker.ts");
import {
  MemoryStorage,bootstrapAndEnrollAdmin,beginUserLogin,submitUserLogin,cookiePair,csrfFromHtml,
  ADMIN_EMAIL,TOTP_ENCRYPTION_KEY,joinUser,
} from "../../services/update-control-worker/test/helpers/oauth-session-fixtures.ts";
import {LEDGER_MIGRATIONS} from "../../services/oracle-release-orchestrator/dist/storage/migrations.js";
import {buildOracleRuntimeArtifact,readOracleRuntimeArtifact} from "../update-control-oracle-runtime.mjs";
import {
  ORACLE_CONTROL_CONNECT_PATH,ORACLE_CONTROL_SCOPE,
  ORACLE_CONTROL_ORIGIN,EDGE_PLAN_ORIGIN,EDGE_PLAN_ADMIN_PATH,EDGE_PLAN_REPOSITORY,
} from "../../packages/update-control-contract/dist/index.js";

const repositoryRoot=fileURLToPath(new URL("../../",import.meta.url));
const fixture=new URL("./edge-plan-runtime-fixture.mjs",import.meta.url).href;
const issuer="https://uc-test.workers.dev";
const user=()=>"usr_"+randomUUID();
const hash=data=>createHash("sha256").update(data).digest("hex");
const row=value=>({raw:JSON.stringify(value)});
const bodyOf=request=>new Request(issuer+new URL(request.url).pathname+new URL(request.url).search,request);
const nowWindow=()=>({issuedAt:Date.now()-500,expiresAt:Date.now()+600000});
const binding=(subject,ownerId)=>({
  kind:"edge-plan-binding-v1",bindingId:randomUUID(),issuer,subject,ownerId,workspaceId:"mcp-access-stack",
  repositoryId:EDGE_PLAN_REPOSITORY,actions:["register","lookup","cancel"],...nowWindow(),
});
const grant=(link,decision)=>({kind:"edge-plan-approval-v1",bindingDigest:hash(JSON.stringify(link)),decision});
const common=(link,purpose)=>({purpose,decisionId:randomUUID(),workspaceId:link.workspaceId,
  repositoryId:link.repositoryId,authenticatedActorId:link.ownerId,...nowWindow()});
const plan=link=>({...common(link,"edge-plan"),mainSha:"a".repeat(40),ciRunId:60006171,
  expectedDeploymentId:randomUUID(),expectedVersionId:randomUUID(),lane:"recovery-preserve",
  contractRevision:"4ed4adbe74e5d6830c31b4cb5ec429bb1b3058b74c4ebb67641153d661d45a89",evidenceDigest:hash("fixture")});
const cancel=(link,r)=>({...common(link,"edge-plan-cancel"),runId:r.runId,expectedLastSeq:r.lastSeq,planDigest:r.planDigest});
const reserve=p=>({action:"register",decisionId:p.decisionId});
const lookup=p=>({action:"lookup",decisionId:p.decisionId});
const release=(p,c)=>({action:"cancel",decisionId:p.decisionId,cancellationId:c.decisionId});

function initV5(file){
  const db=new DatabaseSync(file);
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL");
    db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (\n        version INTEGER PRIMARY KEY,\n        checksum TEXT NOT NULL,\n        applied_at TEXT NOT NULL\n      );");
    for(const m of LEDGER_MIGRATIONS.slice(0,5)){
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations VALUES(?,?,?)").run(m.version,hash(m.sql),new Date().toISOString());
    }
  } finally {db.close()}
}
function totals(file){
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
    assert.equal(db.prepare("PRAGMA foreign_key_check").all().length,0);
    assert.equal(db.prepare("SELECT max(version) n FROM schema_migrations").get().n,5);
    const count=table=>db.prepare("SELECT count(*) n FROM "+table).get().n;
    return [count("release_runs"),count("run_steps"),count("step_attempts"),count("run_events"),count("audit_log")];
  } finally {db.close()}
}
async function port(){
  const server=createServer();server.listen(0,"127.0.0.1");await once(server,"listening");
  const p=server.address().port;await new Promise(ok=>server.close(ok));return p;
}
async function build(root) {
  const outputPath=join(root,"synthetic.tar.gz"),sourceCommit="0".repeat(40);
  const f=await buildOracleRuntimeArtifact({repositoryRoot,sourceCommit,outputPath});
  const built=await readOracleRuntimeArtifact({artifactPath:outputPath,expectedSourceCommit:sourceCommit,
    expectedArtifactSha256:f.artifactSha256});
  const files=[...built.files];
  assert.equal(files.filter(p=>p.endsWith(".service")).length,2);
  assert.ok(files.some(p=>p.endsWith("/oracle-edge-planning.js")));
  assert.ok(files.some(p=>p.endsWith("/oracle-edge-plan.js")));
  assert.ok(!files.some(p=>/fixture|workspace-agent|mcp-edge-gateway|\.test\.|edge-plan-runtime/u.test(p)));
  const out=join(root,"release");mkdirSync(out);symlinkSync(out,join(root,"current"),"dir");
  execFileSync("tar",["-xzf",outputPath,"-C",out],{stdio:"pipe"});
  for(const file of built.manifest.files)assert.equal(hash(readFileSync(join(out,file.path))),file.sha256);
  return join(root,"current","services/oracle-release-orchestrator/dist/server.js");
}

async function login(adapter,account){
  const form=await beginUserLogin(adapter);
  const response=await submitUserLogin(adapter,form.state,account.email,account.recoveryCodes[0]);
  assert.equal(response.status,303);
  const cookie=cookiePair(response);
  const page=await adapter.fetch(new Request(issuer+"/admin",{headers:{cookie}}));
  const html=await page.text();
  return {cookie,html,csrf:page.status===200?csrfFromHtml(html):""};
}
async function session(enabled=true){
  const storage=new MemoryStorage();
  const state={storage:{
    get:k=>storage.get(k),put:(k,v)=>storage.put(k,v),
    delete:k=>Array.isArray(k)?storage.deleteMany(k):storage.delete(k),
    list:({prefix,limit})=>storage.listPrefix(prefix,limit),
  }};
  const frames=[],replies=[];
  let auth,channel,server,tagged,drop=false,mutate,send;
  const env={
    MCP_UPDATE_CONTROL_PUBLIC_URL:issuer+"/",UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL:ADMIN_EMAIL,
    UPDATE_CONTROL_TOTP_ENCRYPTION_KEY:TOTP_ENCRYPTION_KEY,
    UPDATE_CONTROL_ORACLE_CONTROL_TOKEN:"C".repeat(48),UPDATE_CONTROL_ORACLE_CHANNEL_TOKEN:"R".repeat(48),
    ...(enabled?{UPDATE_CONTROL_ORACLE_PLAN_ENABLED:"1"}:{}),
    UPDATE_CONTROL_AUTH_STATE:{idFromName:n=>n,get:n=>{assert.equal(n,"update-control-auth-v1");return auth}},
    UPDATE_CONTROL_ORACLE_CHANNEL:{idFromName:n=>n,get:n=>{assert.equal(n,ORACLE_CONTROL_SCOPE);return channel}},
  };
  auth=new UpdateControlAuthState(state,env);
  const app=req=>worker.fetch(req,env);
  const browser={fetch:r=>app(bodyOf(r))};
  const account=await bootstrapAndEnrollAdmin({fetch:r=>auth.fetch(bodyOf(r))},storage);
  const admin=await login(browser,account);
  assert.ok(admin.csrf);
  assert.equal(admin.html.includes('action="/admin/edge-plans"'),enabled);
  channel=new UpdateControlOracleChannel({
    getWebSockets:tag=>tag===tagged && server?.readyState===1?[server]:[],
    acceptWebSocket:(s,tags)=>{tagged=tags[0];server=s},
    waitUntil:()=>{},
  },env,{
    webSocketPairFactory:()=>({client:{},server:{
      readyState:1,send(raw){frames.push(JSON.parse(raw));send(raw)},close(){this.readyState=3},
    }}),
    upgradeResponseFactory:()=>new Response(null,{status:200}),
  });
  async function connect(onSend,planning=true){
    send=onSend;
    const upgrade=await app(new Request(issuer+ORACLE_CONTROL_CONNECT_PATH,
      {headers:{upgrade:"websocket",origin:planning?EDGE_PLAN_ORIGIN:ORACLE_CONTROL_ORIGIN,
       ...(planning?{"x-oracle-control-profile":"edge-plan-v1"}:{}),authorization:"Bearer "+"C".repeat(48)}}));
    assert.equal(upgrade.status,200);
    const opened=server;
    return raw=>{
      const frame=JSON.parse(raw);
      replies.push(frame);
      if(drop){drop=false;opened.readyState=3;channel.webSocketClose(opened,1006,"lost",false);return}
      const deliver=mutate?JSON.stringify(mutate(frame)):raw;
      mutate=undefined;
      channel.webSocketMessage(opened,deliver);
    };
  }
  async function post(args,options={}){
    const context=options.context??admin;
    const headers={"content-type":"application/x-www-form-urlencoded",origin:issuer,cookie:context.cookie,...options.headers};
    return app(new Request(issuer+EDGE_PLAN_ADMIN_PATH+(options.tail??""),{
      method:"POST",headers,body:options.body??new URLSearchParams({csrf:context.csrf,...args}),
    }));
  }
  async function submitForm(args) {
    const response=await app(new Request(issuer+"/admin",{headers:{cookie:admin.cookie}}));
    const forms=[...(await response.text()).matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/gu)].map(m=>m[0]);
    const selected=forms.flatMap(form=>[...form.matchAll(/<button\b[^>]*>/gu)]
      .filter(([tag])=>tag.includes('name="action"')&&tag.includes('value="'+args.action+'"'))
      .map(([tag])=>({form,tag})));
    assert.equal(selected.length,1);
    const [{form,tag}]=selected;
    const target=form.match(/action="([^"]+)"/u)?.[1];
    assert.equal(target,EDGE_PLAN_ADMIN_PATH);
    assert.match(form,/method="post"/iu);
    const fields=new URLSearchParams();
    for(const [input] of form.matchAll(/<input\b[^>]*>/gu)){
      const name=input.match(/name="([^"]+)"/u)?.[1];
      assert.ok(name);
      const value=name==="csrf"?input.match(/value="([^"]+)"/u)?.[1]:args[name];
      assert.ok(value);fields.append(name,value);
    }
    fields.append(tag.match(/name="([^"]+)"/u)[1],tag.match(/value="([^"]+)"/u)[1]);
    return app(new Request(issuer+target,{method:"POST",headers:{
      cookie:admin.cookie,origin:issuer,"content-type":"application/x-www-form-urlencoded"},body:fields}));
  }
  return {app,storage,env,admin,account,post,submitForm,connect,frames,replies,browser,
    drop:()=>drop=true,mutate:f=>mutate=f};
}

async function launch(root,entry,link,app,params={}){
  const data=join(root,"ledger.sqlite"),p=await port();
  const flags={ORCHESTRATOR_LEDGER_PATH:data,ORCHESTRATOR_RELEASE_ROOT:join(root,"artifacts"),
    ORCHESTRATOR_READ_API_PORT:String(p),UPDATE_CONTROL_ORCHESTRATOR_TOKEN_FILE:join(root,"synthetic-read"),
    UC_FIXTURE_PROCESS:"test-only",UC_FIXTURE_RECORDS:JSON.stringify([[link.bindingId,row(link)]])};
  const config={ORCHESTRATOR_EXISTING_SCHEMA:"5",UPDATE_CONTROL_ORACLE_PLAN_ENABLED:"1",
    UPDATE_CONTROL_ORACLE_PLAN_DIRECTORY:"/__edge_plan_fixture__",UPDATE_CONTROL_ORACLE_PLAN_BINDING_ID:link.bindingId,
    UPDATE_CONTROL_ORACLE_CONTROL_URL:"wss://uc-test.workers.dev"+ORACLE_CONTROL_CONNECT_PATH,
    UPDATE_CONTROL_ORACLE_CONTROL_TOKEN_FILE:join(root,"synthetic-control")};
  const child=fork(entry,[],{cwd:root,execArgv:["--import",fixture],silent:true,
    env:{...flags,...(params.standby?{}:config),...params.extra}});
  const events=new EventEmitter();
  let deliver,opened=false;
  let leaks=false;
  for(const pipe of [child.stdout,child.stderr])pipe.on("data",chunk=>{
    if(["C".repeat(48),"R".repeat(48),link.subject,link.ownerId].some(text=>String(chunk).includes(text)))leaks=true;
  });
  const exit=once(child,"exit");
  child.on("message",msg=>{
    if(msg.kind==="open")opened=true;
    if(msg.kind==="frame")deliver(msg.raw);
    else events.emit(msg.kind,msg);
  });
  const http=(suffix="",method="GET")=>fetch("http://127.0.0.1:"+p+"/internal/v1/runs"+suffix,
    {method,headers:{authorization:"Bearer "+"R".repeat(48),connection:"close"},signal:AbortSignal.timeout(1500)});
  const wait=kind=>once(events,kind,{signal:AbortSignal.timeout(5000)});
  const stop=async()=>{
    if(child.exitCode===null)child.kill("SIGTERM");
    const timer=setTimeout(()=>child.kill("SIGKILL"),4000);
    try{const [code]=await exit;assert.equal(code,0);assert.equal(leaks,false)}finally{clearTimeout(timer)}
  };
  try{
    if(params.reject){
      const timer=setTimeout(()=>child.kill("SIGKILL"),3000);
      try{const [code]=await exit;assert.equal(code,1);assert.equal(leaks,false)}finally{clearTimeout(timer)}
      return;
    }
    if(!params.standby&&!params.passive){
      await Promise.race([wait("open"),exit.then(()=>{throw Error("test runtime exited before opening")})]);
      deliver=await app.connect(raw=>child.send({kind:"frame",raw}));
    }
    let response;
    for(let i=0;i<120 && !response;i++){
      response=await http().catch(()=>null);if(!response)await delay(20);
    }
    assert.equal(response?.status,200);assert.deepEqual((await response.json()).runs,[]);
    if(params.passive||params.standby)assert.equal(opened,false);
    assert.equal((await http("","POST")).status,405);
    return {http,stop,reconnect:async()=>{deliver=await app.connect(raw=>child.send({kind:"frame",raw}))},
      put:async(id,value,opts={})=>{
        const ack=wait("saved");
        child.send({kind:"put",id,file:value?{...row(value),...opts}:undefined});
        const [saved]=await ack;assert.equal(saved.id,id);
      }};
  } catch(err){child.kill("SIGKILL");await exit;throw err}
}

async function setup(t){
  const root=mkdtempSync(join(tmpdir(),"uc-private-off-"));
  const file=join(root,"ledger.sqlite");initV5(file);
  writeFileSync(join(root,"synthetic-read"),"R".repeat(48),{mode:0o600});
  writeFileSync(join(root,"synthetic-control"),"C".repeat(48),{mode:0o600});
  let service;
  t.after(async()=>{try{if(service)await service.stop()}finally{rmSync(root,{recursive:true,force:true})}});
  const entry=await build(root),app=await session(),link=binding(app.account.userId,user());
  assert.notEqual(link.subject,link.ownerId);
  async function start(params={}){
    await pause();
    service=await launch(root,entry,link,params.session??app,params);return service;
  }
  await start();
  const allow=(d,options)=>service.put(d.decisionId,grant(link,d),options);
  async function pause(){if(service){const previous=service;service=null;await previous.stop()}}
  return {root,app,link,allow,file,start,pause,get current(){return service},check:()=>totals(file)};
}
async function accepted(s,args,status="planned"){
  const response=await s.app.submitForm(args);
  assert.equal(response.status,200);
  const html=await response.text(),result=s.app.replies.at(-1).result;
  assert.equal(result.status,status);
  assert.equal(response.headers.get("cache-control"),"no-store");
  assert.ok(html.includes(status==="cancelled"?"Plan cancelled":"Plan registered"));
  for(const field of ["decisionId","runId","stageId","activationId","sourceSha","planDigest"])assert.ok(html.includes(result[field]),field);
  for(const privateValue of [s.link.subject,s.link.ownerId,s.app.admin.cookie,s.app.admin.csrf])assert.ok(!html.includes(privateValue));
  assert.equal(new Set([result.runId,result.stageId,result.activationId]).size,3);
  assert.equal(s.app.frames.at(-1).method,"edge_plan");
  return result;
}
async function uncertain(s,args){
  const response=await s.app.post(args);
  assert.equal(response.status,503);
  const html=await response.text();
  assert.ok(html.includes("Plan status unconfirmed")&&!html.includes("Plan cancelled"));
}
export {setup,session,plan,accepted,reserve,lookup,cancel,release,row,issuer,uncertain,user,
  joinUser,login,grant,launch,binding,initV5,totals};
