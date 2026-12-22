import { beforeAll, describe, expect, it, jest } from "@jest/globals";
import { createHash, generateKeyPairSync } from "node:crypto";
import { sealReceiptSnapshotPage, receiveReceiptSnapshot } from "@vs-code-gpt/shared";
import { createOraclePrivateReceiptReader } from "../../oracle-release-orchestrator/src/oracle-private-receipt-reader.js";
import { handleReceiptReader, RECEIPT_READER_PATH, type ReceiptReaderEnv } from "../src/control-plane/receipt-reader.js";

jest.unstable_mockModule("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
}), { virtual: true });
let edge: (typeof import("../src/index.js"))["default"];
beforeAll(async()=>{edge=(await import("../src/index.js")).default;},60_000);
const endpoint="https://fixture.workers.dev"+RECEIPT_READER_PATH;
const sha=(value:string|Buffer)=>createHash("sha256").update(value).digest("hex");
const token=sha("fixture-reader-credential");
const owner="usr_11111111-1111-4111-8111-111111111111";
const base={repositoryId:"repo_11111111-1111-4111-8111-111111111111",
  operationId:"11111111-1111-4111-8111-111111111111",inventoryRevision:"a".repeat(64)};
const workspaceId="oracle-fixture",materializationPath="/srv/fixture",canonicalRepository="ifael/mcp-access-stack";
const namespace=sha("fixture");
const digest=sha(JSON.stringify([namespace,[]]));
const source={materializationId:"mat_11111111-1111-4111-8111-111111111111",digest};
const sources=[source];
const keys=generateKeyPairSync("rsa",{modulusLength:3072});
const recipient=keys.publicKey.export({type:"spki",format:"der"});
const recipientKey=recipient.toString("base64");
function fixture() {
  const enrolled={ownerUserId:owner,...base,sources,recipientKeySha256:sha(recipient),expiresAtMs:Date.now()+60000};
  const env:ReceiptReaderEnv={MCP_RECEIPT_READER_TOKEN:token,MCP_RECEIPT_READER_BINDING:JSON.stringify(enrolled)};
  const ports={
    inspect:jest.fn(async()=>({phase:"held",inventory:{revision:base.inventoryRevision,materializations:[]}})),
    verify:jest.fn(async()=>[{...source,inventoryRevision:base.inventoryRevision,count:0}]),
    page:jest.fn(async (_owner:string,input:import("../src/control-plane/receipt-fence-proof.js").ReceiptSnapshotPageRequest)=>
      sealReceiptSnapshotPage({...input,workspaceId,materializationPath,canonicalRepository},owner,
        {layout:"external",workspaceId,namespace,digest,files:[]})),
  };
  const session={fetch:jest.fn((request:Request)=>handleReceiptReader(request,env,ports))};
  const get=jest.fn(()=>session);
  const fullEnv={...env,MCP_EDGE_ENABLED:"true",MCP_SESSION:{idFromName:()=>({}),get}};
  return {env,ports,session,get,fullEnv,enrolled};
}
function request(body:unknown,credential=token) {
  return new Request(endpoint,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+credential},body:JSON.stringify(body)});
}
const page={...base,...source,layout:"external" as const,offset:0,recipientKey};
describe("private enrolled receipt reader",()=>{
  it("rejects missing, shared and invalid credentials before resolving the DO",async()=>{
    const f=fixture();
    expect((await edge.fetch(request({...base,action:"inspect"},"wrong"),f.fullEnv as never)).status).toBe(401);
    expect((await edge.fetch(request({...base,action:"inspect"}),{...f.fullEnv,MCP_OWNER_TOKEN:token} as never)).status).toBe(503);
    expect((await edge.fetch(request({...base,action:"inspect"}),{...f.fullEnv,MCP_RECEIPT_READER_BINDING:undefined} as never)).status).toBe(503);
    expect(f.get).not.toHaveBeenCalled();
  });
  it("rejects cross-operation, partial sources, altered recipient, quarantine and activation before dispatch",async()=>{
    const f=fixture();
    for(const input of [
      {...base,action:"inspect",operationId:"22222222-2222-4222-8222-222222222222"},
      {...base,action:"verify",sources:[]},
      {...base,action:"verify",sources:[{...source,digest:"f".repeat(64)}]},
      {...page,action:"page",recipientKey:"YWJj"},
      {...page,action:"page",layout:"unattributed-legacy"},
      {...base,action:"beginActivation"},
      {...page,action:"page",ownerUserId:"foreign"},
    ]) expect((await handleReceiptReader(request(input),f.env,f.ports)).status).toBe(403);
    expect(f.ports.inspect).not.toHaveBeenCalled();
    expect(f.ports.verify).not.toHaveBeenCalled();
    expect(f.ports.page).not.toHaveBeenCalled();
    f.env.MCP_RECEIPT_READER_BINDING=JSON.stringify({...f.enrolled,expiresAtMs:Date.now()-1});
    expect((await handleReceiptReader(request({...base,action:"inspect"}),f.env,f.ports)).status).toBe(503);
  });
  it("connects the actual Oracle HTTP adapter through the authenticated Worker to a recipient-encrypted fixture",async()=>{
    const f=fixture();
    const reader=createOraclePrivateReceiptReader({endpoint,token:async()=>token,
      fetchImpl:async(input,init)=>{
        expect(init?.redirect).toBe("error");
        expect(init?.cache).toBe("no-store");
        return edge.fetch(new Request(input,init),f.fullEnv as never);
      }});
    expect(Object.keys(reader).sort()).toEqual(["inspectHold","readPage","verifySources"]);
    expect(await reader.inspectHold({...base,sources})).toMatchObject({phase:"held"});
    expect(await reader.verifySources({...base,sources})).toEqual([{...source,inventoryRevision:base.inventoryRevision,count:0}]);
    const snapshot=await receiveReceiptSnapshot({...base,...source,layout:"external",recipientKey,workspaceId,materializationPath,canonicalRepository},
      owner,keys.privateKey,({workspaceId:_w,materializationPath:_p,canonicalRepository:_c,...input})=>reader.readPage(input));
    expect(snapshot).toMatchObject({layout:"external",digest,files:[]});
    expect(f.ports.page).toHaveBeenCalledTimes(1);
    expect(f.get).toHaveBeenCalledTimes(3);
  });
  it("does not send the credential to an arbitrary or redirected URL",()=>{
    expect(()=>createOraclePrivateReceiptReader({endpoint:"http://fixture.workers.dev"+RECEIPT_READER_PATH,token:async()=>token})).toThrow();
    expect(()=>createOraclePrivateReceiptReader({endpoint:"https://fixture.example"+RECEIPT_READER_PATH,token:async()=>token})).toThrow();
  });
});
