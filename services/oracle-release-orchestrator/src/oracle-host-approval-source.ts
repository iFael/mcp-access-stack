import type {OracleHostApproval,OracleHostApprovalReader} from "./oracle-host-approval.js";
import {beta80ReleaseBlueprint} from "./workflows/beta80-sequence.v1.js";
import {createOracleProtectedApprovalReader,type OracleApprovalFileIO} from "./oracle-protected-approval-reader.js";
export {createOracleProtectedApprovalReader,type OracleApprovalFileIO} from "./oracle-protected-approval-reader.js";

const MAX_LIFETIME_MS=30*60*1000;
const ID="[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const uuid=new RegExp("^"+ID+"$","u");
const owner=new RegExp("^user:usr_"+ID+"$","u");
const repo=new RegExp("^repo_"+ID+"$","u");
const materialization=new RegExp("^mat_"+ID+"$","u");
const actor=/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/u;
const sha=/^[a-f0-9]{40}$/u;
const effects=new Set<string>(beta80ReleaseBlueprint.steps
  .filter(step=>step.executionClass==="external_effect").map(step=>step.action));
const fields=["operationId","workspaceId","authenticatedActorId","scope","runId",
  "sourceCommitSha","expectedLastSeq","issuedAtMs","expiresAtMs","allowedEffects"];

function exactObject(value:unknown,keys:readonly string[]):value is Record<string,unknown>{
  return value!==null && typeof value==="object" && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));
}
function matches(value:unknown,pattern:RegExp):value is string{
  return typeof value==="string" && pattern.test(value);
}
function natural(value:unknown):value is number{
  return typeof value==="number" && Number.isSafeInteger(value) && value>=0;
}
function parseApproval(value:unknown,operationId:string):OracleHostApproval|undefined{
  if(!exactObject(value,fields) || value.operationId!==operationId ||
    value.workspaceId!=="mcp-access-stack" || !matches(value.authenticatedActorId,actor) ||
    !matches(value.runId,uuid) || !matches(value.sourceCommitSha,sha) ||
    !natural(value.expectedLastSeq) || !natural(value.issuedAtMs) || !natural(value.expiresAtMs) ||
    value.expiresAtMs<=value.issuedAtMs || value.expiresAtMs-value.issuedAtMs>MAX_LIFETIME_MS ||
    !Array.isArray(value.allowedEffects) || value.allowedEffects.length>effects.size ||
    new Set(value.allowedEffects).size!==value.allowedEffects.length ||
    value.allowedEffects.some(k=>typeof k!=="string"||!effects.has(k)))return undefined;
  const scope=value.scope;
  if(!exactObject(scope,["ownerScope","repositoryId","target"]) ||
    !matches(scope.ownerScope,owner) || !matches(scope.repositoryId,repo))return undefined;
  const target=scope.target;
  if(!(exactObject(target,["kind"]) && target.kind==="repository") &&
    !(exactObject(target,["kind","materializationId"]) &&
      target.kind==="materialization" && matches(target.materializationId,materialization)))return undefined;
  return value as unknown as OracleHostApproval;
}

/** A missing/removed approval file is revoked immediately on the next read. */
export function createOracleApprovalFileReader(
  directory:string,
  io?:OracleApprovalFileIO,
):OracleHostApprovalReader{
  const read=createOracleProtectedApprovalReader(directory,io);
  return async operationId=>parseApproval(await read(operationId),operationId);
}
