import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { it } from "@jest/globals";
import { bindBrowserOnlyPageRetirement, retireBrowserOnlyPageOnChild } from "../src/browser-only-close-ipc.js";
import type { BrowserOnlyCloseCommand } from "../src/browser-only-lifecycle-close.js";

const id = (n: string) => n + "0000000-0000-4000-8000-000000000000";
const close = (): BrowserOnlyCloseCommand => ({
  closeOperationId: id("1"), deadlineAtMs: Date.now() + 500,
  binding: { ownerUserId: "usr_owner", registrationId: "reg", runtimeId: "rt_" + id("2"), browserEpoch: id("3"),
    operationId: id("4"), attemptId: "bca_" + id("5"), sessionId: id("6"), taskId: "task-" + id("7"),
    slotRevision: 1, connectionGeneration: 2, policyRevision: 3, originSha256: "a".repeat(64),
    siteId: "site", tabId: id("8"), selectionRevision: 4, leaseExpiresAtMs: Date.now() + 1_000 },
});
class Linked extends EventEmitter {
  connected = true;
  peer?: Linked;
  send(value: object, callback: (error: Error | null) => void): boolean {
    if (!this.connected || !this.peer?.connected) return false;
    queueMicrotask(() => { this.peer?.emit("message", JSON.parse(JSON.stringify(value))); callback(null); });
    return true;
  }
}
function pair() {
  const parent = new Linked(), worker = new Linked();
  parent.peer = worker; worker.peer = parent;
  return { parent, worker, signal: new AbortController().signal };
}

it("acknowledges the exact native Page before resuming normal Worker shutdown", async () => {
  const { parent, worker, signal } = pair();
  const command = close();
  const events: string[] = [];
  bindBrowserOnlyPageRetirement(worker, signal, request => {
    if (request.binding.tabId !== command.binding.tabId) return null;
    events.push("fence");
    return async () => { events.push("native"); return true; };
  }, () => events.push("resume-shutdown"));
  assert.equal(await retireBrowserOnlyPageOnChild(parent, command, signal), true);
  assert.deepEqual(events, ["fence", "native", "resume-shutdown"]);
});

it("does not ACK a native failure or allow replayed close requests", async () => {
  const { parent, worker, signal } = pair();
  const command = close();
  const transport = new AbortController();
  let closeCount = 0;
  bindBrowserOnlyPageRetirement(worker, signal, () => async () => { ++closeCount; return false; }, () => transport.abort());
  const a = retireBrowserOnlyPageOnChild(parent, command, transport.signal);
  const b = retireBrowserOnlyPageOnChild(parent, command, transport.signal);
  assert.equal(await a, false);
  assert.equal(await b, false);
  assert.equal(closeCount, 1);
});

it("does not ACK post-revocation proof and still resumes shutdown", async () => {
  const { parent, worker, signal } = pair();
  const command = close();
  const life = new AbortController();
  const proof = Promise.withResolvers<boolean>();
  let finishCount = 0;
  bindBrowserOnlyPageRetirement(worker, life.signal, () => () => proof.promise, () => {
    ++finishCount;
    parent.emit("disconnect");
  });
  const result = retireBrowserOnlyPageOnChild(parent, command, signal);
  await new Promise<void>(resolve => queueMicrotask(resolve));
  life.abort(); proof.resolve(true);
  assert.equal(await result, false);
  assert.equal(finishCount, 1);
});
