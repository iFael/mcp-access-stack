import { EventEmitter } from "node:events";
import { describe, expect, it } from "@jest/globals";
import {
  bindBrowserOnlyDesktopIpc, createBrowserOnlyDesktopIpcSender,
} from "../src/browser-only-desktop-ipc.js";
import type { BrowserOnlyDesktopWireRequest } from "../src/browser-only-desktop-input.js";

const id = "c7ec3885-e60c-4077-aaed-b23bf79b8c7c";
const desktopId = "65eba0d3-acc3-4b4e-a354-680c5151b92b";
const attemptId = "bca_dbd8ae7b-a838-48ef-b5eb-9cfe5a765b58";
function request(sequence = 1): BrowserOnlyDesktopWireRequest {
  return { version: 1, type: "desktop-input", sequence, requestId: crypto.randomUUID(), desktopId,
    expiresAtMs: Date.now() + 980,
    binding: { ownerUserId: "usr_owner", registrationId: "brg_reg", runtimeId: "rt_runtime",
      browserEpoch: id, attemptId, operationId: id, sessionId: id, taskId: "task-" + id, slotRevision: 1,
      connectionGeneration: 2, policyRevision: 3, originSha256: "b".repeat(64),
      siteId: "approved", tabId: "direct:tab", selectionRevision: 4, leaseExpiresAtMs: Date.now() + 30_000 },
    event: { kind: "key", key: "ArrowDown" } };
}
class Ipc extends EventEmitter {
  connected = true;
  peer?: Ipc;
  send(message: unknown, complete?: (error: Error | null) => void): boolean {
    if (!this.connected || !this.peer) return false;
    queueMicrotask(() => { this.peer?.emit("message", structuredClone(message)); complete?.(null); });
    return true;
  }
}
function wire() {
  const parent = new Ipc();
  const child = new Ipc();
  parent.peer = child; child.peer = parent;
  const owned = new AbortController();
  const sender = createBrowserOnlyDesktopIpcSender(parent, owned.signal)!;
  return { owned, parent, child, sender };
}

describe("authenticated B inherited desktop input channel", () => {
  it("requires the current opened child binding and one strict action per sequence", async () => {
    const f = wire(); let used = 0;
    const close = bindBrowserOnlyDesktopIpc(f.child, f.owned.signal, {
      current: command => command.binding.ownerUserId === "usr_owner" && command.binding.tabId === "direct:tab",
      apply: async (_command, _signal, current) => { if (!current()) return "refused"; used++; return "applied"; },
    })!;
    expect(await f.sender.send(request(1), f.owned.signal, () => true)).toBe("applied");
    expect(await f.sender.send(request(2), f.owned.signal, () => true)).toBe("applied");
    expect(await f.sender.send(request(2), f.owned.signal, () => true)).toBe("refused");
    expect(await f.sender.send(request(3), f.owned.signal, () => true)).toBe("refused");
    const wrong = request(1);
    expect(await f.sender.send({ ...wrong, binding: { ...wrong.binding, tabId: "different" } }, f.owned.signal, () => true))
      .toBe("refused");
    expect(used).toBe(2);
    close(); f.sender.close();
  });

  it("retiring the same task aborts a pending command without delivering a false ACK", async () => {
    const f = wire();
    const entered = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<"applied">();
    const close = bindBrowserOnlyDesktopIpc(f.child, f.owned.signal, {
      current: () => true,
      apply: async (_command, signal) => { entered.resolve(signal); return finish.promise; },
    })!;
    const pending = f.sender.send(request(), f.owned.signal, () => true);
    const same = await entered.promise;
    f.owned.abort();
    expect(await pending).toBeNull();
    expect(same.aborted).toBe(true);
    finish.resolve("applied");
    close(); f.sender.close();
  });
});
