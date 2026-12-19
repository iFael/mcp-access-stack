import { expect, it, jest } from "@jest/globals";
import { decodeBrowserOnlyJpeg, MAX_BROWSER_ONLY_JPEG_BYTES, readBrowserOnlyFrameWire } from
  "../../../packages/mcp-core/src/browser-only-frame-wire.js";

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

it("requires bounded canonical B frame envelopes and JPEG payloads", () => {
  const grantId = "a2222222-2222-4222-8222-222222222222", requestId = "a3333333-3333-4333-8333-333333333333";
  const reply = { type: "reply", version: 1, requestId, grantId, jpeg: "/9j/2Q==" };
  expect(readBrowserOnlyFrameWire(JSON.stringify(reply))).toEqual(reply);
  expect(decodeBrowserOnlyJpeg(reply.jpeg)).toEqual(jpeg);
  expect(readBrowserOnlyFrameWire(JSON.stringify({ ...reply, version: 2 }))).toBeNull();
  expect(readBrowserOnlyFrameWire(JSON.stringify({ ...reply, taskId: "other-task" }))).toBeNull();
  expect(readBrowserOnlyFrameWire(JSON.stringify({ ...reply, requestId: grantId.toUpperCase() }))).toBeNull();
  expect(readBrowserOnlyFrameWire(JSON.stringify(reply).replace('"version":1', '"version":1,"version":1'))).toBeNull();
  expect(readBrowserOnlyFrameWire(JSON.stringify({ ...reply, jpeg: "A".repeat(MAX_BROWSER_ONLY_JPEG_BYTES * 2) }))).toBeNull();
  expect(decodeBrowserOnlyJpeg("/9j/2R==")).toBeNull(); // Noncanonical padding bits.
  expect(decodeBrowserOnlyJpeg("QUJDRA==")).toBeNull(); // Not JPEG.
});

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

  // Only the explicit B-only fence can trigger one retry on the same URL.
  for (const [status, delay, expectedCalls, admitRetry] of [
    [404, "1", 1, false], [409, "5001", 1, false], [409, "1", 2, false], [409, "1", 2, true],
  ] as const) {
    const lifecycle = new AbortController();
    let requests = 0;
    const waiting = viewer(async () => {
      if (++requests === 2 && admitRetry) return createBrowserOnlyViewerWireResponse({
        signal: lifecycle.signal, stop: () => {}, deadline: Date.now() + 1_000,
        releaseFirst: async emit => emit(jpeg),
      });
      return new Response(null, { status, headers: { "x-mcp-browser-view-retry-ms": delay } });
    });
    const fetchFrameResponse = jest.fn(async (target: string) => {
      const reply = await waiting.handler.handle(new Request(target, { headers }));
      Object.defineProperty(reply, "url", { value: target });
      return reply;
    });
    const decodeJpeg = jest.fn(async () => ({ close() {} }));
    const client = createBrowserOnlyViewerWireClient({
      binding, expectedOrigin: origin, revoked: lifecycle.signal, automaticRetry: true, fetchFrameResponse,
      decodeJpeg, paint: () => true, clear() {},
    });
    try {
      expect(await client.paintFirstFrame()).toBe(admitRetry);
      expect(fetchFrameResponse).toHaveBeenCalledTimes(expectedCalls);
      expect(fetchFrameResponse.mock.calls.every(([target]) => target === url)).toBe(true);
      expect(decodeJpeg).toHaveBeenCalledTimes(admitRetry ? 1 : 0);
      expect(waiting.legacy).not.toHaveBeenCalled();
    } finally { lifecycle.abort(); }
  }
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


it("continues bounded records on one response and rejects a late record after EOF", async () => {
  jest.useFakeTimers();
  const ownerEnd = new AbortController();
  const browserEnd = new AbortController();
  const thirdCaptured = Promise.withResolvers<void>();
  const releaseThird = Promise.withResolvers<void>();
  const late = Promise.withResolvers<boolean>();
  const cleared = Promise.withResolvers<void>();
  const twoPainted = Promise.withResolvers<void>();
  const jpegN = (n: number) => Uint8Array.of(255, 216, n, 255, 217);
  let fetched = 0;
  let produced = 1;
  const paint = jest.fn((frame: { value: number }) => {
    if (frame.value === 2) twoPainted.resolve();
    return true as const;
  });
  const client = createBrowserOnlyViewerWireClient({
    binding, expectedOrigin: origin, revoked: browserEnd.signal, continuous: true,
    decodeJpeg: async (bytes: Uint8Array) => ({ value: bytes[2]!, close() {} }),
    paint, clear: cleared.resolve,
    fetchFrameResponse: async () => {
      fetched++;
      const upstream = createBrowserOnlyViewerWireResponse({
        signal: ownerEnd.signal, stop: () => ownerEnd.abort(), deadline: Date.now() + 4_000,
        releaseFirst: async emit => emit(jpegN(1)),
        releaseNext: async emit => {
          const sequence = ++produced;
          if (sequence !== 3) return emit(jpegN(sequence));
          thirdCaptured.resolve();
          await releaseThird.promise;
          const sent = emit(jpegN(sequence));
          late.resolve(sent);
          return sent;
        },
      });
      // Split the prefix and payload separately, regardless of wire record layout.
      const chunks = upstream.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array<ArrayBuffer>>({
        transform(value, sink) {
          sink.enqueue(Uint8Array.from(value.subarray(0, 2)));
          sink.enqueue(Uint8Array.from(value.subarray(2, 5)));
          sink.enqueue(Uint8Array.from(value.subarray(5)));
        },
      }));
      const response = new Response(chunks, { headers: upstream.headers });
      Object.defineProperty(response, "url", { value: url });
      return response;
    },
  });
  try {
    await expect(client.paintFirstFrame()).resolves.toBe(true);
    expect(paint.mock.calls.map(([image]) => image.value)).toEqual([1]);
    await jest.advanceTimersByTimeAsync(99);
    expect(produced).toBe(1);
    await jest.advanceTimersByTimeAsync(51);
    await twoPainted.promise;
    await jest.advanceTimersByTimeAsync(150);
    await thirdCaptured.promise;
    ownerEnd.abort();
    await cleared.promise;
    releaseThird.resolve();
    await expect(late.promise).resolves.toBe(false);
    expect(paint.mock.calls.map(([image]) => image.value)).toEqual([1, 2]);
    expect(fetched).toBe(1);
    expect(produced).toBe(3);
    expect(browserEnd.signal.aborted).toBe(false);
  } finally { releaseThird.resolve(); ownerEnd.abort(); browserEnd.abort(); jest.useRealTimers(); }
});
