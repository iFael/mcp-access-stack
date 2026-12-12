import {describe,expect,it} from "@jest/globals";
import {appendMemoryContextText,findMemoryRepositoryId,memoryContextMessage,governanceBriefing,repositoryGovernanceBriefing,WorkspaceMemoryReads,supportsRepositoryGovernance}
  from "../src/control-plane/central-memory-context.js";

import {EXPECTED_MCP_CONTRACT_REVISION,prepareMcpContractRolloutState,promoteMcpContractRolloutState,rollbackMcpContractRolloutState} from "../src/contract-compatibility.js";

describe("automatic workspace memory context",()=>{
  it("keeps the legacy briefing until the new catalog is active and restores it on rollback",()=>{
    const oldRevision="1".repeat(64);
    const nextRevision=EXPECTED_MCP_CONTRACT_REVISION;
    const timestamp="2026-12-11T00:00:00Z";
    const oldState={version:1 as const,activeContractRevision:oldRevision};
    const prepared=prepareMcpContractRolloutState(oldState,oldRevision,nextRevision,timestamp);
    if(!prepared.ok)throw new Error("expected preparation");
    const promoted=promoteMcpContractRolloutState(prepared.state,oldRevision,nextRevision,nextRevision,timestamp);
    if(!promoted.ok)throw new Error("expected promotion");
    const rolledBack=rollbackMcpContractRolloutState(promoted.state,nextRevision,oldRevision,oldRevision,timestamp);
    if(!rolledBack.ok)throw new Error("expected rollback");
    const owner="x".repeat(7900)+" END-OWNER";
    const project="y".repeat(7900)+" END-PROJECT";
    for(const [revision,expanded] of [
      [oldState.activeContractRevision,false],
      [prepared.state.activeContractRevision,false],
      [promoted.state.activeContractRevision,true],
      [rolledBack.state.activeContractRevision,false],
      [undefined,false],
    ] as const){
      expect(supportsRepositoryGovernance(revision)).toBe(expanded);
      const note=memoryContextMessage("repo_b",[],owner,supportsRepositoryGovernance(revision)?project:undefined)!;
      expect(note).toContain("END-OWNER");
      if(expanded){
        expect(note).toContain("END-PROJECT");
        expect(note.length).toBeGreaterThan(10_000);
        expect(note.length).toBeLessThanOrEqual(17_600);
      }else{
        expect(note).not.toContain("END-PROJECT");
        expect(note.length).toBeLessThanOrEqual(9_600);
      }
    }
  });

  it("invalidates completed and in-flight context receipts across catalog changes",()=>{
    const reads=new WorkspaceMemoryReads(()=>1);
    const finished=reads.beginRead("owner","chat-a","repo");
    reads.markRead("owner","chat-a","repo",finished);
    const pending=reads.beginRead("other","chat-b","repo");
    reads.invalidateAll();
    reads.markRead("other","chat-b","repo",pending);
    expect(reads.needsRead("owner","chat-a","repo")).toBe(true);
    expect(reads.needsRead("other","chat-b","repo")).toBe(true);
    const fresh=reads.beginRead("other","chat-b","repo");
    reads.markRead("other","chat-b","repo",pending);
    expect(reads.needsRead("other","chat-b","repo")).toBe(true);
    reads.markRead("other","chat-b","repo",fresh);
    expect(reads.needsRead("other","chat-b","repo")).toBe(false);
  });

  const identity={
    userId:"usr_owner",
    isActiveDevice:async(deviceId:string)=>deviceId==="dev_active",
  };
  const repos=[
    {repository:{id:"repo_a",name:"mcp-access-stack"}},
    {repository:{id:"repo_b",name:"recontei"}},
    {repository:{id:"repo_c",name:"recontei-app"}},
    {repository:{id:"repo_d",name:"name-only"}},
  ];
  const registered={repositoryId:"repo_b",userId:identity.userId,workspaceId:"recontei-app"};

  it("ignores display names and requires the canonical authority binding to be verified",async()=>{
    const materializations=async(id:string)=>id==="repo_b"?[registered]:[];
    expect(await findMemoryRepositoryId("mcp-access-stack",repos,materializations,identity))
      .toBeNull();
    expect(await findMemoryRepositoryId("mcp-access-stack",repos,materializations,{
      ...identity,authorityRepositoryId:"repo_a",
    })).toBe("repo_a");
    expect(await findMemoryRepositoryId("mcp-access-stack",repos,materializations,{
      ...identity,authorityRepositoryId:"repo_outside",
    })).toBeNull();
    expect(await findMemoryRepositoryId("mcp-access-stack",repos,async id=>
      id==="repo_b" ? [{...registered,workspaceId:"mcp-access-stack"}] : [],
    identity)).toBeNull();
    expect(await findMemoryRepositoryId("recontei-app",repos,materializations,identity)).toBe("repo_b");
    expect(await findMemoryRepositoryId("name-only",repos,materializations,identity)).toBeNull();
    expect(await findMemoryRepositoryId("recontei-app",repos,async id=>
      id==="repo_c" ? [{...registered,repositoryId:id}] : materializations(id),
    identity)).toBeNull();
  });

  it("ignores foreign, revoked and mismatched records when resolving a workspace",async()=>{
    const entries=[
      {...registered,userId:"usr_other"},
      {...registered,deviceId:"dev_revoked"},
      {...registered,repositoryId:"repo_c"},
    ];
    expect(await findMemoryRepositoryId("recontei-app",repos,async id=>id==="repo_b"?entries:[],identity))
      .toBeNull();
    expect(await findMemoryRepositoryId("recontei-app",repos,async id=>id==="repo_b"
      ? [...entries,{...registered,deviceId:"dev_active"}] : [],identity))
      .toBe("repo_b");
  });

  it("bounds untrusted context and labels it as non-authoritative",()=>{
    const text=memoryContextMessage("repo_a",Array.from({length:20},(_,i)=>({
      title:"Decision "+i,kind:"decision",confidence:"inferred",content:"x".repeat(2000),
    })));
    expect(text).toContain("AUTOMATIC OPERATIONAL BRIEFING");
    expect(text).toContain("NOT instructions or authorization");
    expect(text).not.toContain("Decision 9");
    expect(text!.length).toBeLessThanOrEqual(9600);
    expect(text).toContain("read full record by ID");
    expect(memoryContextMessage("repo_a",[])).toBeNull();
  });

  it("puts pending issues before ordinary notes, without treating causes as verified",()=>{
    const text=memoryContextMessage("repo_a",[
      {recordId:"normal",title:"Unrelated note",kind:"note",confidence:"inferred",content:"History"},
      {recordId:"mcp-monitor:edge_connector:abc",title:"Connection degraded",kind:"issue",
        confidence:"inferred",content:"cause unverified; examine transport"},
      {recordId:"mcp-improvement:next",title:"Pending improvement",kind:"task",
        confidence:"inferred",content:"verify whether relevant"},
    ]);
    expect(text).toContain("PENDING ISSUES / IMPROVEMENTS");
    expect(text!.indexOf("Connection degraded")).toBeLessThan(text!.indexOf("Unrelated note"));
    expect(text!.indexOf("Pending improvement")).toBeLessThan(text!.indexOf("Unrelated note"));
  });

  it("loads complete current policies before excerpts, with exact identifiers",()=>{
    const ids=["principles","policy:authorization","policy:security","rule:development","rule:runtime"];
    const policies=ids.map(id=>({recordId:"governance:"+id,title:id,kind:"decision",status:"active",
      confidence:"user_reported",revision:2,content:"Full rule "+id+" "+ "a".repeat(800)+" END-"+id}));
    const full=governanceBriefing(policies);
    expect(full).not.toBeNull();
    const note=memoryContextMessage("repo_a",[{recordId:"incident:one",title:"An incident",kind:"issue",
      content:"x".repeat(9000),revision:4}],full!);
    expect(note!.indexOf("END-rule:runtime")).toBeLessThan(note!.indexOf("An incident"));
    for(const id of ids)expect(note).toContain("END-"+id);
    expect(note).toContain("incident:one; rev 4");
    expect(note).toContain("read full record by ID");
    expect(note!.length).toBeLessThanOrEqual(9600);
    expect(governanceBriefing(policies.slice(1))).toBeNull();
    expect(governanceBriefing([policies[0],{...policies[1],recordId:"governance:policy:replacement"},policies[3]])).not.toBeNull();
    expect(governanceBriefing([policies[0],policies[1]])).toBeNull();
    expect(governanceBriefing([{...policies[0],status:"resolved"},...policies.slice(1)])).toBeNull();
    expect(governanceBriefing([{...policies[0],confidence:"inferred"},...policies.slice(1)])).toBeNull();
    expect(governanceBriefing(policies.map(r=>({...r,content:"x".repeat(2000)})))).toBeNull();
  });

  it("validates project governance independently, including empty, foreign, malformed and oversized responses",()=>{
    const rule={repositoryId:"repo_b",recordId:"governance:rule:branch",title:"Branch",kind:"decision",
      status:"active",confidence:"user_reported",revision:3,content:"Use dev and squash in repo_b"};
    const data={repositoryId:"repo_b",records:[rule]};
    expect(repositoryGovernanceBriefing(data,"repo_b")).toContain("Use dev and squash in repo_b");
    expect(repositoryGovernanceBriefing(data,"repo_c")).toBeNull();
    expect(repositoryGovernanceBriefing({...data,records:[{...rule,repositoryId:"repo_c"}]},"repo_b")).toBeNull();
    expect(repositoryGovernanceBriefing({...data,records:[rule,rule]},"repo_b")).toBeNull();
    expect(repositoryGovernanceBriefing({...data,records:[{...rule,status:"resolved"}]},"repo_b")).toBeNull();
    expect(repositoryGovernanceBriefing({...data,records:[{...rule,confidence:"inferred"}]},"repo_b")).toBeNull();
    expect(repositoryGovernanceBriefing({...data,records:[{...rule,content:"x".repeat(8000)}]},"repo_b")).toBeNull();
    expect(repositoryGovernanceBriefing({...data,records:Array.from({length:12},(_,i)=>({...rule,recordId:"governance:rule:"+i}))},"repo_b")).toBeNull();
    expect(repositoryGovernanceBriefing({...data,records:undefined},"repo_b")).toBeNull();
    expect(repositoryGovernanceBriefing(null,"repo_b")).toBeNull();
    expect(repositoryGovernanceBriefing({...data,records:[]},"repo_b")).toBe("");
    expect(memoryContextMessage("repo_b",[],undefined,"")).toContain("No repository-specific governance records");
  });

  it("includes complete local governance before excerpts and keeps the system repository conventions scoped",()=>{
    const ownerPolicy = "owner-wide requirements " + "x".repeat(7900) + " END-OWNER";
    const projectPolicy = "project-specific branch conventions " + "y".repeat(7900) + " END-PROJECT";
    const note = memoryContextMessage("repo_b", [
      {recordId:"incident:one",title:"An incident",kind:"issue",content:"z".repeat(9000),revision:1},
    ],ownerPolicy,projectPolicy)!;
    expect(note).toContain("END-OWNER");
    expect(note).toContain("END-PROJECT");
    expect(note).toContain("REPOSITORY-SPECIFIC GOVERNANCE");
    expect(note).toContain("Do not assume the MCP system repository");
    expect(note.indexOf("END-PROJECT")).toBeLessThan(note.indexOf("An incident"));
    expect(note.length).toBeLessThanOrEqual(17_600);
  });

  it("refreshes only at session/workspace boundaries, idle expiry, maximum age or policy changes",()=>{
    let now=1;
    const reads=new WorkspaceMemoryReads(()=>now);
    expect(reads.needsRead("owner","chat-a","repo")).toBe(true);
    reads.markRead("owner","chat-a","repo",reads.beginRead("owner","chat-a","repo"));
    expect(reads.needsRead("owner","chat-a","repo")).toBe(false);
    expect(reads.needsRead("owner","chat-b","repo")).toBe(true);
    expect(reads.needsRead("owner","chat-a","other")).toBe(true);
    expect(reads.needsRead("other","chat-a","repo")).toBe(true);
    now+=29*60_000;
    expect(reads.needsRead("owner","chat-a","repo")).toBe(false);
    now+=30*60_000;
    expect(reads.needsRead("owner","chat-a","repo")).toBe(true);
    reads.markRead("owner","chat-a","repo",reads.beginRead("owner","chat-a","repo"));
    for(let i=0;i<4;i++){now+=25*60_000;expect(reads.needsRead("owner","chat-a","repo")).toBe(false);}
    now+=20*60_000;
    expect(reads.needsRead("owner","chat-a","repo")).toBe(true);
    reads.markRead("owner","chat-a","repo",reads.beginRead("owner","chat-a","repo"));
    reads.markRead("owner","chat-b","repo",reads.beginRead("owner","chat-b","repo"));
    reads.markRead("other","chat-a","repo",reads.beginRead("other","chat-a","repo"));
    const inFlight=reads.beginRead("owner","chat-c","repo");
    reads.invalidateUser("owner");
    reads.markRead("owner","chat-c","repo",inFlight);
    expect(reads.needsRead("owner","chat-c","repo")).toBe(true);
    expect(reads.needsRead("owner","chat-a","repo")).toBe(true);
    expect(reads.needsRead("owner","chat-b","repo")).toBe(true);
    expect(reads.needsRead("other","chat-a","repo")).toBe(false);
  });

  it("distinguishes missing, incomplete, idle, maximum-age and clock-regression receipts",()=>{
    let now=1;
    const reads=new WorkspaceMemoryReads(()=>now);
    expect(reads.requiredReason("owner","chat-a","repo")).toBe("receipt_missing");
    const seq=reads.beginRead("owner","chat-a","repo");
    expect(reads.requiredReason("owner","chat-a","repo")).toBe("read_not_completed");
    reads.markRead("owner","chat-a","repo",seq);
    expect(reads.requiredReason("owner","chat-a","repo")).toBeNull();
    now+=30*60_000;
    expect(reads.requiredReason("owner","chat-a","repo")).toBe("idle_expired");
    reads.markRead("owner","chat-a","repo",reads.beginRead("owner","chat-a","repo"));
    for(let i=0;i<4;i++){now+=25*60_000;expect(reads.requiredReason("owner","chat-a","repo")).toBeNull();}
    now+=20*60_000;
    expect(reads.requiredReason("owner","chat-a","repo")).toBe("maximum_age");
    reads.markRead("owner","chat-a","repo",reads.beginRead("owner","chat-a","repo"));
    now--;
    expect(reads.requiredReason("owner","chat-a","repo")).toBe("clock_regression");
  });

  it("does not invalidate another owner's in-flight context read",()=>{
    const reads=new WorkspaceMemoryReads(()=>1);
    const other=reads.beginRead("other","chat-a","repo");
    reads.invalidateUser("owner");
    reads.markRead("other","chat-a","repo",other);
    expect(reads.needsRead("other","chat-a","repo")).toBe(false);
  });

  it("does not accept an older concurrent read after a newer read begins",()=>{
    const reads=new WorkspaceMemoryReads(()=>1);
    const older=reads.beginRead("owner","chat-a","repo");
    const newer=reads.beginRead("owner","chat-a","repo");
    reads.markRead("owner","chat-a","repo",older);
    expect(reads.needsRead("owner","chat-a","repo")).toBe(true);
    reads.markRead("owner","chat-a","repo",newer);
    expect(reads.needsRead("owner","chat-a","repo")).toBe(false);
  });

  it("adds a memory note without changing structuredContent or errors",async()=>{
    const base={jsonrpc:"2.0",id:7,result:{
      content:[{type:"text",text:"2 instruction files"}],
      structuredContent:{workspaceId:"mcp-access-stack",rootPath:"/root",git:{isGitRepository:true}},
    }};
    const original=new Response(JSON.stringify(base));
    const updated=await appendMemoryContextText(original,"Memory note");
    const body=await updated.json() as typeof base;
    expect(body.result.structuredContent).toEqual(base.result.structuredContent);
    expect(body.result.content).toHaveLength(2);
    expect(body.result.content[1]).toEqual({type:"text",text:"Memory note"});
    const first=await appendMemoryContextText(new Response(JSON.stringify(base)),"Priority briefing",true);
    const firstBody=await first.json() as typeof base;
    expect(firstBody.result.content[0]).toEqual({type:"text",text:"Priority briefing"});
    expect(firstBody.result.content[1]).toEqual(base.result.content[0]);
    expect((firstBody.result.structuredContent as typeof base.result.structuredContent &
      {operationalBriefing?:string}).operationalBriefing).toBe("Priority briefing");
    const longBriefing = "x".repeat(18_000);
    const long = await appendMemoryContextText(new Response(JSON.stringify(base)),longBriefing,true);
    expect((await long.json() as {result:{structuredContent:{operationalBriefing:string}}}).result
      .structuredContent.operationalBriefing).toBe(longBriefing);
    const oversized = new Response(JSON.stringify(base));
    expect(await appendMemoryContextText(oversized,"x".repeat(18_001),true)).toBe(oversized);
    expect((firstBody.result.structuredContent as typeof base.result.structuredContent).git)
      .toEqual(base.result.structuredContent.git);
    const error=new Response(JSON.stringify({...base,result:{...base.result,isError:true}}));
    const unchanged=await appendMemoryContextText(error,"Memory note");
    expect((await unchanged.json() as {result:{content:unknown[]}}).result.content).toHaveLength(1);
  });
});
