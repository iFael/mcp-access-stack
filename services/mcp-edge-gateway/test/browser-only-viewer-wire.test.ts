import { expect, it, jest } from "@jest/globals";

import { BrowserLiveViewer, type BrowserLiveViewerDependencies } from "../src/control-plane/browser-live-viewer.js";
import { createBrowserOnlyViewerWireClient } from "../src/control-plane/browser-only-viewer-client.js";
import { BROWSER_ONLY_VIEWER_WIRE_MEDIA, BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER } from "../src/control-plane/browser-only-viewer-wire-protocol.js";
import { createBrowserOnlyViewerWireResponse } from "../src/control-plane/browser-only-viewer-wire-response.js";

const origin = "https://viewer.example.test";
const binding = {
  runtimeId: "rt_11111111-1111-4111-8111-111111111111",
  browserEpoch: "22222222-2222-4222-8222-222222222222",
  taskId: "task-b",
  tabId: "tab-b",
};
const url = origin + "/viewer/runtime/" + binding.runtimeId + "/" + binding.browserEpoch +
  "/task-b/tab-b/frame?afterSeq=0";
const jpeg = Uint8Array.of(255, 216, 255, 217);

function viewer(wire?: NonNullable<BrowserLiveViewerDependencies["browserOnlyWireFrame"]>) {
  const legacy = jest.fn(async () => new Response("legacy"));
  const handler = new BrowserLiveViewer({
    get: async () => undefined, put: async () => {}, delete: async () => false,
  }, {
    authenticate: async () => null, credentialVersion: async () => "",
    registerViewerDevice: async () => "", viewerDeviceAuthorized: async () => false,
    blockLegacyRuntime: async () => false, authorizeSource: async () => false, frame: legacy,
    ...(wire ? { browserOnlyWireFrame: wire } : {}),
  });
  return { handler, legacy };
}

it("defaults B wire off, and never uses the legacy frame function for a B wire request", async () => {
  const disabled = viewer();
  const headers = { accept: BROWSER_ONLY_VIEWER_WIRE_MEDIA, "sec-fetch-site": "same-origin" };
  expect((await disabled.handler.handle(new Request(url, { headers }))).status).toBe(404);
  const wire = jest.fn(async () => new Response(null, { status: 404 }));
  const enabled = viewer(wire);
  expect((await enabled.handler.handle(new Request(url, {
    headers: { ...headers, "sec-fetch-site": "cross-site" },
  }))).status).toBe(404);
  expect((await enabled.handler.handle(new Request(url + "&unexpected=1", { headers }))).status).toBe(404);
  expect(wire).not.toHaveBeenCalled();
  expect((await enabled.handler.handle(new Request(url, { headers }))).status).toBe(404);
  expect(wire).toHaveBeenCalledTimes(1);
  expect(enabled.legacy).not.toHaveBeenCalled();
  expect(disabled.legacy).not.toHaveBeenCalled();
});

it.each(["painted", "decode held"] as const)("observes server EOF after %s without a shared client signal", async (phase) => {
  const server = new AbortController();
  const browser = new AbortController();
  let entered!: () => void;
  const decoding = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let cleared!: () => void;
  const clearEvent = new Promise<void>(resolve => { cleared = resolve; });
  const frame = { close: jest.fn() };
  const decodeJpeg = jest.fn(async (_jpeg: Uint8Array, _signal: AbortSignal) => {
    entered();
    if (phase === "decode held") await held;
    return frame;
  });
  const paint = jest.fn(() => true as const);
  const f = viewer(async () => createBrowserOnlyViewerWireResponse({
    signal: server.signal, stop: () => server.abort(), deadline: Date.now() + 4_000,
    releaseFirst: async emit => emit(jpeg),
  }));
  const client = createBrowserOnlyViewerWireClient({
    binding, expectedOrigin: origin, revoked: browser.signal, decodeJpeg, paint, clear: cleared,
    fetchFrameResponse: async (target, options) => {
      const response = await f.handler.handle(new Request(target, {
        headers: { ...options.headers, "sec-fetch-site": "same-origin" },
      }));
      Object.defineProperty(response, "url", { value: target });
      return response;
    },
  });
  const painting = client.paintFirstFrame();
  try {
    if (phase === "painted") {
      await expect(painting).resolves.toBe(true);
      expect(paint).toHaveBeenCalledTimes(1);
    } else {
      await Promise.race([decoding, painting.then(() => { throw new Error("expected decode"); })]);
    }
    server.abort();
    await clearEvent;
    expect(browser.signal.aborted).toBe(false);
    release();
    await expect(painting).resolves.toBe(phase === "painted");
    expect(paint).toHaveBeenCalledTimes(phase === "painted" ? 1 : 0);
    expect(decodeJpeg).toHaveBeenCalledWith(jpeg, expect.any(AbortSignal));
    expect(frame.close).toHaveBeenCalledTimes(1);
    expect(f.legacy).not.toHaveBeenCalled();
  } finally { server.abort(); browser.abort(); release(); }
});

it.each(["read error", "local expiry"] as const)("clears a painted frame after %s", async terminal => {
  jest.useFakeTimers();
  const browser = new AbortController();
  try {
    let stream!: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        stream = controller;
        controller.enqueue(Uint8Array.of(0, 0, 0, 4, ...jpeg));
      },
    });
    const response = new Response(body, { headers: {
      "content-type": BROWSER_ONLY_VIEWER_WIRE_MEDIA,
      [BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER]: "1000",
    } });
    Object.defineProperty(response, "url", { value: url });
    const clear = jest.fn();
    const wire = createBrowserOnlyViewerWireClient({
      binding, expectedOrigin: origin, revoked: browser.signal,
      fetchFrameResponse: async () => response,
      decodeJpeg: async () => ({ close() {} }),
      paint: () => true as const, clear,
    });
    await expect(wire.paintFirstFrame()).resolves.toBe(true);
    expect(clear).not.toHaveBeenCalled();
    if (terminal === "read error") {
      stream.error(new Error("fixture stream interrupted"));
      await Promise.resolve();
    } else {
      await jest.advanceTimersByTimeAsync(1_000);
    }
    expect(clear).toHaveBeenCalledTimes(1);
  } finally { browser.abort(); jest.useRealTimers(); }
});
