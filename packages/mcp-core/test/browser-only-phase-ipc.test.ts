import { EventEmitter } from "node:events";
import { expect, it } from "@jest/globals";
import { createBrowserOnlyPhaseReceiver, createBrowserOnlyPhaseSender } from "../src/browser-only-phase-ipc.js";

const id = (tail: number) => "10000000-0000-4000-8000-" + String(tail).padStart(12, "0");
const binding = () => ({
  operationId: id(1), ownerUserId: "owner-fixture", sessionId: id(2), taskId: "task-" + id(3),
  registrationId: "registration", slotRevision: 3, runtimeId: "rt_" + id(4), browserEpoch: id(5),
  connectionGeneration: 4, attemptId: "bca_" + id(6), policyRevision: 2, leaseExpiresAtMs: Date.now() + 60_000,
});
class Endpoint extends EventEmitter {
  connected = true;
  peer?: Endpoint;
  send(packet: object, callback?: (error: Error | null) => void) {
    const peer = this.peer;
    if (!peer?.connected) { callback?.(new Error("closed")); return false; }
    queueMicrotask(() => peer.emit("message", structuredClone(packet)));
    return true;
  }
}
function link() {
  const child = new Endpoint(), parent = new Endpoint();
  child.peer = parent; parent.peer = child;
  return { child, parent, lifetime: new AbortController() };
}

it("observes only the exact admitted document, and retires without reviving it", async () => {
  const { child, parent, lifetime } = link();
  const expected = { binding: binding(), tabId: "tab-2", selectionRevision: 3 };
  const document = new AbortController();
  const selection = Object.freeze({ phase: "view-only-safe" as const, ownerScope: expected.binding.ownerUserId,
    sessionId: expected.binding.sessionId, taskId: expected.binding.taskId,
    tabId: expected.tabId, selectionRevision: expected.selectionRevision, ended: document.signal });
  let opened = false;
  const receiver = createBrowserOnlyPhaseReceiver(child, lifetime.signal, "pinned-fixture", requested =>
    opened && requested.binding.operationId === expected.binding.operationId ? selection : null);
  const sender = createBrowserOnlyPhaseSender(parent, lifetime.signal, () => true);
  if (!sender || !receiver) throw new Error("Expected paired IPC phase ports");
  try {
    await expect(sender.observe(expected, lifetime.signal)).resolves.toBeNull();
    opened = true;
    await expect(sender.observe({ ...expected, tabId: "foreign-tab" }, lifetime.signal)).resolves.toBeNull();
    await expect(sender.observe({ ...expected, binding: { ...expected.binding, taskId: "task-" + id(9) } },
      lifetime.signal)).resolves.toBeNull();
    const phase = await sender.observe(expected, lifetime.signal);
    expect(phase?.current()).toEqual({
      phase: "view-only-safe", profileId: "pinned-fixture", tabId: expected.tabId,
      selectionRevision: 3, expiresAtMs: expect.any(Number),
    });
    if (!phase) throw new Error("Expected a positive observation");
    const terminated = new Promise(resolve => phase.ended.addEventListener("abort", () => resolve(true), { once: true }));
    await expect(sender.observe(expected, lifetime.signal)).resolves.toBeNull();
    document.abort();
    await expect(terminated).resolves.toBe(true);
    expect(phase.current()).toBeNull();
    await expect(sender.observe(expected, lifetime.signal)).resolves.toBeNull();
  } finally { sender.close(); receiver(); }
});

it("discards a positive reply if protected authority changed in flight", async () => {
  const { child, parent, lifetime } = link();
  const expected = { binding: binding(), tabId: "tab-2", selectionRevision: 3 };
  const document = new AbortController();
  let permitted = true;
  const receiver = createBrowserOnlyPhaseReceiver(child, lifetime.signal, "pinned-fixture", () => {
    queueMicrotask(() => { permitted = false; }); // Immediately before the queued positive reply reaches the parent.
    return { phase: "view-only-safe", ownerScope: expected.binding.ownerUserId, sessionId: expected.binding.sessionId,
      taskId: expected.binding.taskId, tabId: expected.tabId, selectionRevision: 3, ended: document.signal };
  });
  const sender = createBrowserOnlyPhaseSender(parent, lifetime.signal, () => permitted);
  if (!sender || !receiver) throw new Error("Expected paired IPC phase ports");
  try {
    await expect(sender.observe(expected, lifetime.signal)).resolves.toBeNull();
    expect(document.signal.aborted).toBe(false);
  } finally { sender.close(); receiver(); }
});
