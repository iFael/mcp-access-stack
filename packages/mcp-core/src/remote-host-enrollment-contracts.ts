import { z } from "zod";

const binding = {
  workspaceId: z.literal("mcp-access-stack-local-e3b4a051"),
  operationId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u),
};
export const remoteHostEnrollmentInputSchema = z.strictObject({
  ...binding,
  action: z.enum(["inspect", "authorize", "prepare_primary", "prepare_auxiliary", "activate_auxiliary", "activate_primary", "status", "inspect_swap", "authorize_swap", "grant_swap", "status_swap", "inspect_credentials", "authorize_credentials", "bootstrap_credentials", "status_credentials", "diagnose_credentials", "authorize_node_repair_credentials", "repair_node_credentials", "status_node_repair_credentials", "provision_credentials", "status_credential_key", "activate_credentials"]),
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
