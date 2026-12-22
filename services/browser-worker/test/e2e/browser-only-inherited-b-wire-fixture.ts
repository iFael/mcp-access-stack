// Loopback WSS test adapter only. Cloudflare's production websocket
// attachment and a real VM2 bootstrap are not configured by this fixture.
import { on, once } from "node:events";
import type { Server } from "node:https";
import type { ChildProcess } from "node:child_process";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import type { BrowserOnlyInheritedGrant } from "../../../../packages/mcp-core/src/browser-only-inherited-authority.js";
import { decodeBrowserOnlyJpeg, encodeBrowserOnlyFrameWire, MAX_BROWSER_ONLY_FRAME_WIRE_BYTES, readBrowserOnlyFrameWire } from
  "../../../../packages/mcp-core/src/browser-only-frame-wire.js";
import { cancelBrowserOnlySiteOnChild, openBrowserOnlySiteOnChild, parseBrowserOnlySiteOpen, readBrowserOnlyOpenAck,
  type BrowserOnlyOpenCommand, type BrowserOnlyOpenAck } from "../../../../packages/mcp-core/src/browser-only-site-open.js";
import { createBrowserOnlyInheritedWorkerFrameSource } from "../../../mcp-gateway/src/browser/browser-only-inherited-worker-frame-source.js";
import { readBrowserOnlyWorkerFrame } from "../../../mcp-gateway/src/browser/browser-only-worker-frame-client.js";
import { attachBrowserOnlyTabsDriver } from "../../../mcp-gateway/src/edge/browser-only-tabs-driver.js";
import { serveBrowserOnlyInheritedPeer, type BrowserOnlyInheritedPeerContext } from "../../../mcp-gateway/src/edge/browser-only-inherited-peer.js";
import { createBrowserOnlyPassiveTabsSender, projectBrowserOnlyPassiveTabsBinding } from
  "../../../../packages/mcp-core/src/browser-only-tabs-ipc.js";

const PATH = "/connector?protocol=3";
type Channel = Parameters<typeof readBrowserOnlyWorkerFrame>[0];
type Packet = { type?: string; command?: BrowserOnlyOpenCommand; operationId?: string; result?: BrowserOnlyOpenAck | null };
function packet(raw: RawData, max: number): Packet | null {
  if (!Buffer.isBuffer(raw) || raw.byteLength > max) return null;
  try {
    const value: unknown = JSON.parse(raw.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Packet : null;
  } catch { return null; }
}
function send(socket: WebSocket, value: Packet | string): boolean {
  if (socket.readyState !== WebSocket.OPEN) return false;
  try { socket.send(typeof value === "string" ? value : JSON.stringify(value)); return true; } catch { return false; }
}

export async function openInheritedBWireFixture(server: Server, origin: string, certificate: Buffer) {
  const listener = new WebSocketServer({
    noServer: true, perMessageDeflate: false, maxPayload: MAX_BROWSER_ONLY_FRAME_WIRE_BYTES,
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
  let receiveNativeFrame: ((text: string) => Promise<void>) | undefined;
  let productPeer: ReturnType<typeof serveBrowserOnlyInheritedPeer> | undefined;
  let site: { child: ChildProcess; matched(command: BrowserOnlyOpenCommand): boolean } | undefined;
  let siteOpen: { id: string; command: BrowserOnlyOpenCommand; accepted: boolean; abort: AbortController } | undefined;
  const tabsLifetime = new AbortController();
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
    if (productPeer || binary) return;
    const message = packet(raw, 4_096);
    if (message?.type === "open-cancel") {
      if (siteOpen && message.operationId === siteOpen.id) retireSite();
      return;
    }
    if (message?.type === "open-site") {
      const command = parseBrowserOnlySiteOpen(message.command);
      if (!command || !site || !site.matched(command) || siteOpen) return;
      const { child } = site;
      const opener = { id: command.operationId, command, accepted: false, abort: new AbortController() };
      siteOpen = opener;
      void openBrowserOnlySiteOnChild(child, command, opener.abort.signal).then(result => {
        if (!opener.abort.signal.aborted) {
          opener.accepted = result !== null;
          send(client, { type: "open-result", operationId: command.operationId, result });
        }
      }).catch(() => client.close());
      return;
    }
    const frame = Buffer.isBuffer(raw) ? readBrowserOnlyFrameWire(raw.toString("utf8")) : null;
    if (frame?.type === "cancel" && active?.grant.grantId === frame.grantId) {
      retireGateway();
      return;
    }
    if (frame?.type !== "frame" || !source) return;
    const g = frame.grant;
    if (active?.grant.grantId !== g.grantId) {
      if (active && !active.terminal.signal.aborted) return;
      active = { grant: g, terminal: new AbortController() };
    } else if (JSON.stringify(active.grant) !== JSON.stringify(g)) return;
    const operation = active;
    const requestId = frame.requestId;
    const view = source;
    void (async () => {
      const jpeg = await view.read({
        grant: operation.grant, requestId, lifetime: operation.terminal.signal,
        stopViewer: () => send(client, encodeBrowserOnlyFrameWire({ type: "ended", version: 1, grantId: g.grantId })),
      });
      if (jpeg) await afterCapture?.();
      if (!operation.terminal.signal.aborted) send(client, encodeBrowserOnlyFrameWire({
        type: "reply", version: 1, requestId, grantId: g.grantId,
        ...(jpeg ? { jpeg: Buffer.from(jpeg).toString("base64") } : {}),
      }));
    })().catch(() => client.close());
  });

  peer.on("message", (raw, binary) => {
    if (binary) return;
    if (productPeer && receiveNativeFrame && Buffer.isBuffer(raw)) {
      void receiveNativeFrame(raw.toString("utf8")).catch(() => peer.close());
      return;
    }
    const message = packet(raw, 16_384);
    if (message?.type === "open-result") {
      if (!siteReply || siteReply.id !== message.operationId) return;
      const result = readBrowserOnlyOpenAck(message.result);
      siteReply.finish(result?.operationId === message.operationId ? result : null);
      return;
    }
    if (!Buffer.isBuffer(raw)) return;
    const text = raw.toString("utf8");
    if (receiveNativeFrame) { void receiveNativeFrame(text).catch(() => peer.close()); return; }
    const frame = readBrowserOnlyFrameWire(text);
    if (frame?.type === "ended" && edgeView?.grantId === frame.grantId) { edgeView.stopViewer(); return; }
    const view = pending;
    if (!view || frame?.type !== "reply" || frame.grantId !== view.grantId ||
        frame.requestId !== view.requestId || view.signal.aborted) return;
    view.finish(decodeBrowserOnlyJpeg(frame.jpeg));
  });
  client.on("error", () => client.terminate());
  peer.on("error", () => peer.terminate());
  client.once("close", () => { tabsLifetime.abort(); retireSite(); retireGateway(); source?.close(); });
  peer.once("close", () => { siteReply?.finish(null); edgeView?.stopViewer(); pending?.finish(null); });
  return Object.freeze({
    edgeSocket,
    // Keep all application dispatch in the actual Gateway peer. The fixture
    // supplies only the loopback socket and the already prepared child's scope.
    async mountProductPeer(context: BrowserOnlyInheritedPeerContext, receive: (text: string) => Promise<void>,
      lease: Readonly<{ attemptId: string; browserEpoch: string; connectionGeneration: number; slotRevision: number }>) {
      if (productPeer || source || site || receiveNativeFrame) throw new Error("Already composed");
      productPeer = serveBrowserOnlyInheritedPeer(client, context);
      if (!productPeer) throw new Error("Expected the production B Gateway peer");
      const announced = Promise.withResolvers<void>();
      const { attemptId, browserEpoch, connectionGeneration, slotRevision } = lease;
      const ready = JSON.stringify({ type: "scope-ready", ...context.binding,
        attemptId, browserEpoch, connectionGeneration, slotRevision });
      receiveNativeFrame = async text => {
        await receive(text);
        if (text === ready) announced.resolve();
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!send(client, ready)) throw new Error("Unable to announce the prepared B scope");
        await Promise.race([announced.promise, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Timed out announcing the prepared B scope")), 2_000);
        })]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      return productPeer;
    },
    mountNativeFrames(receive: (text: string) => Promise<void>) {
      if (receiveNativeFrame) throw new Error("Already composed");
      receiveNativeFrame = receive;
    },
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
      const tabs = createBrowserOnlyPassiveTabsSender(child, tabsLifetime.signal, candidate => !!siteOpen?.accepted &&
        !siteOpen.abort.signal.aborted && matched(siteOpen.command) &&
        JSON.stringify(candidate) === JSON.stringify(projectBrowserOnlyPassiveTabsBinding(siteOpen.command)));
      if (!tabs) throw new Error("Expected the actual child passive IPC");
      attachBrowserOnlyTabsDriver(client, async signal => {
        const opened = siteOpen;
        if (!opened?.accepted || opened.abort.signal.aborted || !matched(opened.command)) throw new Error("No local B task");
        const result = await tabs.read(projectBrowserOnlyPassiveTabsBinding(opened.command),
          AbortSignal.any([signal, opened.abort.signal]));
        if (!result) throw new Error("No passive snapshot");
        return result;
      }, { signal: tabsLifetime.signal });
    },
    async probeForeignTabsTask() {
      if (!site || !siteOpen?.accepted) throw new Error("Expected the already opened fixture task");
      const child = site.child;
      const requestId = crypto.randomUUID();
      const binding = { ...projectBrowserOnlyPassiveTabsBinding(siteOpen.command), taskId: "task-" + crypto.randomUUID() };
      const replies = on(child, "message", { signal: AbortSignal.timeout(2_000) });
      try {
        if (!child.send({ type: "mcp:browser-only-tabs:request", requestId, binding })) {
          throw new Error("The fixture child did not accept the passive request");
        }
        for await (const [packet] of replies) {
          const reply = packet as { type?: string; requestId?: string; tabRefs?: unknown };
          if (reply?.type === "mcp:browser-only-tabs:reply" && reply.requestId === requestId) return reply.tabRefs;
        }
        throw new Error("Expected a refusal on the exact fixture child");
      } finally { await replies.return?.(); }
    },
    openSite(socket: unknown, command: BrowserOnlyOpenCommand, signal: AbortSignal) {
      if (socket !== edgeSocket || signal.aborted || siteReply) return Promise.resolve(null);
      return new Promise<(BrowserOnlyOpenAck & { socket: typeof edgeSocket }) | null>(resolve => {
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
    abandonOpen(socket: unknown, operationId: string) {
      if (socket === edgeSocket) send(peer, { type: "open-cancel", operationId });
    },
    frame(grant: BrowserOnlyInheritedGrant, requestId: string, signal: AbortSignal, stopViewer: () => void) {
      if (pending || signal.aborted) return Promise.resolve(null);
      if (!edgeView || edgeView.grantId !== grant.grantId) {
        if (edgeView && !edgeView.signal.aborted) return Promise.resolve(null);
        const canceled = () => {
          send(peer, encodeBrowserOnlyFrameWire({ type: "cancel", version: 1, grantId: grant.grantId }));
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
        if (!send(peer, encodeBrowserOnlyFrameWire({ type: "frame", version: 1, requestId, grant }))) finish(null);
      });
    },
    whenStopped(grantId: string) { return stoppedEvent(grantId).promise; },
    close() {
      productPeer?.();
      tabsLifetime.abort();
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
