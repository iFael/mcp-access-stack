import { createRemoteJWKSet, customFetch, jwtVerify } from "edge-browser-jose";
import { readNativeApprovedArtifact,type NativeApprovedArtifact } from "./runtime.js";
import {readVm2LaunchBootBinding,type Vm2LaunchBootBinding} from "@vs-code-gpt/shared/browser-only-launch-contract";

export const VM2_NATIVE_ROTATION_RECEIPT_PATH = "/internal/vm2-native/v1/rotation-receipt";
const ISSUER = "https://token.actions.githubusercontent.com";
const JWKS_URL = ISSUER + "/.well-known/jwks";
const AUDIENCE = "mcp-vm2-native-rotation-receipt:v1:";
const REPOSITORY = "iFael/mcp-access-stack", REPOSITORY_ID = "1379020190", OWNER_ID = "185357494";
const ENVIRONMENT = "public-release";
const STAGE_WORKFLOW = REPOSITORY + "/.github/workflows/edge-cas-candidate-stage.yml@refs/heads/main";
const ACTIVATE_WORKFLOW = REPOSITORY + "/.github/workflows/edge-catalog-activate.yml@refs/heads/main";
const LEGACY_SUBJECT = "repo:" + REPOSITORY + ":environment:" + ENVIRONMENT;
const IMMUTABLE_SUBJECT = "repo:iFael@" + OWNER_ID + "/mcp-access-stack@" + REPOSITORY_ID + ":environment:" + ENVIRONMENT;
const SHA = /^[a-f0-9]{40}$/;
const ID = /^[1-9][0-9]{0,14}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const OPERATION = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const NONCE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const KEYS = ["version","phase","sourceCommit","stageRunId","stageOperationId","runId","artifactId",
  "activeDeploymentId","activeVersionId","nonce"] as const;
const ACTIVATION_KEYS = ["activationRunId","activationOperationId","candidateVersionId"] as const;
const MAX_BODY = 2048, MAX_WITNESS = 8192, MAX_AUTH_MS = 60_000;

type DeploymentObservation = Readonly<{activeDeploymentId:string;activeVersionId:string;candidateVersionId:string|null;
  observedAtMs:number;apiEvidenceSha256:string}>;
type StageProof = Readonly<{stageRunId:string;stageOperationId:string;candidateVersionId:string;witnessSha256:string;stageProofSha256:string;observedAtMs:number}>;
const HEX64=/^[a-f0-9]{64}$/;
type NativeRotationRequestReader=Pick<Request,"url"|"method"|"headers"|"signal"|"body">;
type Base = Readonly<{
  version:1; sourceCommit:string; stageRunId:string; stageOperationId:string; runId:string; artifactId:string;
  activeDeploymentId:string; activeVersionId:string; nonce:string; deploymentObservation:DeploymentObservation;
}>;
export type NativeRotationReceiptRequest = (Base & Readonly<{phase:"stage"}>) |
  (Base & Readonly<{phase:"activate";activationRunId:string;activationOperationId:string;candidateVersionId:string;stageProof:StageProof}>);
type OidcPolicy = Readonly<{subject:string;environmentNodeId:string;actorIds:readonly string[]}>;
export type NativeRotationOidcAuthorization = Readonly<{jti:string;expiresAtMs:number;audience:string;runId:string}>;
export type NativeRotationReceiptAuthorization = Readonly<{request:NativeRotationReceiptRequest;authorization:NativeRotationOidcAuthorization}>;
export interface NativeRotationReceiptEnv {
  MCP_EDGE_ENABLED?:string;
  MCP_PUBLIC_BASE_URL?:string;
  MCP_VM2_NATIVE_ROTATION_RECEIPT_ENABLED?:string;
  MCP_VM2_NATIVE_ARTIFACT_ACQUIRE_ENABLED?:string;
  MCP_VM2_NATIVE_RECOVERY_ENABLED?:string;
  MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY?:string;
  MCP_VM2_NATIVE_ROTATION_OIDC_SUBJECT?:string;
  MCP_VM2_NATIVE_ROTATION_ENV_NODE_ID?:string;
  MCP_VM2_NATIVE_ROTATION_OIDC_ACTOR_IDS?:string;
}
function exact(x:unknown,keys:readonly string[]):x is Record<string,unknown> {
  return !!x && typeof x==="object" && !Array.isArray(x) &&
    Object.keys(x).length===keys.length && keys.every(k=>Object.hasOwn(x,k));
}
function matches(x:unknown,re:RegExp):x is string {return typeof x==="string" && re.test(x);}
function validPolicy(p:OidcPolicy):boolean {
  return (p.subject===IMMUTABLE_SUBJECT || p.subject===LEGACY_SUBJECT) &&
    matches(p.environmentNodeId,/^[A-Za-z0-9_+=/-]{1,128}$/) &&
    p.actorIds.length>0 && p.actorIds.length<=8 && p.actorIds.every(x=>matches(x,ID)) &&
    new Set(p.actorIds).size===p.actorIds.length;
}
function protectedPolicy(env:NativeRotationReceiptEnv):OidcPolicy|null {
  if(env.MCP_EDGE_ENABLED!=="true")return null;
  const p={subject:env.MCP_VM2_NATIVE_ROTATION_OIDC_SUBJECT??"",environmentNodeId:env.MCP_VM2_NATIVE_ROTATION_ENV_NODE_ID??"",
    actorIds:(env.MCP_VM2_NATIVE_ROTATION_OIDC_ACTOR_IDS??"").split(",")};
  return validPolicy(p)?p:null;
}
function policy(env:NativeRotationReceiptEnv):OidcPolicy|null {
  return env.MCP_VM2_NATIVE_ROTATION_RECEIPT_ENABLED==="true"?protectedPolicy(env):null;
}
export function readNativeRotationReceiptRequest(x:unknown):NativeRotationReceiptRequest|null {
  if(!x || typeof x!=="object" || Array.isArray(x)) return null;
  const phase=(x as Record<string,unknown>).phase;
  if((phase!=="stage" && phase!=="activate") || !exact(x,phase==="stage"?[...KEYS,"deploymentObservation"]:[...KEYS,...ACTIVATION_KEYS,"deploymentObservation","stageProof"]) ||
    x.version!==1 || !matches(x.sourceCommit,SHA) || !matches(x.stageRunId,ID) ||
    !matches(x.stageOperationId,OPERATION) || !matches(x.runId,ID) || x.runId===x.stageRunId ||
    !matches(x.artifactId,ID) || !matches(x.activeDeploymentId,UUID) ||
    !matches(x.activeVersionId,UUID) || !matches(x.nonce,NONCE)) return null;
  const head={version:1 as const,phase,sourceCommit:x.sourceCommit,stageRunId:x.stageRunId,
    stageOperationId:x.stageOperationId,runId:x.runId,artifactId:x.artifactId,
    activeDeploymentId:x.activeDeploymentId,activeVersionId:x.activeVersionId,nonce:x.nonce};
  const observed=x.deploymentObservation;
  if(!exact(observed,["activeDeploymentId","activeVersionId","candidateVersionId","observedAtMs","apiEvidenceSha256"])||
    observed.activeDeploymentId!==head.activeDeploymentId||observed.activeVersionId!==head.activeVersionId||
    typeof observed.observedAtMs!=="number"||!Number.isSafeInteger(observed.observedAtMs)||observed.observedAtMs<=0||
    !matches(observed.apiEvidenceSha256,HEX64)||
    (phase==="stage"?observed.candidateVersionId!==null:!matches(observed.candidateVersionId,UUID)))return null;
  const deploymentObservation={activeDeploymentId:head.activeDeploymentId,activeVersionId:head.activeVersionId,
    candidateVersionId:observed.candidateVersionId as string|null,observedAtMs:observed.observedAtMs,apiEvidenceSha256:observed.apiEvidenceSha256};
  if(phase==="stage") return Object.freeze({...head,phase,deploymentObservation:Object.freeze(deploymentObservation)});
  if(!matches(x.activationRunId,ID) || x.activationRunId===x.stageRunId || x.activationRunId===x.runId ||
    !matches(x.activationOperationId,OPERATION) || x.activationOperationId===x.stageOperationId ||
    !matches(x.candidateVersionId,UUID) || x.candidateVersionId===x.activeVersionId || x.candidateVersionId!==deploymentObservation.candidateVersionId) return null;
  const proof=x.stageProof;
  if(!exact(proof,["stageRunId","stageOperationId","candidateVersionId","witnessSha256","stageProofSha256","observedAtMs"])||
    proof.stageRunId!==head.stageRunId||proof.stageOperationId!==head.stageOperationId||proof.candidateVersionId!==x.candidateVersionId||
    !matches(proof.witnessSha256,HEX64)||!matches(proof.stageProofSha256,HEX64)||typeof proof.observedAtMs!=="number"||
    !Number.isSafeInteger(proof.observedAtMs)||proof.observedAtMs<=0)return null;
  const stageProof={stageRunId:head.stageRunId,stageOperationId:head.stageOperationId,candidateVersionId:x.candidateVersionId,
    witnessSha256:proof.witnessSha256,stageProofSha256:proof.stageProofSha256,observedAtMs:proof.observedAtMs};
  return Object.freeze({...head,phase,activationRunId:x.activationRunId,activationOperationId:x.activationOperationId,
    candidateVersionId:x.candidateVersionId,deploymentObservation:Object.freeze(deploymentObservation),stageProof:Object.freeze(stageProof)});
}
export async function nativeRotationReceiptAudience(request:NativeRotationReceiptRequest):Promise<string> {
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(request)));
  return AUDIENCE+Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,"0")).join("");
}
function readProtectedWorkflowClaims(x:unknown,request:NativeRotationReceiptRequest,audience:string,p:OidcPolicy,
  prefix:string,now=Date.now()):NativeRotationOidcAuthorization|null {
  if(!validPolicy(p) || !x || typeof x!=="object" || Array.isArray(x) ||
    (!audience.startsWith(prefix)||!matches(audience.slice(prefix.length),HEX64))) return null;
  const c=x as Record<string,unknown>;
  const runId=request.phase==="stage"?request.stageRunId:request.activationRunId;
  const workflow=request.phase==="stage"?STAGE_WORKFLOW:ACTIVATE_WORKFLOW;
  if(c.iss!==ISSUER || c.aud!==audience || c.sub!==p.subject || c.repository!==REPOSITORY ||
    c.repository_id!==REPOSITORY_ID || c.repository_owner_id!==OWNER_ID || c.environment!==ENVIRONMENT ||
    c.environment_node_id!==p.environmentNodeId || !matches(c.actor_id,ID) || !p.actorIds.includes(c.actor_id) ||
    c.workflow_ref!==workflow || c.workflow_sha!==request.sourceCommit || c.sha!==request.sourceCommit ||
    c.ref!=="refs/heads/main" || c.ref_type!=="branch" || (c.ref_protected!=="true" && c.ref_protected!==true) ||
    c.event_name!=="workflow_dispatch" || c.run_id!==runId || c.run_attempt!=="1" ||
    c.runner_environment!=="github-hosted" || (c.job_workflow_ref!==undefined && c.job_workflow_ref!==workflow) ||
    (c.job_workflow_sha!==undefined && c.job_workflow_sha!==request.sourceCommit) ||
    !matches(c.jti,/^[A-Za-z0-9_-]{1,128}$/) || typeof c.iat!=="number" || !Number.isSafeInteger(c.iat) ||
    typeof c.nbf!=="number" || !Number.isSafeInteger(c.nbf) || typeof c.exp!=="number" || !Number.isSafeInteger(c.exp) ||
    c.iat<=0 || c.nbf<=0 || c.exp<=c.iat || c.nbf>=c.exp ||
    c.iat*1000>now || c.nbf*1000>now) return null;
  const issuedAtMs=c.iat*1000;
  const observedTimes=[request.deploymentObservation.observedAtMs,...(request.phase==="activate"?[request.stageProof.observedAtMs]:[])];
  // The protected workflow authenticates its *actual* fresh API observations
  // with this exact body audience. They must predate token issuance (subsecond
  // granularity allowed) and cannot be stale or future.
  if(observedTimes.some(t=>t>now||t>issuedAtMs+999||now-t>=MAX_AUTH_MS))return null;
  const expiresAtMs=Math.min(c.exp*1000,c.iat*1000+MAX_AUTH_MS,...observedTimes.map(t=>t+MAX_AUTH_MS));
  if(!Number.isSafeInteger(expiresAtMs) || now>=expiresAtMs) return null;
  return Object.freeze({jti:c.jti,expiresAtMs,audience,runId});
}
export function readNativeRotationOidcClaims(x:unknown,request:NativeRotationReceiptRequest,audience:string,p:OidcPolicy,now=Date.now()):NativeRotationOidcAuthorization|null {
  return readProtectedWorkflowClaims(x,request,audience,p,AUDIENCE,now);
}
export async function fetchNativeRotationJwks(url:string,init:RequestInit,fetchImpl:typeof fetch=fetch):Promise<Response>{
  if(url!==JWKS_URL)throw new Error("VM2 rotation OIDC JWKS refused");
  const response=await fetchImpl(url,{...init,redirect:"manual"});
  if(response.status!==200||response.redirected)throw new Error("VM2 rotation OIDC JWKS refused");
  return response;
}
const jwks=createRemoteJWKSet(new URL(JWKS_URL),{
  timeoutDuration:5000,cooldownDuration:30_000,cacheMaxAge:60_000,
  [customFetch]:(url,init)=>fetchNativeRotationJwks(url,init)
});
export function isNativeVm2RotationReceiptRequest(r:NativeRotationRequestReader):boolean {
  return new URL(r.url).pathname===VM2_NATIVE_ROTATION_RECEIPT_PATH;
}
function route(r:NativeRotationRequestReader,env:NativeRotationReceiptEnv):boolean {
  try {
    const u=new URL(r.url), base=new URL(env.MCP_PUBLIC_BASE_URL??"");
    return base.protocol==="https:" && !base.username && !base.password && !base.port &&
      u.origin===base.origin && u.pathname===VM2_NATIVE_ROTATION_RECEIPT_PATH && !u.search &&
      r.method==="POST" && r.headers.get("content-type")==="application/json" && !r.signal.aborted;
  }catch{return false;}
}
async function body(r:NativeRotationRequestReader):Promise<NativeRotationReceiptRequest|null> {
  const declared=r.headers.get("content-length");
  if(declared!==null && (!/^[1-9][0-9]{0,3}$/.test(declared) || Number(declared)>MAX_BODY)) return null;
  const reader=r.body?.getReader(); if(!reader)return null;
  const data=new Uint8Array(MAX_BODY);let size=0;
  try{
    for(;;){
      const next=await reader.read();if(next.done)break;
      if(r.signal.aborted || size+next.value.byteLength>MAX_BODY){void reader.cancel().catch(()=>undefined);return null;}
      data.set(next.value,size);size+=next.value.byteLength;
    }
    if(declared!==null && size!==Number(declared))return null;
    const text=new TextDecoder("utf-8",{fatal:true}).decode(data.subarray(0,size));
    const parsed=readNativeRotationReceiptRequest(JSON.parse(text));
    return parsed && JSON.stringify(parsed)===text?parsed:null;
  }catch{return null;}finally{reader.releaseLock();}
}
// Worker can reject before forwarding; the authoritative DO must independently
// validate the same signed request and atomically consume nonce/jti in its
// existing owner/launch transaction. Authentication alone is never a receipt.
const verifiedAuthorizations=new WeakSet<object>();
export function isVerifiedNativeRotationReceiptAuthorization(a:unknown):a is NativeRotationReceiptAuthorization {
  return !!a&&typeof a==="object"&&verifiedAuthorizations.has(a);
}
export async function authorizeNativeVm2RotationReceipt(r:NativeRotationRequestReader,env:NativeRotationReceiptEnv):Promise<NativeRotationReceiptAuthorization|null>{
  const p=policy(env);if(!p||!route(r,env))return null;
  const token=r.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/)?.[1];
  if(!token||token.length>16_384)return null;
  try{
    const request=await body(r);
    if(!request)return null;
    const audience=await nativeRotationReceiptAudience(request);
    const {payload,protectedHeader}=await jwtVerify(token,jwks,{issuer:ISSUER,audience,subject:p.subject,
      algorithms:["RS256"],requiredClaims:["iss","aud","sub","iat","nbf","exp","jti"],maxTokenAge:60});
    const authorization=readNativeRotationOidcClaims(payload,request,audience,p);
    const current=policy(env);
    if(protectedHeader.alg!=="RS256" || !matches(protectedHeader.kid,/^[A-Za-z0-9_-]{1,128}$/) ||
      !authorization||!current||JSON.stringify(current)!==JSON.stringify(p)||!route(r,env))return null;
    const admitted=Object.freeze({request,authorization});
    verifiedAuthorizations.add(admitted);
    return admitted;
  }catch{return null;}
}
const hidden=()=>new Response(null,{status:404,headers:{"cache-control":"no-store"}});
export async function serveNativeVm2RotationReceipt(r:NativeRotationRequestReader,env:NativeRotationReceiptEnv,
  readOnce:(input:NativeRotationReceiptAuthorization,signal:AbortSignal)=>Promise<unknown>):Promise<Response>{
  const initial=policy(env);
  const a=await authorizeNativeVm2RotationReceipt(r,env);if(!a||!initial)return hidden();
  try{
    // readOnce MUST be the existing durable authority CAS, not a caller echo
    // or boolean. Missing/revoked/stale root and owner evidence never returns.
    const witness=await readOnce(a,r.signal);
    if(r.signal.aborted || Date.now()>=a.authorization.expiresAtMs || JSON.stringify(policy(env))!==JSON.stringify(initial) ||
      !exact(witness,["approvedArtifact","installGrantSha256","catalogContractRevision","installedBinding","consent","activeDeploymentId","activeVersionId"]) ||
      witness.activeDeploymentId!==a.request.activeDeploymentId || witness.activeVersionId!==a.request.activeVersionId) return hidden();
    const result=JSON.stringify({version:1,request:a.request,witness});
    if(new TextEncoder().encode(result).length>MAX_WITNESS)return hidden();
    return new Response(result,{status:200,headers:{"content-type":"application/json","cache-control":"no-store","x-content-type-options":"nosniff"}});
  }catch{return hidden();}
}

export const VM2_NATIVE_ACQUIRE_ARTIFACT_PATH="/internal/vm2-native/v1/acquire-artifact";
const ACQUIRE_AUDIENCE="mcp-vm2-native-artifact-acquire:v1:";
const ACQUIRE_KEYS=[...KEYS,"approvedArtifact","catalogContractRevision","zipLength","zipSha256","urlSha256","issuedAtMs","expiresAtMs","deploymentObservation"] as const;
type StageReceipt=Extract<NativeRotationReceiptRequest,{phase:"stage"}>;
export type NativeArtifactAcquireRequest=Readonly<Omit<StageReceipt,"phase"> & {phase:"acquire";approvedArtifact:NativeApprovedArtifact;
  catalogContractRevision:string;zipLength:number;zipSha256:string;urlSha256:string;issuedAtMs:number;expiresAtMs:number}>;
export type NativeArtifactAcquireAuthorization=Readonly<{request:NativeArtifactAcquireRequest;authorization:NativeRotationOidcAuthorization;downloadUrl:string}>;
const acquireVerified=new WeakSet<object>();
export function isVerifiedNativeArtifactAcquireAuthorization(x:unknown):x is NativeArtifactAcquireAuthorization{
  return !!x&&typeof x==="object"&&acquireVerified.has(x);
}
function acquirePolicy(env:NativeRotationReceiptEnv):OidcPolicy|null{
  return env.MCP_VM2_NATIVE_ARTIFACT_ACQUIRE_ENABLED==="true"?protectedPolicy(env):null;
}
export function readNativeArtifactAcquireRequest(x:unknown):NativeArtifactAcquireRequest|null{
  if(!exact(x,ACQUIRE_KEYS)||x.phase!=="acquire"||!matches(x.catalogContractRevision,HEX64)||typeof x.zipLength!=="number"||!Number.isSafeInteger(x.zipLength)||
    x.zipLength<=0||x.zipLength>129*1024*1024||!matches(x.zipSha256,HEX64)||!matches(x.urlSha256,HEX64)||
    typeof x.issuedAtMs!=="number"||!Number.isSafeInteger(x.issuedAtMs)||typeof x.expiresAtMs!=="number"||
    !Number.isSafeInteger(x.expiresAtMs)||x.issuedAtMs<=0||x.expiresAtMs<=x.issuedAtMs||x.expiresAtMs-x.issuedAtMs>60_000)return null;
  const {approvedArtifact,catalogContractRevision,zipLength,zipSha256,urlSha256,issuedAtMs,expiresAtMs,deploymentObservation,...base}=x;
  const stage=readNativeRotationReceiptRequest({...base,phase:"stage",deploymentObservation});
  if(stage?.phase!=="stage"||!approvedArtifact||typeof approvedArtifact!=="object"||Array.isArray(approvedArtifact))return null;
  const a=approvedArtifact as Record<string,unknown>;
  if(!matches(a.archiveSha256,HEX64))return null;
  const verified=readNativeApprovedArtifact(a,stage.sourceCommit,a.archiveSha256);
  if(!verified||verified.runId!==stage.runId||verified.artifactId!==stage.artifactId)return null;
  const {deploymentObservation:observation,...head}=stage;
  // Canonical artifact order independent of caller input.
  const artifact=Object.freeze({repositoryId:verified.repositoryId,sourceCommit:verified.sourceCommit,archiveLength:verified.archiveLength,
    archiveSha256:verified.archiveSha256,manifestSha256:verified.manifestSha256,bundleSha256:verified.bundleSha256,
    runId:verified.runId,runAttempt:verified.runAttempt,artifactId:verified.artifactId});
  return Object.freeze({...head,phase:"acquire",approvedArtifact:artifact,catalogContractRevision,zipLength,zipSha256,urlSha256,issuedAtMs,expiresAtMs,
    deploymentObservation:observation});
}
function allowedDownloadUrl(x:unknown):x is string{
  if(typeof x!=="string"||x.length<1||x.length>4096||!/^[!-~]+$/u.test(x))return false;
  try{const u=new URL(x),h=u.hostname;
    return u.protocol==="https:"&&!u.username&&!u.password&&(!u.port||u.port==="443")&&!u.hash&&!!u.search&&
      [".blob.core.windows.net",".actions.githubusercontent.com",".githubusercontent.com"].some(s=>h.endsWith(s)&&h.length>s.length);
  }catch{return false;}
}
async function acquireEnvelope(r:NativeRotationRequestReader):Promise<{request:NativeArtifactAcquireRequest;downloadUrl:string}|null>{
  const declared=r.headers.get("content-length");
  if(declared!==null&&(!/^[1-9][0-9]{0,3}$/u.test(declared)||Number(declared)>8192))return null;
  const reader=r.body?.getReader();if(!reader)return null;
  const data=new Uint8Array(8192),deadline=Date.now()+3000;let n=0;
  try{for(;;){if(r.signal.aborted||Date.now()>=deadline)return null;
    let timer:ReturnType<typeof setTimeout>|undefined;
    const next=await Promise.race([reader.read(),new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),Math.max(0,deadline-Date.now()));})]).finally(()=>clearTimeout(timer));
    if(!next||r.signal.aborted||Date.now()>=deadline)return null;if(next.done)break;
    if(n+next.value.byteLength>data.length)return null;data.set(next.value,n);n+=next.value.byteLength;}
    if(declared!==null&&n!==Number(declared))return null;
    const text=new TextDecoder("utf-8",{fatal:true}).decode(data.subarray(0,n)),value:unknown=JSON.parse(text);
    if(!exact(value,["request","downloadUrl"])||!allowedDownloadUrl(value.downloadUrl))return null;
    const request=readNativeArtifactAcquireRequest(value.request);
    return request&&JSON.stringify({request,downloadUrl:value.downloadUrl})===text?{request,downloadUrl:value.downloadUrl}:null;
  }catch{return null;}finally{data.fill(0);void reader.cancel().catch(()=>undefined);}
}
function acquireRoute(r:NativeRotationRequestReader,env:NativeRotationReceiptEnv):boolean{
  try{const u=new URL(r.url),base=new URL(env.MCP_PUBLIC_BASE_URL??"");
    return base.protocol==="https:"&&!base.username&&!base.password&&!base.port&&base.origin===u.origin&&
      u.pathname===VM2_NATIVE_ACQUIRE_ARTIFACT_PATH&&!u.search&&r.method==="POST"&&r.headers.get("content-type")==="application/json"&&!r.signal.aborted;
  }catch{return false;}
}
export function isNativeArtifactAcquireRequest(r:Pick<Request,"url">):boolean{return new URL(r.url).pathname===VM2_NATIVE_ACQUIRE_ARTIFACT_PATH;}
async function asciiSha(x:string):Promise<string>{return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(x))),
  n=>n.toString(16).padStart(2,"0")).join("");}
export async function authorizeNativeArtifactAcquire(r:NativeRotationRequestReader,env:NativeRotationReceiptEnv):Promise<NativeArtifactAcquireAuthorization|null>{
  const p=acquirePolicy(env);if(!p||!acquireRoute(r,env))return null;
  const token=r.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/)?.[1];
  if(!token||token.length>16384)return null;
  try{
    const envelope=await acquireEnvelope(r);if(!envelope)return null;
    const {request,downloadUrl}=envelope;
    if(await asciiSha(downloadUrl)!==request.urlSha256||Date.now()<request.issuedAtMs||Date.now()>=request.expiresAtMs)return null;
    const audience=ACQUIRE_AUDIENCE+await asciiSha(JSON.stringify(request));
    const {payload,protectedHeader}=await jwtVerify(token,jwks,{issuer:ISSUER,audience,subject:p.subject,algorithms:["RS256"],
      requiredClaims:["iss","aud","sub","iat","nbf","exp","jti"],maxTokenAge:60});
    const {approvedArtifact,catalogContractRevision,zipLength,zipSha256,urlSha256,issuedAtMs,expiresAtMs,...base}=request;
    const stage=readNativeRotationReceiptRequest({...base,phase:"stage"});
    if(stage?.phase!=="stage"||typeof payload.iat!=="number"||issuedAtMs>payload.iat*1000+999)return null;
    const auth=readProtectedWorkflowClaims(payload,stage,audience,p,ACQUIRE_AUDIENCE);
    if(!auth||protectedHeader.alg!=="RS256"||!matches(protectedHeader.kid,/^[A-Za-z0-9_-]{1,128}$/)||
      !acquireRoute(r,env)||JSON.stringify(acquirePolicy(env))!==JSON.stringify(p))return null;
    const authorization=Object.freeze({...auth,expiresAtMs:Math.min(auth.expiresAtMs,expiresAtMs)});
    if(Date.now()>=authorization.expiresAtMs)return null;
    const admitted=Object.freeze({request,authorization,downloadUrl});acquireVerified.add(admitted);return admitted;
  }catch{return null;}
}
export async function serveNativeArtifactAcquire(r:NativeRotationRequestReader,env:NativeRotationReceiptEnv,
  acquire:(a:NativeArtifactAcquireAuthorization,signal:AbortSignal)=>Promise<unknown>):Promise<Response>{
  const initial=acquirePolicy(env);
  const a=await authorizeNativeArtifactAcquire(r,env);if(!a||!initial)return hidden();
  try{
    const result=await acquire(a,r.signal),artifact=a.request.approvedArtifact;
    if(r.signal.aborted||Date.now()>=a.authorization.expiresAtMs||JSON.stringify(acquirePolicy(env))!==JSON.stringify(initial)||
      !exact(result,["version","status","operationId","planSha256","artifact","catalogContractRevision","candidate"])||result.version!==1||
      result.status!=="candidate-verified-off"||result.operationId!==a.request.nonce||!matches(result.planSha256,HEX64)||
      result.candidate!=="candidate-"+artifact.sourceCommit+"-"+artifact.archiveSha256.slice(0,16)||
      result.catalogContractRevision!==a.request.catalogContractRevision||JSON.stringify(result.artifact)!==JSON.stringify(artifact))return hidden();
    return Response.json(result,{headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}});
  }catch{return hidden();}
}

export const VM2_NATIVE_RECOVERY_METADATA_PATH="/internal/vm2-native/v1/recovery-metadata-receipt";
const RECOVERY_METADATA_AUDIENCE="mcp-vm2-native-recovery-metadata:v1:";
type RecoveryApproval=Readonly<{version:1;kind:"approved-recovery-placement";operationId:string;intentSha256:string;hostQuiescentSha256:string;
  terminalSha256:string;binding:Vm2LaunchBootBinding;issuerSpkiSha256:string;artifact:NativeApprovedArtifact;approvedMigrationSha256:string}>;
export type NativeRecoveryMetadataRequest=Readonly<{receipt:NativeRotationReceiptRequest;kind:"terminal"|"placement";
  approval:RecoveryApproval|null;catalogContractRevision:string;artifactSourceCommit:string}>;
export type NativeRecoveryMetadataAuthorization=Readonly<{request:NativeRecoveryMetadataRequest;authorization:NativeRotationOidcAuthorization}>;
function recoveryMetadataPolicy(env:NativeRotationReceiptEnv):OidcPolicy|null{
  // The durable-object reader independently checks active placement lineage.
  return env.MCP_VM2_NATIVE_RECOVERY_ENABLED==="true"?policy(env):null;
}
export function readNativeRecoveryMetadataRequest(x:unknown):NativeRecoveryMetadataRequest|null{
  if(!exact(x,["receipt","kind","approval","catalogContractRevision","artifactSourceCommit"])||!matches(x.catalogContractRevision,HEX64)||
    !matches(x.artifactSourceCommit,SHA))return null;
  const receipt=readNativeRotationReceiptRequest(x.receipt);
  if(!receipt)return null;
  if(x.kind==="terminal"&&x.approval===null&&receipt.phase==="stage"&&x.artifactSourceCommit===receipt.sourceCommit)
    return Object.freeze({receipt,kind:"terminal",approval:null,catalogContractRevision:x.catalogContractRevision,artifactSourceCommit:x.artifactSourceCommit});
  if(x.kind!=="placement"||!exact(x.approval,["version","kind","operationId","intentSha256","hostQuiescentSha256","terminalSha256",
    "binding","issuerSpkiSha256","artifact","approvedMigrationSha256"]))return null;
  const a=x.approval,binding=readVm2LaunchBootBinding(a.binding),artifact=binding&&readNativeApprovedArtifact(a.artifact,binding.sourceCommit,binding.archiveSha256);
  if(a.version!==1||a.kind!=="approved-recovery-placement"||!matches(a.operationId,OPERATION)||!matches(a.intentSha256,HEX64)||
    !matches(a.hostQuiescentSha256,HEX64)||!matches(a.terminalSha256,HEX64)||!matches(a.issuerSpkiSha256,HEX64)||
    !matches(a.approvedMigrationSha256,HEX64)||!binding||!artifact||binding.sourceCommit!==x.artifactSourceCommit||
    artifact.runId!==receipt.runId||artifact.artifactId!==receipt.artifactId)return null;
  const approval:RecoveryApproval=Object.freeze({version:1,kind:"approved-recovery-placement",operationId:a.operationId,intentSha256:a.intentSha256,
    hostQuiescentSha256:a.hostQuiescentSha256,terminalSha256:a.terminalSha256,binding,issuerSpkiSha256:a.issuerSpkiSha256,
    artifact:Object.freeze({repositoryId:artifact.repositoryId,sourceCommit:artifact.sourceCommit,archiveLength:artifact.archiveLength,archiveSha256:artifact.archiveSha256,
      manifestSha256:artifact.manifestSha256,bundleSha256:artifact.bundleSha256,runId:artifact.runId,runAttempt:artifact.runAttempt,artifactId:artifact.artifactId}),
    approvedMigrationSha256:a.approvedMigrationSha256});
  return Object.freeze({receipt,kind:"placement",approval,catalogContractRevision:x.catalogContractRevision,artifactSourceCommit:x.artifactSourceCommit});
}
export async function nativeRecoveryMetadataAudience(q:NativeRecoveryMetadataRequest):Promise<string>{
  const h=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(q)));
  return RECOVERY_METADATA_AUDIENCE+Array.from(new Uint8Array(h),n=>n.toString(16).padStart(2,"0")).join("");
}
export function readNativeRecoveryMetadataOidcClaims(x:unknown,q:NativeRecoveryMetadataRequest,audience:string,p:OidcPolicy,now=Date.now()):NativeRotationOidcAuthorization|null{
  return readProtectedWorkflowClaims(x,q.receipt,audience,p,RECOVERY_METADATA_AUDIENCE,now);
}
export function isNativeRecoveryMetadataReceiptRequest(r:NativeRotationRequestReader):boolean{
  return new URL(r.url).pathname===VM2_NATIVE_RECOVERY_METADATA_PATH;
}
function recoveryMetadataRoute(r:NativeRotationRequestReader,env:NativeRotationReceiptEnv):boolean{
  try{
    const u=new URL(r.url),base=new URL(env.MCP_PUBLIC_BASE_URL??"");
    return base.protocol==="https:"&&!base.username&&!base.password&&!base.port&&u.origin===base.origin&&
      u.pathname===VM2_NATIVE_RECOVERY_METADATA_PATH&&!u.search&&r.method==="POST"&&
      r.headers.get("content-type")==="application/json"&&!r.headers.has("content-encoding")&&!r.signal.aborted;
  }catch{return false;}
}
const recoveryMetadataVerified=new WeakSet<object>();
export function isVerifiedNativeRecoveryMetadataAuthorization(x:unknown):x is NativeRecoveryMetadataAuthorization{
  return !!x&&typeof x==="object"&&recoveryMetadataVerified.has(x);
}
async function recoveryMetadataBody(r:NativeRotationRequestReader):Promise<NativeRecoveryMetadataRequest|null>{
  const declared=r.headers.get("content-length"),max=8192,end=Date.now()+3000;
  if(declared!==null&&(!/^[1-9][0-9]{0,3}$/.test(declared)||Number(declared)>max))return null;
  const reader=r.body?.getReader();if(!reader)return null;
  const data=new Uint8Array(max);let size=0;
  try{
    for(;;){
      if(r.signal.aborted||Date.now()>=end)return null;
      let timer:ReturnType<typeof setTimeout>|undefined;
      const next=await Promise.race([reader.read(),new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),Math.max(0,end-Date.now()));})]).finally(()=>clearTimeout(timer));
      if(!next||r.signal.aborted||Date.now()>=end)return null;
      if(next.done)break;
      if(size+next.value.byteLength>max)return null;data.set(next.value,size);size+=next.value.byteLength;
    }
    if(declared!==null&&size!==Number(declared))return null;
    const raw=new TextDecoder("utf-8",{fatal:true}).decode(data.subarray(0,size)),q=readNativeRecoveryMetadataRequest(JSON.parse(raw));
    return q&&JSON.stringify(q)===raw?q:null;
  }catch{return null;}finally{data.fill(0);void reader.cancel().catch(()=>undefined);}
}
export async function authorizeNativeRecoveryMetadataReceipt(r:NativeRotationRequestReader,env:NativeRotationReceiptEnv):Promise<NativeRecoveryMetadataAuthorization|null>{
  const p=recoveryMetadataPolicy(env);if(!p||!recoveryMetadataRoute(r,env))return null;
  const placement=env.MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY;
  const token=r.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/)?.[1];
  if(!token||token.length>16384)return null;
  try{
    const request=await recoveryMetadataBody(r);if(!request)return null;
    const audience=await nativeRecoveryMetadataAudience(request);
    const {payload,protectedHeader}=await jwtVerify(token,jwks,{issuer:ISSUER,audience,subject:p.subject,
      algorithms:["RS256"],requiredClaims:["iss","aud","sub","iat","nbf","exp","jti"],maxTokenAge:60});
    const authorization=readNativeRecoveryMetadataOidcClaims(payload,request,audience,p),current=recoveryMetadataPolicy(env);
    if(protectedHeader.alg!=="RS256"||!matches(protectedHeader.kid,/^[A-Za-z0-9_-]{1,128}$/)||
      !authorization||!current||JSON.stringify(current)!==JSON.stringify(p)||
      env.MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY!==placement||!recoveryMetadataRoute(r,env))return null;
    const admitted=Object.freeze({request,authorization});recoveryMetadataVerified.add(admitted);return admitted;
  }catch{return null;}
}
export async function serveNativeRecoveryMetadataReceipt(r:NativeRotationRequestReader,env:NativeRotationReceiptEnv,
  readOnce:(a:NativeRecoveryMetadataAuthorization,signal:AbortSignal)=>Promise<unknown>):Promise<Response>{
  const placement=env.MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY;
  const initial=recoveryMetadataPolicy(env),a=await authorizeNativeRecoveryMetadataReceipt(r,env);
  if(!initial||!a)return hidden();
  try{
    const witness=await readOnce(a,r.signal);
    if(r.signal.aborted||Date.now()>=a.authorization.expiresAtMs||JSON.stringify(recoveryMetadataPolicy(env))!==JSON.stringify(initial)||
      env.MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY!==placement||
      !exact(witness,["activeDeploymentId","activeVersionId","catalogContractRevision","priorIntent","priorIntentSha256","terminal","consent","placementWitness"])||
      witness.activeDeploymentId!==a.request.receipt.activeDeploymentId||witness.activeVersionId!==a.request.receipt.activeVersionId||
      witness.catalogContractRevision!==a.request.catalogContractRevision||
      (a.request.kind==="terminal"?witness.placementWitness!==null:!witness.placementWitness))return hidden();
    const body=JSON.stringify({version:1,request:a.request,witness});
    return new TextEncoder().encode(body).length<=16384?new Response(body,{status:200,headers:{"content-type":"application/json","cache-control":"no-store","x-content-type-options":"nosniff"}}):hidden();
  }catch{return hidden();}
}
