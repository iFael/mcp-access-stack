import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {test} from "node:test";

const current="c".repeat(40), runId="51423456789";
const source="f70276023081a64cb43b8b7e1f8ac6d4dfaef4e5", parent="3c73ddcd7cb0892c96e44b6e8917d78683d7dc05";
const op="e221fc25-2142-4b4a-bb44-a818471ea1b5";
const receipt={
  EDGE_CATALOG_STAGE_SOURCE_SHA:source, EDGE_CATALOG_STAGE_RUN_ID:"51385270870",
  EDGE_CATALOG_STAGE_OPERATION_ID:"fe848907-b581-4f4e-af9a-a59f2cc1698c",
  STAGED_VERSION_ID:"496703d9-aab5-4bd3-9663-7513bcc4d10f",
  EXPECTED_ACTIVE_DEPLOYMENT_ID:"f2c23650-9cb4-4499-8940-ab6516082516",
  EXPECTED_ACTIVE_VERSION_ID:"5ab857c0-1064-4f17-83d9-6ec8451aae9c",
  VM2_RECOVERY_ARTIFACT_RUN_ID:"51348315889", VM2_RECOVERY_ARTIFACT_ID:"17669413973",
  VM2_RECOVERY_WITNESS_SHA256:"f69dd1635a958a1f0d616369af4384df21adff4789d87e4622f8595b346765a3",
  VM2_STAGE_AUTOMATION_SHA256:"a84c98eb23a1bde7eabae5ab41738fcd455aa48722d9ca1855383d8be1480f82",
};
const env={
  ...receipt, GITHUB_SHA:current,GITHUB_WORKFLOW_SHA:current,EXPECTED_MAIN_SHA:current,
  GITHUB_REPOSITORY:"iFael/mcp-access-stack",GITHUB_REPOSITORY_ID:"1379020190",GITHUB_REF:"refs/heads/main",
  GITHUB_REF_PROTECTED:"true",GITHUB_RUN_ID:runId,GITHUB_RUN_ATTEMPT:"1",GITHUB_EVENT_NAME:"workflow_dispatch",
  GITHUB_WORKFLOW_REF:"iFael/mcp-access-stack/.github/workflows/edge-catalog-activate.yml@refs/heads/main",
  EDGE_VM2_REVIEWED_STAGE_CONTINUATION:"true",EDGE_VM2_ROLLOUT_LANE:"recovery-placement",EDGE_VM2_NATIVE_ROTATION:"false",
  EDGE_CATALOG_OPERATION_ID:op,
};

test("explicit continuation wires stage SHA separately and retains protected checkout", async()=>{
  const workflow=await readFile(new URL("../../.github/workflows/edge-catalog-activate.yml",import.meta.url),"utf8");
  assert.match(workflow,/vm2_reviewed_stage_continuation:/);
  assert.match(workflow,/stage_source_sha:.*outputs.stage_source_sha/);
  assert.match(workflow,/EDGE_CATALOG_STAGE_SOURCE_SHA:.*needs.preflight.outputs.stage_source_sha/);
  assert.match(workflow,/fetch-depth:.*vm2_reviewed_stage_continuation.*3.*1/);
  assert.match(workflow,/assertReviewedStageContinuationLineage/);
  assert.match(workflow,/\[\[ "\$stage_sha" == "\$EXPECTED_MAIN_SHA" \]\]/);
});

test("only exact reviewed stable receipt can name a different stage source", async()=>{
  const {recoveryPlacementStageSource}=await import("./vm2-reviewed-stage-continuation.mjs");
  assert.equal(recoveryPlacementStageSource(env,"activate"),source);
  assert.equal(recoveryPlacementStageSource({GITHUB_SHA:current},"stage"),current);
  assert.equal(recoveryPlacementStageSource({GITHUB_SHA:current,EDGE_VM2_REVIEWED_STAGE_CONTINUATION:"false"},"activate"),current);
  for(const key of Object.keys({...receipt,EDGE_CATALOG_OPERATION_ID:op,GITHUB_WORKFLOW_SHA:current,GITHUB_REF_PROTECTED:"true",EDGE_VM2_ROLLOUT_LANE:"recovery-placement",EDGE_VM2_NATIVE_ROTATION:"false",GITHUB_RUN_ATTEMPT:"1"})){
    assert.throws(()=>recoveryPlacementStageSource({...env,[key]:"invalid"},"activate"),/CONTINUATION_TUPLE/,key);
  }
  assert.throws(()=>recoveryPlacementStageSource(env,"stage"),/CONTINUATION_TUPLE/);
  assert.throws(()=>recoveryPlacementStageSource({...env,EDGE_VM2_REVIEWED_STAGE_CONTINUATION:"false"},"activate"),/CONTINUATION_TUPLE/);
});

test("exact local DAG and complete NUL diff permit only reviewed tooling workflow delta", async()=>{
  const {assertReviewedGitEvidence,priorDiff,continuationDiff}=await import("./vm2-reviewed-stage-continuation.mjs");
  const encode=rows=>rows.flat().join("\0")+"\0";
  const argumentsFor=[current,current+" "+parent+"\n",parent+" "+source+"\n",encode(priorDiff),encode(continuationDiff)];
  assert.doesNotThrow(()=>assertReviewedGitEvidence(...argumentsFor));
  const bad=[
    [1,current+" "+parent+" "+"d".repeat(40)+"\n"],[2,parent+" "+"e".repeat(40)+"\n"],
    [3,argumentsFor[3]+"M\0services/mcp-edge-gateway/src/index.ts\0"],
    [3,argumentsFor[3]+encode([priorDiff[0]])],[4,argumentsFor[4].slice(0,-1)],[4,encode(continuationDiff.slice(1))],
    [4,encode(continuationDiff.map(([s,p],i)=>[i===0?"T":s,p]))],
    [4,argumentsFor[4]+"D\0package-lock.json\0"],
  ];
  for(const [index,value] of bad){
    const mutation=argumentsFor.with(index,value);
    assert.throws(()=>assertReviewedGitEvidence(...mutation),/CONTINUATION_LINEAGE/);
  }
});

test("one authenticated current dispatch and both previous canonical CI runs are required", async()=>{
  const {assertReviewedGitHubEvidence}=await import("./vm2-reviewed-stage-continuation.mjs");
  const base={head_branch:"main",run_attempt:1,repository:{id:1379020190},head_repository:{id:1379020190}};
  const ci={...base,workflow_id:363022257,event:"push",path:".github/workflows/ci.yml",status:"completed",conclusion:"success"};
  const old={...ci,id:51382743430,head_sha:source},fix={...ci,id:51417233906,head_sha:parent};
  const dispatch={...base,id:Number(runId),workflow_id:394611931,event:"workflow_dispatch",
    path:".github/workflows/edge-catalog-activate.yml",status:"in_progress",conclusion:null,head_sha:current,display_title:"mcp-edge-catalog-"+op};
  const inv={total_count:1,workflow_runs:[dispatch]};
  assert.doesNotThrow(()=>assertReviewedGitHubEvidence(env,old,fix,inv));
  assert.throws(()=>assertReviewedGitHubEvidence(env,{...old,conclusion:"failure"},fix,inv),/CONTINUATION_GITHUB/);
  assert.throws(()=>assertReviewedGitHubEvidence(env,old,{...fix,head_sha:source},inv),/CONTINUATION_GITHUB/);
  assert.throws(()=>assertReviewedGitHubEvidence(env,old,fix,{...inv,total_count:101}),/CONTINUATION_GITHUB/);
  assert.throws(()=>assertReviewedGitHubEvidence(env,old,fix,{total_count:2,workflow_runs:[dispatch,{...dispatch,id:114514}]}),/CONTINUATION_GITHUB/);
});

test("the recovery wire keeps actual current SHA under OIDC, not the separately authenticated old stage", async()=>{
  const {recoveryMetadataRequest}=await import("./vm2-native-rotation-witness.mjs");
  const artifactSource="a".repeat(40), observedAtMs=Date.now();
  const e={...env,EXPECTED_CONTRACT_REVISION:"b".repeat(64)};
  const locator={
    sourceCommit:artifactSource,runId:e.VM2_RECOVERY_ARTIFACT_RUN_ID,artifactId:e.VM2_RECOVERY_ARTIFACT_ID,
    activeDeploymentId:e.EXPECTED_ACTIVE_DEPLOYMENT_ID,activeVersionId:e.EXPECTED_ACTIVE_VERSION_ID,
  };
  const approval={artifact:{sourceCommit:artifactSource,runId:locator.runId,artifactId:locator.artifactId},
    binding:{sourceCommit:artifactSource}};
  const evidence={deploymentObservation:{activeDeploymentId:locator.activeDeploymentId,activeVersionId:locator.activeVersionId,
    candidateVersionId:e.STAGED_VERSION_ID,observedAtMs,apiEvidenceSha256:"1".repeat(64)},
    stageProof:{stageRunId:e.EDGE_CATALOG_STAGE_RUN_ID,stageOperationId:e.EDGE_CATALOG_STAGE_OPERATION_ID,
      candidateVersionId:e.STAGED_VERSION_ID,witnessSha256:e.VM2_RECOVERY_WITNESS_SHA256,stageProofSha256:"2".repeat(64),observedAtMs}};
  const request=recoveryMetadataRequest(e,locator,"activate","placement",approval,evidence);
  assert.equal(request.receipt.sourceCommit,current);
  assert.equal(request.artifactSourceCommit,artifactSource);
  assert.deepEqual(request.receipt.stageProof,evidence.stageProof);
  assert.throws(()=>recoveryMetadataRequest({...e,GITHUB_WORKFLOW_SHA:source},locator,"activate","placement",approval,evidence),/UNVERIFIED/);
});
