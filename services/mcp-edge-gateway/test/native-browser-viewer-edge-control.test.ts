import { expect, it } from "@jest/globals";
import { BrowserOnlyDesktopControl, type DesktopControlSnapshot } from "../src/control-plane/browser-only-desktop-control.js";
import type { AdminStorage } from "../src/control-plane/device-admin-dashboard.js";
import { readBrowserOnlyInheritedGrant } from "../../../packages/mcp-core/src/browser-only-inherited-authority.js";
import { readBrowserOnlyPassiveTabsBinding } from "../../../packages/mcp-core/src/browser-only-tabs-ipc.js";
import { parseBrowserOnlyDesktopBinding } from "../../../packages/mcp-core/src/browser-only-desktop-input.js";

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2,"0")).join("");

it("native viewer rechecks real PoP after the physical control ACK, rotates expiry without re-pairing, then revokes exact control", async () => {
  const origin = "https://edge.example", id = crypto.randomUUID(), now = Date.now();
  const values = new Map<string,unknown>();
  const tx: AdminStorage = {
    get: async <T>(key:string) => values.get(key) as T|undefined,
    put: async <T>(key:string,value:T) => {values.set(key,structuredClone(value));},
    delete: async (key:string) => values.delete(key),
  };
  let queue = Promise.resolve<unknown>(null);
  const serialize = <T>(work:()=>Promise<T>) => {
    const out = queue.then(work); queue = out.catch(()=>null); return out;
  };
  let anchor = {origin,ownerUserId:"owner-a",credentialVersion:"cv1",clientId:"client-a",registrationId:"reg-a",
    runtimeId:"rt_"+id,slotRevision:1,serverKeyFingerprint:"a".repeat(64),sitePolicyRevision:1,
    expiresAtMs:now+30000,nativeProvider:true as const};
  const scope = ():DesktopControlSnapshot => ({...anchor,operationId:id,attemptId:"bca_"+id,browserEpoch:id,
    connectionGeneration:1,sessionId:id,taskId:"task-session-"+"b".repeat(64),tabId:id,selectionRevision:1,
    siteId:"public-"+"c".repeat(56),originSha256:"c".repeat(64),leaseExpiresAtMs:now+20000});
  type Opening={connection:object;ack:ReturnType<typeof Promise.withResolvers<boolean>>};
  let opened=Promise.withResolvers<Opening>();
  const retired:object[]=[];
  const control=new BrowserOnlyDesktopControl({
    origin,enabled:()=>true,runSerialized:serialize,transact:async work=>work(tx),
    readExplicitOwnerSession:async()=>({...anchor,sessionId:"setup",setupSessionExpiresAtMs:now+60000}),
    readRevocationOwnerSession:async()=>({...anchor,sessionId:"setup",setupSessionExpiresAtMs:now+60000}),
    confirmOwnerPassword:async(_tx,_actor,password)=>password==="test-only-owner-password",
    readCurrentControlScope:async()=>scope(),readInputAdmission:async()=>true,selectViewerAfterProof:()=>true,
    openNativeControl(connection){
      const ack=Promise.withResolvers<boolean>(); opened.resolve({connection,ack});return ack.promise;
    },
    retireNativeControl(connection){retired.push(connection);},
  });
  const keys=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},false,["sign","verify"]);
  expect(keys.privateKey.extractable).toBe(false);
  const publicKey=hex(await crypto.subtle.exportKey("raw",keys.publicKey));
  const sign=async(statement:string)=>hex(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},
    keys.privateKey,new TextEncoder().encode(statement)));
  const setup=new Request(origin+"/setup/vm2/desktop",{method:"POST",headers:{origin,"sec-fetch-site":"same-origin"}});
  const ws=new Request(origin+"/viewer/runtime/fixture/desktop",{headers:{origin,upgrade:"websocket"}});
  const pair=await control.beginPairing(setup,publicKey);
  expect(pair).not.toBeNull();
  expect(await control.confirmPairing(setup,pair!.id,await sign(pair!.statement),"approve-this-desktop","test-only-owner-password")).toBe(true);

  // The independently pinned native owner's authorization may refresh its
  // expiry without changing the durable approved desktop key.
  anchor={...anchor,expiresAtMs:anchor.expiresAtMs+1000};
  const begin=async(connection:object)=>{
    opened=Promise.withResolvers<Opening>();
    const challenge=await control.beginControl(ws,connection);
    expect(challenge).not.toBeNull();
    const pending=control.confirmControl(connection,challenge!.id,await sign(challenge!.statement));
    const open=await opened.promise;
    expect(open.connection).toBe(connection);
    return {pending,ack:open.ack};
  };
  const first={};
  let confirmation=await begin(first);
  expect(control.controlFrameDigestRequired(first)).toBeNull();
  // Pending transport cannot authorize input, even from the same PoP socket.
  expect(await control.dispatchControl(first,()=>{throw new Error("input before ACK");})).toBe(false);
  confirmation.ack.resolve(true);
  expect(await confirmation.pending).toBe(false);
  expect(retired).toEqual([first]);

  const second={};
  confirmation=await begin(second);
  confirmation.ack.resolve(true);
  expect(await confirmation.pending).toBe(true);
  expect(control.controlFrameDigestRequired(second)).toBe(true);
  expect(await control.dispatchControl(second,()=>true)).toBe(true);
  expect(await control.dispatchControl(first,()=>{throw new Error("stale peer");})).toBe(false);
  expect(await control.revoke(setup,pair!.nextRevision,"revoke-this-desktop","test-only-owner-password")).toBe(true);
  expect(retired).toEqual([first,second]);
  expect(control.controlFrameDigestRequired(second)).toBeNull();
  expect(await control.dispatchControl(second,()=>{throw new Error("revoked peer");})).toBe(false);
});

it("the existing phase, frame and desktop contracts accept exact native session task IDs but reject extra suffixes",()=>{
  const id=crypto.randomUUID(),now=Date.now(), task="task-session-"+"f".repeat(64);
  const common={ownerUserId:"owner",registrationId:"reg",runtimeId:"rt_"+id,browserEpoch:id,operationId:id,
    attemptId:"bca_"+id,sessionId:id,taskId:task,slotRevision:1,connectionGeneration:1,policyRevision:1,leaseExpiresAtMs:now+30000};
  const grant={purpose:"view-frame",grantId:id,sessionRef:"viewer",ownerUserId:common.ownerUserId,
    registrationId:common.registrationId,slotId:"auxiliary",slotRevision:1,runtimeId:common.runtimeId,browserEpoch:id,
    taskId:task,tabId:id,selectionRevision:1,connectionGeneration:1,attemptId:common.attemptId,
    expiresAtMs:now+1000,leaseExpiresAtMs:common.leaseExpiresAtMs};
  const desktop={...common,originSha256:"a".repeat(64),siteId:"public-"+"a".repeat(56),tabId:id,selectionRevision:1};
  for(const taskId of [task,"task-"+id]){
    expect(readBrowserOnlyInheritedGrant({...grant,taskId},now)).not.toBeNull();
    expect(readBrowserOnlyPassiveTabsBinding({...common,taskId},now)).not.toBeNull();
    expect(parseBrowserOnlyDesktopBinding({...desktop,taskId})).not.toBeNull();
  }
  for(const suffix of ["!","0","x"," ","\\","\n"]){
    const taskId=task+suffix;
    expect(readBrowserOnlyInheritedGrant({...grant,taskId},now)).toBeNull();
    expect(readBrowserOnlyPassiveTabsBinding({...common,taskId},now)).toBeNull();
    expect(parseBrowserOnlyDesktopBinding({...desktop,taskId})).toBeNull();
  }
});
