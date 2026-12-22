import WebSocket, { type RawData } from "ws";
import {
  createBrowserOnlyPhaseRelay, createBrowserOnlyPhaseWireChannel,
  decodeBrowserOnlyJpeg, encodeBrowserOnlyFrameWire, MAX_BROWSER_ONLY_FRAME_WIRE_BYTES, MAX_BROWSER_ONLY_JPEG_BYTES,
  matchBrowserOnlyDesktopBinding, parseBrowserOnlyDesktopWire, parseBrowserOnlySiteOpen,
  projectBrowserOnlyPassiveTabsBinding, readBrowserOnlyFrameWire, readBrowserOnlyOpenAck,
  createBrowserOnlyCloseLatch, readBrowserOnlyCloseSite, readBrowserOnlyCloseSiteV2,
  encodeBrowserOnlyCloseResultV2, sameBrowserOnlyMemberLease,
  type BrowserOnlyCloseCommand, type BrowserOnlyCloseCommandV2,
  type BrowserOnlyDesktopWireRequest, type BrowserOnlyDesktopWireResult,
  type BrowserOnlyInheritedGrant, type BrowserOnlyOpenAck, type BrowserOnlyOpenCommand,
} from "@vs-code-gpt/shared";
import type { launchBrowserOnlyInstalledWorker } from "../browser/browser-only-installed-worker.js";
import type { BrowserOnlyEarlyMessageDrain } from "./browser-only-wss-transport.js";
import { attachBrowserOnlyTabsDriver } from "./browser-only-tabs-driver.js";

type InstalledWorker = NonNullable<Awaited<ReturnType<typeof launchBrowserOnlyInstalledWorker>>>;
type Worker = Pick<InstalledWorker, "read" | "signal"> & Partial<Pick<InstalledWorker, "listTabs" | "observePhase" | "desktopInput">>;
export type BrowserOnlyPassiveTabsRead = (signal: AbortSignal) => Promise<readonly string[] | null>;
type PeerHandle = (() => void) & Readonly<{ listTabs: BrowserOnlyPassiveTabsRead }>;
type Opened = Readonly<{ command: BrowserOnlyOpenCommand; ack: BrowserOnlyOpenAck }>;
export type BrowserOnlyInheritedPeerContext = Readonly<{
  // Supplied only by the trusted local composition for this admitted B socket/Worker.
  lifetime: AbortSignal;
  binding: Readonly<{ ownerUserId: string; sessionId: string; taskId: string }>;
  worker: Worker;
  // Independent deployment authority, not a viewer/open grant or a WSS opcode.
  authorizeTabs?(opened: Opened): boolean;
  close?: Readonly<{
    begin(): boolean;
    page(command: BrowserOnlyCloseCommand, signal: AbortSignal): Promise<boolean>;
    reaped(signal: AbortSignal): Promise<boolean>;
    off(signal: AbortSignal): Promise<boolean>;
    failed(): void;
  }>;
  closeV2?: Readonly<{
    beginLast(): boolean;
    page(command: BrowserOnlyCloseCommandV2, signal: AbortSignal): Promise<boolean>;
    reaped(signal: AbortSignal): Promise<boolean>;
    off(signal: AbortSignal): Promise<boolean>;
    failed(): void;
  }>;
  site: Readonly<{
    // Backed by protected live state, never by data from the socket or viewer cookie.
    authorizeOpen(command: BrowserOnlyOpenCommand): boolean;
    open(command: BrowserOnlyOpenCommand, signal: AbortSignal): Promise<BrowserOnlyOpenAck | null>;
    cancel(operationId: string): void;
    fenceMember?(command: BrowserOnlyCloseCommandV2): boolean;
    authorizeFrame(grant: BrowserOnlyInheritedGrant, opened: Opened): boolean;
    // Protected local authority is an additional veto, not a desktop grant.
    // Only the admitted Edge B wire can carry the external PoP decision.
    authorizeDesktop?(request: BrowserOnlyDesktopWireRequest, opened: Opened): boolean;
  }>;
}>;

const MAX_INBOUND_BYTES = 4_096;
const MAX_VIEW_GRANTS = 128;
const MAX_REQUESTS_PER_GRANT = 512;
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const serving = new WeakSet<WebSocket>();

function readOpenEnvelope(text: string): { type: "open-site"; command: BrowserOnlyOpenCommand } |
  { type: "open-cancel"; operationId: string } | null {
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).length !== 2 || JSON.stringify(value) !== text || !("type" in value)) return null;
    if (value.type === "open-cancel" && "operationId" in value && typeof value.operationId === "string" &&
        value.operationId.length === 36) return { type: value.type, operationId: value.operationId };
    if (value.type === "open-site" && "command" in value) {
      const command = parseBrowserOnlySiteOpen(value.command);
      if (command) return { type: value.type, command };
    }
  } catch { /* Malformed, out of scope, or expired. */ }
  return null;
}

/** Mount only on the outbound socket returned by the successful admitted B
 * bootstrap. This function does not connect, discover a Worker or grant access. */
export function serveBrowserOnlyInheritedPeer(socket: WebSocket, context?: BrowserOnlyInheritedPeerContext,
  drainEarly?: BrowserOnlyEarlyMessageDrain): PeerHandle | null {
  if (!context || serving.has(socket) || socket.readyState !== WebSocket.OPEN || context.lifetime.aborted ||
      context.worker.signal.aborted || typeof context.worker.read !== "function" ||
      typeof context.site?.authorizeOpen !== "function" || typeof context.site.authorizeFrame !== "function" ||
      typeof context.site.open !== "function" || typeof context.site.cancel !== "function") return null;
  const { lifetime, site, worker, authorizeTabs, close, closeV2 } = context;
  if (close && closeV2) return null;
  const { ownerUserId, sessionId, taskId } = context.binding;
  if (!ownerUserId || !sessionId || !taskId) return null;
  serving.add(socket);
  let closed = false;
  let closing = false;
  const usedOpens = new Set<string>();
  const usedCloses = new Set<string>();
  let initial: BrowserOnlyOpenCommand | undefined;
  let closingMember: SiteOperation | undefined;
  type SiteOperation = {
    command: BrowserOnlyOpenCommand; startedAt: number; abort: AbortController;
    timeout: ReturnType<typeof setTimeout>; opened?: Opened;
  };
  type ActiveView = {
    grant: BrowserOnlyInheritedGrant; identity: string; abort: AbortController;
    timeout: ReturnType<typeof setTimeout>; seen: Set<string>; reading: boolean;
  };
  const operations = new Map<string, SiteOperation>();
  const anchor = () => [...operations.values()].find(member => member.opened !== undefined);
  const lookupPage = (tabId: string, revision: number) => [...operations.values()].find(member =>
    member.opened?.ack.tabId === tabId && member.opened.ack.selectionRevision === revision);
  const admitted = (member: SiteOperation) => operations.get(member.command.operationId) === member;
  let acting: BrowserOnlyDesktopWireRequest | undefined;
  let active: ActiveView | undefined;
  let tabsDriver: ReturnType<typeof attachBrowserOnlyTabsDriver> | undefined;
  const phaseChannel = createBrowserOnlyPhaseWireChannel(live, send);
  let stopPhase: (() => void) | null = null;
  const grants = new Set<string>();

  function live(): boolean {
    return !closed && !closing && !lifetime.aborted && !worker.signal.aborted && socket.readyState === WebSocket.OPEN;
  }
  const onWorkerEnd = () => { if (!closing) stop(); };
  function send(payload: string): boolean {
    if (!live() || Buffer.byteLength(payload) > MAX_BROWSER_ONLY_FRAME_WIRE_BYTES ||
        socket.bufferedAmount > MAX_BROWSER_ONLY_FRAME_WIRE_BYTES) return false;
    try { socket.send(payload, error => { if (error) stop(); }); return true; } catch { stop(); return false; }
  }
  function endView(view: ActiveView, notify: boolean) {
    if (active !== view) return;
    active = undefined;
    clearTimeout(view.timeout);
    view.abort.abort();
    if (notify) send(encodeBrowserOnlyFrameWire({ type: "ended", version: 1, grantId: view.grant.grantId }));
  }
  function endSite(prior: SiteOperation, notify: boolean) {
    if (!admitted(prior)) return;
    operations.delete(prior.command.operationId);
    clearTimeout(prior.timeout);
    if (active && prior.opened?.ack.tabId === active.grant.tabId) endView(active, notify);
    prior.abort.abort();
    try { site.cancel(prior.command.operationId); } catch { stop(); }
  }
  function stop() {
    if (closed) return;
    closed = true;
    lifetime.removeEventListener("abort", stop);
    worker.signal.removeEventListener("abort", onWorkerEnd);
    socket.off("message", receive);
    socket.off("close", stop);
    tabsDriver?.();
    stopPhase?.();
    // Retain the blocking WeakSet entry for this socket, even after disposal.
    for (const member of operations.values()) endSite(member, false);
    if (active) endView(active, false);
  }
  function canOpen(command: BrowserOnlyOpenCommand): boolean {
    if (!live() || command.ownerUserId !== ownerUserId || command.sessionId !== sessionId || command.taskId !== taskId ||
        Date.now() >= command.expiresAtMs) return false;
    try { return site.authorizeOpen(command) === true && live(); } catch { return false; }
  }
  function canFrame(current: SiteOperation, grant: BrowserOnlyInheritedGrant): boolean {
    const opened = current.opened;
    const cmd = current.command;
    const now = Date.now();
    if (!live() || !admitted(current) || !opened || current.abort.signal.aborted ||
        now < current.startedAt || now >= grant.expiresAtMs || now >= cmd.leaseExpiresAtMs ||
        grant.ownerUserId !== ownerUserId || grant.taskId !== taskId || grant.registrationId !== cmd.registrationId ||
        grant.slotRevision !== cmd.slotRevision || grant.runtimeId !== cmd.runtimeId || grant.browserEpoch !== cmd.browserEpoch ||
        grant.attemptId !== cmd.attemptId || grant.connectionGeneration !== cmd.connectionGeneration ||
        grant.leaseExpiresAtMs !== cmd.leaseExpiresAtMs || grant.tabId !== opened.ack.tabId ||
        grant.selectionRevision !== opened.ack.selectionRevision) return false;
    try { return site.authorizeFrame(grant, opened) === true && live() && admitted(current); } catch { return false; }
  }
  function startSite(command: BrowserOnlyOpenCommand) {
    if (closingMember || !canOpen(command) || usedOpens.has(command.operationId) ||
        usedOpens.size >= (closeV2 ? 4 : 1) || operations.size >= (closeV2 ? 2 : 1) ||
        [...operations.values()].some(member => !member.opened) ||
        (closeV2 && (!command.originSha256 || initial && (!operations.size || !sameBrowserOnlyMemberLease(initial, command))))) return;
    usedOpens.add(command.operationId);
    initial ??= command;
    const current: SiteOperation = {
      command, startedAt: Date.now(), abort: new AbortController(),
      timeout: setTimeout(() => endSite(current, true), Math.max(0, command.expiresAtMs - Date.now())),
    };
    current.timeout.unref();
    operations.set(command.operationId, current);
    void (async () => {
      if (!canOpen(command) || !admitted(current)) { endSite(current, false); return; }
      const ack = readBrowserOnlyOpenAck(await site.open(command, current.abort.signal));
      if (!live() || !admitted(current) || current.abort.signal.aborted) return;
      if (Date.now() < current.startedAt || !canOpen(command)) { endSite(current, true); return; }
      const valid = ack?.operationId === command.operationId && ack.tab.taskId === taskId &&
        ack.tab.purpose === command.siteId ? ack : null;
      if (valid) {
        current.opened = Object.freeze({ command, ack: valid });
        clearTimeout(current.timeout);
        current.timeout = setTimeout(() => endSite(current, true), Math.max(0, command.leaseExpiresAtMs - Date.now()));
        current.timeout.unref();
      }
      if (!send(JSON.stringify({ type: "open-result", operationId: command.operationId, result: valid })) || !valid) {
        endSite(current, true);
      }
    })().catch(() => endSite(current, true));
  }
  function startFrame(grant: BrowserOnlyInheritedGrant, requestId: string) {
    const current = lookupPage(grant.tabId, grant.selectionRevision);
    if (!current || !canFrame(current, grant)) {
      if (active?.grant.grantId === grant.grantId) endView(active, true);
      return;
    }
    const identity = JSON.stringify(grant);
    let view = active;
    if (!view) {
      if (grants.has(grant.grantId) || grants.size >= MAX_VIEW_GRANTS) return;
      grants.add(grant.grantId);
      const created: ActiveView = {
        grant, identity, abort: new AbortController(), seen: new Set(), reading: false,
        timeout: setTimeout(() => endView(created, true), Math.max(0, grant.expiresAtMs - Date.now())),
      };
      created.timeout.unref();
      active = created;
      view = created;
    }
    if (view.identity !== identity || view.reading || view.seen.has(requestId) ||
        view.seen.size >= MAX_REQUESTS_PER_GRANT) return;
    const selected = view;
    selected.seen.add(requestId);
    selected.reading = true;
    const currentView = () => active === selected && !selected.abort.signal.aborted && canFrame(current, selected.grant);
    void (async () => {
      if (!currentView()) { endView(selected, true); return; }
      const bytes = await worker.read({
        grant: selected.grant, requestId, lifetime: selected.abort.signal, stopViewer: () => endView(selected, true),
      });
      if (!currentView()) { endView(selected, true); return; }
      const encoded = bytes && bytes.byteLength <= MAX_BROWSER_ONLY_JPEG_BYTES ? Buffer.from(bytes).toString("base64") : undefined;
      const jpeg = decodeBrowserOnlyJpeg(encoded) ? encoded : undefined;
      if (!currentView() || !send(encodeBrowserOnlyFrameWire({
        type: "reply", version: 1, requestId, grantId: selected.grant.grantId, ...(jpeg ? { jpeg } : {}),
      }))) endView(selected, true);
    })().catch(() => endView(selected, true)).finally(() => { selected.reading = false; });
  }
  function startDesktop(request: BrowserOnlyDesktopWireRequest) {
    const selected = operations.get(request.binding.operationId);
    const opened = selected?.opened;
    const apply = worker.desktopInput?.bind(worker);
    const authorize = site.authorizeDesktop?.bind(site);
    if (acting || !selected || !opened || !apply || !authorize) return;
    const { command, ack } = opened;
    const { originSha256, ownerUserId, registrationId, runtimeId, browserEpoch, operationId, attemptId,
      sessionId, taskId, slotRevision, connectionGeneration, policyRevision, siteId, leaseExpiresAtMs } = command;
    if (!originSha256 || !matchBrowserOnlyDesktopBinding(request.binding, {
      originSha256, ownerUserId, registrationId, runtimeId, browserEpoch, operationId, attemptId,
      sessionId, taskId, slotRevision, connectionGeneration, policyRevision, siteId, leaseExpiresAtMs,
      tabId: ack.tabId, selectionRevision: ack.selectionRevision,
    })) return;
    const deadline = Date.now();
    if (deadline < selected.startedAt || deadline >= request.expiresAtMs || deadline >= leaseExpiresAtMs) return;
    const terminal = AbortSignal.any([lifetime, worker.signal, selected.abort.signal,
      AbortSignal.timeout(request.expiresAtMs - deadline)]);
    const current = () => {
      const now = Date.now();
      if (terminal.aborted || !live() || !admitted(selected) || selected.opened !== opened ||
          now < deadline || now >= request.expiresAtMs || now >= leaseExpiresAtMs) return false;
      try {
        return authorize(request, opened) === true && !terminal.aborted && live() &&
          admitted(selected) && selected.opened === opened && Date.now() < request.expiresAtMs;
      } catch { return false; }
    };
    if (!current()) return;
    acting = request;
    void (async () => {
      const status = await apply(request, terminal, current);
      if (!current() || acting !== request || (status !== "applied" && status !== "refused")) return;
      const reply: BrowserOnlyDesktopWireResult = { type: "desktop-input-result", version: 1,
        requestId: request.requestId, desktopId: request.desktopId, sequence: request.sequence, status };
      send(JSON.stringify(reply));
    })().catch(() => { /* outcome uncertain; never reenact */ }).finally(() => {
      if (acting === request) acting = undefined;
    });
  }
  function startClose(raw: string): void {
    const current = anchor();
    const opened = current?.opened;
    if (!close || !current || !opened || !live() || !opened.command.originSha256 || !readBrowserOnlyCloseSite(raw)) return;
    const { expiresAtMs: _openDeadline, originSha256, ...binding } = opened.command;
    const { tabId, selectionRevision } = opened.ack;
    const latch = createBrowserOnlyCloseLatch({ ...binding, originSha256, tabId, selectionRevision }, {
      closeTransportLifetime: lifetime,
    }, {
      fenceData() {
        if (!live() || !admitted(current) || !close.begin()) return false;
        closing = true;
        operations.delete(current.command.operationId);
        clearTimeout(current.timeout);
        if (active) endView(active, false);
        tabsDriver?.();
        stopPhase?.();
        // Fence old data requests without sending the unrelated cancel
        // opcode: the admitted Page is about to retire via exact IPC.
        current.abort.abort();
        return true;
      },
      proveOwnedPageAndRulesRetired: (command, signal) => close.page(command, signal),
      proveDedicatedWorkerReaped: signal => close.reaped(signal),
      proveInstalledSlotOff: signal => close.off(signal),
    });
    void latch.accept(raw).then(reply => {
      if (!closing) return;
      if (!reply || closed || lifetime.aborted || socket.readyState !== WebSocket.OPEN ||
          socket.bufferedAmount > MAX_INBOUND_BYTES) { close.failed(); return; }
      // Leave this socket in close-only mode until the Edge closes it after
      // commit, or the original lease expires. A local send is not durable ACK.
      try { socket.send(reply, error => { if (error) close.failed(); }); } catch { close.failed(); }
    });
  }
  function startCloseV2(raw: string) {
    const port = closeV2;
    const command = readBrowserOnlyCloseSiteV2(raw);
    if (!port || !command || !live() || closingMember || usedCloses.size >= 4 ||
        usedCloses.has(command.closeOperationId)) return;
    const target = operations.get(command.binding.operationId);
    const opened = target?.opened;
    const last = command.expectedRetirement === "browser-slot-off";
    if (!target || !opened || !opened.command.originSha256 || operations.size !== (last ? 1 : 2) ||
        [...operations.values()].some(member => !member.opened)) return;
    const { expiresAtMs: _openDeadline, originSha256, ...binding } = opened.command;
    const { tabId, selectionRevision } = opened.ack;
    if (!matchBrowserOnlyDesktopBinding(command.binding, { ...binding, originSha256, tabId, selectionRevision })) return;
    const other = last ? undefined : [...operations.values()].find(member => member !== target);
    const entered = Date.now();
    if (entered >= command.deadlineAtMs || !site.fenceMember?.(command)) return;
    if (last && !port.beginLast()) { port.failed(); return; }
    closingMember = target;
    usedCloses.add(command.closeOperationId);
    operations.delete(binding.operationId);
    clearTimeout(target.timeout);
    if (active?.grant.tabId === tabId) endView(active, false);
    if (last) {
      closing = true;
      tabsDriver?.();
      stopPhase?.();
    }
    target.abort.abort();
    const signal = AbortSignal.any([lifetime, ...(last ? [] : [worker.signal]),
      AbortSignal.timeout(Math.max(1, command.deadlineAtMs - entered))]);
    const exact = () => !closed && !signal.aborted && closingMember === target &&
      Date.now() >= entered && Date.now() < command.deadlineAtMs &&
      socket.readyState === WebSocket.OPEN && (last ? closing && operations.size === 0 :
        live() && operations.size === 1 && !!other && admitted(other) && !other.abort.signal.aborted);
    void (async () => {
      if (!exact() || !await port.page(command, signal) || !exact() ||
          (last && (!await port.reaped(signal) || !exact() || !await port.off(signal))) || !exact()) {
        port.failed(); return;
      }
      const wire = encodeBrowserOnlyCloseResultV2(command, command.expectedRetirement);
      if (!wire || !exact() || socket.bufferedAmount > MAX_INBOUND_BYTES) { port.failed(); return; }
      try {
        socket.send(wire, error => { if (error) port.failed(); });
        if (!last) closingMember = undefined;
      } catch { port.failed(); }
    })().catch(() => port.failed());
  }
  function receive(raw: RawData, binary: boolean) {
    if (closing) return;
    if (!live()) { stop(); return; }
    if (binary || !Buffer.isBuffer(raw) || raw.byteLength > MAX_INBOUND_BYTES) return;
    let text: string;
    try { text = textDecoder.decode(raw); } catch { return; }
    if (text.startsWith('{"type":"close-site",')) { if (!closeV2) startClose(text); return; }
    if (text.startsWith('{"type":"close-site-v2",')) { if (closeV2) startCloseV2(text); return; }
    if (text.startsWith('{"type":"desktop-input",')) {
      const packet = parseBrowserOnlyDesktopWire(text);
      if (packet?.type === "desktop-input") startDesktop(packet);
      return;
    }
    if (phaseChannel.receive(text)) return;
    if (text.startsWith('{"type":"browser-only-tabs",')) {
      tabsDriver?.receive(raw, binary);
      return;
    }
    if (text.startsWith('{"type":"open-')) {
      const packet = readOpenEnvelope(text);
      if (packet?.type === "open-site") startSite(packet.command);
      else if (packet?.type === "open-cancel") {
        const member = operations.get(packet.operationId);
        if (member) endSite(member, true);
      }
      return;
    }
    const packet = readBrowserOnlyFrameWire(text);
    if (packet?.type === "frame") startFrame(packet.grant, packet.requestId);
    else if (packet?.type === "cancel" && active?.grant.grantId === packet.grantId) endView(active, false);
  }
  const tabAdmissionCurrent = (selected: SiteOperation, opened: Opened) => {
    if (!authorizeTabs || !live() || !admitted(selected) || selected.opened !== opened ||
        selected.abort.signal.aborted || !(Date.now() < selected.command.leaseExpiresAtMs)) return false;
    try { return authorizeTabs(opened) === true && live() && admitted(selected) && !selected.abort.signal.aborted; }
    catch { return false; }
  };
  const listTabs: BrowserOnlyPassiveTabsRead = async signal => {
    const current = anchor();
    const opened = current?.opened;
    if (!current || !opened || !authorizeTabs || !worker.listTabs || !(signal instanceof AbortSignal)) return null;
    const terminal = AbortSignal.any([signal, lifetime, worker.signal, current.abort.signal]);
    const admitted = () => !terminal.aborted && tabAdmissionCurrent(current, opened) && !terminal.aborted;
    if (!admitted()) return null;
    try {
      const refs = await worker.listTabs(projectBrowserOnlyPassiveTabsBinding(current.command), terminal, admitted);
      return admitted() ? refs : null;
    } catch { return null; }
  };
  if (authorizeTabs && worker.listTabs) {
    tabsDriver = attachBrowserOnlyTabsDriver(socket, listTabs, {
      signal: lifetime,
      peerDispatch: {
        authorizeResult() {
          const selected = anchor();
          return !!selected?.opened && tabAdmissionCurrent(selected, selected.opened);
        },
        send,
      },
    });
  }
  const observeWorkerPhase = worker.observePhase?.bind(worker);
  if (observeWorkerPhase) {
    stopPhase = createBrowserOnlyPhaseRelay(phaseChannel.link, AbortSignal.any([lifetime, worker.signal]),
      async (requested, signal) => {
        const current = lookupPage(requested.tabId, requested.selectionRevision);
        const opened = current?.opened;
        if (!current || !opened ||
            JSON.stringify(requested.binding) !== JSON.stringify(projectBrowserOnlyPassiveTabsBinding(current.command)) ||
            requested.tabId !== opened.ack.tabId || requested.selectionRevision !== opened.ack.selectionRevision) return null;
        const terminal = AbortSignal.any([signal, lifetime, worker.signal, current.abort.signal]);
        const currentSelection = () => !terminal.aborted && live() && admitted(current) &&
          current.opened === opened && Date.now() >= current.startedAt && Date.now() < current.command.leaseExpiresAtMs;
        if (!currentSelection()) return null;
        const observed = await observeWorkerPhase(requested, terminal, currentSelection);
        if (!currentSelection()) { observed?.close(); return null; }
        return observed;
      });
  }
  socket.on("message", receive);
  socket.once("close", stop);
  socket.once("error", stop);
  lifetime.addEventListener("abort", stop, { once: true });
  worker.signal.addEventListener("abort", onWorkerEnd, { once: true });
  // No await between listener registration and transport relinquishing the
  // inbox. This callback feeds only this peer, never EventEmitter replay.
  if (!live() || (drainEarly && !drainEarly(receive))) { stop(); return null; }
  return Object.freeze(Object.assign(stop, { listTabs }));
}
