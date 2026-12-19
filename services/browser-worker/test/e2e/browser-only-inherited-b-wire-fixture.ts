// Loopback WSS test adapter only. Cloudflare's production websocket
// attachment and a real VM2 bootstrap are not configured by this fixture.
import { once } from "node:events";
import type { Server } from "node:https";
import type { ChildProcess } from "node:child_process";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import type { BrowserOnlyInheritedGrant } from "../../../../packages/mcp-core/src/browser-only-inherited-authority.js";
import { cancelBrowserOnlySiteOnChild, openBrowserOnlySiteOnChild, parseBrowserOnlySiteOpen, readBrowserOnlyOpenAck,
  type BrowserOnlyOpenCommand, type BrowserOnlyOpenAck } from "../../../../packages/mcp-core/src/browser-only-site-open.js";
import { createBrowserOnlyInheritedWorkerFrameSource } from "../../../mcp-gateway/src/browser/browser-only-inherited-worker-frame-source.js";
import { readBrowserOnlyWorkerFrame } from "../../../mcp-gateway/src/browser/browser-only-worker-frame-client.js";

const PATH = "/connector?protocol=3";
const MAX_BYTES = 384 * 1024;
type Channel = Parameters<typeof readBrowserOnlyWorkerFrame>[0];
type Packet = { type?: string; requestId?: string; grantId?: string; grant?: BrowserOnlyInheritedGrant; jpeg?: string;
  command?: BrowserOnlyOpenCommand; operationId?: string; result?: BrowserOnlyOpenAck | null };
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
  const edgeSocket = Object.assign(peer as unknown as InstanceType<typeof globalThis.WebSocket>, {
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
  let site: { child: ChildProcess; matched(command: BrowserOnlyOpenCommand): boolean } | undefined;
  let siteOpen: { id: string; abort: AbortController } | undefined;
  let siteReply: { id: string; finish(result: BrowserOnlyOpenAck | null): void } | undefined;
  const stopped = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  function stoppedEvent(id: string) {
    let event = stopped.get(id);
    if (!event) { event = Promise.withResolvers<void>(); stopped.set(id, event); }
    return event;
  }
  function retireSite() {
    if (!siteOpen || siteOpen.abort.signal.aborted) return;
    siteOpen.abort.abort();
    // The correlated ACK detaches the sender signal. Cancel explicitly even
    // in the gap before the viewer/frame source exists on this same child.
    if (site) cancelBrowserOnlySiteOnChild(site.child, siteOpen.id);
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
    if (message?.type === "open-cancel") {
      if (siteOpen && message.operationId === siteOpen.id) retireSite();
      return;
    }
    if (message?.type === "open-site") {
      const command = parseBrowserOnlySiteOpen(message.command);
      if (!command || !site || !site.matched(command) || siteOpen) return;
      const { child } = site;
      const opener = { id: command.operationId, abort: new AbortController() };
      siteOpen = opener;
      void openBrowserOnlySiteOnChild(child, command, opener.abort.signal).then(result => {
        if (!opener.abort.signal.aborted) send(client, { type: "open-result", operationId: command.operationId, result });
      }).catch(() => client.close());
      return;
    }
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
    if (message?.type === "open-result") {
      if (!siteReply || siteReply.id !== message.operationId) return;
      const result = readBrowserOnlyOpenAck(message.result);
      siteReply.finish(result?.operationId === message.operationId ? result : null);
      return;
    }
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
  client.once("close", () => { retireSite(); retireGateway(); source?.close(); });
  peer.once("close", () => { siteReply?.finish(null); edgeView?.stopViewer(); pending?.finish(null); });
  return Object.freeze({
    edgeSocket,
    mount(child: ChildProcess, channel: Channel, bindingMatches: (grant: BrowserOnlyInheritedGrant) => boolean,
      captured: () => Promise<void>) {
      if (source) throw new Error("Already composed");
      source = createBrowserOnlyInheritedWorkerFrameSource(child, channel, grant => active?.grant === grant &&
        !active.terminal.signal.aborted && client.readyState === WebSocket.OPEN && bindingMatches(grant));
      if (!source) throw new Error("Expected the dedicated inherited B Worker");
      afterCapture = captured;
    },
    mountOpen(child: ChildProcess, matched: (command: BrowserOnlyOpenCommand) => boolean) {
      if (site) throw new Error("Site opening already composed");
      site = { child, matched };
    },
    openSite(socket: typeof edgeSocket | WebSocket, command: BrowserOnlyOpenCommand, signal: AbortSignal) {
      if (socket !== edgeSocket || signal.aborted || siteReply) return Promise.resolve(null);
      return new Promise<(BrowserOnlyOpenAck & { socket: WebSocket }) | null>(resolve => {
        const abort = () => {
          send(peer, { type: "open-cancel", operationId: command.operationId });
          finish(null);
        };
        const finish = (result: BrowserOnlyOpenAck | null) => {
          if (siteReply?.id !== command.operationId) return;
          siteReply = undefined;
          signal.removeEventListener("abort", abort);
          resolve(result ? { ...result, socket: edgeSocket } : null);
        };
        siteReply = { id: command.operationId, finish };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        else if (!send(peer, { type: "open-site", command })) finish(null);
      });
    },
    abandonOpen(socket: typeof edgeSocket | WebSocket, operationId: string) {
      if (socket === edgeSocket) send(peer, { type: "open-cancel", operationId });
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
      retireSite();
      siteReply?.finish(null);
      retireGateway();
      source?.close();
      if (peer.readyState !== WebSocket.CLOSED) peer.terminate();
      if (client.readyState !== WebSocket.CLOSED) client.terminate();
      listener.close();
    },
  });
}
