import { createHash } from "node:crypto";
import {
  AppError, isOracleOnlyReleaseTag, validVm2WorkflowRollout, type MutationReceiptIdentity, type MutationReceiptStore, type OperationContext,
} from "@vs-code-gpt/shared";
import type { GitHubWorkflowApiClient, GitHubWorkflowRunRecord } from "./github-http-client.js";

const SHA = /^[a-f0-9]{40}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const F09_WORKFLOW = "edge-f09-guarded-rollout.yml" as const;
const TAG_BOOTSTRAP = "release-tag-bootstrap.yml" as const;
const PUBLIC_RELEASE = "release.yml" as const;
const EDGE_STAGE = "edge-cas-candidate-stage.yml" as const;
const EDGE_ACTIVATE = "edge-catalog-activate.yml" as const;
const EDGE_RECOVER = "edge-catalog-recover-prepare.yml" as const;
const COMPANION = "companion-only-distribution.yml" as const;
const ORACLE_ONLY = "oracle-linux-only-distribution.yml" as const;
const CLOUDFLARE_INVENTORY = "cloudflare-version-inventory.yml" as const;
const GITHUB_CREDENTIAL_QUALIFICATION = "github-credential-qualification.yml" as const;
const WORKFLOWS = [F09_WORKFLOW, TAG_BOOTSTRAP, PUBLIC_RELEASE, EDGE_STAGE, EDGE_ACTIVATE, EDGE_RECOVER, COMPANION, ORACLE_ONLY, CLOUDFLARE_INVENTORY, GITHUB_CREDENTIAL_QUALIFICATION] as const;
// Each workflow's run-name; the operation finds its own run only by this title.
const RUN_TITLE_PREFIX: Record<(typeof WORKFLOWS)[number], string> = {
  [F09_WORKFLOW]: "mcp-release-",
  [TAG_BOOTSTRAP]: "mcp-release-",
  [PUBLIC_RELEASE]: "mcp-release-",
  [EDGE_STAGE]: "mcp-edge-stage-",
  [EDGE_ACTIVATE]: "mcp-edge-catalog-",
  [EDGE_RECOVER]: "mcp-edge-catalog-recovery-",
  [COMPANION]: "mcp-companion-publish-",
  [ORACLE_ONLY]: "oracle-linux ",
  [CLOUDFLARE_INVENTORY]: "mcp-cloudflare-inventory-",
  [GITHUB_CREDENTIAL_QUALIFICATION]: "mcp-github-credential-",
};
const PUBLIC_TAG = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/u;

export interface GitHubReleaseWorkflowInput {
  workspaceId: string;
  owner: string;
  repository: string;
  workflow: (typeof WORKFLOWS)[number];
  tag?: string | undefined;
  expectedMainSha: string;
  operationId: string;
  bootstrapOperationId?: string | undefined;
  stageRunId?: number | undefined;
  ciRunId?: number | undefined;
  vm2RolloutLane?: "native" | "launch" | undefined;
  vm2NativeRotation?: true | undefined;
  vm2AcquireOnly?: true | undefined;
  expectedActiveDeploymentId?: string | undefined;
  expectedActiveVersionId?: string | undefined;
  expectedContractRevision?: string | undefined;
}
export type GitHubReleaseWorkflowObservation =
  | { status: "submitted" | "outcome_unknown"; operationId: string }
  | { status: "observed"; operationId: string; runId: number;
      state: "queued" | "in_progress" | "completed"; conclusion: string | null };

export interface GitHubReleaseWorkflowOptions {
  client: GitHubWorkflowApiClient;
  receipts: MutationReceiptStore;
  authorize: (input: GitHubReleaseWorkflowInput, context: OperationContext) => Promise<boolean>;
}

/**
 * INTERNAL, fixed-workflow typed adapter. The existing source-control receipt
 * is the sole dispatch authority: a 204 response is only "submitted" and
 * never mistaken for a successful deployment. An uncertain POST is never retried.
 */
export class GitHubReleaseWorkflowOperation {
  constructor(private readonly options: GitHubReleaseWorkflowOptions) {}

  async dispatch(input: GitHubReleaseWorkflowInput, context: OperationContext): Promise<GitHubReleaseWorkflowObservation> {
    const identity = this.identity(input, context);
    if (input.workflow === PUBLIC_RELEASE && !UUID.test(input.bootstrapOperationId ?? "")) {
      throw new AppError("INVALID_ARGUMENT", "Public release dispatch requires the original bootstrap operation identity.");
    }
    if (input.workflow === EDGE_ACTIVATE && input.stageRunId === undefined) {
      throw new AppError("INVALID_ARGUMENT", "Edge catalog activation dispatch requires the stage run id.");
    }
    if (input.workflow === COMPANION && input.ciRunId === undefined) {
      throw new AppError("INVALID_ARGUMENT", "Companion publication dispatch requires the CI run id.");
    }
    if (!await this.options.authorize(input, context)) {
      throw new AppError("CAPABILITY_UNSUPPORTED", "Workflow dispatch gate not authorized.");
    }
    const unknown = {status:"outcome_unknown" as const,operationId:input.operationId};
    const previous = await this.options.receipts.get(identity.idempotencyKey);
    if (previous !== undefined) {
      const replay = await this.options.receipts.reserve(identity);
      return replay.disposition === "replay_completed"
        ? {status:"submitted",operationId:input.operationId} : unknown;
    }
    // Validate remote provenance BEFORE reserving an intent: temporary missing
    // bootstrap/CI evidence must never consume the one-shot dispatch receipt.
    if (input.workflow === PUBLIC_RELEASE && !await this.preflightPublicRelease(input,context)) return unknown;
    if (input.workflow === ORACLE_ONLY && !await this.preflightOracleOnly(input,context)) return unknown;
    const reservation = await this.options.receipts.reserve(identity);
    if (reservation.disposition === "replay_completed") return {status:"submitted",operationId:input.operationId};
    if (reservation.disposition !== "execute") return unknown;
    try {
      const ref = await this.options.client.getMainRef(input.owner,input.repository,context);
      if (ref.ref !== "refs/heads/main" || ref.object.type !== "commit" ||
          ref.object.sha !== input.expectedMainSha) throw new Error("RELEASE_MAIN_SHA_MISMATCH");
      if (input.workflow === PUBLIC_RELEASE && !await this.preflightPublicRelease(input,context)) {
        throw new Error("PUBLIC_RELEASE_PRECONDITION_CHANGED");
      }
      if (input.workflow === ORACLE_ONLY && !await this.preflightOracleOnly(input,context)) {
        throw new Error("ORACLE_ONLY_PRECONDITION_CHANGED");
      }
      const prior = await this.matchingRuns(input,context);
      if (prior !== null) throw new Error("RELEASE_WORKFLOW_ALREADY_EXISTS");
      await this.options.receipts.markExecuting(identity);
      await this.options.client.dispatchWorkflow(input.owner,input.repository,input.workflow,
        input.expectedMainSha,{operation_id:input.operationId,
          ...(input.tag===undefined?{}:{tag:input.tag}),
          ...(input.stageRunId===undefined?{}:{stage_run_id:String(input.stageRunId)}),
          ...(input.ciRunId===undefined?{}:{ci_run_id:String(input.ciRunId)}),
          ...(input.vm2RolloutLane===undefined?{}:{vm2_rollout_lane:input.vm2RolloutLane}),
          ...(input.vm2NativeRotation===undefined?{}:{vm2_native_rotation:"true"}),
          ...(input.vm2AcquireOnly===undefined?{}:{vm2_acquire_only:"true"}),
          ...(input.expectedActiveDeploymentId===undefined?{}:{expected_active_deployment_id:input.expectedActiveDeploymentId}),
          ...(input.expectedActiveVersionId===undefined?{}:{expected_active_version_id:input.expectedActiveVersionId}),
          ...(input.expectedContractRevision===undefined?{}:{expected_contract_revision:input.expectedContractRevision})},context);
      await this.options.receipts.markCompleted(identity,{status:"submitted",operationId:input.operationId});
      return {status:"submitted",operationId:input.operationId};
    } catch {
      const persisted = await this.options.receipts.get(identity.idempotencyKey);
      if (persisted?.state === "executing") {
        await this.options.receipts.markReconciliationRequired(identity);
      }
      // The remote POST may already have happened; never retry this identity.
      return unknown;
    }
  }

  async reconcile(input: GitHubReleaseWorkflowInput, context: OperationContext): Promise<GitHubReleaseWorkflowObservation> {
    const identity = this.identity(input,context);
    const receipt = await this.options.receipts.get(identity.idempotencyKey);
    // Oracle-only reconciliation must preserve all original inputs, including
    // CI/bootstrap identity; a run title alone cannot establish their receipt.
    if ((input.workflow===ORACLE_ONLY || input.vm2RolloutLane!==undefined) && receipt===undefined)
      return {status:"outcome_unknown",operationId:input.operationId};
    if (receipt !== undefined) await this.options.receipts.reserve(identity);
    try {
      const observed = await this.matchingRuns(input,context);
      if (observed !== null) {
        if (receipt?.state === "executing") {
          await this.options.receipts.markReconciliationRequired(identity);
          await this.options.receipts.markCompleted(identity,{status:"submitted",operationId:input.operationId});
        } else if (receipt?.state === "reconciliation_required") {
          await this.options.receipts.markCompleted(identity,{status:"submitted",operationId:input.operationId});
        } else if (receipt?.state === "reserved") {
          // A typed run identity proves the POST happened even if the
          // executing receipt write was interrupted.
          await this.options.receipts.markExecuting(identity);
          await this.options.receipts.markCompleted(identity,{status:"submitted",operationId:input.operationId});
        }
        return {status:"observed",operationId:input.operationId,runId:observed.id,
          state:observed.status as "queued"|"in_progress"|"completed",conclusion:observed.conclusion};
      }
    } catch {
      if (input.workflow !== PUBLIC_RELEASE) return {status:"outcome_unknown",operationId:input.operationId};
    }
    if (input.workflow === PUBLIC_RELEASE) return this.observeTagPush(input,context);
    return {status:"outcome_unknown",operationId:input.operationId};
  }

  /** Public release is already dispatched by Git's tag push. Observe it read-only;
   * no receipt from an additional workflow_dispatch is allowed or required. */
  private async observeTagPush(input: GitHubReleaseWorkflowInput,
    context: OperationContext):Promise<GitHubReleaseWorkflowObservation> {
    const unknown = {status:"outcome_unknown" as const,operationId:input.operationId};
    try {
      if (!this.options.client.getTagRef || !this.options.client.getTagPushRuns) return unknown;
      const ref = await this.options.client.getTagRef(input.owner,input.repository,input.tag!,context);
      if (ref.ref !== "refs/tags/"+input.tag || ref.object.type !== "commit" ||
          ref.object.sha !== input.expectedMainSha) return unknown;
      const response = await this.options.client.getTagPushRuns(input.owner,input.repository,input.expectedMainSha,context);
      if (!Number.isSafeInteger(response.total_count) || response.total_count < 0 ||
          response.total_count >= 100 || !Array.isArray(response.workflow_runs) ||
          response.workflow_runs.length > response.total_count || response.workflow_runs.length > 100) return unknown;
      const matches = response.workflow_runs.filter(run=>
        run.event === "push" && run.head_branch === input.tag);
      if (matches.length !== 1) return unknown;
      const run = matches[0]!;
      if (!Number.isSafeInteger(run.id) || run.id <= 0 ||
          !Number.isSafeInteger(run.workflow_id) || run.workflow_id <= 0 ||
          run.head_sha !== input.expectedMainSha || run.run_attempt !== 1 ||
          !["queued","in_progress","completed"].includes(run.status) ||
          (run.status === "completed" ? !run.conclusion : run.conclusion !== null)) return unknown;
      return {status:"observed",operationId:input.operationId,runId:run.id,
        state:run.status as "queued"|"in_progress"|"completed",conclusion:run.conclusion};
    } catch { return unknown; }
  }

  /** A GITHUB_TOKEN-created tag does NOT trigger the public workflow push.
   * Dispatch it explicitly only after this SAME operation's bootstrap succeeds,
   * its tag ref is immutable, and no existing release run could be duplicated. */
  private async preflightPublicRelease(input: GitHubReleaseWorkflowInput,
    context: OperationContext):Promise<boolean> {
    if (!this.options.client.getTagRef || !this.options.client.getTagPushRuns) return false;
    try {
      if (!UUID.test(input.bootstrapOperationId ?? "")) return false;
      const bootstrap = await this.matchingRuns({...input,workflow:TAG_BOOTSTRAP,
        operationId:input.bootstrapOperationId!},context);
      if (bootstrap?.status !== "completed" || bootstrap.conclusion !== "success") return false;
      const tagRef = await this.options.client.getTagRef(input.owner,input.repository,input.tag!,context);
      if (tagRef.ref !== "refs/tags/"+input.tag || tagRef.object.type !== "commit" ||
          tagRef.object.sha !== input.expectedMainSha) return false;
      const pushes = await this.options.client.getTagPushRuns(input.owner,input.repository,input.expectedMainSha,context);
      if (!Number.isSafeInteger(pushes.total_count) || pushes.total_count < 0 ||
          pushes.total_count >= 100 || !Array.isArray(pushes.workflow_runs) ||
          pushes.workflow_runs.length > pushes.total_count ||
          pushes.workflow_runs.some(run => run.event === "push" && run.head_branch === input.tag)) return false;
      const dispatched = await this.options.client.getWorkflowRuns(input.owner,input.repository,
        PUBLIC_RELEASE,input.expectedMainSha,context);
      if (!Number.isSafeInteger(dispatched.total_count) || dispatched.total_count < 0 ||
          dispatched.total_count >= 100 || !Array.isArray(dispatched.workflow_runs) ||
          dispatched.workflow_runs.length !== 0 || dispatched.total_count !== 0) return false;
      return true;
    } catch { return false; }
  }

  private async preflightOracleOnly(input: GitHubReleaseWorkflowInput,context: OperationContext):Promise<boolean> {
    try {
      if (!this.options.client.getTagRef || !input.bootstrapOperationId) return false;
      const bootstrapInput:GitHubReleaseWorkflowInput={
        workspaceId:input.workspaceId,owner:input.owner,repository:input.repository,
        workflow:TAG_BOOTSTRAP,tag:input.tag!,expectedMainSha:input.expectedMainSha,
        operationId:input.bootstrapOperationId,
      };
      const expected=this.identity(bootstrapInput,context);
      const receipt=await this.options.receipts.get(expected.idempotencyKey);
      if (receipt?.state!=="completed" ||
          receipt.identity.canonicalArgumentsDigest!==expected.canonicalArgumentsDigest) return false;
      const bootstrap=await this.matchingRuns(bootstrapInput,context);
      if (bootstrap?.status!=="completed" || bootstrap.conclusion!=="success") return false;
      const ref=await this.options.client.getTagRef(input.owner,input.repository,input.tag!,context);
      if (ref.ref!=="refs/tags/"+input.tag || ref.object.type!=="commit" ||
          ref.object.sha!==input.expectedMainSha) return false;
      const response=await this.options.client.getWorkflowRuns(input.owner,input.repository,ORACLE_ONLY,input.expectedMainSha,context);
      if (!Number.isSafeInteger(response.total_count) || response.total_count<0 || response.total_count>=100 ||
          !Array.isArray(response.workflow_runs) || response.workflow_runs.length!==response.total_count) return false;
      const title="oracle-linux "+input.tag+" @ "+input.expectedMainSha;
      return !response.workflow_runs.some(run=>run.display_title===title || run.display_title.startsWith(title+" ["));
    } catch { return false; }
  }

  private async matchingRuns(input: GitHubReleaseWorkflowInput,context: OperationContext):Promise<GitHubWorkflowRunRecord|null> {
    const response=await this.options.client.getWorkflowRuns(input.owner,input.repository,input.workflow,input.expectedMainSha,context);
    if (!Number.isSafeInteger(response.total_count) || response.total_count<0 ||
        response.total_count>=100 || !Array.isArray(response.workflow_runs) ||
        response.workflow_runs.length>100 || response.workflow_runs.length!==response.total_count) {
      throw new Error("RELEASE_WORKFLOW_RUNS_NOT_EXHAUSTIVE");
    }
    const title=input.workflow===ORACLE_ONLY
      ? "oracle-linux "+input.tag+" @ "+input.expectedMainSha+" ["+input.operationId+"]"
      : RUN_TITLE_PREFIX[input.workflow]+input.operationId;
    const matches=response.workflow_runs.filter(run=>run.display_title===title);
    if(matches.length>1)throw new Error("RELEASE_WORKFLOW_IDENTITY_AMBIGUOUS");
    const run=matches[0];
    if(!run)return null;
    if(!Number.isSafeInteger(run.id)||run.id<1||
        !Number.isSafeInteger(run.workflow_id)||run.workflow_id<1||
        run.head_sha!==input.expectedMainSha || run.event!=="workflow_dispatch" ||
        run.run_attempt!==1 || !["queued","in_progress","completed"].includes(run.status) ||
        (run.status==="completed" ? !run.conclusion : run.conclusion!==null)) {
      throw new Error("RELEASE_WORKFLOW_IDENTITY_MISMATCH");
    }
    return run;
  }

  private identity(input:GitHubReleaseWorkflowInput,context:OperationContext):MutationReceiptIdentity {
    if(!input.workspaceId || !/^[a-zA-Z0-9-]{1,100}$/.test(input.owner) ||
      !/^[a-zA-Z0-9_.-]{1,100}$/.test(input.repository) ||
      !WORKFLOWS.includes(input.workflow) || !validVm2WorkflowRollout(input) ||
      (input.workflow===GITHUB_CREDENTIAL_QUALIFICATION &&
        (input.workspaceId!=="mcp-access-stack" || input.owner!=="iFael" || input.repository!=="mcp-access-stack")) ||
      (input.workflow===PUBLIC_RELEASE || input.workflow===TAG_BOOTSTRAP || input.workflow===ORACLE_ONLY
        ? !input.tag || !PUBLIC_TAG.test(input.tag) || input.tag.includes("-companion.") ||
          (input.tag.includes("-oracle.") && (!isOracleOnlyReleaseTag(input.tag) ||
            input.workflow===PUBLIC_RELEASE || input.workspaceId!=="mcp-access-stack" ||
            input.owner!=="iFael" || input.repository!=="mcp-access-stack"))
        : input.tag!==undefined) ||
      (input.workflow===ORACLE_ONLY && (!input.tag || !isOracleOnlyReleaseTag(input.tag) ||
        !input.bootstrapOperationId || input.bootstrapOperationId===input.operationId || input.ciRunId===undefined)) ||
      (input.workflow !== PUBLIC_RELEASE && input.workflow !== ORACLE_ONLY && input.bootstrapOperationId!==undefined) ||
      (input.bootstrapOperationId!==undefined && !UUID.test(input.bootstrapOperationId)) ||
      (input.workflow === EDGE_ACTIVATE
        ? input.stageRunId!==undefined && (!Number.isSafeInteger(input.stageRunId) || input.stageRunId<1)
        : input.stageRunId!==undefined) ||
      (input.workflow === COMPANION || input.workflow === ORACLE_ONLY
        ? input.ciRunId!==undefined && (!Number.isSafeInteger(input.ciRunId) || input.ciRunId<1)
        : input.ciRunId!==undefined) ||
      !SHA.test(input.expectedMainSha) ||
      !UUID.test(input.operationId) || !context.ownerScope) {
      throw new AppError("INVALID_ARGUMENT","Invalid pinned release workflow operation identity.");
    }
    const targetResource=`github:${input.owner}/${input.repository}:workflow/${input.workflow}:operation/${input.operationId}`;
    const canonicalArgumentsDigest=createHash("sha256").update(JSON.stringify({
      workspaceId:input.workspaceId,owner:input.owner,repository:input.repository,
      workflow:input.workflow,tag:input.tag??null,expectedMainSha:input.expectedMainSha,
      operationId:input.operationId,bootstrapOperationId:input.bootstrapOperationId??null,
      ...(input.stageRunId===undefined?{}:{stageRunId:input.stageRunId}),
      ...(input.ciRunId===undefined?{}:{ciRunId:input.ciRunId}),
      ...(input.vm2RolloutLane===undefined?{}:{vm2RolloutLane:input.vm2RolloutLane}),
      ...(input.vm2NativeRotation===undefined?{}:{vm2NativeRotation:input.vm2NativeRotation}),
      ...(input.vm2AcquireOnly===undefined?{}:{vm2AcquireOnly:input.vm2AcquireOnly}),
      ...(input.expectedActiveDeploymentId===undefined?{}:{expectedActiveDeploymentId:input.expectedActiveDeploymentId}),
      ...(input.expectedActiveVersionId===undefined?{}:{expectedActiveVersionId:input.expectedActiveVersionId}),
      ...(input.expectedContractRevision===undefined?{}:{expectedContractRevision:input.expectedContractRevision}),
      ownerScopeDigest:createHash("sha256").update(context.ownerScope).digest("hex"),
    })).digest("hex");
    return {workspaceId:input.workspaceId,operation:"github_workflow_operation",
      targetResource,canonicalArgumentsDigest,
      // Reuse the original f09 identity; tag bootstrap is operation scoped.
      // The public release is tag scoped so a different UUID cannot dispatch
      // the SAME immutable tag again, even while GitHub runs are eventually consistent.
      idempotencyKey: input.workflow === F09_WORKFLOW
        ? `release-workflow:${input.workspaceId}:${input.operationId}`
        : input.workflow === EDGE_STAGE || input.workflow === EDGE_ACTIVATE || input.workflow === EDGE_RECOVER ||
            input.workflow === COMPANION || input.workflow === CLOUDFLARE_INVENTORY || input.workflow === GITHUB_CREDENTIAL_QUALIFICATION
          ? `release-workflow:${input.workspaceId}:${input.workflow}:${input.operationId}`
        : input.workflow === TAG_BOOTSTRAP
          ? `release-workflow:${input.workspaceId}:tag-bootstrap:${input.operationId}`
          : `release-workflow:${input.workspaceId}:${input.workflow===ORACLE_ONLY?"oracle-only":"public"}:${input.owner.toLowerCase()}/${input.repository.toLowerCase()}:${input.tag}`};
  }
}
