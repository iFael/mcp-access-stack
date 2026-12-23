import assert from "node:assert/strict";
import { test } from "node:test";
import { matchFinalVm2Artifact, readFinalVm2OffMemberNames, readFinalVm2OffArtifact } from "./read-final-vm2-off-artifact.mjs";
const sha="a".repeat(40), zip="b".repeat(64);
const intent={sourceCommit:sha,runId:"123",artifactId:"456"};
const wf={id:789,path:".github/workflows/vm2-browser-only-off.yml",state:"active"};
const run={id:123,workflow_id:789,path:wf.path,run_attempt:1,status:"completed",conclusion:"success",head_sha:sha,head_branch:"main",event:"push",repository:{id:1379020190},head_repository:{id:1379020190}};
const artifact={id:456,name:"mcp-vm2-browser-only-off-signed-"+sha,expired:false,digest:"sha256:"+zip,size_in_bytes:1024,workflow_run:{id:123,repository_id:1379020190,head_repository_id:1379020190,head_sha:sha,head_branch:"main"}};
test("final ID binds the completed exact main attestation run and ZIP digest",()=>{
 assert.deepEqual(matchFinalVm2Artifact(intent,wf,run,artifact),{zipSha256:zip,zipBytes:1024});
 for(const bad of [{...artifact,name:"mcp-vm2-browser-only-off-unsigned-"+sha},{...artifact,workflow_run:{...artifact.workflow_run,id:124}},{...artifact,digest:"sha256:"+zip.toUpperCase()},{...artifact,expired:true}]) assert.throws(()=>matchFinalVm2Artifact(intent,wf,run,bad));
 for(const bad of [{...run,run_attempt:2},{...run,head_branch:"dev"},{...run,conclusion:"failure"},{...run,workflow_id:999}]) assert.throws(()=>matchFinalVm2Artifact(intent,wf,bad,artifact));
});

test("reads the official signed VM2 archive member names without accepting aliases",()=>{
 const source="2d8e1c1e87281d2b4a5c56e17890b121e9331996";
 const manifestName="mcp-vm2-browser-only-off.manifest.json";
 const bundleName="mcp-vm2-browser-only-off.manifest.bundle.json";
 const archiveName="mcp-vm2-browser-only-off-2d8e1c1e87281d2b4a5c56e17890b121e9331996.tar.gz";
 const officialZipListing=[bundleName,manifestName,archiveName].join("\n")+"\n";
 assert.deepEqual(readFinalVm2OffMemberNames(source,officialZipListing),{manifestName,bundleName,archiveName});
 for(const bad of [
   officialZipListing.replace(bundleName,manifestName+".bundle.json"),
   officialZipListing.replace(bundleName,"subdir/"+bundleName),
   officialZipListing.replace(bundleName,"../"+bundleName),
   officialZipListing.replace(bundleName,manifestName),
   officialZipListing+bundleName+"\n",
   officialZipListing+"\n",
 ]) assert.throws(()=>readFinalVm2OffMemberNames(source,bad),/VM2_FINAL_SIGNED_WITNESS_REFUSED/);
 assert.throws(()=>readFinalVm2OffMemberNames("a".repeat(40),officialZipListing),/VM2_FINAL_SIGNED_WITNESS_REFUSED/);
});

test("final artifact refusal diagnostics are opt-in fixed phase labels",async()=>{
 const options={token:"synthetic-token-never-printed",trustedRoot:"/never-read-secret-path",trustedRootSha256:"a".repeat(64),ghSha256:"invalid"};
 await assert.rejects(readFinalVm2OffArtifact({...intent,runId:"invalid"},options),{message:"VM2_FINAL_SIGNED_WITNESS_REFUSED"});
 await assert.rejects(readFinalVm2OffArtifact({...intent,runId:"invalid"},{...options,includeRefusalPhase:true}),{message:"VM2_FINAL_SIGNED_WITNESS_REFUSED_INPUT"});
 await assert.rejects(readFinalVm2OffArtifact(intent,{...options,includeRefusalPhase:true}),{message:"VM2_FINAL_SIGNED_WITNESS_REFUSED_GH_PIN"});
});
