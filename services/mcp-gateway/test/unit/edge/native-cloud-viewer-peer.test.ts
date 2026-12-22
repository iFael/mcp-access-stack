import assert from "node:assert/strict";
import {it} from "@jest/globals";
import {createNativeCloudViewerPeer} from "../../../src/edge/native-cloud-viewer-peer.js";
import {encodeBrowserOnlyFrameWire} from "@vs-code-gpt/shared";
import type {NativeCloudViewerPeerPorts} from "../../../src/edge/native-cloud-viewer-peer.js";

it("requires explicit authenticated desktop open; fences replay, retirement and handset frames",async()=>{
 const life=new AbortController(),pc=new AbortController(),control=new AbortController();
 const uuid=(n:number)=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
 const binding={ownerUserId:"owner",registrationId:"registration",runtimeId:"rt_"+uuid(1),browserEpoch:uuid(2),operationId:uuid(3),
 attemptId:"bca_"+uuid(4),sessionId:uuid(5),taskId:"task-"+uuid(6),slotRevision:1,connectionGeneration:1,policyRevision:1,
 originSha256:"e".repeat(64),siteId:"public-example",tabId:uuid(3),selectionRevision:1,leaseExpiresAtMs:Date.now()+50000};
 let writes=0,opens=0,retires=0,frames=0,authority=false;
 const replies:string[]=[];
 const adapter={readReceipt:()=>null,observePhase:async()=>null,readFrame:async()=>{frames++;return null;},
  openDesktop:()=>{opens++;return true;},desktopInput:async()=>{writes++;return "applied" as const;},
  retireDesktop:()=>{retires++;},closeDesktop:()=>{}} satisfies NativeCloudViewerPeerPorts["adapter"];
 const peer=createNativeCloudViewerPeer({adapter,lifetime:life.signal,current:()=>true,
 send:(s)=>{replies.push(s);return true;},
 desktopOpenAuthority:()=>authority?{lifetime:pc.signal,current:()=>!pc.signal.aborted}:null});
 assert.ok(peer);
 const input={type:"desktop-input",version:1,requestId:uuid(7),desktopId:uuid(8),sequence:1,
 expiresAtMs:Date.now()+900,binding,event:{kind:"key",key:"ArrowDown",frameDigest:"a".repeat(64)}};
 assert.equal(peer.receive(JSON.stringify(input)),true);assert.equal(writes,0);
 const open={type:"native-desktop-control-open",desktopId:uuid(8),binding,expiresAtMs:Date.now()+5000};
 peer.receive(JSON.stringify(open));assert.equal(JSON.parse(replies.at(-1)!).approved,false);
 authority=true;peer.receive(JSON.stringify(open));assert.equal(opens,0);
 const chosen={...open,desktopId:uuid(9)};peer.receive(JSON.stringify(chosen));assert.equal(opens,1);
 const action={...input,desktopId:chosen.desktopId,expiresAtMs:Date.now()+900};
 peer.receive(JSON.stringify(action));await new Promise(resolve=>setImmediate(resolve));assert.equal(writes,1);
 pc.abort();assert.equal(retires,1);
 peer.receive(JSON.stringify({...action,requestId:uuid(10),sequence:2}));assert.equal(writes,1);
 const grant={purpose:"view-frame" as const,grantId:uuid(11),sessionRef:"viewer",ownerUserId:binding.ownerUserId,
 registrationId:binding.registrationId,slotId:"auxiliary" as const,slotRevision:1,runtimeId:binding.runtimeId,browserEpoch:binding.browserEpoch,
 taskId:binding.taskId,tabId:binding.tabId,selectionRevision:1,connectionGeneration:1,attemptId:binding.attemptId,
 expiresAtMs:Date.now()+20000,leaseExpiresAtMs:binding.leaseExpiresAtMs};
 peer.receive(encodeBrowserOnlyFrameWire({type:"frame",version:1,requestId:uuid(12),grant}));
 await new Promise(resolve=>setImmediate(resolve));assert.equal(frames,1);assert.equal(opens,1);
 life.abort();peer.receive(JSON.stringify(action));assert.equal(writes,1);control.abort();
});
