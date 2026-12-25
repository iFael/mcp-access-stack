import { createHash } from "node:crypto";
import {
  EDGE_PLAN_REPOSITORY, isPlanId, isPlanUser, parseEdgePlanCommand, parseEdgePlanResult,
  type EdgePlanCommand, type EdgePlanRequest, type EdgePlanResult,
} from "@mcp-access-stack/update-control-contract";
import type { ReleaseOrchestrator } from "./engine/release-orchestrator.js";
import type { EdgePlanHost } from "./edge-plan.js";
import { createOraclePlanReader } from "./oracle-protected-approval-reader.js";

interface Binding {
  kind:"edge-plan-binding-v1";
  bindingId:string;
  workspaceId:"mcp-access-stack";
  repositoryId:typeof EDGE_PLAN_REPOSITORY;
  issuer:string;
  subject:string;
  ownerId:string;
  actions:EdgePlanRequest["action"][];
  issuedAt:number;
  expiresAt:number;
}

function deny():never { throw new Error("ORACLE_PLAN_NOT_AUTHORIZED"); }
function digest(value:unknown):string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function exact(value:unknown,keys:string[]):value is Record<string,unknown> {
  return value!==null && typeof value==="object" && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));
}

export interface PlanningConfiguration {
  readonly directory:string;
  readonly bindingId:string;
  readonly issuer:string;
}

/** One protected binding maps the Update Control subject to the repository owner.
 * Never derive that owner from the socket credential, process uid, or the form.
 * Decision and binding files are checked again synchronously before SQLite commit. */
export function createOraclePlanningHost(config:PlanningConfiguration) {
  const read=createOraclePlanReader(config.directory);
  const {bindingId,issuer}=config;
  if(!isPlanId(bindingId))deny();
  function binding():Binding {
    const value=read(bindingId), now=Date.now();
    if(!exact(value,["kind","bindingId","workspaceId","repositoryId","issuer","subject","ownerId",
      "actions","issuedAt","expiresAt"]) || value.kind!=="edge-plan-binding-v1" ||
      value.bindingId!==bindingId || value.issuer!==issuer || value.workspaceId!=="mcp-access-stack" ||
      value.repositoryId!==EDGE_PLAN_REPOSITORY || !isPlanUser(value.ownerId)||!isPlanUser(value.subject)||
      !Array.isArray(value.actions)||!value.actions.includes("lookup")||
      value.actions.some(action=>!["register","lookup","cancel"].includes(action))||
      new Set(value.actions).size!==value.actions.length||
      typeof value.issuedAt!=="number"||typeof value.expiresAt!=="number"||
      !Number.isSafeInteger(value.issuedAt)||!Number.isSafeInteger(value.expiresAt)||
      value.issuedAt>now||value.expiresAt<=now||value.expiresAt-value.issuedAt>30*60*1000)deny();
    return value as unknown as Binding;
  }

  // An expired or removed binding must not take the read service down on restart.
  // Standby has no control socket. Each real request still re-reads authority.
  try { binding(); } catch { return undefined; }
  let current:{command:EdgePlanCommand;bindingDigest:string;cancelRun?:string}|undefined;
  function fresh() {
    if(!current) return deny();
    const link=binding();
    const command=parseEdgePlanCommand(current.command,issuer);
    if(link.subject!==command.principal.subject||!link.actions.includes(command.arguments.action)||
       digest(link)!==current.bindingDigest)deny();
    return {link,request:command.arguments};
  }

  const host:EdgePlanHost={
    authenticatedOwner:()=>fresh().link.ownerId,
    subjectBinding:()=>{
      const {link}=fresh();
      return digest([link.issuer,link.subject,link.ownerId,link.workspaceId,link.repositoryId]);
    },
    decision:id=>{
      const {link,request}=fresh();
      if(request.action==="lookup"||id===bindingId||
         (request.action==="cancel"?request.cancellationId:request.decisionId)!==id)deny();
      const grant=read(id);
      if(!exact(grant,["kind","bindingDigest","decision"])||grant.kind!=="edge-plan-approval-v1"||
          grant.bindingDigest!==digest(link)||!grant.decision||typeof grant.decision!=="object")deny();
      const decision=grant.decision;
      if(request.action==="cancel" && (!current?.cancelRun || !("runId" in decision) ||
          decision.runId!==current.cancelRun))deny();
      // checkedDecision validates purpose, owner, exact input set, pins, digest and lifetime.
      return decision;
    },
  };

  // The connector invokes this synchronously. No identity survives a frame or a disconnect.
  function handle(engine:ReleaseOrchestrator,input:EdgePlanCommand):EdgePlanResult {
    if(current)deny();
    const command=parseEdgePlanCommand(input,issuer);
    const request=command.arguments;
    if(request.decisionId===bindingId ||
       request.action==="cancel" && request.cancellationId===bindingId)deny();
    current={command,bindingDigest:digest(binding())};
    try {
      fresh();
      if(request.action==="register")engine.registerEdgePlan(request.decisionId);
      let plan=engine.lookupEdgePlan(request.decisionId);
      if(request.action==="cancel") {
        current.cancelRun=plan.runId;
        plan=engine.cancelEdgePlan(request.cancellationId);
      }
      if(plan.status!=="planned"&&plan.status!=="failed" ||
        plan.steps.length!==2 || plan.steps[0]?.stepId!=="stage" || plan.steps[1]?.stepId!=="activate" ||
        plan.steps.some(step=>step.status!=="pending"||step.attemptCount!==0||step.idempotencyKey!==null) ||
        !plan.targetRelease.startsWith("edge-"))deny();
      fresh();
      return parseEdgePlanResult({
        nonce:command.principal.nonce,action:request.action,decisionId:request.decisionId,
        runId:plan.runId,sourceSha:plan.sourceCommitSha,planDigest:plan.targetRelease.slice(5),
        stageId:plan.steps[0].operationId,activationId:plan.steps[1].operationId,lastSeq:plan.lastSeq,
        status:plan.status==="failed"?"cancelled":"planned",
      },command);
    } finally { current=undefined; }
  }
  return {host,handle};
}
