import { z } from "zod";

/** A deliberately closed administrative operation catalog. No caller-controlled
 * OCI target identifier, script, command, credential, or path is accepted. */
const binding = {
  workspaceId: z.literal("mcp-access-stack"),
  target: z.literal("auxiliary"),
  operation: z.literal("ensure_swap_4g"),
  operationId: z.uuid(),
};
export const oracleAdminInputSchema = z.strictObject({
  ...binding,
  action: z.enum(["inspect", "submit", "status"]),
});
export const oracleAdminResultSchema = z.strictObject({
  ...binding,
  status: z.enum(["issuer_read_ready", "submitted", "running", "succeeded", "outcome_unknown", "permission_required",
    "unavailable", "not_found", "operation_conflict", "busy"]),
  commandId: z.string().regex(/^ocid1\.instanceagentcommand\.[A-Za-z0-9._-]{1,480}$/u).optional(),
  swapBytes: z.literal(4294967296).optional(),
});
export type OracleAdminInput = z.infer<typeof oracleAdminInputSchema>;
export type OracleAdminResult = z.infer<typeof oracleAdminResultSchema>;
