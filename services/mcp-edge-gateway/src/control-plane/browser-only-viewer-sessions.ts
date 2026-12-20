import { readPinnedOwnerCredentialVersion, verifyPinnedOwnerPassword } from "@mcp-access-stack/mcp-owner-auth";
import type { AccountStorage } from "./account-store.js";

type Storage = AccountStorage & { transaction<T>(work: (tx: AccountStorage) => Promise<T>): Promise<T> };
type WatchScope = Readonly<{ runtimeId: string; browserEpoch: string; taskId: string; tabId: string }>;
export type BrowserOnlyWatchReceipt = WatchScope & Readonly<{
  ownerUserId: string; registrationId: string; slotRevision: number; keyFingerprint: string;
  viewerProfileId: string; policyRevision: number;
}>;
type Session = Readonly<{
  mode: "view-only"; sessionRef: string; ownerUserId: string; credentialVersion: string;
  binding: string; expiresAtMs: number;
}>;
type Row = Session & Readonly<{ tokenDigest: string }>;
type Ports = Readonly<{
  origin: string; storage: Storage;
  readBoundReceipt(tx: Pick<AccountStorage, "get">, scope: WatchScope): Promise<BrowserOnlyWatchReceipt | null>;
  mutate<T>(work: () => Promise<T>): Promise<T>;
}>;
const SESSIONS = "browser-only:viewer-session:v2:rows";
const ATTEMPTS = "browser-only:viewer-session:v2:attempts";
const COOKIE = "__Host-mcp-vm2-watch";
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const LIVE_MS = 60 * 60 * 1000;
const MAX_SESSIONS = 2;
const headers = {
  "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
};
const unavailable = () => new Response(null, { status: 404, headers });

export function browserOnlyViewerPath(scope: WatchScope): string {
  return "/viewer/runtime/" + [scope.runtimeId, scope.browserEpoch, scope.taskId, scope.tabId].map(encodeURIComponent).join("/");
}
function sameScope(a: WatchScope, b: WatchScope): boolean {
  return a.runtimeId === b.runtimeId && a.browserEpoch === b.browserEpoch && a.taskId === b.taskId && a.tabId === b.tabId;
}
function bindingOf(receipt: BrowserOnlyWatchReceipt) {
  return JSON.stringify([
    "vm2-watch-v2", receipt.ownerUserId, receipt.registrationId, receipt.runtimeId, receipt.slotRevision,
    receipt.keyFingerprint, receipt.viewerProfileId, receipt.policyRevision,
  ]);
}
function tokenFrom(request: Request): string | null {
  const values = request.headers.get("cookie")?.split(";").map(row => row.trim())
    .filter(row => row.startsWith(COOKIE + "=")).map(row => row.slice(COOKIE.length + 1));
  return values?.length === 1 && TOKEN.test(values[0] ?? "") ? values[0]! : null;
}
async function digest(value: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}
function newToken() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
function readRows(value: unknown): Row[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SESSIONS) return null;
  const rows = value as Row[];
  return rows.every(row => row && row.mode === "view-only" && typeof row.binding === "string" &&
      typeof row.sessionRef === "string" && typeof row.ownerUserId === "string" &&
      typeof row.credentialVersion === "string" && typeof row.tokenDigest === "string" && DIGEST.test(row.tokenDigest) &&
      Number.isSafeInteger(row.expiresAtMs)) &&
    new Set(rows.map(row => row.tokenDigest)).size === rows.length ? rows : null;
}
async function watchPassword(request: Request): Promise<string | null> {
  if (!/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/iu.test(request.headers.get("content-type") ?? "")) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(4096);
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (request.signal.aborted) return null;
      if (next.done) break;
      if (next.value.byteLength > bytes.byteLength - size) return null;
      bytes.set(next.value, size);
      size += next.value.byteLength;
    }
    const form = new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
    const password = form.get("owner_password");
    return [...form.keys()].length === 2 && form.get("action") === "watch" && password &&
      password.length <= 2048 ? password : null;
  } catch { return null; }
  finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

/** Separate one-time owner consent to watch. It never opens a site, confers
 * manual control, or lets a second device overwrite the first session. */
export class BrowserOnlyViewerSessions {
  constructor(private readonly ports: Ports) {}

  #exact(request: Request, scope: WatchScope, mode: "post" | "read"): boolean {
    const url = new URL(request.url);
    const base = browserOnlyViewerPath(scope);
    if (url.protocol !== "https:" || url.origin !== this.ports.origin || url.hash || request.signal.aborted) return false;
    if (mode === "post") return request.method === "POST" && url.pathname === base && !url.search &&
      request.headers.get("origin") === this.ports.origin && request.headers.get("sec-fetch-site") === "same-origin";
    return request.method === "GET" && (url.pathname === base && !url.search ||
      url.pathname === base + "/frame" && url.search === "?afterSeq=0" &&
      request.headers.get("sec-fetch-site") === "same-origin");
  }

  async current(tx: Pick<AccountStorage, "get">, request: Request, receipt: BrowserOnlyWatchReceipt): Promise<Session | null> {
    if (!this.#exact(request, receipt, "read")) return null;
    const token = tokenFrom(request);
    if (!token) return null;
    try {
      const tokenDigest = await digest(token);
      const fresh = await this.ports.readBoundReceipt(tx, receipt);
      if (!fresh || !sameScope(fresh, receipt) || bindingOf(fresh) !== bindingOf(receipt)) return null;
      const rows = readRows(await tx.get<unknown>(SESSIONS));
      const row = rows?.find(candidate => candidate.tokenDigest === tokenDigest);
      if (!row || row.mode !== "view-only" || row.ownerUserId !== receipt.ownerUserId ||
          row.binding !== bindingOf(receipt) || row.expiresAtMs <= Date.now() ||
          await readPinnedOwnerCredentialVersion(tx, row.ownerUserId) !== row.credentialVersion ||
          row.expiresAtMs <= Date.now() || request.signal.aborted) return null;
      return Object.freeze({ mode: row.mode, sessionRef: row.sessionRef, ownerUserId: row.ownerUserId,
        credentialVersion: row.credentialVersion, binding: row.binding, expiresAtMs: row.expiresAtMs });
    } catch { return null; }
  }

  async signIn(request: Request, scope: WatchScope): Promise<Response> {
    if (!this.#exact(request, scope, "post")) return unavailable();
    try {
      const password = await watchPassword(request);
      if (!password || request.signal.aborted) return unavailable();
      const prior = tokenFrom(request);
      const priorDigest = prior ? await digest(prior) : null;
      const nextToken = newToken(), tokenDigest = await digest(nextToken);
      const issued = await this.ports.mutate(() => this.ports.storage.transaction(async tx => {
        const receipt = await this.ports.readBoundReceipt(tx, scope);
        if (!receipt || !sameScope(receipt, scope) || request.signal.aborted) return null;
        const now = Date.now();
        const rate = await tx.get<{ owner: string; count: number; until: number }>(ATTEMPTS);
        const current = rate?.owner === receipt.ownerUserId && rate.until > now ? rate : null;
        if (current && current.count >= 6) return null;
        await tx.put(ATTEMPTS, current ? { ...current, count: current.count + 1 } :
          { owner: receipt.ownerUserId, count: 1, until: now + 60_000 });
        const version = await readPinnedOwnerCredentialVersion(tx, receipt.ownerUserId);
        if (!version || !await verifyPinnedOwnerPassword(tx, receipt.ownerUserId, version, password) ||
            request.signal.aborted) return null;
        const rows = readRows(await tx.get<unknown>(SESSIONS));
        if (!rows) return null;
        const binding = bindingOf(receipt);
        const remaining = rows.filter(row => row.expiresAtMs > now && row.ownerUserId === receipt.ownerUserId &&
          row.credentialVersion === version && row.binding === binding && row.tokenDigest !== priorDigest);
        if (remaining.length >= MAX_SESSIONS) return null;
        const verified = await this.ports.readBoundReceipt(tx, scope);
        if (!verified || !sameScope(verified, scope) || bindingOf(verified) !== binding ||
            await readPinnedOwnerCredentialVersion(tx, receipt.ownerUserId) !== version || request.signal.aborted) return null;
        const row: Row = { mode: "view-only", ownerUserId: receipt.ownerUserId, credentialVersion: version,
          sessionRef: crypto.randomUUID(), binding, tokenDigest, expiresAtMs: now + LIVE_MS };
        await tx.put(SESSIONS, [...remaining, row]);
        await tx.delete(ATTEMPTS);
        if (request.signal.aborted) throw new Error("Watch request ended before session commit");
        return row;
      }));
      if (!issued || request.signal.aborted) return unavailable();
      const path = browserOnlyViewerPath(scope);
      const readBack = await this.ports.storage.transaction(async tx => {
        const receipt = await this.ports.readBoundReceipt(tx, scope);
        if (!receipt) return null;
        return this.current(tx, new Request(this.ports.origin + path, {
          headers: { cookie: COOKIE + "=" + nextToken }, signal: request.signal,
        }), receipt);
      });
      if (readBack?.sessionRef !== issued.sessionRef || request.signal.aborted) return unavailable();
      return new Response(null, { status: 303, headers: { ...headers, location: path,
        "set-cookie": COOKIE + "=" + nextToken + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" + LIVE_MS / 1_000,
      } });
    } catch { return unavailable(); }
  }
}
