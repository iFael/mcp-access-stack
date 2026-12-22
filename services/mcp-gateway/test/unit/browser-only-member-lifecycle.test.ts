import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { it } from "@jest/globals";
import type WebSocket from "ws";
import {
  bindBrowserOnlyMemberOpenReceiver, bindBrowserOnlyMemberRetirement, cancelBrowserOnlySiteOnChild,
  encodeBrowserOnlyCloseSite, encodeBrowserOnlyCloseSiteV2, openBrowserOnlySiteOnChild,
  readBrowserOnlyCloseResultV2, retireBrowserOnlyMemberOnChild,
  type BrowserOnlyOpenAck, type BrowserOnlyOpenCommand, type BrowserOnlyCloseCommandV2,
} from "@vs-code-gpt/shared";
import { serveBrowserOnlyInheritedPeer } from "../../src/edge/browser-only-inherited-peer.js";

const uuid = (n: string) => n + "0000000-0000-4000-8000-000000000000";
const drained = () => new Promise<void>(resolve => setImmediate(resolve));
class Wire extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: string[] = [];
  send(message: string, callback?: (error?: Error) => void) { this.sent.push(message); callback?.(); }
  offer(message: string) { this.emit("message", Buffer.from(message), false); }
}
class Pipe extends EventEmitter {
  connected = true;
  peer?: Pipe;
  send(value: object, callback?: (error: Error | null) => void) {
    if (!this.connected || !this.peer?.connected) return false;
    queueMicrotask(() => { this.peer?.emit("message", JSON.parse(JSON.stringify(value))); callback?.(null); });
    return true;
  }
}

it("relays two same-site members over one admitted peer; closes only the target before proving last slot OFF", async () => {
  const socket = new Wire(), child = new Pipe(), parent = new Pipe();
  child.peer = parent;
  parent.peer = child;
  const life = new AbortController(), worker = new AbortController();
  const now = Date.now();
  const shared = { ownerUserId: "usr_" + uuid("1"), registrationId: "reg", runtimeId: "rt_" + uuid("2"),
    browserEpoch: uuid("3"), attemptId: "bca_" + uuid("4"), sessionId: uuid("5"), taskId: "task-" + uuid("6"),
    slotRevision: 1, connectionGeneration: 2, policyRevision: 3, originSha256: "a".repeat(64),
    siteId: "owned-site", leaseExpiresAtMs: now + 30_000 };
  const openA = { ...shared, expiresAtMs: now + 8_000, operationId: uuid("7") };
  const openB = { ...shared, expiresAtMs: now + 8_000, operationId: uuid("8") };
  const ackById = new Map<string, Omit<BrowserOnlyOpenAck, "operationId">>();
  const page = (command: BrowserOnlyOpenCommand) => {
    const tabId = command.operationId === openA.operationId ? uuid("9") : uuid("a");
    const result = { tabId, selectionRevision: command.operationId === openA.operationId ? 1 : 2,
      tab: { tabId, taskId: command.taskId, lifecycle: "task-scoped" as const, ownership: "mcp" as const,
        purpose: command.siteId, reusable: false, protected: true, sticky: true,
        createdAt: new Date(now).toISOString(), lastUsedAt: new Date(now).toISOString() } };
    ackById.set(command.operationId, result);
    return result;
  };
  const opened = bindBrowserOnlyMemberOpenReceiver(child, worker.signal, () => true,
    async command => page(command), () => worker.abort());
  assert.ok(opened);
  const events: string[] = [];
  const retirement = bindBrowserOnlyMemberRetirement(child, worker.signal, command => {
    const id = command.binding.operationId, target = ackById.get(id);
    if (target?.tabId !== command.binding.tabId) return null;
    return async () => {
      events.push("page:" + id);
      ackById.delete(id);
      return opened.memberRetired(id);
    };
  }, () => undefined);
  assert.ok(retirement);
  const peer = serveBrowserOnlyInheritedPeer(socket as unknown as WebSocket, {
    lifetime: life.signal, binding: shared,
    site: { authorizeOpen: () => true, open: (command, signal) => openBrowserOnlySiteOnChild(parent, command, signal),
      cancel: id => cancelBrowserOnlySiteOnChild(parent, id), fenceMember: () => true, authorizeFrame: () => true },
    closeV2: { beginLast() { events.push("last"); return true; },
      page: (command, signal) => retireBrowserOnlyMemberOnChild(parent, command, signal),
      async reaped() { events.push("reaped"); worker.abort(); return true; },
      async off() { events.push("off"); return true; }, failed() { events.push("failed"); life.abort(); } },
    authorizeTabs: () => true,
    worker: { signal: worker.signal, async read() { return null; },
      async listTabs() { return [...ackById.values()].map(x => x.tabId); } },
  });
  assert.ok(peer);
  function close(command: BrowserOnlyOpenCommand, id: string, proof: BrowserOnlyCloseCommandV2["expectedRetirement"]) {
    const target = ackById.get(command.operationId);
    assert.ok(target);
    const { expiresAtMs: _openDeadline, ...binding } = command;
    const packet: BrowserOnlyCloseCommandV2 = { closeOperationId: id, deadlineAtMs: Date.now() + 2_000,
      expectedRetirement: proof, binding: { ...binding, originSha256: shared.originSha256,
        tabId: target.tabId, selectionRevision: target.selectionRevision } };
    const wire = encodeBrowserOnlyCloseSiteV2(packet);
    assert.ok(wire);
    return { packet, wire };
  }
  try {
    socket.offer(JSON.stringify({ type: "open-site", command: openA }));
    await drained();
    socket.offer(JSON.stringify({ type: "open-site", command: {...openB, siteId: "unrelated"} }));
    await drained();
    assert.equal(socket.sent.length, 1);
    socket.offer(JSON.stringify({ type: "open-site", command: openB }));
    await drained();
    assert.deepEqual(await peer.listTabs(life.signal), [uuid("9"), uuid("a")]);
    const wrong = close(openA, uuid("b"), "browser-slot-off");
    socket.offer(wrong.wire);
    const { expectedRetirement: _proof, ...legacy } = wrong.packet;
    socket.offer(encodeBrowserOnlyCloseSite(legacy)!);
    await drained();
    assert.deepEqual(events, []);
    const first = close(openA, uuid("c"), "member-retired");
    socket.offer(first.wire);
    await drained();
    assert.deepEqual(events, ["page:" + openA.operationId]);
    assert.equal(readBrowserOnlyCloseResultV2(socket.sent.at(-1), first.packet)?.proof, "member-retired");
    assert.deepEqual(await peer.listTabs(life.signal), [uuid("a")]);
    socket.offer(first.wire);
    await drained();
    assert.equal(events.length, 1);
    const last = close(openB, uuid("d"), "browser-slot-off");
    socket.offer(last.wire);
    await drained();
    assert.deepEqual(events, ["page:" + openA.operationId, "last", "page:" + openB.operationId, "reaped", "off"]);
    assert.equal(readBrowserOnlyCloseResultV2(socket.sent.at(-1), last.packet)?.proof, "browser-slot-off");
  } finally { life.abort(); worker.abort(); peer(); retirement(); opened.stop(); }
});
