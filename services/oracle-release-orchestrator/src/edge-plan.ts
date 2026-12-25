import { createHash } from "node:crypto";
import { fail } from "./errors.js";
import type { ReleaseRunScope, ReleaseWorkflowBlueprint } from "./types.js";

export const edgePlan: ReleaseWorkflowBlueprint = {
  id: "edge-code-only", version: 1, name: "Preserve active Edge bindings",
  historicalReference: "EDGE-VM2-ROLLOUT.md",
  stages: ["build_release", "deployment", "homologation"], gates: [],
  steps: [
    {id:"stage", action:"edge_preserve_stage", stage:"deployment", executionClass:"external_effect", dependsOn:[], requiredGates:[]},
    {id:"activate", action:"edge_preserve_activate", stage:"deployment", executionClass:"external_effect", dependsOn:["stage"], requiredGates:[]},
  ],
};
const repositoryId = "repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767";
const contract = "4ed4adbe74e5d6830c31b4cb5ec429bb1b3058b74c4ebb67641153d661d45a89";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const digest = /^[0-9a-f]{64}$/u;
function text(value: unknown, pattern:RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

// Supplied by an independently authenticated host inside the ledger process.
// The GET bearer, read channel, environment and request cannot provide this port.
export interface EdgePlanHost {
  readonly authenticatedOwner: () => string | undefined;
  readonly subjectBinding: () => string;
  readonly decision: (id:string) => unknown;
}
interface Common {
  decisionId:string; authenticatedActorId:string; issuedAt:number; expiresAt:number;
  workspaceId:"mcp-access-stack"; repositoryId:string;
}
export interface Plan extends Common {
  purpose:"edge-plan"; mainSha:string; ciRunId:number;
  expectedDeploymentId:string; expectedVersionId:string;
  contractRevision:string; lane:"recovery-preserve"; evidenceDigest:string;
}
export interface Cancellation extends Common {
  purpose:"edge-plan-cancel"; runId:string; expectedLastSeq:number; planDigest:string;
}

export function ownerScope(host:EdgePlanHost): ReleaseRunScope {
  return edgeScope(host.authenticatedOwner());
}
export function edgeScope(actor:string|undefined): ReleaseRunScope {
  if(typeof actor!=="string"||!actor.startsWith("usr_")||!uuid.test(actor.slice(4)))
    fail("INVALID_ARGUMENT","Trusted owner required.");
  return {ownerScope:"user:"+actor,repositoryId,target:{kind:"repository"}};
}
export function checkedDecision(host:EdgePlanHost, id:string, scope:ReleaseRunScope) {
  if(!text(id,uuid))fail("INVALID_ARGUMENT","Invalid decision id.");
  const value=structuredClone(host.decision(id)) as Plan|Cancellation;
  const authenticated=ownerScope(host);
  const now=Date.now();
  if(!value||typeof value!=="object"||Object.getPrototypeOf(value)!==Object.prototype||
    value.decisionId!==id||value.workspaceId!=="mcp-access-stack"||value.repositoryId!==repositoryId||
    typeof value.authenticatedActorId!=="string"||"user:"+value.authenticatedActorId!==scope.ownerScope||
    authenticated.ownerScope!==scope.ownerScope||
    !Number.isSafeInteger(value.issuedAt)||!Number.isSafeInteger(value.expiresAt)||
    value.issuedAt>now||value.expiresAt<=now||value.expiresAt-value.issuedAt>30*60*1000)
    fail("INVALID_ARGUMENT","Unconfirmed or stale decision.");
  const common="decisionId authenticatedActorId issuedAt expiresAt workspaceId repositoryId purpose ";
  const keys=Object.keys(value).sort();
  const exact=(suffix:string)=>keys.join(",")===(common+suffix).split(" ").sort().join(",");
  if(value.purpose==="edge-plan"){
    if(!exact("mainSha ciRunId expectedDeploymentId expectedVersionId contractRevision lane evidenceDigest")||
       !text(value.mainSha,/^[a-f0-9]{40}$/u)||!Number.isSafeInteger(value.ciRunId)||value.ciRunId<10000||
       !text(value.expectedDeploymentId,uuid)||!text(value.expectedVersionId,uuid)||
       value.expectedDeploymentId===value.expectedVersionId||value.contractRevision!==contract||
       value.lane!=="recovery-preserve"||!text(value.evidenceDigest,digest))
      fail("INVALID_ARGUMENT","Invalid plan pins.");
  }else if(value.purpose!=="edge-plan-cancel"||!exact("runId expectedLastSeq planDigest")||
    !text(value.runId,uuid)||!Number.isSafeInteger(value.expectedLastSeq)||value.expectedLastSeq<1||
    !text(value.planDigest,digest)) fail("INVALID_ARGUMENT","Invalid cancellation.");
  return {value,digest:decisionDigest(value)};
}

// The authority remains revocable and external. Store only the validated, flat
// decision pins. The ledger already binds the canonical owner in the audit row.
export function approvalPins<T extends Plan|Cancellation>(decision:T) {
  const {authenticatedActorId: _actor, ...pins}=decision;
  return pins;
}
export function decisionDigest(decision:Plan|Cancellation):string {
  return createHash("sha256").update(JSON.stringify(decision,Object.keys(decision).sort())).digest("hex");
}
