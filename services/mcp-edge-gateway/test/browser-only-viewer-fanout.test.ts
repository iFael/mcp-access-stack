import { expect, it } from "@jest/globals";
import { createBrowserOnlyWatchFanout } from "../src/control-plane/browser-only-viewer-fanout.js";
import { BROWSER_ONLY_VIEWER_WIRE_MEDIA, BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER } from "../src/control-plane/browser-only-viewer-wire-protocol.js";

function live() {
  const done = new AbortController();
  const frames = [new Uint8Array([0,0,0,4,0xff,0xd8,0xff,0xd9]), new Uint8Array([0,0,0,5,0xff,0xd8,0x00,0xff,0xd9])];
  const gates = frames.map(() => Promise.withResolvers<void>());
  const pulled = frames.map(() => Promise.withResolvers<void>());
  let count = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const n = count++;
      const frame = frames[n], gate = gates[n], observed = pulled[n];
      if (!frame || !gate || !observed) { controller.close(); return; }
      observed.resolve();
      await gate.promise;
      if (!cancelled) controller.enqueue(frame);
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const source = new Response(stream, { headers: {
    "content-type": BROWSER_ONLY_VIEWER_WIRE_MEDIA, [BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER]: "3000",
  } });
  const fanout = createBrowserOnlyWatchFanout(source, done.signal);
  if (!fanout) throw new Error("expected actual framed capture transport");
  return { frames, gates, pulled, fanout, done, count: () => count };
}

it("delivers one capture to both authorized subscribers without letting one stop the other", async () => {
  const view = live();
  const pcAbort = new AbortController(), phoneAbort = new AbortController();
  const emit = async (supply: () => boolean) => supply();
  const phone = view.fanout.attach("phone", phoneAbort.signal, emit);
  const desktop = view.fanout.attach("desktop", pcAbort.signal, emit);
  expect(phone?.status).toBe(200);
  expect(desktop?.status).toBe(200);
  expect(view.fanout.attach("third", view.done.signal, emit)).toBeNull();
  const p = phone!.body!.getReader(), d = desktop!.body!.getReader();
  try {
    const firstA = p.read(), firstB = d.read();
    await view.pulled[0]!.promise;
    view.gates[0]!.resolve();
    expect((await firstA).value).toEqual(view.frames[0]);
    expect((await firstB).value).toEqual(view.frames[0]);
    expect(view.count()).toBe(1);
    pcAbort.abort();
    expect((await d.read()).done).toBe(true);
    const next = p.read();
    await view.pulled[1]!.promise;
    view.gates[1]!.resolve();
    expect((await next).value).toEqual(view.frames[1]);
  } finally { view.done.abort(); await Promise.allSettled([p.cancel(), d.cancel()]); }
});

it("drops the frame only for the session revoked while the capture was held", async () => {
  const view = live();
  let watch = true;
  const one = view.fanout.attach("one", view.done.signal, async supply => watch && supply())!;
  const two = view.fanout.attach("two", view.done.signal, async supply => supply())!;
  const first = one.body!.getReader(), other = two.body!.getReader();
  try {
    const revoked = first.read(), stillAllowed = other.read();
    await view.pulled[0]!.promise;
    watch = false;
    view.gates[0]!.resolve();
    expect((await revoked).done).toBe(true);
    expect((await stillAllowed).value).toEqual(view.frames[0]);
  } finally { view.done.abort(); await Promise.allSettled([first.cancel(), other.cancel()]); }
});
