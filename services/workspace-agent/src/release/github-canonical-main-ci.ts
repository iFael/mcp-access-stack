import {parseOracleSourceResult,type OracleCanonicalMainCiProof} from "@mcp-access-stack/update-control-contract";
import type {OperationContext} from "@vs-code-gpt/shared";
import type {GitHubApiClient,GitHubWorkflowApiClient} from "../source-control/github-http-client.js";

type ReadClient=Pick<GitHubApiClient,"getRepository"|"readRepositoryResource"> & Pick<GitHubWorkflowApiClient,"getMainRef">;
const NAME="iFael/mcp-access-stack", ID=1379020190, PATH=".github/workflows/ci.yml";
const positive=(v:unknown):v is number=>typeof v==="number" && Number.isSafeInteger(v) && v>0;
const obj=(v:unknown):Record<string,unknown>=>{
  if(!v || typeof v!=="object" || Array.isArray(v))throw new Error("CANONICAL_CI_INVALID");
  return v as Record<string,unknown>;
};
const deny=():never=>{throw new Error("CANONICAL_CI_UNVERIFIED");};

/** Fixed GET-only inspection using the enrolled agent's existing audited
 * repository-read capability. The public github_read projection deliberately
 * cannot prove repo/head_repo IDs or exhaustive total_count; do not use it. */
export async function inspectCanonicalMainCi(
  client:ReadClient,owner:string,repository:string,sha:string,context?:OperationContext,
):Promise<OracleCanonicalMainCiProof>{
  if(owner+"/"+repository!==NAME || sha.length!==40 || !/^[a-f0-9]{40}$/u.test(sha) ||
     !client.readRepositoryResource || typeof client.getRepository!=="function")return deny();
  const read=(path:readonly(string|number)[],query:Record<string,string>={})=>
    client.readRepositoryResource!(owner,repository,path,query,context);
  const assertRepo=(value:unknown)=>{
    const repo=obj(value);
    if(repo.id!==ID || repo.full_name!==NAME)return deny();
  };
  const confirmRepo=async()=>{
    const canonicalRepo=obj(await client.getRepository(owner,repository,context));
    assertRepo(canonicalRepo);
    if(canonicalRepo.default_branch!=="main" || canonicalRepo.fork!==false)return deny();
  };
  await confirmRepo();
  const confirmHead=async()=>{
    const r=await client.getMainRef(owner,repository,context);
    if(r.ref!=="refs/heads/main" || r.object?.type!=="commit" || r.object.sha!==sha)return deny();
  };
  await confirmHead();
  const w=obj(await read(["actions","workflows","ci.yml"]));
  if(w.path!==PATH || w.state!=="active" || !positive(w.id))return deny();
  const workflowId=w.id;
  const project=(value:unknown)=>{
    const row=obj(value);
    assertRepo(row.repository);assertRepo(row.head_repository);
    if(!positive(row.id) || !positive(row.run_number) || !positive(row.run_attempt) ||
       row.workflow_id!==workflowId || row.path!==PATH || row.head_sha!==sha ||
       row.head_branch!=="main" || row.event!=="push" ||
       typeof row.status!=="string" ||
       (row.conclusion!==null && typeof row.conclusion!=="string"))return deny();
    return {runId:row.id,runNumber:row.run_number,runAttempt:row.run_attempt,status:row.status,conclusion:row.conclusion};
  };
  const inventory=async()=>{
    const result=obj(await read(["actions","workflows","ci.yml","runs"],
      {branch:"main",event:"push",head_sha:sha,page:"1",per_page:"100"}));
    // Single bounded/exhaustive page only; a full page, truncation, duplicate
    // or unknown total is an explicit NO-GO, never a partial positive.
    if(!positive(result.total_count) || result.total_count>=100 ||
       !Array.isArray(result.workflow_runs) || result.workflow_runs.length!==result.total_count)return deny();
    const list=result.workflow_runs.map(project).sort((a,b)=>b.runNumber-a.runNumber);
    if(new Set(list.map(r=>r.runId)).size!==list.length ||
       new Set(list.map(r=>r.runNumber)).size!==list.length)return deny();
    return list;
  };
  const list=await inventory(), latest=list[0]!;
  if(latest.status!=="completed" || latest.conclusion!=="success")return deny();
  if(JSON.stringify(project(await read(["actions","runs",latest.runId])))!==JSON.stringify(latest))return deny();
  if(JSON.stringify(await inventory())!==JSON.stringify(list))return deny();
  const [sameWorkflow]=await Promise.all([read(["actions","workflows","ci.yml"]),confirmRepo()]);
  const latestWorkflow=obj(sameWorkflow);
  if(latestWorkflow.id!==workflowId || latestWorkflow.path!==PATH || latestWorkflow.state!=="active")return deny();
  await confirmHead();
  const proof={repositoryId:ID,headRepositoryId:ID,workflowId,workflowPath:PATH,
    ...latest,headSha:sha,headBranch:"main",event:"push",inventoryCount:list.length,mainHead:sha};
  return parseOracleSourceResult("read_canonical_main_ci",proof) as OracleCanonicalMainCiProof;
}
