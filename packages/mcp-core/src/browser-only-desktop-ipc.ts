import {
  createBrowserOnlyDesktopInputSequence, parseBrowserOnlyDesktopWire,
  type BrowserOnlyDesktopWireRequest, type BrowserOnlyDesktopWireResult,
} from "./browser-only-desktop-input.js";

const REQUEST = "mcp:browser-only-desktop:input";
const RESULT = "mcp:browser-only-desktop:result";
const MAX_DESKTOP_IDS = 64;

type Port = {
  connected?: boolean;
  send?(message: { type: string; payload: string }, callback?: (error: Error | null) => void): boolean;
  on(event: "message", callback: (message: unknown) => void): unknown;
  off(event: "message", callback: (message: unknown) => void): unknown;
};
type Opened = Readonly<{
  current(request: BrowserOnlyDesktopWireRequest): boolean;
  apply(request: BrowserOnlyDesktopWireRequest, signal: AbortSignal, current: () => boolean):
    Promise<"applied" | "refused" | "uncertain">;
}>;
function matches(value: unknown, type: string): value is { type: string; payload?: unknown } {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    "type" in value && value.type === type;
}
function body(value: { type: string; payload?: unknown }, now = Date.now()) {
  return Object.keys(value).length === 2 && Object.hasOwn(value, "payload")
    ? parseBrowserOnlyDesktopWire(value.payload, now)
    : null;
}

/** Parent side of the single inherited B child. No retries if posting or
 * applying an input is uncertain. The caller still checks current WSS/lease. */
export function createBrowserOnlyDesktopIpcSender(port: Port, lifetime: AbortSignal) {
  if (!port.send || port.connected !== true || lifetime.aborted) return null;
  const send = port.send.bind(port);
  let closed = false;
  let pending: { request: BrowserOnlyDesktopWireRequest; finish(status: "applied" | "refused" | null): void;
    current(): boolean } | undefined;
  function receive(message: unknown) {
    if (!pending || !matches(message, RESULT)) return;
    const reply = body(message);
    const r = pending.request;
    if (!reply || reply.type !== "desktop-input-result" || reply.requestId !== r.requestId ||
        reply.desktopId !== r.desktopId || reply.sequence !== r.sequence || !pending.current()) {
      pending.finish(null);
      return;
    }
    pending.finish(reply.status);
  }
  function close() {
    if (closed) return;
    closed = true;
    port.off("message", receive);
    lifetime.removeEventListener("abort", close);
    pending?.finish(null);
  }
  port.on("message", receive);
  lifetime.addEventListener("abort", close, { once: true });
  return Object.freeze({
    close,
    send(request: BrowserOnlyDesktopWireRequest, signal: AbortSignal, isCurrent: () => boolean) {
      const payload = JSON.stringify(request);
      const valid = parseBrowserOnlyDesktopWire(payload);
      if (!valid || valid.type !== "desktop-input" || pending || closed) return Promise.resolve(null);
      return new Promise<"applied" | "refused" | null>(resolve => {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        const current = () => {
          if (closed || lifetime.aborted || signal.aborted || port.connected !== true || Date.now() >= valid.expiresAtMs) return false;
          try { return isCurrent() === true; } catch { return false; }
        };
        function finish(status: "applied" | "refused" | null) {
          if (pending === selected) pending = undefined;
          clearTimeout(deadline);
          signal.removeEventListener("abort", abort);
          resolve(status);
        }
        const selected = { request: valid, finish, current };
        function abort() { finish(null); }
        pending = selected;
        if (!current()) { abort(); return; }
        deadline = setTimeout(abort, Math.max(0, valid.expiresAtMs - Date.now()));
        signal.addEventListener("abort", abort, { once: true });
        try {
          if (!send({ type: REQUEST, payload }, (error) => { if (error) abort(); })) abort();
        } catch { abort(); }
      });
    },
  });
}

/** Child side, installed only in the already qualified B Worker. The
 * parent supplies a short command tied to the receipt, never a Page or a
 * selector. The child rereads its own selection and its native input gate. */
export function bindBrowserOnlyDesktopIpc(port: Port, lifetime: AbortSignal, opened: Opened): (() => void) | null {
  if (!port.send || port.connected !== true || lifetime.aborted) return null;
  const send = port.send.bind(port);
  const retire = new AbortController();
  const known = new Set<string>();
  let active: { id: string; sequence: ReturnType<typeof createBrowserOnlyDesktopInputSequence> } | undefined;
  let busy = false;
  function live() { return !retire.signal.aborted && !lifetime.aborted && port.connected === true; }
  function reply(r: BrowserOnlyDesktopWireRequest, status: "applied" | "refused") {
    if (!live() || Date.now() >= r.expiresAtMs) return;
    const payload = JSON.stringify({ type: "desktop-input-result", version: 1, requestId: r.requestId,
      desktopId: r.desktopId, sequence: r.sequence, status } satisfies BrowserOnlyDesktopWireResult);
    try { if (!send({ type: RESULT, payload }, error => { if (error) close(); })) close(); }
    catch { close(); }
  }
  function receive(message: unknown) {
    if (!matches(message, REQUEST) || !live()) return;
    const r = body(message);
    if (!r || r.type !== "desktop-input") return;
    const request = r;
    function current() {
      if (!live() || Date.now() >= request.expiresAtMs) return false;
      try { return opened.current(request) === true; } catch { return false; }
    }
    if (busy || !current()) { reply(r, "refused"); return; }
    let session = active;
    if (!session || session.id !== r.desktopId) {
      if (known.has(r.desktopId) || known.size >= MAX_DESKTOP_IDS || r.sequence !== 1) { reply(r, "refused"); return; }
      session?.sequence.close();
      session = { id: r.desktopId, sequence: createBrowserOnlyDesktopInputSequence() };
      known.add(r.desktopId);
      active = session;
    }
    if (!session.sequence.begin(r.sequence)) { reply(r, "refused"); return; }
    const bound = session;
    const action = new AbortController();
    const signal = AbortSignal.any([lifetime, retire.signal, action.signal]);
    const timer = setTimeout(() => { action.abort(); bound.sequence.close(); }, Math.max(0, r.expiresAtMs - Date.now()));
    const allowed = () => !signal.aborted && active === bound && current();
    busy = true;
    void (async () => {
      try {
        const result = !allowed() ? "refused" : await opened.apply(r, signal, allowed);
        if (result === "uncertain" || action.signal.aborted || !live() || !allowed()) {
          bound.sequence.close();
          return;
        }
        bound.sequence.finish(r.sequence, result);
        reply(r, result);
      } catch { bound.sequence.close(); }
      finally { clearTimeout(timer); busy = false; }
    })();
  }
  function close() {
    if (retire.signal.aborted) return;
    retire.abort();
    active?.sequence.close();
    port.off("message", receive);
    lifetime.removeEventListener("abort", close);
  }
  port.on("message", receive);
  lifetime.addEventListener("abort", close, { once: true });
  return close;
}
