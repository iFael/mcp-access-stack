import { EventEmitter } from "node:events";
import { expect, it } from "@jest/globals";
import {
  parseBrowserOnlySiteOpen, bindBrowserOnlySiteOpenReceiver, cancelBrowserOnlySiteOnChild, openBrowserOnlySiteOnChild,
} from "../../../../packages/mcp-core/src/browser-only-site-open.js";

class End extends EventEmitter {
  connected = true;
  peer: End | undefined;
  send(message: object, done?: (error: Error | null) => void): boolean {
    const target = this.peer;
    if (!this.connected || !target?.connected) return false;
    queueMicrotask(() => { target.emit("message", structuredClone(message)); done?.(null); });
    return true;
  }
}

const id = (n: number) => "86000000-0000-4000-8000-" + String(n).padStart(12, "0");
const command = () => ({
  operationId: id(1), siteId: "fixture-report", ownerUserId: "fixture-owner",
  sessionId: id(2), taskId: "task-" + id(3), policyRevision: 1, registrationId: "brg_" + id(4),
  runtimeId: "rt_" + id(5), browserEpoch: id(6), slotRevision: 2,
  connectionGeneration: 1, attemptId: "bca_" + id(7),
  expiresAtMs: Date.now() + 3_000, leaseExpiresAtMs: Date.now() + 4_000,
});

const logicalTab = { tabId: id(8), taskId: "task-" + id(3), purpose: "fixture-report",
  ownership: "mcp" as const, lifecycle: "task-scoped" as const, reusable: false, sticky: true, protected: true,
  createdAt: "2026-12-19T00:00:00Z", lastUsedAt: "2026-12-19T00:00:00Z" };

it("accepts an exact claimed site selector, never a URL or unbounded lifetime", () => {
  const candidate = command();
  expect(parseBrowserOnlySiteOpen(candidate)).toEqual(candidate);
  expect(parseBrowserOnlySiteOpen({ ...candidate, url: "https://fixture.invalid/" })).toBeNull();
  expect(parseBrowserOnlySiteOpen({ ...candidate, siteId: "fixture-report\n" })).toBeNull();
  expect(parseBrowserOnlySiteOpen({ ...candidate, attemptId: id(7) })).toBeNull();
  expect(parseBrowserOnlySiteOpen({ ...candidate, expiresAtMs: candidate.leaseExpiresAtMs + 1 })).toBeNull();
});

it("correlates the exact Worker acknowledgement and never opens twice for the same IPC lease", async () => {
  const parent = new End(), child = new End();
  parent.peer = child; child.peer = parent;
  const pin = command();
  const seen: string[] = [];
  const stop = bindBrowserOnlySiteOpenReceiver(child, new AbortController().signal,
    candidate => candidate.ownerUserId === pin.ownerUserId && candidate.sessionId === pin.sessionId &&
      candidate.taskId === pin.taskId && candidate.attemptId === pin.attemptId,
    async candidate => {
      seen.push(candidate.siteId);
      return { tabId: id(8), selectionRevision: 3, tab: logicalTab };
    });
  try {
    expect(await openBrowserOnlySiteOnChild(parent, pin, new AbortController().signal))
      .toEqual({ operationId: pin.operationId, tabId: id(8), selectionRevision: 3, tab: logicalTab });
    expect(await openBrowserOnlySiteOnChild(parent, { ...pin, operationId: id(10) }, new AbortController().signal))
      .toBeNull();
    expect(seen).toEqual(["fixture-report"]);
  } finally { stop(); }
});

it("retires the opened Page authority when Edge abandons the operation after the child ACK", async () => {
  const parent = new End(), child = new End();
  parent.peer = child; child.peer = parent;
  const issued = command(), ended = Promise.withResolvers<void>();
  const stop = bindBrowserOnlySiteOpenReceiver(child, new AbortController().signal, () => true,
    async (_candidate, live) => {
      live.addEventListener("abort", () => ended.resolve(), { once: true });
      return { tabId: id(8), selectionRevision: 3, tab: logicalTab };
    });
  try {
    expect(await openBrowserOnlySiteOnChild(parent, issued, new AbortController().signal)).not.toBeNull();
    cancelBrowserOnlySiteOnChild(parent, issued.operationId);
    await ended.promise;
  } finally { stop(); }
});

it("tells the inherited receiver to cancel instead of accepting a late acknowledgement", async () => {
  const parent = new End(), child = new End();
  parent.peer = child; child.peer = parent;
  const signal = new AbortController();
  const entered = Promise.withResolvers<void>(), cancelled = Promise.withResolvers<void>();
  const stop = bindBrowserOnlySiteOpenReceiver(child, new AbortController().signal, () => true,
    async (_candidate, live) => {
      entered.resolve();
      await new Promise<void>(resolve => { live.addEventListener("abort", () => resolve(), { once: true }); });
      cancelled.resolve();
      return { tabId: id(8), selectionRevision: 3, tab: logicalTab };
    });
  try {
    const result = openBrowserOnlySiteOnChild(parent, command(), signal.signal);
    await entered.promise;
    signal.abort();
    await expect(result).resolves.toBeNull();
    await cancelled.promise;
  } finally { stop(); }
});
