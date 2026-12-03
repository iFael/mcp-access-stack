import { ProtectedSocketError, requestTrustedUnixSocket } from "./protected-unix-socket.js";
import { remoteHostAdminInputSchema, remoteHostAdminResultSchema, type RemoteHostAdminInput,
  type RemoteHostAdminResult } from "@vs-code-gpt/shared";

const SOCKET = "/run/mcp-v3-remote-host-admin.sock";
type Runner = (input: RemoteHostAdminInput, signal?: AbortSignal) => Promise<string>;
type Diagnostic = NonNullable<RemoteHostAdminResult["diagnostic"]>;

function validReceipt(input: RemoteHostAdminInput, result: RemoteHostAdminResult): boolean {
  if (result.diagnostic !== undefined || result.workspaceId !== input.workspaceId || result.target !== input.target ||
      result.operation !== input.operation || result.operationId !== input.operationId) return false;
  if (input.operation === "maintain_oracle_runtime") return validMaintenanceReceipt(input, result);
  if (result.maintenance !== undefined || result.status === "running" || result.status === "failed") return false;
  if (result.status === "ready") {
    if (input.action !== "inspect" || result.swapBytes !== undefined) return false;
    if (input.operation === "ensure_swap_4g") return result.inventory === undefined;
    const inventory = result.inventory;
    return !!inventory && inventory.hostname === (input.target === "primary" ? "mcp-access-stack" : "mcp-access-stack-free-2") &&
      inventory.rootAvailableBytes <= inventory.rootTotalBytes;
  }
  if (result.status === "succeeded") {
    return input.operation === "ensure_swap_4g" && input.action !== "inspect" &&
      result.swapBytes === 4294967296 && result.inventory === undefined;
  }
  if (result.inventory !== undefined || result.swapBytes !== undefined) return false;
  if (result.status === "not_found") return input.action === "status";
  if (result.status === "operation_conflict") return input.action !== "inspect";
  return true;
}

function validMaintenanceReceipt(
  input: Extract<RemoteHostAdminInput,{operation:"maintain_oracle_runtime"}>,
  result: RemoteHostAdminResult,
): boolean {
  if (result.inventory !== undefined || result.swapBytes !== undefined) return false;
  const details = result.maintenance;
  if (!details) {
    if (["ready","running","succeeded","failed"].includes(result.status)) return false;
    if (result.status === "not_found") return input.action === "status";
    if (result.status === "operation_conflict") return input.action !== "inspect";
    return true;
  }
  if (details.expectedCurrentSha === details.sourceCommitSha) return false;
  if (input.action === "inspect") return result.status === "ready" && details.phase === undefined;
  if (details.planSha256 !== input.planSha256 || details.phase === undefined) return false;
  const phases = ["queued","reserved","pausing","paused","snapshot_verified","installing"];
  const allowed = {
    running: phases,
    outcome_unknown: phases,
    blocked: ["reserved"],
    failed: ["reader_restored"],
    succeeded: ["prepared"],
  } as Partial<Record<RemoteHostAdminResult["status"],readonly string[]>>;
  return allowed[result.status]?.includes(details.phase) ?? false;
}

/** Separate enrolled host transport; never falls back to OCI or a shell. */
export class RemoteHostAdminService {
  constructor(private readonly deps: { platform?: NodeJS.Platform; run?: Runner } = {}) {}

  async execute(raw: RemoteHostAdminInput, signal?: AbortSignal): Promise<RemoteHostAdminResult> {
    const input = remoteHostAdminInputSchema.parse(raw);
    const { workspaceId, target, operation, operationId } = input;
    const binding = { workspaceId, target, operation, operationId };
    const fallback = (status: RemoteHostAdminResult["status"], diagnostic: Diagnostic): RemoteHostAdminResult => ({ ...binding, status, diagnostic });
    const unknown = (diagnostic: Diagnostic) => fallback(input.action === "inspect" ? "unavailable" : "outcome_unknown", diagnostic);
    if ((this.deps.platform ?? process.platform) !== "linux") return fallback("unavailable", "linux_only");
    if (signal?.aborted) return fallback("unavailable", "cancelled_before_dispatch");
    try {
      const run = this.deps.run ?? ((request: RemoteHostAdminInput, abort?: AbortSignal) =>
        requestTrustedUnixSocket(SOCKET, JSON.stringify(request), abort));
      const response = await run(input, signal);
      let value: unknown;
      try { value = JSON.parse(response); } catch { return unknown("invalid_receipt"); }
      const parsed = remoteHostAdminResultSchema.safeParse(value);
      if (!parsed.success || !validReceipt(input, parsed.data)) return unknown("invalid_receipt");
      if (parsed.data.status === "unavailable" || parsed.data.status === "outcome_unknown") {
        return { ...parsed.data, diagnostic: "broker_reported" };
      }
      return parsed.data;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const diagnostic = error instanceof ProtectedSocketError ? error.diagnostic :
        code === "ENOENT" ? "socket_missing" : code === "EACCES" ? "socket_access_denied" : "transport_unknown";
      if (diagnostic === "socket_missing") return fallback("enrollment_required", diagnostic);
      if (diagnostic === "socket_untrusted" || diagnostic === "socket_access_denied") return fallback("blocked", diagnostic);
      if (diagnostic === "socket_unreachable" || diagnostic === "cancelled_before_dispatch") return fallback("unavailable", diagnostic);
      if (code === "ISSUER_NOT_ENROLLED") return fallback("enrollment_required", diagnostic);
      return unknown(diagnostic);
    }
  }
}
