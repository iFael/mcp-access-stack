import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { SourceControlExecutor, WorkspaceExecutor } from "@vs-code-gpt/shared";
import { createMcpServer } from "../../../src/mcp/server.js";
import { CentralMemoryStore } from "../../../src/memory/central-memory.js";

const repo="repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767";
const cleanup: Array<() => Promise<void>|void> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture(ownerScope?:string, available=true) {
  const root=mkdtempSync(path.join(os.tmpdir(),"memory-mcp-"));
  const releaseRoot=path.join(root,"releases");
  mkdirSync(releaseRoot);
  const store=CentralMemoryStore.open(path.join(root,"state","memory.sqlite"),releaseRoot);
  const server=createMcpServer({
    workspaceExecutor:{} as WorkspaceExecutor,
    sourceControlExecutor:{} as SourceControlExecutor,
    ...(available?{memoryStore:store}:{}),
    operationContextFactory:(_extra,_timeout) => ({
      context:{...(ownerScope===undefined?{}:{ownerScope})},release:()=>undefined,
    }),
  });
  const client=new Client({name:"memory-test",version:"1.0.0"},{capabilities:{}});
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport),client.connect(clientTransport)]);
  cleanup.push(async()=>{await client.close();await server.close();store.close();rmSync(root,{recursive:true,force:true});});
  return client;
}
const updateArgs={
  workspaceId:"mcp-access-stack",repositoryId:repo,
  operationId:"operation:one",recordId:"decision:one",expectedRevision:0,action:"create",
  kind:"decision",confidence:"user_reported",title:"Single authority",
  content:"Use one operational memory in Oracle",evidenceRefs:["user:confirmed"],
};
describe("public central-memory tools",()=>{
  it("reads and writes through the authenticated MCP tool context",async()=>{
    const client=await fixture("user:alice");
    const list=await client.listTools();
    expect(list.tools.map(tool=>tool.name)).toContain("memory_context");
    expect(list.tools.find(tool=>tool.name==="memory_update")?.description).toContain("Create and revise require recordId, expectedRevision, kind, confidence, title, content and evidenceRefs");
    expect(list.tools.map(tool=>tool.name)).toContain("memory_recovery_export");
    const recovery=await client.callTool({name:"memory_recovery_export",arguments:{
      workspaceId:"mcp-access-stack",repositoryId:repo,kind:"events",
    }});
    expect(recovery.isError).toBe(true);
    expect(recovery.content).toEqual(expect.arrayContaining([expect.objectContaining({
      text:"MEMORY_RECOVERY_EDGE_ONLY",
    })]));
    const created=await client.callTool({name:"memory_update",arguments:updateArgs});
    if(created.isError) throw new Error(JSON.stringify(created));
    expect(created.structuredContent).toMatchObject({record:{revision:1,kind:"decision"},replayed:false});
    const replay=await client.callTool({name:"memory_update",arguments:updateArgs});
    expect(replay.structuredContent).toMatchObject({record:{revision:1},replayed:true});
    const context=await client.callTool({
      name:"memory_context",arguments:{workspaceId:"mcp-access-stack",repositoryId:repo},
    });
    expect(context.structuredContent).toMatchObject({totalActive:1,records:[{title:"Single authority"}]});
    const history=await client.callTool({
      name:"memory_context",arguments:{workspaceId:"mcp-access-stack",repositoryId:repo,historyRecordId:"decision:one"},
    });
    expect(history.structuredContent).toMatchObject({history:[{revision:1}]});
  });

  it("advertises and executes opt-in candidate search through memory_context",async()=>{
    const client=await fixture("user:alice");
    const tools=await client.listTools();
    expect(tools.tools.find(tool=>tool.name==="memory_context")?.inputSchema.properties)
      .toHaveProperty("searchMode");
    const created=await client.callTool({name:"memory_update",arguments:{
      ...updateArgs,title:"Memória operacional Oracle",
    }});
    expect(created.isError).toBeFalsy();
    const params={workspaceId:"mcp-access-stack",repositoryId:repo,query:"oracle memoria"};
    const literal=await client.callTool({name:"memory_context",arguments:params});
    expect(literal.structuredContent).toMatchObject({records:[]});
    const candidates=await client.callTool({name:"memory_context",arguments:{
      ...params,searchMode:"similar",
    }});
    expect(candidates.isError).toBeFalsy();
    expect(candidates.structuredContent).toMatchObject({records:[{recordId:"decision:one",revision:1}]});
    const ambiguous=await client.callTool({name:"memory_context",arguments:{
      ...params,searchMode:"similar",historyRecordId:"decision:one",
    }});
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content).toEqual([{type:"text",text:"MEMORY_QUERY_INVALID"}]);
  });

  it("returns the exact duplicate's canonical ID and an explicit unchanged outcome",async()=>{
    const client=await fixture("user:alice");
    const created=await client.callTool({name:"memory_update",arguments:updateArgs});
    expect(created.isError).toBeFalsy();
    const duplicate=await client.callTool({name:"memory_update",arguments:{
      ...updateArgs,recordId:"decision:duplicate",operationId:"operation:duplicate",
    }});
    expect(duplicate.isError).toBe(true);
    expect(duplicate.content).toEqual([
      {type:"text",text:"MEMORY_DUPLICATE_RECORD"},
      {type:"text",text:"Existing record ID is decision:one."},
    ]);
    const unchanged=await client.callTool({name:"memory_update",arguments:{
      ...updateArgs,action:"revise",expectedRevision:1,operationId:"operation:unchanged",
    }});
    expect(unchanged.isError).toBe(true);
    expect(unchanged.content).toEqual([{type:"text",text:"MEMORY_UNCHANGED"}]);
    const state=await client.callTool({name:"memory_context",arguments:{
      workspaceId:"mcp-access-stack",repositoryId:repo,historyRecordId:"decision:one",
    }});
    expect(state.structuredContent).toMatchObject({totalActive:1,
      history:[{recordId:"decision:one",revision:1}]});
  });

  it("reports the actual UTF-8 content limit without exposing content or mutating memory",async()=>{
    const client=await fixture("user:alice");
    const rejected=await client.callTool({name:"memory_update",arguments:{
      ...updateArgs,content:"é".repeat(12_001),
    }});
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toEqual([
      {type:"text",text:"MEMORY_CONTENT_INVALID"},
      {type:"text",text:"Record content is 24002 UTF-8 bytes; maximum is 24000. No mutation was applied."},
    ]);
    const before=await client.callTool({name:"memory_context",arguments:{
      workspaceId:"mcp-access-stack",repositoryId:repo,
    }});
    expect(before.structuredContent).toMatchObject({totalActive:0,records:[]});
    const accepted=await client.callTool({name:"memory_update",arguments:{
      ...updateArgs,content:"é".repeat(12_000),
    }});
    expect(accepted.isError).toBeFalsy();
    expect(accepted.structuredContent).toMatchObject({record:{revision:1},replayed:false});
  });

  it("imports all twelve legacy sources through MCP exactly once",async()=>{
    const client=await fixture("user:alice");
    const docs=(["oracle","windows"] as const).flatMap(surface=>
      ["CURRENT_TASK.md","DECISIONS.md","HANDOFF.md","KNOWN_ISSUES.md",
       "NEXT_STEPS.md","PROJECT_CONTEXT.md"].map(filename=>{
        const content=surface+":"+filename+"\nlegacy source preserved\n";
        return {surface,filename,content,contentSha256:
          createHash("sha256").update(content).digest("hex")};
      }));
    const args={workspaceId:"mcp-access-stack",repositoryId:repo,
      operationId:"operation:legacy:1",action:"import_legacy",documents:docs};
    const first=await client.callTool({name:"memory_update",arguments:args});
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent).toMatchObject({filesImported:12,replayed:false});
    const replay=await client.callTool({name:"memory_update",arguments:args});
    expect(replay.structuredContent).toMatchObject({filesImported:12,replayed:true});
    const invalid=await client.callTool({name:"memory_update",arguments:{
      ...args,recordId:"fake-record",
    }});
    expect(invalid.isError).toBe(true);
    const context=await client.callTool({
      name:"memory_context",arguments:{workspaceId:"mcp-access-stack",repositoryId:repo},
    });
    expect(context.structuredContent).toMatchObject({totalActive:0,records:[]});
    expect(context.structuredContent).toMatchObject({legacyStatus:"imported"});
    const activate={workspaceId:"mcp-access-stack",repositoryId:repo,
      operationId:"operation:activation:1",action:"activate_legacy",
      importHash:(first.structuredContent as {importHash:string}).importHash,
      archiveDigest:"a".repeat(64)};
    const early=await client.callTool({name:"memory_update",arguments:activate});
    expect(early.isError).toBe(true);
    expect(early.content).toEqual(expect.arrayContaining([expect.objectContaining({
      text:"MEMORY_ACTIVATION_CURATED_DECISION_REQUIRED",
    })]));
    const decision=await client.callTool({name:"memory_update",arguments:updateArgs});
    expect(decision.isError).toBeFalsy();
    const kinds=["decision","context","task"] as const;
    for(const [index,kind] of kinds.entries()){
      const result=await client.callTool({name:"memory_update",arguments:{
        workspaceId:"mcp-access-stack",repositoryId:repo,
        action:"create",expectedRevision:0,
        operationId:"operation:curated:"+index,
        recordId:"record:curated:"+index,
        kind,confidence:"user_reported",title:"Curated "+kind,
        content:"Verified against original source hashes",
        evidenceRefs:docs.slice(index*4,index*4+4).map(doc=>
          "legacy:"+doc.surface+":"+doc.filename+":"+doc.contentSha256),
      }});
      expect(result.isError).toBeFalsy();
    }
    const activated=await client.callTool({name:"memory_update",arguments:activate});
    expect(activated.structuredContent).toMatchObject({replayed:false,
      archiveDigest:"a".repeat(64)});
    const replayActivation=await client.callTool({name:"memory_update",arguments:activate});
    expect(replayActivation.structuredContent).toMatchObject({replayed:true});
    const live=await client.callTool({name:"memory_context",arguments:{
      workspaceId:"mcp-access-stack",repositoryId:repo,
    }});
    expect(live.structuredContent).toMatchObject({legacyStatus:"active"});

    const found=await client.callTool({name:"memory_context",arguments:{
      workspaceId:"mcp-access-stack",repositoryId:repo,query:"legacy source preserved",
    }});
    const matches=(found.structuredContent as {archiveMatches:Array<{surface:string;filename:string}>})
      .archiveMatches;
    expect(matches).toHaveLength(12);
    expect(matches).toEqual(expect.arrayContaining([
      expect.objectContaining({surface:"oracle",filename:"DECISIONS.md"}),
      expect.objectContaining({surface:"windows",filename:"DECISIONS.md"}),
    ]));
    const excerpt=await client.callTool({
      name:"memory_context",arguments:{workspaceId:"mcp-access-stack",repositoryId:repo,
        legacySource:{surface:"oracle",filename:"DECISIONS.md",offset:7,maxChars:15}},
    });
    expect(excerpt.isError).toBeFalsy();
    expect(excerpt.structuredContent).toMatchObject({legacyExcerpt:{
      offset:7,totalChars:docs.find(x=>x.surface==="oracle"&&x.filename==="DECISIONS.md")!.content.length,
      truncated:true,sourceSha256:docs.find(x=>x.surface==="oracle"&&x.filename==="DECISIONS.md")!.contentSha256,
    }});
    const expected=docs.find(x=>x.surface==="oracle"&&x.filename==="DECISIONS.md")!.content;
    expect((excerpt.structuredContent as {legacyExcerpt:{text:string}}).legacyExcerpt.text)
      .toBe(expected.slice(7,22));
  });
  it("fails closed without trusted identity or without Oracle memory",async()=>{
    for(const [user,available] of [[undefined,true],["user:alice",false]] as const){
      const client=await fixture(user,available);
      const result=await client.callTool({name:"memory_update",arguments:updateArgs});
      expect(result.isError).toBe(true);
      expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({
        text: available?"MEMORY_IDENTITY_REQUIRED":"MEMORY_UNAVAILABLE",
      })]));
    }
  });
  it("keeps the catalog unchanged and rejects reads and writes without the authority",async()=>{
    const live=await fixture("user:alice");
    const handover=await fixture("user:alice",false);
    expect((await handover.listTools()).tools).toEqual((await live.listTools()).tools);
    const read=await handover.callTool({name:"memory_context",arguments:{
      workspaceId:"mcp-access-stack",repositoryId:repo,
    }});
    const write=await handover.callTool({name:"memory_update",arguments:updateArgs});
    for(const result of [read,write]){
      expect(result.isError).toBe(true);
      expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({text:"MEMORY_UNAVAILABLE"})]));
      expect(result.structuredContent).toBeUndefined();
    }
  });
  it("cannot select another runtime through the tool arguments",async()=>{
    const client=await fixture("user:alice");
    const result=await client.callTool({name:"memory_context",arguments:{
      workspaceId:"recontei-app",repositoryId:repo,
    }});
    expect(result.isError).toBe(true);
  });
});
