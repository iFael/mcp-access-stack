import {
  BROWSER_ONLY_VIEWER_FRAME_BYTES, BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES, BROWSER_ONLY_VIEWER_WIRE_MAX_MS,
  BROWSER_ONLY_VIEWER_WIRE_MEDIA, BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER,
} from "./browser-only-viewer-wire-protocol.js";

type Release = (emit: () => boolean) => Promise<boolean>;
type Demand = { finish(): void };
type Member = {
  id: string; signal: AbortSignal; release: Release; onAbort(): void;
  controller?: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
  demand?: Demand;
};
const MAX_WATCHERS = 2;

function validRecord(value: unknown): value is Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength < BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES + 4 ||
      value.byteLength > BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES + BROWSER_ONLY_VIEWER_FRAME_BYTES) return false;
  const bytes = new DataView(value.buffer, value.byteOffset, value.byteLength).getUint32(0);
  return bytes === value.byteLength - BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES &&
    value[BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES] === 0xff &&
    value[BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES + 1] === 0xd8 &&
    value.at(-2) === 0xff && value.at(-1) === 0xd9;
}

/** At most two separately admitted sessions can watch the same capture.
 * Nothing is cached or queued for an idle consumer. Each consumer must
 * recheck its own authorization and synchronously emit in that turn. */
export function createBrowserOnlyWatchFanout(response: Response, lifetime: AbortSignal, ended?: () => void) {
  const ttl = response.headers.get(BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER);
  if (response.status !== 200 || !response.body || lifetime.aborted ||
      response.headers.get("content-type") !== BROWSER_ONLY_VIEWER_WIRE_MEDIA || !ttl || !/^[1-9]\d{0,3}$/u.test(ttl) ||
      Number(ttl) > BROWSER_ONLY_VIEWER_WIRE_MAX_MS) return null;
  const bound = Date.now() + Number(ttl);
  const reader = response.body.getReader();
  const members = new Map<string, Member>();
  let stopped = false, pumping = false;
  const timer = setTimeout(stop, Number(ttl));
  function detach(member: Member, close: boolean) {
    if (members.get(member.id) !== member) return;
    members.delete(member.id);
    member.signal.removeEventListener("abort", member.onAbort);
    member.demand?.finish();
    delete member.demand;
    if (close) {
      try { member.controller?.close(); } catch { /* Already ended. */ }
    }
    delete member.controller;
    if (!members.size) stop();
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    lifetime.removeEventListener("abort", stop);
    for (const member of members.values()) detach(member, true);
    ended?.();
    void reader.cancel().catch(() => {}).finally(() => {
      try { reader.releaseLock(); } catch { /* Do not hold a terminal stream. */ }
    });
  }
  function live() { return !stopped && !lifetime.aborted && Date.now() < bound; }
  function schedule() {
    if (pumping || !live() || ![...members.values()].some(member => !!member.demand)) return;
    pumping = true;
    void (async () => {
      const next = await reader.read();
      if (!live() || next.done || !validRecord(next.value)) { stop(); return; }
      const record = next.value;
      for (const member of members.values()) {
        const demand = member.demand;
        if (!demand) continue; // Never buffer for a reader without active demand.
        let sent = false;
        try {
          const authorized = await member.release(() => {
            if (sent || !live() || member.signal.aborted || members.get(member.id) !== member ||
                member.demand !== demand || !member.controller) return false;
            member.controller.enqueue(Uint8Array.from(record));
            sent = true;
            return true;
          });
          if (!authorized || !sent) { detach(member, true); continue; }
          if (member.demand === demand) delete member.demand;
          demand.finish();
        } catch { detach(member, true); }
      }
    })().catch(stop).finally(() => { pumping = false; schedule(); });
  }
  lifetime.addEventListener("abort", stop, { once: true });
  if (lifetime.aborted) stop();
  return {
    attach(id: string, signal: AbortSignal, release: Release): Response | null {
      if (!live() || signal.aborted || typeof id !== "string" || id.length < 1 || id.length > 128 ||
          members.has(id) || members.size >= MAX_WATCHERS) return null;
      const remaining = bound - Date.now();
      if (remaining <= 0) return null;
      const member: Member = { id, signal, release, onAbort: () => detach(member, true) };
      members.set(id, member);
      const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(controller) {
          member.controller = controller;
          signal.addEventListener("abort", member.onAbort, { once: true });
          if (!live() || signal.aborted) detach(member, true);
        },
        pull() {
          if (!live() || signal.aborted) { detach(member, true); return; }
          return new Promise<void>(finish => { member.demand = { finish }; schedule(); });
        },
        cancel() { detach(member, false); },
      }, { highWaterMark: 0 });
      return new Response(body, { headers: {
        "content-type": BROWSER_ONLY_VIEWER_WIRE_MEDIA, [BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER]: String(remaining),
        "cache-control": "no-store, no-transform", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
      } });
    },
    stop,
  } as const;
}
