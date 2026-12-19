import { createBrowserOnlyViewerRenderer } from "./browser-only-viewer-renderer.js";
import {
  BROWSER_ONLY_VIEWER_FRAME_BYTES, BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES, BROWSER_ONLY_VIEWER_WIRE_MAX_MS,
  BROWSER_ONLY_VIEWER_WIRE_MEDIA, BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER,
  BROWSER_ONLY_VIEWER_WIRE_RETRY_HEADER, readBrowserOnlyViewerRetryMs,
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

/** Arbitrary transport splits are valid, including two coalesced records.
 * Keep at most one record and one bounded unread tail; never queue frames. */
function wireRecordReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  current: () => boolean,
  continuous: boolean,
) {
  let carry: Uint8Array | undefined;
  return async (): Promise<Uint8Array | null> => {
    const prefix = new Uint8Array(BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES);
    let prefixBytes = 0;
    let jpeg: Uint8Array | undefined;
    let filled = 0;
    while (current()) {
      let bytes = carry;
      carry = undefined;
      if (!bytes) {
        const next = await reader.read();
        if (!current() || next.done || next.value.byteLength === 0) return null;
        bytes = next.value;
      }
      let offset = 0;
      if (!jpeg) {
        const count = Math.min(prefix.byteLength - prefixBytes, bytes.byteLength);
        prefix.set(bytes.subarray(0, count), prefixBytes);
        prefixBytes += count;
        if (prefixBytes < prefix.byteLength) continue;
        const size = new DataView(prefix.buffer).getUint32(0);
        if (size < 4 || size > MAX_FRAME_BYTES) return null;
        jpeg = new Uint8Array(size);
        offset = count;
      }
      const count = Math.min(bytes.byteLength - offset, jpeg.byteLength - filled);
      jpeg.set(bytes.subarray(offset, offset + count), filled);
      filled += count;
      if (filled === jpeg.byteLength) {
        const remaining = bytes.byteLength - offset - count;
        if (remaining) {
          if (!continuous || remaining > MAX_FRAME_BYTES + prefix.byteLength) return null;
          carry = Uint8Array.from(bytes.subarray(offset + count));
        }
        return jpeg[0] === 0xff && jpeg[1] === 0xd8 &&
          jpeg[filled - 2] === 0xff && jpeg[filled - 1] === 0xd9 ? jpeg : null;
      }
    }
    return null;
  };
}

function waitForAutomaticRetry(signal: AbortSignal, delayMs: number): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const timer = setTimeout(() => finish(true), delayMs);
    const abort = () => finish(false);
    function finish(continueOpening: boolean) {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve(continueOpening && !signal.aborted);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** One accepted wire response. An opted-in automatic B page can wait once
 * for an explicit fence; ordinary denials and stream EOF stay terminal. */
export function createBrowserOnlyViewerWireClient<Frame extends { close(): void }>(
  ports: ClientPorts<Frame> & Readonly<{ continuous?: true; automaticRetry?: true }>,
) {
  const { binding, expectedOrigin, revoked, fetchFrameResponse, decodeJpeg, paint, clear } = ports;
  const requested = frameUrl(expectedOrigin, binding);
  const continuous = ports.continuous === true;
  let openAttempted = false;
  let readRecord: (() => Promise<Uint8Array | null>) | undefined;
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

  const renderer = createBrowserOnlyViewerRenderer({
    ...(continuous ? { continuous: true } as const : {}),
    revoked: lifetime,
    clear,
    decodeJpeg,
    paint(frame: Frame) {
      if (!current()) throw new Error("Browser view ended");
      return paint(frame);
    },
    async fetchFrame(signal) {
      if (!requested || signal.aborted) return null;
      if (readRecord) return readRecord();
      if (openAttempted) return null;
      openAttempted = true;
      start = performance.now();
      deadline = start + BROWSER_ONLY_VIEWER_WIRE_MAX_MS;
      let timeout = setTimeout(invalidate, BROWSER_ONLY_VIEWER_WIRE_MAX_MS);
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const dispose = () => {
        clearTimeout(timeout);
        readRecord = undefined;
        if (reader) {
          void reader.cancel().catch(() => {});
          reader.releaseLock();
          reader = undefined;
        }
      };
      signal.addEventListener("abort", dispose, { once: true });

      const fetchWire = () => fetchFrameResponse(requested, {
        method: "GET", mode: "same-origin", credentials: "same-origin", redirect: "error",
        cache: "no-store", referrerPolicy: "no-referrer", signal,
        headers: { accept: BROWSER_ONLY_VIEWER_WIRE_MEDIA },
      });
      let response = await fetchWire();
      const retryMs = ports.automaticRetry === true && response.status === 409 &&
        !response.redirected && response.url === requested
        ? readBrowserOnlyViewerRetryMs(response.headers.get(BROWSER_ONLY_VIEWER_WIRE_RETRY_HEADER)) : null;
      if (retryMs !== null && current()) {
        void response.body?.cancel().catch(() => {});
        clearTimeout(timeout);
        if (!await waitForAutomaticRetry(signal, retryMs) || signal.aborted) return null;
        // No grant was opened on the first response. Count the ordinary
        // wire budget from the start of this single fresh request.
        start = performance.now();
        deadline = start + BROWSER_ONLY_VIEWER_WIRE_MAX_MS;
        timeout = setTimeout(invalidate, BROWSER_ONLY_VIEWER_WIRE_MAX_MS);
        response = await fetchWire();
      }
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
      readRecord = wireRecordReader(wire, current, continuous);
      if (continuous) {
        // EOF/error can arrive while decode yields. Revoke on observation even
        // when no subsequent frame is being painted yet.
        void wire.closed.then(invalidate, invalidate);
      }
      const jpeg = await readRecord();
      if (!jpeg || !current()) return null;
      if (!continuous) void wire.read().then(invalidate, invalidate);
      return jpeg;
    },
  });

  return Object.freeze({
    invalidate: renderer.invalidate,
    async paintFirstFrame() {
      const first = await renderer.paintFirstFrame();
      if (first && continuous) {
        void (async () => {
          while (current() && await renderer.paintNextFrame()) { /* No queue, no retry. */ }
        })();
      }
      return first;
    },
  });
}
