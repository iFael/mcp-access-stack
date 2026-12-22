import { describe, expect, it } from "@jest/globals";
import { InMemoryMutationReceiptStore, type OperationContext } from "@vs-code-gpt/shared";
import { GitHubReleaseWorkflowOperation, type GitHubReleaseWorkflowInput } from "../../../src/source-control/github-release-workflow-operation.js";
import type { GitHubWorkflowRunRecord } from "../../../src/source-control/github-http-client.js";

const sha="a".repeat(40);
const operationId="11111111-2222-4333-8444-555555555555";
const input:GitHubReleaseWorkflowInput={
  workspaceId:"mcp-access-stack",owner:"iFael",repository:"mcp-access-stack",
  workflow:"edge-f09-guarded-rollout.yml",expectedMainSha:sha,operationId,
};
const context:OperationContext={ownerScope:"trusted:test"};
function setup() {
  let main=sha;
  let authorized=true;
  let dispatched=0;
  let throwOnDispatch=false;
  let runs:(GitHubWorkflowRunRecord & {workflow?:string})[]=[];
  let reportedTotal:number|undefined;
  const receipts=new InMemoryMutationReceiptStore();
  const coordinator=new GitHubReleaseWorkflowOperation({
    receipts,authorize:async()=>authorized,
    client:{
      getMainRef:async()=>({ref:"refs/heads/main",object:{sha:main,type:"commit"}}),
      getTagRef:async(_owner,_repo,tag)=>({ref:"refs/tags/"+tag,object:{sha:main,type:"commit"}}),
      getWorkflowRuns:async(_owner,_repo,workflow)=>{
        const filtered=runs.filter(run=>(run.workflow??input.workflow)===workflow);
        return {total_count:reportedTotal??filtered.length,workflow_runs:filtered};
      },
      getTagPushRuns:async()=>({total_count:reportedTotal??runs.filter(r=>r.event==="push").length,
        workflow_runs:runs.filter(r=>r.event==="push")}),
      dispatchWorkflow:async(_owner,_repo,_workflow,_expected,details)=>{
        dispatched++;
        expect(details.operation_id).toMatch(/^[0-9a-f-]{36}$/);
        if(throwOnDispatch)throw new Error("POST outcome unknown");
      },
    },
  });
  function addRun(overrides:Partial<GitHubWorkflowRunRecord> & {workflow?:string}={}) {
    runs.push({
      id:9921001,workflow_id:555,name:"Guarded f09 Edge contract migration",
      display_title:"mcp-release-"+operationId,
      head_sha:sha,event:"workflow_dispatch",status:"queued",
      conclusion:null,run_attempt:1,...overrides,
    });
  }
  return {coordinator,receipts,addRun,dispatched:()=>dispatched,
    setMain:(s:string)=>{main=s;},setAuthorized:(v:boolean)=>{authorized=v;},
    setThrow:(v:boolean)=>{throwOnDispatch=v;},setTotal:(n:number)=>{reportedTotal=n;}};
}
describe("GitHub release workflow operation using canonical mutation receipts",()=>{
  it("submits at most one fixed workflow and reconciles its runId without another POST",async()=>{
    const f=setup();
    expect(await f.coordinator.dispatch(input,context)).toEqual({status:"submitted",operationId});
    expect(f.dispatched()).toBe(1);
    expect(await f.coordinator.dispatch(input,context)).toEqual({status:"submitted",operationId});
    expect(f.dispatched()).toBe(1);
    expect(await f.coordinator.reconcile(input,context)).toEqual({status:"outcome_unknown",operationId});
    f.addRun();
    expect(await f.coordinator.reconcile(input,context)).toEqual({
      status:"observed",operationId,runId:9921001,state:"queued",conclusion:null,
    });
    expect(f.dispatched()).toBe(1);
  });

  it("never retries after ambiguous network response; reconciles original receipt only",async()=>{
    const f=setup();
    f.setThrow(true);
    expect(await f.coordinator.dispatch(input,context)).toEqual({status:"outcome_unknown",operationId});
    f.setThrow(false);
    expect(await f.coordinator.dispatch(input,context)).toEqual({status:"outcome_unknown",operationId});
    expect(f.dispatched()).toBe(1);
    f.addRun({status:"completed",conclusion:"success"});
    expect(await f.coordinator.reconcile(input,context)).toEqual({
      status:"observed",operationId,runId:9921001,state:"completed",conclusion:"success",
    });
    expect((await f.receipts.get("release-workflow:mcp-access-stack:"+operationId))?.state).toBe("completed");
  });

  it("does not submit when the run inventory is incomplete despite a missing matching run",async()=>{
    const f=setup();
    f.setTotal(1);
    expect(await f.coordinator.dispatch(input,context)).toEqual({status:"outcome_unknown",operationId});
    expect(f.dispatched()).toBe(0);
  });

  it("fails closed for main SHA mismatch, absent gate and changed identity",async()=>{
    const f=setup();
    f.setAuthorized(false);
    await expect(f.coordinator.dispatch(input,context)).rejects.toThrow("not authorized");
    f.setAuthorized(true);
    f.setMain("b".repeat(40));
    expect((await f.coordinator.dispatch(input,context)).status).toBe("outcome_unknown");
    expect(f.dispatched()).toBe(0);
    const changed={...input,expectedMainSha:"b".repeat(40)};
    await expect(f.coordinator.dispatch(changed,context)).rejects.toThrow();
    expect(f.dispatched()).toBe(0);
  });

  it("never attributes a run of the wrong SHA, duplicate, or truncated history",async()=>{
    const f=setup();
    await f.coordinator.dispatch(input,context);
    f.addRun({head_sha:"b".repeat(40)});
    expect((await f.coordinator.reconcile(input,context)).status).toBe("outcome_unknown");
    f.setTotal(100);
    expect((await f.coordinator.reconcile(input,context)).status).toBe("outcome_unknown");
    expect(f.dispatched()).toBe(1);
  });

  it("bootstraps an existing guarded release-tag workflow exactly once and reconciles by UUID",async()=>{
    const f=setup();
    const bootstrap={...input,workflow:"release-tag-bootstrap.yml" as const,
      tag:"v1.1.0-beta.90"};
    expect((await f.coordinator.dispatch(bootstrap,context)).status).toBe("submitted");
    expect((await f.coordinator.dispatch(bootstrap,context)).status).toBe("submitted");
    expect(f.dispatched()).toBe(1);
    f.addRun({name:"Release tag bootstrap",workflow:"release-tag-bootstrap.yml",status:"completed",conclusion:"success"});
    expect(await f.coordinator.reconcile(bootstrap,context)).toMatchObject({
      status:"observed",runId:9921001,conclusion:"success",
    });
    await expect(f.coordinator.dispatch({...bootstrap,tag:"v1.1.0-beta.91"},context))
      .rejects.toThrow();
    expect(f.dispatched()).toBe(1);
  });

  it("dispatches public release once only after successful same-operation bootstrap and pinned tag",async()=>{
    const f=setup();
    const release={...input,workflow:"release.yml" as const,tag:"v1.1.0-beta.90",
      bootstrapOperationId:operationId};
    expect((await f.coordinator.dispatch(release,context)).status).toBe("outcome_unknown");
    expect(f.dispatched()).toBe(0);
    f.addRun({workflow:"release-tag-bootstrap.yml",name:"Release tag bootstrap",
      status:"completed",conclusion:"success"});
    expect((await f.coordinator.dispatch(release,context)).status).toBe("submitted");
    expect((await f.coordinator.dispatch(release,context)).status).toBe("submitted");
    expect(f.dispatched()).toBe(1);
    f.addRun({workflow:"release.yml",id:9921002,name:"Public release",
      status:"completed",conclusion:"success"});
    expect(await f.coordinator.reconcile(release,context)).toMatchObject({
      status:"observed",runId:9921002,state:"completed",conclusion:"success",
    });
    expect(f.dispatched()).toBe(1);
  });

  it("proves public dispatch using distinct Oracle step operation IDs",async()=>{
    const f=setup();
    const publicOperationId="11111111-2222-4333-8444-555555555556";
    const release={...input,workflow:"release.yml" as const,tag:"v1.1.0-beta.90",
      bootstrapOperationId:operationId,operationId:publicOperationId};
    f.addRun({workflow:"release-tag-bootstrap.yml",name:"Release tag bootstrap",
      status:"completed",conclusion:"success",
      display_title:"mcp-release-"+operationId});
    expect((await f.coordinator.dispatch(release,context)).status).toBe("submitted");
    expect(f.dispatched()).toBe(1);
    f.addRun({workflow:"release.yml",name:"Public release",id:9921002,
      display_title:"mcp-release-"+publicOperationId,status:"completed",conclusion:"success"});
    expect(await f.coordinator.reconcile(release,context)).toMatchObject({
      status:"observed",operationId:publicOperationId,runId:9921002,
      state:"completed",conclusion:"success",
    });
    await expect(f.coordinator.dispatch({...release,bootstrapOperationId:
      "11111111-2222-4333-8444-555555555557"},context)).rejects.toThrow();
    expect(f.dispatched()).toBe(1);
  });

  it("rejects dispatch with no trusted bootstrap operationId",async()=>{
    const f=setup();
    await expect(f.coordinator.dispatch({...input,workflow:"release.yml",
      tag:"v1.1.0-beta.90"},context)).rejects.toThrow("bootstrap operation identity");
    expect(f.dispatched()).toBe(0);
  });

  it("does not dispatch public release when a tag-push run already exists",async()=>{
    const f=setup();
    const release={...input,workflow:"release.yml" as const,tag:"v1.1.0-beta.90",
      bootstrapOperationId:operationId};
    f.addRun({workflow:"release.yml",name:"Public release",event:"push",
      head_branch:release.tag,status:"completed",conclusion:"success"});
    expect((await f.coordinator.dispatch(release,context)).status).toBe("outcome_unknown");
    expect(await f.coordinator.reconcile(release,context)).toMatchObject({
      status:"observed",runId:9921001,conclusion:"success",
    });
    expect(f.dispatched()).toBe(0);
  });

  it("does not duplicate same public tag with a different operationId",async()=>{
    const f=setup();
    const release={...input,workflow:"release.yml" as const,tag:"v1.1.0-beta.90",
      bootstrapOperationId:operationId};
    f.addRun({workflow:"release-tag-bootstrap.yml",status:"completed",
      name:"Release tag bootstrap",conclusion:"success"});
    expect((await f.coordinator.dispatch(release,context)).status).toBe("submitted");
    await expect(f.coordinator.dispatch({...release,
      operationId:"11111111-2222-4333-8444-555555555556"},context)).rejects.toThrow();
    expect(f.dispatched()).toBe(1);
  });

  it("does not dispatch public release when bootstrap failed, is pending or tag drifted",async()=>{
    const f=setup();
    const release={...input,workflow:"release.yml" as const,tag:"v1.1.0-beta.90",
      bootstrapOperationId:operationId};
    f.addRun({workflow:"release-tag-bootstrap.yml",status:"in_progress",name:"Release tag bootstrap"});
    expect((await f.coordinator.dispatch(release,context)).status).toBe("outcome_unknown");
    f.setMain("b".repeat(40));
    expect((await f.coordinator.dispatch(release,context)).status).toBe("outcome_unknown");
    expect(f.dispatched()).toBe(0);
  });

  it("never accepts a stale tag, a main-push run, or duplicate tag-push runs",async()=>{
    const f=setup();
    const release={...input,workflow:"release.yml" as const,tag:"v1.1.0-beta.90",
      bootstrapOperationId:operationId};
    f.addRun({workflow:"release.yml",event:"push",head_branch:"main",status:"completed",conclusion:"success"});
    expect((await f.coordinator.reconcile(release,context)).status).toBe("outcome_unknown");
    f.addRun({workflow:"release.yml",id:9921002,event:"push",head_branch:release.tag,
      status:"completed",conclusion:"success"});
    expect((await f.coordinator.reconcile(release,context)).status).toBe("observed");
    f.addRun({workflow:"release.yml",id:9921003,event:"push",head_branch:release.tag,
      status:"completed",conclusion:"success"});
    expect((await f.coordinator.reconcile(release,context)).status).toBe("outcome_unknown");
    f.setMain("b".repeat(40));
    expect((await f.coordinator.reconcile(release,context)).status).toBe("outcome_unknown");
    expect(f.dispatched()).toBe(0);
  });

  it("rejects reserved Oracle/Companion tags and missing public tag",async()=>{
    const f=setup();
    await expect(f.coordinator.dispatch({...input,workflow:"release.yml"},context))
      .rejects.toThrow("Invalid pinned");
    await expect(f.coordinator.dispatch({...input,workflow:"release.yml",tag:"v1.1.0-companion.7"},context))
      .rejects.toThrow("Invalid pinned");
    await expect(f.coordinator.dispatch({...input,workflow:"release.yml",tag:"v1.1.0-oracle.4"},context))
      .rejects.toThrow("Invalid pinned");
    expect(f.dispatched()).toBe(0);
  });

  it("publishes Oracle-only from the exact approved reserved tag and reconciles only its typed run",async()=>{
    const f=setup();
    const bootstrap={...input,workflow:"release-tag-bootstrap.yml" as const,tag:"v1.1.0-oracle.1"};
    const publish={...bootstrap,workflow:"oracle-linux-only-distribution.yml",ciRunId:123,
      bootstrapOperationId:operationId,operationId:"11111111-2222-4333-8444-555555555556"} as GitHubReleaseWorkflowInput;
    expect((await f.coordinator.dispatch(publish,context)).status).toBe("outcome_unknown");
    expect(f.dispatched()).toBe(0);
    expect((await f.coordinator.dispatch(bootstrap,context)).status).toBe("submitted");
    f.addRun({workflow:"release-tag-bootstrap.yml",status:"completed",conclusion:"success"});
    expect((await f.coordinator.dispatch(publish,context)).status).toBe("submitted");
    expect((await f.coordinator.dispatch(publish,context)).status).toBe("submitted");
    expect(f.dispatched()).toBe(2);
    f.addRun({workflow:publish.workflow,display_title:"oracle-linux "+publish.tag+" @ "+sha});
    expect((await f.coordinator.reconcile(publish,context)).status).toBe("outcome_unknown");
    f.addRun({workflow:publish.workflow,display_title:"oracle-linux "+publish.tag+" @ "+sha+" ["+publish.operationId+"]",
      status:"completed",conclusion:"success"});
    expect(await f.coordinator.reconcile(publish,context)).toMatchObject({status:"observed",conclusion:"success"});
    await expect(f.coordinator.dispatch({...publish,operationId:"11111111-2222-4333-8444-555555555557"},context)).rejects.toThrow();
    expect(f.dispatched()).toBe(2);
    await expect(f.coordinator.reconcile({...publish,ciRunId:124},context)).rejects.toThrow();
  });

  it("rejects unbound Oracle-only runs, wrong bootstrap tags and existing legacy publications",async()=>{
    const f=setup();
    const bootstrap={...input,workflow:"release-tag-bootstrap.yml" as const,tag:"v1.1.0-oracle.1"};
    const publish={...bootstrap,workflow:"oracle-linux-only-distribution.yml" as const,ciRunId:123,
      bootstrapOperationId:operationId,operationId:"11111111-2222-4333-8444-555555555556"};
    f.addRun({workflow:publish.workflow,display_title:"oracle-linux "+publish.tag+" @ "+sha+" ["+publish.operationId+"]",
      status:"completed",conclusion:"success"});
    expect((await f.coordinator.reconcile(publish,context)).status).toBe("outcome_unknown");
    expect(f.dispatched()).toBe(0);
    const g=setup();
    await g.coordinator.dispatch({...bootstrap,tag:"v1.1.0-oracle.2"},context);
    g.addRun({workflow:bootstrap.workflow,status:"completed",conclusion:"success"});
    expect((await g.coordinator.dispatch(publish,context)).status).toBe("outcome_unknown");
    expect(g.dispatched()).toBe(1);
    const h=setup();
    await h.coordinator.dispatch(bootstrap,context);
    h.addRun({workflow:bootstrap.workflow,status:"completed",conclusion:"success"});
    h.addRun({workflow:publish.workflow,display_title:"oracle-linux "+publish.tag+" @ "+sha});
    expect((await h.coordinator.dispatch(publish,context)).status).toBe("outcome_unknown");
    expect(h.dispatched()).toBe(1);
  });

  it("rejects unlisted workflows and missing owner identity",async()=>{
    const f=setup();
    await expect(f.coordinator.dispatch({...input,workflow:"release.yml" as never},context))
      .rejects.toThrow("Invalid pinned");
    await expect(f.coordinator.dispatch(input,{})).rejects.toThrow("Invalid pinned");
    expect(f.dispatched()).toBe(0);
  });
});

describe("Edge catalog workflows",()=>{
  function edgeSetup(){
    const calls:{workflow:string;details:Record<string,string>}[]=[];
    let runs:(GitHubWorkflowRunRecord & {workflow:string})[]=[];
    const coordinator=new GitHubReleaseWorkflowOperation({
      receipts:new InMemoryMutationReceiptStore(),authorize:async()=>true,
      client:{
        getMainRef:async()=>({ref:"refs/heads/main",object:{sha,type:"commit"}}),
        getWorkflowRuns:async(_owner,_repo,workflow)=>{
          const filtered=runs.filter(run=>run.workflow===workflow);
          return {total_count:filtered.length,workflow_runs:filtered};
        },
        dispatchWorkflow:async(_owner,_repo,workflow,_expected,details)=>{calls.push({workflow,details});},
      },
    });
    const addRun=(workflow:string,title:string)=>runs.push({workflow,id:4242001,workflow_id:7,name:workflow,
      display_title:title,head_sha:sha,event:"workflow_dispatch",status:"completed",conclusion:"success",run_attempt:1});
    return {coordinator,calls,addRun};
  }
  const edge={workspaceId:"mcp-access-stack",owner:"iFael",repository:"mcp-access-stack",expectedMainSha:sha,operationId};

  it("runs GET-only Cloudflare inventory at most once and reconciles by pinned operation ID",async()=>{
    const f=edgeSetup();
    const inventory:GitHubReleaseWorkflowInput={...edge,workflow:"cloudflare-version-inventory.yml"};
    expect(await f.coordinator.dispatch(inventory,context)).toEqual({status:"submitted",operationId});
    expect(await f.coordinator.dispatch(inventory,context)).toEqual({status:"submitted",operationId});
    expect(f.calls).toEqual([{workflow:"cloudflare-version-inventory.yml",details:{operation_id:operationId}}]);
    // A different workflow's run or an ordinary manual run is not the receipt's run.
    f.addRun("cloudflare-version-inventory.yml","Cloudflare Worker versions inventory (GET only)");
    expect(await f.coordinator.reconcile(inventory,context)).toEqual({status:"outcome_unknown",operationId});
    const fresh=edgeSetup();
    fresh.addRun("cloudflare-version-inventory.yml","mcp-cloudflare-inventory-"+operationId);
    expect(await fresh.coordinator.reconcile(inventory,context)).toEqual({
      status:"observed",operationId,runId:4242001,state:"completed",conclusion:"success",
    });
  });

  it("fails closed for Cloudflare inventory when the pinned main changes",async()=>{
    const f=edgeSetup();
    const inventory:GitHubReleaseWorkflowInput={...edge,workflow:"cloudflare-version-inventory.yml"};
    await expect(f.coordinator.dispatch({...inventory,tag:"v1.0.0"},context))
      .rejects.toMatchObject({code:"INVALID_ARGUMENT"});
    expect(f.calls).toHaveLength(0);
  });

  it("dispatches real credential qualification once and reconciles its exact run",async()=>{
    const f=edgeSetup();
    const qualification:GitHubReleaseWorkflowInput={...edge,workflow:"github-credential-qualification.yml"};
    await expect(f.coordinator.dispatch({...qualification,repository:"other"},context)).rejects.toMatchObject({code:"INVALID_ARGUMENT"});
    expect(await f.coordinator.dispatch(qualification,context)).toEqual({status:"submitted",operationId});
    expect(await f.coordinator.dispatch(qualification,context)).toEqual({status:"submitted",operationId});
    expect(f.calls).toEqual([{workflow:"github-credential-qualification.yml",details:{operation_id:operationId}}]);
    f.addRun("github-credential-qualification.yml","mcp-github-credential-"+operationId);
    expect(await f.coordinator.reconcile(qualification,context)).toEqual({
      status:"observed",operationId,runId:4242001,state:"completed",conclusion:"success",
    });
  });
  it("binds an exact VM2 rotation to the original receipt and refuses changed pins",async()=>{
    const f=edgeSetup();
    const stage:GitHubReleaseWorkflowInput={...edge,workflow:"edge-cas-candidate-stage.yml",
      vm2RolloutLane:"native",vm2NativeRotation:true,expectedContractRevision:"b".repeat(64),
      expectedActiveDeploymentId:"11111111-2222-4333-8444-555555555556",
      expectedActiveVersionId:"11111111-2222-4333-8444-555555555557"};
    await expect(f.coordinator.dispatch({...stage,owner:"other"},context)).rejects.toMatchObject({code:"INVALID_ARGUMENT"});
    expect(await f.coordinator.dispatch(stage,context)).toEqual({status:"submitted",operationId});
    expect(f.calls).toEqual([{workflow:stage.workflow,details:{operation_id:operationId,
      vm2_rollout_lane:"native",vm2_native_rotation:"true",expected_contract_revision:stage.expectedContractRevision,
      expected_active_deployment_id:stage.expectedActiveDeploymentId,expected_active_version_id:stage.expectedActiveVersionId}}]);
    await expect(f.coordinator.reconcile({...stage,expectedActiveVersionId:"11111111-2222-4333-8444-555555555558"},context)).rejects.toBeDefined();
    await expect(f.coordinator.reconcile({...stage,vm2AcquireOnly:true},context)).rejects.toBeDefined();
    f.addRun(stage.workflow,"mcp-edge-stage-"+operationId);
    expect((await f.coordinator.reconcile(stage,context)).status).toBe("observed");
    const fresh=edgeSetup();fresh.addRun(stage.workflow,"mcp-edge-stage-"+operationId);
    expect((await fresh.coordinator.reconcile(stage,context)).status).toBe("outcome_unknown");
    expect(f.calls).toHaveLength(1);
  });
  it("forwards the stage run id to the activation and finds each run by its own title",async()=>{
    const f=edgeSetup();
    const activation:GitHubReleaseWorkflowInput={...edge,workflow:"edge-catalog-activate.yml",stageRunId:40033066092};
    expect(await f.coordinator.dispatch(activation,context)).toEqual({status:"submitted",operationId});
    expect(f.calls).toEqual([{workflow:"edge-catalog-activate.yml",
      details:{operation_id:operationId,stage_run_id:"40033066092"}}]);
    // A release-style title must not be mistaken for the activation run.
    f.addRun("edge-catalog-activate.yml","mcp-release-"+operationId);
    expect((await f.coordinator.reconcile(activation,context)).status).toBe("outcome_unknown");
    const g=edgeSetup();
    g.addRun("edge-catalog-activate.yml","mcp-edge-catalog-"+operationId);
    expect(await g.coordinator.reconcile(activation,context)).toEqual({
      status:"observed",operationId,runId:4242001,state:"completed",conclusion:"success"});
    for (const [workflow,title] of [["edge-cas-candidate-stage.yml","mcp-edge-stage-"],
      ["edge-catalog-recover-prepare.yml","mcp-edge-catalog-recovery-"]] as const) {
      const h=edgeSetup();
      h.addRun(workflow,title+operationId);
      expect((await h.coordinator.reconcile({...edge,workflow},context)).status).toBe("observed");
    }
  });

  it("forwards the CI run id to the companion publication and finds its run by title",async()=>{
    const f=edgeSetup();
    const publish:GitHubReleaseWorkflowInput={...edge,workflow:"companion-only-distribution.yml",ciRunId:40612230756};
    expect(await f.coordinator.dispatch(publish,context)).toEqual({status:"submitted",operationId});
    expect(f.calls).toEqual([{workflow:"companion-only-distribution.yml",
      details:{operation_id:operationId,ci_run_id:"40612230756"}}]);
    // The same operation never dispatches twice.
    expect(await f.coordinator.dispatch(publish,context)).toEqual({status:"submitted",operationId});
    expect(f.calls).toHaveLength(1);
    // A manual run's title is not this operation's run.
    f.addRun("companion-only-distribution.yml","publish companion CI-40612230756 @ "+sha);
    expect((await f.coordinator.reconcile(publish,context)).status).toBe("outcome_unknown");
    const g=edgeSetup();
    g.addRun("companion-only-distribution.yml","mcp-companion-publish-"+operationId);
    expect(await g.coordinator.reconcile(publish,context)).toEqual({
      status:"observed",operationId,runId:4242001,state:"completed",conclusion:"success"});
  });

  it("refuses a companion publication without CI run id and a CI run id elsewhere",async()=>{
    const f=edgeSetup();
    await expect(f.coordinator.dispatch({...edge,workflow:"companion-only-distribution.yml"},context))
      .rejects.toMatchObject({code:"INVALID_ARGUMENT"});
    await expect(f.coordinator.dispatch({...edge,workflow:"edge-cas-candidate-stage.yml",ciRunId:1},context))
      .rejects.toMatchObject({code:"INVALID_ARGUMENT"});
    expect(f.calls).toHaveLength(0);
  });

  it("refuses an activation without stage run id and a stage run id elsewhere",async()=>{
    const f=edgeSetup();
    await expect(f.coordinator.dispatch({...edge,workflow:"edge-catalog-activate.yml"},context))
      .rejects.toMatchObject({code:"INVALID_ARGUMENT"});
    await expect(f.coordinator.dispatch({...edge,workflow:"edge-cas-candidate-stage.yml",stageRunId:1},context))
      .rejects.toMatchObject({code:"INVALID_ARGUMENT"});
    expect(f.calls).toHaveLength(0);
  });
});
