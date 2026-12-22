import { EventEmitter } from "node:events";
import { expect, it, jest } from "@jest/globals";
import {
  createBrowserOnlyPassiveTabsReceiver, createBrowserOnlyPassiveTabsSender, projectBrowserOnlyPassiveTabsBinding,
} from "../src/browser-only-tabs-ipc.js";
import type { BrowserOnlyOpenCommand } from "../src/browser-only-site-open.js";

const id = (tail: number) => "10000000-0000-4000-8000-" + String(tail).padStart(12, "0");
const refs = ["grouped_opaque-ref"];
const binding = () => projectBrowserOnlyPassiveTabsBinding({
  operationId: id(1), ownerUserId: "owner-fixture", sessionId: id(2), taskId: "task-" + id(3),
  registrationId: "registration", slotRevision: 3, runtimeId: "rt_" + id(4), browserEpoch: id(5),
  connectionGeneration: 4, attemptId: "bca_" + id(6), policyRevision: 2,
  expiresAtMs: Date.now() + 2_000, leaseExpiresAtMs: Date.now() + 60_000, siteId: "unused",
} satisfies BrowserOnlyOpenCommand);
class Endpoint extends EventEmitter {
  connected = true;
  peer?: Endpoint;
  send = jest.fn((message: object, callback?: (error: Error | null) => void) => {
    if (!this.peer?.connected) { callback?.(new Error("closed")); return false; }
    const peer = this.peer;
    queueMicrotask(() => peer.emit("message", structuredClone(message)));
    return true;
  });
}
function link() {
  const child = new Endpoint(), parent = new Endpoint();
  child.peer = parent; parent.peer = child;
  return { child, parent, lifetime: new AbortController() };
}

it("returns only the scoped opaque snapshot; absent, altered or expired authority is unavailable", async () => {
  const { child, parent, lifetime } = link();
  const selected = binding();
  const read = jest.fn((candidate: typeof selected) => JSON.stringify(selected) === JSON.stringify(candidate) ? refs : null);
  const stop = createBrowserOnlyPassiveTabsReceiver(child, lifetime.signal, read);
  const allows = jest.fn(() => true);
  const port = createBrowserOnlyPassiveTabsSender(parent, lifetime.signal, allows);
  if (!stop || !port) throw new Error("Expected inherited private ports");
  try {
    await expect(port.read(selected, lifetime.signal)).resolves.toEqual(refs);
    await expect(port.read({ ...selected, policyRevision: 7 }, lifetime.signal)).resolves.toBeNull();
    await expect(port.read({ ...selected, leaseExpiresAtMs: Date.now() - 1 }, lifetime.signal)).resolves.toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
    allows.mockReturnValue(false);
    await expect(port.read(selected, lifetime.signal)).resolves.toBeNull();
    expect(parent.send).toHaveBeenCalledTimes(2);
  } finally { port.close(); stop(); }
});

it("rejects mismatched, malformed or late replies and does not queue another read", async () => {
  const { child, parent, lifetime } = link();
  const selected = binding();
  let allowed = true;
  const port = createBrowserOnlyPassiveTabsSender(parent, lifetime.signal, () => allowed);
  if (!port) throw new Error("Expected inherited private port");
  try {
    const pending = port.read(selected, lifetime.signal);
    await expect(port.read(selected, lifetime.signal)).resolves.toBeNull();
    const [request] = parent.send.mock.calls[0]! as [{ requestId: string }];
    child.send({ type: "mcp:browser-only-tabs:reply", requestId: id(999), tabRefs: refs });
    allowed = false;
    child.send({ type: "mcp:browser-only-tabs:reply", requestId: request.requestId, tabRefs: refs });
    await expect(pending).resolves.toBeNull();
    allowed = true;
    const malformed = port.read(selected, lifetime.signal);
    const [second] = parent.send.mock.calls[1]! as [{ requestId: string }];
    child.send({ type: "mcp:browser-only-tabs:reply", requestId: second.requestId, tabRefs: ["https://example.invalid/"] });
    await expect(malformed).resolves.toBeNull();
    expect(parent.send).toHaveBeenCalledTimes(2);
  } finally { port.close(); }
});
