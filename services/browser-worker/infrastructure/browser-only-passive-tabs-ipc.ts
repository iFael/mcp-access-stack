import type { Socket } from "node:net";
import { performance } from "node:perf_hooks";

const REQUEST = Buffer.from("list-tabs-v1\n", "ascii");
const MAX_REPLY_BYTES = 16_384;
const MAX_READ_MS = 1_000;

type PassiveTabReadOptions = Readonly<{
  read: (signal: AbortSignal) => readonly string[] | null;
  revoked: AbortSignal;
  now?: () => number;
  timeoutMs?: number;
}>;

/** Serve one consultative request on an already accepted local socket. The
 * trusted caller must own the listener and supply a bound Worker capability;
 * this helper creates no listener and does not establish peer OS authority. */
export function serveBrowserOnlyPassiveTabs(
  peer: Socket,
  { read, revoked, now = () => performance.now(), timeoutMs = MAX_READ_MS }: PassiveTabReadOptions,
): void {
  const started = now();
  if (process.platform !== "linux" || peer.pending || peer.destroyed || !peer.allowHalfOpen ||
      peer.localAddress !== undefined || peer.remoteAddress !== undefined || revoked.aborted ||
      !Number.isFinite(started) || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_READ_MS) {
    peer.destroy();
    return;
  }

  const operation = new AbortController();
  const deadline = started + timeoutMs;
  let observed = started;
  let received = 0;

  function active(): boolean {
    if (operation.signal.aborted || revoked.aborted || peer.destroyed || peer.writableEnded) return false;
    const current = now();
    if (!(current >= observed && current < deadline)) return false;
    observed = current;
    return true;
  }

  function abort(): void {
    operation.abort();
    peer.destroy();
  }

  const timer = setTimeout(abort, timeoutMs);

  function onData(chunk: Buffer): void {
    if (!active() || !Buffer.isBuffer(chunk) || chunk.length > REQUEST.length - received ||
        !chunk.equals(REQUEST.subarray(received, received + chunk.length))) {
      abort();
      return;
    }
    received += chunk.length;
  }

  function onEnd(): void {
    try {
      // Wait for EOF before even consulting the registry, so an exact prefix
      // followed by a second request cannot run one of them.
      if (received !== REQUEST.length || !active()) return abort();
      const refs = read(operation.signal);
      if (!Array.isArray(refs) || refs.length > 100 || !active()) return abort();
      const clean = new Set<string>();
      for (const ref of refs) {
        if (typeof ref !== "string" || ref.length === 0 || ref.length > 128 ||
            /[^A-Za-z0-9_-]/u.test(ref) || clean.has(ref)) return abort();
        clean.add(ref);
      }
      const reply = JSON.stringify({ tabRefs: [...clean] });
      if (Buffer.byteLength(reply, "utf8") > MAX_REPLY_BYTES || !active()) return abort();
      peer.end(reply, "utf8");
    } catch {
      abort();
    }
  }

  peer.once("close", () => {
    clearTimeout(timer);
    revoked.removeEventListener("abort", abort);
    peer.off("error", abort);
    peer.off("end", onEnd);
    peer.off("data", onData);
    operation.abort();
  });
  peer.on("error", abort);
  peer.once("end", onEnd);
  revoked.addEventListener("abort", abort, { once: true });
  if (revoked.aborted) return abort();
  peer.on("data", onData);
}
