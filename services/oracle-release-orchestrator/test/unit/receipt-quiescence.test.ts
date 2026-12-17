import { describe, expect, it } from "@jest/globals";
import { createOracleReceiptQuiescenceEvidenceProducer, createOracleReceiptQuiescenceFileReader, receiptQuiescenceScopeSha, validateReceiptQuiescenceEvidence,
  type ReceiptQuiescenceRequest } from "../../src/receipt-quiescence.js";
import { createOracleProtectedApprovalReader, type OracleApprovalFileIO } from "../../src/oracle-protected-approval-reader.js";

const request:ReceiptQuiescenceRequest={
  operationId:"11111111-2222-4333-8444-555555555555",ownerScope:"user:usr_fixture",repositoryId:"repo_fixture",
  inventoryRevision:"a".repeat(64),approvalSha:"b".repeat(64),approvalExpiresAtMs:2000,
  sources:[{materializationId:"mat_fixture",hostId:"host-fixture",workspaceId:"workspace-fixture",digest:"c".repeat(64),
    count:2,effects:[{receiptSha:"d".repeat(64),operation:"github_workflow_operation",state:"completed"},
      {receiptSha:"e".repeat(64),operation:"git_commit",state:"reconciliation_required"}]}],
};
const proof={
  version:1,purpose:"receipt-writer-quiescence",operationId:request.operationId,scopeSha:receiptQuiescenceScopeSha(request),
  externalEffectsEvidenceSha:"f".repeat(64),retirementEvidenceSha:"1".repeat(64),observedAtMs:1000,expiresAtMs:1800,
};
function fixture() {
  const state={body:proof as unknown,removed:false,uid:0,mode:0o640,inodeChanged:false,opens:0};
  const bytes=()=>Buffer.from(JSON.stringify(state.body));
  const stat=(dir:boolean,opened=false)=>({
    uid:dir?0:state.uid,mode:dir?0o750:state.mode,nlink:1,size:bytes().length,
    dev:1,ino:opened&&state.inodeChanged?2:1,mtimeMs:1,ctimeMs:1,isDirectory:()=>dir,isFile:()=>!dir,
  });
  const io:OracleApprovalFileIO={
    lstat:async path=>{const dir=!path.endsWith(".json");if(!dir&&state.removed)throw Error("removed");return stat(dir);},
    open:async()=>{state.opens++;return {stat:async()=>stat(false,true),read:async buffer=>{
      const value=bytes();value.copy(buffer);return {bytesRead:value.length};},close:async()=>{}};},
  };
  return {state,io};
}
describe("receipt quiescence evidence producer",()=>{
  const scoped:ReceiptQuiescenceRequest={...request,sources:[...request.sources,{
    materializationId:"mat_empty",hostId:"other-host",workspaceId:"other-workspace",digest:"2".repeat(64),count:0,effects:[],
  }]};
  function reports(input:ReceiptQuiescenceRequest=scoped) {
    const common={version:1,operationId:input.operationId,scopeSha:receiptQuiescenceScopeSha(input)};
    const effects={...common,purpose:"receipt-external-effects",observedAtMs:1000,expiresAtMs:1900,
      observations:input.sources.flatMap(source=>source.effects.map(effect=>({materializationId:source.materializationId,
        ...effect,status:"quiescent",evidenceSha:"3".repeat(64)})))};
    const retirement={...common,purpose:"receipt-writer-retirement",observedAtMs:1100,expiresAtMs:1800,
      observations:input.sources.map(source=>({materializationId:source.materializationId,hostId:source.hostId,
        workspaceId:source.workspaceId,digest:source.digest,status:"retired",evidenceSha:"4".repeat(64)}))};
    const files=new Map<string,unknown>([
      ["/etc/effects/"+input.operationId+".json",effects],["/etc/retirement/"+input.operationId+".json",retirement],
    ]);
    const bytes=(path:string)=>{if(!files.has(path))throw Error("missing");return Buffer.from(JSON.stringify(files.get(path)));};
    const stat=(path:string)=>{
      const dir=!path.endsWith(".json");
      return {uid:0,mode:dir?0o750:0o640,nlink:1,size:dir?0:bytes(path).length,dev:1,ino:path.includes("retirement")?2:1,
        mtimeMs:1,ctimeMs:1,isDirectory:()=>dir,isFile:()=>!dir};
    };
    const io:OracleApprovalFileIO={lstat:async path=>stat(path),open:async path=>({
      stat:async()=>stat(path),read:async buffer=>{const body=bytes(path);body.copy(buffer);return {bytesRead:body.length};},
      close:async()=>{},
    })};
    const read=createOracleReceiptQuiescenceEvidenceProducer("/etc/effects","/etc/retirement",io,()=>1500);
    return {effects,retirement,files,read,io};
  }
  it("issues a stable attestation only from exact independent coverage, including empty writers",async()=>{
    const {effects,retirement,read}=reports();
    const issued=await read(scoped);
    expect(issued).toMatchObject({scopeSha:receiptQuiescenceScopeSha(scoped),observedAtMs:1100,expiresAtMs:1800});
    expect(validateReceiptQuiescenceEvidence(issued,scoped,1500)).toEqual(issued);
    await expect(read(scoped)).resolves.toEqual(issued);
    const original=retirement.observations[1]!;
    retirement.observations[1]={...original,evidenceSha:"5".repeat(64)};
    expect(await read(scoped)).not.toEqual(issued);
    retirement.observations.pop();
    await expect(read(scoped)).resolves.toBeUndefined();
    retirement.observations.push(original);
    effects.observations.pop();
    await expect(read(scoped)).resolves.toBeUndefined();
  });
  it("bounds report size separately without widening release approval file limits",async()=>{
    const large:ReceiptQuiescenceRequest={...scoped,sources:[{
      ...scoped.sources[0]!,count:40,effects:Array.from({length:40},(_,index)=>({
        receiptSha:index.toString(16).padStart(64,"0"),operation:"git_commit",state:"completed",
      })),
    }]};
    const {effects,read,io}=reports(large);
    expect(Buffer.byteLength(JSON.stringify(effects))).toBeGreaterThan(4096);
    await expect(createOracleProtectedApprovalReader("/etc/effects",io)(large.operationId)).resolves.toBeUndefined();
    expect(validateReceiptQuiescenceEvidence(await read(large),large,1500)).toBeDefined();
    expect(()=>createOracleProtectedApprovalReader("/etc/effects",io,16*1024*1024+1)).toThrow("SIZE_INVALID");
  });
  it("rejects incorrect identities, duplicates, unknown status, stale evidence and missing independent reports",async()=>{
    for (const mutate of [
      (f:ReturnType<typeof reports>)=>{f.effects.observations[1]=f.effects.observations[0]!;},
      (f:ReturnType<typeof reports>)=>{f.effects.observations[0]!.state="reserved";},
      (f:ReturnType<typeof reports>)=>{f.effects.observations[0]!.status="executing";},
      (f:ReturnType<typeof reports>)=>{f.retirement.observations[0]!.hostId="wrong";},
      (f:ReturnType<typeof reports>)=>{f.retirement.observations[0]!.status="fenced";},
      (f:ReturnType<typeof reports>)=>{f.retirement.expiresAtMs=1500;},
      (f:ReturnType<typeof reports>)=>{f.effects.scopeSha="0".repeat(64);},
      (f:ReturnType<typeof reports>)=>{f.effects.purpose="receipt-writer-retirement";},
      (f:ReturnType<typeof reports>)=>{f.files.delete("/etc/retirement/"+scoped.operationId+".json");},
    ]) {
      const fixture=reports();mutate(fixture);
      await expect(fixture.read(scoped)).resolves.toBeUndefined();
    }
    const {io}=reports();
    expect(()=>createOracleReceiptQuiescenceEvidenceProducer("/etc/effects","/etc/effects/sub",io)).toThrow("OVERLAP");
  });
});
describe("receipt quiescence attestation",()=>{
  it("binds all receipts, source set and exact approval; rejects any partial coverage",()=>{
    expect(validateReceiptQuiescenceEvidence(proof,request,1500)).toEqual(proof);
    for(const changed of [
      {...request,operationId:"11111111-2222-4333-8444-555555555556"},
      {...request,inventoryRevision:"0".repeat(64)},
      {...request,approvalSha:"0".repeat(64)},
      {...request,sources:[]},
      {...request,sources:[{...request.sources[0]!,effects:[request.sources[0]!.effects[1]!]}]},
      {...request,sources:[{...request.sources[0]!,hostId:"foreign"}]},
    ]) expect(validateReceiptQuiescenceEvidence(proof,changed,1500)).toBeUndefined();
  });
  it("rejects a boolean, forged purpose, expired, future or reused evidence",()=>{
    for(const value of [true,{...proof,purpose:"release"},
      {...proof,retirementEvidenceSha:proof.externalEffectsEvidenceSha},
      {...proof,observedAtMs:1600},{...proof,expiresAtMs:1500},{...proof,expiresAtMs:2001},
      {...proof,extra:"unexpected"},{...proof,externalEffectsEvidenceSha:"missing"}])
      expect(validateReceiptQuiescenceEvidence(value,request,1500)).toBeUndefined();
  });
  it("reads only a protected operation-named attestation and observes revocation",async()=>{
    const {state,io}=fixture();
    const read=createOracleReceiptQuiescenceFileReader("/etc/mcp-access-stack/receipt-quiescence",io,()=>1500);
    await expect(read(request)).resolves.toEqual(proof);
    state.removed=true;await expect(read(request)).resolves.toBeUndefined();
    state.removed=false;state.uid=1000;await expect(read(request)).resolves.toBeUndefined();
    expect(state.opens).toBe(1);
    state.uid=0;state.inodeChanged=true;await expect(read(request)).resolves.toBeUndefined();
  });
});
