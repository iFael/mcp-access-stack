// Loopback WSS test adapter only. Cloudflare's production websocket
// attachment and a real VM2 bootstrap are not configured by this fixture.
import { once } from "node:events";
import type { Server } from "node:https";
import type { ChildProcess } from "node:child_process";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import type { BrowserOnlyInheritedGrant } from "../../../../packages/mcp-core/src/browser-only-inherited-authority.js";
import { createBrowserOnlyInheritedWorkerFrameSource } from "../../../mcp-gateway/src/browser/browser-only-inherited-worker-frame-source.js";
import { readBrowserOnlyWorkerFrame } from "../../../mcp-gateway/src/browser/browser-only-worker-frame-client.js";

const PATH = "/connector?protocol=3";
const MAX_BYTES = 384 * 1024;
type Channel = Parameters<typeof readBrowserOnlyWorkerFrame>[0];
type Packet = { type?: string; requestId?: string; grantId?: string; grant?: BrowserOnlyInheritedGrant; jpeg?: string };
function packet(raw: RawData, max: number): Packet | null {
  if (!Buffer.isBuffer(raw) || raw.byteLength > max) return null;
  try {
    const value: unknown = JSON.parse(raw.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Packet : null;
  } catch { return null; }
}
function send(socket: WebSocket, value: Packet): boolean {
  if (socket.readyState !== WebSocket.OPEN) return false;
  try { socket.send(JSON.stringify(value)); return true; } catch { return false; }
}

export async function openInheritedBWireFixture(server: Server, origin: string, certificate: Buffer) {
  const listener = new WebSocketServer({
    noServer: true, perMessageDeflate: false, maxPayload: 4 * Math.ceil(MAX_BYTES / 3) + 256,
  });
  const admittedPeer = new Promise<WebSocket>(resolve => {
    server.once("upgrade", (request, socket, head) => {
      if (request.url !== PATH) { socket.destroy(); return; }
      listener.handleUpgrade(request, socket, head, resolve);
    });
  });
  const client = new WebSocket(origin.replace(/^https:/u, "wss:") + PATH, {
    ca: certificate, rejectUnauthorized: true, followRedirects: false, perMessageDeflate: false, maxPayload: 4_096,
  });
  const [peer] = await Promise.all([admittedPeer, once(client, "open")]);
  // The fixture server sends requests; frame replies return to this peer.
  // The node client is outbound-only for JPEGs. The server's inbound limit
  // must allow the same bounded JPEG reply (validated before decoding below).
  let attachment: unknown = null;
  const edgeSocket = Object.assign(peer, {
    serializeAttachment(value: unknown) { attachment = value; },
    deserializeAttachment() { return attachment; },
  });
  let active: { grant: BrowserOnlyInheritedGrant; terminal: AbortController } | undefined;
  let source: ReturnType<typeof createBrowserOnlyInheritedWorkerFrameSource> = null;
  let pending: {
    requestId: string; grantId: string; signal: AbortSignal;
    finish(value: Uint8Array<ArrayBuffer> | null): void;
  } | undefined;
  let edgeView: { grantId: string; signal: AbortSignal; stopViewer(): void; canceled(): void } | undefined;
  let afterCapture: (() => Promise<void>) | undefined;
  const stopped = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  function stoppedEvent(id: string) {
    let event = stopped.get(id);
    if (!event) { event = Promise.withResolvers<void>(); stopped.set(id, event); }
    return event;
  }
  function retireGateway() {
    if (active) {
      active.terminal.abort();
      stoppedEvent(active.grant.grantId).resolve();
    }
  }

  client.on("message", (raw, binary) => {
    if (binary) return;
    const message = packet(raw, 4_096);
    if (message?.type === "cancel" && active?.grant.grantId === message.grantId) {
      retireGateway();
      return;
    }
    if (message?.type !== "frame" || !message.grant || !message.requestId || !source) return;
    const g = message.grant;
    if (active?.grant.grantId !== g.grantId) {
      if (active && !active.terminal.signal.aborted) return;
      active = { grant: g, terminal: new AbortController() };
    }
    const operation = active;
    const requestId = message.requestId;
    const view = source;
    void (async () => {
      const jpeg = await view.read({
        grant: operation.grant, requestId, lifetime: operation.terminal.signal,
        stopViewer: () => send(client, { type: "ended", grantId: g.grantId }),
      });
      if (jpeg) await afterCapture?.();
      if (!operation.terminal.signal.aborted) send(client, {
        type: "reply", requestId, grantId: g.grantId,
        ...(jpeg ? { jpeg: Buffer.from(jpeg).toString("base64") } : {}),
      });
    })().catch(() => client.close());
  });

  peer.on("message", (raw, binary) => {
    if (binary) return;
    const message = packet(raw, 4 * Math.ceil(MAX_BYTES / 3) + 256);
    if (message?.type === "ended" && edgeView?.grantId === message.grantId) { edgeView?.stopViewer(); return; }
    const view = pending;
    if (!view || message?.grantId !== view.grantId) return;
    if (message.type !== "reply" || message.requestId !== view.requestId || view.signal.aborted) return;
    if (typeof message.jpeg !== "string" || message.jpeg.length > 4 * Math.ceil(MAX_BYTES / 3)) { view.finish(null); return; }
    const bytes = Buffer.from(message.jpeg, "base64");
    view.finish(bytes.length <= MAX_BYTES ? Uint8Array.from(bytes) : null);
  });
  client.on("error", () => client.terminate());
  peer.on("error", () => peer.terminate());
  client.once("close", () => { retireGateway(); source?.close(); });
  peer.once("close", () => { edgeView?.stopViewer(); pending?.finish(null); });
  return Object.freeze({
    edgeSocket: edgeSocket as unknown as InstanceType<typeof globalThis.WebSocket>,
    mount(child: ChildProcess, channel: Channel, bindingMatches: (grant: BrowserOnlyInheritedGrant) => boolean,
      captured: () => Promise<void>) {
      if (source) throw new Error("Already composed");
      source = createBrowserOnlyInheritedWorkerFrameSource(child, channel, grant => active?.grant === grant &&
        !active.terminal.signal.aborted && client.readyState === WebSocket.OPEN && bindingMatches(grant));
      if (!source) throw new Error("Expected the dedicated inherited B Worker");
      afterCapture = captured;
    },
    frame(grant: BrowserOnlyInheritedGrant, requestId: string, signal: AbortSignal, stopViewer: () => void) {
      if (pending || signal.aborted) return Promise.resolve(null);
      if (!edgeView || edgeView.grantId !== grant.grantId) {
        if (edgeView && !edgeView.signal.aborted) return Promise.resolve(null);
        const canceled = () => {
          send(peer, { type: "cancel", grantId: grant.grantId });
          if (pending?.grantId === grant.grantId) pending.finish(null);
        };
        edgeView = { grantId: grant.grantId, signal, stopViewer, canceled };
        signal.addEventListener("abort", canceled, { once: true });
      } else if (edgeView.signal !== signal) return Promise.resolve(null);
      return new Promise<Uint8Array<ArrayBuffer> | null>(resolve => {
        const finish = (value: Uint8Array<ArrayBuffer> | null) => {
          if (pending?.requestId === requestId) pending = undefined;
          resolve(value);
        };
        pending = { requestId, grantId: grant.grantId, signal, finish };
        if (!send(peer, { type: "frame", requestId, grant })) finish(null);
      });
    },
    whenStopped(grantId: string) { return stoppedEvent(grantId).promise; },
    close() {
      if (edgeView) edgeView.signal.removeEventListener("abort", edgeView.canceled);
      retireGateway();
      source?.close();
      if (peer.readyState !== WebSocket.CLOSED) peer.terminate();
      if (client.readyState !== WebSocket.CLOSED) client.terminate();
      listener.close();
    },
  });
}
