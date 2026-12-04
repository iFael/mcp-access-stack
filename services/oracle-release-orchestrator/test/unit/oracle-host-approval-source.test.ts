import {describe,expect,it} from "@jest/globals";
import {createOracleApprovalFileReader,type OracleApprovalFileIO} from "../../src/oracle-host-approval-source.js";
import {createOracleHostApprovalGate} from "../../src/oracle-host-approval.js";
import type {ReleaseRunSnapshot} from "../../src/types.js";

const id="11111111-2222-4333-8444-555555555555";
const runId="11111111-2222-4333-8444-555555555556";
const sha="a".repeat(40);
const directory="/etc/mcp-access-stack/update-control/approvals";
const ownerScope="user:usr_10000000-0000-4000-8000-000000000001";
const scope={ownerScope,repositoryId:"repo_10000000-0000-4000-8000-000000000001",target:{kind:"repository" as const}};
const approval={operationId:id,workspaceId:"mcp-access-stack",authenticatedActorId:"operator:fixture",
  scope,runId,sourceCommitSha:sha,expectedLastSeq:3,issuedAtMs:1000,expiresAtMs:5000,
  allowedEffects:["publish_release_tag"]};

function fixture(){
  const f={body:approval as unknown,parentMode:0o750,uid:0,fileMode:0o640,links:1,removed:false,
    changed:false,opens:0,closes:0};
  const bytes=()=>Buffer.from(JSON.stringify(f.body));
  const stat=(dir:boolean,opened=false)=>({
    uid:dir?0:f.uid,mode:dir?f.parentMode:f.fileMode,nlink:f.links,size:bytes().length,
    dev:1,ino:opened&&f.changed?2:1,mtimeMs:1,ctimeMs:1,
    isDirectory:()=>dir,isFile:()=>!dir,
  });
  const io:OracleApprovalFileIO={
    lstat:async(path)=>{
      const dir=!path.endsWith(".json");
      if(!dir&&f.removed)throw new Error("not found");
      return stat(dir);
    },
    open:async()=>{
      f.opens++;
      return {stat:async()=>stat(false,true),read:async(buffer)=>{
        const value=bytes();value.copy(buffer);return {bytesRead:value.length};
      },close:async()=>{f.closes++;}};
    },
  };
  return {f,io};
}

describe("root-owned Oracle approval files",()=>{
  it("feeds the existing gate and denies immediately after revocation",async()=>{
    const {f,io}=fixture(),reader=createOracleApprovalFileReader(directory,io);
    const gate=createOracleHostApprovalGate(reader,async()=>true,()=>2000);
    const principal={workspaceId:approval.workspaceId,authenticatedActorId:approval.authenticatedActorId,ownerScope,scope};
    const input={runId,expectedLastSeq:3,expectedSourceSha:sha,requestOperationId:id};
    const run={runId,sourceCommitSha:sha,lastSeq:3,steps:[]} as unknown as ReleaseRunSnapshot;
    await expect(reader(id)).resolves.toEqual(approval);
    await expect(gate(principal,input,run)).resolves.toBe(true);
    f.removed=true;
    await expect(gate(principal,input,run)).resolves.toBe(false);
    expect(f.opens).toBe(2);
    expect(f.closes).toBe(2);
  });
  it("rejects invalid identifiers, writable ancestors and untrusted files without opening",async()=>{
    for(const change of [{parentMode:0o770},{uid:1000},{fileMode:0o664},{links:2}]){
      const {f,io}=fixture();Object.assign(f,change);
      await expect(createOracleApprovalFileReader(directory,io)(id)).resolves.toBeUndefined();
      expect(f.opens).toBe(0);
    }
    const {f,io}=fixture();
    await expect(createOracleApprovalFileReader(directory,io)("../approval")).resolves.toBeUndefined();
    expect(f.opens).toBe(0);
    expect(()=>createOracleApprovalFileReader("/etc/../tmp",io)).toThrow();
    expect(()=>createOracleApprovalFileReader("C:\\ProgramData\\approvals",io))
      .toThrow("ORACLE_CONTROL_APPROVAL_DIRECTORY_INVALID");
  });
  it("rejects an inode swap, unknown fields, overlong grants, invalid scope and effects",async()=>{
    const {f,io}=fixture();f.changed=true;
    await expect(createOracleApprovalFileReader(directory,io)(id)).resolves.toBeUndefined();
    expect(f.closes).toBe(1);
    for(const body of [{...approval,operationId:runId},{...approval,extra:true},
      {...approval,expiresAtMs:4_000_000},{...approval,allowedEffects:["resolve_main_commit"]},
      {...approval,allowedEffects:["publish_release_tag","publish_release_tag"]},
      {...approval,scope:{...scope,repositoryId:"*"}}]){
      const next=fixture();next.f.body=body;
      await expect(createOracleApprovalFileReader(directory,next.io)(id)).resolves.toBeUndefined();
    }
  });
});
