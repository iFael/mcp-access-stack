import { readPinnedOwnerCredentialVersion } from "@mcp-access-stack/mcp-owner-auth";
import type { AccountStorage } from "./account-store.js";
import type { EdgeOwnerOAuth } from "./owner-oauth.js";

const DRAFT_KEY = "browser-only:viewer-consent:v1:draft";
const CURRENT_KEY = "browser-only:viewer-consent:v1:current";
const AUTOMATIC_KEY = "browser-only:viewer-consent:v1:automatic";
const AUTOMATIC_GRANT_MS = 5_000;
const COOKIE = "__Secure-mcpv3-browser-only-viewer";
const DRAFT_MS = 120_000;
const GRANT_MS = 30_000;
const OPAQUE = /^[A-Za-z0-9_-]{1,128}$/u;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const RUNTIME = new RegExp(`^rt_${UUID}$`, "u");
const EPOCH = new RegExp(`^${UUID}$`, "u");

export type BrowserOnlyViewerSelection = Readonly<{
  slotId: "auxiliary";
  ownerUserId: string;
  registrationId: string;
  runtimeId: string;
  browserEpoch: string;
  taskId: string;
  tabId: string;
  slotRevision: number;
  selectionRevision: number;
  connectionGeneration: number;
  attemptId: string;
  leaseExpiresAtMs: number;
}>;

type Owner = Readonly<{ userId: string; credentialVersion: string }>;

type AutomaticSelection = Readonly<{
  selection: BrowserOnlyViewerSelection;
  profileId: string;
  keyVersion: number;
  keyFingerprint: string;
  phase: "view-only-safe";
}>;
type AutomaticViewerSession = Owner & Readonly<{ sessionRef: string; expiresAtMs: number }>;
type AutomaticPolicy = Readonly<{ revision: string; ownerUserId: string; credentialVersion: string; scope: string | null }>;
type ViewerScope = Pick<BrowserOnlyViewerSelection, "runtimeId" | "browserEpoch" | "taskId" | "tabId">;
type AutomaticAccess = Readonly<{
  authenticate(): Promise<BrowserOnlyViewerConsentGrant | null>;
  checkGrant(tx: Pick<AccountStorage, "get">, expected: unknown): Promise<boolean>;
  claimGrant(tx: AccountStorage, expected: unknown): Promise<boolean>;
}>;

type ConsentDraft = Readonly<{
  state: "pending" | "confirming";
  operationId: string;
  confirmationDigest: string;
  scope: BrowserOnlyViewerSelection;
  owner: Owner;
  expiresAtMs: number;
}>;

export type BrowserOnlyViewerConsentGrant = BrowserOnlyViewerSelection & Readonly<{
  purpose: "view-frame";
  grantId: string;
  sessionRef: string;
  expiresAtMs: number;
}>;

type ConsentRow = Readonly<{
  grant: BrowserOnlyViewerConsentGrant;
  credentialVersion: string;
  tokenDigest?: string;
  automaticRevision?: string;
  state: "issued" | "claimed" | "revoked";
}>;
type Storage = AccountStorage & { transaction<T>(work: (tx: AccountStorage) => Promise<T>): Promise<T> };

type Ports = Readonly<{
  origin: string;
  storage: Storage;
  ownerOAuth: Pick<EdgeOwnerOAuth, "authenticateViewer">;
  /** Server-owned current B tab/task/page observation, independent of request URL.
   * The installed source must not claim passive listing references are authority. */
  readCurrentSelection(tx: Pick<AccountStorage, "get">): Promise<BrowserOnlyViewerSelection | null>;
  /** Installed lane queue: slot/consent mutations both recheck live delivery. */
  runAuthorityMutation<T>(work: () => Promise<T>): Promise<T>;

  /** Trusted composition only, deliberately absent in production. Resolve
   * the current approved slot/pin/profile and safe Page on the server; neither
   * a tab reference nor a transport bearer establishes this authority.
   * The Viewer session must be dedicated to B, not the admin or A session. */
  automatic?: Readonly<{
    readAuthorizedSelection(tx: Pick<AccountStorage, "get">): Promise<AutomaticSelection | null>;
    readOwnerViewerSession(tx: Pick<AccountStorage, "get">, request: Request): Promise<AutomaticViewerSession | null>;
  }>;
  now?(): number;
}>;

function bound(scope: BrowserOnlyViewerSelection | null, now: number): scope is BrowserOnlyViewerSelection {
  return !!scope && scope.slotId === "auxiliary" &&
    typeof scope.ownerUserId === "string" && scope.ownerUserId.length > 0 && scope.ownerUserId.length <= 256 &&
    RUNTIME.test(scope.runtimeId) && EPOCH.test(scope.browserEpoch) &&
    OPAQUE.test(scope.taskId) && OPAQUE.test(scope.tabId) &&
    OPAQUE.test(scope.registrationId) && OPAQUE.test(scope.attemptId) &&
    Number.isSafeInteger(scope.slotRevision) && scope.slotRevision > 0 &&
    Number.isSafeInteger(scope.selectionRevision) && scope.selectionRevision > 0 &&
    Number.isSafeInteger(scope.connectionGeneration) && scope.connectionGeneration > 0 &&
    Number.isSafeInteger(scope.leaseExpiresAtMs) && Number.isSafeInteger(now) && now < scope.leaseExpiresAtMs;
}

function selectionKey(b: BrowserOnlyViewerSelection): string {
  return JSON.stringify([b.slotId, b.ownerUserId, b.registrationId, b.runtimeId, b.browserEpoch, b.taskId, b.tabId,
    b.slotRevision, b.selectionRevision, b.connectionGeneration, b.attemptId, b.leaseExpiresAtMs]);
}

function sameGrant(a: BrowserOnlyViewerConsentGrant, expected: unknown): boolean {
  if (!expected || typeof expected !== "object") return false;
  const b = expected as BrowserOnlyViewerConsentGrant;
  return a.purpose === "view-frame" && b.purpose === "view-frame" && a.grantId === b.grantId &&
    a.sessionRef === b.sessionRef && a.expiresAtMs === b.expiresAtMs && selectionKey(a) === selectionKey(b);
}

function pathOf(b: ViewerScope): string {
  return "/viewer/runtime/" + [b.runtimeId, b.browserEpoch, b.taskId, b.tabId].map(encodeURIComponent).join("/");
}

function readToken(request: Request): string | null {
  const values = request.headers.get("cookie")?.split(";").map(s => s.trim())
    .filter(s => s.startsWith(COOKIE + "=")).map(s => s.slice(COOKIE.length + 1));
  return values?.length === 1 && /^[A-Za-z0-9_-]{43}$/u.test(values[0] ?? "") ? values[0] ?? null : null;
}

async function digest(value: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}


function automaticScope(a: AutomaticSelection | null, now: number): string | null {
  if (!a || a.phase !== "view-only-safe" || !bound(a.selection, now) ||
      typeof a.profileId !== "string" || !OPAQUE.test(a.profileId) || !Number.isSafeInteger(a.keyVersion) || a.keyVersion < 1 ||
      typeof a.keyFingerprint !== "string" || !/^[0-9a-f]{64}$/u.test(a.keyFingerprint)) return null;
  const b = a.selection;
  // Connection, document revision and deadline are rechecked per grant, not
  // stored as standing permission. A different identity or tab is never inherited.
  return JSON.stringify([b.slotId, b.ownerUserId, b.registrationId, b.runtimeId, b.slotRevision,
    a.profileId, a.keyVersion, a.keyFingerprint, b.taskId, b.tabId]);
}

function exactViewerRequest(request: Request, origin: string, scope: ViewerScope): boolean {
  const url = new URL(request.url);
  return request.method === "GET" && url.protocol === "https:" && url.origin === origin &&
    url.search === "?afterSeq=0" && !url.hash && request.headers.get("sec-fetch-site") === "same-origin" &&
    url.pathname === pathOf(scope) + "/frame";
}

function sameViewerScope(a: ViewerScope, b: ViewerScope): boolean {
  return a.runtimeId === b.runtimeId && a.browserEpoch === b.browserEpoch && a.taskId === b.taskId && a.tabId === b.tabId;
}

/** Dedicated B consent, deliberately not mounted by the production Viewer.
 * No enrollment/pin permission, administrator cookie, A Viewer cookie, or
 * tab reference grants this access. At most one draft and one live slot row. */
export class BrowserOnlyViewerConsentAuthority {
  readonly #now: () => number;
  constructor(private readonly ports: Ports) { this.#now = ports.now ?? Date.now; }

  /** Trusted dashboard caller already authenticated this owner. This returns
   * the exact scope to display; no Viewer cookie or grant is issued here. */
  async prepare(owner: Owner): Promise<Pick<ConsentDraft, "operationId" | "confirmationDigest" | "scope"> | null> {
    try {
      const observed = await this.ports.readCurrentSelection(this.ports.storage);
      const now = this.#now();
      if (!bound(observed, now) || observed.ownerUserId !== owner.userId || !owner.credentialVersion ||
          await readPinnedOwnerCredentialVersion(this.ports.storage, owner.userId) !== owner.credentialVersion) return null;
      const scope = Object.freeze({ ...observed });
      const operationId = crypto.randomUUID();
      const confirmationDigest = await digest(JSON.stringify([operationId, selectionKey(scope), owner.credentialVersion]));
      const record = {
        state: "pending" as const, operationId, confirmationDigest, scope, owner: Object.freeze({ ...owner }),
        expiresAtMs: Math.min(now + DRAFT_MS, scope.leaseExpiresAtMs),
      };
      await this.ports.storage.put(DRAFT_KEY, record);
      return { operationId, confirmationDigest, scope };
    } catch { return null; }
  }

  async confirm(request: Request, operationId: string, confirmationDigest: string, password: string):
    Promise<Readonly<{ grantId: string; setCookie: string }> | null> {
    try {
      if (!this.#ownerPost(request, password)) return null;
      const snapshot = await this.ports.storage.get<ConsentDraft>(DRAFT_KEY);
      if (!snapshot || snapshot.operationId !== operationId || snapshot.confirmationDigest !== confirmationDigest ||
          snapshot.expiresAtMs <= this.#now() || new URL(request.url).pathname !== pathOf(snapshot.scope)) return null;
      // Consume the single reauthentication attempt before checking a password.
      // Preparing another draft remains an authenticated dashboard action.
      const reserved = await this.ports.storage.transaction(async tx => {
        const draft = await tx.get<ConsentDraft>(DRAFT_KEY);
        if (!draft || draft.state !== "pending" || draft.operationId !== operationId ||
            draft.confirmationDigest !== confirmationDigest || draft.expiresAtMs <= this.#now() ||
            selectionKey(draft.scope) !== selectionKey(snapshot.scope)) return false;
        await tx.put(DRAFT_KEY, { ...draft, state: "confirming" } satisfies ConsentDraft);
        return true;
      });
      if (!reserved) return null;
      const owner = await this.ports.ownerOAuth.authenticateViewer(password);
      const selected = await this.ports.readCurrentSelection(this.ports.storage);
      if (!owner || owner.userId !== snapshot.owner.userId || owner.credentialVersion !== snapshot.owner.credentialVersion ||
          !bound(selected, this.#now()) || selectionKey(selected) !== selectionKey(snapshot.scope)) return null;
      const token = newToken();
      const tokenDigest = await digest(token);
      const prior = readToken(request);
      const priorDigest = prior ? await digest(prior) : null;
      const issued = await this.ports.runAuthorityMutation(() => this.ports.storage.transaction(async tx => {
        const draft = await tx.get<ConsentDraft>(DRAFT_KEY);
        const previous = await tx.get<ConsentRow>(CURRENT_KEY);
        const currentSelection = await this.ports.readCurrentSelection(tx);
        if (!draft || draft.state !== "confirming" || draft.operationId !== operationId || draft.confirmationDigest !== confirmationDigest ||
            selectionKey(draft.scope) !== selectionKey(snapshot.scope) ||
            await readPinnedOwnerCredentialVersion(tx, owner.userId) !== owner.credentialVersion) return null;
        const now = this.#now();
        const expiresAtMs = Math.min(now + GRANT_MS, draft.scope.leaseExpiresAtMs);
        if (!bound(draft.scope, now) || !bound(currentSelection, now) ||
            selectionKey(currentSelection) !== selectionKey(draft.scope) ||
            now >= draft.expiresAtMs || expiresAtMs <= now) return null;
        const sessionRef = previous && previous.tokenDigest === priorDigest && previous.state !== "revoked" &&
          previous.grant.expiresAtMs > now && previous.credentialVersion === owner.credentialVersion &&
          selectionKey(previous.grant) === selectionKey(draft.scope) ? previous.grant.sessionRef : crypto.randomUUID();
        const grant: BrowserOnlyViewerConsentGrant = Object.freeze({
          ...draft.scope, purpose: "view-frame", grantId: crypto.randomUUID(), sessionRef, expiresAtMs,
        });
        await tx.delete(DRAFT_KEY);
        await tx.put(CURRENT_KEY, { grant, credentialVersion: owner.credentialVersion, tokenDigest, state: "issued" } satisfies ConsentRow);
        return grant;
      }));
      if (!issued) return null;
      // A late or ambiguous write is not a delivered authorization. Re-read
      // the same grant plus its current selection before returning a cookie.
      const confirmed = await this.ports.storage.transaction(async tx => {
        const row = await tx.get<ConsentRow>(CURRENT_KEY);
        const selected = await this.ports.readCurrentSelection(tx);
        return row?.state === "issued" && row.tokenDigest === tokenDigest && sameGrant(row.grant, issued) &&
          bound(selected, this.#now()) && selectionKey(selected) === selectionKey(issued) &&
          await readPinnedOwnerCredentialVersion(tx, issued.ownerUserId) === row.credentialVersion;
      });
      const now = this.#now();
      if (!confirmed || !bound(issued, now) || now >= issued.expiresAtMs || now >= snapshot.expiresAtMs) return null;
      const maxAge = Math.ceil((issued.expiresAtMs - now) / 1_000);
      return {
        grantId: issued.grantId,
        setCookie: `${COOKIE}=${token}; Path=${pathOf(issued)}; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`,
      };
    } catch { return null; }
  }

  /** Revokes only this short grant, not the standing automatic permission.
   * A stale ID cannot clear a successor, and the auxiliary lease is left intact.
   * To stop future automatic grants, the owner must disable the policy. */
  async revoke(request: Request, grantId: string, password: string): Promise<boolean> {
    try {
      if (!this.#ownerPost(request, password)) return false;
      const owner = await this.ports.ownerOAuth.authenticateViewer(password);
      if (!owner) return false;
      return await this.ports.runAuthorityMutation(() => this.ports.storage.transaction(async tx => {
        const row = await tx.get<ConsentRow>(CURRENT_KEY);
        if (!row || row.grant.grantId !== grantId || row.grant.ownerUserId !== owner.userId ||
            row.credentialVersion !== owner.credentialVersion || new URL(request.url).pathname !== pathOf(row.grant) ||
            await readPinnedOwnerCredentialVersion(tx, owner.userId) !== owner.credentialVersion) return false;
        if (row.state !== "revoked") await tx.put(CURRENT_KEY, { ...row, state: "revoked" } satisfies ConsentRow);
        return true;
      }));
    } catch { return false; }
  }

  /** Wire authority tied only to the dedicated cookie and the current durable
   * row. The exact claim lives in the same transaction as the lane recheck. */
  forViewer(request: Request, scope: Pick<BrowserOnlyViewerSelection, "runtimeId" | "browserEpoch" | "taskId" | "tabId">) {
    let tokenDigest: Promise<string> | undefined;
    const current = async (tx: Pick<AccountStorage, "get">): Promise<ConsentRow | null> => {
      try {
        const token = readToken(request);
        const url = new URL(request.url);
        if (!token || request.method !== "GET" || url.origin !== this.ports.origin ||
            url.search !== "?afterSeq=0" || request.headers.get("sec-fetch-site") !== "same-origin") return null;
        const row = await tx.get<ConsentRow>(CURRENT_KEY);
        if (!row || row.state === "revoked") return null;
        const grant = row.grant;
        if (url.pathname !== pathOf(grant) + "/frame" || grant.runtimeId !== scope.runtimeId ||
            grant.browserEpoch !== scope.browserEpoch || grant.taskId !== scope.taskId || grant.tabId !== scope.tabId ||
            row.tokenDigest !== await (tokenDigest ??= digest(token)) ||
            await readPinnedOwnerCredentialVersion(tx, grant.ownerUserId) !== row.credentialVersion) return null;
        const now = this.#now();
        const observed = await this.ports.readCurrentSelection(tx);
        const checkedAt = this.#now();
        return bound(grant, now) && bound(observed, checkedAt) &&
          selectionKey(observed) === selectionKey(grant) && checkedAt < grant.expiresAtMs ? row : null;
      } catch { return null; }
    };
    return {
      authenticate: async () => {
        const row = await this.ports.storage.transaction(current);
        return row && this.#now() < row.grant.expiresAtMs ? Object.freeze({ ...row.grant }) : null;
      },
      checkGrant: async (tx: Pick<AccountStorage, "get">, expected: unknown) => {
        const row = await current(tx);
        return !!row && sameGrant(row.grant, expected);
      },
      claimGrant: async (tx: AccountStorage, expected: unknown) => {
        const row = await current(tx);
        if (!row || row.state !== "issued" || !sameGrant(row.grant, expected)) return false;
        await tx.put(CURRENT_KEY, { ...row, state: "claimed" } satisfies ConsentRow);
        return true;
      },
    };
  }


  /** One deliberate, same-origin owner action. Only a server-observed
   * scope can be enabled. A null selection disables automatic renewal and
   * ends the active automatic grant through the lane. A stale switch cannot
   * overwrite the current policy. */
  async configureAutomatic(request: Request, password: string, expectedRevision: string | null,
    expected: AutomaticSelection | null): Promise<Readonly<{ revision: string }> | null> {
    const automatic = this.ports.automatic;
    try {
      if (!automatic || (expected && request.signal.aborted) || !this.#ownerPost(request, password) ||
          new URL(request.url).pathname !== "/admin/devices") return null;
      const owner = await this.ports.ownerOAuth.authenticateViewer(password);
      if (!owner || (expected && request.signal.aborted)) return null;
      const next = await this.ports.runAuthorityMutation(() => this.ports.storage.transaction(async tx => {
        const prior = await tx.get<AutomaticPolicy>(AUTOMATIC_KEY);
        if ((prior?.revision ?? null) !== expectedRevision || (prior && prior.ownerUserId !== owner.userId) ||
            await readPinnedOwnerCredentialVersion(tx, owner.userId) !== owner.credentialVersion) return null;
        let scope: string | null = null;
        if (expected) {
          const observed = await automatic.readAuthorizedSelection(tx);
          const selection = await this.ports.readCurrentSelection(tx);
          const now = this.#now();
          scope = automaticScope(observed, now);
          if (!observed || !scope || scope !== automaticScope(expected, now) ||
              observed.selection.ownerUserId !== owner.userId || !bound(selection, now) ||
              selectionKey(selection) !== selectionKey(observed.selection)) return null;
        }
        const policy = { revision: crypto.randomUUID(), scope, ownerUserId: owner.userId,
          credentialVersion: owner.credentialVersion } satisfies AutomaticPolicy;
        // Recheck immediately after the async revalidation, before enabling.
        // Disabling remains fail-closed even when the HTTP caller has left.
        // Cancellation cannot roll back a write that already committed.
        if (expected && request.signal.aborted) return null;
        await tx.put(AUTOMATIC_KEY, policy);
        const current = await tx.get<ConsentRow>(CURRENT_KEY);
        if (current?.automaticRevision && current.state !== "revoked") {
          await tx.put(CURRENT_KEY, { ...current, state: "revoked" } satisfies ConsentRow);
        }
        // Reject the transaction callback to discard all staged writes.
        // A cancellation observed only after commit has no rollback guarantee.
        if (expected && request.signal.aborted) throw new Error("Automatic viewer enable ended before commit");
        return policy;
      }));
      if (!next) return null;
      const readBack = await this.ports.storage.transaction(async tx => {
        const row = await tx.get<AutomaticPolicy>(AUTOMATIC_KEY);
        return row?.revision === next.revision && row.scope === next.scope &&
          row.ownerUserId === owner.userId && row.credentialVersion === owner.credentialVersion &&
          await readPinnedOwnerCredentialVersion(tx, owner.userId) === owner.credentialVersion;
      });
      return readBack ? { revision: next.revision } : null;
    } catch { return null; }
  }

  /** One automatically minted grant for this authenticated request. It is
   * never returned as a reusable client credential. The trusted caller mounts
   * the same private lane as manual viewing, with its terminal signal. */
  async openAutomatic(request: Request, scope: ViewerScope): Promise<AutomaticAccess | null> {
    try {
      if (!this.ports.automatic || !exactViewerRequest(request, this.ports.origin, scope)) return null;
      const exact = Object.freeze({ ...scope });
      const issued = await this.ports.runAuthorityMutation(() => this.ports.storage.transaction(async tx => {
        const authority = await this.#automaticFrame(tx, request, exact);
        if (!authority) return null;
        const { selection, policy, session } = authority;
        const previous = await tx.get<ConsentRow>(CURRENT_KEY);
        const now = this.#now();
        const expiresAtMs = Math.min(now + AUTOMATIC_GRANT_MS, selection.leaseExpiresAtMs, session.expiresAtMs);
        if (!Number.isSafeInteger(now) || now < authority.observedAtMs || now >= expiresAtMs) return null;
        // A request cannot replace a live same-lease grant or a manual stream.
        if (previous && previous.state !== "revoked" && now < previous.grant.expiresAtMs &&
            (!previous.automaticRevision || selectionKey(selection) === selectionKey(previous.grant))) return null;
        const grant = Object.freeze({ ...selection, purpose: "view-frame" as const, grantId: crypto.randomUUID(),
          sessionRef: session.sessionRef, expiresAtMs });
        await tx.put(CURRENT_KEY, { grant, credentialVersion: session.credentialVersion,
          automaticRevision: policy.revision, state: "issued" } satisfies ConsentRow);
        return grant;
      }));
      if (!issued) return null;
      let ended = false;
      const current = async (tx: Pick<AccountStorage, "get">): Promise<ConsentRow | null> => {
        if (ended) return null;
        try {
          const authority = await this.#automaticFrame(tx, request, exact);
          const row = await tx.get<ConsentRow>(CURRENT_KEY);
          const now = this.#now();
          if (authority && row && row.state !== "revoked" && row.automaticRevision === authority.policy.revision &&
              row.credentialVersion === authority.session.credentialVersion && now >= authority.observedAtMs &&
              now < row.grant.expiresAtMs && now < authority.session.expiresAtMs &&
              authority.session.sessionRef === issued.sessionRef &&
              selectionKey(issued) === selectionKey(authority.selection) && sameGrant(row.grant, issued)) return row;
        } catch { /* Unknown authority is terminal for this request. */ }
        ended = true;
        return null;
      };
      if (!(await this.ports.storage.transaction(current))) return null;
      return {
        authenticate: async () => {
          const row = await this.ports.storage.transaction(current);
          return row && this.#now() < issued.expiresAtMs ? issued : null;
        },
        checkGrant: async (tx, expected) => sameGrant(issued, expected) && await current(tx) !== null,
        claimGrant: async (tx, expected) => {
          const row = sameGrant(issued, expected) ? await current(tx) : null;
          if (row?.state !== "issued") return false;
          await tx.put(CURRENT_KEY, { ...row, state: "claimed" } satisfies ConsentRow);
          return true;
        },
      };
    } catch { return null; }
  }

  async #automaticFrame(tx: Pick<AccountStorage, "get">, request: Request, scope: ViewerScope) {
    const automatic = this.ports.automatic;
    if (!automatic || request.signal.aborted || !exactViewerRequest(request, this.ports.origin, scope)) return null;
    const policy = await tx.get<AutomaticPolicy>(AUTOMATIC_KEY);
    if (!policy?.scope) return null;
    const session = await automatic.readOwnerViewerSession(tx, request);
    const observed = await automatic.readAuthorizedSelection(tx);
    const selection = await this.ports.readCurrentSelection(tx);
    if (!session || session.userId !== policy.ownerUserId || session.credentialVersion !== policy.credentialVersion ||
        typeof session.sessionRef !== "string" || !OPAQUE.test(session.sessionRef) || !Number.isSafeInteger(session.expiresAtMs) ||
        await readPinnedOwnerCredentialVersion(tx, session.userId) !== session.credentialVersion) return null;
    const observedAtMs = this.#now();
    return !request.signal.aborted && observed && bound(selection, observedAtMs) &&
      automaticScope(observed, observedAtMs) === policy.scope &&
      observedAtMs < session.expiresAtMs && selection.ownerUserId === session.userId &&
      sameViewerScope(selection, scope) && selectionKey(observed.selection) === selectionKey(selection)
      ? { selection, policy, session, observedAtMs } : null;
  }

  #ownerPost(request: Request, password: string): boolean {
    const url = new URL(request.url);
    return request.method === "POST" && url.protocol === "https:" && url.origin === this.ports.origin &&
      !url.search && request.headers.get("origin") === this.ports.origin &&
      request.headers.get("sec-fetch-site") === "same-origin" &&
      typeof password === "string" && password.length > 0 && password.length <= 2048;
  }
}
