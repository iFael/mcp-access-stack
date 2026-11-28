import { z } from "zod";

export const CREDENTIAL_QUALIFICATION_UNIT_SHA256 =
  "af3a9dc4d67ed2cbd18d246c1eb1e4d22b5022a387f6546a234969a5fd440e61" as const;

const workspaceId = z.literal("mcp-access-stack");
const operation = {
  workspaceId,
  operationId: z.uuid(),
  expectedUnitSha256: z.literal(CREDENTIAL_QUALIFICATION_UNIT_SHA256),
};
export const credentialServiceProvisionInputSchema = z.discriminatedUnion("action", [
  z.strictObject({ workspaceId, action: z.literal("inspect") }),
  z.strictObject({ ...operation, action: z.literal("install") }),
  z.strictObject({ ...operation, action: z.literal("start") }),
]);
export const credentialServiceProvisionResultSchema = z.strictObject({
  status: z.enum(["bootstrap_required", "ready", "installed", "active", "blocked", "permission_required", "unavailable", "outcome_unknown"]),
  bootstrapPresent: z.boolean(),
  unitPresent: z.boolean(),
  unitSha256: z.literal(CREDENTIAL_QUALIFICATION_UNIT_SHA256),
  activeState: z.enum(["active", "inactive", "failed", "unknown"]),
  operationId: z.uuid().optional(),
  diagnostic: z.enum(["linux_only", "host_enrollment_required", "untrusted_unit", "root_policy_denied", "invalid_receipt", "inspect_before_retry", "status_unavailable"]).optional(),
});
export type CredentialServiceProvisionInput = z.infer<typeof credentialServiceProvisionInputSchema>;
export type CredentialServiceProvisionResult = z.infer<typeof credentialServiceProvisionResultSchema>;
