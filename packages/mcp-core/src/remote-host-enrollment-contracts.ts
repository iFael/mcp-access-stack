import { z } from "zod";
import { mutationReceiptOperationSchema } from "./mutation-receipts.js";
import { GITHUB_OPERATION_WORKFLOWS } from "./source-control-contracts.js";

const binding = {
  workspaceId: z.literal("mcp-access-stack-local-e3b4a051"),
  operationId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u),
};
const scopedId = (prefix: string) => z.string().regex(new RegExp(
  "^" + prefix + "[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$", "u",
));
export const receiptRehearsalApprovalScopeSchema = z.object({
  ownerId: scopedId("usr_"), repositoryId: scopedId("repo_"), materializationId: scopedId("mat_"),
});

const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const runtimeMaintenancePlanSchema = z.strictObject({
  expectedCurrentSha: sha, sourceCommitSha: sha, artifactSha256: digest,
  expiresAtUnixSeconds: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  pauseChannel: z.boolean(),
}).refine(plan => plan.expectedCurrentSha !== plan.sourceCommitSha, "Maintenance requires a different source commit.");
export const runtimeMaintenanceApprovalActions = ["inspect_runtime_maintenance_approval", "authorize_runtime_maintenance"] as const;

export const remoteHostEnrollmentInputSchema = z.strictObject({
  ...binding,
  action: z.enum(["inspect", "authorize", "prepare_primary", "prepare_auxiliary", "activate_auxiliary", "activate_primary", "status", "inspect_swap", "authorize_swap", "grant_swap", "status_swap", "inspect_credentials", "authorize_credentials", "bootstrap_credentials", "status_credentials", "diagnose_credentials", "authorize_node_repair_credentials", "repair_node_credentials", "status_node_repair_credentials", "provision_credentials", "status_credential_key", "activate_credentials", "inspect_receipt_rehearsal_approval", "authorize_receipt_rehearsal", "inspect_receipt_reconciliation", "authorize_receipt_reconciliation", ...runtimeMaintenanceApprovalActions]),
  ...receiptRehearsalApprovalScopeSchema.partial().shape,
  maintenancePlan: runtimeMaintenancePlanSchema.optional(),
}).superRefine((input, context) => {
  const maintenance = (runtimeMaintenanceApprovalActions as readonly string[]).includes(input.action);
  const scoped = maintenance || ["inspect_receipt_rehearsal_approval", "authorize_receipt_rehearsal", "inspect_receipt_reconciliation", "authorize_receipt_reconciliation"].includes(input.action);
  if (maintenance !== (input.maintenancePlan !== undefined)) context.addIssue({ code: "custom", message: "Runtime maintenance requires an exact plan only on maintenance approval actions." });
  if (scoped ? !receiptRehearsalApprovalScopeSchema.safeParse(input).success
             : [input.ownerId, input.repositoryId, input.materializationId].some(value => value !== undefined)) {
    context.addIssue({ code: "custom", message: "Receipt approval requires exactly one owner, repository and materialization scope." });
  }
});
// A report contains only the already-approved public evidence locators, not
// receipt identities, arguments, results, paths outside the workspace or keys.
const safeRef = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u).refine(value =>
  !value.includes("..") && !value.endsWith(".") &&
  value.split("/").every(part => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock")));
const safeRoot = z.string().max(211).refine(value => value === "." ||
  (value.startsWith(".worktrees/") && safeRef.safeParse(value.slice(".worktrees/".length)).success));
const locator = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("github_pull"), pullNumber: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("github_pull_create"), head: safeRef, base: safeRef }),
  z.strictObject({ kind: z.literal("github_workflow"), workflow: z.enum(GITHUB_OPERATION_WORKFLOWS), operationId: z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u) }),
  z.strictObject({ kind: z.literal("git_root"), root: safeRoot }),
  z.strictObject({ kind: z.literal("git_worktree"), root: safeRoot, destination: safeRoot.refine(value => value !== ".") }),
  z.strictObject({ kind: z.literal("git_branch"), root: safeRoot, branch: safeRef, scope: z.enum(["local", "remote"]).optional() }),
]);
const count = z.number().int().nonnegative();
export const pendingReceiptReportSchema = z.strictObject({
  status: z.literal("inspected"),
  scope: z.strictObject({
    ...receiptRehearsalApprovalScopeSchema.shape,
    source: z.literal("oracle"), hostId: z.literal("mcp-access-stack"), workspaceId: z.literal("mcp-access-stack"),
  }),
  snapshotDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  count,
  counts: z.strictObject({ completed: count, reserved: count, executing: count, reconciliation_required: count }),
  pending: z.array(z.strictObject({
    slot: z.number().int().positive(), operation: mutationReceiptOperationSchema,
    state: z.enum(["reserved", "executing", "reconciliation_required"]),
    evidenceStatus: z.enum(["not_evaluated", "applied", "not_applied", "unknown"]),
    evidenceReason: z.enum(["verified_terminal_effect", "verified_no_target_change", "evidence_missing",
      "identity_conflict", "evidence_pending", "terminal_outcome_ambiguous"]).optional(),
    // Preserved means exact-key blocking verified in the restored private
    // staging snapshot, not production write authority or cutover readiness.
    replayProtection: z.literal("preserved").optional(),
    locator: locator.optional(),
  })).max(512),
}).superRefine((report, ctx) => {
  const { counts, pending } = report;
  const valid = Object.values(counts).reduce((a, b) => a + b, 0) === report.count &&
    pending.length === report.count - counts.completed &&
    new Set(pending.map(item => item.slot)).size === pending.length &&
    pending.every(item => item.slot <= report.count &&
      (item.evidenceStatus === "not_evaluated"
        ? item.evidenceReason === undefined && item.replayProtection === undefined
        : item.replayProtection === "preserved" &&
          (item.evidenceStatus === "applied" ? item.evidenceReason === "verified_terminal_effect"
            : item.evidenceStatus === "not_applied" ? item.evidenceReason === "verified_no_target_change"
            : item.evidenceReason !== undefined && ["evidence_missing", "identity_conflict",
              "evidence_pending", "terminal_outcome_ambiguous"].includes(item.evidenceReason))) &&
      (item.locator?.kind !== "git_branch" ||
        (item.operation === "git_delete_branch" ? item.locator.scope !== undefined : item.locator.scope === undefined))) &&
    (["reserved", "executing", "reconciliation_required"] as const).every(state =>
      pending.filter(item => item.state === state).length === counts[state]);
  if (!valid) ctx.addIssue({ code: "custom", message: "Receipt report counts or slots do not match." });
});

const hostState = z.enum(["not_found", "prepared", "active", "blocked", "busy", "operation_conflict", "outcome_unknown"]);
export const remoteHostEnrollmentResultSchema = z.strictObject({
  ...binding,
  status: z.enum(["consent_required", "authorized", "prepared", "active", "granted", "bootstrap_installed", "key_provisioned", "repaired", "not_found", "blocked", "busy", "operation_conflict", "outcome_unknown", "unavailable", "inspected"]),
  planSha256: digest.optional(),
  report: pendingReceiptReportSchema.optional(),
  receiptDiagnostic: z.enum(["approval_unavailable", "scope_unverified", "snapshot_unavailable", "verification_unavailable", "report_invalid", "report_unavailable",
    "staging_unavailable", "restore_unavailable", "assessment_unavailable", "cleanup_unavailable"]).optional(),
  diagnostic: z.enum(["runtime_untrusted", "node_untrusted", "node_version_directory_untrusted", "node_version_owner_untrusted", "node_bin_directory_untrusted", "node_bin_owner_untrusted", "node_link_directory_untrusted", "node_link_directory_owner_untrusted", "node_binary_untrusted", "node_binary_owner_untrusted", "node_link_untrusted", "config_untrusted", "owner_metadata_untrusted", "key_metadata_untrusted", "unit_untrusted", "host_preconditions_pass"]).optional(),
  primary: hostState.optional(),
  auxiliary: hostState.optional(),
}).superRefine((result, ctx) => {
  if (result.planSha256 !== undefined && result.status !== "authorized") ctx.addIssue({ code: "custom", message: "Only an authorized plan may return a digest." });
  if (result.receiptDiagnostic !== undefined && result.status !== "blocked") {
    ctx.addIssue({ code: "custom", message: "Only a blocked receipt inspection may contain a diagnostic." });
  }
  if ((result.status === "inspected") !== (result.report !== undefined)) {
    ctx.addIssue({ code: "custom", message: "Only an inspected receipt result may contain a report." });
  }
});
export type RemoteHostEnrollmentInput = z.infer<typeof remoteHostEnrollmentInputSchema>;
export type RemoteHostEnrollmentResult = z.infer<typeof remoteHostEnrollmentResultSchema>;
