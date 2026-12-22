import assert from "node:assert/strict";
import { test } from "@jest/globals";
import type { BrowserExecutor, OperationContext } from "@vs-code-gpt/shared";
import { createNativeBrowserProviderDispatch } from "../../../src/edge/native-browser-provider-dispatch.js";

const owner="usr_00112233-4455-4677-8899-aabbccddeeff";
const principal={userId:owner,subject:"user:"+owner,ownerScope:"owner",scopes:["workspaces:read"]};
const call=(name:string)=>JSON.stringify({jsonrpc:"2.0",id:"req",method:"tools/call",params:{name,arguments:{}}});
test("native SDK dispatch returns original browser result scoped to verified owner",async()=>{
  let ctx:OperationContext|undefined;
  const browser={tabs:async (_:unknown,context:OperationContext)=>{ctx=context;return {tabs:[]};}} as unknown as BrowserExecutor;
  const lifetime=new AbortController();
  const dispatch=createNativeBrowserProviderDispatch({browser,ownerUserId:owner,requiredScope:"workspaces:read",
    lifetime:lifetime.signal,isCurrent:()=>true});
  const result=await dispatch(call("browser_tabs"),principal,new AbortController().signal);
  assert.equal(result.status,200);
  const rpc=JSON.parse(result.body);
  assert.equal(rpc.id,"req");
  assert.deepEqual(rpc.result.structuredContent,{tabs:[]});
  assert.equal(ctx?.ownerScope,"user:"+owner);
  await assert.rejects(dispatch(call("browser_tabs"),{...principal,subject:"user:other"},new AbortController().signal));
  await assert.rejects(dispatch(call("browser_upload"),principal,new AbortController().signal));
});
test("native SDK request cancellation aborts BrowserExecutor context",async()=>{
  let started!:()=>void;
  const ready=new Promise<void>(resolve=>{started=resolve;});
  let context:OperationContext|undefined;
  const browser={tabs:async (_:unknown,ctx:OperationContext)=>{
    context=ctx;started();
    await new Promise<void>(resolve=>ctx.signal?.addEventListener("abort",()=>resolve(),{once:true}));
    return {tabs:[]};
  }} as unknown as BrowserExecutor;
  const lifetime=new AbortController(), request=new AbortController();
  const dispatch=createNativeBrowserProviderDispatch({browser,ownerUserId:owner,requiredScope:"workspaces:read",
    lifetime:lifetime.signal,isCurrent:()=>true});
  const action=dispatch(call("browser_tabs"),principal,request.signal);
  await ready;
  request.abort();
  await assert.rejects(action);
  assert.equal(context?.signal?.aborted,true);
});
