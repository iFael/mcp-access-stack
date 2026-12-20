import { describe, expect, it } from "@jest/globals";
import {
  createBrowserOnlyDesktopInputSequence, parseBrowserOnlyDesktopClient, parseBrowserOnlyDesktopWire,
  type BrowserOnlyDesktopInputBinding,
} from "../src/browser-only-desktop-input.js";

const id = "c7ec3885-e60c-4077-aaed-b23bf79b8c7c";
const channel = "1d6257d0-f36f-4a4c-b808-4a56eae85bdb";
const before = 10_000;
const binding: BrowserOnlyDesktopInputBinding = {
  ownerUserId: "usr_owner", registrationId: "rt_register", runtimeId: "rt_runtime",
  browserEpoch: id, operationId: id, attemptId: "bca_" + channel, sessionId: id, taskId: "task-" + id,
  slotRevision: 4, connectionGeneration: 6, policyRevision: 7, originSha256: "b".repeat(64),
  siteId: "permitted", tabId: "direct:tab", selectionRevision: 8, leaseExpiresAtMs: 11_000,
};
const click = { kind: "click", x: 41, y: 23, width: 600, height: 400 };
const key = { kind: "key", key: "ArrowDown" };
const text = { kind: "text", text: "café" };
const scroll = { kind: "scroll", x: 10, y: 22, width: 600, height: 400, deltaX: 1, deltaY: -20 };
const request = { version: 1, type: "desktop-input", requestId: id, desktopId: channel, sequence: 1,
  expiresAtMs: 10_450, binding, event: click };
const frame = (x: unknown) => JSON.stringify(x);

describe("finite B desktop input wire", () => {
  it("accepts only the expected proof and bounded page events from the client", () => {
    expect(parseBrowserOnlyDesktopClient(frame({ type: "proof", id, signature: "a".repeat(128) })))
      .toEqual({ type: "proof", id, signature: "a".repeat(128) });
    for (const event of [click, key, text, scroll]) {
      const value = { type: "input", sequence: 1, event };
      expect(parseBrowserOnlyDesktopClient(frame(value))).toEqual(value);
    }
    for (const event of [
      { ...click, x: 600 }, { ...click, y: -1 }, { ...click, width: 0 }, { ...click, frameId: id },
      { ...key, key: "Control+L" }, { ...key, ctrl: true }, { ...scroll, deltaY: 1_201 },
      { ...scroll, deltaX: 0, deltaY: 0 }, { ...text, text: "é".repeat(130) },
      { ...text, text: "text\nwith control" }, { kind: "clipboard", text: "not in protocol" },
    ]) expect(parseBrowserOnlyDesktopClient(frame({ type: "input", sequence: 1, event }))).toBeNull();
    expect(parseBrowserOnlyDesktopClient(frame({ type: "input", sequence: 1, event: click, taskId: id }))).toBeNull();
    expect(parseBrowserOnlyDesktopClient('{"type":"input","sequence":1,"sequence":2,"event":' + frame(click) + '}')).toBeNull();
    expect(parseBrowserOnlyDesktopClient(new Uint8Array(4))).toBeNull();
  });

  it("fences wire requests to the complete B selection shape and short deadline", () => {
    expect(parseBrowserOnlyDesktopWire(frame(request), before)).toEqual(request);
    expect(parseBrowserOnlyDesktopWire(frame({ ...request, expiresAtMs: before }), before)).toBeNull();
    expect(parseBrowserOnlyDesktopWire(frame({ ...request, expiresAtMs: 11_001 }), before)).toBeNull();
    expect(parseBrowserOnlyDesktopWire(frame({ ...request, binding: { ...binding, ownerUserId: undefined } }), before)).toBeNull();
    expect(parseBrowserOnlyDesktopWire(frame({ ...request, binding: { ...binding, token: "fixture" } }), before)).toBeNull();
    const ack = { version: 1, type: "desktop-input-result", requestId: id, desktopId: channel, sequence: 1,
      status: "applied" };
    expect(parseBrowserOnlyDesktopWire(frame(ack), before)).toEqual(ack);
    expect(parseBrowserOnlyDesktopWire(frame({ ...ack, sequence: 0 }), before)).toBeNull();
  });

  it("allows one exact in-flight command, retires on mismatch/replay, and cannot retry an uncertain event", () => {
    const seq = createBrowserOnlyDesktopInputSequence();
    expect(seq.begin(1)).toBe(true);
    expect(seq.finish(1, "applied")).toBe(true);
    expect(seq.begin(2)).toBe(true);
    expect(seq.finish(2, "uncertain")).toBe(false);
    expect(seq.begin(2)).toBe(false);
    expect(seq.begin(3)).toBe(false);

    const replay = createBrowserOnlyDesktopInputSequence();
    expect(replay.begin(1)).toBe(true);
    expect(replay.begin(1)).toBe(false);
    expect(replay.finish(1, "applied")).toBe(false);
    expect(replay.begin(2)).toBe(false);

    const reordered = createBrowserOnlyDesktopInputSequence();
    expect(reordered.begin(3)).toBe(false);
    expect(reordered.begin(1)).toBe(false);
  });
});
