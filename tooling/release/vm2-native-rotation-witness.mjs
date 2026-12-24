import {readVm2AutomationBindings,vm2AutomationCommitment} from "./edge-vm2-launch-rollout.mjs";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { compareWorkerVersions } from "./compare-cloudflare-worker-versions.mjs";
const run = promisify(execFile);
import { readFinalVm2OffArtifact } from "../../deploy/linux/read-final-vm2-off-artifact.mjs";
import {composeRecoveryPlacementMetadata,expectedVm2BindingDelta} from "./edge-vm2-recovery-metadata.mjs";
import { readVm2StageReceiptLines } from "./vm2-stage-receipt-lines.mjs";
import {assertReviewedOriginalPlan,recoveryPlacementStageSource,reviewedStageWorkflowId} from "./vm2-reviewed-stage-continuation.mjs";

const ORIGIN = "https://mcp-access-stack.rafaeldamasio77.workers.dev";
const ROUTE = ORIGIN + "/internal/vm2-native/v1/rotation-receipt";
const AUDIENCE = "mcp-vm2-native-rotation-receipt:v1:";
const ROOT = "/etc/mcp-vm2-publisher/trusted_root.jsonl";
const SHA = /^[0-9a-f]{40}(?![\s\S])/u;
const DIGEST = /^[0-9a-f]{64}(?![\s\S])/u;
const ID = /^[1-9][0-9]{0,14}(?![\s\S])/u;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/u;
const NONCE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
const deny = () => { throw new Error("EDGE_VM2_ROTATION_WITNESS_UNVERIFIED"); };
const jsonHash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === "object" ?
  Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
export const witnessCommitment = value => jsonHash(stable(value));
const exact = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const tokenOk = value => typeof value === "string" && value.length >= 20 && value.length <= 16384 && !/[\r\n\0]/u.test(value);

export function rotationReceiptRequest(env, locator, phase, nonce = randomUUID(), evidence) {
  const stage = phase === "stage";
  const activate = phase === "activate";
  const workflow = stage ? "edge-cas-candidate-stage.yml" : "edge-catalog-activate.yml";
  if (!stage && !activate || env.GITHUB_REPOSITORY !== "iFael/mcp-access-stack" ||
      env.GITHUB_REPOSITORY_ID !== "1379020190" || env.GITHUB_REF !== "refs/heads/main" ||
      env.GITHUB_REF_PROTECTED !== "true" || env.GITHUB_RUN_ATTEMPT !== "1" ||
      env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_WORKFLOW_SHA !== locator.sourceCommit ||
      env.GITHUB_WORKFLOW_REF !== "iFael/mcp-access-stack/.github/workflows/" + workflow + "@refs/heads/main" ||
      env.GITHUB_SHA !== locator.sourceCommit || !SHA.test(locator.sourceCommit ?? "") ||
      !ID.test(locator.runId ?? "") || !ID.test(locator.artifactId ?? "") ||
      !ID.test(env.GITHUB_RUN_ID ?? "") || !NONCE.test(nonce) ||
      !UUID.test(locator.activeDeploymentId ?? "") || !UUID.test(locator.activeVersionId ?? "") ||
      env.EXPECTED_ACTIVE_DEPLOYMENT_ID !== locator.activeDeploymentId ||
      env.EXPECTED_ACTIVE_VERSION_ID !== locator.activeVersionId) deny();
  const stageRunId = stage ? env.GITHUB_RUN_ID : env.EDGE_CATALOG_STAGE_RUN_ID;
  const stageOperationId = stage ? env.EDGE_CAS_STAGE_OPERATION_ID : env.EDGE_CATALOG_STAGE_OPERATION_ID;
  if (!ID.test(stageRunId ?? "") || !UUID.test(stageOperationId ?? "") || stageRunId === locator.runId) deny();
  const request = { version: 1, phase, sourceCommit: locator.sourceCommit, stageRunId, stageOperationId,
    runId: locator.runId, artifactId: locator.artifactId,
    activeDeploymentId: locator.activeDeploymentId, activeVersionId: locator.activeVersionId, nonce };
  if (activate) {
    if (env.GITHUB_RUN_ID === stageRunId || !UUID.test(env.EDGE_CATALOG_OPERATION_ID ?? "") ||
        env.EDGE_CATALOG_OPERATION_ID === stageOperationId || !UUID.test(env.STAGED_VERSION_ID ?? "") ||
        env.STAGED_VERSION_ID === locator.activeVersionId) deny();
    Object.assign(request, { activationRunId: env.GITHUB_RUN_ID,
      activationOperationId: env.EDGE_CATALOG_OPERATION_ID, candidateVersionId: env.STAGED_VERSION_ID });
  }
  const observation = evidence?.deploymentObservation;
  const now = Date.now();
  const recent = timestamp => Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp <= now && now - timestamp < 60000;
  if (!exact(observation,["activeDeploymentId","activeVersionId","candidateVersionId","observedAtMs","apiEvidenceSha256"]) ||
      observation.activeDeploymentId !== locator.activeDeploymentId || observation.activeVersionId !== locator.activeVersionId ||
      observation.candidateVersionId !== (activate ? request.candidateVersionId : null) ||
      !recent(observation.observedAtMs) || !DIGEST.test(observation.apiEvidenceSha256 ?? "")) deny();
  request.deploymentObservation = {activeDeploymentId:observation.activeDeploymentId,activeVersionId:observation.activeVersionId,
    candidateVersionId:observation.candidateVersionId,observedAtMs:observation.observedAtMs,apiEvidenceSha256:observation.apiEvidenceSha256};
  if (activate) {
    const proof=evidence?.stageProof;
    if (!exact(proof,["stageRunId","stageOperationId","candidateVersionId","witnessSha256","stageProofSha256","observedAtMs"]) ||
        proof.stageRunId!==stageRunId || proof.stageOperationId!==stageOperationId || proof.candidateVersionId!==request.candidateVersionId ||
        proof.witnessSha256!==env.VM2_ROTATION_WITNESS_SHA256 || !DIGEST.test(proof.witnessSha256 ?? "") ||
        !DIGEST.test(proof.stageProofSha256 ?? "") || !recent(proof.observedAtMs)) deny();
    request.stageProof={stageRunId:proof.stageRunId,stageOperationId:proof.stageOperationId,candidateVersionId:proof.candidateVersionId,
      witnessSha256:proof.witnessSha256,stageProofSha256:proof.stageProofSha256,observedAtMs:proof.observedAtMs};
  } else if (evidence?.stageProof!==undefined) deny();
  return request;
}

async function boundedJson(response, max) {
  if (response.status !== 200 || !response.body || !response.headers.get("content-type")?.toLowerCase().includes("application/json")) deny();
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > max) deny();
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { await reader.cancel().catch(() => undefined); }
}

class OidcRequestDenied extends Error {
  constructor(reason) { super("EDGE_VM2_ROTATION_WITNESS_UNVERIFIED: OIDC_"+reason); }
}
const denyOidc = reason => { throw new OidcRequestDenied(reason); };
/** GitHub's runner supplies GenerateIdTokenUrl; its documented hosted-runner
 * OIDC service domain is *.actions.githubusercontent.com. Permit precisely one
 * DNS label there (including regional pipelines endpoints), never a broader
 * githubusercontent.com suffix, nested host, userinfo, explicit port or redirect.
 * Keep the provider's dynamic endpoint path/query; the runner, not dispatch
 * input, chooses them. The verified audience is supplied exactly once here.
 * https://docs.github.com/en/actions/reference/runners/github-hosted-runners
 * https://docs.github.com/en/actions/reference/security/oidc */
export function identityTokenRequestUrl(raw,audience) {
  if(typeof raw!=="string"||raw.length===0||raw.length>8192||/[\u0000-\u0020\u007f\\#]/u.test(raw))denyOidc("URL_FORMAT");
  const authority=/^https:\/\/([A-Za-z0-9.-]+)(?=\/|\?|$)/u.exec(raw);
  if(!authority)denyOidc("URL_AUTHORITY");
  let url;
  try{url=new URL(raw);}catch{denyOidc("URL_FORMAT");}
  if(url.protocol!=="https:"||url.port||url.username||url.password||url.hash||
      url.hostname!==authority[1].toLowerCase()||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.actions\.githubusercontent\.com$/u.test(url.hostname))denyOidc("URL_HOST");
  if(typeof audience!=="string"||audience.length===0||audience.length>256||/[\u0000-\u0020\u007f]/u.test(audience)||
      [...url.searchParams.keys()].some(name=>name.toLowerCase()==="audience"))denyOidc("URL_AUDIENCE");
  url.searchParams.set("audience",audience);
  return url;
}
async function getIdentityToken(env,audience,fetchImpl) {
  if(!tokenOk(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN))denyOidc("REQUEST_TOKEN_UNAVAILABLE");
  const url=identityTokenRequestUrl(env.ACTIONS_ID_TOKEN_REQUEST_URL,audience);
  let reply;
  try{
    reply=await boundedJson(await fetchImpl(url,{
      method:"GET",headers:{Authorization:"Bearer "+env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,Accept:"application/json"},
      redirect:"error",signal:AbortSignal.timeout(15_000),
    }),32_768);
  }catch{denyOidc("REQUEST_FAILED");}
  if(!tokenOk(reply?.value))denyOidc("RESPONSE_INVALID");
  return reply.value;
}

export async function verifyVm2AutomationJob(env,phase,{fetchImpl=fetch}={}) {
  const policy=readVm2AutomationBindings(env);
  if(!policy)return true;
  const workflow=phase==="stage"?"edge-cas-candidate-stage.yml":phase==="activate"?"edge-catalog-activate.yml":null;
  if(!workflow||!SHA.test(env.GITHUB_SHA??"")||!ID.test(env.GITHUB_RUN_ID??"")||
      env.GITHUB_REPOSITORY!=="iFael/mcp-access-stack"||env.GITHUB_REF!=="refs/heads/main"||
      env.GITHUB_REF_PROTECTED!=="true"||env.GITHUB_RUN_ATTEMPT!=="1"||env.GITHUB_EVENT_NAME!=="workflow_dispatch")deny();
  const ref="iFael/mcp-access-stack/.github/workflows/"+workflow+"@refs/heads/main"; if(env.GITHUB_WORKFLOW_REF!==ref||env.GITHUB_WORKFLOW_SHA!==env.GITHUB_SHA||env.GITHUB_REPOSITORY_ID!=="1379020190")deny();
  const audience="mcp-vm2-native-automation-bootstrap:v1:"+jsonHash({phase,runId:env.GITHUB_RUN_ID,sourceCommit:env.GITHUB_SHA,policySha256:vm2AutomationCommitment(policy)});
  // Received directly over authenticated TLS from fixed Actions token endpoint,
  // never from the caller, environment variable, artifact or stage log.
  const token=await getIdentityToken(env,audience,fetchImpl);
  const parts=token.split(".");
  if(parts.length!==3||!parts.every(x=>/^[A-Za-z0-9_-]+$/u.test(x)))denyOidc("JWT_SHAPE");
  let c; try{c=JSON.parse(Buffer.from(parts[1],"base64url").toString("utf8"));}catch{denyOidc("JWT_SHAPE");}
  if(!c||typeof c!=="object"||Array.isArray(c))denyOidc("JWT_SHAPE");
  if(c.iss!=="https://token.actions.githubusercontent.com"||c.aud!==audience)denyOidc("JWT_ISSUER_OR_AUDIENCE");
  if(c.sub!==policy.MCP_VM2_NATIVE_ROTATION_OIDC_SUBJECT)denyOidc("JWT_SUBJECT");
  if(c.repository!=="iFael/mcp-access-stack"||c.repository_id!=="1379020190"||c.repository_owner_id!=="185357494")denyOidc("JWT_REPOSITORY");
  if(c.environment!=="public-release"||c.environment_node_id!==policy.MCP_VM2_NATIVE_ROTATION_ENV_NODE_ID)denyOidc("JWT_ENVIRONMENT");
  if(!policy.MCP_VM2_NATIVE_ROTATION_OIDC_ACTOR_IDS.split(",").includes(c.actor_id))denyOidc("JWT_ACTOR");
  if(c.workflow_ref!==ref||c.workflow_sha!==env.GITHUB_SHA||c.sha!==env.GITHUB_SHA||
      c.ref!=="refs/heads/main"||c.ref_type!=="branch"||(c.ref_protected!=="true"&&c.ref_protected!==true)||
      c.event_name!=="workflow_dispatch"||c.run_id!==env.GITHUB_RUN_ID||c.run_attempt!=="1"||
      (c.job_workflow_ref!==undefined&&c.job_workflow_ref!==ref)||(c.job_workflow_sha!==undefined&&c.job_workflow_sha!==env.GITHUB_SHA))denyOidc("JWT_CONTEXT");
  if(c.runner_environment!=="github-hosted")denyOidc("JWT_RUNNER");
  if(!Number.isSafeInteger(c.iat)||!Number.isSafeInteger(c.nbf)||!Number.isSafeInteger(c.exp)||
      c.iat*1000>Date.now()||c.nbf*1000>Date.now()||Date.now()-c.iat*1000>60000||c.exp*1000<=Date.now()||c.exp<=c.iat||c.exp<=c.nbf)denyOidc("JWT_TIME");
  return true;
}
export async function readRotationReceipt(env, locator, phase, {fetchImpl = fetch, nonce, evidence} = {}) {
  try {
    const request = rotationReceiptRequest(env, locator, phase, nonce, evidence);
    const audience = AUDIENCE + jsonHash(request);
    const token = await getIdentityToken(env, audience, fetchImpl);
    const response = await boundedJson(await fetchImpl(ROUTE, {
      method:"POST", headers:{ Authorization:"Bearer "+token, "Content-Type":"application/json", Accept:"application/json" },
      body:JSON.stringify(request), redirect:"error", cache:"no-store", signal:AbortSignal.timeout(30_000),
    }), 32_768);
    if (!exact(response,["version","request","witness"]) || response.version !== 1 ||
        JSON.stringify(response.request) !== JSON.stringify(request) ||
        !exact(response.witness,["approvedArtifact","installGrantSha256","catalogContractRevision",
          "installedBinding","consent","activeDeploymentId","activeVersionId"]) ||
        response.witness.activeDeploymentId !== locator.activeDeploymentId ||
        response.witness.activeVersionId !== locator.activeVersionId) deny();
    return response.witness;
  } catch(error) { if(error instanceof OidcRequestDenied)throw error; deny(); }
}


// This proof is derived from a live GET-only Cloudflare comparison using the
// existing scoped publisher credential. The OIDC audience binds these actual
// observations to the nonce; never insert the dispatch pins as evidence.
async function observeDeployment(env, locator, phase) {
  const target = phase === "activate" ? env.STAGED_VERSION_ID : locator.activeVersionId;
  const proof = await compareWorkerVersions({
    accountId:env.CLOUDFLARE_ACCOUNT_ID, token:env.CLOUDFLARE_API_TOKEN,
    referenceVersionId:target, vm2Lane:"native", vm2Rotation:true,vm2Automation:readVm2AutomationBindings(env),
  });
  if (proof?.worker !== "mcp-access-stack" || proof.activeDeploymentId !== locator.activeDeploymentId ||
      proof.activeVersionId !== locator.activeVersionId || proof.referenceVersionId !== target ||
      proof.referenceVersionSource !== "wrangler" || proof.runtimeMetadataParity !== "matching" ||
      proof.vm2SourceBindings !== "ready" || proof.vm2BindingDelta !== "unchanged" ||
      proof.referenceBindingInspection?.namePresence !== "present" || proof.referenceBindingInspection?.type !== "secret_text" ||
      typeof proof.scriptEtagEqual !== "boolean" ||
      proof.status !== (proof.scriptEtagEqual ? "matching_script" : "different_script") ||
      (phase === "stage" && !proof.scriptEtagEqual)) deny();
  return {activeDeploymentId:proof.activeDeploymentId,activeVersionId:proof.activeVersionId,
    candidateVersionId:phase==="activate"?proof.referenceVersionId:null,observedAtMs:Date.now(),
    apiEvidenceSha256:witnessCommitment(proof)};
}

async function readReviewedStageJob(archive,exec){
  // Parse only the pinned member, without extracting archive paths.
  // GitHub CLI cannot attach step names to this aggregate job log.
  const scratch=await mkdtemp("/tmp/mcp-vm2-reviewed-stage-");
  try{
    const zip=scratch+"/logs.zip";
    await writeFile(zip,archive,{mode:0o600,flag:"wx"});
    const {stdout:job}=await exec("/usr/bin/unzip",["-p",zip,"0_stage.txt"],{
      env:{PATH:"/usr/bin:/bin",LC_ALL:"C"},encoding:"buffer",timeout:3000,maxBuffer:87978,
    });
    if(job.length!==87978||
      createHash("sha256").update(job).digest("hex")!=="a1caa72dd22d50cd9af95278f93ce1f0aee6b10c46b3e939ed0a1b9c4f56f568") deny();
    return job.toString("utf8");
  }finally{
    await rm(scratch,{recursive:true,force:true});
  }
}

export async function observeSuccessfulStage(env, locator, recovery=false, reviewed=false, exec=run) {
  const stageRunId=env.EDGE_CATALOG_STAGE_RUN_ID, stageOperationId=env.EDGE_CATALOG_STAGE_OPERATION_ID;
  const candidate=env.STAGED_VERSION_ID, witnessSha256=recovery?env.VM2_RECOVERY_WITNESS_SHA256:env.VM2_ROTATION_WITNESS_SHA256;
  if (!ID.test(stageRunId??"") || !UUID.test(stageOperationId??"") || !UUID.test(candidate??"") ||
      !DIGEST.test(witnessSha256??"") || !tokenOk(env.GH_TOKEN)) deny();
  // Same ephemeral job actions:read credential; bounded child, never shell.
  const options={env:{PATH:"/usr/bin:/bin",LC_ALL:"C",GH_TOKEN:env.GH_TOKEN,GH_PROMPT_DISABLED:"1",
    GH_NO_UPDATE_NOTIFIER:"1",HOME:env.RUNNER_TEMP,GH_CONFIG_DIR:env.RUNNER_TEMP},timeout:20000,maxBuffer:8*1024*1024,
    ...(reviewed?{signal:AbortSignal.timeout(20000)}:{})};
  if(reviewed&&(!recovery||stageRunId!=="51385270870")) deny();
  const endpoint="repos/iFael/mcp-access-stack/actions/runs/"+stageRunId;
  const api=(path,requestOptions=options)=>exec("/usr/bin/gh",["api","--hostname","github.com",path],requestOptions);
  const readRun=async()=>{
    const {stdout}=await api(endpoint);
    const job=JSON.parse(stdout);
    if (String(job.id)!==stageRunId || !Number.isSafeInteger(job.workflow_id) || job.workflow_id<1 ||
        (reviewed && job.workflow_id!==reviewedStageWorkflowId) || job.head_sha!==locator.sourceCommit || job.head_branch!=="main" ||
        job.event!=="workflow_dispatch" || job.status!=="completed" || job.conclusion!=="success" || job.run_attempt!==1 ||
        job.path!==".github/workflows/edge-cas-candidate-stage.yml" || job.display_title!=="mcp-edge-stage-"+stageOperationId ||
        String(job.repository?.id)!=="1379020190" || String(job.head_repository?.id)!=="1379020190") deny();
    return job;
  };
  let job,log;
  if(reviewed){
    // The preflight uses the run archive. With no attempt suffix, confirm
    // attempt 1 both before and after retrieval, then verify the pinned bytes.
    job=await readRun();
    const {stdout:archive}=await api(endpoint+"/logs",{...options,encoding:"buffer",maxBuffer:512*1024});
    await readRun();
    log=await readReviewedStageJob(archive,exec);
  }else{
    [job,log]=await Promise.all([readRun(),
      exec("/usr/bin/gh",["run","view",stageRunId,"--repo","iFael/mcp-access-stack","--log"],options).then(result=>result.stdout),
    ]);
  }
  const verifiedLines=readVm2StageReceiptLines(log,{locator,stageRunId,stageOperationId,candidate,witnessSha256,recovery},
    {reviewedJobLog:reviewed});
  const actual={id:job.id,workflow_id:job.workflow_id,path:job.path,head_sha:job.head_sha,head_branch:job.head_branch,
    event:job.event,status:job.status,conclusion:job.conclusion,run_attempt:job.run_attempt,display_title:job.display_title,
    repository_id:job.repository.id,head_repository_id:job.head_repository.id,receiptLines:verifiedLines};
  return {stageRunId,stageOperationId,candidateVersionId:candidate,witnessSha256,
    stageProofSha256:witnessCommitment(actual),observedAtMs:Date.now()};
}

// Verify the final signed artifact with independent trusted root and official
// authenticated GitHub read. Neither OIDC receipt nor unsigned App approval
// substitutes for the final bundle check.
async function officialArtifactLocator(env, locator) {
  if(env.GITHUB_SHA!==locator.sourceCommit)deny();
  return locateOfficialArtifact(env,locator);
}
async function locateOfficialArtifact(env, locator) {
  if (!SHA.test(locator.sourceCommit??"") || !tokenOk(env.GH_TOKEN) ||
      env.GITHUB_REPOSITORY!=="iFael/mcp-access-stack") deny();
  const api="https://api.github.com/repos/iFael/mcp-access-stack/actions/";
  const auth={Authorization:"Bearer "+env.GH_TOKEN,Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2026-03-10"};
  const get=async path=>boundedJson(await fetch(api+path,{headers:auth,redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000)}),524288);
  const runs=await get("workflows/vm2-browser-only-off.yml/runs?branch=main&event=push&status=success&head_sha="+locator.sourceCommit+"&per_page=100");
  if (runs.total_count!==1 || !Array.isArray(runs.workflow_runs) || runs.workflow_runs.length!==1) deny();
  const run=runs.workflow_runs[0];
  if (!Number.isSafeInteger(run.id) || !ID.test(String(run.id)) || run.head_sha!==locator.sourceCommit ||
      run.head_branch!=="main" || run.event!=="push" || run.status!=="completed" || run.conclusion!=="success" ||
      run.run_attempt!==1 || run.repository?.id!==1379020190 || run.head_repository?.id!==1379020190 ||
      run.path!==".github/workflows/vm2-browser-only-off.yml") deny();
  const name="mcp-vm2-browser-only-off-signed-"+locator.sourceCommit;
  const artifacts=await get("runs/"+run.id+"/artifacts?name="+name+"&per_page=100");
  if (artifacts.total_count!==1 || !Array.isArray(artifacts.artifacts) || artifacts.artifacts.length!==1) deny();
  const artifact=artifacts.artifacts[0];
  if (!Number.isSafeInteger(artifact.id) || !ID.test(String(artifact.id)) || artifact.name!==name || artifact.expired!==false) deny();
  return {sourceCommit:locator.sourceCommit,runId:String(run.id),artifactId:String(artifact.id),
    activeDeploymentId:locator.activeDeploymentId,activeVersionId:locator.activeVersionId};
}

// Acquisition-only. No Cloudflare write, credential upload, or install permission.
// The official token is sent only to the fixed GitHub endpoint. The 302 location
// is nonce/audience committed and passed once over the separate Edge authority.
// The previous protected preflight independently checked the CI-green exact
// main. Read the manifest and rollout from that actual signed source commit,
// byte-compare the checkout, and require the rollout target/catalog pin.
// Neither a dispatch string nor the old active Edge value supplies the catalog.
async function readAcquisitionCatalog(env, artifact) {
  const source=artifact.sourceCommit;
  if (!SHA.test(source??"") || env.GITHUB_SHA!==source || !DIGEST.test(env.EXPECTED_CONTRACT_REVISION??"")) deny();
  const cwd=fileURLToPath(new URL("../../",import.meta.url));
  const opts={cwd,env:{PATH:"/usr/bin:/bin",LC_ALL:"C",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",
    GIT_TERMINAL_PROMPT:"0"},timeout:10000,maxBuffer:8*1024*1024};
  if ((await run("/usr/bin/git",["rev-parse","--verify","HEAD"],opts)).stdout.trim()!==source) deny();
  const fromSource=async name=>{
    const text=(await run("/usr/bin/git",["show",source+":"+name],opts)).stdout;
    if (text!==await readFile(new URL("../../"+name,import.meta.url),"utf8")) deny();
    return text;
  };
  const [manifest,rolloutText]=await Promise.all([
    fromSource("services/mcp-edge-gateway/src/generated/mcp-tool-manifest.ts"),
    fromSource("tooling/release/edge-catalog-rollout.json")]);
  const matches=[...manifest.matchAll(/^export const EDGE_MCP_CATALOG_METADATA = (\{[\s\S]*?^\}) as const;$/gmu)];
  if (matches.length!==1) deny();
  const metadata=JSON.parse(matches[0][1]),rollout=JSON.parse(rolloutText);
  if (!exact(metadata,["contractRevision","serverVersion","toolCount","toolSetRevision"]) ||
      !DIGEST.test(metadata.contractRevision??"") || !DIGEST.test(metadata.toolSetRevision??"") ||
      !Number.isSafeInteger(metadata.toolCount) || metadata.toolCount<1 ||
      metadata.contractRevision!==rollout.targetRevision || metadata.toolCount!==rollout.targetToolCount ||
      metadata.contractRevision!==env.EXPECTED_CONTRACT_REVISION) deny();
  return metadata.contractRevision;
}

export function readArtifactAcquisitionReceipt(reply, locator, approvedArtifact, catalogContractRevision) {
  if (!exact(reply,["version","status","operationId","planSha256","artifact","catalogContractRevision","candidate"]) ||
      !DIGEST.test(catalogContractRevision??"") || reply.catalogContractRevision!==catalogContractRevision ||
      reply.version!==1 || reply.status!=="candidate-verified-off" || !UUID.test(reply.operationId??"") ||
      !DIGEST.test(reply.planSha256??"") || witnessCommitment(reply.artifact)!==witnessCommitment(approvedArtifact) ||
      reply.candidate!=="candidate-"+locator.sourceCommit+"-"+approvedArtifact.archiveSha256.slice(0,16)) deny();
  return {operationId:reply.operationId,planSha256:reply.planSha256};
}

export async function acquireStageNativeArtifact(env) {
  try {
    if (env.EDGE_VM2_ACQUIRE_ONLY!=="true" || env.EDGE_VM2_NATIVE_ROTATION!=="true" ||
        env.EDGE_VM2_ROLLOUT_LANE!=="native" ||
        !DIGEST.test(env.MCP_VM2_PUBLISHER_TRUSTED_ROOT_SHA256??"") ||
        !DIGEST.test(env.MCP_VM2_PUBLISHER_GH_SHA256??"")) deny();
    const locator=await officialArtifactLocator(env,{sourceCommit:env.GITHUB_SHA,
      activeDeploymentId:env.EXPECTED_ACTIVE_DEPLOYMENT_ID,activeVersionId:env.EXPECTED_ACTIVE_VERSION_ID});
    const verified=await readFinalVm2OffArtifact(locator,{token:env.GH_TOKEN,trustedRoot:ROOT,
      trustedRootSha256:env.MCP_VM2_PUBLISHER_TRUSTED_ROOT_SHA256,ghSha256:env.MCP_VM2_PUBLISHER_GH_SHA256,includeZipMetadata:true});
    const catalogContractRevision=await readAcquisitionCatalog(env,verified.approvedArtifact);
    const deploymentObservation=await observeDeployment(env,locator,"stage");
    const base=rotationReceiptRequest(env,locator,"stage",randomUUID(),{deploymentObservation});
    const response=await fetch("https://api.github.com/repos/iFael/mcp-access-stack/actions/artifacts/"+locator.artifactId+"/zip",{
      headers:{Authorization:"Bearer "+env.GH_TOKEN,Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2026-03-10"},
      redirect:"manual",cache:"no-store",signal:AbortSignal.timeout(15000)});
    const downloadUrl=response.headers.get("location");
    if(response.status!==302 || typeof downloadUrl!=="string" || downloadUrl.length>4096 || /[^\x21-\x7e]/u.test(downloadUrl)) deny();
    const parsed=new URL(downloadUrl);
    if(parsed.protocol!=="https:" || parsed.username || parsed.password || parsed.port || parsed.hash || !parsed.search ||
        (!/^[a-z0-9.-]+$/u.test(parsed.hostname) || parsed.hostname.startsWith(".") || parsed.hostname.includes("..") || ![".blob.core.windows.net",".actions.githubusercontent.com",".githubusercontent.com"].some(suffix=>parsed.hostname.endsWith(suffix)))) deny();
    const issuedAtMs=Date.now(),expiresAtMs=issuedAtMs+45000;
    const request={version:1,phase:"acquire",sourceCommit:base.sourceCommit,stageRunId:base.stageRunId,
      stageOperationId:base.stageOperationId,runId:base.runId,artifactId:base.artifactId,
      activeDeploymentId:base.activeDeploymentId,activeVersionId:base.activeVersionId,nonce:base.nonce,
      approvedArtifact:verified.approvedArtifact,catalogContractRevision,zipLength:verified.zipLength,zipSha256:verified.zipSha256,
      urlSha256:createHash("sha256").update(downloadUrl).digest("hex"),issuedAtMs,expiresAtMs,deploymentObservation};
    const token=await getIdentityToken(env,"mcp-vm2-native-artifact-acquire:v1:"+jsonHash(request),fetch);
    const reply=await boundedJson(await fetch(ORIGIN+"/internal/vm2-native/v1/acquire-artifact",{
      method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json",Accept:"application/json"},
      body:JSON.stringify({request,downloadUrl}),redirect:"error",cache:"no-store",signal:AbortSignal.timeout(45000)}),32768);
    return readArtifactAcquisitionReceipt(reply, locator, verified.approvedArtifact, catalogContractRevision);
  }catch(error){if(error instanceof OidcRequestDenied)throw error;deny();}
}

export async function readStageNativeRotationWitness(env, locator) {
  try {
    if (!DIGEST.test(env.MCP_VM2_PUBLISHER_TRUSTED_ROOT_SHA256 ?? "") ||
        !DIGEST.test(env.MCP_VM2_PUBLISHER_GH_SHA256 ?? "")) deny();
    locator=await officialArtifactLocator(env,locator);
    const approvedArtifact = await readFinalVm2OffArtifact(locator, {
      token:env.GH_TOKEN, trustedRoot:ROOT,
      trustedRootSha256:env.MCP_VM2_PUBLISHER_TRUSTED_ROOT_SHA256,
      ghSha256:env.MCP_VM2_PUBLISHER_GH_SHA256,
    });
    const deploymentObservation = await observeDeployment(env,locator,"stage");
    const witness = await readRotationReceipt(env, locator, "stage",{evidence:{deploymentObservation}});
    if (witnessCommitment(witness.approvedArtifact) !== witnessCommitment(approvedArtifact)) deny();
    return witness;
  } catch { deny(); }
}

// No artifact re-download: the exact successful protected stage has already
// verified it. Re-read the live nonce-bound authority and compare the same
// witness commitment, then existing Cloudflare CAS immediately before activation.
export async function assertActivationNativeRotationWitness(env) {
  const locator = { sourceCommit:env.GITHUB_SHA, runId:env.VM2_ROTATION_ARTIFACT_RUN_ID,
    artifactId:env.VM2_ROTATION_ARTIFACT_ID, activeDeploymentId:env.EXPECTED_ACTIVE_DEPLOYMENT_ID,
    activeVersionId:env.EXPECTED_ACTIVE_VERSION_ID };
  const stageProof = await observeSuccessfulStage(env,locator);
  const deploymentObservation = await observeDeployment(env,locator,"activate");
  const witness = await readRotationReceipt(env, locator, "activate",{evidence:{deploymentObservation,stageProof}});
  if (!DIGEST.test(env.VM2_ROTATION_WITNESS_SHA256 ?? "") ||
      witnessCommitment(witness) !== env.VM2_ROTATION_WITNESS_SHA256) deny();
}

const RECOVERY_ROUTE=ORIGIN+"/internal/vm2-native/v1/recovery-metadata-receipt";
const RECOVERY_AUDIENCE="mcp-vm2-native-recovery-metadata:v1:";
async function observeRecoveryMetadataDeployment(env,locator,phase) {
  const lane=env.EDGE_VM2_ROLLOUT_LANE,target=phase==="activate"?env.STAGED_VERSION_ID:locator.activeVersionId;
  if(!["recovery-terminal","recovery-placement"].includes(lane))deny();
  const proof=await compareWorkerVersions({accountId:env.CLOUDFLARE_ACCOUNT_ID,token:env.CLOUDFLARE_API_TOKEN,
    referenceVersionId:target,vm2Lane:lane,vm2Rotation:false,vm2Automation:readVm2AutomationBindings(env)});
  if(proof?.worker!=="mcp-access-stack"||proof.activeDeploymentId!==locator.activeDeploymentId||proof.activeVersionId!==locator.activeVersionId||
    proof.referenceVersionId!==target||proof.referenceVersionSource!=="wrangler"||proof.runtimeMetadataParity!=="matching"||proof.vm2SourceBindings!=="ready"||
    proof.vm2BindingDelta!==(phase==="activate"?expectedVm2BindingDelta(lane,false,proof.vm2RecoveryPreserveState):"unchanged")||proof.referenceBindingInspection?.namePresence!=="present"||
    proof.referenceBindingInspection?.type!=="secret_text"||proof.scriptEtagEqual!==true||proof.status!=="matching_script")deny();
  const sourceRecoveryState=proof.vm2RecoveryPreserveState;
  if(!["observe","placement"].includes(sourceRecoveryState))deny();
  return {sourceRecoveryState,observation:{activeDeploymentId:proof.activeDeploymentId,activeVersionId:proof.activeVersionId,
    candidateVersionId:phase==="activate"?target:null,observedAtMs:Date.now(),apiEvidenceSha256:witnessCommitment(proof)}};
}
export function recoveryMetadataRequest(env,locator,phase,kind,approval,evidence,nonce=randomUUID()){
  if(!SHA.test(locator.sourceCommit??"")||kind==="terminal"&&(approval!==null||locator.sourceCommit!==env.GITHUB_SHA)||
    kind==="placement"&&(!approval||approval.artifact?.sourceCommit!==locator.sourceCommit||approval.binding?.sourceCommit!==locator.sourceCommit||
      approval.artifact?.runId!==locator.runId||approval.artifact?.artifactId!==locator.artifactId)||!["terminal","placement"].includes(kind))deny();
  // OIDC binds the actual protected workflow SHA independently of the approved immutable OFF artifact.
  const workflowLocator={...locator,sourceCommit:env.GITHUB_SHA};
  const receipt=rotationReceiptRequest(phase==="activate"?{...env,VM2_ROTATION_WITNESS_SHA256:env.VM2_RECOVERY_WITNESS_SHA256}:env,workflowLocator,phase,nonce,evidence);
  const request={receipt,kind,approval,catalogContractRevision:env.EXPECTED_CONTRACT_REVISION,artifactSourceCommit:locator.sourceCommit};
  if(!DIGEST.test(request.catalogContractRevision??""))deny();
  return request;
}
async function assertRecoveryArtifactCi(env,sourceCommit){
  if(!SHA.test(sourceCommit??"")||!tokenOk(env.GH_TOKEN)||env.GITHUB_REPOSITORY!=="iFael/mcp-access-stack")deny();
  const url="https://api.github.com/repos/iFael/mcp-access-stack/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&head_sha="+sourceCommit+"&per_page=100";
  const ci=await boundedJson(await fetch(url,{headers:{Authorization:"Bearer "+env.GH_TOKEN,Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2026-03-10"},
    redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000)}),524288);
  if(!Number.isSafeInteger(ci.total_count)||ci.total_count<1||ci.total_count!==ci.workflow_runs?.length||
    !ci.workflow_runs.some(r=>r.head_sha===sourceCommit&&r.head_branch==="main"&&r.event==="push"&&r.status==="completed"&&r.conclusion==="success"&&
      r.path===".github/workflows/ci.yml"&&r.run_attempt===1&&r.repository?.id===1379020190&&r.head_repository?.id===1379020190))deny();
}
export function verifyRecoveryMetadataReply(response,request){
  const w=response?.witness;
  if(!exact(response,["version","request","witness"])||response.version!==1||JSON.stringify(response.request)!==JSON.stringify(request)||
    !exact(w,["activeDeploymentId","activeVersionId","catalogContractRevision","priorIntent","priorIntentSha256","terminal","consent","placementWitness"])||
    w.activeDeploymentId!==request.receipt.activeDeploymentId||w.activeVersionId!==request.receipt.activeVersionId||
    w.catalogContractRevision!==request.catalogContractRevision||(request.kind==="terminal"?w.placementWitness!==null:!w.placementWitness))deny();
  return w;
}
async function readRecoveryMetadataReceipt(env,locator,phase,kind,approval,evidence){
  const request=recoveryMetadataRequest(env,locator,phase,kind,approval,evidence);
  const token=await getIdentityToken(env,RECOVERY_AUDIENCE+jsonHash(request),fetch);
  const response=await boundedJson(await fetch(RECOVERY_ROUTE,{method:"POST",headers:{Authorization:"Bearer "+token,
    "Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify(request),redirect:"error",cache:"no-store",signal:AbortSignal.timeout(30000)}),16384);
  return verifyRecoveryMetadataReply(response,request);
}
/** Explicit read-only stage invocation, never runs the version upload. Output
 * only the exact terminal commitment tuple; no identity/consent/token values. */
export async function readRecoveryTerminalOnce(env){
  if(env.EDGE_VM2_ROLLOUT_LANE!=="recovery-terminal"||env.EDGE_VM2_NATIVE_ROTATION==="true")deny();
  const locator=await officialArtifactLocator(env,{sourceCommit:env.GITHUB_SHA,activeDeploymentId:env.EXPECTED_ACTIVE_DEPLOYMENT_ID,
    activeVersionId:env.EXPECTED_ACTIVE_VERSION_ID});
  const {observation:deploymentObservation}=await observeRecoveryMetadataDeployment(env,locator,"stage");
  const w=await readRecoveryMetadataReceipt(env,locator,"stage","terminal",null,{deploymentObservation});
  const shared=await import("@vs-code-gpt/shared/browser-only-launch-contract");
  const t=shared.readVm2FailedBeforePeerTerminal(w.terminal),prior=shared.readVm2NativeLaunchIntent(w.priorIntent);
  if(!t||!prior||w.priorIntentSha256!==await shared.vm2NativeLaunchIntentSha256(prior)||t.intentSha256!==w.priorIntentSha256||
    t.operationId!==prior.operationId||t.connectionGeneration!==prior.priorGeneration+1)deny();
  return {operationId:t.operationId,intentSha256:t.intentSha256,hostQuiescentSha256:t.hostQuiescentSha256,
    terminalSha256:await shared.vm2FailedBeforePeerTerminalSha256(t),connectionGeneration:t.connectionGeneration};
}
function readProtectedRecoveryPlan(env,phase,stageSource){
  const raw=env.MCP_VM2_RECOVERY_METADATA_PLAN;
  if(typeof raw!=="string"||!raw||raw.length>8192)deny();
  assertReviewedOriginalPlan(env,raw);
  const envelope=JSON.parse(raw);
  if(JSON.stringify(envelope)!==raw||!exact(envelope,["plan","approval"])||!envelope.plan||!envelope.approval)deny();
  const p=envelope.plan,a=envelope.approval;
  if(p.operationId!==(phase==="stage"?env.EDGE_CAS_STAGE_OPERATION_ID:env.EDGE_CATALOG_STAGE_OPERATION_ID)||
    p.expectedMainSha!==stageSource||p.activeDeploymentId!==env.EXPECTED_ACTIVE_DEPLOYMENT_ID||p.activeVersionId!==env.EXPECTED_ACTIVE_VERSION_ID||
    p.catalogContractRevision!==env.EXPECTED_CONTRACT_REVISION||p.terminalSha256!==a.terminalSha256||
    p.approvedMigrationSha256!==a.approvedMigrationSha256||p.issuerSpkiSha256!==a.issuerSpkiSha256||JSON.stringify(p.targetBinding)!==JSON.stringify(a.binding))deny();
  return envelope;
}
export function recoveryPlacementWitnessCommitment(composed,witness,sourceCommit,locator){
  return witnessCommitment({metadataCommitment:composed.metadataCommitment,placementWitnessSha256:composed.placementWitnessSha256,
    terminalSha256:composed.terminalSha256,approvedMigrationSha256:composed.approvedMigrationSha256,priorIntentSha256:witness.priorIntentSha256,consent:witness.consent,
    sourceCommit,artifactSourceCommit:locator.sourceCommit,runId:locator.runId,artifactId:locator.artifactId});
}
async function recoveryPlacementMetadata(env,phase){
  let refusal="INPUT";
  try{
  if(env.EDGE_VM2_ROLLOUT_LANE!=="recovery-placement"||env.EDGE_VM2_NATIVE_ROTATION==="true")deny();
  refusal="STAGE_CONTINUITY";
  const stageSource=recoveryPlacementStageSource(env,phase);
  refusal="PROTECTED_PLAN";
  const {plan,approval}=readProtectedRecoveryPlan(env,phase,stageSource);
  const artifactSource=approval.artifact?.sourceCommit;
  if(!SHA.test(artifactSource??"")||artifactSource!==approval.binding?.sourceCommit||
    !ID.test(approval.artifact?.runId??"")||!ID.test(approval.artifact?.artifactId??""))deny();
  let locator,verified,stageProof;
  if(phase==="stage"){
    if(!DIGEST.test(env.MCP_VM2_PUBLISHER_TRUSTED_ROOT_SHA256??"")||!DIGEST.test(env.MCP_VM2_PUBLISHER_GH_SHA256??""))deny();
    refusal="OFFICIAL_LOCATOR";
    locator=await locateOfficialArtifact(env,{sourceCommit:artifactSource,activeDeploymentId:env.EXPECTED_ACTIVE_DEPLOYMENT_ID,
      activeVersionId:env.EXPECTED_ACTIVE_VERSION_ID});
    if(locator.runId!==approval.artifact.runId||locator.artifactId!==approval.artifact.artifactId)deny();
    refusal="PRIOR_CI";
    await assertRecoveryArtifactCi(env,artifactSource);
    refusal="FINAL_ARTIFACT";
    verified=await readFinalVm2OffArtifact(locator,{token:env.GH_TOKEN,trustedRoot:ROOT,
      trustedRootSha256:env.MCP_VM2_PUBLISHER_TRUSTED_ROOT_SHA256,ghSha256:env.MCP_VM2_PUBLISHER_GH_SHA256,includeRefusalPhase:true});
    refusal="ARTIFACT_APPROVAL_MATCH";
    if(witnessCommitment(verified)!==witnessCommitment(approval.artifact))deny();
  }else if(phase==="activate"){
    locator={sourceCommit:artifactSource,runId:env.VM2_RECOVERY_ARTIFACT_RUN_ID,artifactId:env.VM2_RECOVERY_ARTIFACT_ID,
      activeDeploymentId:env.EXPECTED_ACTIVE_DEPLOYMENT_ID,activeVersionId:env.EXPECTED_ACTIVE_VERSION_ID};
    if(locator.runId!==approval.artifact.runId||locator.artifactId!==approval.artifact.artifactId)deny();
    // The exact successful protected stage independently verified this signed
    // artifact; the activation revalidates the same immutable receipt/policy.
    verified=approval.artifact;
  }else deny();
  refusal="EDGE_DEPLOYMENT";
  const {sourceRecoveryState,observation:deploymentObservation}=await observeRecoveryMetadataDeployment(env,locator,phase);
  if(phase==="activate"){
    // The Cloudflare comparison makes several sequential bounded GETs.
    // Read the short-lived GitHub stage proof afterwards, immediately before
    // requesting the receipt, without extending either freshness bound.
    refusal="STAGE_PROOF";
    stageProof=await observeSuccessfulStage(env,{...locator,sourceCommit:stageSource},true,stageSource!==env.GITHUB_SHA);
  }
  refusal="EDGE_RECEIPT";
  const witness=await readRecoveryMetadataReceipt(env,locator,phase,"placement",approval,{deploymentObservation,...(stageProof?{stageProof}:{})});
  refusal="METADATA_COMPOSITION";
  const shared=await import("@vs-code-gpt/shared/browser-only-launch-contract");
  const composed=await composeRecoveryPlacementMetadata(plan,env,{shared,planSourceCommit:stageSource,sourceRecoveryState,
    readAuthenticatedWitness:async()=>({...witness,signedArtifact:verified,approval})});
  refusal="PLAN_RECHECK";
  if(JSON.stringify(readProtectedRecoveryPlan(env,phase,stageSource))!==JSON.stringify({plan,approval}))deny();
  const witnessSha256=recoveryPlacementWitnessCommitment(composed,witness,stageSource,locator);
  refusal="WITNESS_MISMATCH";
  if(phase==="activate"&&witnessSha256!==env.VM2_RECOVERY_WITNESS_SHA256)deny();
  return {secretValues:composed.secretValues,witnessSha256,artifact:verified};
  }catch(error){
    // Only local, fixed phase labels escape to the protected stage log.
    // Never emit an exception body, child-process output, credential or URL.
    if(phase==="stage"){
      const match=refusal==="FINAL_ARTIFACT"&&/^VM2_FINAL_SIGNED_WITNESS_REFUSED_(INPUT|GH_PIN|TRUST_ROOT_PIN|UNZIP_PIN|SCRATCH|GH_VERSION|ARTIFACT_METADATA|ZIP_DOWNLOAD|ZIP_INTEGRITY|ZIP_WRITE|ZIP_MEMBERS|MANIFEST|BUNDLE|ATTESTATION_CLI|ATTESTATION_CERT|ARCHIVE|METADATA_RECHECK|PIN_RECHECK)$/u.exec(error?.message??"");
      throw new Error("EDGE_CAS_STAGE_RECOVERY_"+refusal+(match?"_"+match[1]:""));
    }
    if(phase==="activate"){
      // The outer deployment guard intentionally catches all witness failures.
      // Publish only our fixed phase, not error.message/stack or response data.
      console.error("EDGE_CATALOG_VM2_RECOVERY_FAILED phase="+refusal);
    }
    throw error;
  }
}
export async function readStageRecoveryPlacementMetadata(env){return recoveryPlacementMetadata(env,"stage");}
export async function assertActivationRecoveryPlacementMetadata(env){await recoveryPlacementMetadata(env,"activate");}
