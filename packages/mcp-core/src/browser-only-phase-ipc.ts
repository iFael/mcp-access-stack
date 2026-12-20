/** Read-only observation on the existing inherited Worker link. This is not
 * a viewer, an open grant, or proof about any host outside that link. */
import type { BrowserOnlyLocalSelection } from "./browser-only-inherited-authority.js";
import { readBrowserOnlyPassiveTabsBinding, type BrowserOnlyPassiveTabsIpcBinding } from "./browser-only-tabs-ipc.js";

export type BrowserOnlyPhaseRequest = Readonly<{
  binding: BrowserOnlyPassiveTabsIpcBinding;
  tabId: string;
  selectionRevision: number;
}>;
type Phase = Readonly<{
  phase: "view-only-safe";
  profileId: string;
  tabId: string;
  selectionRevision: number;
  expiresAtMs: number;
}>;
type Observation = Readonly<{ ended: AbortSignal; current(): Phase | null; close(): void }>;
type Link = Readonly<{
  connected?: boolean | undefined;
  send?(value: object, callback?: (error: Error | null) => void): boolean;
  on(event: string, receive: (value: unknown) => void): unknown;
  off(event: string, receive: (value: unknown) => void): unknown;
}>;

const REQUEST = "mcp:browser-only-phase:request";
const REPLY = "mcp:browser-only-phase:reply";
const END = "mcp:browser-only-phase:end";
const CANCEL = "mcp:browser-only-phase:cancel";
const DISCONNECT = ["disconnect", "exit", "error"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
const REF = /^[A-Za-z0-9_-]{1,128}(?![\s\S])/u;
const WAIT_MS = 1_000;
const OBSERVE_MS = 2_500;
const MAX_REQUESTS = 128;
const senders = new WeakSet<Link>();
const receivers = new WeakSet<Link>();

function row(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function ref(value: unknown): value is string {
  return typeof value === "string" && REF.test(value);
}
function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function request(value: unknown, now: number): BrowserOnlyPhaseRequest | null {
  const v = row(value);
  if (!v || Object.keys(v).length !== 3 || !ref(v.tabId) || !integer(v.selectionRevision)) return null;
  const binding = readBrowserOnlyPassiveTabsBinding(v.binding, now);
  return binding ? Object.freeze({ binding, tabId: v.tabId, selectionRevision: v.selectionRevision }) : null;
}
function phaseOf(value: unknown, expected: BrowserOnlyPhaseRequest, now: number, began: number): Phase | null {
  const v = row(value);
  if (!v || Object.keys(v).length !== 5 || v.phase !== "view-only-safe" || !ref(v.profileId) ||
      v.tabId !== expected.tabId || v.selectionRevision !== expected.selectionRevision || !integer(v.expiresAtMs) ||
      v.expiresAtMs <= now || v.expiresAtMs > Math.min(expected.binding.leaseExpiresAtMs, began + WAIT_MS + OBSERVE_MS)) return null;
  return Object.freeze({ phase: v.phase, profileId: v.profileId, tabId: expected.tabId,
    selectionRevision: expected.selectionRevision, expiresAtMs: v.expiresAtMs });
}
function send(link: Link, packet: object, onFailure: () => void) {
  try {
    if (link.connected === true && link.send?.(packet, error => { if (error) onFailure(); }) === true) return;
  } catch { /* Uncertain IPC is terminal, never retry the request. */ }
  onFailure();
}
function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") timer.unref();
}
function timerAt(deadline: number, fn: () => void) {
  const timer = setTimeout(fn, Math.max(0, deadline - Date.now()));
  unrefTimer(timer);
  return timer;
}

export function createBrowserOnlyPhaseSender(link: Link, lifetime: AbortSignal,
  isCurrent: (scope: BrowserOnlyPhaseRequest) => boolean) {
  if (senders.has(link) || lifetime.aborted || link.connected !== true || !link.send) return null;
  senders.add(link);
  let closed = false;
  let used = 0;
  let active: (() => void) | undefined;
  function close() {
    if (closed) return;
    closed = true;
    lifetime.removeEventListener("abort", close);
    DISCONNECT.forEach(event => link.off(event, close));
    active?.();
  }
  lifetime.addEventListener("abort", close, { once: true });
  DISCONNECT.forEach(event => link.on(event, close));
  return Object.freeze({
    async observe(input: BrowserOnlyPhaseRequest, signal: AbortSignal): Promise<Observation | null> {
      const began = Date.now();
      const selected = request(input, began);
      if (!selected || active || used >= MAX_REQUESTS) return null;
      const scope = selected;
      const ends = new AbortController();
      const pendingUntil = Math.min(began + WAIT_MS, scope.binding.leaseExpiresAtMs);
      let deadline = pendingUntil;
      const live = () => {
        const now = Date.now();
        if (closed || signal.aborted || lifetime.aborted || ends.signal.aborted ||
            link.connected !== true || now < began || now >= deadline) return false;
        try { return isCurrent(scope) === true && !closed && !signal.aborted && !lifetime.aborted && !ends.signal.aborted; }
        catch { return false; }
      };
      if (!live()) return null;
      used++;
      const requestId = globalThis.crypto.randomUUID();
      return new Promise<Observation | null>(resolve => {
        let checked: Phase | null = null;
        let timer = timerAt(deadline, cancel);
        function retire(notify: boolean) {
          if (ends.signal.aborted) return;
          clearTimeout(timer);
          link.off("message", receive);
          signal.removeEventListener("abort", cancel);
          ends.abort();
          if (notify && !closed) send(link, { type: CANCEL, requestId }, close);
          if (active === cancel) active = undefined;
          resolve(null);
        }
        function cancel() { retire(true); }
        function receive(value: unknown) {
          const v = row(value);
          if (!v || v.requestId !== requestId) return;
          if (v.type === END && Object.keys(v).length === 2) { retire(false); return; }
          if (checked || v.type !== REPLY || Object.keys(v).length !== 3) return;
          if (v.selection === null) { retire(false); return; }
          const next = phaseOf(v.selection, scope, Date.now(), began);
          if (!next || !live()) { cancel(); return; }
          checked = next;
          deadline = next.expiresAtMs;
          clearTimeout(timer);
          timer = timerAt(deadline, cancel);
          resolve(Object.freeze({ ended: ends.signal, current: () => {
            if (!live()) cancel();
            return ends.signal.aborted ? null : next;
          }, close: cancel }));
        }
        active = cancel;
        link.on("message", receive);
        signal.addEventListener("abort", cancel, { once: true });
        if (!live()) cancel();
        else send(link, { type: REQUEST, requestId, selection: scope }, close);
      });
    },
    close,
  });
}

export function createBrowserOnlyPhaseReceiver(link: Link, lifetime: AbortSignal, profileId: string,
  read: (request: BrowserOnlyPhaseRequest) => BrowserOnlyLocalSelection | null): (() => void) | null {
  if (receivers.has(link) || lifetime.aborted || link.connected !== true || !link.send || !ref(profileId)) return null;
  receivers.add(link);
  let stopped = false;
  const seen = new Set<string>();
  let active: { id: string; retire(notify: boolean): void } | undefined;
  function close() {
    if (stopped) return;
    stopped = true;
    active?.retire(true);
    lifetime.removeEventListener("abort", close);
    link.off("message", receive);
    DISCONNECT.forEach(event => link.off(event, close));
  }
  function receive(value: unknown) {
    const msg = row(value);
    if (stopped || lifetime.aborted || link.connected !== true || !msg ||
        typeof msg.requestId !== "string" || !UUID.test(msg.requestId)) return;
    const requestId = msg.requestId;
    if (msg.type === CANCEL && Object.keys(msg).length === 2) {
      if (active?.id === requestId) active.retire(false);
      return;
    }
    if (msg.type !== REQUEST || Object.keys(msg).length !== 3 ||
        seen.has(requestId) || seen.size >= MAX_REQUESTS) return;
    seen.add(requestId);
    const unavailable = () => send(link, { type: REPLY, requestId, selection: null }, close);
    const now = Date.now();
    const selected = request(msg.selection, now);
    if (active || !selected) { unavailable(); return; }
    let document: BrowserOnlyLocalSelection | null = null;
    try { document = read(selected); } catch { /* Missing authority is unavailable. */ }
    const { binding, tabId, selectionRevision } = selected;
    const expiresAtMs = Math.min(now + OBSERVE_MS, binding.leaseExpiresAtMs);
    if (!document || document.phase !== "view-only-safe" || !(document.ended instanceof AbortSignal) ||
        document.ended.aborted || document.ownerScope !== binding.ownerUserId || document.sessionId !== binding.sessionId ||
        document.taskId !== binding.taskId || document.tabId !== tabId ||
        document.selectionRevision !== selectionRevision || Date.now() < now ||
        Date.now() >= expiresAtMs || lifetime.aborted || stopped) { unavailable(); return; }
    const terminal = document.ended;
    const end = () => retire(true);
    const timer = timerAt(expiresAtMs, end);
    function retire(notify: boolean) {
      if (active?.id !== requestId) return;
      active = undefined;
      clearTimeout(timer);
      terminal.removeEventListener("abort", end);
      if (notify) send(link, { type: END, requestId }, close);
    }
    active = { id: requestId, retire };
    terminal.addEventListener("abort", end, { once: true });
    if (terminal.aborted || lifetime.aborted || Date.now() >= expiresAtMs) { retire(false); unavailable(); return; }
    send(link, { type: REPLY, requestId, selection: { phase: "view-only-safe", profileId, tabId,
      selectionRevision, expiresAtMs } satisfies Phase }, close);
  }
  link.on("message", receive);
  DISCONNECT.forEach(event => link.on(event, close));
  lifetime.addEventListener("abort", close, { once: true });
  return close;
}

/** The WebSocket hop carries the same bounded observation messages; neither
 * adapting the socket nor a positive response creates Viewer authority. */
const PHASE_WIRE_PREFIX = '{"type":"mcp:browser-only-phase:';
const PHASE_WIRE_BYTES = 2_048;
const phaseWireEncoder = new TextEncoder();

export type BrowserOnlyPhaseObservation = Observation;

export function isBrowserOnlyPhaseWireMessage(text: string): boolean {
  return text.startsWith(PHASE_WIRE_PREFIX);
}

export function createBrowserOnlyPhaseWireChannel(isConnected: () => boolean,
  write: (text: string) => boolean) {
  const callbacks = new Set<(packet: unknown) => void>();
  const link: Link = Object.freeze({
    get connected() { return isConnected() === true; },
    send(value: object) {
      const text = JSON.stringify(value);
      return link.connected === true && isBrowserOnlyPhaseWireMessage(text) &&
        phaseWireEncoder.encode(text).byteLength <= PHASE_WIRE_BYTES && write(text) === true;
    },
    on(event, receive) { if (event === "message") callbacks.add(receive); },
    off(event, receive) { if (event === "message") callbacks.delete(receive); },
  });
  return Object.freeze({
    link,
    receive(text: string): boolean {
      if (!isBrowserOnlyPhaseWireMessage(text)) return false;
      // Reserve the prefix even for malformed phase packets, which must not
      // retire another pending protocol response on the same connection.
      if (link.connected !== true || text.length > PHASE_WIRE_BYTES ||
          phaseWireEncoder.encode(text).byteLength > PHASE_WIRE_BYTES) return true;
      try {
        const value: unknown = JSON.parse(text);
        if (JSON.stringify(value) === text) for (const receive of callbacks) receive(value);
      } catch { /* Malformed or no longer live. */ }
      return true;
    },
  });
}

/** Trusted parent only. The producer must open the exact child observation
 * for an already acknowledged selection. This operation never opens a tab. */
export function createBrowserOnlyPhaseRelay(link: Link, lifetime: AbortSignal,
  observe: (scope: BrowserOnlyPhaseRequest, signal: AbortSignal) => Promise<Observation | null>): (() => void) | null {
  if (receivers.has(link) || lifetime.aborted || link.connected !== true || !link.send) return null;
  receivers.add(link);
  const seen = new Set<string>();
  let stopped = false;
  let active: { id: string; retire(notify: boolean): void } | undefined;
  function close() {
    if (stopped) return;
    stopped = true;
    active?.retire(false);
    lifetime.removeEventListener("abort", close);
    link.off("message", receive);
    DISCONNECT.forEach(event => link.off(event, close));
  }
  function receive(value: unknown) {
    const msg = row(value);
    if (stopped || lifetime.aborted || link.connected !== true || !msg ||
        typeof msg.requestId !== "string" || !UUID.test(msg.requestId)) return;
    const id = msg.requestId;
    if (msg.type === CANCEL && Object.keys(msg).length === 2) {
      if (active?.id === id) active.retire(false);
      return;
    }
    if (msg.type !== REQUEST || Object.keys(msg).length !== 3 || seen.has(id) || seen.size >= MAX_REQUESTS) return;
    seen.add(id);
    const began = Date.now();
    const scope = request(msg.selection, began);
    const reject = () => send(link, { type: REPLY, requestId: id, selection: null }, close);
    if (active || !scope) { reject(); return; }
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, lifetime]);
    let observation: Observation | null = null;
    let timer = timerAt(Math.min(began + WAIT_MS, scope.binding.leaseExpiresAtMs), end);
    const entry = { id, retire };
    function live() { return active === entry && !stopped && !signal.aborted && link.connected === true; }
    function end() { retire(true); }
    function retire(notify: boolean) {
      if (active !== entry) return;
      active = undefined;
      clearTimeout(timer);
      observation?.ended.removeEventListener("abort", end);
      abort.abort();
      try { observation?.close(); } catch { /* Local cleanup is terminal. */ }
      if (notify && !stopped) send(link, { type: END, requestId: id }, close);
    }
    active = entry;
    void (async () => {
      if (!live()) { retire(false); return; }
      const found = await observe(scope, signal);
      if (!live()) { found?.close(); return; }
      observation = found;
      const now = Date.now();
      const selected = found && !found.ended.aborted ? phaseOf(found.current(), scope, now, began) : null;
      if (!selected || !found || found.ended.aborted || !live() || now < began ||
          Date.now() >= Math.min(began + WAIT_MS, selected.expiresAtMs)) {
        retire(false);
        if (!stopped) reject();
        return;
      }
      found.ended.addEventListener("abort", end, { once: true });
      clearTimeout(timer);
      timer = timerAt(selected.expiresAtMs, end);
      if (found.ended.aborted || !live()) { retire(true); return; }
      send(link, { type: REPLY, requestId: id, selection: selected }, close);
    })().catch(() => {
      if (active === entry) { retire(false); if (!stopped) reject(); }
    });
  }
  link.on("message", receive);
  DISCONNECT.forEach(event => link.on(event, close));
  lifetime.addEventListener("abort", close, { once: true });
  return close;
}
