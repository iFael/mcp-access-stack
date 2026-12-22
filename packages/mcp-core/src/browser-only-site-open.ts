import { browserTabSchema, type BrowserTab } from "./browser-contracts.js";

/** Private operation carried on the existing B WebSocket and inherited
 * worker link. No credentials, URLs, origin selectors or viewer grants. */
export type BrowserOnlyOpenCommand = Readonly<{
  ownerUserId: string; sessionId: string; taskId: string; policyRevision: number;
  operationId: string; siteId: string; registrationId: string; runtimeId: string; browserEpoch: string;
  slotRevision: number; connectionGeneration: number; attemptId: string; expiresAtMs: number; leaseExpiresAtMs: number;
  /** Protected policy witness, never a URL or input to site selection. */
  originSha256?: string;
}>;
export type BrowserOnlyOpenAck = Readonly<{ operationId: string; tabId: string; selectionRevision: number; tab: BrowserTab }>;
type Link = Readonly<{
  connected?: boolean | undefined;
  send?(message: object, callback?: (error: Error | null) => void): boolean;
  on(event: string, listener: (value: unknown) => void): unknown;
  off(event: string, listener: (value: unknown) => void): unknown;
}>;
const REQUEST = "mcp:browser-only-site-open:request";
const ACK = "mcp:browser-only-site-open:ack";
const CANCEL = "mcp:browser-only-site-open:cancel";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
const REF = /^[A-Za-z0-9:_-]{1,128}(?![\s\S])/u;
const SITE = /^[a-z0-9][a-z0-9-]{0,63}(?![\s\S])/u;
const ORIGIN_DIGEST = /^[a-f0-9]{64}(?![\s\S])/u;
export async function hashBrowserOnlySiteOrigin(origin: string): Promise<string> {
  if (new URL(origin).origin !== origin || !origin.startsWith("https://")) throw new Error("Not a canonical secure origin");
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(origin))),
    byte => byte.toString(16).padStart(2, "0")).join("");
}
const LINK_ENDED = ["disconnect", "error", "exit"] as const;
const MAX_OPEN_MS = 10_000;
const MAX_LEASE_MS = 120_000;

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
// Node timers can release their event-loop reference; Edge timers are IDs.
function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }
}
function uuid(value: unknown): value is string { return typeof value === "string" && UUID.test(value); }
function prefixed(value: unknown, prefix: string): value is string {
  return typeof value === "string" && value.startsWith(prefix) && uuid(value.slice(prefix.length));
}
function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
export function parseBrowserOnlySiteOpen(value: unknown, now = Date.now()): BrowserOnlyOpenCommand | null {
  const v = object(value);
  if (!v || Object.keys(v).length !== (Object.hasOwn(v, "originSha256") ? 15 : 14) ||
      (Object.hasOwn(v, "originSha256") && (typeof v.originSha256 !== "string" || !ORIGIN_DIGEST.test(v.originSha256))) ||
      !uuid(v.operationId) || !uuid(v.sessionId) ||
      !prefixed(v.taskId, "task-") || !prefixed(v.runtimeId, "rt_") || !prefixed(v.attemptId, "bca_") ||
      !uuid(v.browserEpoch) || typeof v.ownerUserId !== "string" || !REF.test(v.ownerUserId) ||
      v.ownerUserId === "legacy-local" || typeof v.registrationId !== "string" || !REF.test(v.registrationId) ||
      typeof v.siteId !== "string" || !SITE.test(v.siteId) || !positive(v.policyRevision) ||
      !positive(v.slotRevision) || !positive(v.connectionGeneration) || !Number.isSafeInteger(now) ||
      !positive(v.expiresAtMs) || !positive(v.leaseExpiresAtMs) || now >= v.expiresAtMs ||
      v.expiresAtMs - now > MAX_OPEN_MS || v.leaseExpiresAtMs < v.expiresAtMs || v.leaseExpiresAtMs - now > MAX_LEASE_MS) return null;
  return Object.freeze({ operationId: v.operationId, ownerUserId: v.ownerUserId, sessionId: v.sessionId,
    taskId: v.taskId, runtimeId: v.runtimeId, registrationId: v.registrationId, browserEpoch: v.browserEpoch,
    attemptId: v.attemptId, siteId: v.siteId, slotRevision: v.slotRevision, connectionGeneration: v.connectionGeneration,
    policyRevision: v.policyRevision, expiresAtMs: v.expiresAtMs, leaseExpiresAtMs: v.leaseExpiresAtMs,
    ...(typeof v.originSha256 === "string" ? { originSha256: v.originSha256 } : {}),
  });
}
export function readBrowserOnlyOpenAck(value: unknown): BrowserOnlyOpenAck | null {
  const v = object(value);
  if (!v || Object.keys(v).length !== 4 || !uuid(v.operationId) || !uuid(v.tabId) || !positive(v.selectionRevision)) return null;
  const parsed = browserTabSchema.safeParse(v.tab);
  if (!parsed.success || parsed.data.tabId !== v.tabId || parsed.data.ownership !== "mcp" ||
      parsed.data.lifecycle !== "task-scoped" || parsed.data.reusable || !parsed.data.protected ||
      !parsed.data.sticky || parsed.data.viewerUrl !== undefined || parsed.data.localHtmlShared !== undefined) return null;
  return Object.freeze({ operationId: v.operationId, tabId: v.tabId, selectionRevision: v.selectionRevision,
    tab: Object.freeze(parsed.data) });
}
function send(link: Link, message: object, failed: () => void): boolean {
  try {
    if (link.connected === true && link.send?.(message, err => { if (err) failed(); }) === true) return true;
  } catch { /* Uncertain IPC is terminal; never resend the operation. */ }
  failed();
  return false;
}

/** Retire the already correlated child operation, including after its ACK
 * when the final Edge commit is uncertain. This does not reopen an operation. */
export function cancelBrowserOnlySiteOnChild(link: Link, operationId: string): void {
  if (uuid(operationId)) send(link, { type: CANCEL, operationId }, () => {});
}

/** The caller must already have consumed the exact Edge authority. */
export async function openBrowserOnlySiteOnChild(link: Link, input: BrowserOnlyOpenCommand,
  signal: AbortSignal): Promise<BrowserOnlyOpenAck | null> {
  const issued = Date.now();
  const parsed = parseBrowserOnlySiteOpen(input, issued);
  if (!parsed || signal.aborted || link.connected !== true || !link.send) return null;
  const command: BrowserOnlyOpenCommand = parsed;
  return new Promise(resolve => {
    let pending = true;
    const timer = setTimeout(cancel, Math.max(0, command.expiresAtMs - Date.now()));
    unrefTimer(timer);
    function finish(result: BrowserOnlyOpenAck | null) {
      if (!pending) return;
      pending = false;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      link.off("message", receive);
      for (const event of LINK_ENDED) link.off(event, cancel);
      resolve(result);
    }
    function cancel() {
      if (!pending) return;
      finish(null);
      cancelBrowserOnlySiteOnChild(link, command.operationId);
    }
    function receive(value: unknown) {
      const v = object(value);
      if (v?.type !== ACK || v.operationId !== command.operationId || Object.keys(v).length !== 3) return;
      if (signal.aborted || Date.now() < issued || Date.now() >= command.expiresAtMs || link.connected !== true) {
        cancel(); return;
      }
      const ack = readBrowserOnlyOpenAck(v.result);
      finish(ack?.operationId === command.operationId && ack.tab.taskId === command.taskId &&
        ack.tab.purpose === command.siteId ? ack : null);
    }
    link.on("message", receive);
    for (const event of LINK_ENDED) link.on(event, cancel);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    else send(link, { type: REQUEST, command }, cancel);
  });
}

/** No handler is installed by default. Pair with the same B worker bind and
 * allowlist, then call open on that child's exact grouped Page. */
export function bindBrowserOnlySiteOpenReceiver(link: Link, lifetime: AbortSignal,
  isPinnedAndPermitted: (input: BrowserOnlyOpenCommand) => boolean,
  open: (input: BrowserOnlyOpenCommand, live: AbortSignal) => Promise<Omit<BrowserOnlyOpenAck, "operationId"> | null>,
): () => void {
  if (lifetime.aborted || link.connected !== true || !link.send) return () => {};
  let consumed: string | undefined;
  let done = false;
  const operation = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stop() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    operation.abort();
    lifetime.removeEventListener("abort", stop);
    link.off("message", receive);
    for (const event of LINK_ENDED) link.off(event, stop);
  }
  function reply(operationId: string, result: BrowserOnlyOpenAck | null) {
    return send(link, { type: ACK, operationId, result }, stop);
  }
  function receive(value: unknown) {
    const v = object(value);
    if (!v || done || Object.keys(v).length !== 2) return;
    if (v.type === CANCEL && consumed !== undefined && v.operationId === consumed) { stop(); return; }
    if (v.type !== REQUEST) return;
    const entered = Date.now();
    const command = parseBrowserOnlySiteOpen(v.command, entered);
    if (!command) return;
    let authorized = false;
    try { authorized = !consumed && isPinnedAndPermitted(command); } catch { /* No permission. */ }
    if (!authorized) { reply(command.operationId, null); return; }
    consumed = command.operationId;
    timer = setTimeout(stop, Math.max(0, command.expiresAtMs - Date.now()));
    unrefTimer(timer);
    void (async () => {
      try {
        const opened = await open(command, operation.signal);
        const now = Date.now();
        if (operation.signal.aborted || now < entered || now >= command.expiresAtMs ||
            !isPinnedAndPermitted(command)) { stop(); return; }
        const ack = opened && readBrowserOnlyOpenAck({ ...opened, operationId: command.operationId });
        if (!ack) { reply(command.operationId, null); stop(); return; }
        clearTimeout(timer);
        timer = setTimeout(stop, Math.max(0, command.leaseExpiresAtMs - now));
        unrefTimer(timer);
        reply(command.operationId, ack);
      } catch {
        if (!operation.signal.aborted) reply(command.operationId, null);
        stop();
      }
    })();
  }
  link.on("message", receive);
  for (const event of LINK_ENDED) link.on(event, stop);
  lifetime.addEventListener("abort", stop, { once: true });
  if (lifetime.aborted) stop();
  return stop;
}

/** Shared scope of members; neither URL, UI focus nor a shortened lease can
 * substitute for the already authenticated exact slot and approved site. */
export function sameBrowserOnlyMemberLease(a: BrowserOnlyOpenCommand, b: BrowserOnlyOpenCommand): boolean {
  return a.ownerUserId === b.ownerUserId && a.sessionId === b.sessionId && a.taskId === b.taskId &&
    a.siteId === b.siteId && a.policyRevision === b.policyRevision && !!a.originSha256 &&
    a.originSha256 === b.originSha256 && a.registrationId === b.registrationId && a.runtimeId === b.runtimeId &&
    a.slotRevision === b.slotRevision && a.browserEpoch === b.browserEpoch &&
    a.connectionGeneration === b.connectionGeneration && a.attemptId === b.attemptId &&
    a.leaseExpiresAtMs === b.leaseExpiresAtMs;
}

/** The installed v2 child keeps each confirmed member alive separately.
 * Uncertain open/cancel seals the original attempt, never restores permission. */
export function bindBrowserOnlyMemberOpenReceiver(link: Link, lifetime: AbortSignal,
  isPinnedAndPermitted: (input: BrowserOnlyOpenCommand) => boolean,
  open: (input: BrowserOnlyOpenCommand, live: AbortSignal) => Promise<Omit<BrowserOnlyOpenAck, "operationId"> | null>,
  failed: () => void,
) {
  if (lifetime.aborted || link.connected !== true || !link.send) return null;
  const seen = new Set<string>();
  const members = new Map<string, { abort: AbortController; timer: ReturnType<typeof setTimeout> }>();
  let initial: BrowserOnlyOpenCommand | undefined;
  let pending: string | undefined;
  let done = false;
  const stop = () => {
    if (done) return;
    done = true;
    lifetime.removeEventListener("abort", stop);
    link.off("message", receive);
    for (const event of LINK_ENDED) link.off(event, stop);
    for (const member of members.values()) { clearTimeout(member.timer); member.abort.abort(); }
    members.clear();
  };
  const fail = () => { if (done) return; stop(); failed(); };
  const receive = (value: unknown) => {
    const v = object(value);
    if (!v || done || Object.keys(v).length !== 2) return;
    if (v.type === CANCEL && typeof v.operationId === "string" && members.has(v.operationId)) { fail(); return; }
    if (v.type !== REQUEST) return;
    const entered = Date.now();
    const command = parseBrowserOnlySiteOpen(v.command, entered);
    if (!command || !command.originSha256 || pending || members.size >= 2 || seen.size >= 4 ||
        seen.has(command.operationId) || initial && (!members.size || !sameBrowserOnlyMemberLease(initial, command))) return;
    try { if (!isPinnedAndPermitted(command)) return; } catch { return; }
    const id = command.operationId;
    initial ??= command;
    seen.add(id);
    pending = id;
    const member = { abort: new AbortController(), timer: setTimeout(fail, command.expiresAtMs - entered) };
    unrefTimer(member.timer);
    members.set(id, member);
    const current = () => !done && pending === id && members.get(id) === member &&
      Date.now() >= entered && Date.now() < command.expiresAtMs && isPinnedAndPermitted(command);
    void (async () => {
      try {
        const opened = await open(command, member.abort.signal);
        const ack = opened && readBrowserOnlyOpenAck({ ...opened, operationId: id });
        if (!ack || !current()) { fail(); return; }
        clearTimeout(member.timer);
        member.timer = setTimeout(fail, Math.max(0, command.leaseExpiresAtMs - Date.now()));
        unrefTimer(member.timer);
        pending = undefined;
        send(link, { type: ACK, operationId: id, result: ack }, fail);
      } catch { fail(); }
    })();
  };
  link.on("message", receive);
  for (const event of LINK_ENDED) link.on(event, stop);
  lifetime.addEventListener("abort", stop, { once: true });
  if (lifetime.aborted) stop();
  return Object.freeze({
    stop,
    memberRetired(id: string): boolean {
      const member = members.get(id);
      if (done || pending || !member) return false;
      members.delete(id);
      clearTimeout(member.timer);
      member.abort.abort();
      return true;
    },
  });
}
