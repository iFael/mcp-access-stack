import { z } from "zod";

const binding = {
  workspaceId: z.literal("mcp-access-stack"),
  operationId: z.uuid().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu),
};
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const commitSha = z.string().regex(/^[a-f0-9]{40}$/u);

export const remoteHostAdminInputSchema = z.discriminatedUnion("operation", [
  z.strictObject({ ...binding, target: z.enum(["primary", "auxiliary"]), operation: z.literal("inventory"), action: z.literal("inspect") }),
  z.strictObject({ ...binding, target: z.literal("auxiliary"), operation: z.literal("ensure_swap_4g"), action: z.enum(["inspect", "submit", "status"]) }),
  z.strictObject({
    ...binding, target: z.literal("primary"), operation: z.literal("maintain_oracle_runtime"),
    action: z.enum(["inspect", "submit", "status"]), planSha256: sha256.optional(),
  }),
]).superRefine((input, context) => {
  if (input.operation === "maintain_oracle_runtime" &&
      (input.action === "inspect") === (input.planSha256 !== undefined)) {
    context.addIssue({code:"custom",path:["planSha256"],message:"Inspect uses the operation ID alone. Submit and status require the approved plan SHA-256."});
  }
});

const bytes = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const remoteHostAdminResultSchema = z.strictObject({
  ...binding,
  target: z.enum(["primary", "auxiliary"]),
  operation: z.enum(["inventory", "ensure_swap_4g", "maintain_oracle_runtime"]),
  status: z.enum(["ready", "running", "succeeded", "failed", "blocked", "not_found", "busy", "operation_conflict",
    "enrollment_required", "unavailable", "outcome_unknown"]),
  diagnostic: z.enum(["linux_only", "cancelled_before_dispatch", "cancelled", "socket_missing",
    "socket_untrusted", "socket_access_denied", "socket_unreachable", "socket_timeout",
    "connection_lost", "response_too_large", "invalid_receipt", "broker_reported",
    "transport_unknown"]).optional(),
  inventory: z.strictObject({
    hostname: z.enum(["mcp-access-stack", "mcp-access-stack-free-2"]),
    memoryBytes: bytes.min(1),
    swapBytes: bytes,
    rootTotalBytes: bytes.min(1),
    rootAvailableBytes: bytes,
  }).optional(),
  swapBytes: z.literal(4294967296).optional(),
  maintenance: z.strictObject({
    planSha256: sha256, artifactSha256: sha256,
    expectedCurrentSha: commitSha, sourceCommitSha: commitSha,
    expiresAtUnixSeconds: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    phase: z.enum(["queued", "reserved", "pausing", "paused", "snapshot_verified", "installing", "prepared", "reader_restored"]).optional(),
  }).optional(),
});

export type RemoteHostAdminInput = z.infer<typeof remoteHostAdminInputSchema>;
export type RemoteHostAdminResult = z.infer<typeof remoteHostAdminResultSchema>;
