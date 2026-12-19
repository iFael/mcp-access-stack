import { EventEmitter } from "node:events";
import { expect, it, jest } from "@jest/globals";
import type WebSocket from "ws";
import {
  encodeBrowserOnlyFrameWire, readBrowserOnlyFrameWire, type BrowserOnlyInheritedGrant,
  type BrowserOnlyOpenAck, type BrowserOnlyOpenCommand,
} from "@vs-code-gpt/shared";
import { serveBrowserOnlyInheritedPeer, type BrowserOnlyInheritedPeerContext } from
  "../../../src/edge/browser-only-inherited-peer.js";

const id = (suffix: number) => "10000000-0000-4000-8000-" + String(suffix).padStart(12, "0");
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const jpeg = Uint8Array.of(255, 216, 1, 2, 255, 217);

function harness(read = jest.fn<BrowserOnlyInheritedPeerContext["worker"]["read"]>(async () => jpeg)) {
  const lifetime = new AbortController();
  const worker = new AbortController();
  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send: jest.fn() });
  const viewSocket = socket as unknown as WebSocket;
  const owner = "fixture-owner";
  const sessionId = id(1);
  const taskId = "task-" + id(2);
  const command: BrowserOnlyOpenCommand = {
    ownerUserId: owner, sessionId, taskId, siteId: "fixture", policyRevision: 7,
    operationId: id(3), registrationId: "registration", runtimeId: "rt_" + id(4), browserEpoch: id(5),
    slotRevision: 1, connectionGeneration: 2, attemptId: "bca_" + id(6),
    expiresAtMs: Date.now() + 5_000, leaseExpiresAtMs: Date.now() + 45_000,
  };
  const ack: BrowserOnlyOpenAck = {
    operationId: id(3), tabId: id(7), selectionRevision: 3,
    tab: {
      tabId: id(7), taskId, lifecycle: "task-scoped", ownership: "mcp", purpose: "fixture",
      protected: true, reusable: false, sticky: true, createdAt: "fixture", lastUsedAt: "fixture",
    },
  };
  const grant: BrowserOnlyInheritedGrant = {
    purpose: "view-frame", grantId: id(8), ownerUserId: owner, sessionRef: "fixture-view-session", taskId,
    registrationId: command.registrationId, slotId: "auxiliary", slotRevision: command.slotRevision,
    runtimeId: command.runtimeId, browserEpoch: command.browserEpoch, connectionGeneration: command.connectionGeneration,
    attemptId: command.attemptId, tabId: ack.tabId, selectionRevision: ack.selectionRevision,
    expiresAtMs: Date.now() + 20_000, leaseExpiresAtMs: command.leaseExpiresAtMs,
  };
  const site = {
    open: jest.fn<BrowserOnlyInheritedPeerContext["site"]["open"]>(async () => ack), cancel: jest.fn(),
    authorizeOpen: jest.fn<BrowserOnlyInheritedPeerContext["site"]["authorizeOpen"]>(() => true),
    authorizeFrame: jest.fn<BrowserOnlyInheritedPeerContext["site"]["authorizeFrame"]>(g => g.sessionRef === grant.sessionRef),
  };
  const context: BrowserOnlyInheritedPeerContext = {
    lifetime: lifetime.signal, worker: { read, signal: worker.signal },
    binding: { ownerUserId: owner, sessionId, taskId }, site,
  };
  const wire = (packet: string, binary = false) => socket.emit("message", Buffer.from(packet), binary);
  const open = (request = command) => wire(JSON.stringify({ type: "open-site", command: request }));
  const frame = (request = grant, requestId = id(9)) => wire(encodeBrowserOnlyFrameWire({ type: "frame", version: 1, grant: request, requestId }));
  return { lifetime, worker, socket, viewSocket, read, site, context, command, ack, grant, wire, open, frame };
}

it("default OFF, and denies an unrelated or locally unauthorized open before Worker action", async () => {
  const h = harness();
  expect(serveBrowserOnlyInheritedPeer(h.viewSocket)).toBeNull();
  h.open();
  h.frame();
  expect(h.site.open).not.toHaveBeenCalled();
  const stop = serveBrowserOnlyInheritedPeer(h.viewSocket, h.context);
  expect(stop).not.toBeNull();
  expect(serveBrowserOnlyInheritedPeer(h.viewSocket, h.context)).toBeNull();
  h.frame();
  h.open({ ...h.command, taskId: "task-" + id(15) });
  expect(h.site.authorizeOpen).not.toHaveBeenCalled();
  h.site.authorizeOpen.mockReturnValue(false);
  h.open();
  await tick();
  expect(h.site.open).not.toHaveBeenCalled();
  expect(h.read).not.toHaveBeenCalled();
  expect(h.socket.send).not.toHaveBeenCalled();
  stop?.();
});

it("uses the authorized opened tab and lease, refusing mismatched selection and duplicate requests", async () => {
  const h = harness();
  const stop = serveBrowserOnlyInheritedPeer(h.viewSocket, h.context);
  try {
    h.open();
    await tick();
    expect(h.socket.send).toHaveBeenCalledWith(
      expect.stringContaining('"type":"open-result"'), expect.any(Function));
    h.frame({ ...h.grant, connectionGeneration: 3 });
    h.frame({ ...h.grant, selectionRevision: 4 });
    h.frame({ ...h.grant, sessionRef: "foreign-view-session" });
    h.wire(" ".repeat(4097));
    h.wire(encodeBrowserOnlyFrameWire({ type: "frame", version: 1, grant: h.grant, requestId: id(9) }), true);
    expect(h.read).not.toHaveBeenCalled();
    h.frame();
    await tick();
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(readBrowserOnlyFrameWire(String(h.socket.send.mock.calls[1]?.[0]))).toMatchObject({
      type: "reply", requestId: id(9), grantId: h.grant.grantId, jpeg: Buffer.from(jpeg).toString("base64"),
    });
    h.open({ ...h.command, operationId: id(16) });
    h.frame();
    await tick();
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.site.open).toHaveBeenCalledTimes(1);
  } finally { stop?.(); }
});

it("discards a held JPEG after the local authorization fence or exact Edge grant is revoked", async () => {
  for (const revoke of ["local", "wire"] as const) {
    const capture = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
    const h = harness(jest.fn<BrowserOnlyInheritedPeerContext["worker"]["read"]>(() => capture.promise));
    const stop = serveBrowserOnlyInheritedPeer(h.viewSocket, h.context);
    try {
      h.open();
      await tick();
      h.frame();
      expect(h.read).toHaveBeenCalledTimes(1);
      if (revoke === "local") h.site.authorizeFrame.mockReturnValue(false);
      else h.wire(encodeBrowserOnlyFrameWire({ type: "cancel", version: 1, grantId: h.grant.grantId }));
      capture.resolve(jpeg);
      await tick();
      expect(h.socket.send.mock.calls.some(call => String(call[0]).includes('"jpeg":'))).toBe(false);
      expect(h.read.mock.calls[0]?.[0].lifetime.aborted).toBe(true);
      if (revoke === "wire") h.frame(h.grant, id(10));
      else expect(h.socket.send).toHaveBeenCalledWith(expect.stringContaining('"type":"ended"'), expect.any(Function));
      expect(h.read).toHaveBeenCalledTimes(1);
      h.wire(JSON.stringify({ type: "open-cancel", operationId: h.command.operationId }));
      expect(h.site.cancel).toHaveBeenCalledTimes(1);
      expect(h.site.cancel).toHaveBeenCalledWith(h.command.operationId);
    } finally { stop?.(); }
  }
});

it("does not send late open ACK after socket close or an authorization change", async () => {
  for (const change of ["socket", "local"] as const) {
    const result = Promise.withResolvers<BrowserOnlyOpenAck>();
    const h = harness();
    h.site.open.mockReturnValue(result.promise);
    const stop = serveBrowserOnlyInheritedPeer(h.viewSocket, h.context);
    try {
      h.open();
      expect(h.site.open).toHaveBeenCalledTimes(1);
      if (change === "socket") h.socket.emit("close");
      else h.site.authorizeOpen.mockReturnValue(false);
      result.resolve(h.ack);
      await tick();
      expect(h.site.cancel).toHaveBeenCalledTimes(1);
      expect(h.socket.send).not.toHaveBeenCalled();
    } finally { stop?.(); }
  }
});
