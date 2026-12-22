// Offline candidate: SHA-256 commitments for the protected inventory workflow.
// No token, Cloudflare resource identifier, routes, or raw provider payload comes out of this module.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const REPO = "iFael/mcp-access-stack";
export const WORKFLOW = ".github/workflows/cloudflare-version-inventory.yml";
export const SCHEMA = "vm2-prod-metadata-commitments/v1";
const PROD = "mcp-access-stack";
const hex32 = /^[a-f0-9]{32}$/u;
const hex40 = /^[a-f0-9]{40}$/u;
const hex64 = /^[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const uuidAny = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const na = /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/u;
const labels = ["worker","deployment","version","namespace","runtime","subdomain"];
const obj = x => x !== null && typeof x === "object" && !Array.isArray(x) ? x : {};
const exact = (x,keys) => Object.keys(obj(x)).sort().join("\0") === [...keys].sort().join("\0");
const sha = s => createHash("sha256").update(s).digest("hex");
const gate = (condition,code) => {if(!condition)throw Error(code);};
const serial = value => JSON.stringify(value,(_k,v) => Object.keys(obj(v)).length===0 ? v :
  Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])));

export function commitment(planSha,label,value) {
  gate(hex64.test(planSha) && labels.includes(label) && typeof value==="string" &&
    !value.includes("\0") && Buffer.byteLength(value)<=1024,"WITNESS_COMMITMENT_INPUT_INVALID");
  return sha(SCHEMA+"\0"+planSha+"\0"+label+"\0"+value);
}
export function normalizeNamespace(value) {
  gate(typeof value==="string" && na.test(value),"WITNESS_NAMESPACE_ID_INVALID");
  return value.replaceAll("-","");
}
export function exactWitnessRequest(x) {
  gate(exact(x,["planSha","stage","nonce","headSha"]) && hex64.test(x.planSha) &&
    (x.stage==="before"||x.stage==="after") && uuid.test(x.nonce) && hex40.test(x.headSha),"WITNESS_REQUEST_INVALID");
  return x;
}
export function decodeWitness(x) {
  gate(exact(x,["schema","planSha","stage","nonce","headSha","capturedAtMs","commitments"]) && x.schema===SCHEMA &&
    Number.isSafeInteger(x.capturedAtMs) && x.capturedAtMs>0 && exact(x.commitments,labels) &&
    labels.every(key=>typeof x.commitments[key]==="string" && hex64.test(x.commitments[key])),"WITNESS_RECEIPT_SHAPE_INVALID");
  exactWitnessRequest({planSha:x.planSha,stage:x.stage,nonce:x.nonce,headSha:x.headSha});
  return x;
}
async function readJson(response) {
  gate(response.ok,"CLOUDFLARE_METADATA_READ_REFUSED");
  const stream=response.body?.getReader();
  gate(stream,"CLOUDFLARE_METADATA_RESPONSE_INVALID");
  const chunks=[];let size=0;
  for(;;){
    const n=await stream.read();
    if(n.done)break;
    size+=n.value.length;
    if(size>2*1024*1024){await stream.cancel().catch(()=>{});throw Error("CLOUDFLARE_METADATA_RESPONSE_TOO_LARGE");}
    chunks.push(n.value);
  }
  let doc;
  try{doc=JSON.parse(Buffer.concat(chunks).toString("utf8"));}catch{throw Error("CLOUDFLARE_METADATA_RESPONSE_INVALID");}
  gate(doc.success===true && Array.isArray(doc.errors) && !doc.errors.length &&
    Object.keys(obj(doc.result)).length>0,"CLOUDFLARE_METADATA_RESPONSE_INVALID");
  return doc.result;
}
export async function collectProductionWitness({accountId,token,request},fetchGet=fetch,now=Date.now) {
  gate(typeof accountId==="string" && hex32.test(accountId) && typeof token==="string" &&
    /^[A-Za-z0-9_-]{20,128}$/u.test(token),"WITNESS_READ_ONLY_CONTEXT_INVALID");
  exactWitnessRequest(request);
  const base="https://api.cloudflare.com/client/v4/accounts/"+accountId+"/workers";
  async function read(p){
    try{return await readJson(await fetchGet(base+p,{
      method:"GET",redirect:"error",signal:AbortSignal.timeout(8_000),
      headers:{authorization:"Bearer "+token,accept:"application/json"},
    }));}
    catch{throw Error("CLOUDFLARE_METADATA_GET_UNVERIFIED");}
  }
  async function worker() {
    const w=await read("/workers/"+PROD), s=obj(w.subdomain);
    gate(w.name===PROD && typeof w.id==="string" && hex32.test(w.id) &&
      typeof s.enabled==="boolean" && typeof s.previews_enabled==="boolean" &&
      typeof s.url==="string","CF_PRODUCTION_WORKER_METADATA_UNVERIFIED");
    const u=new URL(s.url);
    gate(u.protocol==="https:" && u.hostname.startsWith(PROD+".") && u.hostname.endsWith(".workers.dev") &&
      u.pathname==="/"&&!u.search&&!u.hash&&!u.username&&!u.password&&!u.port,"CF_PRODUCTION_SUBDOMAIN_UNVERIFIED");
    return {id:w.id,subdomain:[s.enabled,s.previews_enabled,u.origin]};
  }
  async function deployment() {
    // The documented first row serves traffic. Do not treat page size as proof of activity.
    const row=(await read("/scripts/"+PROD+"/deployments")).deployments;
    gate(Array.isArray(row),"CF_PRODUCTION_DEPLOYMENT_LIST_SHAPE_UNVERIFIED");
    gate(row.length>0&&row.length<=100,"CF_PRODUCTION_DEPLOYMENT_LIST_SIZE_UNVERIFIED");
    const r=obj(row[0]),v=r.versions;
    gate(typeof r.id==="string"&&uuidAny.test(r.id)&&Array.isArray(v)&&v.length===1&&
      typeof obj(v[0]).version_id==="string"&&uuidAny.test(v[0].version_id)&&v[0].percentage===100,
      "CF_PRODUCTION_TRAFFIC_NOT_SINGLE_100");
    return {id:r.id,version:v[0].version_id};
  }
  const [beforeWorker,beforeDeployment]=await Promise.all([worker(),deployment()]);
  const v=await read("/workers/"+beforeWorker.id+"/versions/"+beforeDeployment.version);
  // Get Worker Version omits this field only when there are zero explicit flags.
  const flags=Object.hasOwn(v,"compatibility_flags")?v.compatibility_flags:[];
  gate(v.id===beforeDeployment.version&&Array.isArray(v.bindings)&&typeof v.compatibility_date==="string"&&
    /^\d{4}-\d{2}-\d{2}$/u.test(v.compatibility_date)&&Array.isArray(flags)&&
    flags.every(f=>typeof f==="string"&&/^[a-z0-9_]+$/u.test(f))&&
    new Set(flags).size===flags.length,"CF_PRODUCTION_VERSION_METADATA_UNVERIFIED");
  const m=v.bindings.filter(r=>obj(r).name==="MCP_SESSION");
  gate(m.length===1&&m[0].type==="durable_object_namespace"&&m[0].class_name==="McpSession"&&
    (m[0].script_name===undefined||m[0].script_name===PROD),"CF_PRODUCTION_NAMESPACE_BINDING_UNVERIFIED");
  const namespace=normalizeNamespace(m[0].namespace_id);
  const [afterWorker,afterDeployment]=await Promise.all([worker(),deployment()]);
  gate(serial(beforeWorker)===serial(afterWorker)&&serial(beforeDeployment)===serial(afterDeployment),
    "CF_PRODUCTION_CHANGED_DURING_METADATA_READ");
  const values={worker:beforeWorker.id,deployment:beforeDeployment.id,version:beforeDeployment.version,namespace,
    runtime:serial([v.compatibility_date,[...flags].sort()]),subdomain:serial(beforeWorker.subdomain)};
  return decodeWitness({schema:SCHEMA,...request,capturedAtMs:now(),
    commitments:Object.fromEntries(labels.map(k=>[k,commitment(request.planSha,k,values[k])]))});
}
export function assertAuthorizedActionContext(env,request) {
  exactWitnessRequest(request);
  gate(env.GITHUB_EVENT_NAME==="workflow_dispatch"&&env.GITHUB_REPOSITORY===REPO&&
    env.GITHUB_WORKFLOW_REF===REPO+"/"+WORKFLOW+"@refs/heads/main"&&env.GITHUB_REF==="refs/heads/main"&&
    env.GITHUB_REF_PROTECTED==="true"&&env.GITHUB_RUN_ATTEMPT==="1"&&env.GITHUB_SHA===request.headSha,
    "WITNESS_PROTECTED_GITHUB_CONTEXT_REQUIRED");
}
const invoked=process.argv[1] && fileURLToPath(import.meta.url)===resolve(process.argv[1]);
if(invoked){
  try{
    const env=process.env;
    const request={planSha:env.WITNESS_PLAN_SHA,stage:env.WITNESS_STAGE,nonce:env.OPERATION_ID,headSha:env.EXPECTED_MAIN_SHA};
    assertAuthorizedActionContext(env,request);
    const witness=await collectProductionWitness({accountId:env.CF_ACCOUNT_ID,token:env.CF_PROVENANCE_READ_TOKEN,request});
    // Only strict verified commitments and challenge context enter GitHub output.
    process.stdout.write(JSON.stringify(witness)+"\n");
  } catch (e) {
    const code=e instanceof Error&&/^(?:CF_|CLOUDFLARE_|WITNESS_)[A-Z0-9_]{4,100}$/u.test(e.message)?e.message:"WITNESS_COLLECTION_UNVERIFIED";
    process.stderr.write(code+"\n");process.exitCode=1;
  }
}
