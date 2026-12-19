import { createBrowserOnlyViewerRenderer } from "./browser-only-viewer-renderer.js";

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

const MAX_FRAME_BYTES = 384 * 1024;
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
