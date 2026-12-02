import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";

const MAX_OUTPUT = 4096;

/** Fixed local diagnostics; retain legacy codes for other administrative callers. */
export class ProtectedSocketError extends Error {
  constructor(message: string, readonly diagnostic: "socket_untrusted" | "socket_missing" |
    "socket_access_denied" | "socket_unreachable" | "socket_timeout" | "connection_lost" |
    "response_too_large" | "cancelled_before_dispatch" | "cancelled" | "transport_unknown",
    readonly code?: string) { super(message); }
}

/** Internal only. Callers supply a compile-time fixed /run socket, not public input. */
export async function assertTrustedUnixSocket(path: string): Promise<void> {
  // The agent can be in a user namespace where host root is unmapped. Trust
  // the fixed protected /run directory, not a caller-provided socket path or
  // a hard-coded unmapped UID. Enrollment verifies host-root ownership.
  const [root, dir, socket] = await Promise.all([lstat("/"), lstat("/run"), lstat(path)]);
  if (!root.isDirectory() || !dir.isDirectory() || !socket.isSocket() ||
      root.uid === process.getuid?.() || dir.uid !== root.uid || socket.uid !== root.uid ||
      (root.mode & 0o022) !== 0 || (dir.mode & 0o022) !== 0 ||
      (socket.mode & 0o777) !== 0o660 || !process.getgroups?.().includes(socket.gid)) {
    throw new ProtectedSocketError("Untrusted administrative socket.", "socket_untrusted", "EACCES");
  }
}

export async function requestTrustedUnixSocket(path: string, payload: string, signal?: AbortSignal): Promise<string> {
  await assertTrustedUnixSocket(path);
  return requestProtectedUnixSocket(path, payload, signal);
}

/** Internal transport; public input never supplies the endpoint. */
export function requestProtectedUnixSocket(path: string, payload: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(new ProtectedSocketError("Operation cancelled.", "cancelled_before_dispatch"));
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
    const onAbort = () => finish(new ProtectedSocketError("Operation cancelled.", "cancelled"));
    const timer = setTimeout(() => finish(new ProtectedSocketError("Protected administrative socket timed out.", "socket_timeout")), 45_000);
    timer.unref?.();
    socket.on("connect", () => {
      if (settled) return;
      connected = true;
      socket.end(payload);
    });
    socket.on("data", (chunk: Buffer) => {
      if (output.length + chunk.length > MAX_OUTPUT) {
        finish(new ProtectedSocketError("Administrative response exceeded bound.", "response_too_large"));
        return;
      }
      output = Buffer.concat([output, chunk]);
    });
    socket.on("end", () => finish());
    socket.on("error", (error: NodeJS.ErrnoException) => {
      const diagnostic = connected ? "connection_lost" : error.code === "ENOENT" ? "socket_missing" :
        error.code === "EACCES" ? "socket_access_denied" : error.code === "ECONNREFUSED" ?
        "socket_unreachable" : "transport_unknown";
      finish(new ProtectedSocketError("Protected administrative connection failed.", diagnostic,
        !connected && ["ENOENT", "EACCES", "ECONNREFUSED"].includes(error.code ?? "")
          ? "ISSUER_NOT_ENROLLED" : "EXECUTION_OUTCOME_UNKNOWN"));
    });
    socket.on("close", () => finish(new ProtectedSocketError("Protected administrative connection closed.",
      connected ? "connection_lost" : "transport_unknown")));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}
