
import assert from "node:assert/strict";
import vm from "node:vm";
import { it } from "@jest/globals";
import { createNativeCloudViewerAdapter } from "../../../src/browser/native-cloud-viewer-adapter.js";
import { encodeBrowserOnlyFrameWire, type BrowserOnlyInheritedGrant } from "@vs-code-gpt/shared";
import { parseBrowserOnlyDesktopEvent } from "@vs-code-gpt/shared/browser-only-desktop-input";
import { cloudViewerJpegSize, stampCloudViewerJpeg } from "../../../src/companion/personal-browser-cloud-policy.js";
import { buildPersonalBrowserExtensionAssets } from "../../../src/companion/personal-browser-extension-assets.js";
it("binds native viewer alias, denies stale epoch, separates watch from PoP, and prevents replay",async()=>{
const uuid=(n:number)=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const now=Date.now(),life=new AbortController(),end=new AbortController();
const a={ownerUserId:"rafael",ownerScope:"user:rafael",registrationId:"registration",runtimeId:"rt_"+uuid(1),browserEpoch:uuid(2),
attemptId:"bca_"+uuid(3),connectionGeneration:4,slotRevision:5,sessionId:uuid(6),policyRevision:7,leaseExpiresAtMs:now+60000,viewerProfileId:"profile",keyFingerprint:"f".repeat(64)};
const selection={ownerScope:a.ownerScope,taskId:"task-"+uuid(7),nativeTabId:"personal:123",viewerTabId:uuid(8),originSha256:"e".repeat(64),selectionRevision:9,memberRevision:1,generation:1,expiresAtMs:now+45000,ended:end.signal};
let frames=0,desktop=0,closed=0,desktopProof=false,watchProof=true;const pc=new AbortController();let lease={leaseRevision:1,leaseExpiresAtMs:now+60000};
const bridge:Parameters<typeof createNativeCloudViewerAdapter>[0]={isCloudReady:()=>true,readCloudViewerSelection:(i)=>i.ownerScope===selection.ownerScope&&i.taskId===selection.taskId&&(i.nativeTabId===selection.nativeTabId||i.viewerTabId===selection.viewerTabId)?selection:null,
captureCloudViewerJpeg:async(s,_sig,current)=>{assert.equal(s,selection);assert.equal(current(),true);frames++;return Uint8Array.of(255,216,255,217)},
createCloudDesktopControl:(s,_sig,current)=>{assert.equal(s,selection);desktop++;return {dispatch:async()=>current()?"applied":"refused",close(){closed++}}}};
const v=createNativeCloudViewerAdapter(bridge,{anchor:a,lifetime:life.signal,current:()=>true,currentLease:()=>lease,frameAllowed:()=>watchProof,desktopAllowed:()=>desktopProof,desktopAuthority:()=>desktopProof?{lifetime:pc.signal,current:()=>desktopProof&&!pc.signal.aborted}:null});
const receipt=v.readReceipt(selection.taskId,selection.nativeTabId);
assert.ok(receipt);
assert.equal(receipt.tabId,selection.viewerTabId);assert.equal(receipt.operationId,selection.viewerTabId);assert.ok(!("nativeTabId" in receipt));
const grant:BrowserOnlyInheritedGrant={purpose:"view-frame",grantId:uuid(10),sessionRef:"viewer-session",ownerUserId:a.ownerUserId,registrationId:a.registrationId,slotId:"auxiliary",slotRevision:a.slotRevision,runtimeId:a.runtimeId,browserEpoch:a.browserEpoch,taskId:selection.taskId,tabId:selection.viewerTabId,selectionRevision:selection.selectionRevision,connectionGeneration:a.connectionGeneration,attemptId:a.attemptId,expiresAtMs:now+20000,leaseExpiresAtMs:selection.expiresAtMs};
const frameWire=(g:BrowserOnlyInheritedGrant)=>encodeBrowserOnlyFrameWire({type:"frame",version:1,requestId:uuid(11),grant:g});
assert.equal(await v.readFrame(frameWire({...grant,browserEpoch:uuid(99)}),life.signal),null);
assert.ok(await v.readFrame(frameWire(grant),life.signal));assert.equal(frames,1);
watchProof=false;assert.equal(await v.readFrame(frameWire(grant),life.signal),null);assert.equal(desktop,0);
const {viewerProfileId,keyFingerprint,memberRevision,...binding}=receipt;
assert.equal(memberRevision,1);
const command={version:1,type:"desktop-input",requestId:uuid(12),desktopId:uuid(13),sequence:1,expiresAtMs:Date.now()+900,binding,event:{kind:"key",key:"ArrowDown",frameDigest:"a".repeat(64)}};
assert.equal(await v.desktopInput(JSON.stringify(command),life.signal),"refused");
desktopProof=true;
assert.equal(await v.desktopInput(JSON.stringify(command),life.signal),"refused");
assert.equal(v.openDesktop(binding,command.desktopId,Date.now()+10000,{lifetime:pc.signal,current:()=>desktopProof&&!pc.signal.aborted}),true);
assert.equal(desktop,1);
assert.equal(await v.desktopInput(JSON.stringify({...command,event:{kind:"key",key:"ArrowDown"}}),life.signal),"refused");
assert.equal(await v.desktopInput(JSON.stringify(command),life.signal),"applied");
assert.equal(desktop,1);assert.equal(closed,0);
const next={...command,requestId:uuid(14),sequence:2,expiresAtMs:Date.now()+900,event:{kind:"key",key:"ArrowDown",frameDigest:"b".repeat(64)}};
assert.equal(await v.desktopInput(JSON.stringify(next),life.signal),"applied");assert.equal(desktop,1);assert.equal(closed,0);
lease={leaseRevision:2,leaseExpiresAtMs:now+120000};assert.equal(v.readReceipt(selection.taskId,selection.nativeTabId)?.leaseExpiresAtMs,selection.expiresAtMs);
assert.equal(await v.desktopInput(JSON.stringify(command),life.signal),"refused");
assert.equal(desktop,1);assert.equal(closed,1);
end.abort();
assert.equal(v.readReceipt(selection.taskId,selection.nativeTabId),null);
});

it("validates bounded JPEG dimensions before desktop coordinates",()=>{
const jpeg=Uint8Array.from([255,216,255,192,0,8,8,0,64,0,128,1,255,217]);
assert.deepEqual(cloudViewerJpegSize(jpeg),{width:128,height:64});
assert.equal(cloudViewerJpegSize(jpeg.slice(0,10)),null);
assert.equal(cloudViewerJpegSize(Uint8Array.from([255,216,255,192,0,8,8,0,0,0,128,1,255,217])),null);
});
it("checks actual native top and subframe documents and protects credential surfaces",async()=>{
  const worker=buildPersonalBrowserExtensionAssets("test",3361,[],"test-key","a".repeat(32)).serviceWorker;
  const fn=worker.slice(worker.indexOf("const cloudViewerDocuments=new Map();"),worker.indexOf("async function screenshot("));
  const member={origin:"https://example.com"};
  let before={documentId:"doc1",url:"https://example.com/a",frameId:0},after=before,visibleSafe=true;
  let reads=0,extra:Array<typeof before>=[];
  const context=vm.createContext({CLOUD_MODE:true,cloudLive:()=>member,
    cloudPublicOrigin:(input:string)=>new URL(input).origin,Number,Date,Map,coded:(code:string,message:string)=>new Error(code+":"+message),
    chrome:{tabs:{async get(){return {url:before.url,groupId:10}}},
      webNavigation:{async getFrame(){return reads++%2===0?before:after},async getAllFrames(){return [before,...extra]}},
      scripting:{async executeScript(){return [before,...extra].map(f=>({frameId:f.frameId,documentId:f.documentId,result:visibleSafe}))}}}});
  vm.runInContext(fn+";globalThis.witness=cloudViewerWitness;globalThis.assertFrame=assertCloudDisplayedFrame;globalThis.documents=cloudViewerDocuments;",context);
  const witness=await context.witness(11);assert.ok(witness);
  const digest="a".repeat(64);context.documents.set(digest,{witness,at:Date.now()});
  const input={__cloudViewerFrameDigest:digest,__cloudViewerEventId:"event1"};
  await context.assertFrame(input,11);
  await assert.rejects(()=>context.assertFrame({...input,__cloudViewerEventId:"event2"},11));
  after={documentId:"doc2",url:before.url,frameId:0};
  assert.equal(await context.witness(11),null);
  await assert.rejects(()=>context.assertFrame(input,11));
  after=before;visibleSafe=false;
  assert.equal(await context.witness(11),null);
  visibleSafe=true;extra=[{frameId:1,documentId:"sub",url:"https://foreign.example/a"}];
  assert.equal(await context.witness(11),null);
});

it("stamps unique nonsecret JPEG nonce and hashes the exact preserved image",async()=>{
const jpeg=Uint8Array.from([255,216,255,192,0,8,8,0,64,0,128,1,255,217]);
const a=await stampCloudViewerJpeg(btoa(String.fromCharCode(...jpeg)));
const b=await stampCloudViewerJpeg(btoa(String.fromCharCode(...jpeg)));
assert.ok(a&&b);assert.notEqual(a.digest,b.digest);
const bytes=Uint8Array.from(atob(a.data),c=>c.charCodeAt(0));
assert.deepEqual(Array.from(bytes.subarray(0,6)),[255,216,255,254,0,38]);
assert.deepEqual(Array.from(bytes.subarray(42)),Array.from(jpeg.subarray(2)));
assert.deepEqual(cloudViewerJpegSize(bytes),{width:128,height:64});
assert.equal(a.digest,Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),n=>n.toString(16).padStart(2,"0")).join(""));
assert.equal(await stampCloudViewerJpeg("not-jpeg"),null);
});
it("preserves legacy desktop event shape and rejects malformed frame digests",()=>{
  const old={kind:"key",key:"ArrowDown"};
  assert.deepEqual(parseBrowserOnlyDesktopEvent(old),old);
  const event={...old,frameDigest:"a".repeat(64)};
  assert.deepEqual(parseBrowserOnlyDesktopEvent(event),event);
  assert.equal(parseBrowserOnlyDesktopEvent({...event,frameDigest:"bad"}),null);
  assert.equal(parseBrowserOnlyDesktopEvent({...event,frameDigest:null}),null);
});
