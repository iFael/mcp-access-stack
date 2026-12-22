import type { BrowserOnlyOpenCommand } from "./browser-only-site-open.js";
import { isBrowserOnlyViewerTaskId } from "./browser-only-inherited-authority.js";

/** The admitted opened task and B lease, never a WSS selector or view grant. */
export type BrowserOnlyPassiveTabsIpcBinding = Readonly<Pick<BrowserOnlyOpenCommand,
  "operationId" | "ownerUserId" | "sessionId" | "taskId" | "registrationId" | "slotRevision" | "runtimeId" |
  "browserEpoch" | "connectionGeneration" | "attemptId" | "policyRevision" | "leaseExpiresAtMs">>;

type Link = Readonly<{
  connected?: boolean | undefined;
  send?(message: object, callback?: (error: Error | null) => void): boolean;
  on(event: string, receive: (value: unknown) => void): unknown;
  off(event: string, receive: (value: unknown) => void): unknown;
}>;

const REQUEST = "mcp:browser-only-tabs:request";
const REPLY = "mcp:browser-only-tabs:reply";
const LINK_ENDED = ["disconnect", "error", "exit"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const REF = /^[A-Za-z0-9:_-]{1,128}(?![\s\S])/u;
const TAB_REF = /^[A-Za-z0-9_-]{1,128}(?![\s\S])/u;
const MAX_REQUESTS = 128;
const MAX_TABS = 100;
const MAX_LEASE_MS = 120_000;
const REPLY_MS = 2_000;
const senders = new WeakSet<Link>();
const receivers = new WeakSet<Link>();

export function projectBrowserOnlyPassiveTabsBinding(command: BrowserOnlyOpenCommand): BrowserOnlyPassiveTabsIpcBinding {
  const { operationId, ownerUserId, sessionId, taskId, registrationId, slotRevision, runtimeId, browserEpoch,
    connectionGeneration, attemptId, policyRevision, leaseExpiresAtMs } = command;
  return Object.freeze({ operationId, ownerUserId, sessionId, taskId, registrationId, slotRevision, runtimeId,
    browserEpoch, connectionGeneration, attemptId, policyRevision, leaseExpiresAtMs });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function uuid(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && UUID.test(value);
}
function prefixed(value: unknown, prefix: string): value is string {
  return typeof value === "string" && value.length === prefix.length + 36 && value.startsWith(prefix) &&
    uuid(value.slice(prefix.length));
}
function ref(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && REF.test(value);
}
function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
export function readBrowserOnlyPassiveTabsBinding(value: unknown, now: number): BrowserOnlyPassiveTabsIpcBinding | null {
  const b = record(value);
  if (!b || Object.keys(b).length !== 12 || !positive(now) || !uuid(b.operationId) || !uuid(b.sessionId) ||
      !isBrowserOnlyViewerTaskId(b.taskId) || !ref(b.ownerUserId) || b.ownerUserId === "legacy-local" || !ref(b.registrationId) ||
      !prefixed(b.runtimeId, "rt_") || !uuid(b.browserEpoch) || !prefixed(b.attemptId, "bca_") ||
      !positive(b.slotRevision) || !positive(b.connectionGeneration) || !positive(b.policyRevision) ||
      !positive(b.leaseExpiresAtMs) || b.leaseExpiresAtMs <= now || b.leaseExpiresAtMs - now > MAX_LEASE_MS) return null;
  return Object.freeze({ operationId: b.operationId, ownerUserId: b.ownerUserId, sessionId: b.sessionId,
    taskId: b.taskId, registrationId: b.registrationId, slotRevision: b.slotRevision, runtimeId: b.runtimeId,
    browserEpoch: b.browserEpoch, connectionGeneration: b.connectionGeneration, attemptId: b.attemptId,
    policyRevision: b.policyRevision, leaseExpiresAtMs: b.leaseExpiresAtMs });
}
function refs(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length > MAX_TABS) return null;
  const unique = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || item.length > 128 || !TAB_REF.test(item) || unique.has(item)) return null;
    unique.add(item);
  }
  return Object.freeze([...unique]);
}
function send(link: Link, value: object, onFailure: () => void): void {
  try {
    if (link.connected === true && link.send?.(value, error => { if (error) onFailure(); }) === true) return;
  } catch { /* Never retry uncertain IPC. */ }
  onFailure();
}
function unref(timer: unknown) {
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") timer.unref();
}

/** Parent-side port on the exact bound child. The wire carries no remote
 * identities except the already validated local admission being rechecked. */
export function createBrowserOnlyPassiveTabsSender(link: Link, lifetime: AbortSignal,
  isCurrent: (binding: BrowserOnlyPassiveTabsIpcBinding) => boolean,
): Readonly<{
  read(binding: BrowserOnlyPassiveTabsIpcBinding, signal: AbortSignal): Promise<readonly string[] | null>;
  close(): void;
}> | null {
  if (senders.has(link) || lifetime.aborted || link.connected !== true || !link.send) return null;
  senders.add(link);
  let closed = false;
  let issued = 0;
  let pending: (() => void) | undefined;
  function close() {
    if (closed) return;
    closed = true;
    lifetime.removeEventListener("abort", close);
    for (const event of LINK_ENDED) link.off(event, close);
    pending?.();
  }
  for (const event of LINK_ENDED) link.on(event, close);
  lifetime.addEventListener("abort", close, { once: true });
  return Object.freeze({
    async read(input: BrowserOnlyPassiveTabsIpcBinding, signal: AbortSignal) {
      const began = Date.now();
      const binding = readBrowserOnlyPassiveTabsBinding(input, began);
      if (!binding || pending || issued >= MAX_REQUESTS) return null;
      const selected = binding;
      const deadline = Math.min(began + REPLY_MS, selected.leaseExpiresAtMs);
      const live = () => {
        const now = Date.now();
        if (closed || lifetime.aborted || signal.aborted || link.connected !== true || now < began || now >= deadline) return false;
        try { return isCurrent(selected) === true && !lifetime.aborted && !signal.aborted && !closed; } catch { return false; }
      };
      if (!live()) return null;
      const requestId = globalThis.crypto.randomUUID();
      issued++;
      return new Promise<readonly string[] | null>(resolve => {
        let done = false;
        const timer = setTimeout(abandon, Math.max(0, deadline - Date.now()));
        unref(timer);
        function finish(value: readonly string[] | null) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (pending === abandon) pending = undefined;
          link.off("message", receive);
          signal.removeEventListener("abort", abandon);
          resolve(value);
        }
        function abandon() { finish(null); }
        function receive(value: unknown) {
          const reply = record(value);
          if (reply?.type !== REPLY || reply.requestId !== requestId || Object.keys(reply).length !== 3) return;
          if (!live()) { abandon(); return; }
          const result = refs(reply.tabRefs);
          finish(live() ? result : null);
        }
        pending = abandon;
        link.on("message", receive);
        signal.addEventListener("abort", abandon, { once: true });
        if (!live()) abandon();
        else send(link, { type: REQUEST, requestId, binding: selected }, close);
      });
    },
    close,
  });
}

/** Child-side passive snapshot on inherited IPC only. The callback must
 * consult exact protected live task, lease and native group before/after read. */
export function createBrowserOnlyPassiveTabsReceiver(link: Link, lifetime: AbortSignal,
  read: (binding: BrowserOnlyPassiveTabsIpcBinding, signal: AbortSignal) => readonly string[] | null,
): (() => void) | null {
  if (receivers.has(link) || lifetime.aborted || link.connected !== true || !link.send) return null;
  receivers.add(link);
  let stopped = false;
  const seen = new Set<string>();
  function close() {
    if (stopped) return;
    stopped = true;
    lifetime.removeEventListener("abort", close);
    link.off("message", receive);
    for (const event of LINK_ENDED) link.off(event, close);
  }
  function receive(value: unknown) {
    if (stopped || lifetime.aborted || link.connected !== true || seen.size >= MAX_REQUESTS) return;
    const request = record(value);
    if (request?.type !== REQUEST || Object.keys(request).length !== 3 || !uuid(request.requestId) ||
        seen.has(request.requestId)) return;
    const started = Date.now();
    const binding = readBrowserOnlyPassiveTabsBinding(request.binding, started);
    seen.add(request.requestId);
    let tabRefs: readonly string[] | null = null;
    if (binding) {
      try { tabRefs = refs(read(binding, lifetime)); } catch { /* Unavailable, never an empty success. */ }
      const now = Date.now();
      if (now < started || now >= binding.leaseExpiresAtMs) tabRefs = null;
    }
    if (!stopped && !lifetime.aborted && link.connected === true) send(link, { type: REPLY, requestId: request.requestId, tabRefs }, close);
  }
  link.on("message", receive);
  for (const event of LINK_ENDED) link.on(event, close);
  lifetime.addEventListener("abort", close, { once: true });
  return close;
}
