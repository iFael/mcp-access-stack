import { createHash } from "node:crypto";
import { createOracleProtectedApprovalReader, type OracleApprovalFileIO } from "./oracle-protected-approval-reader.js";

export interface ReceiptEffectObservation {
  readonly receiptSha: string;
  readonly operation: string;
  readonly state: string;
}
export interface ReceiptQuiescenceSource {
  readonly materializationId: string;
  readonly hostId: string;
  readonly workspaceId: string;
  readonly digest: string;
  readonly count: number;
  readonly effects: readonly ReceiptEffectObservation[];
}
export interface ReceiptQuiescenceRequest {
  readonly operationId: string;
  readonly ownerScope: string;
  readonly repositoryId: string;
  readonly inventoryRevision: string;
  readonly approvalSha: string;
  readonly approvalExpiresAtMs: number;
  readonly sources: readonly ReceiptQuiescenceSource[];
}
export interface ReceiptQuiescenceEvidence {
  readonly version: 1;
  readonly purpose: "receipt-writer-quiescence";
  readonly operationId: string;
  readonly scopeSha: string;
  readonly externalEffectsEvidenceSha: string;
  readonly retirementEvidenceSha: string;
  readonly observedAtMs: number;
  readonly expiresAtMs: number;
}
export type ReceiptQuiescenceReader = (request: ReceiptQuiescenceRequest) => Promise<unknown>;

const SHA = /^[a-f0-9]{64}$/u;
const fields = ["version","purpose","operationId","scopeSha","externalEffectsEvidenceSha",
  "retirementEvidenceSha","observedAtMs","expiresAtMs"];
const MAX_AGE = 30 * 60 * 1000;
export function receiptQuiescenceScopeSha(request: ReceiptQuiescenceRequest): string {
  return createHash("sha256").update(JSON.stringify(["receipt-writer-quiescence-v1", request])).digest("hex");
}

/** Bind an independently obtained attestation to the exact approval, complete
 * source inventory and every receipt, including completed dispatches whose
 * downstream effect may still run. This verifies the attestation envelope,
 * not the external systems; only a trusted independent verifier may issue it.
 * No evidence can be synthesized from a fence, a zero executing count, or a
 * matching current Git ref. No outcome or receipt state is changed here. */
export function validateReceiptQuiescenceEvidence(value: unknown, request: ReceiptQuiescenceRequest, now: number):
  ReceiptQuiescenceEvidence | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== fields.length || !fields.every(field=>Object.hasOwn(value,field))) return undefined;
  const proof = value as Record<string,unknown>;
  if (proof.version !== 1 || proof.purpose !== "receipt-writer-quiescence" || proof.operationId !== request.operationId ||
      proof.scopeSha !== receiptQuiescenceScopeSha(request) ||
      typeof proof.externalEffectsEvidenceSha !== "string" || !SHA.test(proof.externalEffectsEvidenceSha) ||
      typeof proof.retirementEvidenceSha !== "string" || !SHA.test(proof.retirementEvidenceSha) ||
      proof.externalEffectsEvidenceSha === proof.retirementEvidenceSha ||
      typeof proof.observedAtMs !== "number" || !Number.isSafeInteger(proof.observedAtMs) ||
      typeof proof.expiresAtMs !== "number" || !Number.isSafeInteger(proof.expiresAtMs) ||
      !Number.isSafeInteger(now) || proof.observedAtMs < 0 || proof.observedAtMs > now ||
      proof.expiresAtMs <= now || proof.expiresAtMs > request.approvalExpiresAtMs ||
      proof.expiresAtMs - proof.observedAtMs > MAX_AGE) return undefined;
  return { version:1,purpose:"receipt-writer-quiescence",operationId:request.operationId,
    scopeSha:proof.scopeSha as string,externalEffectsEvidenceSha:proof.externalEffectsEvidenceSha,
    retirementEvidenceSha:proof.retirementEvidenceSha,observedAtMs:proof.observedAtMs,expiresAtMs:proof.expiresAtMs };
}

type EvidencePurpose = "receipt-external-effects" | "receipt-writer-retirement";
const reportFields = ["version","purpose","operationId","scopeSha","observedAtMs","expiresAtMs","observations"];
const effectFields = ["materializationId","receiptSha","operation","state","status","evidenceSha"];
const retirementFields = ["materializationId","hostId","workspaceId","digest","status","evidenceSha"];

function exactRecord(value:unknown, keys:readonly string[]):value is Record<string,unknown> {
  return !!value && typeof value==="object" && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key));
}

/** A trusted independent verifier must supply each observation, including the
 * digest of its actual authority evidence. This producer verifies coverage and
 * freshness; it does NOT infer external terminality from receipts or Git refs. */
function validateEvidenceReport(value:unknown, purpose:EvidencePurpose, request:ReceiptQuiescenceRequest, now:number) {
  if (!exactRecord(value,reportFields) || value.version!==1 || value.purpose!==purpose ||
      value.operationId!==request.operationId || value.scopeSha!==receiptQuiescenceScopeSha(request) ||
      typeof value.observedAtMs!=="number" || !Number.isSafeInteger(value.observedAtMs) || value.observedAtMs<0 ||
      value.observedAtMs>now || typeof value.expiresAtMs!=="number" || !Number.isSafeInteger(value.expiresAtMs) ||
      value.expiresAtMs<=now || value.expiresAtMs>request.approvalExpiresAtMs ||
      value.expiresAtMs-value.observedAtMs>MAX_AGE || !Array.isArray(value.observations)) return undefined;
  const effects=purpose==="receipt-external-effects";
  const expected=new Set<string>();
  const materializations=new Set<string>();
  for (const source of request.sources) {
    if (materializations.has(source.materializationId) || source.effects.length!==source.count) return undefined;
    materializations.add(source.materializationId);
    const keys=effects
      ? source.effects.map(effect=>JSON.stringify([source.materializationId,effect.receiptSha,effect.operation,effect.state]))
      : [JSON.stringify([source.materializationId,source.hostId,source.workspaceId,source.digest])];
    for (const key of keys) {
      if (expected.has(key)) return undefined;
      expected.add(key);
    }
  }
  if (materializations.size===0 || value.observations.length!==expected.size) return undefined;
  for (const row of value.observations) {
    if (!exactRecord(row,effects?effectFields:retirementFields) ||
        row.status!==(effects?"quiescent":"retired") ||
        typeof row.evidenceSha!=="string" || !SHA.test(row.evidenceSha)) return undefined;
    const key=JSON.stringify(effects?[row.materializationId,row.receiptSha,row.operation,row.state]:
      [row.materializationId,row.hostId,row.workspaceId,row.digest]);
    if (!expected.delete(key)) return undefined;
  }
  if (expected.size!==0) return undefined;
  return {sha:createHash("sha256").update(JSON.stringify(value)).digest("hex"),
    observedAtMs:value.observedAtMs,expiresAtMs:value.expiresAtMs};
}

/** Produce the existing attestation from two independent, protected reports.
 * Separate purposes and directories prevent reusing migration or release approval
 * as evidence. A missing, stale, changed or partial report never authorizes
 * activation. Enrollment/collection of actual authority evidence is external;
 * no writer is stopped and no external operation is replayed by this reader. */
export function createOracleReceiptQuiescenceEvidenceProducer(
  externalEffectsDirectory:string, retirementDirectory:string, io?:OracleApprovalFileIO,
  now:()=>number=Date.now,
):ReceiptQuiescenceReader {
  if (externalEffectsDirectory===retirementDirectory ||
      externalEffectsDirectory.startsWith(retirementDirectory+"/") ||
      retirementDirectory.startsWith(externalEffectsDirectory+"/")) throw new Error("RECEIPT_EVIDENCE_DIRECTORIES_OVERLAP");
  const readEffects=createOracleProtectedApprovalReader(externalEffectsDirectory,io,16*1024*1024);
  const readRetirement=createOracleProtectedApprovalReader(retirementDirectory,io,16*1024*1024);
  return async request=>{
    const exact=structuredClone(request);
    const [external,retirement]=await Promise.all([readEffects(exact.operationId),readRetirement(exact.operationId)]);
    const time=now();
    if (!Number.isSafeInteger(time)) return undefined;
    const effects=validateEvidenceReport(external,"receipt-external-effects",exact,time);
    const retired=validateEvidenceReport(retirement,"receipt-writer-retirement",exact,time);
    if (!effects || !retired) return undefined;
    return validateReceiptQuiescenceEvidence({
      version:1,purpose:"receipt-writer-quiescence",operationId:exact.operationId,scopeSha:receiptQuiescenceScopeSha(exact),
      externalEffectsEvidenceSha:effects.sha,retirementEvidenceSha:retired.sha,
      observedAtMs:Math.max(effects.observedAtMs,retired.observedAtMs),
      expiresAtMs:Math.min(effects.expiresAtMs,retired.expiresAtMs),
    },exact,time);
  };
}

/** Root-protected attestation ingress, separate purpose/directory from release
 * and migration approvals. This does not generate or validate live evidence.
 * A missing producer, missing attestation, invalid scope or revocation blocks. */
export function createOracleReceiptQuiescenceFileReader(directory: string, io?: OracleApprovalFileIO,
  now: () => number = Date.now): ReceiptQuiescenceReader {
  const read = createOracleProtectedApprovalReader(directory, io);
  return async request => validateReceiptQuiescenceEvidence(await read(request.operationId), request, now());
}
