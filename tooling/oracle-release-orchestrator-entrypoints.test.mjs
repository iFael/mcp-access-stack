import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const orchestratorDist = path.join(repositoryRoot, "services/oracle-release-orchestrator/dist");
const serverEntry = path.join(orchestratorDist, "server.js");
const connectorEntry = path.join(orchestratorDist, "oracle-channel-connector-server.js");

function startNode(args, env) {
  const child = spawn(process.execPath, args, {
    cwd: repositoryRoot,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const state = { finished: false, result: undefined };
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => {
    state.finished = true;
    state.result = { code, signal, stdout, stderr };
    resolve(state.result);
  }));
  return { child, state, exited, output: () => ({ stdout, stderr }) };
}

async function waitForChildValue(processState, predicate, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (processState.state.finished) {
      throw new Error(`${label} exited early: ${JSON.stringify(processState.state.result)}`);
    }
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${label} did not reach the expected state`);
}

async function stopChild(processState) {
  if (processState.state.finished) return processState.state.result;
  processState.child.kill("SIGTERM");
  const result = await settleWithin(processState.exited, 3_000);
  if (result) return result;
  processState.child.kill("SIGKILL");
  await processState.exited;
  throw new Error("entrypoint did not stop after SIGTERM");
}

function assertStoppedAfterTestSignal(result) {
  assert.ok(
    (result.code === 0 && result.signal === null)
      || (result.code === null && result.signal === "SIGTERM"),
    `entrypoint should stop after the test signal: ${JSON.stringify(result)}`,
  );
}

async function settleWithin(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  const result = await Promise.race([promise, timeout]);
  clearTimeout(timer);
  return result;
}

async function unusedLoopbackPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  return address.port;
}

async function createLinks(directory) {
  await symlink(serverEntry, path.join(directory, "server-via-link.js"));
  await symlink(connectorEntry, path.join(directory, "connector-via-link.js"));
  return {
    server: path.join(directory, "server-via-link.js"),
    connector: path.join(directory, "connector-via-link.js"),
  };
}

test("read API main starts and stays alive when invoked through a symlink", async () => {
  assert.ok(existsSync(serverEntry), "build the Oracle release orchestrator before this test");
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-oracle-entrypoint-server-"));
  const links = path.join(root, "links");
  await mkdir(links);
  const link = path.join(links, "server-via-link.js");
  await symlink(serverEntry, link);
  const port = await unusedLoopbackPort();
  const token = "synthetic-read-api-token-".padEnd(48, "x");
  const processState = startNode([link], {
    ORCHESTRATOR_LEDGER_PATH: path.join(root, "state", "orchestrator.sqlite"),
    ORCHESTRATOR_RELEASE_ROOT: path.join(root, "release-root"),
    ORCHESTRATOR_READ_API_PORT: String(port),
    UPDATE_CONTROL_ORCHESTRATOR_TOKEN: token,
  });

  try {
    const response = await waitForChildValue(processState, async () => {
      try {
        return await fetch(`http://127.0.0.1:${port}/internal/v1/runs?limit=1`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(500),
        });
      } catch {
        return null;
      }
    }, "read API");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { runs: [], nextCursor: null, hasMore: false });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(processState.state.finished, false, "read API process should remain alive");
    const stopped = await stopChild(processState);
    assertStoppedAfterTestSignal(stopped);
  } finally {
    if (!processState.state.finished) {
      processState.child.kill("SIGKILL");
      await processState.exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("connector main starts and stays alive through a symlink with an in-memory fake socket", async () => {
  assert.ok(existsSync(connectorEntry), "build the Oracle release orchestrator before this test");
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-oracle-entrypoint-connector-"));
  const links = path.join(root, "links");
  await mkdir(links);
  const link = path.join(links, "connector-via-link.js");
  await symlink(connectorEntry, link);

  const channelTokenPath = path.join(root, "channel-token");
  const readApiTokenPath = path.join(root, "read-api-token");
  const markerPath = path.join(root, "fake-socket-opened");
  await writeFile(channelTokenPath, "c".repeat(48), { mode: 0o600 });
  await writeFile(readApiTokenPath, "r".repeat(48), { mode: 0o600 });
  await chmod(channelTokenPath, 0o600);
  await chmod(readApiTokenPath, 0o600);

  const fakeWsPath = path.join(root, "fake-ws.mjs");
  const loaderPath = path.join(root, "fake-ws-loader.mjs");
  await writeFile(fakeWsPath, `import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
class FakeWebSocket extends EventEmitter {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;
  keepAlive;
  constructor() {
    super();
    this.keepAlive = setInterval(() => {}, 60_000);
    writeFileSync(process.env.MCP_TEST_SOCKET_MARKER, "opened");
    setImmediate(() => {
      if (this.readyState !== FakeWebSocket.CONNECTING) return;
      this.readyState = FakeWebSocket.OPEN;
      this.emit("open");
    });
  }
  close() {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    clearInterval(this.keepAlive);
    setImmediate(() => this.emit("close", 1000, Buffer.alloc(0), true));
  }
  terminate() {
    this.close();
  }
  send() {}
}
export default FakeWebSocket;
`);
  await writeFile(loaderPath, `export async function resolve(specifier, context, nextResolve) {
  if (specifier === "ws") {
    return { url: new URL("./fake-ws.mjs", import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`);

  const processState = startNode([link], {
    NODE_OPTIONS: `--loader=${pathToFileURL(loaderPath).href}`,
    UPDATE_CONTROL_ORACLE_CHANNEL_URL:
      "wss://mcp-v3-update-control.mcp-v3-update-control.workers.dev/_internal/oracle-channel",
    UPDATE_CONTROL_ORACLE_CHANNEL_TOKEN_FILE: channelTokenPath,
    UPDATE_CONTROL_ORCHESTRATOR_TOKEN_FILE: readApiTokenPath,
    MCP_TEST_SOCKET_MARKER: markerPath,
  });

  try {
    await waitForChildValue(processState, async () => existsSync(markerPath), "connector fake socket");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(processState.state.finished, false, "connector process should remain alive");
    const { stdout, stderr } = processState.output();
    assert.doesNotMatch(stdout + stderr, /c{16}|r{16}/u, "synthetic credentials must not be logged");
    const stopped = await stopChild(processState);
    assertStoppedAfterTestSignal(stopped);
  } finally {
    if (!processState.state.finished) {
      processState.child.kill("SIGKILL");
      await processState.exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("importing either entrypoint through a symlink does not start it", async () => {
  assert.ok(existsSync(serverEntry) && existsSync(connectorEntry),
    "build the Oracle release orchestrator before this test");
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-oracle-entrypoint-import-"));
  const links = path.join(root, "links");
  await mkdir(links);
  const entryLinks = await createLinks(links);
  const importer = path.join(root, "import-entrypoint.mjs");
  await writeFile(importer, 'await import(process.env.MCP_TEST_ENTRYPOINT_URL);\n');

  try {
    for (const [name, link] of Object.entries(entryLinks)) {
      const processState = startNode([importer], {
        MCP_TEST_ENTRYPOINT_URL: pathToFileURL(link).href,
      });
      const result = await settleWithin(processState.exited, 2_000);
      if (!result) {
        processState.child.kill("SIGKILL");
        await processState.exited;
        assert.fail(`${name} started while imported`);
      }
      assert.equal(result.code, 0, `${name} import should not start the service: ${result.stderr}`);
      assert.match(result.stdout, /^$/u);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("connector main fails closed when invoked through a symlink without config", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-oracle-entrypoint-connector-invalid-"));
  const link = path.join(root, "connector-via-link.js");
  await symlink(connectorEntry, link);
  const processState = startNode([link], {
    UPDATE_CONTROL_ORACLE_CHANNEL_URL: "",
    UPDATE_CONTROL_ORACLE_CHANNEL_TOKEN_FILE: "",
    UPDATE_CONTROL_ORCHESTRATOR_TOKEN_FILE: "",
  });
  try {
    const result = await settleWithin(processState.exited, 2_000);
    if (!result) {
      processState.child.kill("SIGKILL");
      await processState.exited;
      assert.fail("connector main did not fail closed within the expected time");
    }
    assert.equal(result.code, 1);
    assert.match(result.stderr, /configuration is unavailable or invalid/u);
  } finally {
    if (!processState.state.finished) {
      processState.child.kill("SIGKILL");
      await processState.exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("protected Worker reservation survives lost ACK and excludes concurrent writers on v5", async t => {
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
    const fixture=new URL("./testing/edge-plan-runtime-fixture.mjs",import.meta.url).href;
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
  for(const records of [files({...a,worker:"other"}),files({...a,runId:51835815448}),files({...a,workflowId:9}),files({...a,purpose:"deploy"}),
    files({...a,attempt:2}),files({...a,expiresAt:Date.now()-1}),files({...a,ownerId:"usr_"+randomUUID()}),
    files({...a,ledgerPath:file+".other"}),files(a,{uid:1000}),files(a,{symlink:true}),files(a,{revokeAt:3})]){
    const denied=await launch(records);
    assert.equal(count(),0);
    await stop(denied.child);
  }
  const pair=await Promise.all([launch(files(a)),launch(files(b))]);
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
