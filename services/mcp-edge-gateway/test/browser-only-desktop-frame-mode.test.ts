import { runInNewContext } from "node:vm";
import { expect, test } from "@jest/globals";
import { browserOnlyDesktopWatchClient } from "../src/control-plane/browser-only-desktop-client.js";

test("legacy repeats a static JPEG while native requires a fresh one-use painted frame after proof", async () => {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const origin = "https://edge.example";
  const id = crypto.randomUUID();
  const old = "a".repeat(64), fresh = "b".repeat(64);
  const interactive = { isTrusted: true, button: 0, clientX: 20, clientY: 20, preventDefault() {} };
  async function exercise(mode: boolean | undefined) {
    type Handler = (event: any) => unknown;
    class Element {
      hidden = true;
      textContent = "";
      listeners = new Map<string, Handler>();
      addEventListener(type: string, fn: Handler) { this.listeners.set(type, fn); }
      emit(type: string, value: unknown) { return this.listeners.get(type)?.(value); }
    }
    class Button extends Element {}
    class Anchor extends Element {}
    class Canvas extends Element {
      width = 100; height = 100; tabIndex = -1;
      dataset: Record<string,string> = { mcpVm2FrameCurrent: "true", mcpVm2FrameDigest: old };
      getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100 }; }
      focus() { doc.activeElement = this; }
    }
    const toggle = new Button(), canvas = new Canvas(), info = new Element();
    const selectors = new Map<string, Element>([
      ["[data-mcp-vm2-control]", toggle], ["[data-mcp-vm2-desktop-link]", new Anchor()],
      ["canvas[data-mcp-vm2-frame]", canvas], ["[data-mcp-vm2-control-status]", info],
    ]);
    const doc = { hidden: false, activeElement: null as Canvas | null,
      querySelector: (name: string) => selectors.get(name), addEventListener() {} };
    const windows = { addEventListener() {} };
    const indexedDB = {
      open() {
        const tx = { oncomplete: () => {}, objectStore: () => ({ get: () => ({ result: {...keys, revision: 1} }) }) };
        const req = { onsuccess: () => {}, result: {
          transaction() { queueMicrotask(() => tx.oncomplete()); return tx; }, close() {},
        } };
        queueMicrotask(() => req.onsuccess()); return req;
      },
    };
    let wire: Socket | undefined;
    class Socket extends Element {
      static OPEN = 1;
      readyState = Socket.OPEN;
      sent: Array<any> = [];
      constructor() { super(); wire = this; }
      send(body: string) { this.sent.push(JSON.parse(body)); }
      close() { this.readyState = 3; }
      receive(message: unknown) { return this.emit("message", {data: JSON.stringify(message)}); }
    }
    runInNewContext(browserOnlyDesktopWatchClient, {
      document: doc, window: windows, isSecureContext: true, indexedDB, crypto,
      location: {origin, pathname: "/viewer/runtime/fixture"}, URL, TextEncoder, setTimeout, clearTimeout,
      matchMedia: () => ({ matches: true }), HTMLButtonElement: Button, HTMLAnchorElement: Anchor,
      HTMLCanvasElement: Canvas, WebSocket: Socket,
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(toggle.hidden).toBe(false);
    toggle.emit("click", {isTrusted: true});
    expect(wire).toBeDefined();
    const socket = wire!;
    const deadline = Date.now() + 30_000;
    const statement = JSON.stringify(["mcp-vm2-desktop-control-v1", "control", origin, id,
      "fixture", fresh, deadline]);
    await socket.receive({type:"challenge", id, statement, expiresAtMs:deadline});
    expect(socket.sent.map(x => x.type)).toEqual(["proof"]);
    await socket.receive(mode === undefined ? {type:"ready"} : {type:"ready",frameDigestRequired:mode});
    canvas.emit("click", interactive);
    if (mode === undefined) {
      expect(socket.readyState).toBe(3);
      expect(socket.sent.map(x => x.type)).toEqual(["proof"]);
      return;
    }
    if (mode) {
      expect(socket.sent.map(x => x.type)).toEqual(["proof"]);
      canvas.dataset.mcpVm2FrameDigest = fresh;
      canvas.emit("click", interactive);
    }
    expect(socket.sent[1]).toMatchObject({type:"input", sequence:1, event:{kind:"click"}});
    expect(socket.sent[1].event.frameDigest).toBe(mode ? fresh : undefined);
    await socket.receive({type:"applied",sequence:1});
    // No DOM/color change needed for repeated legacy input. Native may only
    // use the next independently painted nonce/digest, never the same frame.
    canvas.emit("keydown", {...interactive, key:"x"});
    if (mode) {
      expect(socket.sent).toHaveLength(2);
      canvas.dataset.mcpVm2FrameDigest = "c".repeat(64);
      canvas.emit("keydown", {...interactive, key:"x"});
    }
    expect(socket.sent[2]).toMatchObject({type:"input", sequence:2, event:{kind:"text",text:"x"}});
    expect(socket.sent[2].event.frameDigest).toBe(mode ? "c".repeat(64) : undefined);
    toggle.emit("click",{isTrusted:true});
    expect(socket.readyState).toBe(3);
  }
  await exercise(false);
  await exercise(true);
  await exercise(undefined);
});
