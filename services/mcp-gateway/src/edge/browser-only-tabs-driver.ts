const OPEN = 1;
const MAX_REQUEST_BYTES = 256;
const MAX_REPLY_BYTES = 16_384;
const MAX_TAB_REFS = 100;
const MAX_REQUESTS_PER_SOCKET = 128; // Never evict a seen ID into replayability.
const REQUEST_TIMEOUT_MS = 5_000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const OPAQUE_REF = /^[A-Za-z0-9_-]{1,128}(?![\s\S])/u;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type FrameListener = (data: unknown, isBinary: boolean) => void;
type TabsSocket = {
  readonly readyState: number;
  send(frame: string): void;
  on(event: "message", listener: FrameListener): unknown;
  on(event: "close" | "error", listener: () => void): unknown;
  off(event: "message", listener: FrameListener): unknown;
  off(event: "close" | "error", listener: () => void): unknown;
};

/** Server-owned, owner-scoped list of opaque refs. This port must not open
 * or recover a browser. A peer frame cannot supply any worker/task inputs. */
export type BrowserOnlyTabList = (signal: AbortSignal) => Promise<readonly string[] | null>;
type PeerDispatch = Readonly<{
  // The selected peer receives the frames itself, including its early inbox.
  authorizeResult(): boolean;
  send(frame: string): boolean;
}>;
type Options = Readonly<{ now?: () => number; signal?: AbortSignal; peerDispatch?: PeerDispatch }>;
type TabsHandle = (() => void) & Readonly<{ receive: FrameListener }>;
type PendingList = Readonly<{ deadlineAtMs: number; controller: AbortController; timeout: ReturnType<typeof setTimeout> }>;
const installed = new WeakSet<TabsSocket>();

function requestIdFrom(frame: unknown, isBinary: boolean): string | null {
  if (isBinary !== false) return null;
  try {
    const text = typeof frame === "string" && frame.length <= MAX_REQUEST_BYTES &&
      Buffer.byteLength(frame, "utf8") <= MAX_REQUEST_BYTES ? frame
      : frame instanceof Uint8Array && frame.byteLength <= MAX_REQUEST_BYTES ? decoder.decode(frame)
      : null;
    if (!text) return null;
    const raw: unknown = JSON.parse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const { requestId } = raw as Record<string, unknown>;
    if (typeof requestId !== "string" || requestId.length !== 36 || !UUID_V4.test(requestId)) return null;
    // Edge emits this canonical envelope. Comparison also rejects repeated
    // JSON keys, additional privileges/parameters, and alternate operations.
    return text === JSON.stringify({ type: "browser-only-tabs", version: 1, requestId }) ? requestId : null;
  } catch { return null; }
}

function opaqueRefs(value: readonly string[] | null): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_TAB_REFS) return null;
  const refs = new Set<string>();
  for (const ref of value) {
    if (typeof ref !== "string" || ref.length > 128 || !OPAQUE_REF.test(ref)) return null;
    refs.add(ref);
  }
  return [...refs];
}

function frameFor(requestId: string, tabRefs: readonly string[] | null): string {
  const base = { type: "browser-only-tabs-result", version: 1, requestId } as const;
  if (tabRefs) {
    const success = JSON.stringify({ ...base, status: "ok", tabRefs });
    if (Buffer.byteLength(success, "utf8") <= MAX_REPLY_BYTES) return success;
  }
  return JSON.stringify({ ...base, status: "unavailable" });
}

/** Bind once to a verified VM2 auxiliary socket *after* admission. Closing
 * or revoking this binding never moves a result to any newer socket. Edge
 * separately checks its authority/epoch again at receipt, including in-flight
 * replies from before the remote close reached this process. */
export function attachBrowserOnlyTabsDriver(
  socket: TabsSocket, listTabs: BrowserOnlyTabList, { now = Date.now, signal, peerDispatch }: Options = {},
): TabsHandle {
  if (installed.has(socket)) throw new Error("Browser-only tab replies already bound");
  installed.add(socket);
  const seen = new Set<string>();
  let stopped = false;
  let pending: PendingList | undefined;
  let lastSample = 0;
  const clock = (): number => {
    try {
      const sampled = now();
      if (!Number.isSafeInteger(sampled) || sampled <= 0 || sampled < lastSample) return NaN;
      lastSample = sampled;
      return sampled;
    } catch { return NaN; }
  };

  const socketActive = () => !stopped && !signal?.aborted && socket.readyState === OPEN;
  const canReply = (read: PendingList) => socketActive() && pending === read &&
    !read.controller.signal.aborted && clock() < read.deadlineAtMs;

  async function answer(requestId: string, read: PendingList): Promise<void> {
    try {
      let refs: string[] | null = null;
      try { refs = opaqueRefs(await listTabs(read.controller.signal)); } catch { /* No worker details on wire. */ }
      if (!canReply(read)) return;
      if (peerDispatch && refs && peerDispatch.authorizeResult() !== true) refs = null;
      const frame = frameFor(requestId, refs);
      if (canReply(read)) {
        if (peerDispatch) { if (!peerDispatch.send(frame)) stop(); }
        else socket.send(frame);
      }
    } catch {
      // An ambiguous send is never replayed.
      stop();
    } finally {
      clearTimeout(read.timeout);
      if (pending === read) pending = undefined;
    }
  }

  function onMessage(data: unknown, isBinary: boolean): void {
    if (!socketActive() || seen.size >= MAX_REQUESTS_PER_SOCKET) return;
    const requestId = requestIdFrom(data, isBinary);
    if (!requestId || seen.has(requestId)) return;
    seen.add(requestId);
    // Keep the in-flight slot until a timed-out worker actually settles.
    // An uncooperative port cannot cause concurrent worker reads.
    if (pending) return;
    const deadlineAtMs = clock() + REQUEST_TIMEOUT_MS;
    if (!Number.isSafeInteger(deadlineAtMs)) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    timeout.unref();
    const read = { deadlineAtMs, controller, timeout };
    pending = read;
    void answer(requestId, read);
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    socket.off("message", onMessage);
    socket.off("close", stop);
    socket.off("error", stop);
    signal?.removeEventListener("abort", stop);
    const read = pending;
    pending = undefined;
    if (read) {
      clearTimeout(read.timeout);
      read.controller.abort();
    }
  }

  if (socketActive()) {
    if (!peerDispatch) {
      socket.on("message", onMessage);
      socket.on("close", stop);
      socket.on("error", stop);
    }
    signal?.addEventListener("abort", stop, { once: true });
  } else {
    stop();
  }
  return Object.freeze(Object.assign(stop, { receive: onMessage }));
}
