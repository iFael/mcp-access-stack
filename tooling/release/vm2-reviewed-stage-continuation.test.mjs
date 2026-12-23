import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {test} from "node:test";

const current="c".repeat(40), runId="51423456789";
const source="f70276023081a64cb43b8b7e1f8ac6d4dfaef4e5", fix="3c73ddcd7cb0892c96e44b6e8917d78683d7dc05";
const parent="479fa233526b58f9099a0096d99dd1eaa1a3bfa0";
const failedOp="e221fc25-2142-4b4a-bb44-a818471ea1b5", op="7ffad7f1-89f2-4604-99da-b99d35cd64f3";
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
  assert.match(workflow,/fetch-depth:.*vm2_reviewed_stage_continuation.*4.*1/);
  assert.match(workflow,/assertReviewedStageContinuationLineage/);
  assert.ok(workflow.includes('reviewed_operation="'+op+'"'));
  assert.ok(workflow.includes('[[ "$OPERATION_ID" != "'+failedOp+'" ]]'));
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
  for(const reviewed of ["true","false"]){
    assert.throws(()=>recoveryPlacementStageSource({...env,EDGE_VM2_REVIEWED_STAGE_CONTINUATION:reviewed,
      EDGE_CATALOG_OPERATION_ID:failedOp},"activate"),/CONTINUATION_TUPLE/);
  }
  assert.throws(()=>recoveryPlacementStageSource({...env,GITHUB_SHA:parent,GITHUB_WORKFLOW_SHA:parent,EXPECTED_MAIN_SHA:parent},
    "activate"),/CONTINUATION_TUPLE/);
});

test("exact local DAG and complete NUL diff permit only reviewed tooling workflow delta", async()=>{
  const {assertReviewedGitEvidence,priorDiff,continuationDiff,repairDiff,repairBlobPins}=await import("./vm2-reviewed-stage-continuation.mjs");
  const encode=rows=>rows.flat().join("\0")+"\0";
  const listing=repairDiff.map(([,path])=>"100644 blob "+(repairBlobPins[path]??"a".repeat(40))+"\t"+path+"\0").join("");
  const argumentsFor=[current,current+" "+parent+"\n",parent+" "+fix+"\n",fix+" "+source+"\n",
    encode(priorDiff),encode(continuationDiff),encode(repairDiff),listing];
  assert.doesNotThrow(()=>assertReviewedGitEvidence(...argumentsFor));
  const bad=[
    [1,current+" "+parent+" "+"d".repeat(40)+"\n"],[1,current+" "+fix+"\n"],
    [2,parent+" "+"e".repeat(40)+"\n"],[3,fix+" "+"e".repeat(40)+"\n"],
    [4,argumentsFor[4]+encode([priorDiff[0]])],[5,argumentsFor[5].slice(0,-1)],[5,encode(continuationDiff.slice(1))],
    [6,encode(repairDiff.map(([s,p],i)=>[i===0?"T":s,p]))],[6,encode(repairDiff.slice(1))],
    [6,argumentsFor[6]+"M\0services/mcp-edge-gateway/src/index.ts\0"],[6,argumentsFor[6]+"D\0package-lock.json\0"],
    [7,listing.replace(repairBlobPins[repairDiff[0][1]],"b".repeat(40))],
    [7,listing.replace("100644 blob","100755 blob")],
    [7,listing.slice(0,-1)],
  ];
  for(const [index,value] of bad){
    const mutation=argumentsFor.with(index,value);
    assert.throws(()=>assertReviewedGitEvidence(...mutation),/CONTINUATION_LINEAGE/);
  }
});

test("one authenticated dispatch across main and exact historical and current canonical CI are required", async()=>{
  const {assertReviewedGitHubEvidence}=await import("./vm2-reviewed-stage-continuation.mjs");
  const base={head_branch:"main",run_attempt:1,repository:{id:1379020190},head_repository:{id:1379020190}};
  const ci={...base,workflow_id:363022257,event:"push",path:".github/workflows/ci.yml",status:"completed",conclusion:"success"};
  const old={...ci,id:51382743430,head_sha:source},fixed={...ci,id:51417233906,head_sha:fix};
  const prior={...ci,id:51424495682,head_sha:parent};
  const currentCheck={...ci,id:51428495682,head_sha:current};
  const currentCi={total_count:1,workflow_runs:[currentCheck]};
  const dispatch={...base,id:Number(runId),workflow_id:394611931,event:"workflow_dispatch",
    path:".github/workflows/edge-catalog-activate.yml",status:"in_progress",conclusion:null,head_sha:current,display_title:"mcp-edge-catalog-"+op};
  const failed={...dispatch,id:51426556240,head_sha:parent,display_title:"mcp-edge-catalog-"+failedOp,
    status:"completed",conclusion:"failure"};
  const inv={total_count:2,workflow_runs:[dispatch,failed]};
  const args=[env,old,fixed,prior,currentCi,inv];
  assert.doesNotThrow(()=>assertReviewedGitHubEvidence(...args));
  const list=r=>({total_count:1,workflow_runs:[r]});
  const bad=[
    [0,{...env,EDGE_CATALOG_OPERATION_ID:failedOp}],[1,{...old,conclusion:"failure"}],[2,{...fixed,head_sha:source}],
    [3,{...prior,id:prior.id+1}],[4,list({...currentCheck,head_sha:parent})],[4,list({...currentCheck,run_attempt:2})],
    [4,list({...currentCheck,workflow_id:1})],[4,list({...currentCheck,head_repository:{id:1}})],
    [4,list({...currentCheck,conclusion:"failure"})],[4,{...currentCi,total_count:101}],
    [5,{...inv,total_count:101}],[5,list({...dispatch,head_sha:parent})],
    [5,{total_count:2,workflow_runs:[dispatch,{...dispatch,id:114514,head_sha:parent}]}],
  ];
  for(const [index,value] of bad)assert.throws(()=>assertReviewedGitHubEvidence(...args.with(index,value)),/CONTINUATION_GITHUB/);
});

test("reviewed archive uses the preflight URL and fails closed on attempt or byte drift", async()=>{
  const {observeSuccessfulStage}=await import("./vm2-native-rotation-witness.mjs");
  const stageId=receipt.EDGE_CATALOG_STAGE_RUN_ID;
  const endpoint="repos/iFael/mcp-access-stack/actions/runs/"+stageId;
  const path=".github/workflows/edge-cas-candidate-stage.yml";
  const stage={id:Number(stageId),workflow_id:381651247,head_sha:source,head_branch:"main",event:"workflow_dispatch",
    status:"completed",conclusion:"success",path,display_title:"mcp-edge-stage-"+receipt.EDGE_CATALOG_STAGE_OPERATION_ID,
    repository:{id:1379020190},head_repository:{id:1379020190}};
  const context={...env,GH_TOKEN:"synthetic-no-network-token"};
  const locator={sourceCommit:source,runId:receipt.VM2_RECOVERY_ARTIFACT_RUN_ID,artifactId:receipt.VM2_RECOVERY_ARTIFACT_ID,
    activeDeploymentId:receipt.EXPECTED_ACTIVE_DEPLOYMENT_ID,activeVersionId:receipt.EXPECTED_ACTIVE_VERSION_ID};
  for(const [attempts,memberSize,expected] of [
    [[2],null,[endpoint]],
    [["1"],null,[endpoint]],
    [[1,2],null,[endpoint,endpoint+"/logs",endpoint]],
    [[1,1],87977,[endpoint,endpoint+"/logs",endpoint,"unzip"]],
    [[1,1],87978,[endpoint,endpoint+"/logs",endpoint,"unzip"]],
  ]){
    const calls=[];
    let signal;
    const exec=async(command,args,options)=>{
      if(command==="/usr/bin/unzip"){
        calls.push("unzip");
        assert.equal(args.at(-1),"0_stage.txt");
        assert.equal(options.maxBuffer,87978);
        return {stdout:Buffer.alloc(memberSize)};
      }
      assert.equal(command,"/usr/bin/gh");
      assert.deepEqual(args.slice(0,3),["api","--hostname","github.com"]);
      signal??=options.signal;
      assert.ok(signal instanceof AbortSignal);
      assert.equal(options.signal,signal);
      calls.push(args[3]);
      if(args[3]===endpoint+"/logs"){
        assert.equal(options.encoding,"buffer");
        return {stdout:Buffer.from("synthetic archive")};
      }
      assert.equal(args[3],endpoint);
      return {stdout:JSON.stringify({...stage,run_attempt:attempts[calls.filter(path=>path===endpoint).length-1]})};
    };
    await assert.rejects(observeSuccessfulStage(context,locator,true,true,exec),/EDGE_VM2_ROTATION_WITNESS_UNVERIFIED/);
    assert.deepEqual(calls,expected);
  }
});

test("the recovery wire binds the current SHA, exact receipt and fresh observations", async t=>{
  const {recoveryMetadataRequest,verifyRecoveryMetadataReply}=await import("./vm2-native-rotation-witness.mjs");
  const artifactSource="a".repeat(40), observedAtMs=Date.now();
  t.mock.method(Date,"now",()=>observedAtMs);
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
  assert.equal(request.receipt.activationOperationId,op);
  assert.notEqual(request.receipt.activationOperationId,request.receipt.stageOperationId);
  assert.equal(request.artifactSourceCommit,artifactSource);
  assert.deepEqual(request.receipt.stageProof,evidence.stageProof);
  assert.throws(()=>recoveryMetadataRequest({...e,GITHUB_WORKFLOW_SHA:source},locator,"activate","placement",approval,evidence),/UNVERIFIED/);
  for(const key of ["deploymentObservation","stageProof"]){
    for(const time of [observedAtMs-60_000,observedAtMs+1]){
      assert.throws(()=>recoveryMetadataRequest(e,locator,"activate","placement",approval,
        {...evidence,[key]:{...evidence[key],observedAtMs:time}}),/UNVERIFIED/);
    }
  }
  const witness={activeDeploymentId:locator.activeDeploymentId,activeVersionId:locator.activeVersionId,
    catalogContractRevision:request.catalogContractRevision,priorIntent:{},priorIntentSha256:"3".repeat(64),
    terminal:{},consent:{},placementWitness:{}};
  const reply={version:1,request:structuredClone(request),witness};
  assert.equal(verifyRecoveryMetadataReply(reply,request),witness);
  for(const change of [
    r=>r.request.receipt.sourceCommit=source,r=>r.request.receipt.activationOperationId=failedOp,
    r=>r.request.receipt.stageProof.stageProofSha256="4".repeat(64),
    r=>r.request.receipt.deploymentObservation.observedAtMs--,r=>r.witness.activeVersionId=r.request.receipt.candidateVersionId,
    r=>r.witness.placementWitness=null,
  ]){
    const changed=structuredClone(reply);change(changed);
    assert.throws(()=>verifyRecoveryMetadataReply(changed,request),/UNVERIFIED/);
  }
});
