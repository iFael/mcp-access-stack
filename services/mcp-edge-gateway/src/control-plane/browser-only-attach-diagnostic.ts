type AttachPhase = "credential" | "gate" | "forward" | "proof-read" | "signature" |
  "reservation" | "binding" | "lane" | "socket";

export type BrowserOnlyAttachDiagnostic = Readonly<{
  mark(phase: AttachPhase): void;
  finish(): void;
}>;

/** Only a protected upgrade can produce one slow/canceled trace. Values are
 * fixed stages and capped 250 ms buckets, with no request or error data. */
export function createBrowserOnlyAttachDiagnostic(
  surface: "worker" | "durable-object", signal: AbortSignal,
  now = () => performance.now(), emit = (message: string) => console.info(message),
): BrowserOnlyAttachDiagnostic {
  const start = now();
  const stages = new Map<AttachPhase, number>();
  let finished = false;
  const elapsed = () => Math.max(0, now() - start);
  const bucket = (ms: number) => Math.min(40, Math.floor(ms / 250));
  const finish = () => {
    if (finished) return;
    finished = true;
    signal.removeEventListener("abort", finish);
    if (!stages.has("credential")) return;
    const total = elapsed();
    if (!signal.aborted && total < 1000) return;
    try {
      emit("VM2_ATTACH_DIAGNOSTIC " + JSON.stringify({ surface, canceled: signal.aborted,
        elapsed250ms: bucket(total), stages250ms: Object.fromEntries(stages) }));
    } catch { /* Observability does not own the upgrade. */ }
  };
  signal.addEventListener("abort", finish, { once: true });
  return {
    finish,
    mark(phase) {
      if (!finished && !signal.aborted && !stages.has(phase)) stages.set(phase, bucket(elapsed()));
    },
  };
}
