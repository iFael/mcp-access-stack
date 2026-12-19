import type { AuthenticatedEdgePrincipal } from "@mcp-access-stack/edge-protocol";
import { readBrowserOnlyInheritedGrant, type BrowserOnlyInheritedGrant } from
  "../../../../packages/mcp-core/src/browser-only-inherited-authority.js";
import { decodeBrowserOnlyJpeg, encodeBrowserOnlyFrameWire, MAX_BROWSER_ONLY_FRAME_WIRE_BYTES,
  MAX_BROWSER_ONLY_JPEG_BYTES, readBrowserOnlyFrameWire } from "../../../../packages/mcp-core/src/browser-only-frame-wire.js";
import { readBrowserOnlyOpenAck, type BrowserOnlyOpenAck } from "../../../../packages/mcp-core/src/browser-only-site-open.js";
import { browserOnlyConnectorUnavailable, classifyConnectorIngress, jsonResponse } from "../protocol.js";
import type { AccountStorage } from "./account-store.js";
import { createBrowserOnlyViewerWireResponse } from "./browser-only-viewer-wire-response.js";
import { BROWSER_ONLY_VIEWER_WIRE_MAX_MS } from "./browser-only-viewer-wire-protocol.js";
import type { BrowserOnlyWirePossession } from "./browser-only-wire.js";
import { selectRegisteredBrowserOnlyRuntime } from "./browser-only-route-policy.js";
import { parseBrowserOnlyTabsReply, unavailableBrowserOnlyTabs, type BrowserOnlyTabsResult } from "./browser-only-tabs.js";
import {
  browserOnlyAuthenticatedProofChallengeKey, browserOnlyChallengeRequestLedgerKey, matchesBrowserOnlyChallengeRequestCursor,
  matchesBrowserOnlyInactiveBinding, readBrowserOnlyChallengeRequestLedger,
  readCurrentObservedBrowserOnlyEnrollment, sameObservedBrowserOnlyEnrollment,
} from "./browser-only-pending-enrollment.js";
import type { TimelyBrowserOnlyBinding } from "./browser-only-proof-verifier.js";
import { readBrowserOnlyInitialEnrollmentPolicy, type BrowserOnlyInitialEnrollmentPolicy, type EdgeControlPlaneEnv } from "./runtime.js";

type SlotStorage = AccountStorage & {
  transaction<T>(work: (tx: AccountStorage) => Promise<T>): Promise<T>;
};

// The admission adapter must supply the attachment capability explicitly.
// Do not augment the Node WebSocket global when a cross-host test imports this module.
type BrowserOnlyAdmissionSocket = WebSocket & {
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
};

type BrowserOnlyConnectorTransport = Readonly<{
  // Selectors only. The installed verifier, not this adapter, recognizes proof.
  readProof(request: Request): { attemptId: unknown; proof: unknown } | null;
  // Production uses the exact captured deployment selector. No fallback
  // to the isolated fixture policy once this port has been installed.
  readPolicy?(): BrowserOnlyInitialEnrollmentPolicy | null;
  openPair(): { socket: BrowserOnlyAdmissionSocket; response: Response };
}>;

type BrowserOnlyLease = Readonly<{
  observed: TimelyBrowserOnlyBinding;
  socket: WebSocket;
}>;

type BrowserOnlyTabsSession = Readonly<{
  sessionRef: string;
  ownerUserId: string;
  subject: string;
  capability: "browser_tabs";
}>;

/** Internal request-scoped authority, not a peer message or an OAuth scope.
 * The current-session check must use the same local transaction and prove
 * the exact authenticated session and operation capability still live. */
type BrowserOnlyTabsAuthority = Readonly<{
  authenticate(): Promise<BrowserOnlyTabsSession | null>;
  checkSession(tx: Pick<AccountStorage, "get">, expected: BrowserOnlyTabsSession): Promise<boolean>;
}>;

type PendingBrowserOnlyTabs = {
  requestId: string;
  lease: BrowserOnlyLease;
  deadline: number;
  checkSession: (tx: Pick<AccountStorage, "get">) => Promise<boolean>;
  complete: (result: BrowserOnlyTabsResult) => void;
  timeout?: ReturnType<typeof setTimeout>;
};

type BrowserOnlyViewerFrameScope = Readonly<{
  runtimeId: string; browserEpoch: string; taskId: string; tabId: string;
}>;

type BrowserOnlyViewerFrameGrant = BrowserOnlyViewerFrameScope & Readonly<{
  purpose: "view-frame";
  grantId?: string;
  registrationId?: string;
  slotId?: "auxiliary";
  selectionRevision?: number;
  leaseExpiresAtMs?: number;
  ownerUserId: string;
  sessionRef: string;
  slotRevision: number;
  connectionGeneration: number;
  attemptId: string;
  expiresAtMs: number;
}>;

/** Internal only: this authority must verify the exact viewer session and
 * purpose-specific consent in the slot transaction, not rely on tab discovery. */
type BrowserOnlyViewerFrameAuthority = Readonly<{
  authenticate(): Promise<BrowserOnlyViewerFrameGrant | null>;
  checkGrant(tx: Pick<AccountStorage, "get">, grant: BrowserOnlyViewerFrameGrant): Promise<boolean>;
}>;

type BrowserOnlyViewerFrameReply = Readonly<{ socket: WebSocket; requestId: string; jpeg: Uint8Array }>;
type BrowserOnlyViewerFrameSource = (
  socket: WebSocket,
  request: Readonly<BrowserOnlyViewerFrameScope & { requestId: string }>,
  signal: AbortSignal,
) => Promise<BrowserOnlyViewerFrameReply | null>;

/** Internal live-wire authority. The claim must be durable and one-shot for
 * this exact grant even across cancellation, EOF, disconnect, or restart.
 * Phase invalidation is independently delivered by the trusted B source. */
type BrowserOnlyViewerWireAuthority = Readonly<{
  claimGrant(tx: AccountStorage, grant: BrowserOnlyViewerFrameGrant): Promise<boolean>;
  phaseRevoked: AbortSignal;
  continuous?: true;
}>;

type PendingBrowserOnlyViewerFrame = {
  lease: BrowserOnlyLease;
  stop(): void;
  checkWireGrant?: (tx: Pick<AccountStorage, "get">) => Promise<boolean>;
  jpeg?: Uint8Array<ArrayBuffer>;
  native?: {
    grant: BrowserOnlyInheritedGrant;
    signal: AbortSignal;
    sent: boolean;
    capture?: { requestId: string; finish(reply: BrowserOnlyViewerFrameReply | null): void };
  };
};

/** Internal site admission from trusted configuration and the current owner
 * session, checked in the same storage transaction as the B lease. */
type BrowserOnlyOpenAuthorization = Readonly<{
  ownerUserId: string; subject: string; sessionId: string; taskId: string; policyRevision: number;
}>;
export type BrowserOnlyOpenCommand = Omit<BrowserOnlyOpenAuthorization, "subject"> & Readonly<{
  operationId: string; siteId: string; registrationId: string; runtimeId: string; browserEpoch: string;
  slotRevision: number; connectionGeneration: number; attemptId: string; expiresAtMs: number; leaseExpiresAtMs: number;
}>;
type BrowserOnlyOpenReply = BrowserOnlyOpenAck & Readonly<{ socket: WebSocket }>;
type BrowserOnlyOpenPorts = Readonly<{
  readonly principal: AuthenticatedEdgePrincipal;
  readAuthorization(tx: Pick<AccountStorage, "get">, siteId: string): Promise<BrowserOnlyOpenAuthorization | null>;
  // This adapter only transports the already-claimed operation on the matching
  // socket. It must not dispatch after an abort or retry unknown results.
  dispatch?(socket: WebSocket, command: BrowserOnlyOpenCommand, signal: AbortSignal): Promise<BrowserOnlyOpenReply | null>;
  abandon?(socket: WebSocket, operationId: string): void;
}>;
export type BrowserOnlyOpenReceipt = BrowserOnlyOpenCommand &
  Readonly<Pick<BrowserOnlyOpenAck, "tabId" | "selectionRevision">>;

type BrowserOnlyOpenResult = Readonly<{ receipt: BrowserOnlyOpenReceipt; tab: BrowserOnlyOpenAck["tab"] }>;

type PendingBrowserOnlyOpen = {
  lease: BrowserOnlyLease;
  operationId: string;
  signal: AbortSignal;
  check(tx: AccountStorage): Promise<boolean>;
  stop(): void;
  resolveNative?(reply: BrowserOnlyOpenReply | null): void;
};

const OPEN_MAX_MS = 10_000;
const MAX_OPEN_REPLY_BYTES = 16_384;
const wireEncoder = new TextEncoder();
const SITE_ID = /^[a-z0-9][a-z0-9-]{0,63}(?![\s\S])/u;
export const BROWSER_ONLY_SITE_AUTHORITY_KEY = "account:browser-only-site-authority:v1:auxiliary";
const SITE_AUTHORITY_FIELDS = ["version", "state", "ownerUserId", "registrationId", "runtimeId",
  "slotRevision", "policyRevision", "siteIds"] as const;

type BrowserOnlySiteAuthorityBinding = Pick<BrowserOnlyOpenCommand,
  "ownerUserId" | "registrationId" | "runtimeId" | "slotRevision">;

/** Private, get-only veto. The deployment owner must provision this durable
 * row separately; no request, transport adapter, or Worker can supply it.
 * Selecting an allowed site does not grant an owner session or browser task. */
async function readBrowserOnlySitePolicyRevision(tx: Pick<AccountStorage, "get">,
  binding: BrowserOnlySiteAuthorityBinding, siteId: string): Promise<number | null> {
  const value = await tx.get<unknown>(BROWSER_ONLY_SITE_AUTHORITY_KEY);
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== SITE_AUTHORITY_FIELDS.length ||
      !SITE_AUTHORITY_FIELDS.every(key => Object.hasOwn(value, key))) return null;
  const row = value as Record<string, unknown>;
  const { policyRevision, siteIds } = row;
  if (row.version !== 1 || row.state !== "approved" || row.ownerUserId !== binding.ownerUserId ||
      row.registrationId !== binding.registrationId || row.runtimeId !== binding.runtimeId ||
      row.slotRevision !== binding.slotRevision || typeof policyRevision !== "number" ||
      !Number.isSafeInteger(policyRevision) || policyRevision <= 0 ||
      !Array.isArray(siteIds) || siteIds.length < 1 || siteIds.length > 20 ||
      !siteIds.every(id => typeof id === "string" && SITE_ID.test(id)) ||
      new Set(siteIds).size !== siteIds.length || !siteIds.includes(siteId)) return null;
  return policyRevision;
}

const openOperationKey = (id: string) => "browser-only:open-operation:v1:" + id;
const openLeaseKey = (attemptId: string) => "browser-only:open-attempt:v1:" + attemptId;

const VIEW_GRANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function unavailableBrowserOnlyViewerFrame(): Response {
  return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
}

const BROWSER_ONLY_TABS_MAX_WAIT_MS = 5_000;
export const BROWSER_ONLY_CONNECTOR_TAG = "browser-only-connector";

/** One in-process lane for the single auxiliary slot. It accepts neither
 * an existing lease nor a stored
 * witness, exposes no relay, and cannot select the primary connector. */
export class BrowserOnlyConnectorLane {
  #tail: Promise<unknown> = Promise.resolve();
  #lease: BrowserOnlyLease | undefined;
  #pendingTabs: PendingBrowserOnlyTabs | undefined;
  #pendingOpen: PendingBrowserOnlyOpen | undefined;
  #pendingViewerFrame: PendingBrowserOnlyViewerFrame | undefined;
  // Remain fail-closed across wall clock setbacks within this instance.
  #lastSample = 0;

  constructor(
    private readonly storage: SlotStorage,
    private readonly config: EdgeControlPlaneEnv,
    private readonly transport: BrowserOnlyConnectorTransport,
  ) {}

  ownsAuthority(storage: unknown, config: EdgeControlPlaneEnv): boolean {
    return storage === this.storage && config === this.config;
  }

  async accept(
    request: Request, acceptSocket: (socket: WebSocket, tags: string[]) => void, wireProof?: BrowserOnlyWirePossession,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/connector" || classifyConnectorIngress(request, url) !== "browser-only") {
      return browserOnlyConnectorUnavailable();
    }
    try {
      const policy = this.#readPolicy();
      if (!policy || url.origin !== policy.slot.origin || request.signal.aborted) return browserOnlyConnectorUnavailable();
      const presentation = wireProof ?? this.transport.readProof(request);
      if (!presentation) return browserOnlyConnectorUnavailable();
      const { verifyAndBindBrowserOnlyInitialProof } = await import("./browser-only-proof-verifier.js");
      let accepted: Response | undefined;
      let acceptanceAttempted = false;
      const binding = await verifyAndBindBrowserOnlyInitialProof(this.storage, policy, presentation.attemptId, presentation.proof,
        observed => this.#run(async () => {
          const incumbent = this.#lease;
          if (incumbent) {
            if (incumbent.socket.readyState === 1 && await this.#current(incumbent.observed) &&
                this.#lease === incumbent && this.#withinLeaseWindow(incumbent.observed)) return;
            this.#retire(incumbent);
          }
          if (request.signal.aborted || !await this.#current(observed) ||
              request.signal.aborted || !this.#withinLeaseWindow(observed) || !this.#deploymentStillCurrent(observed)) return;
          let socket: BrowserOnlyAdmissionSocket | undefined;
          try {
            const pair = this.transport.openPair();
            // The transport must hand us a new socket, never an existing A.
            if (pair.socket.deserializeAttachment() != null) return;
            socket = pair.socket;
            socket.serializeAttachment({ role: BROWSER_ONLY_CONNECTOR_TAG, version: 1 });
            const response = pair.response;
            if (request.signal.aborted || !this.#withinLeaseWindow(observed) || !this.#deploymentStillCurrent(observed)) {
              this.#close(socket);
              return;
            }
            acceptanceAttempted = true;
            acceptSocket(socket, [BROWSER_ONLY_CONNECTOR_TAG]);
            this.#lease = { observed, socket };
            accepted = response;
          } catch {
            // No lease or fallback if attachment/acceptance is uncertain.
            if (socket) this.#close(socket);
          }
        }), wireProof !== undefined);
      if (accepted) return accepted;
      // On the wire an uncertain committed proof or attempted acceptance is
      // not a definitive denial. Never disclose the attempt or proof.
      return wireProof && (binding.kind === "unconfirmed" || acceptanceAttempted)
        ? jsonResponse({ error: "connector_unavailable" }, 503) : browserOnlyConnectorUnavailable();
    } catch {
      return browserOnlyConnectorUnavailable();
    }
  }

  /** Stops selecting B before attempting close, even if close itself fails. */
  forget(socket: WebSocket): boolean {
    if (this.#lease?.socket !== socket) return false;
    this.#lease = undefined;
    if (this.#pendingOpen?.lease.socket === socket) this.#pendingOpen.stop();
    if (this.#pendingTabs?.lease.socket === socket) this.#completeTabs(this.#pendingTabs, unavailableBrowserOnlyTabs);
    if (this.#pendingViewerFrame?.lease.socket === socket) this.#pendingViewerFrame.stop();
    return true;
  }

  /** The owner action keeps its exact outcome/ACK; before unlocking the lane,
   * discard any B lease invalidated by a terminal or ambiguous slot write. */
  runAuthorityMutation<T>(work: () => Promise<T>): Promise<T> {
    return this.#run(async () => {
      try { return await work(); }
      finally {
        const lease = this.#lease;
        if (lease && !await this.#current(lease.observed)) this.#retire(lease);
        else {
          const opening = this.#pendingOpen;
          if (lease && opening?.lease === lease && !await this.#current(lease.observed, opening.check)) opening.stop();
          const pending = this.#pendingViewerFrame;
          if (lease && pending?.lease === lease && pending.checkWireGrant &&
              !await this.#current(lease.observed, pending.checkWireGrant)) pending.stop();
        }
      }
    });
  }

  /** Sends a single bounded read command. The caller must be a server-side
   * authenticator. runtimeId is only a selector, never owner authority. */
  async sendBrowserTabs(authenticate: () => Promise<AuthenticatedEdgePrincipal | null>, runtimeId: unknown): Promise<boolean> {
    const candidate = this.#lease;
    if (!candidate || runtimeId !== candidate.observed.binding.runtimeId) return false;
    let ownerUserId: string;
    try {
      // A slow caller authenticator must never hold the revocation queue.
      const caller = await authenticate();
      if (!caller?.subject || caller.ownerScope !== "owner" || caller.userId !== candidate.observed.binding.ownerUserId) return false;
      ownerUserId = caller.userId;
    } catch { return false; }
    return this.#run(async () => {
      const lease = this.#lease;
      if (lease !== candidate || ownerUserId !== lease.observed.binding.ownerUserId) return false;
      try {
        if (lease.socket.readyState !== 1 || !await this.#current(lease.observed) || this.#lease !== lease ||
            lease.socket.readyState !== 1) {
          this.#retire(lease);
          return false;
        }
        const frame = JSON.stringify({ type: "browser-only-tabs", version: 1, requestId: crypto.randomUUID() });
        if (!this.#withinLeaseWindow(lease.observed)) {
          this.#retire(lease);
          return false;
        }
        // No effect in the transaction, and no await between this last clock
        // sample and send. The slot lock is not held while waiting for replies.
        lease.socket.send(frame);
        return true;
      } catch {
        this.#retire(lease);
        return false;
      }
    });
  }

  /** This private lane does not add a public tool caller. The target is a
   * selector; only current server-owned session/operation and lease may send. */
  async requestBrowserTabs(authority: BrowserOnlyTabsAuthority | undefined, runtimeId: string): Promise<BrowserOnlyTabsResult> {
    const lease = this.#lease;
    if (!authority || !lease || runtimeId !== lease.observed.binding.runtimeId) return unavailableBrowserOnlyTabs;
    try {
      const actor = await authority.authenticate();
      const { binding } = lease.observed;
      if (!actor || actor.capability !== "browser_tabs" || !actor.sessionRef || !actor.subject ||
          actor.ownerUserId !== binding.ownerUserId) return unavailableBrowserOnlyTabs;
      const session = Object.freeze({ sessionRef: actor.sessionRef, subject: actor.subject,
        ownerUserId: actor.ownerUserId, capability: "browser_tabs" as const });
      const checkSession = (tx: Pick<AccountStorage, "get">) => authority.checkSession(tx, session);
      const sent = await this.#run(async () => {
        if (this.#pendingTabs || this.#lease !== lease || lease.socket.readyState !== 1 ||
            !await this.#current(lease.observed, checkSession) || this.#lease !== lease || lease.socket.readyState !== 1) return null;
        const selected = selectRegisteredBrowserOnlyRuntime({
          principal: { ownerScope: "owner", userId: session.ownerUserId },
          registry: [{ ownerId: binding.ownerUserId, routeClass: "browser-only", runtimeId: binding.runtimeId,
            online: true, browserEpoch: binding.browserEpoch }],
        }, { operation: "browser_tabs", runtimeId });
        if (selected.kind !== "browser-only") return null;

        const deadline = Math.min(binding.reservedUntilMs, Date.now() + BROWSER_ONLY_TABS_MAX_WAIT_MS);
        const requestId = crypto.randomUUID();
        const frame = JSON.stringify({ type: "browser-only-tabs", version: 1, requestId });
        if (!this.#withinLeaseWindow(lease.observed, deadline)) return null;
        let complete!: PendingBrowserOnlyTabs["complete"];
        const reply = new Promise<BrowserOnlyTabsResult>(resolve => { complete = resolve; });
        const pending: PendingBrowserOnlyTabs = { requestId, lease, deadline, complete, checkSession };
        this.#pendingTabs = pending;
        try {
          pending.timeout = setTimeout(() => this.#completeTabs(pending, unavailableBrowserOnlyTabs),
            Math.max(0, deadline - Date.now()));
          if (!this.#withinLeaseWindow(lease.observed, deadline)) {
            this.#completeTabs(pending, unavailableBrowserOnlyTabs);
          } else {
            lease.socket.send(frame);
          }
        } catch {
          this.#completeTabs(pending, unavailableBrowserOnlyTabs);
          this.#retire(lease);
        }
        return { reply }; // Do not hold the slot lock while waiting for the peer.
      });
      return sent ? await sent.reply : unavailableBrowserOnlyTabs;
    } catch { return unavailableBrowserOnlyTabs; }
  }

  /** Exactly one new opening per admitted B lease in this inert composition.
   * A lost/late result leaves the reservation intact and cannot open again. */
  async requestBrowserOnlyOpen(operationId: string, siteId: string, signal: AbortSignal,
    ports?: BrowserOnlyOpenPorts): Promise<BrowserOnlyOpenResult | null> {
    const lease = this.#lease;
    if (!ports || !lease || signal.aborted || operationId.length !== 36 || !VIEW_GRANT_ID.test(operationId) ||
        !SITE_ID.test(siteId)) return null;

    const b = lease.observed.binding;
    const { principal } = ports;
    if (principal.ownerScope !== "owner" || principal.userId !== b.ownerUserId || !principal.subject) return null;
    const subject = principal.subject;
    const deadline = Math.min(b.reservedUntilMs, Date.now() + OPEN_MAX_MS);
    const attemptKey = openLeaseKey(b.attemptId);
    const operationKey = openOperationKey(operationId);
    const lifecycle = new AbortController();
    const combined = AbortSignal.any([signal, lifecycle.signal]);
    const live = () => !combined.aborted && this.#lease === lease && lease.socket.readyState === 1 &&
      this.#withinLeaseWindow(lease.observed, deadline);
    const started = await this.#run(async () => {
      if (this.#pendingOpen || !live()) return null;
      let authorized: BrowserOnlyOpenCommand | undefined;
      const accepted = await this.#current(lease.observed, async tx => {
        if (!live() || await tx.get(operationKey) !== undefined || await tx.get(attemptKey) !== undefined) return false;
        const policyRevision = await readBrowserOnlySitePolicyRevision(tx, b, siteId);
        if (policyRevision === null || !live()) return false;
        const a = await ports.readAuthorization(tx, siteId);
        if (!a || a.subject !== subject || a.ownerUserId !== b.ownerUserId ||
            a.sessionId.length !== 36 || !VIEW_GRANT_ID.test(a.sessionId) ||
            a.taskId.length !== 41 || !a.taskId.startsWith("task-") || !VIEW_GRANT_ID.test(a.taskId.slice(5)) ||
            a.policyRevision !== policyRevision || !live()) return false;
        authorized = Object.freeze({ ownerUserId: a.ownerUserId, sessionId: a.sessionId, taskId: a.taskId,
          policyRevision: a.policyRevision, operationId, siteId, registrationId: b.registrationId,
          runtimeId: b.runtimeId, browserEpoch: b.browserEpoch, slotRevision: b.slotRevision,
          connectionGeneration: b.connectionGeneration, attemptId: b.attemptId,
          expiresAtMs: deadline, leaseExpiresAtMs: b.reservedUntilMs,
        });
        await tx.put(operationKey, { state: "reserved", command: authorized });
        await tx.put(attemptKey, operationId);
        if (!live()) throw new Error("B site opening no longer current");
        return true;
      });
      if (!accepted || !authorized || !live()) return null;
      const command = authorized;
      const native = ports.dispatch === undefined ? Promise.withResolvers<BrowserOnlyOpenReply | null>() : undefined;
      const pending: PendingBrowserOnlyOpen = {
        lease, operationId, signal: combined, stop: () => lifecycle.abort(),
        ...(native ? { resolveNative: native.resolve } : {}),
        async check(tx) {
          if (await readBrowserOnlySitePolicyRevision(tx, b, siteId) !== command.policyRevision) return false;
          const a = await ports.readAuthorization(tx, siteId);
          return a?.subject === subject && a.ownerUserId === command.ownerUserId && a.sessionId === command.sessionId &&
            a.taskId === command.taskId && a.policyRevision === command.policyRevision;
        },
      };
      this.#pendingOpen = pending;
      // Send under the same lane lock as the durable claim. Enqueuing a send
      // does not prove delivery, and a failed or uncertain send is never retried.
      let reply: Promise<BrowserOnlyOpenReply | null>;
      try {
        if (native) {
          reply = native.promise;
          combined.addEventListener("abort", () => native.resolve(null), { once: true });
          if (live()) lease.socket.send(JSON.stringify({ type: "open-site", command }));
          else native.resolve(null);
        } else {
          reply = ports.dispatch?.(lease.socket, command, combined) ?? Promise.resolve(null);
        }
      } catch {
        native?.resolve(null);
        reply = Promise.resolve(null);
      }
      return { command, reply, pending };
    });
    if (!started) return null;

    const timer = setTimeout(() => lifecycle.abort(), Math.max(0, deadline - Date.now()));
    let succeeded = false;
    try {
      const stopped = new Promise<null>(resolve => {
        if (combined.aborted) resolve(null);
        else combined.addEventListener("abort", () => resolve(null), { once: true });
      });
      const result = await Promise.race([started.reply.catch(() => null), stopped]);
      if (!result || result.socket !== lease.socket || result.operationId !== operationId ||
          typeof result.tabId !== "string" || result.tabId.length !== 36 || !VIEW_GRANT_ID.test(result.tabId) ||
          !Number.isSafeInteger(result.selectionRevision) || result.selectionRevision <= 0 || result.tab?.tabId !== result.tabId ||
          result.tab.taskId !== started.command.taskId || result.tab.purpose !== started.command.siteId) return null;
      const receipt = Object.freeze({ ...started.command, tabId: result.tabId, selectionRevision: result.selectionRevision });
      return await this.#run(async () => {
        if (!live()) return null;
        const finalized = await this.#current(lease.observed, async tx => {
          if (!live() || await tx.get(attemptKey) !== operationId) return false;
          const prior = await tx.get<{ state: string; command: BrowserOnlyOpenCommand }>(operationKey);
          if (prior?.state !== "reserved" || JSON.stringify(prior.command) !== JSON.stringify(started.command)) return false;
          if (!await started.pending.check(tx) || !live()) return false;
          await tx.put(operationKey, { state: "opened", command: started.command, receipt });
          if (!live()) throw new Error("B site opening no longer current");
          return true;
        });
        succeeded = finalized && live();
        return succeeded ? Object.freeze({ receipt, tab: result.tab }) : null;
      });
    } finally {
      if (!succeeded) {
        try {
          if (ports.abandon) ports.abandon(lease.socket, operationId);
          else if (started.pending.resolveNative && this.#lease === lease && lease.socket.readyState === 1) {
            lease.socket.send(JSON.stringify({ type: "open-cancel", operationId }));
          }
        } catch { /* Closed transport, never retry. */ }
      }
      clearTimeout(timer);
      lifecycle.abort();
      if (this.#pendingOpen === started.pending) this.#pendingOpen = undefined;
    }
  }

  /** The Viewer still needs independent consent. This is only the canonical
   * selection of a successful open under the currently bound B socket. */
  async readBrowserOnlyOpenedSite(tx: Pick<AccountStorage, "get">): Promise<BrowserOnlyOpenReceipt | null> {
    const lease = this.#lease;
    if (!lease || lease.socket.readyState !== 1 || !this.#withinLeaseWindow(lease.observed)) return null;
    const b = lease.observed.binding;
    if (!await this.#matchesAuthority(tx, lease.observed)) return null;
    const operationId = await tx.get<string>(openLeaseKey(b.attemptId));
    if (!operationId || operationId.length !== 36 || !VIEW_GRANT_ID.test(operationId)) return null;
    const row = await tx.get<{ state: string; receipt: BrowserOnlyOpenReceipt }>(openOperationKey(operationId));
    const receipt = row?.state === "opened" ? row.receipt : undefined;
    if (!receipt || receipt.operationId !== operationId || receipt.attemptId !== b.attemptId ||
        receipt.ownerUserId !== b.ownerUserId || receipt.registrationId !== b.registrationId ||
        receipt.runtimeId !== b.runtimeId || receipt.browserEpoch !== b.browserEpoch ||
        receipt.connectionGeneration !== b.connectionGeneration || receipt.slotRevision !== b.slotRevision ||
        receipt.leaseExpiresAtMs !== b.reservedUntilMs ||
        await readBrowserOnlySitePolicyRevision(tx, b, receipt.siteId) !== receipt.policyRevision ||
        this.#lease !== lease || lease.socket.readyState !== 1 ||
        !this.#withinLeaseWindow(lease.observed)) return null;
    return Object.freeze(receipt);
  }

  /** Default-off preparation seam, not a connector opcode. Wait for the
   * peer outside the slot queue. Do not expose a JPEG in a resolved promise. */
  async requestBrowserOnlyViewerFrame(
    scope: BrowserOnlyViewerFrameScope,
    authority: BrowserOnlyViewerFrameAuthority,
    source: BrowserOnlyViewerFrameSource | undefined,
    viewerSignal: AbortSignal,
    wire?: BrowserOnlyViewerWireAuthority,
  ): Promise<Response> {
    const lease = this.#lease;
    if (!lease || (!source && !wire) || viewerSignal.aborted || wire?.phaseRevoked.aborted) {
      return unavailableBrowserOnlyViewerFrame();
    }
    const bound = lease.observed.binding;
    if (scope.runtimeId !== bound.runtimeId || scope.browserEpoch !== bound.browserEpoch) {
      return unavailableBrowserOnlyViewerFrame();
    }
    let started: PendingBrowserOnlyViewerFrame | undefined;
    try {
      const actor = await authority.authenticate();
      if (!actor || actor.purpose !== "view-frame" || !actor.sessionRef || actor.ownerUserId !== bound.ownerUserId ||
          actor.runtimeId !== bound.runtimeId || actor.browserEpoch !== bound.browserEpoch ||
          actor.slotRevision !== bound.slotRevision || actor.attemptId !== bound.attemptId ||
          actor.connectionGeneration !== bound.connectionGeneration || actor.taskId !== scope.taskId ||
          actor.tabId !== scope.tabId || !Number.isSafeInteger(actor.expiresAtMs)) return unavailableBrowserOnlyViewerFrame();
      if (wire && (!actor.grantId || !VIEW_GRANT_ID.test(actor.grantId) || actor.registrationId !== bound.registrationId)) {
        return unavailableBrowserOnlyViewerFrame();
      }
      const grant = Object.freeze({ ...actor });
      const nativeGrant = source ? null : readBrowserOnlyInheritedGrant({
        purpose: grant.purpose, grantId: grant.grantId, sessionRef: grant.sessionRef, ownerUserId: grant.ownerUserId,
        registrationId: grant.registrationId, slotId: grant.slotId, slotRevision: grant.slotRevision, runtimeId: grant.runtimeId,
        browserEpoch: grant.browserEpoch, taskId: grant.taskId, tabId: grant.tabId, selectionRevision: grant.selectionRevision,
        connectionGeneration: grant.connectionGeneration, attemptId: grant.attemptId, expiresAtMs: grant.expiresAtMs,
        leaseExpiresAtMs: grant.leaseExpiresAtMs,
      }, Date.now());
      if (!source && (!nativeGrant || nativeGrant.leaseExpiresAtMs !== bound.reservedUntilMs)) {
        return unavailableBrowserOnlyViewerFrame();
      }
      const checkCurrentGrant = authority.checkGrant.bind(authority);
      const checkGrant = async (tx: Pick<AccountStorage, "get">) => {
        if (nativeGrant) {
          // Never hand off a frame grant for an inventory tab or an older
          // selection. The opened-site receipt is independently authoritative.
          const opened = await this.readBrowserOnlyOpenedSite(tx);
          if (!opened || opened.taskId !== nativeGrant.taskId || opened.tabId !== nativeGrant.tabId ||
              opened.selectionRevision !== nativeGrant.selectionRevision) return false;
        }
        return checkCurrentGrant(tx, grant);
      };
      const opening = await this.#run(async () => {
        const claim = wire
          ? async (tx: AccountStorage) => await checkGrant(tx) && await wire.claimGrant(tx, grant) === true
          : checkGrant;
        if (this.#pendingViewerFrame || this.#lease !== lease || viewerSignal.aborted || wire?.phaseRevoked.aborted ||
            lease.socket.readyState !== 1 || !await this.#current(lease.observed, claim)) return null;
        const now = Date.now();
        const deadline = Math.min(bound.reservedUntilMs, grant.expiresAtMs,
          now + (wire ? BROWSER_ONLY_VIEWER_WIRE_MAX_MS : BROWSER_ONLY_TABS_MAX_WAIT_MS));
        if (this.#lease !== lease || viewerSignal.aborted || wire?.phaseRevoked.aborted || lease.socket.readyState !== 1 ||
            !this.#withinLeaseWindow(lease.observed, deadline)) return null;
        const stop = new AbortController();
        const signal = AbortSignal.any([stop.signal, viewerSignal, ...(wire ? [wire.phaseRevoked] : [])]);
        const pending: PendingBrowserOnlyViewerFrame = {
          lease, stop: () => stop.abort(), ...(wire ? { checkWireGrant: checkGrant } : {}),
          ...(nativeGrant ? { native: { grant: nativeGrant, signal, sent: false } } : {}),
        };
        started = this.#pendingViewerFrame = pending;
        const timer = setTimeout(pending.stop, Math.max(0, deadline - Date.now()));
        const interrupted = new Promise<null>(resolve => {
          const release = () => {
            clearTimeout(timer);
            delete pending.jpeg;
            if (this.#pendingViewerFrame === pending) this.#pendingViewerFrame = undefined;
            const native = pending.native;
            if (native) {
              const capture = native.capture;
              delete native.capture;
              capture?.finish(null);
              if (native.sent && this.#lease === lease && lease.socket.readyState === 1) {
                try { lease.socket.send(encodeBrowserOnlyFrameWire({ type: "cancel", version: 1, grantId: native.grant.grantId })); }
                catch { /* Terminal; never retry on another connection. */ }
              }
            }
            resolve(null);
          };
          signal.addEventListener("abort", release, { once: true });
          if (signal.aborted) release();
        });
        const ready = () => this.#pendingViewerFrame === pending && this.#lease === lease &&
          !signal.aborted && lease.socket.readyState === 1 && this.#withinLeaseWindow(lease.observed, deadline);
        if (!ready()) { pending.stop(); return null; }
        const capture = () => {
          const requestId = crypto.randomUUID();
          const reply = source
            ? source(lease.socket, Object.freeze({
              runtimeId: grant.runtimeId, browserEpoch: grant.browserEpoch, taskId: grant.taskId, tabId: grant.tabId, requestId,
            }), signal)
            : this.#requestNativeFrame(pending, requestId);
          return { requestId, reply };
        };
        return { pending, ready, ...capture(), capture, interrupted, signal, deadline };
      });
      if (!opening) return unavailableBrowserOnlyViewerFrame();
      const { pending, ready, requestId, reply, interrupted, capture } = opening;
      const boundedReply = async (request: { requestId: string; reply: ReturnType<BrowserOnlyViewerFrameSource> }) => {
        const response = await Promise.race([request.reply, interrupted]);
        if (!ready() || !response || response.socket !== lease.socket || response.requestId !== request.requestId ||
            !(response.jpeg instanceof Uint8Array) || response.jpeg.byteLength < 4 ||
            response.jpeg.byteLength > MAX_BROWSER_ONLY_JPEG_BYTES ||
            response.jpeg[0] !== 0xff || response.jpeg[1] !== 0xd8 ||
            response.jpeg.at(-2) !== 0xff || response.jpeg.at(-1) !== 0xd9) return null;
        return Uint8Array.from(response.jpeg);
      };
      const first = await boundedReply({ requestId, reply });
      if (!first || !ready()) {
        pending.stop();
        return unavailableBrowserOnlyViewerFrame();
      }
      pending.jpeg = first;
      const releaseFirst = (emit: (jpeg: Uint8Array<ArrayBuffer>) => boolean) => this.#run(async () => {
        const jpeg = pending.jpeg;
        if (!jpeg || !ready() || !await this.#current(lease.observed, checkGrant) ||
            pending.jpeg !== jpeg || !ready()) return false;
        // Drop the server-owned JPEG immediately after the last exact fence.
        // No await between the durable check and sync emission.
        delete pending.jpeg;
        return emit(jpeg) === true;
      });
      const releaseNext = async (emit: (jpeg: Uint8Array) => boolean) => {
        // A pull requests one capture, after the wire cadence delay. The
        // queue is free during capture, so revocation can terminate it.
        const request = await this.#run(async () => {
          if (!ready() || !await this.#current(lease.observed, checkGrant) || !ready()) return null;
          return capture();
        });
        if (!request) return false;
        const jpeg = await boundedReply(request);
        if (!jpeg) return false;
        return this.#run(async () => {
          if (!ready() || !await this.#current(lease.observed, checkGrant) || !ready()) return false;
          return emit(jpeg) === true;
        });
      };
      if (wire) return createBrowserOnlyViewerWireResponse({
        signal: opening.signal, deadline: opening.deadline, stop: pending.stop, releaseFirst,
        ...(wire.continuous === true ? { releaseNext } : {}),
      });

      let canceled = false;
      const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
        pull: async controller => {
          try {
            await releaseFirst(jpeg => {
              if (canceled) return false;
              controller.enqueue(jpeg);
              return true;
            });
          } catch { /* No error body or sensitive bytes. */ }
          finally {
            pending.stop();
            if (!canceled) controller.close();
          }
        },
        cancel: () => { canceled = true; pending.stop(); },
      }, { highWaterMark: 0 });
      return new Response(body, { status: 200, headers: { "content-type": "image/jpeg", "cache-control": "no-store" } });
    } catch {
      started?.stop();
      return unavailableBrowserOnlyViewerFrame();
    }
  }

  ownsSocket(socket: WebSocket): boolean {
    return this.#lease?.socket === socket;
  }

  #requestNativeFrame(pending: PendingBrowserOnlyViewerFrame, requestId: string): Promise<BrowserOnlyViewerFrameReply | null> {
    const { native, lease } = pending;
    if (!native || native.signal.aborted || native.capture || this.#pendingViewerFrame !== pending ||
        this.#lease !== lease || lease.socket.readyState !== 1) return Promise.resolve(null);
    const reply = Promise.withResolvers<BrowserOnlyViewerFrameReply | null>();
    native.capture = { requestId, finish: reply.resolve };
    native.sent = true;
    try {
      lease.socket.send(encodeBrowserOnlyFrameWire({ type: "frame", version: 1, requestId, grant: native.grant }));
    } catch { pending.stop(); }
    return reply.promise;
  }

  /** Sender identity comes from the selected connection, never the frame.
   * Inbound messages can settle only an existing, independently claimed grant. */
  async receiveBrowserOnlyMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (!this.ownsSocket(socket)) return;
    if (typeof message !== "string") {
      await this.receiveBrowserTabs(socket, message);
      return;
    }
    const prefix = message.slice(0, 24);
    if (prefix.startsWith('{"type":"reply",') || prefix.startsWith('{"type":"ended",')) {
      const pending = this.#pendingViewerFrame;
      const native = pending?.native;
      if (!pending || !native || native.signal.aborted || pending.lease.socket !== socket ||
          this.#lease !== pending.lease || !this.#withinLeaseWindow(pending.lease.observed, native.grant.expiresAtMs) ||
          socket.readyState !== 1 || message.length > MAX_BROWSER_ONLY_FRAME_WIRE_BYTES) return;
      const packet = readBrowserOnlyFrameWire(message);
      if (!packet || (packet.type !== "reply" && packet.type !== "ended") || packet.grantId !== native.grant.grantId) return;
      if (packet.type === "ended") { pending.stop(); return; }
      if (packet.type !== "reply") return;
      const capture = native.capture;
      if (!capture || packet.requestId !== capture.requestId) return;
      delete native.capture;
      const jpeg = decodeBrowserOnlyJpeg(packet.jpeg);
      capture.finish(jpeg ? { socket, requestId: capture.requestId, jpeg } : null);
      return;
    }
    if (message.length <= MAX_OPEN_REPLY_BYTES &&
        wireEncoder.encode(message).byteLength <= MAX_OPEN_REPLY_BYTES) {
      let value: unknown;
      try { value = JSON.parse(message); } catch { /* Existing tabs failure handling below. */ }
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const envelope = value as Record<string, unknown>;
        if (envelope.type === "open-result") {
          const pending = this.#pendingOpen;
          if (!pending?.resolveNative || pending.lease.socket !== socket || pending.lease !== this.#lease ||
              socket.readyState !== 1 || pending.signal.aborted || Object.keys(envelope).length !== 3 ||
              envelope.operationId !== pending.operationId) return;
          if (envelope.result === null) pending.resolveNative(null);
          else {
            const ack = readBrowserOnlyOpenAck(envelope.result);
            if (ack?.operationId === pending.operationId) pending.resolveNative({ ...ack, socket });
          }
          return;
        }
        if (envelope.type === "reply" || envelope.type === "ended") return;
      }
    }
    await this.receiveBrowserTabs(socket, message);
  }

  async receiveBrowserTabs(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const pending = this.#pendingTabs;
    if (!pending || pending.lease.socket !== socket || this.#lease !== pending.lease) return;
    const reply = typeof message === "string" ? parseBrowserOnlyTabsReply(message) : null;
    if (reply && reply.requestId !== pending.requestId) return;
    await this.#run(async () => {
      const { lease } = pending;
      if (this.#pendingTabs !== pending || this.#lease !== lease) return;
      if (reply?.status !== "ok" || !this.#withinLeaseWindow(lease.observed, pending.deadline) ||
          !await this.#current(lease.observed, pending.checkSession) || this.#pendingTabs !== pending ||
          this.#lease !== lease || lease.socket.readyState !== 1 || !this.#withinLeaseWindow(lease.observed, pending.deadline)) {
        this.#completeTabs(pending, unavailableBrowserOnlyTabs);
        return;
      }
      this.#completeTabs(pending, { status: "ok", tabRefs: reply.tabRefs });
    });
  }

  #completeTabs(pending: PendingBrowserOnlyTabs, result: BrowserOnlyTabsResult): void {
    if (this.#pendingTabs !== pending) return;
    this.#pendingTabs = undefined;
    clearTimeout(pending.timeout);
    pending.complete(result);
  }

  #run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(work);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }

  #readPolicy(): BrowserOnlyInitialEnrollmentPolicy | null {
    return this.transport.readPolicy ? this.transport.readPolicy() : readBrowserOnlyInitialEnrollmentPolicy(this.config);
  }

  #deploymentStillCurrent(observed: TimelyBrowserOnlyBinding): boolean {
    if (!this.transport.readPolicy || this.#readPolicy()) return true;
    const lease = this.#lease;
    if (lease?.observed === observed) this.#retire(lease);
    return false;
  }

  async #current(observed: TimelyBrowserOnlyBinding, checkSession?: (tx: AccountStorage) => Promise<boolean>): Promise<boolean> {
    try {
      if (!this.#deploymentStillCurrent(observed) || !this.#withinLeaseWindow(observed)) return false;
      const unchanged = await this.storage.transaction(async tx => await this.#matchesAuthority(tx, observed) &&
        (checkSession === undefined || await checkSession(tx) === true));
      return this.#deploymentStillCurrent(observed) && unchanged && this.#withinLeaseWindow(observed);
    } catch { return false; }
  }

  async #matchesAuthority(tx: Pick<AccountStorage, "get">, observed: TimelyBrowserOnlyBinding): Promise<boolean> {
    const { binding, enrollment } = observed;
    const policy = this.#readPolicy();
    if (!policy || policy.slot.revision !== binding.slotRevision) return false;
    const current = await readCurrentObservedBrowserOnlyEnrollment(tx, policy);
    if (!current || !sameObservedBrowserOnlyEnrollment(current, enrollment)) return false;
    if (observed.challengeStorageKey === browserOnlyAuthenticatedProofChallengeKey(binding.registrationId)) {
      const ledger = readBrowserOnlyChallengeRequestLedger(
        await tx.get<unknown>(browserOnlyChallengeRequestLedgerKey(binding.registrationId)), current);
      if (!ledger || !matchesBrowserOnlyChallengeRequestCursor(ledger, binding)) return false;
    }
    return matchesBrowserOnlyInactiveBinding(await tx.get<unknown>(observed.challengeStorageKey), binding);
  }

  #withinLeaseWindow(observed: TimelyBrowserOnlyBinding, deadline = observed.binding.reservedUntilMs): boolean {
    const now = Date.now();
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(deadline) || now < this.#lastSample ||
        now < observed.acknowledgedAtMs || now >= Math.min(observed.binding.reservedUntilMs, deadline)) return false;
    this.#lastSample = now;
    return true;
  }

  #retire(lease: BrowserOnlyLease): void {
    if (!this.forget(lease.socket)) return;
    this.#close(lease.socket);
  }

  #close(socket: WebSocket): void {
    try { socket.close(1008, "Browser connection unavailable"); } catch { /* Selection is already cleared. */ }
  }
}
