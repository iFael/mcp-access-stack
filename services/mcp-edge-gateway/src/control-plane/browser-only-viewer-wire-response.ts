import {
  BROWSER_ONLY_VIEWER_FRAME_BYTES, BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES, BROWSER_ONLY_VIEWER_WIRE_MAX_MS,
  BROWSER_ONLY_VIEWER_WIRE_MEDIA, BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER,
} from "./browser-only-viewer-wire-protocol.js";

type WireResponsePorts = Readonly<{
  signal: AbortSignal;
  deadline: number;
  stop(): void;
  // The lane rechecks the exact currently claimed grant and emits synchronously
  // in that final server-side turn. This response does not grant access itself.
  releaseFirst(emit: (jpeg: Uint8Array) => boolean): Promise<boolean>;
  releaseNext?(emit: (jpeg: Uint8Array) => boolean): Promise<boolean>;
}>;

// HWM0 and one pull at a time bound the application queue. The cadence is
// a floor even when the next downstream read is already waiting.
const MIN_CONTINUOUS_FRAME_DELAY_MS = 125;

function cadence(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve(!signal.aborted);
    }, MIN_CONTINUOUS_FRAME_DELAY_MS);
    function cancel() { clearTimeout(timer); resolve(false); }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

/** First-frame or explicitly continuous records on one credited B stream. */
export function createBrowserOnlyViewerWireResponse(ports: WireResponsePorts): Response {
  const { signal, deadline, stop, releaseFirst, releaseNext } = ports;
  const ttl = Math.min(BROWSER_ONLY_VIEWER_WIRE_MAX_MS, deadline - Date.now());
  if (signal.aborted || !Number.isSafeInteger(ttl) || ttl <= 0) {
    stop();
    return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
  }
  let controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | undefined;
  let wake: (() => void) | undefined;
  let terminated = false;
  let sent = false;
  // No retained image here after enqueue: only the terminal-state observer.
  function finish(close: boolean): void {
    if (terminated) return;
    terminated = true;
    signal.removeEventListener("abort", onAbort);
    wake?.();
    wake = undefined;
    if (close) controller?.close();
    controller = undefined;
    stop();
  }
  function onAbort() { finish(true); }

  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(stream) {
      controller = stream;
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    },
    async pull(stream) {
      if (terminated) return;
      const release = sent ? releaseNext : releaseFirst;
      if (!release) return new Promise<void>(resolve => { wake = resolve; });
      try {
        if (sent && !await cadence(signal)) { finish(true); return; }
        if (terminated || signal.aborted || Date.now() >= deadline) { finish(true); return; }
        let recordSent = false;
        const emitted = await release(jpeg => {
          if (recordSent || terminated || signal.aborted || Date.now() >= deadline ||
              jpeg.byteLength < 4 || jpeg.byteLength > BROWSER_ONLY_VIEWER_FRAME_BYTES) return false;
          const record = new Uint8Array(BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES + jpeg.byteLength);
          new DataView(record.buffer).setUint32(0, jpeg.byteLength);
          record.set(jpeg, BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES);
          sent = true;
          recordSent = true;
          stream.enqueue(record);
          return true;
        });
        if (!emitted || !recordSent) finish(true);
      } catch { finish(true); }
    },
    cancel() { finish(false); },
  }, { highWaterMark: 0 });
  return new Response(body, {
    headers: {
      "content-type": BROWSER_ONLY_VIEWER_WIRE_MEDIA,
      [BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER]: String(ttl),
      "cache-control": "no-store, no-transform",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}
