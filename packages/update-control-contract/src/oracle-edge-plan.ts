/** Private human operation on the existing authenticated release-control socket.
 * There is deliberately no owner, target, transport permission or effect in the form. */
export const EDGE_PLAN_REPOSITORY = "repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767";
// The prior Worker already checks the release-control Origin before replacing
// a socket. A separate planning Origin also protects reverse-order rollback.
export const EDGE_PLAN_ORIGIN = "https://mcp-v3-oracle-edge-plan.invalid";
export const EDGE_PLAN_LIFETIME_MS = 5_000;
export const EDGE_PLAN_ADMIN_PATH = "/admin/edge-plans";

export type EdgePlanRequest =
  | {action:"register"|"lookup";decisionId:string}
  | {action:"cancel";decisionId:string;cancellationId:string};

export interface EdgePlanCommand {
  method:"edge_plan";
  arguments:EdgePlanRequest;
  principal:{
    audience:"oracle-edge-planning-v1";
    workspaceId:"mcp-access-stack";
    repositoryId:typeof EDGE_PLAN_REPOSITORY;
    issuer:string;
    subject:string;
    nonce:string;
    issuedAt:number;
    expiresAt:number;
  };
}

export interface EdgePlanResult {
  nonce:string;
  action:EdgePlanRequest["action"];
  decisionId:string;
  runId:string;
  sourceSha:string;
  planDigest:string;
  stageId:string;
  activationId:string;
  lastSeq:number;
  status:"planned"|"cancelled";
}

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
export function isPlanId(value:unknown):value is string {
  return typeof value==="string" && uuid.test(value);
}

export function isPlanUser(value:unknown):value is string {
  return typeof value==="string" && value.startsWith("usr_") && isPlanId(value.slice(4));
}

function exact(value:unknown,keys:string[]):value is Record<string,unknown> {
  return !!value && typeof value==="object" && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));
}
function invalid():never { throw Error("ORACLE_PLANNING_INVALID"); }

export function parseEdgePlanRequest(value:unknown):EdgePlanRequest {
  if(exact(value,["action","decisionId"]) && (value.action==="register"||value.action==="lookup") &&
      isPlanId(value.decisionId))return {action:value.action,decisionId:value.decisionId};
  if(exact(value,["action","decisionId","cancellationId"]) && value.action==="cancel" &&
      isPlanId(value.decisionId) && isPlanId(value.cancellationId) && value.cancellationId!==value.decisionId)
    return {action:"cancel",decisionId:value.decisionId,cancellationId:value.cancellationId};
  return invalid();
}

export function parseEdgePlanCommand(value:unknown,issuer:string):EdgePlanCommand {
  if(!exact(value,["method","arguments","principal"])||value.method!=="edge_plan")return invalid();
  const args=parseEdgePlanRequest(value.arguments), p=value.principal, now=Date.now();
  if(!exact(p,["audience","workspaceId","repositoryId","issuer","subject","nonce","issuedAt","expiresAt"])||
    p.audience!=="oracle-edge-planning-v1"||p.workspaceId!=="mcp-access-stack"||
    p.repositoryId!==EDGE_PLAN_REPOSITORY||p.issuer!==issuer||!/^https:\/\/[a-z0-9.-]+\.workers\.dev$/u.test(issuer)||
    new URL(issuer).origin!==issuer||!isPlanUser(p.subject)||!isPlanId(p.nonce)||
    p.nonce===args.decisionId||(args.action==="cancel"&&p.nonce===args.cancellationId)||
    typeof p.issuedAt!=="number"||typeof p.expiresAt!=="number"||
    !Number.isSafeInteger(p.issuedAt)||!Number.isSafeInteger(p.expiresAt)||
    p.issuedAt>now||p.expiresAt<=now||p.expiresAt-p.issuedAt>EDGE_PLAN_LIFETIME_MS)return invalid();
  return {method:"edge_plan",arguments:args,principal:p as unknown as EdgePlanCommand["principal"]};
}

export function parseEdgePlanResult(value:unknown,command:EdgePlanCommand):EdgePlanResult {
  const args=command.arguments;
  if(!exact(value,["nonce","action","decisionId","runId","sourceSha","planDigest","stageId","activationId","lastSeq","status"])||
      value.nonce!==command.principal.nonce||value.action!==args.action||value.decisionId!==args.decisionId||
      !isPlanId(value.runId)||!isPlanId(value.stageId)||!isPlanId(value.activationId)||
      typeof value.sourceSha!=="string"||!/^[0-9a-f]{40}$/u.test(value.sourceSha)||
      typeof value.planDigest!=="string"||!/^[0-9a-f]{64}$/u.test(value.planDigest)||
      !((value.status==="planned"&&value.lastSeq===1&&args.action!=="cancel")||
        (value.status==="cancelled"&&value.lastSeq===2)))return invalid();
  const ids=[value.nonce,value.decisionId,value.runId,value.stageId,value.activationId];
  if(args.action==="cancel")ids.push(args.cancellationId);
  if(new Set(ids).size!==ids.length)return invalid();
  return value as unknown as EdgePlanResult;
}
