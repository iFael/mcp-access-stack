import {createHash} from "node:crypto";
import {EDGE_PLAN_REPOSITORY, isPlanId, isPlanUser} from "@mcp-access-stack/update-control-contract";
import {createOraclePlanReader} from "./oracle-protected-approval-reader.js";
import type {ReleaseWorkflowBlueprint} from "./types.js";

// No executable steps. Only the existing read process can register a protected
// instruction. No HTTP method, socket frame or caller-selected file path.
export const workerReservation: ReleaseWorkflowBlueprint = {
  id:"uc-worker-reservation", version:1, name:"Administrative Worker reservation",
  historicalReference:"update-control-deployment.md",
  stages:["build_release","deployment","homologation"], gates:[], steps:[],
};
export const workerScope = JSON.stringify([workerReservation.id, EDGE_PLAN_REPOSITORY]);
const directory="/etc/mcp-access-stack/update-control/worker-reservation";
const slot="68a4c956-49c6-42f7-97e2-3cdfa40956ed";
// Terminal manual runs of Update Control - Deployment through #414. None
// can be a new publication or its push CI. The administrator must still
// verify both fresh runs independently before binding a decision.
const consumed=new Set([
  37300885541, 37305736539, 37403331209, 37406014654, 37407438005, 37408373527,
  37413989802, 37418526788, 37459604939, 37467247253, 37493521287, 37544165558,
  37551324386, 37654473733, 37674068365, 47198859639, 47222630273, 47239306128,
  47244644382, 47254756332, 47327379336, 47338699154, 47341387326, 47345628614,
  47439311710, 51811604705, 51816599826, 51819647896, 51822579672, 51828312617,
  51835815448, 52037028664, 52040300637, 52045214185,
]);
const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sha=(v:unknown,n=64):v is string=>typeof v==="string" && v.length===n && /^[0-9a-f]+$/u.test(v);
function exact(v:unknown,fields:string[]):v is Record<string,unknown>{
  return v!==null && typeof v==="object" && !Array.isArray(v) &&
    Object.keys(v).length===fields.length && fields.every(k=>Object.hasOwn(v,k));
}

// Both records use the existing root-owned, compact JSON approval format.
// The short-lived binding pins the exact decision bytes and repository owner.
// A removed, expired or changed decision never frees a fence.
export function readWorkerDecision(ledgerPath:string) {
  const read=createOraclePlanReader(directory);
  const binding=read(slot);
  if(!exact(binding,["kind","ownerId","decisionId","decisionSha256"]) ||
     binding.kind!=="uc-worker-authority-v1" || !isPlanUser(binding.ownerId) ||
     !isPlanId(binding.decisionId) || binding.decisionId===slot || !sha(binding.decisionSha256))return;
  const d=read(binding.decisionId);
  const common=["purpose","decisionId","operationId","ownerId","repositoryId","ledgerPath","account","worker","issuedAt","expiresAt"];
  const closing=typeof d==="object" && d!==null && Reflect.get(d,"purpose")==="uc-worker-confirm-no-effect";
  const fields=closing?["receiptSha256","expectedLastSeq","evidenceSha256"]:
    ["workflowId","sourceSha","ciRunId","moduleSha256","manifestSha256","archiveSha256","configSha256",
      "baseVersionId","deploymentId","runId","attempt"];
  if(!exact(d,[...common,...fields]) || d.decisionId!==binding.decisionId || d.ownerId!==binding.ownerId ||
     !isPlanId(d.operationId) || d.operationId===slot || d.operationId===d.decisionId ||
     d.ledgerPath!==ledgerPath || d.repositoryId!==EDGE_PLAN_REPOSITORY || d.account!=="e88f25a38c797ebbbd20f470ca988083" ||
     d.worker!=="mcp-v3-update-control" || digest(d)!==binding.decisionSha256 ||
     typeof d.issuedAt!=="number" || !Number.isSafeInteger(d.issuedAt) ||
     typeof d.expiresAt!=="number" || !Number.isSafeInteger(d.expiresAt) ||
     digest(read(slot)??null)!==digest(binding) || d.issuedAt>Date.now() || d.expiresAt<=Date.now() || d.expiresAt-d.issuedAt>1_800_000)return;
  const subject={operationId:d.operationId,ownerId:binding.ownerId,decisionId:binding.decisionId,
    digest:binding.decisionSha256};
  if(closing){
    if(!sha(d.receiptSha256)||!sha(d.evidenceSha256)||d.expectedLastSeq!==1)return;
    return {...subject,action:"close" as const,receipt:d.receiptSha256,evidence:d.evidenceSha256};
  }
  if(d.workflowId!==374299629 || d.purpose!=="uc-worker-private-module-assets" || !sha(d.sourceSha,40) ||
     !sha(d.moduleSha256)||!sha(d.manifestSha256)||!sha(d.archiveSha256)||!sha(d.configSha256)||
     !isPlanId(d.baseVersionId)||!isPlanId(d.deploymentId)||d.baseVersionId===d.deploymentId||
     typeof d.ciRunId!=="number"||!Number.isSafeInteger(d.ciRunId)||d.ciRunId<=0||
     typeof d.runId!=="number"||!Number.isSafeInteger(d.runId)||d.runId<=0||
     d.runId===d.ciRunId||consumed.has(d.runId)||consumed.has(d.ciRunId)||d.attempt!==1)return;
  return {...subject,action:"reserve" as const,sourceSha:d.sourceSha,runId:d.runId};
}
