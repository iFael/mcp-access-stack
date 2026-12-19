import { jest } from "@jest/globals";

import { createBrowserOnlyViewerRenderer } from "../src/control-plane/browser-only-viewer-renderer.js";

type Frame = { close(): void };
const jpeg = Uint8Array.of(255, 216, 255, 217);

function fixture(
  decodeJpeg: (bytes: Uint8Array, signal: AbortSignal) => Promise<Frame>,
  payload = jpeg,
  clear = jest.fn(),
) {
  const session = new AbortController();
  const fetchFrame = jest.fn(async (_signal: AbortSignal) => payload);
  const paint = jest.fn((_frame: Frame) => true as const);
  const renderer = createBrowserOnlyViewerRenderer({
    revoked: session.signal, fetchFrame, decodeJpeg, paint, clear,
  });
  return { session, fetchFrame, paint, clear, renderer };
}

it("paints once for a current grant and never paints an old decode after local revocation", async () => {
  const current = { close: jest.fn() };
  const good = fixture(async () => current);
  try {
    await expect(good.renderer.paintFirstFrame()).resolves.toBe(true);
    await expect(good.renderer.paintFirstFrame()).resolves.toBe(false);
    expect(good.fetchFrame).toHaveBeenCalledTimes(1);
    expect(good.paint).toHaveBeenCalledTimes(1);
    expect(good.paint).toHaveBeenCalledWith(current);
    expect(current.close).toHaveBeenCalledTimes(1);
  } finally { good.session.abort(); }
  expect(good.clear).toHaveBeenCalledTimes(1);

  let enter!: (signal: AbortSignal) => void;
  const entered = new Promise<AbortSignal>(resolve => { enter = resolve; });
  const stale = { close: jest.fn(() => { throw new Error("fixture bitmap close failed"); }) };
  let release!: (frame: typeof stale) => void;
  const decoded = new Promise<typeof stale>(resolve => { release = resolve; });
  const revoked = fixture(async (_bytes, signal) => { enter(signal); return decoded; });
  const reply = revoked.renderer.paintFirstFrame();
  try {
    const signal = await Promise.race([entered, reply.then(() => {
      throw new Error("expected fixture decode to start before revocation");
    })]);
    revoked.session.abort();
    expect(signal.aborted).toBe(true);
    expect(revoked.clear).toHaveBeenCalledTimes(1);
    release(stale);
    await expect(reply).resolves.toBe(false);
    expect(revoked.paint).not.toHaveBeenCalled();
    expect(stale.close).toHaveBeenCalledTimes(1);
  } finally { revoked.session.abort(); release(stale); }
});

it("rejects an oversized response before decode even if the clear adapter throws", async () => {
  const decode = jest.fn(async () => ({ close: jest.fn() }));
  const clear = jest.fn(() => { throw new Error("fixture surface clear failed"); });
  const oversized = fixture(decode, new Uint8Array(384 * 1024 + 1), clear);
  try {
    await expect(oversized.renderer.paintFirstFrame()).resolves.toBe(false);
    await expect(oversized.renderer.paintFirstFrame()).resolves.toBe(false);
    expect(oversized.fetchFrame).toHaveBeenCalledTimes(1);
    expect(decode).not.toHaveBeenCalled();
    expect(oversized.paint).not.toHaveBeenCalled();
    expect(clear).toHaveBeenCalledTimes(1);
  } finally { oversized.session.abort(); }
});
