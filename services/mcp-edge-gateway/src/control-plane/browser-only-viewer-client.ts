import { createBrowserOnlyViewerRenderer } from "./browser-only-viewer-renderer.js";
import {
  BROWSER_ONLY_VIEWER_FRAME_BYTES, BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES, BROWSER_ONLY_VIEWER_WIRE_MAX_MS,
  BROWSER_ONLY_VIEWER_WIRE_MEDIA, BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER,
} from "./browser-only-viewer-wire-protocol.js";

type BrowserOnlyBinding = Readonly<{
  runtimeId: string;
  browserEpoch: string;
  taskId: string;
  tabId: string;
}>;

type FrameFetchOptions = Readonly<{
  method: "GET";
  mode: "same-origin";
  credentials: "same-origin";
  redirect: "error";
  cache: "no-store";
  referrerPolicy: "no-referrer";
  signal: AbortSignal;
  headers?: Readonly<{ accept: typeof BROWSER_ONLY_VIEWER_WIRE_MEDIA }>;
}>;

type ClientPorts<Frame extends { close(): void }> = Readonly<{
  binding: BrowserOnlyBinding;
  expectedOrigin: string;
  revoked: AbortSignal;
  fetchFrameResponse(url: string, options: FrameFetchOptions): Promise<Response>;
  decodeJpeg(jpeg: Uint8Array, signal: AbortSignal): Promise<Frame>;
  paint(frame: Frame): true;
  clear(): void;
}>;

const MAX_FRAME_BYTES = BROWSER_ONLY_VIEWER_FRAME_BYTES;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const RUNTIME_ID = new RegExp(`^rt_${UUID}$`, "iu");
const BROWSER_EPOCH = new RegExp(`^${UUID}$`, "iu");
const VIEW_ID = /^[^\u0000-\u001f\u007f/\\?#&]{1,128}$/u;

function frameUrl(origin: string, binding: BrowserOnlyBinding): string | null {
  const { runtimeId, browserEpoch, taskId, tabId } = binding;
  const validViewId = (id: string) => VIEW_ID.test(id) && id !== "." && id !== "..";
  if (!RUNTIME_ID.test(runtimeId) || !BROWSER_EPOCH.test(browserEpoch) ||
      !validViewId(taskId) || !validViewId(tabId)) return null;
  try {
    const base = new URL(origin);
    if (base.protocol !== "https:" || base.origin !== origin) return null;
    const path = [runtimeId, browserEpoch, taskId, tabId].map(encodeURIComponent).join("/");
    return new URL(`/viewer/runtime/${path}/frame?afterSeq=0`, base).href;
  } catch { return null; }
}

async function readFrame(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const bytes = new Uint8Array(MAX_FRAME_BYTES);
    let size = 0;
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (signal.aborted) return null;
      if (chunk.done) {
        if (size < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 ||
            bytes[size - 2] !== 0xff || bytes[size - 1] !== 0xd9) return null;
        return bytes.subarray(0, size);
      }
      const length = chunk.value.byteLength;
      if (!length || length > MAX_FRAME_BYTES - size) {
        cancel();
        return null;
      }
      bytes.set(chunk.value, size);
      size += length;
    }
    cancel();
    return null;
  } catch {
    cancel();
    return null;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

/** Inert until a trusted B composition supplies an authorized binding,
 * its own canonical origin, a revocation signal and native fetch semantics.
 * This creates neither authorization nor a source of remote invalidation. */
export function createBrowserOnlyViewerClient<Frame extends { close(): void }>(
  ports: ClientPorts<Frame>,
) {
  const { binding, expectedOrigin, revoked, fetchFrameResponse, decodeJpeg, paint, clear } = ports;
  const requested = frameUrl(expectedOrigin, binding);
  return createBrowserOnlyViewerRenderer({
    revoked, decodeJpeg, paint, clear,
    async fetchFrame(signal) {
      if (!requested || signal.aborted) return null;
      const response = await fetchFrameResponse(requested, {
        method: "GET", mode: "same-origin", credentials: "same-origin", redirect: "error",
        cache: "no-store", referrerPolicy: "no-referrer", signal,
      });
      const body = response.body;
      if (!body) return null;
      if (signal.aborted || response.redirected || response.url !== requested ||
          response.status !== 200 || response.headers.get("content-type") !== "image/jpeg") {
        void body.cancel().catch(() => {});
        return null;
      }
      return readFrame(body, signal);
    },
  });
}

/** Reads one record independent of Fetch chunk boundaries. The current caller
 * requests only the first frame; it does not accept subsequent records yet. */
async function readWireFirstRecord(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  current: () => boolean,
): Promise<Uint8Array | null> {
  const prefix = new Uint8Array(BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES);
  let prefixBytes = 0;
  let jpeg: Uint8Array | undefined;
  let filled = 0;
  while (current()) {
    const next = await reader.read();
    if (!current() || next.done || next.value.byteLength === 0) return null;
    let offset = 0;
    if (!jpeg) {
      const count = Math.min(prefix.byteLength - prefixBytes, next.value.byteLength);
      prefix.set(next.value.subarray(0, count), prefixBytes);
      prefixBytes += count;
      if (prefixBytes < prefix.byteLength) continue;
      const size = new DataView(prefix.buffer).getUint32(0);
      if (size < 4 || size > MAX_FRAME_BYTES) return null;
      jpeg = new Uint8Array(size);
      offset = count;
    }
    const size = next.value.byteLength - offset;
    if (size > jpeg.byteLength - filled) return null;
    jpeg.set(next.value.subarray(offset), filled);
    filled += size;
    if (filled === jpeg.byteLength) {
      return jpeg[0] === 0xff && jpeg[1] === 0xd8 &&
        jpeg[filled - 2] === 0xff && jpeg[filled - 1] === 0xd9 ? jpeg : null;
    }
  }
  return null;
}

/** First-frame wire client. The revocation observed here comes from the
 * authenticated response, timeout, or local page lifecycle (never URL data). */
export function createBrowserOnlyViewerWireClient<Frame extends { close(): void }>(
  ports: ClientPorts<Frame>,
) {
  const { binding, expectedOrigin, revoked, fetchFrameResponse, decodeJpeg, paint, clear } = ports;
  const requested = frameUrl(expectedOrigin, binding);
  const terminal = new AbortController();
  const lifetime = AbortSignal.any([revoked, terminal.signal]);
  let start = 0;
  let deadline = 0;

  function invalidate() { terminal.abort(); }
  function current() {
    const now = performance.now();
    if (!lifetime.aborted && now >= start && now < deadline) return true;
    invalidate();
    return false;
  }

  return createBrowserOnlyViewerRenderer({
    revoked: lifetime,
    clear,
    decodeJpeg,
    paint(frame: Frame) {
      if (!current()) throw new Error("Browser view ended");
      return paint(frame);
    },
    async fetchFrame(signal) {
      if (!requested || signal.aborted) return null;
      start = performance.now();
      deadline = start + BROWSER_ONLY_VIEWER_WIRE_MAX_MS;
      let timeout = setTimeout(invalidate, BROWSER_ONLY_VIEWER_WIRE_MAX_MS);
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const dispose = () => {
        clearTimeout(timeout);
        if (reader) {
          void reader.cancel().catch(() => {});
          reader.releaseLock();
          reader = undefined;
        }
      };
      signal.addEventListener("abort", dispose, { once: true });

      const response = await fetchFrameResponse(requested, {
        method: "GET", mode: "same-origin", credentials: "same-origin", redirect: "error",
        cache: "no-store", referrerPolicy: "no-referrer", signal,
        headers: { accept: BROWSER_ONLY_VIEWER_WIRE_MEDIA },
      });
      const body = response.body;
      if (!body) return null;
      const ttl = response.headers.get(BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER);
      if (!current() || response.redirected || response.url !== requested || response.status !== 200 ||
          response.headers.get("content-type") !== BROWSER_ONLY_VIEWER_WIRE_MEDIA ||
          !ttl || !/^\d{1,5}$/u.test(ttl) || +ttl <= 0 || +ttl > BROWSER_ONLY_VIEWER_WIRE_MAX_MS) {
        void body.cancel().catch(() => {});
        return null;
      }
      // Count from before the request: a slow response never extends the grant.
      deadline = start + +ttl;
      if (!current()) {
        void body.cancel().catch(() => {});
        return null;
      }
      clearTimeout(timeout);
      timeout = setTimeout(invalidate, Math.max(0, deadline - performance.now()));
      const wire = body.getReader();
      reader = wire;
      const jpeg = await readWireFirstRecord(wire, current);
      if (!jpeg || !current()) return null;
      // Observe EOF/errors and reject extra bytes in this first-frame slice.
      // Start watching before the renderer can start asynchronous decoding.
      void wire.read().then(invalidate, invalidate);
      return jpeg;
    },
  });
}
