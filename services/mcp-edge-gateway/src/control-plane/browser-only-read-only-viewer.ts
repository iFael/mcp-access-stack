import type { AccountStorage } from "./account-store.js";
import type { BrowserOnlyConnectorLane } from "./browser-only-connector.js";
import { browserVm2TabRef } from "../../../../packages/mcp-core/src/browser-only-mcp-read-contract.js";
import { readBrowserOnlyDesktopSocketScope } from "./browser-only-desktop-route.js";
import type { BrowserOnlyViewerConsentGrant } from "./browser-only-viewer-consent.js";
import { createBrowserOnlyWatchFanout } from "./browser-only-viewer-fanout.js";
import { BrowserOnlyViewerSessions, browserOnlyViewerPath, type BrowserOnlyWatchReceipt } from "./browser-only-viewer-sessions.js";
import { BROWSER_ONLY_VIEWER_WIRE_RETRY_HEADER } from "./browser-only-viewer-wire-protocol.js";
import { renderBrowserOnlyWatchPage } from "./browser-only-viewer-watch-page.js";

type Store = AccountStorage & { transaction<T>(work: (tx: AccountStorage) => Promise<T>): Promise<T> };
type Scope = Readonly<{ runtimeId: string; browserEpoch: string; taskId: string; tabId: string }>;
type ViewerLane = Pick<BrowserOnlyConnectorLane, "readBrowserOnlyViewerTarget" | "runAuthorityMutation" |
  "isBrowserOnlyViewerScopeSelected" | "requestBrowserOnlyViewerPhase" | "requestBrowserOnlyViewerFrame"> & Readonly<{
    readBrowserOnlyViewerRetryTarget?(tx: Pick<AccountStorage,"get">,scope:Scope,expectedProfile:string):
      Promise<Readonly<{watch:BrowserOnlyWatchReceipt;retryAfterMs:number}>|null>;
  }>;
type Observed = NonNullable<Awaited<ReturnType<ViewerLane["readBrowserOnlyViewerTarget"]>>>;
type Actor = NonNullable<Awaited<ReturnType<BrowserOnlyViewerSessions["current"]>>>;
type Fanout = NonNullable<ReturnType<typeof createBrowserOnlyWatchFanout>>;
const CAPTURE = "browser-only:viewer-capture:v2:current";
type CaptureRow = Readonly<{ state: "issued" | "claimed"; identity: string; expiresAtMs: number }>;
const unavailable = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
function retry(ms: number) {
  return new Response(null, { status: 409, headers: {
    "cache-control": "no-store", [BROWSER_ONLY_VIEWER_WIRE_RETRY_HEADER]: String(Math.ceil(ms)),
  } });
}

/** Production B-only adapter. Reusing the same authenticated Viewer link
 * cannot inherit control, A fallback, a site grant or owner credentials. */
export class BrowserOnlyReadOnlyViewer {
  readonly #sessions: BrowserOnlyViewerSessions;
  readonly #retrySessions: BrowserOnlyViewerSessions;
  #currentCapture: { key: string; abort: AbortController; open: Promise<Fanout | null> } | undefined;
  constructor(private readonly ports: Readonly<{
    origin: string; storage: Store; lane: ViewerLane; readProfile(): string | null;
  }>) {
    this.#sessions = new BrowserOnlyViewerSessions({
      origin: ports.origin, storage: ports.storage, readBoundReceipt: async (tx, scope) =>
        (await this.#readTarget(tx, scope))?.watch ?? null,
      mutate: work => ports.lane.runAuthorityMutation(work),
    });
    // Only used to authenticate a retry response. Never signs in or mints
    // a grant/phase from an old member. Existing cookie requires stable exact
    // identity and current owner credential, even during a verified renewal.
    this.#retrySessions = new BrowserOnlyViewerSessions({
      origin: ports.origin, storage: ports.storage, readBoundReceipt: async (tx, scope) =>
        (await this.#readTarget(tx,scope))?.watch ?? (await this.#readRetryTarget(tx,scope))?.watch ?? null,
      mutate: work => ports.lane.runAuthorityMutation(work),
    });
  }

  async #readTarget(tx: Pick<AccountStorage, "get">, scope: Scope): Promise<Observed | null> {
    const profile = this.ports.readProfile();
    if (!profile) return null;
    const result = await this.ports.lane.readBrowserOnlyViewerTarget(tx, scope, profile);
    return this.ports.readProfile() === profile ? result : null;
  }

  async #readRetryTarget(tx:Pick<AccountStorage,"get">, scope:Scope){
    const profile=this.ports.readProfile();
    if(!profile || !this.ports.lane.readBrowserOnlyViewerRetryTarget)return null;
    const target=await this.ports.lane.readBrowserOnlyViewerRetryTarget(tx,scope,profile);
    return this.ports.readProfile()===profile ? target:null;
  }

  async link(receipt: Scope & Readonly<{ operationId: string }>): Promise<string | null> {
    const publicScope = { runtimeId: receipt.runtimeId, browserEpoch: receipt.browserEpoch, taskId: receipt.taskId,
      tabId: browserVm2TabRef(receipt.operationId) };
    const target = await this.ports.storage.transaction(tx => this.#readTarget(tx, publicScope));
    return target ? this.ports.origin + browserOnlyViewerPath(target.watch) : null;
  }

  /** A watch session is not a desktop session. Use this solely to avoid
   * rendering UI or starting a WS for an unauthenticated browser. */
  watchEligibility(request: Request, scope: Scope): Promise<boolean> {
    return this.ports.storage.transaction(tx => this.readDesktopWatchEligibility(tx, request, scope));
  }

  /** A transaction-scoped read-only veto: not a desktop credential or a
   * phase grant. Keep ownership/credential revalidation at the real desktop port. */
  async readDesktopWatchEligibility(tx: Pick<AccountStorage, "get">, request: Request, scope: Scope): Promise<boolean> {
    const url = new URL(request.url);
    const base = browserOnlyViewerPath(scope);
    if (url.origin !== this.ports.origin || url.search || url.hash || request.method !== "GET" ||
        request.signal.aborted) return false;
    if (url.pathname !== base) {
      const desktopScope = readBrowserOnlyDesktopSocketScope(request, this.ports.origin);
      if (!desktopScope || browserOnlyViewerPath(desktopScope) !== base) return false;
    }
    const canonical = new Request(this.ports.origin + base, { headers: request.headers, signal: request.signal });
    const target = await this.#readTarget(tx, scope);
    return !!target && !!await this.#sessions.current(tx, canonical, target.watch) && !request.signal.aborted;
  }

  async page(request: Request, scope: Scope, desktopEnabled = false): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin !== this.ports.origin || url.pathname !== browserOnlyViewerPath(scope) ||
        url.search || url.hash || request.signal.aborted) return unavailable();
    if (request.method === "POST") return this.#sessions.signIn(request, scope);
    if (request.method !== "GET") return unavailable();
    const actor = await this.ports.storage.transaction(async tx => {
      const target = await this.#readTarget(tx, scope);
      return target ? { session: await this.#sessions.current(tx, request, target.watch) } : null;
    });
    if (!actor || request.signal.aborted) return unavailable();
    return renderBrowserOnlyWatchPage(actor.session !== null,
      actor.session && desktopEnabled ? { origin: this.ports.origin } : undefined,
      request.headers.get("sec-fetch-site") === "cross-site");
  }

  async frame(request: Request, scope: Scope): Promise<Response> {
    const selected = await this.ports.storage.transaction(async tx => {
      const target = await this.#readTarget(tx, scope);
      const actor = target && await this.#sessions.current(tx, request, target.watch);
      return target && actor ? { target, actor } : null;
    });
    if (request.signal.aborted) return unavailable();
    if (!selected) {
      // Genuine pending renewal only, on the same exact authenticated watch
      // session. This produces no image or grant. The existing wire client
      // may wait once and request a fresh current selection.
      const wait=await this.ports.storage.transaction(async tx=>{
        const pending=await this.#readRetryTarget(tx,scope);
        if(!pending || !await this.#retrySessions.current(tx,request,pending.watch) || request.signal.aborted) return null;
        return pending.retryAfterMs;
      });
      return wait===null || request.signal.aborted ? unavailable():retry(wait);
    }
    if (!this.ports.lane.isBrowserOnlyViewerScopeSelected(selected.target.selection)) return retry(250);
    const key = JSON.stringify(selected.target.selection);
    let capture = this.#currentCapture;
    if (capture?.abort.signal.aborted) this.#currentCapture = capture = undefined;
    // Read-only requests cannot move or cancel the active capture.
    if (capture && capture.key !== key) return retry(250);
    if (!capture) {
      const abort = new AbortController();
      const internalRequest = new Request(request.url, { headers: request.headers, signal: abort.signal });
      const entry = { key, abort, open: this.#capture(internalRequest, scope, selected.target, selected.actor, abort) };
      this.#currentCapture = capture = entry;
      const clear = () => { if (this.#currentCapture === entry) this.#currentCapture = undefined; };
      abort.signal.addEventListener("abort", clear, { once: true });
      void entry.open.then(source => { if (!source) abort.abort(); }, () => abort.abort());
    }
    let source: Fanout | null;
    try { source = await capture.open; } catch { return unavailable(); }
    if (!source) return unavailable();
    const reply = source.attach(selected.actor.sessionRef, request.signal, async emit =>
      this.ports.lane.runAuthorityMutation(async () => {
        const current = await this.ports.storage.transaction(async tx => {
          const target = await this.#readTarget(tx, scope);
          const actor = target && await this.#sessions.current(tx, request, target.watch);
          return actor?.sessionRef === selected.actor.sessionRef && target &&
            JSON.stringify(target.selection) === key && this.ports.lane.isBrowserOnlyViewerScopeSelected(target.selection);
        });
        return Boolean(current && !request.signal.aborted && emit());
      }));
    return reply ?? (!request.signal.aborted && !capture.abort.signal.aborted ? retry(250) : unavailable());
  }

  async #capture(request: Request, scope: Scope, target: Observed, actor: Actor, abort: AbortController) {
    const selectionKey = JSON.stringify(target.selection);
    const readActor = async (tx: Pick<AccountStorage, "get">) => {
      const current = await this.#readTarget(tx, scope);
      const session = current && await this.#sessions.current(tx, request, current.watch);
      return session?.sessionRef === actor.sessionRef && !!current && JSON.stringify(current.selection) === selectionKey;
    };
    const proof = await this.ports.lane.requestBrowserOnlyViewerPhase(target.selection, abort.signal, readActor);
    const phase = proof?.current();
    if (!proof || !phase || phase.profileId !== target.watch.viewerProfileId) { proof?.close(); return null; }
    const stopped = () => abort.abort();
    proof.ended.addEventListener("abort", stopped, { once: true });
    if (proof.ended.aborted || abort.signal.aborted) { proof.close(); return null; }
    const expiresAtMs = Math.min(phase.expiresAtMs, actor.expiresAtMs, target.selection.leaseExpiresAtMs);
    const grant = Object.freeze({
      ...target.selection, purpose: "view-frame", sessionRef: actor.sessionRef,
      grantId: crypto.randomUUID(), expiresAtMs,
    }) satisfies BrowserOnlyViewerConsentGrant;
    const identity = JSON.stringify(grant);
    let touched = false;
    const finish = () => {
      proof.ended.removeEventListener("abort", stopped);
      proof.close();
      if (touched) void this.ports.lane.runAuthorityMutation(() => this.ports.storage.transaction(async tx => {
        if ((await tx.get<CaptureRow>(CAPTURE))?.identity === identity) await tx.delete(CAPTURE);
      })).catch(() => {}); // An unconfirmed cleanup stays fenced until the row's expiry.
    };
    abort.signal.addEventListener("abort", finish, { once: true });
    const issued = await this.ports.lane.runAuthorityMutation(() => this.ports.storage.transaction(async tx => {
      const prior = await tx.get<CaptureRow>(CAPTURE);
      if ((prior && prior.expiresAtMs > Date.now()) || !await readActor(tx) ||
          !proof.current() || Date.now() >= expiresAtMs || abort.signal.aborted) return false;
      touched = true;
      await tx.put(CAPTURE, { state: "issued", identity, expiresAtMs } satisfies CaptureRow);
      if (abort.signal.aborted || !proof.current() || Date.now() >= expiresAtMs) throw new Error("Capture ended before issue");
      return true;
    }));
    if (!issued) return null;
    async function check(tx: Pick<AccountStorage, "get">, claimed: unknown) {
      return JSON.stringify(claimed) === identity && !abort.signal.aborted && Date.now() < expiresAtMs &&
        await readActor(tx) && (await tx.get<CaptureRow>(CAPTURE))?.identity === identity && proof!.current() !== null;
    }
    const response = await this.ports.lane.requestBrowserOnlyViewerFrame(target.selection, {
      authenticate: async () => await this.ports.storage.transaction(tx => check(tx, grant)) ? grant : null,
      checkGrant: check,
    }, undefined, abort.signal, {
      phaseRevoked: proof.ended, continuous: true,
      async claimGrant(tx, received) {
        if (!await check(tx, received) || (await tx.get<CaptureRow>(CAPTURE))?.state !== "issued") return false;
        await tx.put(CAPTURE, { state: "claimed", identity, expiresAtMs } satisfies CaptureRow);
        if (abort.signal.aborted || !proof.current() || Date.now() >= expiresAtMs) throw new Error("Capture ended before claim");
        return true;
      },
    });
    const mux = createBrowserOnlyWatchFanout(response, abort.signal, stopped);
    if (!mux) { void response.body?.cancel().catch(() => {}); return null; }
    return mux;
  }
}
