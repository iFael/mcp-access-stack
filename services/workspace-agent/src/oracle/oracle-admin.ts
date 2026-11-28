import { requestTrustedUnixSocket, requestProtectedUnixSocket } from "./protected-unix-socket.js";
import { oracleAdminInputSchema, oracleAdminResultSchema, type OracleAdminInput,
  type OracleAdminResult } from "@vs-code-gpt/shared";

const SOCKET = "/run/mcp-v3-oracle-admin-issuer.sock";
type Runner = (input: OracleAdminInput, signal?: AbortSignal) => Promise<string>;

export class OracleAdminService {
  constructor(private readonly deps: { platform?: NodeJS.Platform; run?: Runner } = {}) {}

  async execute(raw: OracleAdminInput, signal?: AbortSignal): Promise<OracleAdminResult> {
    const input = oracleAdminInputSchema.parse(raw);
    const { action: _action, ...binding } = input;
    const fallback = (status: OracleAdminResult["status"]): OracleAdminResult => ({ ...binding, status });
    if ((this.deps.platform ?? process.platform) !== "linux") return fallback("unavailable");
    if (signal?.aborted) return fallback("unavailable");
    try {
      const parsed = oracleAdminResultSchema.safeParse(JSON.parse(await (this.deps.run ?? runIssuer)(input, signal)));
      if (!parsed.success || Object.entries(binding).some(([key, value]) =>
        parsed.data[key as keyof typeof binding] !== value)) return fallback("outcome_unknown");
      const result = parsed.data;
      if (input.action === "inspect" ? !["issuer_read_ready", "permission_required", "unavailable", "busy", "outcome_unknown"].includes(result.status) || result.commandId !== undefined : result.status === "issuer_read_ready") {
        return fallback("outcome_unknown");
      }
      if ((["submitted", "running", "succeeded"].includes(result.status) && !result.commandId) ||
          (result.status === "succeeded" ? result.swapBytes !== 4294967296 : result.swapBytes !== undefined)) {
        return fallback("outcome_unknown");
      }
      return result;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code === "ENOENT" || code === "EACCES" || code === "ISSUER_NOT_ENROLLED") return fallback("permission_required");
      // A disconnect may occur after the issuer durably accepted a request.
      // Never retry a submit; query the same operationId.
      return fallback("outcome_unknown");
    }
  }
}

async function runIssuer(input: OracleAdminInput, signal?: AbortSignal): Promise<string> {
  return requestTrustedUnixSocket(SOCKET, JSON.stringify(input), signal);
}

/** Internal transport test entrypoint; public input never supplies the endpoint. */
export function requestOracleAdminSocket(path: string, input: OracleAdminInput, signal?: AbortSignal): Promise<string> {
  return requestProtectedUnixSocket(path, JSON.stringify(input), signal);
}
