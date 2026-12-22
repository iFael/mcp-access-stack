import { verifyPinnedOwnerPassword } from "@mcp-access-stack/mcp-owner-auth";
import {
  reserveBrowserOnlyPasswordAttempt, type AdminStorage, type DeviceAdminDashboard,
} from "./device-admin-dashboard.js";

const RECORD_KEY = "account:browser-only-desktop:v1:auxiliary";
const DRAFT_KEY = "account:browser-only-desktop-pairing:v1:auxiliary";
const DOMAIN = "mcp-vm2-desktop-control-v1";
const CHALLENGE_MS = 60_000;
const SESSION_MS = 120_000;
const FINGERPRINT = /^[a-f0-9]{64}(?![\s\S])/u;
const PUBLIC_KEY = /^04[a-f0-9]{128}(?![\s\S])/u;
const SIGNATURE = /^[a-f0-9]{128}(?![\s\S])/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?![\s\S])/u;

type DesktopAuthority = Readonly<{
  origin: string; ownerUserId: string; credentialVersion: string; clientId: string;
  registrationId: string; runtimeId: string; slotRevision: number; serverKeyFingerprint: string;
  sitePolicyRevision: number; expiresAtMs: number;
  /** Private native provider marker; absent for the existing configured-site lane. */
  nativeProvider?: true;
}>;
type DesktopOwnerSession = Pick<DesktopAuthority, "ownerUserId" | "credentialVersion"> &
  Readonly<{ sessionId: string; setupSessionExpiresAtMs: number }>;
type DesktopOwner = DesktopAuthority & DesktopOwnerSession;
type DesktopSetupSlot = Parameters<DeviceAdminDashboard["readBrowserOnlyConnectionOwner"]>[2];
export type DesktopControlSnapshot = DesktopAuthority & Readonly<{
  operationId: string; attemptId: string; browserEpoch: string; connectionGeneration: number;
  sessionId: string; taskId: string; tabId: string; selectionRevision: number; siteId: string;
  originSha256: string; leaseExpiresAtMs: number;
}>;

type Ports = Readonly<{
  origin: string;
  enabled(): boolean;
  // This must be the account's shared B authority mutation lane; the
  // transaction callback may retry and must not perform an external effect.
  runSerialized<T>(work: () => Promise<T>): Promise<T>;
  transact<T>(work: (tx: AdminStorage) => Promise<T>): Promise<T>;
  readExplicitOwnerSession(tx: AdminStorage, request: Request): Promise<DesktopOwner | null>;
  // Revoking the account's registered desktop needs owner authentication,
  // not an active browser lease or a uniquely selected Page.
  readRevocationOwnerSession(tx: AdminStorage, request: Request): Promise<DesktopOwnerSession | null>;
  confirmOwnerPassword(tx: AdminStorage, owner: DesktopOwnerSession, password: string, expiresAtMs: number): Promise<boolean>;
  // The caller supplies an accepted browser WebSocket's identity object, not a
  // connection id picked by the client. Adapter binds it to the exact current
  // BrowserOnlyOpenReceipt and observed v2 site policy in this transaction.
  readCurrentControlScope(tx: AdminStorage, connection: object): Promise<DesktopControlSnapshot | null>;
  // Server-only effect outside retryable storage transactions, under the shared lane.
  selectViewerAfterProof?(scope: DesktopControlSnapshot): boolean;
  /** Start the exact admitted native peer control after PoP and selection. The
   * synchronous entry may send, but the actual peer ACK must be awaited outside
   * the shared lane. No native input is admitted while this is outstanding. */
  openNativeControl?(connection: object, scope: DesktopControlSnapshot, expiresAtMs: number): Promise<boolean> | null;
  retireNativeControl?(connection: object, reason: "expired" | "retired"): void;
  // Separately proves the selected Page is open for normal input, not in
  // protected/login state. Do not map read-only phase or consent to this proof.
  readInputAdmission(tx: AdminStorage, scope: DesktopControlSnapshot, connection: object): Promise<boolean>;
}>;

type Device = Readonly<{
  version: 1; state: "pending" | "approved" | "revoked"; revision: number; operationId: string;
  ownerUserId: string; anchor: string; publicKey: string | null;
}>;
type Challenge = Readonly<{ id: string; statement: string; expiresAtMs: number }>;
type Pairing = Challenge & Readonly<{
  issuedAtMs: number; nextRevision: number; ownerUserId: string; actorSessionId: string;
  anchor: string; publicKey: string;
}>;
type ControlRequest = Challenge & Readonly<{ revision: number; scopeDigest: string; publicKey: string }>;
type ControlSession = Readonly<{ revision: number; scopeDigest: string; expiresAtMs: number; nativeProvider: boolean }>;

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function bounded(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}
function device(raw: unknown): Device | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (Object.keys(v).length !== 7 || v.version !== 1 ||
      (v.state !== "pending" && v.state !== "approved" && v.state !== "revoked") ||
      !positive(v.revision) || !bounded(v.ownerUserId) || !bounded(v.anchor) ||
      typeof v.operationId !== "string" || !UUID.test(v.operationId) ||
      (v.state === "revoked" ? v.publicKey !== null : typeof v.publicKey !== "string" || !PUBLIC_KEY.test(v.publicKey))) return null;
  return v as Device;
}
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}
function unhex(value: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}
async function digest(values: readonly unknown[]): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(values)))));
}
async function anchor(s: DesktopAuthority): Promise<string> {
  // Durable native consent and identity anchor the approved desktop key, not
  // a rotating physical/member or OAuth deadline. Legacy storage stays exactly
  // compatible. Every challenge, active scope and input still checks expiry.
  return digest(s.nativeProvider === true
    ? [DOMAIN + ":native", s.origin, s.ownerUserId, s.credentialVersion, s.clientId, s.registrationId, s.runtimeId,
      s.slotRevision, s.serverKeyFingerprint, s.sitePolicyRevision]
    : [DOMAIN, s.origin, s.ownerUserId, s.credentialVersion, s.clientId, s.registrationId, s.runtimeId,
      s.slotRevision, s.serverKeyFingerprint, s.sitePolicyRevision, s.expiresAtMs]);
}
async function selection(s: DesktopControlSnapshot): Promise<string> {
  return digest([await anchor(s), s.operationId, s.attemptId, s.browserEpoch, s.connectionGeneration, s.sessionId,
    s.taskId, s.tabId, s.selectionRevision, s.siteId, s.originSha256, s.leaseExpiresAtMs,
    ...(s.nativeProvider === true ? [s.expiresAtMs] : [])]);
}
function isAnchor(s: DesktopAuthority, origin: string): boolean {
  return s.origin === origin && [s.ownerUserId, s.credentialVersion, s.clientId, s.registrationId, s.runtimeId].every(bounded) &&
    FINGERPRINT.test(s.serverKeyFingerprint) && [s.slotRevision, s.sitePolicyRevision, s.expiresAtMs].every(positive) &&
    Date.now() < s.expiresAtMs;
}
function isScope(s: DesktopControlSnapshot, origin: string): boolean {
  return isAnchor(s, origin) && [s.operationId, s.attemptId, s.browserEpoch, s.sessionId, s.taskId, s.tabId, s.siteId].every(bounded) &&
    [s.connectionGeneration, s.selectionRevision, s.leaseExpiresAtMs].every(positive) &&
    FINGERPRINT.test(s.originSha256) && Date.now() < s.leaseExpiresAtMs;
}
function webOrigin(request: Request, origin: string): boolean {
  try {
    const url = new URL(request.url);
    return !request.signal.aborted && url.protocol === "https:" && url.origin === origin && request.headers.get("origin") === origin;
  } catch { return false; }
}
function setupPost(request: Request, origin: string): boolean {
  return webOrigin(request, origin) && request.method === "POST" && request.headers.get("sec-fetch-site") === "same-origin";
}
async function importPublicKey(encoded: string): Promise<CryptoKey | null> {
  if (!PUBLIC_KEY.test(encoded)) return null;
  return crypto.subtle.importKey("raw", unhex(encoded), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
    .catch(() => null);
}
async function verifies(publicKey: string, statement: string, signature: string): Promise<boolean> {
  if (!SIGNATURE.test(signature)) return false;
  const key = await importPublicKey(publicKey);
  return !!key && await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" },
    key, unhex(signature), new TextEncoder().encode(statement)).catch(() => false);
}
function challenge(purpose: "pair" | "control", origin: string, binding: string, expiresAtMs: number): Challenge {
  const id = crypto.randomUUID();
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  return { id, expiresAtMs, statement: JSON.stringify([DOMAIN, purpose, origin, id, nonce, binding, expiresAtMs]) };
}

/** This factory adapts the existing authenticated /setup/vm2 owner session. A
 * route must compute the anchor fields from its protected policy and observe
 * the live auxiliary pin; no fields in policy() come from the submitted form.
 * No viewer cookie or bearer supplied to the WebSocket counts as owner setup. */
export function createBrowserOnlyDesktopOwnerPorts(
  dashboard: Pick<DeviceAdminDashboard, "readBrowserOnlyConnectionOwner">,
  policy: (tx: AdminStorage) => Promise<Readonly<{
    slot: DesktopSetupSlot;
    anchor: Omit<DesktopAuthority, "credentialVersion">;
  }> | null>,
  readSetupSlot: () => DesktopSetupSlot | null,
): Pick<Ports, "readExplicitOwnerSession" | "readRevocationOwnerSession" | "confirmOwnerPassword"> {
  const readOwner = async (tx: AdminStorage, request: Request, slot: DesktopSetupSlot) => {
    const actor = await dashboard.readBrowserOnlyConnectionOwner(tx, request, slot);
    return actor?.userId === slot.ownerUserId
      ? { ownerUserId: actor.userId, sessionId: actor.sessionStorageKey, credentialVersion: actor.credentialVersion,
        setupSessionExpiresAtMs: actor.expiresAt } : null;
  };
  return {
    async readExplicitOwnerSession(tx, request) {
      const configured = await policy(tx);
      if (!configured) return null;
      const actor = await readOwner(tx, request, configured.slot);
      if (!actor || actor.ownerUserId !== configured.anchor.ownerUserId) return null;
      return { ...configured.anchor, ...actor };
    },
    async readRevocationOwnerSession(tx, request) {
      const slot = readSetupSlot();
      return slot ? readOwner(tx, request, slot) : null;
    },
    async confirmOwnerPassword(tx, actor, password, expiresAtMs) {
      return await reserveBrowserOnlyPasswordAttempt(tx, "browser-only-desktop-password-budget:v1:" + actor.ownerUserId,
        expiresAtMs) && verifyPinnedOwnerPassword(tx, actor.ownerUserId, actor.credentialVersion, password);
    },
  };
}

/** Authorization only; this does not mount a route or install an input port.
 * One approved key per account. Private control connections never share the
 * viewer cookie, and grants are not serialized across a restart. */
export class BrowserOnlyDesktopControl {
  readonly #closed = new WeakSet<object>();
  readonly #pending = new WeakMap<object, ControlRequest>();
  readonly #sessions = new WeakMap<object, ControlSession>();
  #active: object | undefined;
  #opening: Readonly<{ connection: object; permit: ControlSession }> | undefined;
  #nativeActive: Readonly<{ connection: object; timer: ReturnType<typeof setTimeout> }> | undefined;

  constructor(private readonly ports: Ports) {}

  async beginPairing(request: Request, publicKey: string): Promise<(Challenge & { nextRevision: number }) | null> {
    if (!this.ports.enabled() || !setupPost(request, this.ports.origin) || !await importPublicKey(publicKey)) return null;
    try {
      return await this.ports.runSerialized(() => this.ports.transact(async tx => {
        const actor = await this.ports.readExplicitOwnerSession(tx, request);
        const raw = await tx.get(RECORD_KEY);
        const prior = device(raw);
        if (!actor || !isAnchor(actor, this.ports.origin) || !bounded(actor.sessionId) ||
            (raw !== undefined && (!prior || prior.ownerUserId !== actor.ownerUserId))) return null;
        const nextRevision = (prior?.revision ?? 0) + 1;
        const issuedAtMs = Date.now();
        const expiresAtMs = Math.min(actor.expiresAtMs, actor.setupSessionExpiresAtMs, issuedAtMs + CHALLENGE_MS);
        if (request.signal.aborted || !positive(nextRevision) || expiresAtMs <= issuedAtMs) return null;
        const pin = await anchor(actor);
        const c = challenge("pair", this.ports.origin, await digest([pin, publicKey, nextRevision]), expiresAtMs);
        const draft: Pairing = { ...c, issuedAtMs, nextRevision, ownerUserId: actor.ownerUserId,
          actorSessionId: actor.sessionId, anchor: pin, publicKey };
        await tx.put(DRAFT_KEY, draft);
        return { id: c.id, statement: c.statement, expiresAtMs: c.expiresAtMs, nextRevision };
      }));
    } catch { return null; }
  }

  async confirmPairing(request: Request, id: string, signature: string, choice: string, password: string): Promise<boolean> {
    if (!this.ports.enabled() || !setupPost(request, this.ports.origin) || choice !== "approve-this-desktop" ||
        !UUID.test(id) || !SIGNATURE.test(signature) || !password || password.length > 2048) return false;
    try {
      return await this.ports.runSerialized(async () => {
        const stored = await this.ports.transact(async tx => {
          const d = await tx.get<Pairing>(DRAFT_KEY);
          const actor = await this.ports.readExplicitOwnerSession(tx, request);
          const raw = await tx.get(RECORD_KEY);
          const prior = device(raw);
          if (!this.ports.enabled() || !d || d.id !== id || !actor || !isAnchor(actor, this.ports.origin) ||
              !bounded(actor.sessionId) || d.actorSessionId !== actor.sessionId || d.ownerUserId !== actor.ownerUserId ||
              d.anchor !== await anchor(actor) || d.nextRevision !== (prior?.revision ?? 0) + 1 ||
              (raw !== undefined && (!prior || prior.ownerUserId !== actor.ownerUserId)) ||
              Date.now() >= d.expiresAtMs || request.signal.aborted) return null;
          // Consume even a bad proof from the authenticated setup browser.
          await tx.delete(DRAFT_KEY);
          if (!await verifies(d.publicKey, d.statement, signature) ||
              !await this.ports.confirmOwnerPassword(tx, actor, password, d.expiresAtMs) ||
              Date.now() >= d.expiresAtMs || request.signal.aborted) return null;
          const row: Device = { version: 1, state: "pending", revision: d.nextRevision, operationId: d.id,
            ownerUserId: d.ownerUserId, anchor: d.anchor, publicKey: d.publicKey };
          await tx.put(RECORD_KEY, row);
          return { row, expiresAtMs: d.expiresAtMs };
        });
        if (!stored) return false;
        const observed = await this.ports.transact(async tx => {
          const actor = await this.ports.readExplicitOwnerSession(tx, request);
          const existing = device(await tx.get(RECORD_KEY));
          const { row, expiresAtMs } = stored;
          if (!this.ports.enabled() || !actor || !isAnchor(actor, this.ports.origin) || !existing ||
              existing.state !== "pending" || existing.revision !== row.revision || existing.operationId !== row.operationId ||
              existing.ownerUserId !== row.ownerUserId || existing.publicKey !== row.publicKey ||
              existing.anchor !== row.anchor || await anchor(actor) !== row.anchor || Date.now() >= expiresAtMs ||
              request.signal.aborted) return false;
          await tx.put(RECORD_KEY, { ...row, state: "approved" } satisfies Device);
          // A timed-out or aborted acknowledgement must not leave a live grant.
          if (Date.now() >= expiresAtMs || request.signal.aborted) throw new Error("VM2 desktop observation expired");
          return true;
        });
        if (observed) this.retireControls();
        return observed;
      });
    } catch { return false; }
  }

  async revoke(request: Request, expectedRevision: number, choice: string, password: string): Promise<boolean> {
    if (!setupPost(request, this.ports.origin) || !positive(expectedRevision) || !positive(expectedRevision + 1) ||
        choice !== "revoke-this-desktop" || !password || password.length > 2048) return false;
    try {
      return await this.ports.runSerialized(async () => {
        const revoked = await this.ports.transact(async tx => {
          const actor = await this.ports.readRevocationOwnerSession(tx, request);
          const row = device(await tx.get(RECORD_KEY));
          if (!actor || !row || actor.ownerUserId !== row.ownerUserId || row.state === "revoked" ||
              row.revision !== expectedRevision || request.signal.aborted) return false;
          const deadline = Math.min(actor.setupSessionExpiresAtMs, Date.now() + CHALLENGE_MS);
          if (Date.now() >= deadline || !await this.ports.confirmOwnerPassword(tx, actor, password, deadline) ||
              Date.now() >= deadline || request.signal.aborted) return false;
          await tx.put(RECORD_KEY, { ...row, state: "revoked", revision: row.revision + 1, publicKey: null } satisfies Device);
          await tx.delete(DRAFT_KEY);
          return true;
        });
        if (revoked) this.retireControls();
        return revoked;
      });
    } catch { return false; }
  }

  async beginControl(request: Request, connection: object): Promise<Challenge | null> {
    if (this.#closed.has(connection) || !this.ports.enabled() || !webOrigin(request, this.ports.origin) || request.method !== "GET" ||
        request.headers.get("upgrade")?.toLowerCase() !== "websocket") return null;
    try {
      return await this.ports.runSerialized(async () => {
        this.drop(connection);
        const value = await this.ports.transact(async tx => {
          const s = await this.ports.readCurrentControlScope(tx, connection);
          const row = device(await tx.get(RECORD_KEY));
          if (!s || !isScope(s, this.ports.origin) || !row || row.state !== "approved" || !row.publicKey ||
              row.ownerUserId !== s.ownerUserId || row.anchor !== await anchor(s)) return null;
          const scopeDigest = await selection(s);
          const expiresAtMs = Math.min(s.expiresAtMs, s.leaseExpiresAtMs, Date.now() + CHALLENGE_MS);
          if (Date.now() >= expiresAtMs || request.signal.aborted || !this.ports.enabled()) return null;
          return { ...challenge("control", this.ports.origin, await digest([scopeDigest, row.revision]), expiresAtMs),
            publicKey: row.publicKey, revision: row.revision, scopeDigest };
        });
        if (!value || request.signal.aborted || this.#closed.has(connection)) return null;
        this.#pending.set(connection, value);
        return { id: value.id, statement: value.statement, expiresAtMs: value.expiresAtMs };
      });
    } catch { return null; }
  }

  async confirmControl(connection: object, id: string, signature: string): Promise<boolean> {
    if (this.#closed.has(connection) || !this.ports.enabled() || !UUID.test(id) || !SIGNATURE.test(signature)) return false;
    let opening: Readonly<{ connection: object; permit: ControlSession }> | undefined;
    try {
      const prepared = await this.ports.runSerialized(async () => {
        const c = this.#pending.get(connection);
        // The challenge cannot be moved to another socket or retried on this one.
        this.#pending.delete(connection);
        if (!c || c.id !== id || Date.now() >= c.expiresAtMs || !await verifies(c.publicKey, c.statement, signature)) return null;
        const result = await this.ports.transact(async tx => {
          const s = await this.ports.readCurrentControlScope(tx, connection);
          const row = device(await tx.get(RECORD_KEY));
          if (!s || !isScope(s, this.ports.origin) || !row || row.state !== "approved" || row.revision !== c.revision ||
              row.ownerUserId !== s.ownerUserId || row.publicKey !== c.publicKey || row.anchor !== await anchor(s) ||
              c.scopeDigest !== await selection(s) || Date.now() >= c.expiresAtMs || !this.ports.enabled()) return null;
          return { scope: Object.freeze({ ...s }), permit: { revision: row.revision, scopeDigest: c.scopeDigest, nativeProvider: s.nativeProvider === true,
            expiresAtMs: Math.min(s.expiresAtMs, s.leaseExpiresAtMs, Date.now() + SESSION_MS) } };
        });
        if (!result || this.#closed.has(connection) || Date.now() >= Math.min(c.expiresAtMs, result.permit.expiresAtMs) ||
            !this.ports.enabled() || this.ports.selectViewerAfterProof?.(result.scope) === false) return null;
        this.retireControls();
        if (result.scope.nativeProvider !== true) {
          this.#active = connection;
          this.#sessions.set(connection, result.permit);
          return { legacy: true } as const;
        }
        if (!this.ports.openNativeControl || !this.ports.retireNativeControl) return null;
        // Reserve the single control before invoking the server-only sender.
        // Its ACK must be actual, not a queued send or viewer/grant existence.
        opening = Object.freeze({ connection, permit: result.permit });
        this.#opening = opening;
        const ack = this.ports.openNativeControl(connection, result.scope, result.permit.expiresAtMs);
        if (!ack) { this.drop(connection); return null; }
        return { legacy: false, result, proofDeadline: c.expiresAtMs, publicKey: c.publicKey, ack, opening } as const;
      });
      if (!prepared) return false;
      if (prepared.legacy) return true;
      // Inbound ACK handling may need the same lane. Never await it inside
      // the account storage transaction or serialized authority mutation.
      const deadline = Math.min(prepared.proofDeadline, prepared.result.permit.expiresAtMs, Date.now() + 3000);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let accepted = false;
      try {
        accepted = await Promise.race([prepared.ack,
          new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now())); })]);
      } finally { clearTimeout(timer); }
      return await this.ports.runSerialized(async () => {
        const current = () => accepted === true && this.#opening === prepared.opening &&
          !this.#closed.has(connection) && this.ports.enabled() && Date.now() < deadline;
        const verified = current() && await this.ports.transact(async tx => {
          const scope = await this.ports.readCurrentControlScope(tx, connection);
          const row = device(await tx.get(RECORD_KEY));
          return !!scope && scope.nativeProvider === true && isScope(scope, this.ports.origin) &&
            !!row && row.state === "approved" && row.revision === prepared.result.permit.revision &&
            row.publicKey === prepared.publicKey && row.ownerUserId === scope.ownerUserId &&
            row.anchor === await anchor(scope) && prepared.result.permit.scopeDigest === await selection(scope) &&
            await this.ports.readInputAdmission(tx, scope, connection);
        });
        if (!verified || !current()) {
          if (this.#opening === prepared.opening) this.drop(connection);
          return false;
        }
        this.#opening = undefined;
        this.#active = connection;
        this.#sessions.set(connection, prepared.result.permit);
        const permit = prepared.result.permit;
        const timer = setTimeout(() => {
          if (this.#active === connection && this.#sessions.get(connection) === permit) this.drop(connection, "expired");
        }, Math.max(0, permit.expiresAtMs - Date.now()));
        this.#nativeActive = Object.freeze({ connection, timer });
        return true;
      });
    } catch {
      if (opening && this.#opening === opening) this.drop(connection);
      return false;
    }
  }

  // Available only after the independently confirmed control handshake, never
  // from a client-supplied mode, a viewer grant or the route's tab string.
  controlFrameDigestRequired(connection: object): boolean | null {
    const permit = this.#sessions.get(connection);
    if (this.#closed.has(connection) || this.#active !== connection || !permit ||
        Date.now() >= permit.expiresAtMs || !this.ports.enabled()) return null;
    if (permit.nativeProvider !== (this.#nativeActive?.connection === connection)) return null;
    return permit.nativeProvider;
  }

  async dispatchControl(connection: object, dispatch: (scope: DesktopControlSnapshot) => boolean): Promise<boolean> {
    if (this.#closed.has(connection) || !this.ports.enabled()) return false;
    try {
      return await this.ports.runSerialized(async () => {
        const permit = this.#sessions.get(connection);
        if (this.#active !== connection || !permit || Date.now() >= permit.expiresAtMs) {
          this.drop(connection);
          return false;
        }
        const scope = await this.ports.transact(async tx => {
          const s = await this.ports.readCurrentControlScope(tx, connection);
          const row = device(await tx.get(RECORD_KEY));
          if (!s || !isScope(s, this.ports.origin) || !row || row.state !== "approved" ||
              row.revision !== permit.revision || row.ownerUserId !== s.ownerUserId || row.anchor !== await anchor(s) ||
              permit.scopeDigest !== await selection(s) || !await this.ports.readInputAdmission(tx, s, connection) ||
              !isScope(s, this.ports.origin)) return null;
          return Object.freeze({ ...s });
        });
        if (!scope || this.#closed.has(connection) || this.#active !== connection || this.#sessions.get(connection) !== permit ||
            Date.now() >= permit.expiresAtMs || !this.ports.enabled()) {
          this.drop(connection);
          return false;
        }
        // No external effect occurs in the retryable transaction. The adapter
        // sends synchronously on the exact, still current B socket under the
        // same mutation fence; the child rechecks its current Page on use.
        return dispatch(scope) === true;
      });
    } catch { this.drop(connection); return false; }
  }

  closeConnection(connection: object): void {
    this.#closed.add(connection);
    this.drop(connection);
  }

  private retireControls(): void {
    if (this.#opening) this.drop(this.#opening.connection);
    if (this.#active) this.drop(this.#active);
  }

  private drop(connection: object, reason: "expired" | "retired" = "retired"): void {
    this.#pending.delete(connection);
    this.#sessions.delete(connection);
    if (this.#active === connection) this.#active = undefined;
    let native = false;
    if (this.#opening?.connection === connection) { this.#opening = undefined; native = true; }
    if (this.#nativeActive?.connection === connection) {
      clearTimeout(this.#nativeActive.timer);
      this.#nativeActive = undefined;
      native = true;
    }
    if (native) this.ports.retireNativeControl?.(connection, reason);
  }
}
