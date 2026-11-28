import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { oracleAdminInputSchema, oracleAdminResultSchema, type OracleAdminInput,
  type OracleAdminResult } from "@vs-code-gpt/shared";

const SOCKET = "/run/mcp-v3-oracle-admin-issuer.sock";
const MAX_OUTPUT = 4096;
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
  // The agent can be in a user namespace where host root is unmapped. Trust
  // the fixed protected /run directory, not a caller-provided socket path or
  // a hard-coded unmapped UID. Enrollment verifies host-root ownership.
  const [root, dir, socket] = await Promise.all([lstat("/"), lstat("/run"), lstat(SOCKET)]);
  if (!root.isDirectory() || !dir.isDirectory() || !socket.isSocket() ||
      root.uid === process.getuid?.() || dir.uid !== root.uid || socket.uid !== root.uid ||
      (root.mode & 0o022) !== 0 || (dir.mode & 0o022) !== 0 ||
      (socket.mode & 0o777) !== 0o660 || !process.getgroups?.().includes(socket.gid)) {
    throw Object.assign(new Error("Untrusted Oracle administrative socket."), { code: "EACCES" });
  }
  return requestOracleAdminSocket(SOCKET, input, signal);
}

/** Internal transport; public input never supplies the endpoint. */
export function requestOracleAdminSocket(path: string, input: OracleAdminInput, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error("Operation cancelled."));
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path, allowHalfOpen: true });
    let connected = false, settled = false;
    let output: Buffer = Buffer.alloc(0);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      if (error) reject(error); else resolve(output.toString("utf8"));
    };
    const onAbort = () => finish(new Error("Operation cancelled."));
    const timer = setTimeout(() => finish(new Error("Oracle administrative socket timed out.")), 45_000);
    timer.unref?.();
    socket.on("connect", () => {
      connected = true;
      socket.end(JSON.stringify(input));
    });
    socket.on("data", (chunk: Buffer) => {
      if (output.length + chunk.length > MAX_OUTPUT) {
        finish(new Error("Oracle issuer response exceeded bound."));
        return;
      }
      output = Buffer.concat([output, chunk]);
    });
    socket.on("end", () => finish());
    socket.on("error", (error: NodeJS.ErrnoException) => finish(Object.assign(
      new Error("Oracle administrative connection failed."), {
        code: !connected && ["ENOENT", "EACCES", "ECONNREFUSED"].includes(error.code ?? "")
          ? "ISSUER_NOT_ENROLLED" : "EXECUTION_OUTCOME_UNKNOWN",
      })));
    socket.on("close", () => finish(new Error("Oracle administrative connection closed.")));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}
