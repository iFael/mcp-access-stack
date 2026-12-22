export type EdgeBrowserOnlyOpenInput = Readonly<{
  browserMode: "browser-only"; siteId: string; operationId: string;
}>;

export function readBrowserOnlyOpen(value: unknown): EdgeBrowserOnlyOpenInput | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const { siteId, operationId, browserMode } = value as Record<string, unknown>;
  if (browserMode !== "browser-only" || Object.keys(value).length !== 3 ||
      !["browserMode", "siteId", "operationId"].every(key => Object.hasOwn(value, key)) ||
      typeof siteId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}(?![\s\S])/u.test(siteId) ||
      typeof operationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u.test(operationId)) return null;
  return Object.freeze({ browserMode, siteId, operationId });
}

// An opt-in MCP Streamable HTTP response. Heartbeats contain no receipt,
// host state, capability or predictable resume identifier.
export type Vm2OpenSseWire<T> = Readonly<{
  signal: AbortSignal;
  waitForDemand(expiresAtMs: number): Promise<boolean>;
  emit(value: T, stillLive: () => boolean): boolean;
}>;

export function acceptsVm2OpenSse(request: Request): boolean {
  return (request.headers.get("accept") ?? "").split(",").some(item => {
    const [type, ...parameters] = item.trim().toLowerCase().split(";");
    if (type?.trim() !== "text/event-stream") return false;
    const quality = parameters.map(part => part.trim()).find(part => part.startsWith("q="));
    return quality === undefined || /^(?:0\.(?:[1-9]\d{0,2}|0[1-9]\d?|00[1-9])|1(?:\.0{0,3})?)$/u.test(quality.slice(2));
  });
}

export function vm2OpenEventStream<T>(requestSignal: AbortSignal, id: string | number | null,
  run: (wire: Vm2OpenSseWire<T>) => Promise<void>, project: (value: T) => unknown,
  heartbeatMs = 5_000): Response {
  const closed = new AbortController(), signal = AbortSignal.any([requestSignal, closed.signal]);
  const encoder = new TextEncoder(), beat = encoder.encode(": waiting\n\n");
  let begin = false, done = false, finished = false, wantsFinal = false;
  let demand: (() => void) | undefined, waiter: ((allowed: boolean) => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined, finalTimer: ReturnType<typeof setTimeout> | undefined;
  let finalDeadline = 0;
  let controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | undefined;
  function stopTimer() { if (timer !== undefined) clearTimeout(timer); timer = undefined; }
  function stopFinalTimer() { if (finalTimer !== undefined) clearTimeout(finalTimer); finalTimer = undefined; }
  function settleFinal(allowed: boolean) {
    stopFinalTimer();
    const pending = waiter;
    waiter = undefined;
    pending?.(allowed && !signal.aborted && Date.now() < finalDeadline);
  }
  function settlePull() { const ready = demand; demand = undefined; ready?.(); }
  function emitData(value: unknown, guard: () => boolean): boolean {
    if (!demand || done || signal.aborted || !controller) return false;
    const bytes = encoder.encode("data: " + JSON.stringify(value) + "\n\n");
    if (signal.aborted || !guard()) return false;
    done = true;
    stopTimer();
    settleFinal(false);
    controller.enqueue(bytes);
    controller.close();
    settlePull();
    signal.removeEventListener("abort", abort);
    return true;
  }
  function abort() {
    if (done) return;
    done = true;
    if (!closed.signal.aborted) controller?.close();
    stopTimer();
    settleFinal(false);
    settlePull();
  }
  function unavailable() {
    emitData({ jsonrpc: "2.0", id, error: { code: -32001, message: "Dedicated browser site opening unavailable",
      data: { code: "BROWSER_ONLY_SITE_OPEN_UNAVAILABLE" } } }, () => true);
  }
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(c) {
      if (done || signal.aborted) { c.close(); return; }
      controller = c;
      return new Promise<void>(resolve => {
        demand = resolve;
        if (finished) { unavailable(); return; }
        if (waiter) settleFinal(true);
        if (!begin) {
          begin = true;
          signal.addEventListener("abort", abort, { once: true });
          void Promise.resolve().then(() => run({
            signal,
            waitForDemand(expiresAtMs) {
              const waitMs = expiresAtMs - Date.now();
              if (wantsFinal || done || finished || signal.aborted || !Number.isSafeInteger(expiresAtMs) ||
                  waitMs <= 0 || waitMs > 2_147_483_647) return Promise.resolve(false);
              wantsFinal = true;
              finalDeadline = expiresAtMs;
              stopTimer();
              if (demand) return Promise.resolve(true);
              return new Promise<boolean>(resolve => {
                waiter = resolve;
                finalTimer = setTimeout(() => settleFinal(false), waitMs);
              });
            },
            emit(value, stillLive) {
              if (!wantsFinal || !demand || done || Date.now() >= finalDeadline) return false;
              return emitData({ jsonrpc: "2.0", id, result: project(value) },
                () => Date.now() < finalDeadline && stillLive());
            },
          })).catch(() => undefined).finally(() => {
            finished = true;
            stopTimer();
            settleFinal(false);
            if (!done && !signal.aborted && demand) unavailable();
          });
        }
        if (!wantsFinal) {
          timer = setTimeout(() => {
            if (signal.aborted || done || !demand) return;
            c.enqueue(beat);
            settlePull();
          }, heartbeatMs);
        }
      });
    },
    cancel() { closed.abort(); },
  }, { highWaterMark: 0 });
  return new Response(body, { headers: {
    "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store",
  } });
}
