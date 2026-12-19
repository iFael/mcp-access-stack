import { expect, it, jest } from "@jest/globals";

import { createBrowserOnlyViewerClient } from "../src/control-plane/browser-only-viewer-client.js";

const origin = "https://viewer.example.test";
const binding = {
  runtimeId: "rt_11111111-1111-4111-8111-111111111111",
  browserEpoch: "22222222-2222-4222-8222-222222222222",
  taskId: "task 2",
  tabId: "auxiliary",
};
const url = origin + "/viewer/runtime/" + binding.runtimeId + "/" + binding.browserEpoch +
  "/task%202/auxiliary/frame?afterSeq=0";
const jpeg = Uint8Array.of(255, 216, 255, 217);

function asFetchResponse(
  body: ReadableStream<Uint8Array>,
  metadata: { url?: string; redirected?: boolean; status?: number; type?: string } = {},
): Response {
  const response = new Response(body, {
    status: metadata.status ?? 200,
    headers: { "content-type": metadata.type ?? "image/jpeg" },
  });
  Object.defineProperties(response, {
    url: { value: metadata.url ?? url },
    redirected: { value: metadata.redirected ?? false },
  });
  return response;
}

function chunks(
  parts: Uint8Array<ArrayBuffer>[],
  cancel = jest.fn(),
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      const part = parts.shift();
      if (part) controller.enqueue(part);
      else controller.close();
    },
    cancel() { cancel(); },
  }, { highWaterMark: 0 });
}

function fixture(response: Response, scope = binding, expectedOrigin = origin) {
  const revoked = new AbortController();
  const close = jest.fn();
  const decodeJpeg = jest.fn(async (_jpeg: Uint8Array, _signal: AbortSignal) => ({ close }));
  const paint = jest.fn(() => true as const);
  const clear = jest.fn();
  const fetchFrameResponse = jest.fn(async (_url: string, _init: unknown) => response);
  const client = createBrowserOnlyViewerClient({
    binding: scope, expectedOrigin, revoked: revoked.signal, fetchFrameResponse, decodeJpeg, paint, clear,
  });
  return { client, fetchFrameResponse, decodeJpeg, paint, revoked };
}

it("passes only the exact same-origin one-shot B response to the renderer", async () => {
  const test = fixture(asFetchResponse(chunks([jpeg.slice(0, 2), jpeg.slice(2)])));
  try {
    await expect(test.client.paintFirstFrame()).resolves.toBe(true);
    await expect(test.client.paintFirstFrame()).resolves.toBe(false);
    expect(test.fetchFrameResponse).toHaveBeenCalledTimes(1);
    expect(test.fetchFrameResponse).toHaveBeenCalledWith(url, {
      method: "GET", mode: "same-origin", credentials: "same-origin", redirect: "error",
      cache: "no-store", referrerPolicy: "no-referrer", signal: expect.any(AbortSignal),
    });
    expect(test.decodeJpeg).toHaveBeenCalledWith(jpeg, expect.any(AbortSignal));
    expect(test.paint).toHaveBeenCalledTimes(1);
  } finally { test.revoked.abort(); }
});

it("does not fetch an invalid target or decode redirected, foreign, or non-JPEG replies", async () => {
  const invalidTargets = [
    fixture(asFetchResponse(chunks([jpeg])), { ...binding, tabId: ".." }),
    fixture(asFetchResponse(chunks([jpeg])), binding, origin + "/unexpected"),
  ];
  for (const test of invalidTargets) {
    try {
      await expect(test.client.paintFirstFrame()).resolves.toBe(false);
      expect(test.fetchFrameResponse).not.toHaveBeenCalled();
      expect(test.paint).not.toHaveBeenCalled();
    } finally { test.revoked.abort(); }
  }

  for (const metadata of [
    { redirected: true },
    { url: url.replace(origin, "https://other.example.test") },
    { url: url.replace("/auxiliary/", "/other-tab/") },
    { status: 401 },
    { type: "application/json" },
  ]) {
    const cancel = jest.fn();
    const test = fixture(asFetchResponse(chunks([jpeg], cancel), metadata));
    try {
      await expect(test.client.paintFirstFrame()).resolves.toBe(false);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(test.decodeJpeg).not.toHaveBeenCalled();
      expect(test.paint).not.toHaveBeenCalled();
    } finally { test.revoked.abort(); }
  }
});

it("cancels an oversized chunked response without Content-Length before decoding", async () => {
  const cancel = jest.fn();
  const response = asFetchResponse(chunks([new Uint8Array(384 * 1024), Uint8Array.of(1)], cancel));
  const test = fixture(response);
  try {
    expect(response.headers.has("content-length")).toBe(false);
    await expect(test.client.paintFirstFrame()).resolves.toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(test.decodeJpeg).not.toHaveBeenCalled();
    expect(test.paint).not.toHaveBeenCalled();
  } finally { test.revoked.abort(); }
});
