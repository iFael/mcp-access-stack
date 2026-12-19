import { readPinnedOwnerCredentialVersion } from "@mcp-access-stack/mcp-owner-auth";
import type { AccountStorage } from "./account-store.js";
import type { EdgeOwnerOAuth } from "./owner-oauth.js";

const DRAFT_KEY = "browser-only:viewer-consent:v1:draft";
const CURRENT_KEY = "browser-only:viewer-consent:v1:current";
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
  tokenDigest: string;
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

function pathOf(b: BrowserOnlyViewerSelection): string {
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

  /** A stale owner revoke cannot clear a successor. Current consent revoke
   * retires only its delivery via the lane and leaves the auxiliary lease. */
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

  #ownerPost(request: Request, password: string): boolean {
    const url = new URL(request.url);
    return request.method === "POST" && url.protocol === "https:" && url.origin === this.ports.origin &&
      !url.search && request.headers.get("origin") === this.ports.origin &&
      request.headers.get("sec-fetch-site") === "same-origin" &&
      typeof password === "string" && password.length > 0 && password.length <= 2048;
  }
}
