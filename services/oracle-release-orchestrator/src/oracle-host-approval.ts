import type {ReleaseAction,ReleaseRunScope} from "./types.js";
import type {OracleControlPrincipal} from "@mcp-access-stack/update-control-contract";
import type {OracleTrustedControl} from "./oracle-control-connector.js";
import type {TrustedOracleReleaseHostOptions,TrustedReleaseAdvanceInput} from "./release-trusted-host.js";

/** An approval from the host's independent authority, not from the control
 * message, read bearer, or Oracle ledger. The reader must return fresh state. */
export interface OracleHostApproval {
  readonly operationId: string;
  readonly workspaceId: string;
  readonly authenticatedActorId: string;
  readonly scope: ReleaseRunScope;
  readonly runId: string;
  readonly sourceCommitSha: string;
  readonly expectedLastSeq: number;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly allowedEffects: readonly ReleaseAction[];
}
export type OracleHostApprovalReader =
  (operationId: string) => Promise<OracleHostApproval | undefined>;

function sameScope(left:ReleaseRunScope,right:ReleaseRunScope):boolean{
  return left.ownerScope===right.ownerScope && left.repositoryId===right.repositoryId &&
    (left.target.kind==="repository"
      ? right.target.kind==="repository"
      : right.target.kind==="materialization" &&
        left.target.materializationId===right.target.materializationId);
}

async function readExactApproval(
  readApproval:OracleHostApprovalReader,
  principal:Pick<OracleControlPrincipal,"workspaceId"|"authenticatedActorId">,
  input:TrustedReleaseAdvanceInput,
  now:()=>number,
):Promise<OracleHostApproval|undefined>{
  const operationId=input.requestOperationId;
  if(!operationId)return undefined;
  const approval=await readApproval(operationId);
  const current=now();
  if(!approval || approval.operationId!==operationId ||
    approval.workspaceId!==principal.workspaceId ||
    approval.authenticatedActorId!==principal.authenticatedActorId ||
    approval.runId!==input.runId || approval.sourceCommitSha!==input.expectedSourceSha ||
    approval.expectedLastSeq!==input.expectedLastSeq ||
    !Number.isSafeInteger(approval.issuedAtMs) || !Number.isSafeInteger(approval.expiresAtMs) ||
    !Number.isSafeInteger(current) || approval.issuedAtMs>current ||
    current>=approval.expiresAtMs || !Array.isArray(approval.allowedEffects))
    return undefined;
  return approval;
}

/** Only an exact approval can bind a socket caller to a persisted run scope.
 * The trusted host still checks that scope against its ledger and revalidates
 * the approval before it starts the run and each external effect. */
export function bindOracleControlScope(
  host:OracleTrustedControl,
  readApproval:OracleHostApprovalReader,
  now:()=>number=Date.now,
):OracleTrustedControl{
  return {
    async advance(input,caller){
      const approval=await readExactApproval(readApproval,caller,input,now).catch(()=>undefined);
      if(!approval)throw new Error("ORACLE_TRUSTED_HOST_PERMISSION_DENIED");
      const scope=structuredClone(approval.scope);
      return host.advance(input,{
        workspaceId:caller.workspaceId,authenticatedActorId:caller.authenticatedActorId,
        ownerScope:scope.ownerScope,scope,
      });
    },
  };
}

/** Require both the existing host policy and an exact, current approval.
 * Grants are never cached: revocation is checked again before each effect.
 * The existing ledger CAS and mutation receipts remain the replay authority. */
export function createOracleHostApprovalGate(
  readApproval:OracleHostApprovalReader,
  authorize:TrustedOracleReleaseHostOptions["authorize"],
  now:()=>number=Date.now,
):TrustedOracleReleaseHostOptions["authorize"]{
  if(typeof readApproval!=="function" || typeof authorize!=="function")
    throw new Error("ORACLE_CONTROL_HOST_APPROVAL_REQUIRED");
  return async (principal,input,snapshot,effect)=>{
    const scope=principal.scope;
    if(!input.requestOperationId || !scope || scope.ownerScope!==principal.ownerScope ||
      snapshot.runId!==input.runId || snapshot.sourceCommitSha!==input.expectedSourceSha ||
      (effect ? snapshot.lastSeq<input.expectedLastSeq : snapshot.lastSeq!==input.expectedLastSeq))
      return false;
    try{
      if(!await authorize(principal,input,snapshot,effect))return false;
      // The signing dispatch also publishes. Check the publication policy
      // before dispatch, then read the latest root approval for both effects.
      if(effect?.action==="build_and_sign_release"){
        const publication=snapshot.steps.find(step=>step.action==="publish_signed_release" &&
          step.executionClass==="external_effect");
        if(!publication || !await authorize(principal,input,snapshot,publication))return false;
      }
      const approval=await readExactApproval(readApproval,principal,input,now);
      if(!approval || !sameScope(approval.scope,scope))return false;
      return !effect || (effect.executionClass==="external_effect" &&
        approval.allowedEffects.includes(effect.action) &&
        (effect.action!=="build_and_sign_release" ||
          approval.allowedEffects.includes("publish_signed_release")) &&
        snapshot.steps.some(step=>step.stepId===effect.stepId &&
          step.action===effect.action && step.executionClass==="external_effect"));
    }catch{
      // An unavailable authority is not an approval.
      return false;
    }
  };
}
