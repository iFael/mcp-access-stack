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
