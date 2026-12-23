import {createHash} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";

const run=promisify(execFile), repo="iFael/mcp-access-stack", repositoryId=1379020190;
const stageSource="f70276023081a64cb43b8b7e1f8ac6d4dfaef4e5", fixSource="3c73ddcd7cb0892c96e44b6e8917d78683d7dc05";
const activationOp="e221fc25-2142-4b4a-bb44-a818471ea1b5";
const planHash="e2c84f0fd80172415baec5b777769485aca8d864554edb0a1d92ef674c1b9be1";
export const reviewedStageWorkflowId=381651247;
const sha=/^[a-f0-9]{40}(?![\s\S])/u, id=/^[1-9][0-9]{0,14}(?![\s\S])/u;
const activationPath=".github/workflows/edge-catalog-activate.yml";
const deny=(phase)=>{throw new Error("EDGE_CATALOG_REVIEWED_CONTINUATION_"+phase);};

export const priorDiff=Object.freeze([
  ["M","tooling/release/activate-edge-catalog.test.mjs"],
  ["M","tooling/release/edge-vm2-recovery-metadata.test.mjs"],
  ["M","tooling/release/vm2-native-rotation-witness.mjs"],
  ["A","tooling/release/vm2-stage-receipt-lines.mjs"],
  ["A","tooling/release/vm2-stage-receipt-lines.test.mjs"],
].map(Object.freeze));
export const continuationDiff=Object.freeze([
  ["M",activationPath],
  ["M","tooling/release/activate-edge-catalog.test.mjs"],
  ["M","tooling/release/edge-vm2-recovery-metadata.mjs"],
  ["M","tooling/release/vm2-native-rotation-witness.mjs"],
  ["A","tooling/release/vm2-reviewed-stage-continuation.mjs"],
  ["A","tooling/release/vm2-reviewed-stage-continuation.test.mjs"],
].map(Object.freeze));

const pinned=Object.freeze({
  EDGE_CATALOG_STAGE_SOURCE_SHA:stageSource, EDGE_CATALOG_STAGE_RUN_ID:"51385270870",
  EDGE_CATALOG_STAGE_OPERATION_ID:"fe848907-b581-4f4e-af9a-a59f2cc1698c",
  STAGED_VERSION_ID:"496703d9-aab5-4bd3-9663-7513bcc4d10f",
  EXPECTED_ACTIVE_DEPLOYMENT_ID:"f2c23650-9cb4-4499-8940-ab6516082516",
  EXPECTED_ACTIVE_VERSION_ID:"5ab857c0-1064-4f17-83d9-6ec8451aae9c",
  VM2_RECOVERY_ARTIFACT_RUN_ID:"51348315889", VM2_RECOVERY_ARTIFACT_ID:"17669413973",
  VM2_RECOVERY_WITNESS_SHA256:"f69dd1635a958a1f0d616369af4384df21adff4789d87e4622f8595b346765a3",
  VM2_STAGE_AUTOMATION_SHA256:"a84c98eb23a1bde7eabae5ab41738fcd455aa48722d9ca1855383d8be1480f82",
});
const actualWorkflowContext=env=>sha.test(env.GITHUB_SHA??"")&&
  env.GITHUB_SHA!==fixSource&&env.GITHUB_SHA!==stageSource&&
  env.GITHUB_SHA===env.EXPECTED_MAIN_SHA&&env.GITHUB_WORKFLOW_SHA===env.GITHUB_SHA&&
  env.GITHUB_REPOSITORY===repo&&env.GITHUB_REPOSITORY_ID===String(repositoryId)&&
  env.GITHUB_REF==="refs/heads/main"&&env.GITHUB_REF_PROTECTED==="true"&&
  env.GITHUB_EVENT_NAME==="workflow_dispatch"&&env.GITHUB_RUN_ATTEMPT==="1"&&id.test(env.GITHUB_RUN_ID??"")&&
  env.GITHUB_WORKFLOW_REF===repo+"/"+activationPath+"@refs/heads/main"&&
  env.EDGE_VM2_REVIEWED_STAGE_CONTINUATION==="true"&&env.EDGE_VM2_ROLLOUT_LANE==="recovery-placement"&&
  env.EDGE_VM2_NATIVE_ROTATION==="false"&&env.EDGE_CATALOG_OPERATION_ID===activationOp;

// The current workflow SHA remains the independently authenticated OIDC SHA.
// This function can resolve an older plan/stage SHA only for the fixed receipt.
export function recoveryPlacementStageSource(env,phase){
  if(!["stage","activate"].includes(phase))deny("TUPLE");
  if(env.EDGE_VM2_REVIEWED_STAGE_CONTINUATION!=="true"){
    if(![undefined,"","false"].includes(env.EDGE_VM2_REVIEWED_STAGE_CONTINUATION)||
        env.EDGE_CATALOG_OPERATION_ID===activationOp||
        phase==="activate"&&env.EDGE_CATALOG_STAGE_SOURCE_SHA!==undefined&&
          env.EDGE_CATALOG_STAGE_SOURCE_SHA!==env.GITHUB_SHA)deny("TUPLE");
    return env.GITHUB_SHA;
  }
  if(phase!=="activate"||!actualWorkflowContext(env)||
      Object.entries(pinned).some(([key,value])=>env[key]!==value))deny("TUPLE");
  return stageSource;
}

export function assertReviewedOriginalPlan(env,raw){
  if(env.EDGE_VM2_REVIEWED_STAGE_CONTINUATION==="true"&&
      createHash("sha256").update(raw).digest("hex")!==planHash)deny("PLAN");
}

function exactDiff(raw,expected){
  if(typeof raw!=="string"||!raw.endsWith("\0"))return false;
  const fields=raw.slice(0,-1).split("\0");
  if(fields.length!==expected.length*2)return false;
  const entries=new Set(expected.map(([s,p])=>s+"\0"+p));
  for(let i=0;i<fields.length;i+=2)if(!entries.delete(fields[i]+"\0"+fields[i+1]))return false;
  return entries.size===0;
}

export function assertReviewedGitEvidence(current,headParents,fixParents,first,last){
  if(!sha.test(current??"")||current===fixSource||current===stageSource||
      headParents!==current+" "+fixSource+"\n"||fixParents!==fixSource+" "+stageSource+"\n"||
      !exactDiff(first,priorDiff)||!exactDiff(last,continuationDiff))deny("LINEAGE");
}

const commonRun=r=>r?.head_branch==="main"&&r.run_attempt===1&&
  r.repository?.id===repositoryId&&r.head_repository?.id===repositoryId;
const exactCi=(r,runId,source)=>commonRun(r)&&r.id===runId&&r.workflow_id===363022257&&
  r.path===".github/workflows/ci.yml"&&r.head_sha===source&&r.event==="push"&&r.status==="completed"&&r.conclusion==="success";
export function assertReviewedGitHubEvidence(env,old,fix,inventory){
  if(!actualWorkflowContext(env)||!exactCi(old,51382743430,stageSource)||!exactCi(fix,51417233906,fixSource)||
      !Number.isSafeInteger(inventory?.total_count)||inventory.total_count<1||inventory.total_count>100||
      !Array.isArray(inventory.workflow_runs)||inventory.workflow_runs.length!==inventory.total_count)deny("GITHUB");
  const matches=inventory.workflow_runs.filter(r=>r?.display_title==="mcp-edge-catalog-"+activationOp);
  const r=matches[0];
  if(matches.length!==1||!commonRun(r)||String(r.id)!==env.GITHUB_RUN_ID||r.workflow_id!==394611931||
      r.head_sha!==env.GITHUB_SHA||r.event!=="workflow_dispatch"||r.path!==activationPath||
      r.status!=="in_progress"||r.conclusion!==null)deny("GITHUB");
}

export async function assertReviewedStageContinuationLineage(env){
  if(!actualWorkflowContext(env))deny("TUPLE");
  const current=env.GITHUB_SHA;
  const git=(...args)=>run("/usr/bin/git",args,{env:{PATH:"/usr/bin:/bin",LC_ALL:"C",
    GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_NO_REPLACE_OBJECTS:"1"},
    timeout:10000,maxBuffer:65536}).then(r=>r.stdout);
  const diff=(a,b)=>git("diff","--name-status","-z","--no-renames","--no-ext-diff",a,b,"--");
  try{
    const [head,old,first,last]=await Promise.all([git("rev-list","-1","--parents","HEAD"),
      git("rev-list","-1","--parents",fixSource),diff(stageSource,fixSource),diff(fixSource,current)]);
    assertReviewedGitEvidence(current,head,old,first,last);
  }catch{deny("LINEAGE");}

  const gh=(endpoint)=>run("/usr/bin/gh",["api","--hostname","github.com","repos/"+repo+"/actions/"+endpoint],{
    env:{PATH:"/usr/bin:/bin",LC_ALL:"C",GH_TOKEN:env.GH_TOKEN,GH_PROMPT_DISABLED:"1",
      GH_NO_UPDATE_NOTIFIER:"1",HOME:env.RUNNER_TEMP,GH_CONFIG_DIR:env.RUNNER_TEMP},
    timeout:15000,maxBuffer:1024*1024}).then(r=>JSON.parse(r.stdout));
  try{
    if(typeof env.GH_TOKEN!=="string"||env.GH_TOKEN.length<20||/[\r\n\0]/u.test(env.GH_TOKEN))deny("GITHUB");
    const [old,fix,inventory]=await Promise.all([gh("runs/51382743430"),gh("runs/51417233906"),
      gh("workflows/394611931/runs?branch=main&event=workflow_dispatch&head_sha="+current+"&per_page=100")]);
    assertReviewedGitHubEvidence(env,old,fix,inventory);
  }catch{deny("GITHUB");}
}
