// Offline process fixture. Only the transport and a virtual approval directory are simulated.
// The production executable owns the real throwaway SQLite file and the loopback HTTP server.
import {registerHooks} from "node:module";
import {EventEmitter} from "node:events";
import assert from "node:assert/strict";
import {constants} from "node:fs";

if (!process.send || process.env.UC_FIXTURE_PROCESS!=="test-only") throw Error("isolated test child required");
const folder=process.env.UC_TEST_WORKER==="1"
  ? "/etc/mcp-access-stack/update-control/worker-reservation" : "/__edge_plan_fixture__";
const files=new Map(JSON.parse(process.env.UC_FIXTURE_RECORDS));
const reads=new Map();
const handles=new Map();
let fd=0, socket;
const fail=()=>{throw Error("unavailable fixture");};
const stat=(dir,file={})=>({
  uid:file.uid??0,mode:file.mode??(dir?0o755:0o640),nlink:file.nlink??1,
  size:dir?0:Buffer.byteLength(file.raw),dev:4,ino:file.ino??7,mtimeMs:4,ctimeMs:6,
  isDirectory:()=>dir,isFile:()=>!dir&&!file.symlink,
});
function idOf(path) {
  if(!path.startsWith(folder+"/")||!path.endsWith(".json"))return fail();
  return path.slice(folder.length+1,-5);
}
const syntheticFs={
  constants,
  lstatSync(path) {
    if(path==="/"||path===folder||folder.startsWith(path+"/"))return stat(true);
    return stat(false,files.get(idOf(path))??fail());
  },
  openSync(path,flags) {
    assert.equal(flags,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const id=idOf(path),file=files.get(id)??fail();
    reads.set(id,(reads.get(id)??0)+1);
    if(file.revokeAt===reads.get(id)){files.delete(id);fail()}
    handles.set(++fd,file);
    return fd;
  },
  fstatSync(n){return stat(false,handles.get(n)??fail())},
  readSync(n,buffer,start,size,position) {
    assert.equal(position,0);
    const file=handles.get(n)??fail();
    const bytes=Buffer.from(file.raw).copy(buffer,start,0,size);
    if(file.replaceOnRead)file.ino=930;
    return bytes;
  },
  closeSync(n){handles.delete(n)},
};
class TestSocket extends EventEmitter {
  static OPEN=1;
  static CONNECTING=0;
  readyState=0;
  constructor(url,options) {
    super();
    assert.equal(url.href,"wss://uc-test.workers.dev/_internal/oracle-release-control");
    assert.equal(options.origin,"https://mcp-v3-oracle-edge-plan.invalid");
    assert.equal(options.headers["x-oracle-control-profile"],"edge-plan-v1");
    assert.equal(options.rejectUnauthorized,true);
    assert.equal(options.followRedirects,false);
    assert.equal(options.perMessageDeflate,false);
    assert.equal(options.maxPayload,4096);
    assert.ok(options.headers.authorization==="Bearer "+"C".repeat(48));
    socket=this;
    queueMicrotask(()=>{this.readyState=1;this.emit("open");process.send({kind:"open"})});
  }
  send(raw){process.send({kind:"frame",raw})}
  close(code){this.readyState=3;this.emit("close");process.send({kind:"close",code})}
  terminate(){this.readyState=3}
}
globalThis.__ucFixture={syntheticFs,TestSocket};
registerHooks({
  resolve(specifier,context,next) {
    if(process.env.UC_TEST_WORKER==="1" && process.env.UC_TEST_INHERIT==="1"
       && specifier==="../worker-reservation.js"
       && context.parentURL?.endsWith("/oracle-release-orchestrator/dist/engine/release-orchestrator.js"))
      return {url:new URL("./edge-plan-inherited-fixture.mjs",import.meta.url).href,shortCircuit:true};
    if(specifier==="ws")return {url:"fixture:socket",shortCircuit:true};
    if(specifier==="node:fs"&&context.parentURL?.endsWith("/oracle-protected-approval-reader.js"))
      return {url:"fixture:approvals",shortCircuit:true};
    return next(specifier,context);
  },
  load(url,context,next) {
    if(url==="fixture:socket")return {shortCircuit:true,format:"module",
      source:"export default globalThis.__ucFixture.TestSocket;"};
    if(url==="fixture:approvals")return {shortCircuit:true,format:"module",
      source:"export const {constants,lstatSync,openSync,fstatSync,readSync,closeSync}=globalThis.__ucFixture.syntheticFs;"};
    return next(url,context);
  },
});
process.on("message",msg=>{
  if(msg.kind==="frame")socket.emit("message",Buffer.from(msg.raw),false);
  if(msg.kind==="put"){
    if(msg.file)files.set(msg.id,msg.file);else files.delete(msg.id);
    reads.delete(msg.id);
    process.send({kind:"saved",id:msg.id});
  }
});
process.channel.unref();
