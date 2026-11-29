import { requestTrustedUnixSocket } from "./protected-unix-socket.js";
import { remoteHostAdminInputSchema, remoteHostAdminResultSchema, type RemoteHostAdminInput,
  type RemoteHostAdminResult } from "@vs-code-gpt/shared";

const SOCKET = "/run/mcp-v3-remote-host-admin.sock";
type Runner = (input: RemoteHostAdminInput, signal?: AbortSignal) => Promise<string>;

function validReceipt(input: RemoteHostAdminInput, result: RemoteHostAdminResult): boolean {
  if (result.workspaceId !== input.workspaceId || result.target !== input.target ||
      result.operation !== input.operation || result.operationId !== input.operationId) return false;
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

/** Separate enrolled host transport; never falls back to OCI or a shell. */
export class RemoteHostAdminService {
  constructor(private readonly deps: { platform?: NodeJS.Platform; run?: Runner } = {}) {}

  async execute(raw: RemoteHostAdminInput, signal?: AbortSignal): Promise<RemoteHostAdminResult> {
    const input = remoteHostAdminInputSchema.parse(raw);
    const { action: _action, ...binding } = input;
    const fallback = (status: RemoteHostAdminResult["status"]): RemoteHostAdminResult => ({ ...binding, status });
    const unknown = () => fallback(input.action === "inspect" ? "unavailable" : "outcome_unknown");
    if ((this.deps.platform ?? process.platform) !== "linux" || signal?.aborted) return fallback("unavailable");
    try {
      const run = this.deps.run ?? ((request: RemoteHostAdminInput, abort?: AbortSignal) =>
        requestTrustedUnixSocket(SOCKET, JSON.stringify(request), abort));
      const parsed = remoteHostAdminResultSchema.safeParse(JSON.parse(await run(input, signal)));
      return parsed.success && validReceipt(input, parsed.data) ? parsed.data : unknown();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (["ENOENT", "EACCES", "ISSUER_NOT_ENROLLED"].includes(code ?? "")) return fallback("enrollment_required");
      return unknown();
    }
  }
}
