import { randomUUID } from "node:crypto";
import type WebSocket from "ws";
import type { RawData } from "ws";
import {
  EDGE_PROTOCOL_VERSION, EDGE_RELAY_TIMEOUT_MS, MAX_EDGE_REQUEST_BODY_BYTES, MAX_EDGE_RESPONSE_BODY_BYTES,
  parseEdgeToConnectorMessage, utf8ByteLength, type AuthenticatedEdgePrincipal, type EdgeHttpResponseMessage,
} from "@mcp-access-stack/edge-protocol";
import { isNativeBrowserProviderToolCall } from "@mcp-access-stack/edge-protocol/browser-provider-tools";
import type { BrowserOnlyAttachmentReceipt } from "./browser-only-bootstrap.js";
import type { NativeMemberCommand, NativeMemberObservation, NativeViewerTransport } from "../browser/vm2-native-browser-control.js";
import type { BrowserOnlyEarlyMessageDrain } from "./browser-only-wss-transport.js";

export type NativeBrowserProviderPeerContext = Readonly<{
  // Local, protected composition supplies both pins, never data from an RPC frame.
  receipt: BrowserOnlyAttachmentReceipt;
  expected: Readonly<BrowserOnlyAttachmentReceipt & {
    sourceCommit: string; archiveSha256: string; catalogContractRevision: string;
  }>;
  lifetime: AbortSignal;
  requiredScope: string;
  // Must consult current lease, verified release/profile and extension readiness.
  // Bootstrap receipt is not authority to operate after lease expiry/revocation.
  isCurrent(): boolean;
  /** Independent extension/provider live readiness, false during provisional bootstrap. */
  isNativeReady(): boolean;
  /** Trusted local supervisor must receive every authenticated lease; no timer or local heartbeat may renew it. */
  onAuthenticatedLease(value:Readonly<{leaseRevision:number;leaseExpiresAtMs:number}>,signal:AbortSignal):Promise<boolean>;
  revoke(): void;
  openViewer?(send:(raw:string)=>boolean):NativeViewerTransport;
  memberCommand?(command:NativeMemberCommand,signal:AbortSignal):
    Promise<Readonly<{viewer:NativeMemberObservation["viewer"]}>|null>;
  dispatch(body: string, principal: AuthenticatedEdgePrincipal, signal: AbortSignal,
    trustedContext?: Readonly<{mcpSessionId?:string}>):
    Promise<{status:number;body:string;observed?:NativeMemberObservation}>;
}>;

const MOUNTED = new WeakSet<WebSocket>();
const HEX40 = /^[a-f0-9]{40}$/u, HEX64 = /^[a-f0-9]{64}$/u;
export type NativeBrowserProviderPeerHandle = Readonly<{publishReady():boolean;retire():void;isCurrent():boolean;expiresAtMs():number}>;
const MAX_LEASE_MS=60_000,RENEW_MS=15_000;
const MAX_ACTIVE = 8, MAX_SEEN = 4096, MAX_FRAME_BYTES = MAX_EDGE_REQUEST_BODY_BYTES + 64 * 1024;
const MAX_VIEW_BUFFER = 768 * 1024;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const TASK=/^(?:task-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|task-session-[0-9a-f]{64})$/u;
const positive=(value:unknown):value is number=>typeof value==="number"&&Number.isSafeInteger(value)&&value>0;
function canonicalOrigin(value:unknown):value is string{
  if(typeof value!=="string"||value.length>269)return false;
  try{const u=new URL(value);return u.protocol==="https:"&&u.origin===value&&!u.port;}catch{return false;}
}
const decoder = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true});
const receiptFields = ["ownerUserId","registrationId","runtimeId","audience","slotRevision","keyVersion","keyFingerprint",
  "attemptId","browserEpoch","connectionGeneration","leaseCeilingAtMs"] as const;
function exact(row: unknown, keys: string[]): row is Record<string,unknown> {
  return !!row && typeof row === "object" && !Array.isArray(row) && Object.keys(row).length === keys.length &&
    keys.every(k=>Object.hasOwn(row,k));
}
function rawBuffer(raw: RawData): Buffer {
  return Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
}
function validResponse(body: string, id: unknown) {
  try {
    const out: unknown = JSON.parse(body);
    return (exact(out,["jsonrpc","id","result"]) || exact(out,["jsonrpc","id","error"])) &&
      out.jsonrpc === "2.0" && out.id === id;
  } catch { return false; }
}

/** Native browser provider on the one already-attested VM2 socket. No
 * discovery, no Companion registration, no general HTTP forwarding. */
export function serveNativeBrowserProviderPeer(
  socket: WebSocket, context: NativeBrowserProviderPeerContext, drainEarly?: BrowserOnlyEarlyMessageDrain,
): NativeBrowserProviderPeerHandle | null {
  if (MOUNTED.has(socket) || socket.readyState !== 1 || context.lifetime.aborted || !context.requiredScope ||
      !receiptFields.every(k=>context.expected[k] === context.receipt[k]) ||
      !HEX40.test(context.expected.sourceCommit) || !HEX64.test(context.expected.archiveSha256) ||
      !HEX64.test(context.expected.catalogContractRevision) ||
      !Number.isSafeInteger(context.receipt.leaseCeilingAtMs) ||
      context.receipt.leaseCeilingAtMs<=Date.now() || context.receipt.leaseCeilingAtMs-Date.now()>MAX_LEASE_MS) return null;
  try { if (!context.isCurrent()) return null; } catch { return null; }
  MOUNTED.add(socket);
  const attested = Object.freeze({...context.receipt});
  const active = new Map<string,AbortController>();
  const seen = new Set<string>();
  const memberCommands=new Set<string>();
  let viewer:NativeViewerTransport|undefined;
  let activeMemberCommands=0;
  let closed = false, published=false, leaseRevision=0, lastIssuedAtMs=0;
  let leaseExpiry=attested.leaseCeilingAtMs;
  let pendingLease:{requestId:string;leaseRevision:number}|null=null;
  const leaseAbort=new AbortController();
  let processingLease=false;
  let expiryTimer:ReturnType<typeof setTimeout>|undefined,renewTimer:ReturnType<typeof setTimeout>|undefined;
  function current() {
    try { return !closed && !context.lifetime.aborted && socket.readyState === 1 && Date.now()<leaseExpiry && context.isCurrent() &&
      (!published || context.isNativeReady()); }
    catch { return false; }
  }
  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(expiryTimer);clearTimeout(renewTimer);pendingLease=null;leaseAbort.abort("native_provider_closed");
    for (const abort of active.values()) abort.abort("connector_replaced");
    active.clear();
    try{viewer?.close();}catch{/* already fenced */}
    viewer=undefined;
    socket.off("message",handle);
    socket.off("close",stop);
    // Keep the error listener until the socket is closed rather than leaving
    // an unhandled asynchronous transport error after terminate().
    context.lifetime.removeEventListener("abort",stop);
    try { context.revoke(); } catch { /* Local authority must already be fenced. */ }
    try { if (socket.readyState !== 3) socket.terminate(); } catch { /* No fallback. */ }
  }
  function armExpiry(){
    clearTimeout(expiryTimer);
    expiryTimer=setTimeout(stop,Math.max(0,leaseExpiry-Date.now()));
  }
  function requestLease(){
    if (!published||!current()||pendingLease||leaseRevision>=Number.MAX_SAFE_INTEGER){stop();return;}
    pendingLease={requestId:randomUUID(),leaseRevision:leaseRevision+1};
    try{socket.send(JSON.stringify({type:"native-provider-lease-request",...pendingLease,attemptId:attested.attemptId,
      browserEpoch:attested.browserEpoch,connectionGeneration:attested.connectionGeneration}));}
    catch{stop();}
  }
  function acceptLease(envelope:Record<string,unknown>):boolean{
    const now=Date.now();
    if(!published||!pendingLease||processingLease||!exact(envelope,["type","requestId","leaseRevision","attemptId","browserEpoch",
      "connectionGeneration","issuedAtMs","expiresAtMs"])||!current()||
      envelope.requestId!==pendingLease.requestId||envelope.leaseRevision!==pendingLease.leaseRevision||
      envelope.attemptId!==attested.attemptId||envelope.browserEpoch!==attested.browserEpoch||
      envelope.connectionGeneration!==attested.connectionGeneration||
      typeof envelope.issuedAtMs!=="number"||!Number.isSafeInteger(envelope.issuedAtMs)||
      envelope.issuedAtMs<=lastIssuedAtMs||envelope.issuedAtMs>now||
      typeof envelope.expiresAtMs!=="number"||!Number.isSafeInteger(envelope.expiresAtMs)||
      envelope.expiresAtMs<=now||envelope.expiresAtMs-envelope.issuedAtMs>MAX_LEASE_MS||
      (leaseRevision>0&&envelope.expiresAtMs<=leaseExpiry))return false;
    const pending=pendingLease,expires= envelope.expiresAtMs,issued=envelope.issuedAtMs,priorExpiry=leaseExpiry;
    processingLease=true;
    void (async()=>{
      try{
        const signal=AbortSignal.any([leaseAbort.signal,AbortSignal.timeout(Math.min(2000,Math.max(1,priorExpiry-Date.now())))]);
        const accepted=await context.onAuthenticatedLease({leaseRevision:pending.leaseRevision,leaseExpiresAtMs:expires},signal);
        if(accepted!==true||signal.aborted||!current()||pendingLease!==pending||Date.now()>=priorExpiry||Date.now()>=expires){stop();return;}
        // Publish receipt only after the same physical supervisor has accepted.
        leaseRevision=pending.leaseRevision;lastIssuedAtMs=issued;pendingLease=null;leaseExpiry=expires;armExpiry();
        socket.send(JSON.stringify({type:"native-provider-lease-confirmed",...pending,attemptId:attested.attemptId,
          browserEpoch:attested.browserEpoch,connectionGeneration:attested.connectionGeneration}));
        renewTimer=setTimeout(requestLease,Math.min(RENEW_MS,Math.max(1,leaseExpiry-Date.now()-1000)));
      }catch{stop();}
      finally{processingLease=false;}
    })();
    return true;
  }
  function scope(){
    return {leaseRevision,attemptId:attested.attemptId,browserEpoch:attested.browserEpoch,
      connectionGeneration:attested.connectionGeneration};
  }
  function sendViewer(raw:string):boolean{
    if(!current()||!published||leaseRevision===0||utf8ByteLength(raw)+socket.bufferedAmount>MAX_VIEW_BUFFER)return false;
    try{socket.send(raw,error=>{if(error)stop();});return true;}catch{stop();return false;}
  }
  function sendObservation(requestId:string,observed:NativeMemberObservation) {
    if(!current()||!leaseRevision)return false;
    socket.send(JSON.stringify({type:"native-member-observed",requestId,...scope(),member:observed.member}));
    if(observed.viewer)socket.send(JSON.stringify({type:"native-viewer-observed",requestId,...scope(),viewer:observed.viewer}));
    return current();
  }
  function handleMember(envelope:Record<string,unknown>){
    const type=envelope.type;
    const renew=type==="native-member-renew-request";
    if(!context.memberCommand||!exact(envelope,["type","authorizationId","leaseRevision","attemptId","browserEpoch",
        "connectionGeneration","member"])||typeof envelope.authorizationId!=="string"||!UUID.test(envelope.authorizationId)||
        envelope.attemptId!==attested.attemptId||envelope.browserEpoch!==attested.browserEpoch||
        envelope.connectionGeneration!==attested.connectionGeneration||!positive(envelope.leaseRevision))return false;
    // A stale or duplicate request cannot mutate the current revision or
    // interrupt a neighboring live member. It produces no success ACK.
    if(envelope.leaseRevision!==leaseRevision||memberCommands.has(envelope.authorizationId)||
        memberCommands.size>=MAX_SEEN||activeMemberCommands>=MAX_ACTIVE)return true;
    const raw=envelope.member,keys=["taskId","nativeTabId","origin","grantId","memberRevision","expiresAtMs"];
    if(!exact(raw,renew?[...keys,"previousExpiresAtMs"]:keys)||typeof raw.taskId!=="string"||!TASK.test(raw.taskId)||
        typeof raw.nativeTabId!=="string"||!/^personal:[1-9][0-9]{0,14}$/u.test(raw.nativeTabId)||
        !canonicalOrigin(raw.origin)||typeof raw.grantId!=="string"||!UUID.test(raw.grantId)||
        !positive(raw.memberRevision)||!positive(raw.expiresAtMs))return false;
    if(raw.expiresAtMs<=Date.now()||raw.expiresAtMs>leaseExpiry)return true;
    const member=Object.freeze({taskId:raw.taskId,nativeTabId:raw.nativeTabId,origin:raw.origin,grantId:raw.grantId,
      memberRevision:raw.memberRevision,expiresAtMs:raw.expiresAtMs});
    const previous=raw.previousExpiresAtMs;
    if(renew&&(!positive(previous)||previous>=member.expiresAtMs||member.memberRevision<2))return false;
    if(renew&&positive(previous)&&previous<=Date.now())return true;
    const authorizationId=envelope.authorizationId;
    const command:NativeMemberCommand=renew&&positive(previous)
      ? Object.freeze({type:"native-member-renew-request",authorizationId,member:Object.freeze({...member,previousExpiresAtMs:previous})})
      : Object.freeze({type:"native-member-retire",authorizationId,member});
    const ceiling=renew&&positive(previous)?previous:member.expiresAtMs;
    const signal=AbortSignal.any([context.lifetime,leaseAbort.signal,AbortSignal.timeout(Math.max(1,Math.min(5000,ceiling-Date.now())))]);
    const lease=leaseRevision;
    memberCommands.add(authorizationId);activeMemberCommands++;
    const invoke=context.memberCommand;
    void Promise.resolve().then(()=>invoke(command,signal)).then(result=>{
      if(!result)return;
      if(!current()||signal.aborted||leaseRevision!==lease){stop();return;}
      socket.send(JSON.stringify({type:renew?"native-member-renew-confirmed":"native-member-retire-confirmed",authorizationId,
        ...scope(),member:command.member}));
      if(result.viewer)socket.send(JSON.stringify({type:"native-viewer-observed",requestId:authorizationId,...scope(),viewer:result.viewer}));
    }).catch(stop).finally(()=>{activeMemberCommands--;});
    return true;
  }
  function sendResponse(requestId:string,status:number,body:string) {
    if (!current()) { stop(); return; }
    const message: EdgeHttpResponseMessage = {type:"http-response",protocolVersion:EDGE_PROTOCOL_VERSION,requestId,status,
      headers:{"content-type":"application/json"},body};
    try { socket.send(JSON.stringify(message)); } catch { stop(); }
  }
  function handle(raw:RawData,binary:boolean) {
    if (binary || !current()) { stop(); return; }
    try {
      const bytes = rawBuffer(raw);
      if (!bytes.byteLength || bytes.byteLength > MAX_FRAME_BYTES) { stop(); return; }
      const text = decoder.decode(bytes);
      const envelope: unknown = JSON.parse(text);
      if (JSON.stringify(envelope) !== text) { stop(); return; }
      if(envelope&&typeof envelope==="object"&&!Array.isArray(envelope)&&
          (envelope as Record<string,unknown>).type==="native-provider-lease"){
        if(!acceptLease(envelope as Record<string,unknown>))stop();return;
      }
      if(!published||leaseRevision===0){stop();return;}
      if(envelope&&typeof envelope==="object"&&!Array.isArray(envelope)){
        const row=envelope as Record<string,unknown>;
        if(row.type==="native-member-renew-request"||row.type==="native-member-retire"){
          if(!handleMember(row))stop();
          return;
        }
        if(typeof row.type==="string"&&!row.type.startsWith("http-")&&context.openViewer){
          viewer??=context.openViewer(sendViewer);
          if(viewer.receive(text))return;
        }
      }
      const message = parseEdgeToConnectorMessage(text);
      if (!message) { stop(); return; }
      if (message.type === "http-cancel" && exact(envelope,["type","protocolVersion","requestId","reason"])) {
        active.get(message.requestId)?.abort(message.reason);
        return;
      }
      if (message.type !== "http-request" ||
          !exact(envelope,["type","protocolVersion","requestId","method","path","headers","body","principal"]) ||
          envelope.method !== "POST" || message.method !== "POST" || message.path !== "/mcp" ||
          !/^[a-zA-Z0-9_-]{1,128}$/u.test(message.requestId) ||
          message.principal.userId !== attested.ownerUserId || message.principal.ownerScope !== "owner" ||
          message.principal.subject !== "user:" + attested.ownerUserId ||
          !message.principal.scopes.includes(context.requiredScope) ||
          utf8ByteLength(message.body) > MAX_EDGE_REQUEST_BODY_BYTES ||
          !isNativeBrowserProviderToolCall(message.body) || seen.has(message.requestId) || seen.size >= MAX_SEEN) {
        stop(); return;
      }
      const requestId = message.requestId;
      const rpcId = JSON.parse(message.body).id as unknown;
      seen.add(requestId);
      if (active.size >= MAX_ACTIVE) {
        sendResponse(requestId,503,JSON.stringify({jsonrpc:"2.0",id:rpcId,error:{code:-32000,message:"native_browser_busy"}}));
        return;
      }
      const abort = new AbortController();
      active.set(requestId,abort);
      const timer = setTimeout(()=>abort.abort("timeout"), EDGE_RELAY_TIMEOUT_MS);
      void (async()=>{
        try {
          const mcpSessionId = message.headers["mcp-session-id"];
          if (mcpSessionId !== undefined && (!/^[\x21-\x7e]{1,256}$/u.test(mcpSessionId))) { stop(); return; }
          const reply = await context.dispatch(message.body,message.principal,abort.signal,
            mcpSessionId === undefined ? {} : {mcpSessionId});
          if (!current()) { stop(); return; }
          if (abort.signal.aborted || active.get(requestId) !== abort) return;
          if (!Number.isSafeInteger(reply.status) || reply.status < 200 || reply.status >= 600 ||
              utf8ByteLength(reply.body) > MAX_EDGE_RESPONSE_BODY_BYTES || !validResponse(reply.body,rpcId)) {
            stop(); return;
          }
          if(reply.observed&&!sendObservation(requestId,reply.observed)){stop();return;}
          sendResponse(requestId,reply.status,reply.body);
        } catch {
          if (!current()) { stop(); return; }
          if (!abort.signal.aborted && active.get(requestId) === abort)
            sendResponse(requestId,502,JSON.stringify({jsonrpc:"2.0",id:rpcId,error:{code:-32000,message:"native_browser_unavailable"}}));
        } finally {
          clearTimeout(timer);
          if (active.get(requestId) === abort) active.delete(requestId);
        }
      })();
    } catch { stop(); }
  }
  socket.on("message",handle);
  socket.on("error",stop);
  socket.on("close",stop);
  context.lifetime.addEventListener("abort",stop,{once:true});
  if (!current()) { stop(); return null; }
  armExpiry();
  try{if(drainEarly&&!drainEarly(handle)){stop();return null;}}catch{stop();return null;}
  function publishReady(){
    if(published||!current()){stop();return false;}
    try{
      if(!context.isNativeReady()){stop();return false;}
      published=true;
      socket.send(JSON.stringify({type:"scope-ready",browserExecutor:"personal-v1",ownerUserId:attested.ownerUserId,
        registrationId:attested.registrationId,runtimeId:attested.runtimeId,attemptId:attested.attemptId,
        browserEpoch:attested.browserEpoch,connectionGeneration:attested.connectionGeneration,slotRevision:attested.slotRevision,
        catalogContractRevision:context.expected.catalogContractRevision}));
      requestLease();
      return current();
    }catch{stop();return false;}
  }
  return current()?Object.freeze({publishReady,retire:stop,isCurrent:current,expiresAtMs:()=>leaseExpiry}):null;
}
