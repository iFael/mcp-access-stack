import {
  AppError, githubWorkflowOperationInputSchema, validVm2WorkflowRollout,
  type GitHubWorkflowOperationInput, type MutationReceiptIdentity, type MutationReceiptStore, type OperationContext,
} from "@vs-code-gpt/shared";
import { commitRepo, commitRepoId, commitWorkspace, gitId, object, requireCommit, sha256 } from "./commit-branch-plan.js";
import { recoveryPurpose, type bindScopedInstallation, type GitHubProtectedReader } from "./github-credential-provider.js";
import type { GitHubReleaseWorkflowInput } from "./github-release-workflow-operation.js";

export const stageWorkflow = "edge-cas-candidate-stage.yml";
export const activationWorkflow = "edge-catalog-activate.yml";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const digest = /^[a-f0-9]{64}$/u;
const actorId = /^[1-9][0-9]{0,14}$/u;

export type PreservationTarget = Readonly<{
  vm2RolloutLane: typeof recoveryPurpose;
  expectedMainSha: string;
  expectedActiveDeploymentId: string;
  expectedActiveVersionId: string;
  expectedContractRevision: string;
}>;
export type PreservationSnapshot = PreservationTarget & { readonly enrollmentDigest: string };

// Only the trusted composition can supply a protected reader, a live OIDC
// witness and a synchronous check of the durable decision. No public inputs.
export interface PreservationAuthority {
  readonly binding: Awaited<ReturnType<typeof bindScopedInstallation>>;
  readonly policySha256: string;
  readonly read: GitHubProtectedReader;
  readonly actor: () => Promise<{
    actorId: string; appId: number; installationId: number;
    allowedActors: readonly string[]; policySha256: string; observedAtMs: number;
  }>;
  readonly current: (operationId: string, revision: string, argumentsDigest: string) => boolean;
  readonly transport?: typeof fetch;
}
export interface PreservationRoute {
  readonly target: PreservationTarget;
  readonly authority: PreservationAuthority;
}
export interface PreservationContext {
  readonly authority: PreservationAuthority;
  readonly snapshot: PreservationSnapshot;
  readonly stageOperationId?: string;
  readonly deadlineMs: number;
  readonly live: () => boolean;
  readonly beforeReserve?: () => Promise<void>;
  readonly verifyHealth?: () => Promise<void>;
}

// Bound the whole operation, including host readers that do not take a signal.
// A late continuation cannot dispatch after the caller has timed out.
export async function withinPreservationDeadline<T>(context: OperationContext,
  task: (active: OperationContext, deadlineMs: number) => Promise<T>): Promise<T> {
  const now = Date.now();
  const deadline = Math.min(now + 30_000, context.deadline ? Date.parse(context.deadline.deadlineAt) : Infinity);
  requireCommit(deadline > now && !context.signal?.aborted);
  const controller = new AbortController();
  const signal = context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(), deadline - now);
  const timeout = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(new AppError("CAPABILITY_UNSUPPORTED",
      "Protected recovery workflow access unverified.")), { once: true });
  });
  try {
    return await Promise.race([timeout, task({ ...context, signal }, deadline)]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function snapshotOf(route: PreservationRoute): PreservationSnapshot {
  const { target, authority: { binding: b, policySha256 } } = route;
  requireCommit(typeof b.issuanceId === "string" && uuid.test(b.issuanceId) &&
    typeof policySha256 === "string" && digest.test(policySha256));
  // Never spread a host-supplied object into the update ledger.
  return Object.freeze({
    vm2RolloutLane: target.vm2RolloutLane, expectedMainSha: target.expectedMainSha,
    expectedActiveDeploymentId: target.expectedActiveDeploymentId,
    expectedActiveVersionId: target.expectedActiveVersionId,
    expectedContractRevision: target.expectedContractRevision,
    enrollmentDigest: sha256(JSON.stringify([b.ownerId, b.repositoryId, b.appId, b.installationId,
      b.enrollmentId, b.enrollmentRevision, b.issuanceId, policySha256])),
  });
}

export function matchesSnapshot(value: PreservationSnapshot, expected: PreservationSnapshot): boolean {
  return value.vm2RolloutLane === recoveryPurpose && value.vm2RolloutLane === expected.vm2RolloutLane &&
    typeof value.expectedMainSha === "string" && gitId.test(value.expectedMainSha) &&
    value.expectedMainSha === expected.expectedMainSha && value.enrollmentDigest === expected.enrollmentDigest &&
    typeof value.enrollmentDigest === "string" && digest.test(value.enrollmentDigest) &&
    value.expectedActiveDeploymentId === expected.expectedActiveDeploymentId &&
    value.expectedActiveVersionId === expected.expectedActiveVersionId &&
    value.expectedContractRevision === expected.expectedContractRevision &&
    validVm2WorkflowRollout({ ...value, workspaceId: commitWorkspace, owner: "iFael",
      repository: commitWorkspace, workflow: stageWorkflow }, recoveryPurpose);
}

export type PreservationRequest = Omit<GitHubWorkflowOperationInput, "vm2RolloutLane"> & {
  vm2RolloutLane: typeof recoveryPurpose;
};

// Reuse the unchanged public schema for the ordinary fields, with separate
// validation of the private lane and pins. No private selector on the MCP tool.
export const preservationSchema = {
  safeParse(value: unknown): { success: true; data: PreservationRequest } | { success: false } {
    if (!value || typeof value !== "object" || Array.isArray(value)) return { success: false };
    const { vm2RolloutLane, expectedActiveDeploymentId, expectedActiveVersionId, expectedContractRevision,
      ...rest } = value as PreservationRequest;
    if (vm2RolloutLane !== recoveryPurpose || rest.root !== undefined ||
        rest.vm2NativeRotation !== undefined || rest.vm2AcquireOnly !== undefined) return { success: false };
    const base = githubWorkflowOperationInputSchema.safeParse(rest);
    if (!base.success) return { success: false };
    const data = { ...base.data, vm2RolloutLane, expectedActiveDeploymentId,
      expectedActiveVersionId, expectedContractRevision };
    return validVm2WorkflowRollout(data, recoveryPurpose) ? { success: true, data } : { success: false };
  },
};

export function assertPreservation(input: GitHubReleaseWorkflowInput, route: PreservationContext) {
  const { snapshot, stageOperationId } = route;
  const stage = input.workflow === stageWorkflow;
  if (!route.live() || !matchesSnapshot(snapshot, snapshot) ||
      !validVm2WorkflowRollout(input, recoveryPurpose) || input.expectedMainSha !== snapshot.expectedMainSha ||
      input.expectedActiveDeploymentId !== snapshot.expectedActiveDeploymentId ||
      input.expectedActiveVersionId !== snapshot.expectedActiveVersionId ||
      input.expectedContractRevision !== (stage ? snapshot.expectedContractRevision : undefined) ||
      (stage ? stageOperationId !== undefined : typeof stageOperationId !== "string" ||
        !uuid.test(stageOperationId) || stageOperationId === input.operationId || (input.stageRunId ?? 0) < 10_000)) {
    throw new AppError("CAPABILITY_UNSUPPORTED", "Missing or changed Edge preservation binding.");
  }
}

const fields = ["operationId", "decision", "purpose", "authenticatedActorId", "ownerScope", "workspaceId",
  "repository", "repositoryId", "enrollmentId", "enrollmentRevision", "revision", "canonicalArgumentsDigest",
  "actorId", "policySha256", "issuedAtMs", "expiresAtMs"] as const;

export function preservationDecision(route: PreservationContext, operationId: string, argumentsDigest: string,
  context: OperationContext, observe: boolean) {
  const { authority: host } = route;
  const b = host.binding;
  const owner = "user:" + b.ownerId;
  let initial: string | undefined;
  return async () => {
    const row = object(await host.read(operationId));
    const actor = await host.actor();
    const now = Date.now();
    const { issuedAtMs, expiresAtMs, revision } = row;
    requireCommit(route.live() && context.ownerScope === owner && !context.signal?.aborted &&
      Object.keys(row).length === fields.length && fields.every(k => Object.hasOwn(row, k)) &&
      row.operationId === operationId && row.decision === "approved" && row.purpose === recoveryPurpose &&
      row.ownerScope === owner && row.authenticatedActorId === b.ownerId && row.workspaceId === commitWorkspace &&
      row.repository === commitRepo && row.repositoryId === commitRepoId && row.enrollmentId === b.enrollmentId &&
      row.enrollmentRevision === b.enrollmentRevision && row.canonicalArgumentsDigest === argumentsDigest &&
      typeof revision === "string" && uuid.test(revision) &&
      typeof issuedAtMs === "number" && Number.isSafeInteger(issuedAtMs) && issuedAtMs <= now &&
      typeof expiresAtMs === "number" && Number.isSafeInteger(expiresAtMs) && expiresAtMs > issuedAtMs &&
      expiresAtMs - issuedAtMs <= 30 * 60_000 && (observe || expiresAtMs > now) &&
      actor.appId === b.appId && actor.installationId === b.installationId &&
      Number.isSafeInteger(actor.observedAtMs) && actor.observedAtMs <= now && now - actor.observedAtMs < 60_000 &&
      typeof actor.actorId === "string" && actorId.test(actor.actorId) && actor.actorId === row.actorId &&
      actor.policySha256 === host.policySha256 && actor.policySha256 === row.policySha256 &&
      Array.isArray(actor.allowedActors) && actor.allowedActors.length <= 8 && actor.allowedActors.includes(actor.actorId) &&
      new Set(actor.allowedActors).size === actor.allowedActors.length &&
      actor.allowedActors.every(id => typeof id === "string" && actorId.test(id)));
    const value = JSON.stringify(fields.map(k => row[k]));
    initial ??= value;
    requireCommit(value === initial);
    const validUntil = Math.min(route.deadlineMs, actor.observedAtMs + 60_000, observe ? Infinity : expiresAtMs);
    const assertCurrent = () => requireCommit(route.live() && host.current(operationId, revision, argumentsDigest) === true &&
      !context.signal?.aborted && Date.now() < validUntil);
    assertCurrent();
    return { actorId: actor.actorId, assertCurrent };
  };
}

export async function requireReceipt(store: MutationReceiptStore, identity: MutationReceiptIdentity,
  state: "completed" | "executing", operationId: string) {
  const receipt = await store.get(identity.idempotencyKey);
  requireCommit(receipt?.state === state && receipt.identity.idempotencyKey === identity.idempotencyKey &&
    receipt.identity.operation === identity.operation && receipt.identity.workspaceId === identity.workspaceId &&
    receipt.identity.targetResource === identity.targetResource &&
    receipt.identity.canonicalArgumentsDigest === identity.canonicalArgumentsDigest);
  if (state === "completed") {
    const result = object(receipt.result);
    requireCommit(result.operationId === operationId && result.status === "submitted");
  }
}

// actor.id is a JSON number. triggering_actor, the owner and the installation
// are not evidence of the original workflow actor.
export function requireRunSource(value: unknown, workflow: string, workflowId: unknown,
  expectedMainSha: string, expectedActor: string, title: string) {
  const run = object(value);
  const original = object(run.actor).id;
  for (const repo of [object(run.repository), object(run.head_repository)]) {
    requireCommit(repo.id === commitRepoId && repo.full_name === commitRepo);
  }
  requireCommit(typeof workflowId === "number" && Number.isSafeInteger(workflowId) && workflowId > 0 &&
    run.workflow_id === workflowId && run.path === ".github/workflows/" + workflow && run.display_title === title &&
    run.head_branch === "main" && run.event === "workflow_dispatch" && run.head_sha === expectedMainSha &&
    run.run_attempt === 1 && typeof original === "number" && Number.isSafeInteger(original) &&
    original > 0 && String(original) === expectedActor);
  return run;
}

// One serialization for the coordinator and the operation-scoped adapter.
export function workflowInputs(input: GitHubReleaseWorkflowInput): Record<string, string> {
  return {
    operation_id: input.operationId,
    ...(input.tag === undefined ? {} : { tag: input.tag }),
    ...(input.stageRunId === undefined ? {} : { stage_run_id: String(input.stageRunId) }),
    ...(input.ciRunId === undefined ? {} : { ci_run_id: String(input.ciRunId) }),
    ...(input.vm2RolloutLane === undefined ? {} : { vm2_rollout_lane: input.vm2RolloutLane }),
    ...(input.vm2NativeRotation === undefined ? {} : { vm2_native_rotation: "true" }),
    ...(input.vm2AcquireOnly === undefined ? {} : { vm2_acquire_only: "true" }),
    ...(input.expectedActiveDeploymentId === undefined ? {} : { expected_active_deployment_id: input.expectedActiveDeploymentId }),
    ...(input.expectedActiveVersionId === undefined ? {} : { expected_active_version_id: input.expectedActiveVersionId }),
    ...(input.expectedContractRevision === undefined ? {} : { expected_contract_revision: input.expectedContractRevision }),
  };
}

// Use the same canonical bytes for admission and for the stage proof. Only
// preservation includes the enrollment and the private activation link.
export function workflowDigest(input: GitHubReleaseWorkflowInput, ownerScope: string,
  route?: Pick<PreservationContext, "snapshot" | "stageOperationId">) {
  return sha256(JSON.stringify({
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
    ...(route === undefined ? {} : { enrollmentDigest: route.snapshot.enrollmentDigest,
      ...(route.stageOperationId === undefined ? {} : { stageOperationId: route.stageOperationId,
        stageContractRevision: route.snapshot.expectedContractRevision }) }),
    ownerScopeDigest: sha256(ownerScope),
  }));
}

export function preservationIdentity(input: GitHubReleaseWorkflowInput, ownerScope: string,
  route: Pick<PreservationContext, "snapshot" | "stageOperationId">): MutationReceiptIdentity {
  return {
    workspaceId: input.workspaceId, operation: "github_workflow_operation",
    targetResource: "github:" + commitRepo + ":workflow/" + input.workflow + ":operation/" + input.operationId,
    canonicalArgumentsDigest: workflowDigest(input, ownerScope, route),
    idempotencyKey: `release-workflow:${input.workspaceId}:${input.workflow}:${input.operationId}`,
  };
}
