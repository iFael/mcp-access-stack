import { EventEmitter } from "node:events";
import { describe, expect, it, jest } from "@jest/globals";
import { attachBrowserOnlyTabsDriver } from "../../../src/edge/browser-only-tabs-driver.js";

const id = (n: number) => "a1000000-2000-4000-8000-" + n.toString(16).padStart(12, "0");
const request = (requestId = id(1)) => JSON.stringify({ type: "browser-only-tabs", version: 1, requestId });
const ok = (tabRefs: string[], requestId = id(1)) => ({
  type: "browser-only-tabs-result", version: 1, requestId, status: "ok", tabRefs,
});
const unavailable = (requestId = id(1)) => ({
  type: "browser-only-tabs-result", version: 1, requestId, status: "unavailable",
});
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

class SocketFixture extends EventEmitter {
  readyState = 1;
  sent: string[] = [];
  send(text: string) { this.sent.push(text); }
  receive(body: unknown = Buffer.from(request()), binary = false) { this.emit("message", body, binary); }
  close() { this.readyState = 3; this.emit("close"); }
  results(): unknown[] { return this.sent.map(frame => JSON.parse(frame) as unknown); }
}

describe("VM2 browser-only tabs driver", () => {
  it("returns only unique opaque refs on the same socket, once for a canonical request", async () => {
    const socket = new SocketFixture();
    const other = new SocketFixture();
    let reads = 0;
    const stop = attachBrowserOnlyTabsDriver(socket, async () => {
      reads++;
      return ["A1_fixture", "B2-fixture", "A1_fixture"];
    });
    try {
      socket.receive();
      await flush();
      socket.receive();
      await flush();
      expect(reads).toBe(1);
      expect(socket.results()).toEqual([ok(["A1_fixture", "B2-fixture"])]);
      expect(Buffer.byteLength(socket.sent[0]!, "utf8")).toBeLessThanOrEqual(16_384);
      expect(other.sent).toEqual([]);
    } finally { stop(); }
    expect(socket.listenerCount("message")).toBe(0);
  });

  it("does not dispatch binary, oversized, noncanonical or differently scoped frames", async () => {
    const socket = new SocketFixture();
    let reads = 0;
    const stop = attachBrowserOnlyTabsDriver(socket, async () => { reads++; return []; });
    try {
      socket.receive(Buffer.from(request()), true);
      for (const payload of [Buffer.alloc(257, 65), Uint8Array.of(0xff),
        request(id(1).toUpperCase()), request(id(1).replace("-4000-", "-7000-")),
        '{"type":"browser-only-tabs","version":1,"requestId":"' + id(1) + '","requestId":"' + id(2) + '"}',
        JSON.stringify({ type: "browser-only-tabs", version: 1, requestId: id(1), ownerScope: "foreign", taskId: "foreign" }),
        JSON.stringify({ type: "browser-only-tabs", version: 2, requestId: id(1) }),
        JSON.stringify({ type: "browser_snapshot", version: 1, requestId: id(1) }),
        JSON.stringify({ type: "shell", version: 1, requestId: id(1) })]) {
        socket.receive(payload);
      }
      await flush();
      expect(reads).toBe(0);
      expect(socket.sent).toEqual([]);
    } finally { stop(); }
  });

  it("keeps one worker request in flight and never admits a busy ID later", async () => {
    const socket = new SocketFixture();
    const first = deferred<readonly string[]>();
    let attempts = 0;
    const stop = attachBrowserOnlyTabsDriver(socket, async () => ++attempts === 1 ? first.promise : []);
    try {
      socket.receive();
      socket.receive(request(id(2)));
      socket.receive();
      expect(attempts).toBe(1);
      first.resolve(["first"]);
      await flush();
      socket.receive(request(id(2)));
      socket.receive(request(id(3)));
      await flush();
      expect(attempts).toBe(2);
      expect(socket.results()).toEqual([ok(["first"]), ok([], id(3))]);
    } finally { stop(); }
  });

  it("sends only unavailable for invalid refs, excessive lists or raw worker errors", async () => {
    for (const bad of ["badId", "many", "throw"] as const) {
      const socket = new SocketFixture();
      const stop = attachBrowserOnlyTabsDriver(socket, async () => {
        if (bad === "throw") throw new Error("internal worker detail https://private.example.test/");
        if (bad === "many") return Array.from({ length: 101 }, (_, n) => "tab-" + n);
        return ["tab-1", "https://private.example.test/?fixture=preserve"];
      });
      try {
        socket.receive();
        await flush();
        expect(socket.results()).toEqual([unavailable()]);
      } finally { stop(); }
    }
  });

  it("suppresses a browser result at the absolute 5s deadline even before the timer fires", async () => {
    const socket = new SocketFixture();
    const read = deferred<readonly string[]>();
    let clock = 1_950_000_000_000;
    const stop = attachBrowserOnlyTabsDriver(socket, () => read.promise, { now: () => clock });
    try {
      socket.receive();
      clock += 5_000;
      read.resolve(["late"]);
      await flush();
      expect(socket.sent).toEqual([]);
    } finally { stop(); }
  });

  it("aborts a timed-out read and does not allow a second worker call while cancellation is unconfirmed", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate"] });
    const socket = new SocketFixture();
    const read = deferred<readonly string[]>();
    const signals: AbortSignal[] = [];
    const stop = attachBrowserOnlyTabsDriver(socket, signal => { signals.push(signal); return read.promise; });
    try {
      socket.receive();
      jest.advanceTimersByTime(5_000);
      expect(signals[0]?.aborted).toBe(true);
      socket.receive(request(id(2)));
      expect(signals).toHaveLength(1);
      read.resolve(["late"]);
      await flush();
      expect(socket.sent).toEqual([]);
    } finally { stop(); jest.useRealTimers(); }
  });

  it("drops late replies after close or revocation and never sends them on a replacement socket", async () => {
    for (const mode of ["close", "revoke"] as const) {
      const socket = new SocketFixture();
      const revocation = new AbortController();
      const read = deferred<readonly string[]>();
      const signals: AbortSignal[] = [];
      const stop = attachBrowserOnlyTabsDriver(socket, signal => { signals.push(signal); return read.promise; },
        { signal: revocation.signal });
      const replacement = new SocketFixture();
      const stopReplacement = attachBrowserOnlyTabsDriver(replacement, async () => ["new"]);
      try {
        socket.receive();
        if (mode === "close") socket.close();
        else revocation.abort();
        replacement.receive();
        read.resolve(["old"]);
        await flush();
        expect(signals[0]?.aborted).toBe(true);
        expect(socket.sent).toEqual([]);
        expect(replacement.results()).toEqual([ok(["new"])]);
        expect(socket.listenerCount("message")).toBe(0);
      } finally { stop(); stopReplacement(); }
    }
  });

  it("refuses lifetime reinstallation or more than the bounded number of distinct requests", async () => {
    const socket = new SocketFixture();
    let reads = 0;
    const stop = attachBrowserOnlyTabsDriver(socket, async () => { reads++; return []; });
    try {
      expect(() => attachBrowserOnlyTabsDriver(socket, async () => ["second"])).toThrow();
      for (let n = 1; n <= 129; n++) {
        socket.receive(request(id(n)));
        await flush();
      }
      expect(reads).toBe(128);
      expect(socket.results()).toHaveLength(128);
    } finally { stop(); }
    expect(() => attachBrowserOnlyTabsDriver(socket, async () => ["reused"])).toThrow();
  });
});
