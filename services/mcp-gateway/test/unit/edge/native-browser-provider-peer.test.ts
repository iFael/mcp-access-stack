import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "@jest/globals";
import type WebSocket from "ws";
import { serveNativeBrowserProviderPeer, type NativeBrowserProviderPeerContext } from "../../../src/edge/native-browser-provider-peer.js";

const id = "00112233-4455-4677-8899-aabbccddeeff";
const owner = "usr_" + id;
class Socket extends EventEmitter {
  readyState = 1;
  sent: unknown[] = [];
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = 3; this.emit("close"); }
  terminate() { this.close(); }
  input(value: unknown) { this.emit("message", Buffer.from(JSON.stringify(value)), false); }
}
const delay = () => new Promise<void>(resolve => setImmediate(resolve));
function fixture() {
  const socket = new Socket();
  const lifetime = new AbortController();
  let current = true, revoked = 0;
  const receipt = {ownerUserId:owner,registrationId:"brg_"+id,runtimeId:"rt_"+id,audience:"https://edge.example/companion",
    slotRevision:3,keyVersion:1 as const,keyFingerprint:"a".repeat(64),attemptId:"bca_"+id,browserEpoch:id,
    connectionGeneration:4,leaseCeilingAtMs:Date.now()+50_000};
  const calls: {signal:AbortSignal;body:string}[] = [];
  let pendingResolve: (()=>void) | undefined;
  let hold = false;
  const context: NativeBrowserProviderPeerContext = {
    receipt,expected:{...receipt, sourceCommit:"b".repeat(40),archiveSha256:"c".repeat(64),catalogContractRevision:"d".repeat(64)},
    lifetime:lifetime.signal,requiredScope:"workspaces:read",isCurrent:()=>current,isNativeReady:()=>true,onAuthenticatedLease:async()=>true,
    revoke:()=>{revoked++},
    async dispatch(body, _principal, signal) {
      calls.push({body,signal});
      if(hold) await new Promise<void>(resolve=>{pendingResolve=resolve;});
      return {status:200,body:JSON.stringify({jsonrpc:"2.0",id:JSON.parse(body).id,result:{content:[]}})};
    },
  };
  return {socket,context,calls,lifetime,hold:()=>{hold=true},release:()=>pendingResolve?.(),revoke:()=>{current=false},revocations:()=>revoked};
}
async function activate(x:ReturnType<typeof fixture>) {
  const peer=serveNativeBrowserProviderPeer(x.socket as unknown as WebSocket,x.context);
  assert.ok(peer);assert.equal(x.socket.sent.length,0);assert.equal(peer.publishReady(),true);
  const req=x.socket.sent[1] as {requestId:string;leaseRevision:number;attemptId:string;browserEpoch:string;connectionGeneration:number};
  x.socket.input({type:"native-provider-lease",requestId:req.requestId,leaseRevision:req.leaseRevision,attemptId:req.attemptId,
    browserEpoch:req.browserEpoch,connectionGeneration:req.connectionGeneration,issuedAtMs:Date.now(),expiresAtMs:Date.now()+59_000});
  await delay();
  return peer;
}
function request(requestId:string,name="browser_open",userId=owner) {
  return {type:"http-request",protocolVersion:3,requestId,method:"POST",path:"/mcp",headers:{},
    principal:{userId,ownerScope:"owner",subject:"user:"+userId,scopes:["workspaces:read"]},
    body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:{url:"https://example.org"}}})};
}
test("native browser provider mounts only once, dispatches native call and suppresses replay",async()=>{
  const x=fixture();
  await activate(x);
  assert.equal(serveNativeBrowserProviderPeer(x.socket as unknown as WebSocket,x.context),null);
  assert.equal((x.socket.sent[0] as {browserExecutor:string}).browserExecutor,"personal-v1");
  x.socket.input(request("open-1")); await delay();
  assert.equal(x.calls.length,1);
  assert.equal((x.socket.sent[3] as {requestId:string}).requestId,"open-1");
  x.socket.input(request("open-1")); await delay();
  assert.equal(x.calls.length,1); assert.equal(x.socket.readyState,3); assert.equal(x.revocations(),1);
});
test("foreign owner or forbidden native operation does not cross provider dispatch boundary",async()=>{
  for(const req of [request("x","shell_execute"),request("y","browser_upload"),
    request("z","browser_open","usr_other"),{...request("w"),path:"/token"},{...request("v"),method:"GET"},
    {...request("u"),body:JSON.stringify([{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"browser_open"}}])}]) {
    const x=fixture(); await activate(x);
    x.socket.input(req);await delay();assert.equal(x.calls.length,0);
    assert.equal(x.socket.sent.length,3);assert.equal(x.socket.readyState,3);
  }
});
test("cancel/socket loss abort exact outstanding requests; late completion never responds",async()=>{
  const x=fixture(); x.hold(); await activate(x);
  x.socket.input(request("cancel-1"));await delay();
  x.socket.input({type:"http-cancel",protocolVersion:3,requestId:"cancel-1",reason:"timeout"});
  assert.equal(x.calls[0]?.signal.aborted,true);x.release();await delay();assert.equal(x.socket.sent.length,3);
  x.socket.input(request("cancel-2"));await delay();x.socket.close();
  assert.equal(x.calls[1]?.signal.aborted,true);x.release();await delay();assert.equal(x.socket.sent.length,3);
  assert.equal(x.revocations(),1);
});
test("mismatch or revocation prevents readiness or post-dispatch response",async()=>{
  const bad=fixture();assert.equal(serveNativeBrowserProviderPeer(bad.socket as unknown as WebSocket,{
    ...bad.context,expected:{...bad.context.expected,runtimeId:"rt_other"}}),null);
  const x=fixture();x.hold();await activate(x);
  x.socket.input(request("revoked"));await delay();x.revoke();x.release();await delay();
  assert.equal(x.socket.sent.length,3);assert.equal(x.socket.readyState,3);
});

test("provisional and unacknowledged native peers reject commands; stale lease ACK cannot resurrect",async()=>{
  const pending=fixture();assert.ok(serveNativeBrowserProviderPeer(pending.socket as unknown as WebSocket,pending.context));
  pending.socket.input(request("early"));await delay();assert.equal(pending.calls.length,0);assert.equal(pending.socket.readyState,3);
  const x=fixture();const h=serveNativeBrowserProviderPeer(x.socket as unknown as WebSocket,x.context);assert.ok(h);
  assert.equal(h.publishReady(),true);x.socket.input(request("before-lease"));await delay();assert.equal(x.calls.length,0);assert.equal(x.socket.readyState,3);
  const stale=fixture();const peer=await activate(stale);
  const req=stale.socket.sent[1] as {requestId:string;leaseRevision:number;attemptId:string;browserEpoch:string;connectionGeneration:number};
  stale.socket.input({...req,type:"native-provider-lease",issuedAtMs:Date.now(),expiresAtMs:Date.now()+59_000});
  assert.equal(peer.isCurrent(),false);assert.equal(stale.socket.readyState,3);
});

test("physical supervisor refusal of validated lease closes provider without dispatch",async()=>{
  const x=fixture();
  const h=serveNativeBrowserProviderPeer(x.socket as unknown as WebSocket,{...x.context,onAuthenticatedLease:async()=>false});
  assert.ok(h);assert.equal(h.publishReady(),true);
  const req=x.socket.sent[1] as {requestId:string;leaseRevision:number;attemptId:string;browserEpoch:string;connectionGeneration:number};
  x.socket.input({...req,type:"native-provider-lease",issuedAtMs:Date.now(),expiresAtMs:Date.now()+59000});
  await delay();assert.equal(h.isCurrent(),false);assert.equal(x.calls.length,0);
});
