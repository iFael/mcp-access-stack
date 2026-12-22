import { expect,test } from "@jest/globals";
import { matchesNativeRotationDeployment } from "../src/control-plane/native-browser-rotation-authority.js";
import type { NativeRotationReceiptRequest } from "../src/control-plane/native-browser-rotation-receipt.js";
test("native rotation stages only active prior and activates exact candidate pin",()=>{
 const r={version:1,phase:"stage",sourceCommit:"a".repeat(40),stageRunId:"123",stageOperationId:"11111111-2222-4333-8444-555555555555",
   runId:"456",artifactId:"789",activeDeploymentId:"D",activeVersionId:"V",nonce:"11111111-2222-4333-8444-555555555556",deploymentObservation:{activeDeploymentId:"D",activeVersionId:"V",candidateVersionId:null,observedAtMs:1,apiEvidenceSha256:"b".repeat(64)}} as const;
 expect(matchesNativeRotationDeployment(r,{activeDeploymentId:"D",activeVersionId:"V",candidateVersionId:null})).toBe(true);
 expect(matchesNativeRotationDeployment(r,{activeDeploymentId:"D",activeVersionId:"V",candidateVersionId:"C"})).toBe(false);
 const a={...r,phase:"activate",candidateVersionId:"C",activationRunId:"124",activationOperationId:"11111111-2222-4333-8444-555555555557",deploymentObservation:{...r.deploymentObservation,candidateVersionId:"C"},stageProof:{stageRunId:r.stageRunId,stageOperationId:r.stageOperationId,candidateVersionId:"C",witnessSha256:"c".repeat(64),stageProofSha256:"d".repeat(64),observedAtMs:1}} as NativeRotationReceiptRequest;
 expect(matchesNativeRotationDeployment(a,{activeDeploymentId:"D",activeVersionId:"V",candidateVersionId:"C"})).toBe(true);
 expect(matchesNativeRotationDeployment(a,{activeDeploymentId:"wrong",activeVersionId:"V",candidateVersionId:"C"})).toBe(false);
});
