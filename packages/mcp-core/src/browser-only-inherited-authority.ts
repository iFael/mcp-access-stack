/** Private authority contract for one explicitly paired Linux B Worker.
 * IPC authenticates the parent process, not an arbitrary message/HTTP caller.
 * Neither this module nor environment flags start a process or grant access. */
export type BrowserOnlyInheritedGrant = Readonly<{
  purpose: "view-frame"; grantId: string; sessionRef: string; ownerUserId: string;
  registrationId: string; slotId: "auxiliary"; slotRevision: number; runtimeId: string;
  browserEpoch: string; taskId: string; tabId: string; selectionRevision: number;
  connectionGeneration: number; attemptId: string; expiresAtMs: number; leaseExpiresAtMs: number;
}>;

export type BrowserOnlyLocalSelection = Readonly<{
  phase: "view-only-safe"; ownerScope: string; sessionId: string; taskId: string;
  tabId: string; selectionRevision: number; ended: AbortSignal;
}>;

type Link = Readonly<{
  connected?: boolean | undefined;
  send?(message: object, callback?: (error: Error | null) => void): boolean;
  on(event: string, listener: (value: unknown) => void): unknown;
  off(event: string, listener: (value: unknown) => void): unknown;
  disconnect?(): void;
}>;
type RuntimeGrant = Readonly<{
  binding: BrowserOnlyInheritedGrant & Readonly<{ ownerScope: string; sessionId: string; viewerSessionRef: string }>;
  revoked: AbortSignal;
  observe(): Readonly<{ phase: "view-only-safe"; binding: RuntimeGrant["binding"] }> | null;
}>;
type Stamp = Readonly<{
  epoch: string; registrationId: string; generation: number; revision: number; grantId: string;
}>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const REF = /^[A-Za-z0-9_-]{1,128}$/u;
const EVENTS = ["disconnect", "exit", "error"] as const;
const MAX_GRANT_MS = 30_000;
const MAX_GRANTS = 128;
const ACK_MS = 1_000;
const OFFER = "mcp:browser-only-authority:offer";
const ACK = "mcp:browser-only-authority:ack";
const REVOKE = "mcp:browser-only-authority:revoke";
const END = "mcp:browser-only-authority:end";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function uuid(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && UUID.test(value);
}
function ref(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && REF.test(value) && !/[\r\n]/u.test(value);
}
function positive(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value > 0;
}
/** Structural task identifier for the existing viewer wire only. The native
 * owner-scoped default task has a server-derived session hash; accepting this
 * shape proves no authority. Every use must still bind the exact task/member. */
export function isBrowserOnlyViewerTaskId(value: unknown): value is string {
  return typeof value === "string" && (value.startsWith("task-") && uuid(value.slice(5)) ||
    /^task-session-[a-f0-9]{64}(?![\s\S])/u.test(value));
}
function prefixed(value: unknown, prefix: string): value is string {
  return typeof value === "string" && value.startsWith(prefix) && uuid(value.slice(prefix.length));
}
export function readBrowserOnlyInheritedGrant(value: unknown, now: number): BrowserOnlyInheritedGrant | null {
  const b = record(value);
  if (!b || Object.keys(b).length !== 16 || b.purpose !== "view-frame" || b.slotId !== "auxiliary" ||
      !uuid(b.grantId) || !ref(b.sessionRef) || !ref(b.ownerUserId) || !ref(b.registrationId) ||
      !positive(b.slotRevision) || !prefixed(b.runtimeId, "rt_") || !uuid(b.browserEpoch) ||
      !isBrowserOnlyViewerTaskId(b.taskId) || !ref(b.tabId) || !positive(b.selectionRevision) ||
      !positive(b.connectionGeneration) || !prefixed(b.attemptId, "bca_") ||
      !positive(b.expiresAtMs) || !positive(b.leaseExpiresAtMs) || !(now < b.expiresAtMs) ||
      b.expiresAtMs > b.leaseExpiresAtMs || b.expiresAtMs - now > MAX_GRANT_MS) return null;
  return Object.freeze({ ...b }) as BrowserOnlyInheritedGrant;
}
function leaseKey(g: BrowserOnlyInheritedGrant): string {
  return JSON.stringify([g.ownerUserId, g.registrationId, g.slotRevision, g.runtimeId, g.browserEpoch,
    g.connectionGeneration, g.attemptId, g.leaseExpiresAtMs]);
}
function sameGrant(a: BrowserOnlyInheritedGrant, b: BrowserOnlyInheritedGrant): boolean {
  return a.purpose === b.purpose && a.grantId === b.grantId && a.sessionRef === b.sessionRef &&
    a.taskId === b.taskId && a.tabId === b.tabId && a.selectionRevision === b.selectionRevision &&
    a.expiresAtMs === b.expiresAtMs && leaseKey(a) === leaseKey(b);
}
function stamp(epoch: string, g: BrowserOnlyInheritedGrant): Stamp {
  return Object.freeze({ epoch, registrationId: g.registrationId, generation: g.connectionGeneration,
    revision: g.selectionRevision, grantId: g.grantId });
}
function sameStamp(value: unknown, expected: Stamp): boolean {
  const v = record(value);
  return !!v && Object.keys(v).length === 5 && v.epoch === expected.epoch &&
    v.registrationId === expected.registrationId && v.generation === expected.generation &&
    v.revision === expected.revision && v.grantId === expected.grantId;
}
function send(link: Link, data: object, close: () => void): boolean {
  try {
    if (link.connected === true && link.send?.(data, error => { if (error) close(); }) === true) return true;
  } catch { /* Lost/uncertain handoff is terminal, never replay the offer. */ }
  close();
  return false;
}
function unrefTimer(timer: unknown): void {
  // Node timers support unref; Web Worker timers are numeric.
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") timer.unref();
}

function disconnect(link: Link): void {
  try { if (link.connected === true) link.disconnect?.(); } catch { /* Already disconnected. */ }
}

/** Attach to the exact ChildProcess selected by the existing B supervisor.
 * isClaimed is the caller's current, independently verified B authority; an
 * HTTP bearer or request cannot instantiate this sender. */
export function createBrowserOnlyAuthoritySender(link: Link, isClaimed: (grant: BrowserOnlyInheritedGrant) => boolean) {
  if (process.platform !== "linux" || link.connected !== true || !link.send) return null;
  const epoch = crypto.randomUUID();
  const seen = new Set<string>();
  let closed = false;
  let boundLease: string | undefined;
  let pending: { grant: BrowserOnlyInheritedGrant; wire: BrowserOnlyInheritedGrant; exact: Stamp; signal: AbortSignal;
    finish: (ok: boolean) => void } | undefined;
  let active: { grant: BrowserOnlyInheritedGrant; wire: BrowserOnlyInheritedGrant; exact: Stamp; controller: AbortController;
    dispose: () => void } | undefined;

  function check(grant: BrowserOnlyInheritedGrant): boolean {
    try { return !closed && link.connected === true && grant.expiresAtMs > Date.now() && isClaimed(grant) === true; } catch { return false; }
  }
  function retire() {
    if (!active) return;
    const prior = active;
    active = undefined;
    prior.dispose();
    prior.controller.abort();
  }
  function close() {
    if (closed) return;
    closed = true;
    pending?.finish(false);
    retire();
    link.off("message", receive);
    for (const event of EVENTS) link.off(event, close);
    disconnect(link);
  }
  function receive(value: unknown) {
    const m = record(value);
    if (!m || closed) return;
    if (m.type === END && active && sameStamp(m.stamp, active.exact)) { retire(); return; }
    const offer = pending;
    if (!offer || m.type !== ACK || !sameStamp(m.stamp, offer.exact)) return;
    if (m.ok !== true || offer.signal.aborted || !sameGrant(offer.wire, offer.grant) || !check(offer.grant)) {
      offer.finish(false);
      if (m.ok === true) close();
      return;
    }
    const controller = new AbortController();
    const toEnd = () => revoke(offer.wire);
    const timer = setTimeout(toEnd, Math.max(0, offer.grant.expiresAtMs - Date.now()));
    unrefTimer(timer);
    offer.signal.addEventListener("abort", toEnd, { once: true });
    active = { grant: offer.grant, wire: offer.wire, exact: offer.exact, controller, dispose: () => {
      clearTimeout(timer);
      offer.signal.removeEventListener("abort", toEnd);
    } };
    offer.finish(true);
  }
  function revoke(grant: BrowserOnlyInheritedGrant) {
    if (!active || !sameGrant(active.wire, grant)) return;
    const exact = active.exact;
    retire();
    send(link, { type: REVOKE, stamp: exact }, close);
  }
  link.on("message", receive);
  for (const event of EVENTS) link.on(event, close);
  return Object.freeze({
    authorize(grant: BrowserOnlyInheritedGrant, signal: AbortSignal): Promise<boolean> {
      const wire = readBrowserOnlyInheritedGrant(grant, Date.now());
      if (!wire || signal.aborted || !check(grant) || pending || seen.has(wire.grantId) || seen.size >= MAX_GRANTS) {
        return Promise.resolve(false);
      }
      const lease = leaseKey(wire);
      if (boundLease !== undefined && boundLease !== lease) { close(); return Promise.resolve(false); }
      if (active) return Promise.resolve(false);
      boundLease = lease;
      seen.add(wire.grantId);
      const exact = stamp(epoch, wire);
      return new Promise(resolve => {
        const timer = setTimeout(close, Math.min(ACK_MS, wire.expiresAtMs - Date.now()));
        unrefTimer(timer);
        signal.addEventListener("abort", close, { once: true });
        pending = { grant, wire, exact, signal, finish(ok) {
          pending = undefined;
          signal.removeEventListener("abort", close);
          clearTimeout(timer);
          resolve(ok);
        } };
        send(link, { type: OFFER, stamp: exact, grant: wire }, close);
      });
    },
    signalFor(grant: BrowserOnlyInheritedGrant): AbortSignal | null {
      if (!active || !sameGrant(active.wire, grant)) return null;
      if (!sameGrant(active.wire, active.grant) || !check(active.grant)) { revoke(active.wire); return null; }
      return active.controller.signal;
    },
    revoke,
    close,
  });
}

/** Install only in the selected child on its own inherited process link.
 * Locally observed ownership, document revision and safe phase are required;
 * no selection is minted from a parent frame or HTTP request. */
export function createBrowserOnlyAuthorityReceiver(link: Link,
  observeSelection: (grant: BrowserOnlyInheritedGrant) => BrowserOnlyLocalSelection | null,
) {
  if (process.platform !== "linux" || link.connected !== true || !link.send) return null;
  const seen = new Set<string>();
  let closed = false;
  let boundEpoch: string | undefined;
  let boundLease: string | undefined;

  function prepare(g: BrowserOnlyInheritedGrant, exact: Stamp, local: BrowserOnlyLocalSelection) {
    const terminal = new AbortController();
    const signal = AbortSignal.any([terminal.signal, local.ended]);
    const binding = Object.freeze({
      ...g, ownerScope: local.ownerScope, sessionId: local.sessionId, viewerSessionRef: g.sessionRef,
    });
    const grant: RuntimeGrant = Object.freeze({ binding, revoked: signal,
      observe: () => current() === grant ? { phase: "view-only-safe" as const, binding } : null });
    const timer = setTimeout(() => terminal.abort(), Math.max(0, g.expiresAtMs - Date.now()));
    unrefTimer(timer);
    const end = () => {
      clearTimeout(timer);
      if (active?.grant !== grant) return;
      active = undefined;
      if (!closed) send(link, { type: END, stamp: exact }, close);
    };
    signal.addEventListener("abort", end, { once: true });
    return { grant, terminal, exact, local };
  }
  let active: ReturnType<typeof prepare> | undefined;

  function localFor(g: BrowserOnlyInheritedGrant): BrowserOnlyLocalSelection | null {
    try {
      const local = observeSelection(g);
      return local?.phase === "view-only-safe" && local.ended instanceof AbortSignal && !local.ended.aborted &&
        uuid(local.sessionId) && local.ownerScope === g.ownerUserId && local.taskId === g.taskId &&
        local.tabId === g.tabId && local.selectionRevision === g.selectionRevision ? local : null;
    } catch { return null; }
  }
  function current(): RuntimeGrant | null {
    const slot = active;
    if (closed || link.connected !== true || !slot || slot.grant.revoked.aborted) return null;
    const b = slot.grant.binding;
    const local = localFor(b);
    if (Date.now() < b.expiresAtMs && local?.sessionId === slot.local.sessionId &&
        local.ended === slot.local.ended) return slot.grant;
    slot.terminal.abort();
    return null;
  }
  function close() {
    if (closed) return;
    closed = true;
    active?.terminal.abort();
    link.off("message", receive);
    for (const event of EVENTS) link.off(event, close);
    disconnect(link);
  }
  function receive(value: unknown) {
    const m = record(value);
    if (!m || closed) return;
    if (m.type === REVOKE && active && sameStamp(m.stamp, active.exact)) { active.terminal.abort(); return; }
    if (m.type !== OFFER || Object.keys(m).length !== 3) return;
    const g = readBrowserOnlyInheritedGrant(m.grant, Date.now());
    const incoming = record(m.stamp);
    if (!g || !uuid(incoming?.epoch)) return;
    const exact = stamp(incoming.epoch, g);
    if (!sameStamp(incoming, exact)) return;
    const lease = leaseKey(g);
    if ((boundEpoch && boundEpoch !== exact.epoch) || (boundLease && boundLease !== lease)) { close(); return; }
    const local = localFor(g);
    if (current() || !local || seen.has(g.grantId) || seen.size >= MAX_GRANTS) {
      send(link, { type: ACK, stamp: exact, ok: false }, close);
      return;
    }
    boundEpoch = exact.epoch;
    boundLease = lease;
    seen.add(g.grantId);
    active = prepare(g, exact, local);
    send(link, { type: ACK, stamp: exact, ok: current() !== null }, close);
  }
  link.on("message", receive);
  for (const event of EVENTS) link.on(event, close);
  return Object.freeze({ current, close });
}
