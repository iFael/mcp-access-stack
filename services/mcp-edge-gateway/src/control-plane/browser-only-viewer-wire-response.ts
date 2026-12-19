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
}>;

/** One record in this first-frame implementation. The wire record framing
 * does not depend on HTTP chunks, or on starting a new stream for each JPEG. */
export function createBrowserOnlyViewerWireResponse(ports: WireResponsePorts): Response {
  const { signal, deadline, stop, releaseFirst } = ports;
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
      if (sent) return new Promise<void>(resolve => { wake = resolve; });
      try {
        const emitted = await releaseFirst(jpeg => {
          if (sent || terminated || signal.aborted || Date.now() >= deadline ||
              jpeg.byteLength < 4 || jpeg.byteLength > BROWSER_ONLY_VIEWER_FRAME_BYTES) return false;
          const record = new Uint8Array(BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES + jpeg.byteLength);
          new DataView(record.buffer).setUint32(0, jpeg.byteLength);
          record.set(jpeg, BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES);
          sent = true;
          stream.enqueue(record);
          return true;
        });
        if (!emitted || !sent) finish(true);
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
