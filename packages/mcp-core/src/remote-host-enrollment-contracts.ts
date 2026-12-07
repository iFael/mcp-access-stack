import { z } from "zod";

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

export const remoteHostEnrollmentInputSchema = z.strictObject({
  ...binding,
  action: z.enum(["inspect", "authorize", "prepare_primary", "prepare_auxiliary", "activate_auxiliary", "activate_primary", "status", "inspect_swap", "authorize_swap", "grant_swap", "status_swap", "inspect_credentials", "authorize_credentials", "bootstrap_credentials", "status_credentials", "diagnose_credentials", "authorize_node_repair_credentials", "repair_node_credentials", "status_node_repair_credentials", "provision_credentials", "status_credential_key", "activate_credentials", "inspect_receipt_rehearsal_approval", "authorize_receipt_rehearsal"]),
  ...receiptRehearsalApprovalScopeSchema.partial().shape,
}).superRefine((input, context) => {
  const scoped = input.action === "inspect_receipt_rehearsal_approval" || input.action === "authorize_receipt_rehearsal";
  if (scoped ? !receiptRehearsalApprovalScopeSchema.safeParse(input).success
             : [input.ownerId, input.repositoryId, input.materializationId].some(value => value !== undefined)) {
    context.addIssue({ code: "custom", message: "Receipt rehearsal approval requires exactly one owner, repository and materialization scope." });
  }
});
const hostState = z.enum(["not_found", "prepared", "active", "blocked", "busy", "operation_conflict", "outcome_unknown"]);
export const remoteHostEnrollmentResultSchema = z.strictObject({
  ...binding,
  status: z.enum(["consent_required", "authorized", "prepared", "active", "granted", "bootstrap_installed", "key_provisioned", "repaired", "not_found", "blocked", "busy", "operation_conflict", "outcome_unknown", "unavailable"]),
  diagnostic: z.enum(["runtime_untrusted", "node_untrusted", "node_version_directory_untrusted", "node_version_owner_untrusted", "node_bin_directory_untrusted", "node_bin_owner_untrusted", "node_link_directory_untrusted", "node_link_directory_owner_untrusted", "node_binary_untrusted", "node_binary_owner_untrusted", "node_link_untrusted", "config_untrusted", "owner_metadata_untrusted", "key_metadata_untrusted", "unit_untrusted", "host_preconditions_pass"]).optional(),
  primary: hostState.optional(),
  auxiliary: hostState.optional(),
});
export type RemoteHostEnrollmentInput = z.infer<typeof remoteHostEnrollmentInputSchema>;
export type RemoteHostEnrollmentResult = z.infer<typeof remoteHostEnrollmentResultSchema>;
