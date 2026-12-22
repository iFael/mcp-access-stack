import assert from "node:assert/strict";
import { test } from "@jest/globals";
import type { BrowserOnlyAttachmentReceipt } from "../../../src/edge/browser-only-bootstrap.js";
import { createProtectedNativeBrowserControl, type NativeMember } from "../../../src/browser/vm2-native-browser-control.js";
import type { ProtectedNativeBrowser } from "../../../src/browser/vm2-native-browser-bootstrap.js";
import type { NativeCloudMemberRenewal } from "../../../src/companion/personal-browser-bridge.js";
import { createHash } from "node:crypto";

const uuid=(n:number)=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
test("native member proof is same tab+session, renewal keeps identity, expiry requires physical authority",async()=>{
  const lifetime=new AbortController();
  let ended=new AbortController(),memberExpires=Date.now()+20000,physical=true;
  let member:NativeMember={taskId:"task-session-"+"a".repeat(64),nativeTabId:"personal:71",origin:"https://example.org",
    grantId:uuid(1),memberRevision:1,expiresAtMs:memberExpires};
  const receipt={ownerUserId:"usr_"+uuid(2),registrationId:"brg_"+uuid(3),runtimeId:"rt_"+uuid(4),
    browserEpoch:uuid(5),attemptId:uuid(6),connectionGeneration:1,slotRevision:1,keyFingerprint:"b".repeat(64),
    audience:"https://edge.example",keyVersion:1,leaseCeilingAtMs:Date.now()+20000} satisfies BrowserOnlyAttachmentReceipt;
  const bridge={
    isCloudReady:()=>true,
    readCloudMemberObservation:(query:{taskId:string;nativeTabId:string})=>
      query.taskId===member.taskId&&query.nativeTabId===member.nativeTabId?member:null,
    readCloudViewerSelection:(query:{ownerScope:string;taskId:string;nativeTabId?:string})=>
      query.taskId!==member.taskId||query.nativeTabId!==member.nativeTabId?null:
      {ownerScope:"user:"+receipt.ownerUserId,taskId:member.taskId,nativeTabId:member.nativeTabId,viewerTabId:member.grantId,
        originSha256:createHash("sha256").update(member.origin).digest("hex"),
        selectionRevision:member.memberRevision,memberRevision:member.memberRevision,generation:1,expiresAtMs:member.expiresAtMs,ended:ended.signal},
    captureCloudViewerJpeg:async()=>null, createCloudDesktopControl:()=>null,
    async renewCloudMember(proof:NativeCloudMemberRenewal){
      assert.equal(control.verifyMemberRenewal(proof),true);
      assert.equal(proof.signal.aborted,false);
      assert.equal(proof.isCurrent(),true);
      ended.abort();ended=new AbortController();
      member={...member,memberRevision:proof.memberRevision,expiresAtMs:proof.expiresAtMs};
      return true;
    },
    async retireCloudMemberAuthority(){ended.abort();return true;},
  };
  const provider={bridge,currentLease:()=>physical?{leaseRevision:1,leaseExpiresAtMs:memberExpires+30000}:null} as unknown as ProtectedNativeBrowser;
  const control=createProtectedNativeBrowserControl({receipt,viewerPolicyRevision:11,provider:()=>provider,current:()=>true,lifetime:lifetime.signal});
  const body=(url:string)=>JSON.stringify({jsonrpc:"2.0",id:8,method:"tools/call",params:{name:"browser_open",arguments:{url}}});
  const result=JSON.stringify({jsonrpc:"2.0",id:8,result:{structuredContent:{tab:{taskId:member.taskId,tabId:member.nativeTabId}}}});
  assert.equal(control.observe(body("https://other.example"),result,"owner-canonical"),null);
  const observed=control.observe(body(member.origin),result,"owner-canonical");
  assert.equal(observed?.member.grantId,member.grantId);
  assert.equal(observed?.viewer?.policyRevision,11);
  assert.equal(control.observe(body(member.origin),result,"unrelated-session"),null);
  const command={type:"native-member-renew-request" as const,authorizationId:uuid(7),
    member:{...member,memberRevision:2,previousExpiresAtMs:memberExpires,expiresAtMs:memberExpires+10000}};
  const renewal=await control.command(command,lifetime.signal);
  assert.equal(renewal?.viewer?.tabId,observed?.viewer?.tabId);
  assert.equal(renewal?.viewer?.sessionId,observed?.viewer?.sessionId);
  assert.equal(renewal?.viewer?.selectionRevision,2);
  assert.equal(await control.command(command,lifetime.signal),null);
  physical=false;
  assert.equal(await control.command({type:"native-member-retire",authorizationId:uuid(8),member},lifetime.signal),null);
  lifetime.abort();
});
