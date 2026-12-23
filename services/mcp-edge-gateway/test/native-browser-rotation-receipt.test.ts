import { describe, expect, test } from "@jest/globals";
import { readNativeRotationReceiptRequest, readNativeRotationOidcClaims,readNativeArtifactAcquireRequest } from "../src/control-plane/native-browser-rotation-receipt.js";
const sourceCommit="a".repeat(40), now=1_800_000_000_000, aud="mcp-vm2-native-rotation-receipt:v1:"+"b".repeat(64);
const req={version:1,phase:"stage",sourceCommit,stageRunId:"123",stageOperationId:"12345678-1234-4234-8234-123456789012",runId:"456",artifactId:"789",activeDeploymentId:"11111111-2222-3333-4444-555555555555",activeVersionId:"bbbbbbbb-cccc-dddd-eeee-ffffffffffff",nonce:"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",deploymentObservation:{activeDeploymentId:"11111111-2222-3333-4444-555555555555",activeVersionId:"bbbbbbbb-cccc-dddd-eeee-ffffffffffff",candidateVersionId:null,observedAtMs:now,apiEvidenceSha256:"d".repeat(64)}};
const policy={subject:"repo:iFael@185357494/mcp-access-stack@1379020190:environment:public-release",environmentNodeId:"EN_test",actorIds:["185357494"]};
const claims={iss:"https://token.actions.githubusercontent.com",aud,sub:policy.subject,repository:"iFael/mcp-access-stack",repository_id:"1379020190",repository_owner_id:"185357494",environment:"public-release",environment_node_id:"EN_test",actor_id:"185357494",workflow_ref:"iFael/mcp-access-stack/.github/workflows/edge-cas-candidate-stage.yml@refs/heads/main",workflow_sha:sourceCommit,sha:sourceCommit,ref:"refs/heads/main",ref_type:"branch",ref_protected:"true",event_name:"workflow_dispatch",run_id:"123",run_attempt:"1",runner_environment:"github-hosted",jti:"test-jti",iat:now/1000,nbf:now/1000,exp:now/1000+300};
describe("VM2 native rotation protected OIDC handoff",()=>{
 test("strict stage request and claims; short local lease, no arbitrary environment or replay actor",()=>{
  const parsed=readNativeRotationReceiptRequest(req);
  expect(parsed).toEqual(req);
  expect(readNativeRotationOidcClaims(claims,parsed!,aud,policy,now)).toEqual({jti:"test-jti",expiresAtMs:now+60_000,audience:aud,runId:"123"});
  for (const patch of [{aud:[aud]},{repository_id:"0"},{actor_id:"0"},{environment_node_id:"bad"},{workflow_ref:claims.workflow_ref.replace("stage","other")},{workflow_sha:"c".repeat(40)},{run_attempt:"2"},{ref_protected:"false"},{runner_environment:"self-hosted"},{iat:now/1000-61}]) expect(readNativeRotationOidcClaims({...claims,...patch},parsed!,aud,policy,now)).toBeNull();
  expect(readNativeRotationReceiptRequest({...req,any:"extra"})).toBeNull();
  expect(readNativeRotationReceiptRequest({...req,deploymentObservation:{...req.deploymentObservation,activeVersionId:"0".repeat(36)}})).toBeNull();
  const stale=readNativeRotationReceiptRequest({...req,deploymentObservation:{...req.deploymentObservation,observedAtMs:now-60_001}});
  expect(readNativeRotationOidcClaims(claims,stale!,aud,policy,now)).toBeNull();
 });
 test("activation is separately pinned to real activation run, not stage token",()=>{
  const parsed=readNativeRotationReceiptRequest({...req,phase:"activate",activationRunId:"124",activationOperationId:"12345678-1234-4234-8234-123456789013",candidateVersionId:"bbbbbbbb-cccc-dddd-eeee-fffffffffffe",deploymentObservation:{...req.deploymentObservation,candidateVersionId:"bbbbbbbb-cccc-dddd-eeee-fffffffffffe"},stageProof:{stageRunId:req.stageRunId,stageOperationId:req.stageOperationId,candidateVersionId:"bbbbbbbb-cccc-dddd-eeee-fffffffffffe",witnessSha256:"e".repeat(64),stageProofSha256:"f".repeat(64),observedAtMs:now}});
  expect(parsed).not.toBeNull();
  expect(readNativeRotationOidcClaims(claims,parsed!,aud,policy,now)).toBeNull();
  expect(readNativeRotationOidcClaims({...claims,workflow_ref:"iFael/mcp-access-stack/.github/workflows/edge-catalog-activate.yml@refs/heads/main",run_id:"124"},parsed!,aud,policy,now)?.runId).toBe("124");
 });
});

test("acquisition-only request commits exact independently verified final artifact and not an install",()=>{
 const approvedArtifact={repositoryId:"1379020190",sourceCommit,archiveLength:8387949,archiveSha256:"c".repeat(64),
   manifestSha256:"d".repeat(64),bundleSha256:"e".repeat(64),runId:req.runId,runAttempt:1,artifactId:req.artifactId};
 const {deploymentObservation,...base}=req;
 const acquire={...base,phase:"acquire",approvedArtifact,catalogContractRevision:"9".repeat(64),zipLength:8400000,zipSha256:"f".repeat(64),urlSha256:"1".repeat(64),
   issuedAtMs:now,expiresAtMs:now+60_000,deploymentObservation};
 expect(readNativeArtifactAcquireRequest(acquire)).toEqual(acquire);
 expect(readNativeRotationReceiptRequest(acquire)).toBeNull();
 expect(readNativeArtifactAcquireRequest({...acquire,catalogContractRevision:"invalid"})).toBeNull();
 expect(readNativeArtifactAcquireRequest({...acquire,approvedArtifact:{...approvedArtifact,artifactId:"999"}})).toBeNull();
 expect(readNativeArtifactAcquireRequest({...acquire,expiresAtMs:now+60_001})).toBeNull();
 expect(readNativeArtifactAcquireRequest({...acquire,downloadUrl:"https://example"})).toBeNull();
});

test("recovery metadata OIDC is separate, exact and cannot be mistaken for normal rotation",async()=>{
 const {readNativeRecoveryMetadataRequest,nativeRecoveryMetadataAudience,readNativeRecoveryMetadataOidcClaims}=await import("../src/control-plane/native-browser-rotation-receipt.js");
 const terminal=readNativeRecoveryMetadataRequest({receipt:req,kind:"terminal",approval:null,catalogContractRevision:"9".repeat(64),artifactSourceCommit:sourceCommit});
 expect(terminal).not.toBeNull();const audience=await nativeRecoveryMetadataAudience(terminal!);
 expect(audience).toMatch(/^mcp-vm2-native-recovery-metadata:v1:[a-f0-9]{64}$/u);
 expect(readNativeRotationReceiptRequest(terminal)).toBeNull();
 expect(readNativeRecoveryMetadataOidcClaims({...claims,aud:audience},terminal!,audience,policy,now)?.runId).toBe(req.stageRunId);
 expect(readNativeRecoveryMetadataOidcClaims({...claims,aud:audience,actor_id:"999"},terminal!,audience,policy,now)).toBeNull();
 expect(readNativeRecoveryMetadataOidcClaims(claims,terminal!,aud,policy,now)).toBeNull();
 const u="12345678-1234-4234-8234-123456789012";
 const binding={slotId:"auxiliary",slotRevision:4,ownerUserId:"usr_"+u,registrationId:"brg_"+u,runtimeId:"rt_"+u,keyFingerprint:"1".repeat(64),
   mcpClientId:"mcp-"+u,profileId:"fixture",sourceCommit,archiveSha256:"2".repeat(64),launcherSha256:"3".repeat(64),unitSha256:"4".repeat(64),browserProfile:"personal-public-https-v1"};
 const approval={version:1,kind:"approved-recovery-placement",operationId:u,intentSha256:"5".repeat(64),hostQuiescentSha256:"6".repeat(64),
   terminalSha256:"7".repeat(64),binding,issuerSpkiSha256:"8".repeat(64),artifact:{repositoryId:"1379020190",sourceCommit,archiveLength:100,
     archiveSha256:binding.archiveSha256,manifestSha256:"a".repeat(64),bundleSha256:"b".repeat(64),runId:req.runId,runAttempt:1,artifactId:req.artifactId},
   approvedMigrationSha256:"c".repeat(64)};
 const priorArtifactSource="d".repeat(40);
 const oldApproval={...approval,binding:{...binding,sourceCommit:priorArtifactSource},artifact:{...approval.artifact,sourceCommit:priorArtifactSource}};
 const q={receipt:req,kind:"placement",approval:oldApproval,catalogContractRevision:"9".repeat(64),artifactSourceCommit:priorArtifactSource};
 const parsed=readNativeRecoveryMetadataRequest(q);expect(parsed).not.toBeNull();
 expect(await nativeRecoveryMetadataAudience(parsed!)).not.toBe(audience);
 expect(JSON.stringify(parsed)).toBe(JSON.stringify(q));
 expect(readNativeRecoveryMetadataOidcClaims({...claims,aud:await nativeRecoveryMetadataAudience(parsed!)},parsed!,await nativeRecoveryMetadataAudience(parsed!),policy,now)).not.toBeNull();
 expect(readNativeRecoveryMetadataOidcClaims({...claims,sha:priorArtifactSource,workflow_sha:priorArtifactSource,aud:await nativeRecoveryMetadataAudience(parsed!)},parsed!,await nativeRecoveryMetadataAudience(parsed!),policy,now)).toBeNull();
 expect(readNativeRecoveryMetadataRequest({...q,artifactSourceCommit:sourceCommit})).toBeNull();
 expect(readNativeRecoveryMetadataRequest({...terminal,artifactSourceCommit:priorArtifactSource})).toBeNull();
 expect(readNativeRecoveryMetadataRequest({...q,approval:{...oldApproval,artifact:{...oldApproval.artifact,artifactId:"999"}}})).toBeNull();
 expect(readNativeRecoveryMetadataRequest({...q,approval:{...oldApproval,binding:{...oldApproval.binding,sourceCommit:"e".repeat(40)}}})).toBeNull();
 expect(readNativeRecoveryMetadataRequest({...q,extra:"anything"})).toBeNull();
});

test("GitHub JWKS uses fixed URL, never follows redirects, and rejects non-200",async()=>{
 const {fetchNativeRotationJwks}=await import("../src/control-plane/native-browser-rotation-receipt.js");
 const url="https://token.actions.githubusercontent.com/.well-known/jwks";
 let called=0;
 const good:typeof fetch=async(input,init)=>{called++;expect(input).toBe(url);expect(init?.redirect).toBe("manual");return new Response("{}",{status:200});};
 expect((await fetchNativeRotationJwks(url,{redirect:"error"},good)).status).toBe(200);
 await expect(fetchNativeRotationJwks(url+"/wrong",{},good)).rejects.toThrow("refused");
 expect(called).toBe(1);
 for(const status of [301,302,307,308,404])await expect(fetchNativeRotationJwks(url,{},async()=>new Response(null,{status}))).rejects.toThrow("refused");
 const redirected=new Response("{}");Object.defineProperty(redirected,"redirected",{value:true});
 await expect(fetchNativeRotationJwks(url,{},async()=>redirected)).rejects.toThrow("refused");
});
