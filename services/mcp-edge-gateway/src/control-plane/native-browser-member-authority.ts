import type { AccountStorage } from "./account-store.js";

type Read = Pick<AccountStorage, "get">;
type Storage = AccountStorage & { transaction<T>(work: (tx: AccountStorage) => Promise<T>): Promise<T> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const MAX_LEASE = 60_000;
const EARLY = 9_000;
const MAX_TABS = 20;

export type NativeMemberActor = Readonly<{ ownerUserId: string; clientId: string; expiresAtMs: number;
  current(tx: Read): Promise<boolean> }>;
export type NativeMemberPeer = Readonly<{
  ownerUserId: string; registrationId: string; runtimeId: string; slotRevision: number; browserEpoch: string;
  attemptId: string; connectionGeneration: number; leaseRevision: number; leaseExpiresAtMs: number;
}>;
export type NativeMemberObservation = Readonly<{
  taskId: string; nativeTabId: string; origin: string; grantId: string; memberRevision: number; expiresAtMs: number;
}>;
type MemberControl = Readonly<{ authorizationId: string; leaseRevision: number;
  attemptId: string; browserEpoch: string; connectionGeneration: number }>;
type Retirement = MemberControl & Readonly<{ type: "native-member-retire"; member: NativeMemberObservation }>;
type Renewal = Readonly<{ type: "native-member-renew-request"; authorizationId: string; leaseRevision: number;
  attemptId: string; browserEpoch: string; connectionGeneration: number;
  member: NativeMemberObservation & Readonly<{ previousExpiresAtMs: number }> }>;
export type NativeMemberObservationRow = Readonly<{ version: 1; alias: string; session: string; ownerUserId: string; clientId: string;
  registrationId: string; runtimeId: string; slotRevision: number; browserEpoch: string;
  attemptId: string; connectionGeneration: number; member: NativeMemberObservation; authorizationId: string | null }>;
type Active = { row: NativeMemberObservationRow; actor: NativeMemberActor; socket: WebSocket; nativeSessionId: string;
  timer?: ReturnType<typeof setTimeout>;
  pending?: Renewal | Retirement; armed: boolean; checking: boolean; confirming: boolean };
type Ports = Readonly<{
  peer(socket: WebSocket): NativeMemberPeer | null;
  current(tx: Read, socket: WebSocket, row: NativeMemberObservationRow): Promise<boolean>;
  checkAffinity(tx: Read, row: NativeMemberObservationRow): Promise<boolean>;
}>;

function shape(v: unknown, keys: readonly string[]): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v) &&
    Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
}
const uuid = (x: unknown): x is string => typeof x === "string" && UUID.test(x);
const int = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;
const exact = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const key = (owner: string, alias: string) => "browser:native-member:v1:" + owner + ":" + alias;
function samePeer(row: NativeMemberObservationRow, p: NativeMemberPeer | null): p is NativeMemberPeer {
  return p !== null && row.ownerUserId === p.ownerUserId && row.registrationId === p.registrationId &&
    row.runtimeId === p.runtimeId && row.slotRevision === p.slotRevision && row.attemptId === p.attemptId &&
    row.browserEpoch === p.browserEpoch && row.connectionGeneration === p.connectionGeneration;
}
export function nativeMemberRequestedOrigin(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw || raw.length > 4096) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.username && !u.password && !u.port && u.hostname ? u.origin : null;
  } catch { return null; }
}
export function readNativeMemberObservation(event: unknown, peer: NativeMemberPeer | null, requestId: string,
  expected: Readonly<{ taskId: string; nativeTabId?: string; origin: string }>, now = Date.now()): NativeMemberObservation | null {
  if (!peer || !shape(event, ["type","requestId","leaseRevision","attemptId","browserEpoch","connectionGeneration","member"]) ||
      event.type !== "native-member-observed" || !uuid(event.requestId) || event.requestId !== requestId ||
      event.leaseRevision !== peer.leaseRevision || event.attemptId !== peer.attemptId ||
      event.browserEpoch !== peer.browserEpoch || event.connectionGeneration !== peer.connectionGeneration) return null;
  const m = event.member;
  if (!shape(m, ["taskId","nativeTabId","origin","grantId","memberRevision","expiresAtMs"]) ||
      m.taskId !== expected.taskId || typeof m.nativeTabId !== "string" || !/^personal:\d{1,12}$/u.test(m.nativeTabId) ||
      expected.nativeTabId !== undefined && m.nativeTabId !== expected.nativeTabId ||
      m.origin !== expected.origin || nativeMemberRequestedOrigin(m.origin) !== m.origin ||
      !uuid(m.grantId) || !int(m.memberRevision) || !int(m.expiresAtMs) ||
      m.expiresAtMs <= now || m.expiresAtMs > Math.min(now + MAX_LEASE, peer.leaseExpiresAtMs)) return null;
  return { taskId: expected.taskId, nativeTabId: m.nativeTabId, origin: expected.origin, grantId: m.grantId,
    memberRevision: m.memberRevision, expiresAtMs: m.expiresAtMs };
}

/** Member authorization is a successful explicit native open/navigation and a
 * revocable proof of that authenticated session. A provider ACK, viewer or
 * network request is never enough. No bearer, JTI, or URL path is persisted. */
export class NativeBrowserMemberAuthority {
  #active = new Map<string, Active>();
  constructor(private readonly storage: Storage, private readonly ports: Ports) {}

  async admit(tx: AccountStorage, socket: WebSocket, alias: string, session: string, actor: NativeMemberActor,
    member: NativeMemberObservation, signal: AbortSignal): Promise<NativeMemberObservationRow | null> {
    const p = this.ports.peer(socket), at = Date.now();
    if (!p || p.ownerUserId !== actor.ownerUserId || !session || session.length > 128 || signal.aborted ||
        !/^native-vm2-tab:[0-9a-f-]{36}$/u.test(alias) || member.expiresAtMs <= at ||
        member.expiresAtMs > Math.min(p.leaseExpiresAtMs, actor.expiresAtMs)) return null;
    const row: NativeMemberObservationRow = { version: 1, alias, session, ownerUserId: p.ownerUserId, clientId: actor.clientId,
      registrationId: p.registrationId, runtimeId: p.runtimeId, slotRevision: p.slotRevision, browserEpoch: p.browserEpoch,
      attemptId: p.attemptId, connectionGeneration: p.connectionGeneration, member, authorizationId: null };
    const k = key(row.ownerUserId, alias);
    this.#prune();
    const existing = this.#active.get(k);
    if (existing?.pending || existing?.checking || (!existing && this.#active.size >= MAX_TABS)) return null;
    const old = await tx.get<NativeMemberObservationRow>(k);
    if (old && (!samePeer(old, p) || old.clientId !== row.clientId || old.session !== row.session ||
        old.member.taskId !== member.taskId || old.member.nativeTabId !== member.nativeTabId ||
        (old.member.grantId === member.grantId ? !exact(old.member, member) : member.memberRevision !== 1))) return null;
    if (!old && member.memberRevision !== 1) return null;
    if (!await this.ports.checkAffinity(tx, row) || !await this.ports.current(tx, socket, row) ||
        !await actor.current(tx) || !samePeer(row, this.ports.peer(socket)) || signal.aborted ||
        Date.now() >= row.member.expiresAtMs) return null;
    await tx.put(k, row);
    return row;
  }

  arm(row: NativeMemberObservationRow, actor: NativeMemberActor, socket: WebSocket, nativeSessionId: string): boolean {
    const k = key(row.ownerUserId, row.alias);
    this.#prune();
    const prior = this.#active.get(k);
    if ((!prior && this.#active.size >= MAX_TABS) || !samePeer(row, this.ports.peer(socket)) ||
        !/^[\x21-\x7e]{1,256}$/u.test(nativeSessionId) || prior && prior.nativeSessionId !== nativeSessionId) return false;
    if (prior) {
      if (prior.pending || prior.checking) return false;
      this.#drop(prior);
    }
    const active: Active = { row, actor, socket, nativeSessionId, armed: true, checking: false, confirming: false };
    this.#active.set(k, active);
    this.#schedule(active);
    return true;
  }

  /** Re-anchor only a fresh owner invocation for the exact already-admitted
   * alias and same session. Same token expiry/no proof never extends anything. */
  async refreshActor(socket: WebSocket, owner: string, alias: string, session: string,
    actor: NativeMemberActor, signal: AbortSignal): Promise<void> {
    const k = key(owner, alias), a = this.#active.get(k);
    if (!a || a.socket !== socket || a.pending || a.checking || a.confirming || signal.aborted ||
        actor.ownerUserId !== owner || a.row.clientId !== actor.clientId || a.row.session !== session ||
        actor.expiresAtMs <= a.actor.expiresAtMs || !samePeer(a.row, this.ports.peer(socket)) ||
        Date.now() >= Math.min(a.row.member.expiresAtMs, actor.expiresAtMs)) return;
    const row = a.row, old = a.actor;
    try {
      const current = await this.storage.transaction(async tx => exact(await tx.get(k), row) &&
        await actor.current(tx) && await this.ports.current(tx, socket, row) && await this.ports.checkAffinity(tx, row));
      if (!current || signal.aborted || this.#active.get(k) !== a || a.row !== row || a.actor !== old ||
          a.pending || a.checking || a.confirming || !samePeer(row, this.ports.peer(socket)) ||
          Date.now() >= Math.min(row.member.expiresAtMs, actor.expiresAtMs)) return;
      a.actor = actor;
      this.#schedule(a);
    } catch { /* Existing authority never extends from a failed observation. */ }
  }

  async readBoundNativeSession(tx: Read, socket: WebSocket, owner: string, selector: Readonly<{
    alias?: string; taskId?: string; session?: string }>): Promise<string | null> {
    const ids = new Set<string>();
    for (const a of this.#active.values()) {
      const r = a.row;
      if (a.socket !== socket || r.ownerUserId !== owner ||
          selector.alias !== undefined && selector.alias !== r.alias ||
          selector.taskId !== undefined && selector.taskId !== r.member.taskId ||
          selector.session !== undefined && selector.session !== r.session ||
          !await this.#valid(tx,a) || !exact(await tx.get(key(owner,r.alias)),r) || !this.#current(a)) continue;
      ids.add(a.nativeSessionId);
    }
    return ids.size === 1 ? [...ids][0]! : null;
  }
  hasPendingRenewalConfirmation(socket: WebSocket, id: string): boolean {
    return [...this.#active.values()].some(a => a.socket === socket && a.pending?.type === "native-member-renew-request" &&
      a.pending.authorizationId === id && this.#current(a));
  }

  async recordClosed(tx: AccountStorage, socket: WebSocket, owner: string, aliases: readonly string[]): Promise<void> {
    const peer = this.ports.peer(socket);
    for (const alias of aliases) {
      const k = key(owner, alias), row = await tx.get<NativeMemberObservationRow>(k);
      if (row && row.alias === alias && row.ownerUserId === owner && samePeer(row, peer)) await tx.delete(k);
    }
  }
  forgetClosed(socket: WebSocket, owner: string, aliases: readonly string[]): void {
    for (const alias of aliases) {
      const a = this.#active.get(key(owner, alias));
      if (a?.socket === socket) this.#drop(a);
    }
  }
  #prune(): void {
    const now = Date.now();
    for (const a of this.#active.values()) {
      if (!samePeer(a.row, this.ports.peer(a.socket)) || now >= a.row.member.expiresAtMs) {
        if (a.pending?.type === "native-member-renew-request") this.#fail(a, true);
        else this.#drop(a);
      }
    }
  }

  forget(socket: WebSocket): void {
    for (const active of this.#active.values()) if (active.socket === socket) this.#drop(active);
  }

  async confirmed(socket: WebSocket, frame: unknown): Promise<void> {
    if (!shape(frame, ["type","authorizationId","leaseRevision","attemptId","browserEpoch","connectionGeneration","member"]) ||
        (frame.type !== "native-member-renew-confirmed" && frame.type !== "native-member-retire-confirmed")) return;
    const a = [...this.#active.values()].find(item => item.socket === socket && item.pending?.authorizationId === frame.authorizationId);
    const pending = a?.pending;
    if (!a || !pending || a.confirming) return;
    const retiring = pending.type === "native-member-retire";
    if (frame.type !== (retiring ? "native-member-retire-confirmed" : "native-member-renew-confirmed") ||
        frame.leaseRevision !== pending.leaseRevision || frame.attemptId !== pending.attemptId ||
        frame.browserEpoch !== pending.browserEpoch || frame.connectionGeneration !== pending.connectionGeneration ||
        !shape(frame.member, Object.keys(pending.member)) ||
        Object.entries(pending.member).some(([k, value]) => (frame.member as Record<string, unknown>)[k] !== value))
      return this.#fail(a, true);
    if (retiring) return this.#drop(a);
    a.confirming = true;
    const row = a.row, k = key(row.ownerUserId, row.alias);
    const { previousExpiresAtMs: _, ...member } = (pending as Renewal).member;
    const next: NativeMemberObservationRow = { ...row, member, authorizationId: pending.authorizationId };
    try {
      const settled = await this.storage.transaction(async tx => {
        if (a.pending !== pending || !await this.#valid(tx, a) || !exact(await tx.get(k), row) ||
            a.pending !== pending || !this.#current(a) || member.expiresAtMs > (this.ports.peer(a.socket)?.leaseExpiresAtMs ?? 0)) return false;
        await tx.put(k, next);
        if (!this.#current(a) || a.pending !== pending) throw Error("VM2 member renewal became stale");
        return true;
      });
      if (!settled || !this.#current(a) || a.pending !== pending) return this.#fail(a, true);
      a.row = next;
      delete a.pending;
      this.#schedule(a);
    } catch { this.#fail(a, true); }
    finally { a.confirming = false; }
  }

  async readObserved(tx: Read, socket: WebSocket, owner: string, alias: string):
    Promise<(NativeMemberObservationRow & Readonly<{ authorityExpiresAtMs: number }>) | null> {
    const a = this.#active.get(key(owner, alias));
    if (a?.socket !== socket || a.pending || !await this.#valid(tx, a) ||
        !exact(await tx.get(key(owner, alias)), a.row) || !this.#current(a)) return null;
    return { ...a.row, authorityExpiresAtMs: a.actor.expiresAtMs };
  }

  /** One read-only retry hint for an already authorized Watch session. Only
   * the genuinely outstanding exact renewal may return this old member.
   * No frame/control, authority extension or retry of an operation. */
  async readPendingRenewal(tx: Read, socket: WebSocket, owner: string, alias: string):
    Promise<(NativeMemberObservationRow & Readonly<{ authorityExpiresAtMs:number; retryAfterMs:number }>) | null> {
    const a = this.#active.get(key(owner,alias)), pending = a?.pending, row = a?.row;
    if (!a || !row || a.socket !== socket || pending?.type !== "native-member-renew-request" ||
        pending.member.grantId !== row.member.grantId || pending.member.taskId !== row.member.taskId ||
        pending.member.nativeTabId !== row.member.nativeTabId || pending.member.origin !== row.member.origin ||
        pending.member.previousExpiresAtMs !== row.member.expiresAtMs ||
        pending.member.memberRevision !== row.member.memberRevision + 1 ||
        !await this.#valid(tx,a) || !exact(await tx.get(key(owner,alias)),row) ||
        this.#active.get(key(owner,alias)) !== a || a.pending !== pending || a.row !== row ||
        !this.#current(a)) return null;
    // The actual renewal attempt is bounded at 4.5 s by #renew. The watch's
    // single fresh request waits beyond that deadline, without ever sending bytes.
    const retryAfterMs = Math.min(4750, Math.max(250, row.member.expiresAtMs-Date.now()+250));
    return { ...row, authorityExpiresAtMs:a.actor.expiresAtMs, retryAfterMs };
  }

  #schedule(a: Active, wait?: number): void {
    clearTimeout(a.timer);
    const remaining = Math.min(a.row.member.expiresAtMs, a.actor.expiresAtMs) - Date.now();
    if (remaining <= 0) return this.#drop(a);
    a.timer = setTimeout(() => { void this.#renew(a); }, wait ?? Math.max(0, remaining - EARLY));
  }

  #current(a: Active): boolean {
    const now = Date.now();
    return a.armed && samePeer(a.row, this.ports.peer(a.socket)) &&
      now < a.row.member.expiresAtMs && now < a.actor.expiresAtMs;
  }
  async #valid(tx: Read, a: Active): Promise<boolean> {
    return this.#current(a) && await a.actor.current(tx) && await this.ports.checkAffinity(tx, a.row) &&
      await this.ports.current(tx, a.socket, a.row) && this.#current(a);
  }
  async #renew(a: Active): Promise<void> {
    if (!this.#current(a)) return this.#retire(a);
    if (a.checking || a.pending) return;
    const p = this.ports.peer(a.socket)!;
    const row = a.row, old = row.member, now = Date.now();
    const nextUntil = Math.min(now + MAX_LEASE, p.leaseExpiresAtMs, a.actor.expiresAtMs);
    const remaining = old.expiresAtMs - now;
    if (remaining < 1000 || nextUntil <= old.expiresAtMs) {
      if (remaining > 2000 && a.actor.expiresAtMs > old.expiresAtMs) this.#schedule(a, 750);
      else this.#drop(a); // No request sent; the exact old physical expiry remains the cap.
      return;
    }
    a.checking = true;
    try {
      const approved = await this.storage.transaction(async tx => await this.#valid(tx, a) &&
        exact(await tx.get(key(row.ownerUserId, row.alias)), row) && this.#current(a));
      const currentPeer = this.ports.peer(a.socket);
      if (!approved || !this.#current(a) || !samePeer(row, currentPeer)) return this.#retire(a);
      if (currentPeer.leaseRevision !== p.leaseRevision) return this.#schedule(a, 0);
      if (old.expiresAtMs - Date.now() < 1000 || !Number.isSafeInteger(old.memberRevision + 1)) return this.#drop(a);
      const request: Renewal = { type: "native-member-renew-request", authorizationId: crypto.randomUUID(),
        leaseRevision: p.leaseRevision, attemptId: p.attemptId, browserEpoch: p.browserEpoch, connectionGeneration: p.connectionGeneration,
        member: { ...old, memberRevision: old.memberRevision + 1, expiresAtMs: nextUntil, previousExpiresAtMs: old.expiresAtMs } };
      a.pending = request;
      a.timer = setTimeout(() => this.#fail(a, true), Math.min(4500, old.expiresAtMs - Date.now()));
      try { a.socket.send(JSON.stringify(request)); } catch { this.#fail(a, true); }
    } catch { this.#fail(a, !!a.pending); }
    finally { a.checking = false; }
  }

  #retire(a: Active): void {
    const peer = this.ports.peer(a.socket);
    const old = a.row.member, remaining = old.expiresAtMs - Date.now();
    if (!a.armed || !samePeer(a.row, peer) || remaining <= 0) return this.#drop(a);
    if (a.pending) return;
    const request: Retirement = { type: "native-member-retire", authorizationId: crypto.randomUUID(),
      leaseRevision: peer.leaseRevision, attemptId: peer.attemptId, browserEpoch: peer.browserEpoch,
      connectionGeneration: peer.connectionGeneration, member: old };
    a.pending = request;
    clearTimeout(a.timer);
    a.timer = setTimeout(() => remaining <= 4500 ? this.#drop(a) : this.#fail(a, true), Math.min(4500, remaining));
    try { a.socket.send(JSON.stringify(request)); } catch { this.#fail(a, true); }
  }

  #fail(a: Active, uncertain: boolean): void {
    this.#drop(a);
    // A possibly extended physical deadline after an unconfirmed effect cannot
    // be trusted. The already-authenticated provider lifetime is the fallback
    // fence; this is never a retry or a different-target operation.
    if (uncertain) try { a.socket.close(1008, "Native browser member renewal unconfirmed"); } catch {}
  }
  #drop(a: Active): void {
    a.armed = false;
    clearTimeout(a.timer);
    delete a.pending;
    const k = key(a.row.ownerUserId, a.row.alias);
    if (this.#active.get(k) === a) this.#active.delete(k);
  }
}
