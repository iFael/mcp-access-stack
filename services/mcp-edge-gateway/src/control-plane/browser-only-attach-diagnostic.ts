type AttachPhase = "credential" | "gate" | "forward" | "proof-read" | "signature" |
  "reservation" | "binding" | "lane" | "socket";

export type BrowserOnlyAttachDiagnostic = Readonly<{
  progress: Readonly<{ last?: AttachPhase }>;
  mark(phase: AttachPhase): void;
  finish(): void;
}>;

const SLOW_UPGRADE_MS = 1_000;

/** A verified upgrade can publish one pending sample and one outcome. The
 * pending sample does not require the forwarded request to settle or abort. */
export function createBrowserOnlyAttachDiagnostic(
  surface: "worker" | "durable-object", signal: AbortSignal,
  now = () => performance.now(), emit = (message: string) => console.info(message),
): BrowserOnlyAttachDiagnostic {
  const start = now();
  const stages = new Map<AttachPhase, number>();
  // The owner request can outlive this upgrade. Share a phase only, never
  // the request, proof, abort reason, timer or log emitter.
  const progress: { last?: AttachPhase } = {};
  let finished = false;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = () => Math.max(0, now() - start);
  const bucket = (ms: number) => Math.min(40, Math.floor(ms / 250));
  const publish = (kind: "pending" | "outcome", total: number) => {
    const timing = { elapsed250ms: bucket(total), stages250ms: Object.fromEntries(stages) };
    try {
      emit(kind === "pending"
        ? "VM2_ATTACH_PENDING " + JSON.stringify({ surface, ...timing })
        : "VM2_ATTACH_DIAGNOSTIC " + JSON.stringify({ surface, canceled: signal.aborted, ...timing }));
    } catch { /* Observability does not own the upgrade. */ }
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(pendingTimer);
    signal.removeEventListener("abort", finish);
    if (!stages.has("credential")) return;
    const total = elapsed();
    if (signal.aborted || total >= SLOW_UPGRADE_MS) publish("outcome", total);
  };
  signal.addEventListener("abort", finish, { once: true });
  return {
    progress,
    finish,
    mark(phase) {
      if (finished || signal.aborted || stages.has(phase)) return;
      stages.set(phase, bucket(elapsed()));
      progress.last = phase;
      if (phase === "credential") {
        pendingTimer = setTimeout(() => {
          if (!finished && !signal.aborted) publish("pending", elapsed());
        }, Math.max(0, SLOW_UPGRADE_MS - elapsed()));
      }
    },
  };
}
