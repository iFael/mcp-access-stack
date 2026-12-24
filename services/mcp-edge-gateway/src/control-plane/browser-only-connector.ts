import type { AuthenticatedEdgePrincipal } from "@mcp-access-stack/edge-protocol";
import { matchBrowserOnlyDesktopBinding, type BrowserOnlyDesktopWireRequest } from
  "../../../../packages/mcp-core/src/browser-only-desktop-input.js";
import { createBrowserOnlyDesktopEdgeSender } from "./browser-only-desktop-edge-sender.js";
import type { DesktopControlSnapshot } from "./browser-only-desktop-control.js";
import { consumeBrowserOnlyDesktopDispatchTicket, type BrowserOnlyDesktopDispatchTicket } from
  "./browser-only-desktop-route.js";
import { readBrowserOnlyInheritedGrant, type BrowserOnlyInheritedGrant } from
  "../../../../packages/mcp-core/src/browser-only-inherited-authority.js";
import { decodeBrowserOnlyJpeg, encodeBrowserOnlyFrameWire, MAX_BROWSER_ONLY_FRAME_WIRE_BYTES,
  MAX_BROWSER_ONLY_JPEG_BYTES, readBrowserOnlyFrameWire } from "../../../../packages/mcp-core/src/browser-only-frame-wire.js";
import { hashBrowserOnlySiteOrigin, readBrowserOnlyOpenAck, type BrowserOnlyOpenAck } from "../../../../packages/mcp-core/src/browser-only-site-open.js";
import { browserVm2ReadDeadline, browserVm2TabRef } from "../../../../packages/mcp-core/src/browser-only-mcp-read-contract.js";
import { browserVm2OpenOperationOf } from "../../../../packages/mcp-core/src/browser-only-mcp-close-contract.js";
import { MAX_VM2_GROUP_MEMBERS, moveVm2Member, readVm2MemberGroup, reserveVm2Member } from "./browser-only-member-ledger.js";
import {
  browserOnlyCloseBudgetMs, encodeBrowserOnlyCloseSite, encodeBrowserOnlyCloseSiteV2,
  readBrowserOnlyCloseResult, readBrowserOnlyCloseResultV2, type BrowserOnlyCloseCommand, type BrowserOnlyCloseCommandV2,
} from "../../../../packages/mcp-core/src/browser-only-lifecycle-close.js";
import { browserOnlyConnectorUnavailable, classifyConnectorIngress, jsonResponse } from "../protocol.js";
import type { AccountStorage } from "./account-store.js";
import type { NativeOpenReport, NativePeerStage } from "./browser-native-provider.js";
import type { NativeMemberPeer } from "./native-browser-member-authority.js";
import { isBrowserOnlyPhaseWireMessage, type BrowserOnlyPhaseObservation } from
  "../../../../packages/mcp-core/src/browser-only-phase-ipc.js";
import { projectBrowserOnlyPassiveTabsBinding } from "../../../../packages/mcp-core/src/browser-only-tabs-ipc.js";
import { createBrowserOnlyViewerPhase } from "./browser-only-viewer-phase.js";
import { MCP_SCREENSHOT_CLAIMS_KEY, matchesBrowserOnlyMcpScreenshotClaim, planBrowserOnlyMcpScreenshotClaim } from
  "./browser-only-mcp-screenshot-ledger.js";
import type { BrowserOnlyWatchReceipt } from "./browser-only-viewer-sessions.js";
import type { BrowserOnlyViewerSelection } from "./browser-only-viewer-consent.js";
import { createBrowserOnlyViewerWireResponse } from "./browser-only-viewer-wire-response.js";
import { BROWSER_ONLY_VIEWER_WIRE_MAX_MS } from "./browser-only-viewer-wire-protocol.js";
import type { BrowserOnlyWirePossession } from "./browser-only-wire.js";
import type { BrowserOnlyAttachDiagnostic } from "./browser-only-attach-diagnostic.js";
import { selectRegisteredBrowserOnlyRuntime } from "./browser-only-route-policy.js";
import { parseBrowserOnlyTabsReply, unavailableBrowserOnlyTabs, type BrowserOnlyTabsResult } from "./browser-only-tabs.js";
import {
  BROWSER_ONLY_PROOF_MAX_AGE_SECONDS, browserOnlyAuthenticatedProofChallengeKey, browserOnlyChallengeRequestLedgerKey,
  matchesBrowserOnlyChallengeRequestCursor,
  matchesBrowserOnlyInactiveBinding, readBrowserOnlyChallengeRequestLedger,
  readBrowserOnlyLaunchProofCursor, readCurrentObservedBrowserOnlyEnrollment, sameObservedBrowserOnlyEnrollment,
} from "./browser-only-pending-enrollment.js";
import type { TimelyBrowserOnlyBinding } from "./browser-only-proof-verifier.js";
import { readVm2LaunchAuthority, type Vm2AnyLaunchIntent, type Vm2RecoveryLaunchIntent, type Vm2LaunchAuthority,
  type Vm2NativeLaunchIntent, type Vm2LaunchIntent } from
  "../../../../packages/mcp-core/src/browser-only-launch-contract.js";
import type { BrowserOnlyLaunchProofCursor } from "./browser-only-pending-enrollment.js";
import {
  readVm2LaunchReservedInTransaction, readVm2NativeLaunchReservedInTransaction, readVm2RecoveryLaunchReservedInTransaction, readVm2LaunchSlotCursorInTransaction,
  reserveVm2Launch, recordVm2LaunchReceipt, cancelVm2LaunchBeforeDispatch,
  markVm2LaunchUnconfirmed,
} from "./browser-only-launch-intent.js";
import {
  launchVm2AndOpenOnce, matchesVm2HostOff, sameVm2LaunchBinding,
  type Vm2LaunchOffSelector, type Vm2ReservedLaunch,
} from "./browser-only-launch-orchestration.js";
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

export type BrowserOnlyHostLaunchPort = Readonly<{
  /** Separately provisioned deployment authority; not site consent. */
  policy(): unknown;
  profileId(): string | undefined;
  inspectOff(selector: Vm2LaunchOffSelector, signal: AbortSignal): Promise<unknown>;
  sign(prepared: Vm2ReservedLaunch, signal: AbortSignal): Promise<string | null>;
  submit(intent: Vm2LaunchIntent, signature: string, signal: AbortSignal): Promise<unknown>;
}>;

type BrowserOnlyLaunchRequest = Readonly<{
  prepared: Vm2ReservedLaunch;
  signal: AbortSignal;
  checkAuthority(tx: Pick<AccountStorage, "get">, intent: Vm2LaunchIntent): Promise<Vm2LaunchAuthority | null>;
  checkOff(tx: Pick<AccountStorage, "get">, intent: Vm2LaunchIntent): Promise<boolean>;
}>;

/** Per-provider authority is independent from legacy configured sites.
 * This private composition reads the persistent owner/key/slot receipt and
 * verifies the same OAuth client in the enclosing slot transaction. */
export type BrowserOnlyNativeProviderPort = Readonly<{
  catalogContractRevision(): string | null;
  observePeer?(observed: TimelyBrowserOnlyBinding, stage: NativePeerStage): void;
  // Initial admission may complete under a live, exact boot reservation.
  // No public RPC arguments are provided to the enrollment authority.
  acknowledgePeer(tx: AccountStorage, observed: TimelyBrowserOnlyBinding):
    Promise<"await-host-claim" | "denied" | "ready">;
  renew(tx: Pick<AccountStorage, "get">, observed: TimelyBrowserOnlyBinding): Promise<boolean>;
  // This rechecks current consent, bootstrap-vs-durable identity, exact
  // live reservation and OFF predecessor. It never dispatches here.
  readLaunchAuthority(tx: Pick<AccountStorage, "get">, intent: Vm2NativeLaunchIntent): Promise<unknown>;
  confirmLaunchReservation(tx: Pick<AccountStorage, "get">, intent: Vm2NativeLaunchIntent,
    intentSha256: string): Promise<boolean>;
  authenticate(tx: AccountStorage, observed: TimelyBrowserOnlyBinding,
    principal: AuthenticatedEdgePrincipal, verify: BrowserOnlyPinnedClientProof): Promise<boolean>;
  canStart(runtimeId: string, principal: AuthenticatedEdgePrincipal, verify: BrowserOnlyPinnedClientProof,
    report?: NativeOpenReport): Promise<boolean>;
  start(operationId: string, runtimeId: string, signal: AbortSignal, principal: AuthenticatedEdgePrincipal,
    verify: BrowserOnlyPinnedClientProof,
    waitForLeasedPeer: (intent: Vm2NativeLaunchIntent, bounded: AbortSignal) => Promise<boolean>,
    resumeAdmission: () => Promise<void>, report?: NativeOpenReport): Promise<boolean>;
}>;

type BrowserOnlyNativeProviderScope = {
  readonly lease: BrowserOnlyLease;
  readonly catalogContractRevision: string;
  revision: number;
  issuedAtMs: number;
  expiresAtMs: number;
  timer?: ReturnType<typeof setTimeout>;
  pending?: Readonly<{
    requestId: string; revision: number; issuedAtMs: number; expiresAtMs: number; confirmUntilMs: number;
    timer: ReturnType<typeof setTimeout>;
  }>;
};
type NativeBrowserProviderAdmission = {
  readonly lease: BrowserOnlyLease;
  readonly catalogContractRevision: string;
  readonly timer: ReturnType<typeof setTimeout>;
  initialLeaseRequest?: Record<string, unknown>;
};

const NATIVE_BROWSER_PROVIDER_LEASE_MS = 60_000;
const NATIVE_BROWSER_PROVIDER_CONFIRM_MS = 4_000;
type BrowserOnlyNativeProviderTarget = Readonly<{
  runtimeId: string;
  browserEpoch: string;
  socket: WebSocket;
  check(): Promise<boolean>;
}>;

type BrowserOnlyConnectorTransport = Readonly<{
  hostLaunch?: BrowserOnlyHostLaunchPort;
  nativeProvider?: BrowserOnlyNativeProviderPort;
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
  // Trusted internal MCP adapter only. At most one synchronous emission
  // inside the same last fence used by the Viewer stream.
  consumeFirst?(jpeg: Uint8Array<ArrayBuffer>): boolean;
  checkClaim?(tx: Pick<AccountStorage, "get">, grant: BrowserOnlyViewerFrameGrant): Promise<boolean>;
}>;

type PendingBrowserOnlyViewerFrame = {
  lease: BrowserOnlyLease;
  tabId: string;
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
  originSha256?: string; expiresAtMs?: number;
}>;
type BrowserOnlyScopeReady = Readonly<{ lease: BrowserOnlyLease; ownerUserId: string; sessionId: string; taskId: string;
  siteLifecycleVersion: 1 | 2 }>;
type BrowserOnlyPinnedClientProof = (
  tx: Pick<AccountStorage, "get">, expected: Readonly<{ clientId: string; redirectUri: string;
    ownerUserId: string; credentialVersion: string; notBeforeMs: number }>,
) => Promise<Readonly<{ ownerUserId: string; clientId: string; subject: string; expiresAtMs: number }> | null>;
export type BrowserOnlyOpenCommand = Omit<BrowserOnlyOpenAuthorization, "subject"> & Readonly<{
  operationId: string; siteId: string; registrationId: string; runtimeId: string; browserEpoch: string;
  slotRevision: number; connectionGeneration: number; attemptId: string; expiresAtMs: number; leaseExpiresAtMs: number;
}>;
type BrowserOnlyOpenReply = BrowserOnlyOpenAck & Readonly<{ socket: WebSocket }>;
type BrowserOnlyOpenPorts = Readonly<{
  readonly principal: AuthenticatedEdgePrincipal;
  readonly useObservedSitePolicy?: true;
  readonly fixedNativeLease?: BrowserOnlyLease;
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

type ExactCloseCommand = BrowserOnlyCloseCommand | BrowserOnlyCloseCommandV2;
type CloseRetirement = "member-retired" | "browser-slot-off";
type BrowserOnlyCloseRow = Readonly<{
  state: "closing" | "closed"; close: ExactCloseCommand;
  receipt: BrowserOnlyOpenReceipt; subject: string;
}>;
type PendingBrowserOnlyClose = Readonly<{
  lease: BrowserOnlyLease; command: ExactCloseCommand; complete(ok: boolean): void;
}>;
type OpenedMember = Readonly<{ lease: BrowserOnlyLease; receipt: BrowserOnlyOpenReceipt }>;
function groupScope(b: BrowserOnlyOpenCommand): string {
  return JSON.stringify([b.ownerUserId, b.sessionId, b.taskId, b.policyRevision, b.siteId, b.originSha256,
    b.registrationId, b.runtimeId, b.browserEpoch, b.slotRevision, b.connectionGeneration, b.attemptId, b.leaseExpiresAtMs]);
}
function closeRetirement(command: ExactCloseCommand): CloseRetirement {
  return "expectedRetirement" in command ? command.expectedRetirement : "browser-slot-off";
}
function encodeClose(command: ExactCloseCommand, now = Date.now()): string | null {
  return "expectedRetirement" in command ? encodeBrowserOnlyCloseSiteV2(command, now) : encodeBrowserOnlyCloseSite(command, now);
}
function matchesClose(message: string, command: ExactCloseCommand): boolean {
  return !!("expectedRetirement" in command
    ? readBrowserOnlyCloseResultV2(message, command) : readBrowserOnlyCloseResult(message, command));
}
const OPEN_MAX_MS = 10_000;

async function awaitVm2LaunchCooldown(until: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || !Number.isSafeInteger(until)) return false;
  const waitMs = until - Date.now();
  if (waitMs <= 0) return true;
  if (waitMs > BROWSER_ONLY_PROOF_MAX_AGE_SECONDS * 1_000) return false;
  return new Promise(resolve => {
    const stop = () => finish(false);
    const timer = setTimeout(() => finish(!signal.aborted && Date.now() >= until), waitMs);
    function finish(ready: boolean) {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      resolve(ready);
    }
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
}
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
const closeOperationKey = (id: string) => "browser-only:close-operation:v1:" + id;

// The native tab ID is never an A target, including after lease revocation.
// Keep its marker with the durable opened receipt, not in the live lane.
const nativeTabMarkerKey = (tabId: string) => "browser-only:native-tab:v1:" + tabId;
export async function hasReservedBrowserOnlyNativeTab(tx: Pick<AccountStorage, "get">, tabId: string): Promise<boolean> {
  return VIEW_GRANT_ID.test(tabId) && await tx.get<unknown>(nativeTabMarkerKey(tabId)) !== undefined;
}
const openLeaseKey = (attemptId: string) => "browser-only:open-attempt:v1:" + attemptId;

const VIEW_GRANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;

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
  #desktop = createBrowserOnlyDesktopEdgeSender();
  #lease: BrowserOnlyLease | undefined;
  #pendingTabs: PendingBrowserOnlyTabs | undefined;
  #pendingOpen: PendingBrowserOnlyOpen | undefined;
  #pendingClose: PendingBrowserOnlyClose | undefined;
  #scopeReady: BrowserOnlyScopeReady | undefined;
  #nativeProviderScope: BrowserOnlyNativeProviderScope | undefined;
  #nativeAdmission: NativeBrowserProviderAdmission | undefined;
  #nativeLaunchWake: (() => void) | undefined;
  readonly #openedByOwner = new Map<string, OpenedMember>();
  #viewerSelectedMember: OpenedMember | undefined;
  #pendingViewerFrame: PendingBrowserOnlyViewerFrame | undefined;
  #viewerPhase: Readonly<{ lease: BrowserOnlyLease; operationId: string; stop: AbortController;
    pipe: NonNullable<ReturnType<typeof createBrowserOnlyViewerPhase>> }> | undefined;
  // Remain fail-closed across wall clock setbacks within this instance.
  #lastSample = 0;
  #launchWake: (() => void) | undefined;
  #launchedPeer: Readonly<{ scope: BrowserOnlyScopeReady; intent: Vm2LaunchIntent }> | undefined;
  #launchRequest: BrowserOnlyLaunchRequest | undefined;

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
    trace?:BrowserOnlyAttachDiagnostic,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/connector" || classifyConnectorIngress(request, url) !== "browser-only") {
      return browserOnlyConnectorUnavailable();
    }
    try {
      const policy = this.#readPolicy();
      if (!policy || url.origin !== policy.slot.origin || request.signal.aborted ||
          this.hasLiveNativeBrowserProvider()) return browserOnlyConnectorUnavailable();
      const presentation = wireProof ?? this.transport.readProof(request);
      if (!presentation) return browserOnlyConnectorUnavailable();
      const { verifyAndBindBrowserOnlyInitialProof } = await import("./browser-only-proof-verifier.js");
      let accepted: Response | undefined;
      let acceptanceAttempted = false;
      const binding = await verifyAndBindBrowserOnlyInitialProof(this.storage, policy, presentation.attemptId, presentation.proof,
        observed => this.#run(async () => {
          trace?.mark("lane");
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
            trace?.mark("socket");
            this.#observeNativePeer(this.#lease, "peer-socket-accepted");
          } catch {
            // No lease or fallback if attachment/acceptance is uncertain.
            if (socket) this.#close(socket);
          }
        }), wireProof !== undefined, request.signal,trace);
      if (accepted) return accepted;
      // On the wire an uncertain committed proof or attempted acceptance is
      // not a definitive denial. Never disclose the attempt or proof.
      return wireProof && (binding.kind === "unconfirmed" || acceptanceAttempted)
        ? jsonResponse({ error: "connector_unavailable" }, 503) : browserOnlyConnectorUnavailable();
    } catch {
      return browserOnlyConnectorUnavailable();
    }
  }

  /** Pure routing facts do not admit an RPC on the socket. */
  async describeNativeBrowserProvider(runtimeId: string, allowCold: boolean,
    principal: AuthenticatedEdgePrincipal, verify: BrowserOnlyPinnedClientProof, report?: NativeOpenReport) {
    const port = this.transport.nativeProvider;
    if (!port || principal.ownerScope !== "owner" || !principal.userId) return null;
    const scope = this.#nativeProviderScope;
    const b = scope?.lease.observed.binding;
    if (scope && b?.ownerUserId === principal.userId && b.runtimeId === runtimeId &&
        scope.lease === this.#lease && scope.lease.socket.readyState === 1 &&
        scope.catalogContractRevision === port.catalogContractRevision() && this.#nativeBrowserProviderLive(scope)) {
      return { runtimeId, browserEpoch: b.browserEpoch, online: true, canStart: false } as const;
    }
    if (allowCold && this.#lease) report?.("quiescence");
    return { runtimeId, online: false, canStart: allowCold && !this.#lease &&
      await port.canStart(runtimeId, principal, verify, report) } as const;
  }

  /** Capability granted only to the exact previously admitted B peer and
   * current owner. Native requests never use the configured-site opener. */
  async authorizeNativeBrowserProvider(runtimeId: string, start: boolean, signal: AbortSignal,
    principal: AuthenticatedEdgePrincipal, verify: BrowserOnlyPinnedClientProof, report?: NativeOpenReport):
    Promise<BrowserOnlyNativeProviderTarget | null> {
    const port = this.transport.nativeProvider;
    if (!port || signal.aborted || principal.ownerScope !== "owner" || !principal.userId) {
      report?.("provider-check");
      return null;
    }
    try {
      if (start) {
        report?.("provider-check");
        if (this.#lease) {
          report?.("quiescence");
          return null;
        }
        if (!await port.canStart(runtimeId, principal, verify, report)) return null;
        if (signal.aborted || this.#lease) {
          report?.(signal.aborted ? "launch-deadline" : "quiescence");
          return null;
        }
        report?.("launch-start", "indeterminate");
        if (!await port.start(crypto.randomUUID(), runtimeId, signal, principal, verify,
          (intent, bounded) => this.#waitForNativeLaunchLease(intent, bounded),
          () => this.#resumeNativeAdmission(), report)) return null;
      }
      report?.("peer-authority");
      const scope = this.#nativeProviderScope;
      if (!scope) return null;
      const { lease } = scope;
      const b = lease.observed.binding;
      if (b.runtimeId !== runtimeId || b.ownerUserId !== principal.userId) return null;
      const live = () => !signal.aborted && this.#nativeBrowserProviderLive(scope) &&
        scope.catalogContractRevision === port.catalogContractRevision();
      const check = () => this.#run(async () => live() &&
        await this.storage.transaction(tx => port.authenticate(tx, lease.observed, principal, verify)) && live());
      return await check() ? Object.freeze({ runtimeId, browserEpoch: b.browserEpoch, socket: lease.socket, check }) : null;
    } catch { return null; }
  }

  #waitForNativeLaunchLease(intent: Vm2NativeLaunchIntent, signal: AbortSignal): Promise<boolean> {
    const remaining = intent.expiresAtMs - Date.now();
    if (signal.aborted || this.#nativeLaunchWake || !Number.isSafeInteger(remaining) ||
        remaining <= 0 || remaining > 60_000) return Promise.resolve(false);
    return new Promise(resolve => {
      const stop = () => finish(false);
      const timeout = setTimeout(stop, remaining);
      const notice = () => {
        if (signal.aborted || Date.now() >= intent.expiresAtMs) return finish(false);
        const s = this.#nativeProviderScope;
        if (!s || !this.#nativeBrowserProviderLive(s)) return;
        const b = s.lease.observed.binding;
        const pin = intent.binding;
        finish(b.ownerUserId === pin.ownerUserId && b.registrationId === pin.registrationId &&
          b.runtimeId === pin.runtimeId && b.slotRevision === pin.slotRevision && b.keyFingerprint === pin.keyFingerprint &&
          b.connectionGeneration === intent.priorGeneration + 1 && b.issuedAtMs >= intent.issuedAtMs);
      };
      const finish = (ready: boolean) => {
        if (this.#nativeLaunchWake === notice) this.#nativeLaunchWake = undefined;
        clearTimeout(timeout);
        signal.removeEventListener("abort", stop);
        resolve(ready);
      };
      this.#nativeLaunchWake = notice;
      signal.addEventListener("abort", stop, { once: true });
      notice();
    });
  }

  hasLiveNativeBrowserProvider(): boolean {
    return !!this.#nativeProviderScope && this.#nativeBrowserProviderLive(this.#nativeProviderScope);
  }

  isNativeBrowserProviderSocket(socket: WebSocket): boolean {
    const scope = this.#nativeProviderScope;
    return !!scope && scope.lease.socket === socket && this.#nativeBrowserProviderLive(scope);
  }

  isNativeProviderQuiescent(): boolean {
    return this.#lease === undefined && this.#nativeProviderScope === undefined && this.#nativeAdmission === undefined &&
      this.#nativeLaunchWake === undefined && this.#scopeReady === undefined && this.#launchRequest === undefined &&
      this.#pendingClose === undefined;
  }

  nativeMemberPeer(socket: WebSocket): NativeMemberPeer | null {
    const scope = this.#nativeProviderScope;
    if (!scope || scope.lease.socket !== socket || !this.#nativeBrowserProviderLive(scope)) return null;
    const b = scope.lease.observed.binding;
    return { ownerUserId: b.ownerUserId, registrationId: b.registrationId, runtimeId: b.runtimeId,
      slotRevision: b.slotRevision, browserEpoch: b.browserEpoch, attemptId: b.attemptId,
      connectionGeneration: b.connectionGeneration, leaseRevision: scope.revision, leaseExpiresAtMs: scope.expiresAtMs };
  }

  async readCurrentNativeMemberPeer(tx: Pick<AccountStorage, "get">, socket: WebSocket): Promise<boolean> {
    const scope = this.#nativeProviderScope, provider = this.transport.nativeProvider;
    return !!scope && !!provider && scope.lease.socket === socket && this.#nativeBrowserProviderLive(scope) &&
      await provider.renew(tx, scope.lease.observed) && this.#nativeBrowserProviderLive(scope);
  }

  #nativeBrowserProviderLive(scope: BrowserOnlyNativeProviderScope): boolean {
    const now = Date.now();
    return this.#nativeProviderScope === scope && this.#lease === scope.lease && scope.lease.socket.readyState === 1 &&
      scope.revision > 0 && Number.isSafeInteger(now) && now >= scope.issuedAtMs && now < scope.expiresAtMs &&
      scope.catalogContractRevision === this.transport.nativeProvider?.catalogContractRevision();
  }

  #nativeLeaseWire(message: Record<string, unknown>, lease: BrowserOnlyLease):
    Readonly<{ requestId: string; leaseRevision: number }> | null {
    const fields = ["type", "requestId", "attemptId", "browserEpoch", "connectionGeneration", "leaseRevision"];
    const b = lease.observed.binding;
    return Object.keys(message).length === fields.length && fields.every(key => Object.hasOwn(message, key)) &&
      typeof message.requestId === "string" && VIEW_GRANT_ID.test(message.requestId) &&
      typeof message.leaseRevision === "number" && Number.isSafeInteger(message.leaseRevision) &&
      message.leaseRevision > 0 && message.attemptId === b.attemptId && message.browserEpoch === b.browserEpoch &&
      message.connectionGeneration === b.connectionGeneration
      ? { requestId: message.requestId, leaseRevision: message.leaseRevision } : null;
  }

  async #nativeAdmissionDisposition(lease: BrowserOnlyLease, catalogContractRevision: string):
    Promise<"await-host-claim" | "denied" | "ready"> {
    const port = this.transport.nativeProvider;
    if (!port || this.#scopeReady || this.#nativeProviderScope || this.#lease !== lease ||
        lease.socket.readyState !== 1 || port.catalogContractRevision() !== catalogContractRevision) return "denied";
    const outcome: { value: "await-host-claim" | "denied" | "ready" } = { value: "denied" };
    const current = await this.#current(lease.observed, async tx => {
      outcome.value = await port.acknowledgePeer(tx, lease.observed);
      return outcome.value !== "denied";
    });
    return current && this.#lease === lease && lease.socket.readyState === 1 &&
      port.catalogContractRevision() === catalogContractRevision ? outcome.value : "denied";
  }

  #observeNativePeer(lease: BrowserOnlyLease, stage: NativePeerStage): void {
    try { this.transport.nativeProvider?.observePeer?.(lease.observed, stage); }
    catch { /* Diagnostics cannot interrupt or grant admission. */ }
  }

  #admitNativeScope(lease: BrowserOnlyLease, catalogContractRevision: string): void {
    this.#nativeProviderScope = { lease, catalogContractRevision, revision: 0,
      issuedAtMs: 0, expiresAtMs: lease.observed.binding.reservedUntilMs };
    this.#observeNativePeer(lease, "peer-scope-admitted");
  }

  /** Called after the genuine host-claimed transaction, not by an RPC or
   * the peer. Consume at most one exact pending readiness/first lease. */
  async #resumeNativeAdmission(): Promise<void> {
    const admitted = await this.#run(async () => {
      const wait = this.#nativeAdmission;
      if (!wait) return null;
      clearTimeout(wait.timer);
      this.#nativeAdmission = undefined;
      const { lease, catalogContractRevision } = wait;
      if (await this.#nativeAdmissionDisposition(lease, catalogContractRevision) !== "ready") {
        if (this.#lease === lease) this.#retire(lease);
        return null;
      }
      this.#admitNativeScope(lease, catalogContractRevision);
      return wait;
    });
    if (admitted?.initialLeaseRequest) await this.#renewNativeBrowserProviderLease(
      admitted.lease.socket, admitted.initialLeaseRequest);
  }

  async #renewNativeBrowserProviderLease(socket: WebSocket, message: Record<string, unknown>): Promise<void> {
    await this.#run(async () => {
      const port = this.transport.nativeProvider, scope = this.#nativeProviderScope;
      const waiting = this.#nativeAdmission;
      if (!scope && waiting?.lease.socket === socket &&
          this.#lease === waiting.lease && this.#withinLeaseWindow(waiting.lease.observed)) {
        if (!waiting.initialLeaseRequest && this.#nativeLeaseWire(message, waiting.lease)?.leaseRevision === 1)
          waiting.initialLeaseRequest = message;
        return;
      }
      if (!port || !scope || scope.lease.socket !== socket || scope.pending) return;
      const lease = scope.lease, b = lease.observed.binding;
      const wire = this.#nativeLeaseWire(message, lease);
      if (!wire) return;
      const { requestId, leaseRevision } = wire;
      const before = () => this.#nativeProviderScope === scope && this.#lease === lease && socket.readyState === 1 &&
        scope.catalogContractRevision === port.catalogContractRevision() && scope.revision < Number.MAX_SAFE_INTEGER &&
        leaseRevision === scope.revision + 1 &&
        (scope.revision === 0 ? this.#withinLeaseWindow(lease.observed) : this.#nativeBrowserProviderLive(scope));
      if (!before()) return;
      let current = false;
      try { current = await this.storage.transaction(tx => port.renew(tx, lease.observed)); } catch { /* deny */ }
      if (!current || !before()) {
        if (this.#nativeProviderScope === scope) this.#retire(lease);
        return;
      }
      const issuedAtMs = Date.now(), expiresAtMs = issuedAtMs + NATIVE_BROWSER_PROVIDER_LEASE_MS;
      const confirmUntilMs = Math.min(scope.expiresAtMs, issuedAtMs + NATIVE_BROWSER_PROVIDER_CONFIRM_MS);
      if (!Number.isSafeInteger(expiresAtMs) || issuedAtMs <= scope.issuedAtMs || confirmUntilMs <= issuedAtMs) {
        this.#retire(lease);
        return;
      }
      // Publishing a grant to the peer is not proof that its local process
      // supervisor accepted the bound slot. Keep the old lease until the
      // exact confirmation or fail closed.
      const timer = setTimeout(() => {
        void this.#run(async () => {
          if (this.#nativeProviderScope === scope && scope.pending?.requestId === requestId) this.#retire(lease);
        });
      }, confirmUntilMs - issuedAtMs);
      scope.pending = { requestId, revision: leaseRevision, issuedAtMs, expiresAtMs, confirmUntilMs, timer };
      try {
        socket.send(JSON.stringify({ type: "native-provider-lease", requestId, attemptId: b.attemptId,
          browserEpoch: b.browserEpoch, connectionGeneration: b.connectionGeneration, leaseRevision, issuedAtMs, expiresAtMs }));
        if (leaseRevision === 1) this.#observeNativePeer(lease, "peer-lease-sent");
      } catch { this.#retire(lease); }
    });
  }

  async #confirmNativeBrowserProviderLease(socket: WebSocket, message: Record<string, unknown>): Promise<void> {
    await this.#run(async () => {
      const port = this.transport.nativeProvider, scope = this.#nativeProviderScope;
      const pending = scope?.pending;
      if (!port || !scope || !pending || scope.lease.socket !== socket) return;
      const lease = scope.lease, wire = this.#nativeLeaseWire(message, lease);
      if (!wire || wire.requestId !== pending.requestId || wire.leaseRevision !== pending.revision) return;
      const live = () => this.#nativeProviderScope === scope && scope.pending === pending && this.#lease === lease &&
        socket.readyState === 1 && scope.catalogContractRevision === port.catalogContractRevision() &&
        pending.revision === scope.revision + 1 && Date.now() >= pending.issuedAtMs &&
        Date.now() < pending.confirmUntilMs && (scope.revision === 0 ? this.#withinLeaseWindow(lease.observed) :
          this.#nativeBrowserProviderLive(scope));
      if (!live() || !await this.storage.transaction(tx => port.renew(tx, lease.observed)).catch(() => false) || !live()) {
        if (this.#nativeProviderScope === scope) this.#retire(lease);
        return;
      }
      clearTimeout(pending.timer);
      delete scope.pending;
      scope.revision = pending.revision;
      scope.issuedAtMs = pending.issuedAtMs;
      scope.expiresAtMs = pending.expiresAtMs;
      clearTimeout(scope.timer);
      scope.timer = setTimeout(() => {
        void this.#run(async () => {
          if (this.#nativeProviderScope === scope && Date.now() >= scope.expiresAtMs) this.#retire(lease);
        });
      }, Math.max(0, pending.expiresAtMs - Date.now()));
      if (pending.revision === 1) this.#observeNativePeer(lease, "peer-lease-confirmed");
      this.#nativeLaunchWake?.();
    });
  }

  /** Stops selecting B before attempting close, even if close itself fails. */
  forget(socket: WebSocket): boolean {
    if (this.#lease?.socket !== socket) return false;
    this.#lease = undefined;
    this.#scopeReady = undefined;
    clearTimeout(this.#nativeProviderScope?.timer);
    clearTimeout(this.#nativeProviderScope?.pending?.timer);
    clearTimeout(this.#nativeAdmission?.timer);
    this.#nativeProviderScope = undefined;
    this.#nativeAdmission = undefined;
    this.#launchedPeer = undefined;
    this.#openedByOwner.clear();
    this.#viewerSelectedMember = undefined;
    this.#desktop.retire(socket);
    if (this.#pendingOpen?.lease.socket === socket) this.#pendingOpen.stop();
    if (this.#pendingClose?.lease.socket === socket) this.#pendingClose.complete(false);
    if (this.#pendingTabs?.lease.socket === socket) this.#completeTabs(this.#pendingTabs, unavailableBrowserOnlyTabs);
    if (this.#pendingViewerFrame?.lease.socket === socket) this.#pendingViewerFrame.stop();
    if (this.#viewerPhase?.lease.socket === socket) {
      this.#viewerPhase.stop.abort();
      this.#viewerPhase = undefined;
    }
    return true;
  }

  /** The owner action keeps its exact outcome/ACK; before unlocking the lane,
   * discard any B lease invalidated by a terminal or ambiguous slot write. */
  runAuthorityMutation<T>(work: () => Promise<T>): Promise<T> {
    return this.#run(async () => {
      try { return await work(); }
      finally {
        const lease = this.#lease;
        const native = this.#nativeProviderScope, nativePort = this.transport.nativeProvider;
        if (lease && native?.lease === lease && nativePort) {
          const stillLive = () => native.revision === 0 ? this.#withinLeaseWindow(lease.observed) :
            this.#nativeBrowserProviderLive(native);
          if (!stillLive() || !await this.storage.transaction(tx => nativePort.renew(tx, lease.observed)).catch(() => false) ||
              !stillLive()) this.#retire(lease);
        } else if (lease && !await this.#current(lease.observed)) this.#retire(lease);
        else {
          const opening = this.#pendingOpen;
          if (lease && opening?.lease === lease && !await this.#current(lease.observed, opening.check)) opening.stop();
          const opened = [...this.#openedByOwner.values()];
          if (lease && opened.length > 0 && !await this.#current(lease.observed, async tx => {
            for (const member of opened) {
              if (member.lease !== lease || !await this.readBrowserOnlyOpenedSite(tx, member.receipt.operationId)) return false;
            }
            return true;
          })) {
            if (this.#scopeReady?.siteLifecycleVersion !== 2 && opened[0]) {
              try { lease.socket.send(JSON.stringify({ type: "open-cancel", operationId: opened[0].receipt.operationId })); }
              catch { /* Exact-socket retirement remains required. */ }
            }
            this.#retire(lease);
          }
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
        if (this.#pendingClose || this.#pendingTabs || this.#lease !== lease || lease.socket.readyState !== 1 ||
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

  async #readObservedSite(tx: Pick<AccountStorage, "get">, binding: BrowserOnlySiteAuthorityBinding, siteId: string) {
    if (this.config.MCP_BROWSER_ONLY_SITE_OPEN_ENABLED !== "true") return null;
    const policy = this.#readPolicy();
    const ingress = policy?.deploymentIngress;
    if (!policy || !ingress?.stillConfigured() || policy.slot.ownerUserId !== binding.ownerUserId ||
        policy.slot.registrationId !== binding.registrationId || policy.slot.runtimeId !== binding.runtimeId ||
        policy.slot.revision !== binding.slotRevision) return null;
    const { readBrowserOnlySiteCeiling, readCurrentBrowserOnlySiteConsent } = await import("./browser-only-site-consent.js");
    const ceilingRaw = this.config.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY;
    const ceiling = readBrowserOnlySiteCeiling(ceilingRaw);
    if (!ceiling) return null;
    const approved = await readCurrentBrowserOnlySiteConsent(tx, {
      policy, fingerprint: ingress.keyFingerprint, ceiling,
    }, siteId);
    if (!approved) return null;
    const originSha256 = await hashBrowserOnlySiteOrigin(approved.origin);
    return ingress.stillConfigured() && this.config.MCP_BROWSER_ONLY_SITE_OPEN_ENABLED === "true" &&
      this.config.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY === ceilingRaw && Date.now() < approved.consentExpiresAtMs
      ? { ...approved, redirectUri: ceiling.redirectUri, originSha256 } : null;
  }

  /** Read admission only. A live site-open receipt is not permission to
   * read it: require the new opt-in in the explicitly observed site decision
   * and reauthenticate the same pinned MCP bearer inside this transaction. */
  async #readMcpTarget(tx: Pick<AccountStorage, "get">, lease: BrowserOnlyLease,
    openOperationId: string, signal: AbortSignal, principal: AuthenticatedEdgePrincipal,
    verifyClient: BrowserOnlyPinnedClientProof): Promise<Readonly<{
      receipt: BrowserOnlyOpenReceipt; expiresAtMs: number;
    }> | null> {
    const selected = this.#openedByOwner.get(openOperationId);
    const ceilingRaw = this.config.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY;
    const live = () => this.config.MCP_BROWSER_ONLY_MCP_READ_ENABLED === "true" &&
      this.config.MCP_BROWSER_ONLY_SITE_OPEN_ENABLED === "true" &&
      this.config.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY === ceilingRaw &&
      !signal.aborted && this.#lease === lease && this.#openedByOwner.get(openOperationId) === selected &&
      lease.socket.readyState === 1 && this.#deploymentStillCurrent(lease.observed) &&
      this.#withinLeaseWindow(lease.observed);
    if (!live() || !selected || selected.lease !== lease || selected.receipt.operationId !== openOperationId ||
        principal.ownerScope !== "owner" || principal.userId !== lease.observed.binding.ownerUserId || !principal.subject) return null;
    const receipt = await this.readBrowserOnlyOpenedSite(tx, openOperationId);
    if (!receipt?.originSha256 || receipt.operationId !== openOperationId ||
        receipt.selectionRevision !== selected.receipt.selectionRevision || !live()) return null;
    const approved = await this.#readObservedSite(tx, lease.observed.binding, receipt.siteId);
    if (!approved?.mcpRead || approved.policyRevision !== receipt.policyRevision ||
        approved.originSha256 !== receipt.originSha256 || !live()) return null;
    const actor = await verifyClient(tx, { ...approved, ownerUserId: receipt.ownerUserId });
    if (!actor || actor.ownerUserId !== receipt.ownerUserId || actor.clientId !== approved.clientId ||
        actor.subject !== principal.subject || !live()) return null;
    const expiresAtMs = browserVm2ReadDeadline(Date.now(), receipt.leaseExpiresAtMs, actor.expiresAtMs,
      approved.consentExpiresAtMs);
    return expiresAtMs === null ? null : Object.freeze({ receipt, expiresAtMs });
  }

  /** MCP-only pass over the existing passive wire. Never consults a Viewer
   * cookie or emits native refs; each surfaced sibling has its own current proof. */
  async requestBrowserOnlyOwnerTabs(openOperationId: string, signal: AbortSignal,
    principal: AuthenticatedEdgePrincipal, verifyClient: BrowserOnlyPinnedClientProof,
    emit: (stillLive: () => boolean, tabRefs: readonly string[]) => boolean): Promise<boolean> {
    const lease = this.#lease;
    if (!lease || !VIEW_GRANT_ID.test(openOperationId) || this.config.MCP_BROWSER_ONLY_MCP_READ_ENABLED !== "true" ||
        signal.aborted || !principal.userId || !principal.subject) return false;
    const session = Object.freeze({ sessionRef: crypto.randomUUID(), ownerUserId: principal.userId,
      subject: principal.subject, capability: "browser_tabs" as const });
    const target = (tx: Pick<AccountStorage, "get">) => this.#readMcpTarget(tx, lease, openOperationId, signal, principal, verifyClient);
    const result = await this.requestBrowserTabs({
      authenticate: async () => await this.#current(lease.observed, async tx => !!await target(tx)) ? session : null,
      checkSession: async (tx, expected) => expected.sessionRef === session.sessionRef && !!await target(tx),
    }, lease.observed.binding.runtimeId);
    if (result.status !== "ok") return false;
    return this.#run(async () => {
      const selected = this.#openedByOwner.get(openOperationId);
      const scope = this.#scopeReady;
      const ceiling = this.config.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY;
      if (!selected || selected.lease !== lease) return false;
      const candidates = scope?.lease === lease && scope.siteLifecycleVersion === 2
        ? [...this.#openedByOwner.values()].filter(member => member.lease === lease)
        : [selected];
      if (candidates.length < 1 || candidates.length > MAX_VM2_GROUP_MEMBERS) return false;
      const witnesses = new Map<string, OpenedMember>();
      let expiresAtMs = 0;
      const current = await this.#current(lease.observed, async tx => {
        const anchor = await target(tx);
        if (!anchor || !result.tabRefs.includes(anchor.receipt.tabId)) return false;
        expiresAtMs = anchor.expiresAtMs;
        witnesses.set(openOperationId, selected);
        for (const member of candidates) {
          const id = member.receipt.operationId;
          if (member === selected || groupScope(member.receipt) !== groupScope(anchor.receipt) ||
              !result.tabRefs.includes(member.receipt.tabId)) continue;
          // A raw tab ref from the peer is not consent and cannot mint an alias.
          const proved = await this.#readMcpTarget(tx, lease, id, signal, principal, verifyClient);
          if (!proved || proved.receipt.tabId !== member.receipt.tabId ||
              proved.receipt.selectionRevision !== member.receipt.selectionRevision) continue;
          expiresAtMs = Math.min(expiresAtMs, proved.expiresAtMs);
          witnesses.set(id, member);
        }
        return true;
      });
      const stillLive = () => current && this.#lease === lease && this.#scopeReady === scope &&
        [...witnesses].every(([id, member]) => this.#openedByOwner.get(id) === member) &&
        this.config.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY === ceiling && !signal.aborted &&
        lease.socket.readyState === 1 && this.#deploymentStillCurrent(lease.observed) &&
        this.#withinLeaseWindow(lease.observed, expiresAtMs) &&
        this.config.MCP_BROWSER_ONLY_SITE_OPEN_ENABLED === "true" &&
        this.config.MCP_BROWSER_ONLY_MCP_READ_ENABLED === "true";
      return stillLive() && emit(stillLive, Object.freeze([...witnesses.keys()].map(browserVm2TabRef))) === true;
    });
  }

  /** One JPEG on the existing scoped wire, without a Viewer session, file
   * handle or cached frame. A caller-supplied retry cannot release a second
   * image after an uncertain response. */
  async requestBrowserOnlyOwnerScreenshot(openOperationId: string, captureId: string, expectedProfile: string,
    signal: AbortSignal, principal: AuthenticatedEdgePrincipal,
    verifyClient: BrowserOnlyPinnedClientProof,
    emit: (jpeg: Uint8Array<ArrayBuffer>, stillLive: () => boolean) => boolean): Promise<boolean> {
    const lease = this.#lease;
    if (!lease || !VIEW_GRANT_ID.test(openOperationId) || !VIEW_GRANT_ID.test(captureId) ||
        !/^[A-Za-z0-9_-]{1,128}$/u.test(expectedProfile) ||
        signal.aborted || this.config.MCP_BROWSER_ONLY_MCP_READ_ENABLED !== "true") return false;
    const target = (tx: Pick<AccountStorage, "get">) => this.#readMcpTarget(tx, lease, openOperationId, signal, principal, verifyClient);
    const outer = await this.storage.transaction(target).catch(() => null);
    if (!outer) return false;
    const { receipt } = outer;
    const scope = { runtimeId: receipt.runtimeId, browserEpoch: receipt.browserEpoch,
      taskId: receipt.taskId, tabId: receipt.tabId };
    const controller = new AbortController();
    const lifetime = AbortSignal.any([signal, controller.signal]);
    const phase = await this.requestBrowserOnlyViewerPhase(scope, lifetime, async (tx, current) =>
      current.operationId === openOperationId && current.selectionRevision === receipt.selectionRevision && !!await target(tx));
    if (!phase) return false;
    try {
      const observed = phase.current();
      if (!observed || observed.profileId !== expectedProfile || lifetime.aborted) return false;
      const expiresAtMs = Math.min(outer.expiresAtMs, observed.expiresAtMs, Date.now() + BROWSER_ONLY_VIEWER_WIRE_MAX_MS);
      const grant = Object.freeze({ ...scope, purpose: "view-frame" as const, slotId: "auxiliary" as const,
        ownerUserId: receipt.ownerUserId, registrationId: receipt.registrationId, slotRevision: receipt.slotRevision,
        selectionRevision: receipt.selectionRevision, connectionGeneration: receipt.connectionGeneration,
        attemptId: receipt.attemptId, leaseExpiresAtMs: receipt.leaseExpiresAtMs, expiresAtMs,
        sessionRef: crypto.randomUUID(), grantId: crypto.randomUUID() });
      const selected = this.#openedByOwner.get(openOperationId);
      const ceiling = this.config.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY;
      const attempt = { attemptId: receipt.attemptId, leaseExpiresAtMs: receipt.leaseExpiresAtMs,
        boundAtMs: lease.observed.binding.boundAtMs };
      const claim = { captureId, grantId: grant.grantId };
      let currentGrantExpiryMs = expiresAtMs;
      const live = () => !lifetime.aborted && !phase.ended.aborted && this.#lease === lease &&
        this.#openedByOwner.get(openOperationId) === selected && this.config.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY === ceiling &&
        lease.socket.readyState === 1 && this.#deploymentStillCurrent(lease.observed) &&
        this.#withinLeaseWindow(lease.observed, currentGrantExpiryMs) &&
        phase.current()?.profileId === expectedProfile && this.config.MCP_BROWSER_ONLY_SITE_OPEN_ENABLED === "true" &&
        this.config.MCP_BROWSER_ONLY_MCP_READ_ENABLED === "true";
      const check = async (tx: Pick<AccountStorage, "get">, exact: BrowserOnlyViewerFrameGrant) => {
        if (JSON.stringify(exact) !== JSON.stringify(grant) || !live()) return false;
        const approved = await target(tx);
        if (approved?.receipt.selectionRevision !== receipt.selectionRevision) return false;
        currentGrantExpiryMs = Math.min(currentGrantExpiryMs, approved.expiresAtMs);
        return live();
      };
      const response = await this.requestBrowserOnlyViewerFrame(scope, {
        authenticate: async () => await this.storage.transaction(tx => check(tx, grant)) ? grant : null,
        checkGrant: (tx, exact) => check(tx, exact),
      }, undefined, lifetime, {
        phaseRevoked: phase.ended,
        async claimGrant(tx, exact) {
          const row = planBrowserOnlyMcpScreenshotClaim(await tx.get<unknown>(MCP_SCREENSHOT_CLAIMS_KEY), attempt, claim);
          if (!row || !await check(tx, exact)) return false;
          await tx.put(MCP_SCREENSHOT_CLAIMS_KEY, row);
          // Never roll back a durable claim to retry an uncertain capture.
          if (!live()) throw new Error("MCP screenshot claim ended before commit");
          return true;
        },
        async checkClaim(tx) {
          return matchesBrowserOnlyMcpScreenshotClaim(await tx.get<unknown>(MCP_SCREENSHOT_CLAIMS_KEY), attempt, claim) && live();
        },
        consumeFirst: jpeg => live() && emit(jpeg, live) === true,
      });
      return response.status === 204;
    } catch { return false; }
    finally { controller.abort(); phase.close(); }
  }

  /** Private owner-close lane. The public tool must authenticate the exact
   * B operation first. Store intent once; neither timeout nor lost ACK can
   * re-dispatch it, clear its A quarantine marker, or authorize a new lease. */
  async requestBrowserOnlyOwnerClose(openOperationId: string, closeOperationId: string, signal: AbortSignal,
    principal: AuthenticatedEdgePrincipal, verifyClient: BrowserOnlyPinnedClientProof,
    emit: (stillLive: () => boolean, retirement: CloseRetirement) => boolean): Promise<boolean> {
    if (signal.aborted || this.config.MCP_BROWSER_ONLY_SITE_OPEN_ENABLED !== "true" ||
        principal.ownerScope !== "owner" || !principal.userId || !principal.subject ||
        !VIEW_GRANT_ID.test(openOperationId) || !VIEW_GRANT_ID.test(closeOperationId) ||
        openOperationId === closeOperationId) return false;
    const closeConsentPolicy = this.config.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY;
    const reportLive = () => !signal.aborted && this.config.MCP_BROWSER_ONLY_SITE_OPEN_ENABLED === "true" &&
      this.config.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY === closeConsentPolicy;
    const subject = principal.subject;
    const key = openOperationKey(openOperationId);
    const closeKey = closeOperationKey(closeOperationId);
    const readActorCeiling = async (tx: Pick<AccountStorage, "get">, receipt: BrowserOnlyOpenReceipt) => {
      if (receipt.ownerUserId !== principal.userId || !receipt.originSha256 ||
          this.config.MCP_BROWSER_ONLY_SITE_OPEN_ENABLED !== "true") return null;
      const approved = await this.#readObservedSite(tx, receipt, receipt.siteId);
      if (!approved?.mcpClose || approved.policyRevision !== receipt.policyRevision || approved.originSha256 !== receipt.originSha256) return null;
      const actor = await verifyClient(tx, { ...approved, ownerUserId: receipt.ownerUserId });
      return actor?.subject === subject && actor.ownerUserId === receipt.ownerUserId && actor.clientId === approved.clientId
        ? Math.min(actor.expiresAtMs, approved.consentExpiresAtMs) : null;
    };
    const started = await this.#run(async () => {
      if (signal.aborted) return null;
      // A lost caller response can be read back, not performed again. Current
      // owner/client consent must still allow a result to be disclosed.
      const prior = await this.storage.transaction<{ cap: number; retirement: CloseRetirement } | false | null>(async tx => {
        const row = await tx.get<BrowserOnlyCloseRow>(key);
        if (row?.state !== "closed") return null;
        if (row.close?.closeOperationId !== closeOperationId || row.receipt?.operationId !== openOperationId ||
            row.subject !== subject || await tx.get(closeKey) !== openOperationId ||
            await tx.get(nativeTabMarkerKey(row.receipt.tabId)) === undefined) return false;
        if ("expectedRetirement" in row.close) {
          const group = readVm2MemberGroup(await tx.get<unknown>(openLeaseKey(row.receipt.attemptId)));
          if (!group || group.scope !== groupScope(row.receipt) ||
              !group.members.some(member => member.operationId === openOperationId && member.state === "closed")) return false;
        }
        const cap = await readActorCeiling(tx, row.receipt);
        return cap === null ? false : { cap, retirement: closeRetirement(row.close) };
      });
      if (prior !== null) {
        if (prior === false) return null;
        const stillLive = () => reportLive() && Date.now() < prior.cap;
        return { replay: true as const, published: stillLive() && emit(stillLive, prior.retirement) === true };
      }
      const lease = this.#lease;
      const selected = this.#openedByOwner.get(openOperationId);
      if (!lease || selected?.lease !== lease || this.#pendingClose || this.#pendingOpen) return null;
      const v2 = this.#scopeReady?.lease === lease && this.#scopeReady.siteLifecycleVersion === 2;
      const live = (deadline?: number) => this.#lease === lease && lease.socket.readyState === 1 &&
        this.#deploymentStillCurrent(lease.observed) && this.#withinLeaseWindow(lease.observed, deadline);
      let reserved: BrowserOnlyCloseRow | undefined;
      const claimed = await this.#current(lease.observed, async tx => {
        if (signal.aborted || !live() || this.#openedByOwner.get(openOperationId) !== selected) return false;
        const receipt = await this.readBrowserOnlyOpenedSite(tx, openOperationId);
        if (!receipt?.originSha256 || JSON.stringify(receipt) !== JSON.stringify(selected.receipt) ||
            await tx.get(closeKey) !== undefined || await tx.get(nativeTabMarkerKey(receipt.tabId)) === undefined) return false;
        const actorCeiling = await readActorCeiling(tx, receipt);
        if (actorCeiling === null || signal.aborted || !live()) return false;
        const now = Date.now();
        const deadlineAtMs = Math.min(now + browserOnlyCloseBudgetMs, receipt.leaseExpiresAtMs, actorCeiling);
        const { expiresAtMs: _openDeadline, originSha256, ...binding } = receipt;
        const attemptKey = openLeaseKey(receipt.attemptId);
        const priorAttempt = await tx.get<unknown>(attemptKey);
        const group = v2 ? moveVm2Member(priorAttempt, groupScope(receipt), openOperationId, "closing") : null;
        if (v2 ? !group : priorAttempt !== openOperationId) return false;
        const neighbors = group?.members.filter(member => member.state === "opened") ?? [];
        if (neighbors.length !== this.#openedByOwner.size - 1 ||
            neighbors.some(neighbor => this.#openedByOwner.get(neighbor.operationId)?.lease !== lease)) return false;
        const exact = { closeOperationId, deadlineAtMs, binding: Object.freeze({ ...binding, originSha256 }) };
        const expectedRetirement: CloseRetirement = neighbors.length ? "member-retired" : "browser-slot-off";
        const command: ExactCloseCommand = Object.freeze(v2 ? { ...exact, expectedRetirement } : exact);
        if (!encodeClose(command, now) || !live(deadlineAtMs)) return false;
        reserved = Object.freeze({ state: "closing", receipt, close: command, subject });
        if (group) await tx.put(attemptKey, group);
        await tx.put(key, reserved);
        await tx.put(closeKey, openOperationId);
        if (signal.aborted || !live(deadlineAtMs)) throw new Error("Dedicated close claim ended before decision");
        return true;
      });
      if (!claimed || !reserved || signal.aborted || !live(reserved.close.deadlineAtMs)) {
        if (reserved) this.#retire(lease);
        return null;
      }
      const row = reserved;
      const deferred = Promise.withResolvers<boolean>();
      const pending: PendingBrowserOnlyClose = { lease, command: row.close, complete: deferred.resolve };
      this.#pendingClose = pending;
      const retirement = closeRetirement(row.close);
      const memberOnly = retirement === "member-retired";
      this.#openedByOwner.delete(openOperationId);
      if (this.#viewerSelectedMember === selected) this.#viewerSelectedMember = undefined;
      if (!memberOnly) {
        this.#scopeReady = undefined;
        this.#openedByOwner.clear();
        if (this.#pendingTabs?.lease === lease) this.#completeTabs(this.#pendingTabs, unavailableBrowserOnlyTabs);
      }
      this.#desktop.retire(lease.socket, memberOnly ? row.receipt.tabId : undefined);
      if (this.#pendingViewerFrame?.lease === lease &&
          (!memberOnly || this.#pendingViewerFrame.tabId === row.receipt.tabId)) this.#pendingViewerFrame.stop();
      if (this.#viewerPhase?.lease === lease && (!memberOnly || this.#viewerPhase.operationId === openOperationId)) {
        this.#viewerPhase.stop.abort();
        this.#viewerPhase = undefined;
      }
      try {
        const wire = encodeClose(row.close);
        if (!wire || !live(row.close.deadlineAtMs)) pending.complete(false);
        else lease.socket.send(wire);
      } catch { pending.complete(false); }
      return { replay: false as const, pending, row, live, retirement, result: deferred.promise };
    }).catch(() => null);
    if (!started) return false;
    if (started.replay) return started.published;
    const { pending, row, live, retirement } = started;
    let settled = false;
    const timer = setTimeout(() => pending.complete(false), Math.max(0, row.close.deadlineAtMs - Date.now()));
    try {
      // After dispatch, transport loss or an HTTP abort does not roll back the
      // close intent. A complete authenticated ACK may settle it only once.
      if (!await started.result) return false;
      return await this.#run(async () => {
        if (this.#pendingClose !== pending || !live()) return false;
        // A matched ACK arrived inside its deadline. Record factual cleanup
        // even if OAuth revocation or the close deadline wins during commit.
        const written = await this.#current(pending.lease.observed, async tx => {
          const current = await tx.get<BrowserOnlyCloseRow>(key);
          if (JSON.stringify(current) !== JSON.stringify(row) || !live() ||
              await tx.get(closeKey) !== openOperationId ||
              await tx.get(nativeTabMarkerKey(row.receipt.tabId)) === undefined || !live()) return false;
          const attemptKey = openLeaseKey(row.close.binding.attemptId);
          const priorAttempt = await tx.get<unknown>(attemptKey);
          const group = "expectedRetirement" in row.close
            ? moveVm2Member(priorAttempt, groupScope(row.receipt), openOperationId, "closed") : null;
          if ("expectedRetirement" in row.close ? !group : priorAttempt !== openOperationId) return false;
          if (group) {
            const neighbors = group.members.filter(member => member.state === "opened");
            if (neighbors.length !== (retirement === "member-retired" ? 1 : 0) ||
                neighbors.some(member => this.#openedByOwner.get(member.operationId)?.lease !== pending.lease)) return false;
            await tx.put(attemptKey, group);
          }
          if (!live()) throw new Error("Dedicated close binding ended before commit");
          await tx.put(key, { ...row, state: "closed" });
          return true;
        });
        settled = written;
        if (!settled || !reportLive()) return false;
        const currentConsent = await this.storage.transaction(tx => readActorCeiling(tx, row.receipt));
        const cap = currentConsent === null ? row.close.deadlineAtMs : Math.min(currentConsent, row.close.deadlineAtMs);
        const stillLive = () => currentConsent !== null && Date.now() < cap && reportLive() &&
          this.#pendingClose === pending && live(cap);
        return stillLive() && emit(stillLive, retirement) === true;
      });
    } catch { return false; }
    finally {
      clearTimeout(timer);
      await this.#run(async () => {
        if (this.#pendingClose === pending) {
          this.#pendingClose = undefined;
          if (!settled || retirement === "browser-slot-off") this.#retire(pending.lease);
        }
      });
    }
  }

  /** Local relay/signer only. No public owner assertion can mint host authority.
   * For the relay pass its existing claim transaction; no nested tx or callout. */
  async authorizeVm2LaunchClaim(intent: Vm2AnyLaunchIntent|Vm2RecoveryLaunchIntent, intentSha256: string,
    existingTx?: Pick<AccountStorage, "get">): Promise<boolean> {
    if (intent.version !== 1) {
      const native = this.transport.nativeProvider;
      if (!native || this.#lease) return false;
      const check = async (tx: Pick<AccountStorage, "get">) => !this.#lease &&
        await (intent.version===3?readVm2RecoveryLaunchReservedInTransaction(tx,intent.operationId,intentSha256,{
          readAuthority:(readTx,reserved)=>native.readLaunchAuthority(readTx,reserved)}):
          readVm2NativeLaunchReservedInTransaction(tx, intent.operationId, intentSha256, {
          readAuthority: (readTx, reserved) => native.readLaunchAuthority(readTx, reserved),
        })) !== null && await native.confirmLaunchReservation(tx, intent, intentSha256) === true && !this.#lease;
      try { return existingTx ? await check(existingTx) : await this.#run(() => this.storage.transaction(check)); }
      catch { return false; }
    }
    const request = this.#launchRequest;
    const live = () => request !== undefined && this.#launchRequest === request &&
      !request.signal.aborted && Date.now() < request.prepared.intent.expiresAtMs && !this.#lease;
    if (!request || !live() || request.prepared.intentSha256 !== intentSha256 ||
        request.prepared.intent.operationId !== intent.operationId) return false;
    try {
      const verify = async (tx: Pick<AccountStorage, "get">) => live() &&
        await readVm2LaunchReservedInTransaction(tx, intent.operationId, intentSha256,
          { readAuthority: request.checkAuthority }) !== null && await request.checkOff(tx, request.prepared.intent) && live();
      return existingTx ? await verify(existingTx) : await this.#run(() => this.storage.transaction(verify));
    } catch { return false; }
  }

  async #readHostLaunchOwner(tx: Pick<AccountStorage, "get">, siteId: string, signal: AbortSignal,
    principal: AuthenticatedEdgePrincipal, verifyClient: BrowserOnlyPinnedClientProof,
    port: BrowserOnlyHostLaunchPort): Promise<Vm2LaunchAuthority | null> {
    const protectedPolicy = this.#readPolicy(), ingress = protectedPolicy?.deploymentIngress;
    const dedicated = readVm2LaunchAuthority(port.policy());
    const b = dedicated?.binding;
    if (signal.aborted || !protectedPolicy || !ingress?.stillConfigured() || !dedicated || !b ||
        this.transport.hostLaunch !== port || principal.ownerScope !== "owner" || principal.userId !== b.ownerUserId ||
        b.ownerUserId !== protectedPolicy.slot.ownerUserId || b.registrationId !== protectedPolicy.slot.registrationId ||
        b.runtimeId !== protectedPolicy.slot.runtimeId || b.slotRevision !== protectedPolicy.slot.revision ||
        b.siteId !== siteId || b.keyFingerprint !== ingress.keyFingerprint || b.profileId !== port.profileId() ||
        Date.now() < dedicated.notBeforeMs || Date.now() >= dedicated.expiresAtMs) return null;
    const selected = await this.#readObservedSite(tx, b, siteId);
    if (!selected || selected.clientId !== b.mcpClientId || selected.policyRevision !== b.sitePolicyRevision ||
        selected.originSha256 !== b.originSha256) return null;
    const actor = await verifyClient(tx, { ...selected, ownerUserId: b.ownerUserId });
    const expiresAtMs = Math.min(dedicated.expiresAtMs, Date.parse(protectedPolicy.expiresAt),
      selected.consentExpiresAtMs, actor?.expiresAtMs ?? 0);
    const current = readVm2LaunchAuthority(port.policy());
    if (!actor || actor.ownerUserId !== b.ownerUserId || actor.clientId !== b.mcpClientId ||
        actor.subject !== principal.subject || signal.aborted || !ingress.stillConfigured() ||
        !Number.isSafeInteger(expiresAtMs) || Date.now() >= expiresAtMs || !current ||
        current.policyRevision !== dedicated.policyRevision || current.notBeforeMs !== dedicated.notBeforeMs ||
        current.expiresAtMs !== dedicated.expiresAtMs || !sameVm2LaunchBinding(b, current.binding)) return null;
    return { ...dedicated, expiresAtMs };
  }

  async #launchOwnerPeer(operationId: string, siteId: string, signal: AbortSignal,
    principal: AuthenticatedEdgePrincipal, verifyClient: BrowserOnlyPinnedClientProof): Promise<BrowserOnlyScopeReady | null> {
    const port = this.transport.hostLaunch;
    if (!port || this.#lease || this.#launchRequest || signal.aborted || !VIEW_GRANT_ID.test(operationId) ||
        !SITE_ID.test(siteId)) return null;
    const readAuth = (tx: Pick<AccountStorage, "get">) =>
      this.#readHostLaunchOwner(tx, siteId, signal, principal, verifyClient, port);
    let ours: BrowserOnlyLaunchRequest | undefined;
    let priorProof: BrowserOnlyLaunchProofCursor | undefined;
    let submissionStarted = false;
    const scopeFor = (intent: Vm2LaunchIntent) => {
      const scope = this.#scopeReady, lease = this.#lease, prior = priorProof;
      const next = lease?.observed.binding;
      return scope && lease && scope.lease === lease && scope.siteLifecycleVersion === 2 &&
        lease.socket.readyState === 1 && next && prior && this.#withinLeaseWindow(lease.observed) &&
        next.ownerUserId === intent.binding.ownerUserId && next.registrationId === intent.binding.registrationId &&
        next.runtimeId === intent.binding.runtimeId && next.slotRevision === intent.binding.slotRevision &&
        next.keyFingerprint === intent.binding.keyFingerprint && next.connectionGeneration === intent.priorGeneration + 1 &&
        next.issuedAtMs >= intent.issuedAtMs && next.browserEpoch !== prior.browserEpoch &&
        next.attemptId !== prior.attemptId ? scope : null;
    };
    try {
      return await launchVm2AndOpenOnce<BrowserOnlyScopeReady, BrowserOnlyScopeReady>(signal, {
        reserve: async () => {
          if (!this.#readPolicy()?.deploymentIngress) return { kind: "denied" };
          const readInitial = () => this.#run(() => this.storage.transaction(async tx => {
            const deployment = this.#readPolicy();
            if (this.#lease || this.#launchRequest || signal.aborted || !deployment) return null;
            const authority = await readAuth(tx), proof = await readBrowserOnlyLaunchProofCursor(tx, deployment);
            const cursor = await readVm2LaunchSlotCursorInTransaction(tx);
            if (!authority || !proof) return null;
            if (proof.connectionGeneration === 0 && cursor.kind === "empty") {
              return { authority, proof, selector: null, needsOffReceipt: false } as const;
            }
            if (proof.connectionGeneration === 0 || cursor.kind !== "observed" ||
                (cursor.state.phase !== "peer-ready" && cursor.state.phase !== "slot-off")) return null;
            return { authority, proof, selector: { operationId: cursor.state.operationId,
              intentSha256: cursor.state.intentSha256, connectionGeneration: proof.connectionGeneration },
              needsOffReceipt: cursor.state.phase === "peer-ready" } as const;
          }));
          const observed = await readInitial();
          if (!observed || signal.aborted) return { kind: "denied" };
          let initial = observed;
          const cooldown = observed.proof.challengeExpiresAtMs;
          if (Date.now() < cooldown) {
            // Wait on this request without a lane lock, a broker job or an intent.
            // Never extend the real proof cooldown or an existing owner grant.
            if (cooldown >= observed.authority.expiresAtMs ||
                !await awaitVm2LaunchCooldown(cooldown, signal)) return { kind: "denied" };
            const current = await readInitial();
            if (!current || signal.aborted || Date.now() < cooldown ||
                JSON.stringify(current.proof) !== JSON.stringify(observed.proof) ||
                JSON.stringify(current.selector) !== JSON.stringify(observed.selector) ||
                current.authority.policyRevision !== observed.authority.policyRevision ||
                !sameVm2LaunchBinding(current.authority.binding, observed.authority.binding)) return { kind: "denied" };
            initial = current;
          }
          const off = await port.inspectOff(initial.selector, signal);
          const offIsFresh = () => matchesVm2HostOff(initial.authority.binding, initial.authority.policyRevision, initial.selector, off);
          if (!offIsFresh() || signal.aborted) return { kind: "denied" };
          const verifyPrior = async (tx: Pick<AccountStorage, "get">) => {
            const current = this.#readPolicy();
            const proof = current && await readBrowserOnlyLaunchProofCursor(tx, current);
            return !this.#lease && !signal.aborted && proof !== null && JSON.stringify(proof) === JSON.stringify(initial.proof) &&
              Date.now() >= initial.proof.challengeExpiresAtMs && offIsFresh();
          };
          return this.#run(async () => {
            if (this.#lease || this.#launchRequest || signal.aborted) return { kind: "denied" };
            if (initial.needsOffReceipt && initial.selector &&
                matchesVm2HostOff(initial.authority.binding, initial.authority.policyRevision, initial.selector, off)) {
              const recorded = await recordVm2LaunchReceipt(this.storage, {
                version: 1, kind: "slot-off", ...initial.selector, observedAtMs: off.observedAtMs,
                attemptId: initial.proof.attemptId, browserEpoch: initial.proof.browserEpoch,
                challengeExpiresAtMs: initial.proof.challengeExpiresAtMs,
              }, { readAuthority: readAuth, verifyReceipt: verifyPrior });
              if ((recorded.kind !== "recorded" && recorded.kind !== "observed") ||
                  recorded.state.phase !== "slot-off") return { kind: "denied" };
            }
            const now = Date.now();
            const intent: Vm2LaunchIntent = { version: 1, operationId,
              kind: initial.proof.connectionGeneration === 0 ? "start" : "relaunch",
              policyRevision: initial.authority.policyRevision, binding: initial.authority.binding,
              priorGeneration: initial.proof.connectionGeneration, priorChallengeExpiresAtMs: initial.proof.challengeExpiresAtMs,
              issuedAtMs: now, expiresAtMs: Math.min(initial.authority.expiresAtMs, now + 60_000),
            };
            const prepared = await reserveVm2Launch(this.storage, intent,
              { readAuthority: readAuth, verifyPriorOff: verifyPrior });
            if (prepared.kind !== "reserved") return prepared;
            priorProof = initial.proof;
            ours = { prepared, signal, checkAuthority: readAuth, checkOff: verifyPrior };
            this.#launchRequest = ours;
            return prepared;
          });
        },
        dispatchOnce: async (prepared, bounded) => {
          const signature = await port.sign(prepared, bounded);
          if (!signature || bounded.aborted ||
              !await this.authorizeVm2LaunchClaim(prepared.intent, prepared.intentSha256) ||
              bounded.aborted || Date.now() >= prepared.intent.expiresAtMs) return null;
          submissionStarted = true;
          return port.submit(prepared.intent, signature, bounded);
        },
        recordHostClaim: (prepared, raw, bounded) => this.#run(async () => {
          if (bounded.aborted || this.#launchRequest !== ours) return false;
          const result = await recordVm2LaunchReceipt(this.storage, raw, { readAuthority: readAuth,
            verifyReceipt: async (_tx, intent, receipt) => !bounded.aborted && this.#launchRequest === ours &&
              intent.operationId === prepared.intent.operationId && receipt.kind === "host-claimed" &&
              receipt.intentSha256 === prepared.intentSha256 });
          return (result.kind === "recorded" || result.kind === "observed") && result.state.phase === "host-claimed";
        }),
        waitForPeer: (prepared, bounded) => new Promise(resolve => {
          const finish = (peer: BrowserOnlyScopeReady | null) => {
            if (this.#launchWake === wake) this.#launchWake = undefined;
            bounded.removeEventListener("abort", abort);
            resolve(peer);
          };
          const abort = () => finish(null);
          const wake = () => {
            if (bounded.aborted || this.#launchRequest !== ours) return finish(null);
            const peer = scopeFor(prepared.intent);
            if (peer) finish(peer);
          };
          this.#launchWake = wake;
          bounded.addEventListener("abort", abort, { once: true });
          wake();
        }),
        recordPeerReady: (prepared, scope, bounded) => this.#run(async () => {
          const live = () => !bounded.aborted && this.#launchRequest === ours && scopeFor(prepared.intent) === scope;
          if (!live()) return false;
          const b = scope.lease.observed.binding;
          const result = await recordVm2LaunchReceipt(this.storage, {
            version: 1, kind: "peer-ready", operationId: prepared.intent.operationId,
            intentSha256: prepared.intentSha256, observedAtMs: Date.now(), attemptId: b.attemptId,
            browserEpoch: b.browserEpoch, connectionGeneration: b.connectionGeneration, leaseExpiresAtMs: b.reservedUntilMs,
          }, { readAuthority: readAuth, verifyReceipt: async (tx, intent, receipt) => live() &&
              intent.operationId === prepared.intent.operationId && receipt.kind === "peer-ready" &&
              await this.#matchesAuthority(tx, scope.lease.observed) && live() });
          if ((result.kind !== "recorded" && result.kind !== "observed") ||
              result.state.phase !== "peer-ready" || !live()) return false;
          this.#launchedPeer = { scope, intent: prepared.intent };
          return true;
        }),
        openOnPeer: async (peer, bounded) => !bounded.aborted && this.#scopeReady === peer &&
          this.#lease === peer.lease ? peer : null,
        cancelNeverSubmitted: ({ intent, intentSha256 }) => this.#run(async () =>
          !submissionStarted && this.#launchRequest === ours &&
          cancelVm2LaunchBeforeDispatch(this.storage, intent.operationId, intentSha256,
            async (_tx, reserved) => !submissionStarted && this.#launchRequest === ours &&
              reserved.operationId === intent.operationId)),
        markUnconfirmed: ({ intent, intentSha256 }) =>
          this.#run(() => markVm2LaunchUnconfirmed(this.storage, intent.operationId, intentSha256)),
      });
    } finally {
      if (ours && this.#launchRequest === ours) {
        this.#launchRequest = undefined;
        this.#launchWake?.();
      }
    }
  }

  /** Official opener: request identity, observed policy and local task are
   * independently proved and checked at the same lease transaction. */
  async requestBrowserOnlyOwnerOpen(operationId: string, siteId: string, signal: AbortSignal,
    principal: AuthenticatedEdgePrincipal, verifyClient: BrowserOnlyPinnedClientProof,
    allowColdLaunch = false): Promise<BrowserOnlyOpenResult | null> {
    if (this.config.MCP_BROWSER_ONLY_SITE_OPEN_ENABLED !== "true" || signal.aborted ||
        principal.ownerScope !== "owner") return null;
    // Never retry an attempted open or fall through to A. A fresh cold request
    // only proceeds after its dedicated host claim and a proved new B peer.
    // The automatic cold start requires its own opt-in, cancelable SSE wire.
    const scope = this.#lease ? this.#scopeReady : allowColdLaunch
      ? await this.#launchOwnerPeer(operationId, siteId, signal, principal, verifyClient) : null;
    if (!scope || this.#lease !== scope.lease || this.#scopeReady !== scope ||
        scope.ownerUserId !== principal.userId) return null;
    const lease = scope.lease;
    if (this.transport.hostLaunch && this.#launchedPeer?.scope !== scope) return null;
    return this.requestBrowserOnlyOpen(operationId, siteId, signal, {
      principal, useObservedSitePolicy: true, fixedNativeLease: lease,
      readAuthorization: async (tx, site) => {
        const broker = this.transport.hostLaunch;
        const launched = this.#launchedPeer;
        if (broker) {
          if (!launched || launched.scope !== scope) return null;
          const grant = await this.#readHostLaunchOwner(tx, site, signal, principal, verifyClient, broker);
          if (!grant || grant.policyRevision !== launched.intent.policyRevision ||
              !sameVm2LaunchBinding(launched.intent.binding, grant.binding)) return null;
        }
        const selected = await this.#readObservedSite(tx, lease.observed.binding, site);
        if (!selected || signal.aborted || this.#lease !== lease || this.#scopeReady !== scope) return null;
        const actor = await verifyClient(tx, { ...selected, ownerUserId: scope.ownerUserId });
        if (!actor || actor.ownerUserId !== scope.ownerUserId || actor.clientId !== selected.clientId ||
            actor.subject !== principal.subject || Date.now() >= actor.expiresAtMs || signal.aborted ||
            this.#lease !== lease || this.#scopeReady !== scope) return null;
        return { ownerUserId: scope.ownerUserId, subject: actor.subject, sessionId: scope.sessionId,
          taskId: scope.taskId, policyRevision: selected.policyRevision, originSha256: selected.originSha256,
          expiresAtMs: Math.min(actor.expiresAtMs, selected.consentExpiresAtMs) };
      },
    });
  }

  /** Publication for an opt-in live MCP response. The exact owner proof and
   * current receipt must still hold when downstream asks for the last event. */
  async emitBrowserOnlyOwnerOpen(receipt: BrowserOnlyOpenReceipt, signal: AbortSignal,
    principal: AuthenticatedEdgePrincipal, verifyClient: BrowserOnlyPinnedClientProof,
    emit: (stillLive: () => boolean) => boolean): Promise<boolean> {
    const lease = this.#lease, member = this.#openedByOwner.get(receipt.operationId);
    if (!lease || member?.lease !== lease || member.receipt !== receipt ||
        principal.ownerScope !== "owner" || principal.userId !== receipt.ownerUserId) return false;
    return this.#run(async () => {
      const live = () => !signal.aborted && this.#lease === lease && lease.socket.readyState === 1 &&
        this.#openedByOwner.get(receipt.operationId) === member && this.#withinLeaseWindow(lease.observed, receipt.expiresAtMs);
      let authenticatedUntil = 0;
      if (!live() || !await this.#current(lease.observed, async tx => {
        if (!live() || !await this.readBrowserOnlyOpenedSite(tx, receipt.operationId)) return false;
        const launch = this.transport.hostLaunch, launched = this.#launchedPeer;
        if (launch) {
          const accepted = launched?.scope === this.#scopeReady &&
            await this.#readHostLaunchOwner(tx, receipt.siteId, signal, principal, verifyClient, launch);
          if (!accepted || !launched || accepted.policyRevision !== launched.intent.policyRevision ||
              !sameVm2LaunchBinding(launched.intent.binding, accepted.binding)) return false;
        }
        const approved = await this.#readObservedSite(tx, lease.observed.binding, receipt.siteId);
        if (!approved || approved.policyRevision !== receipt.policyRevision ||
            approved.originSha256 !== receipt.originSha256) return false;
        const actor = await verifyClient(tx, { ...approved, ownerUserId: receipt.ownerUserId });
        if (!actor || actor.ownerUserId !== receipt.ownerUserId || actor.clientId !== approved.clientId ||
            actor.subject !== principal.subject) return false;
        authenticatedUntil = Math.min(actor.expiresAtMs, approved.consentExpiresAtMs);
        return Number.isSafeInteger(authenticatedUntil) && Date.now() < authenticatedUntil && live();
      })) return false;
      const canPublish = () => Date.now() < authenticatedUntil && live();
      // Never enqueue in a retryable storage transaction or after a second await.
      return canPublish() && emit(canPublish);
    });
  }

  /** V1 admits a single operation. Negotiated v2 has one bounded same-site
   * group and a durable one-transition CAS; an uncertain claim is never retried. */
  async requestBrowserOnlyOpen(operationId: string, siteId: string, signal: AbortSignal,
    ports?: BrowserOnlyOpenPorts): Promise<BrowserOnlyOpenResult | null> {
    const lease = this.#lease;
    if (!ports || !lease || (ports.fixedNativeLease && ports.fixedNativeLease !== lease) ||
        signal.aborted || operationId.length !== 36 || !VIEW_GRANT_ID.test(operationId) ||
        !SITE_ID.test(siteId)) return null;

    const b = lease.observed.binding;
    const { principal } = ports;
    if (principal.ownerScope !== "owner" || principal.userId !== b.ownerUserId || !principal.subject) return null;
    const subject = principal.subject;
    const useObserved = ports.useObservedSitePolicy === true;
    const scope = this.#scopeReady;
    const v2 = scope?.lease === lease && scope.siteLifecycleVersion === 2;
    if (v2 && !useObserved) return null;
    const policyNow = async (tx: Pick<AccountStorage, "get">) => useObserved
      ? this.#readObservedSite(tx, b, siteId)
      : (await readBrowserOnlySitePolicyRevision(tx, b, siteId).then(policyRevision =>
        policyRevision === null ? null : { policyRevision, originSha256: undefined }));
    const deadline = Math.min(b.reservedUntilMs, Date.now() + OPEN_MAX_MS);
    let authorityDeadline = deadline;
    const attemptKey = openLeaseKey(b.attemptId);
    const operationKey = openOperationKey(operationId);
    const lifecycle = new AbortController();
    const combined = AbortSignal.any([signal, lifecycle.signal]);
    const live = () => !combined.aborted && this.#lease === lease && lease.socket.readyState === 1 &&
      (!v2 || this.#scopeReady === scope) && this.#deploymentStillCurrent(lease.observed) &&
      this.#withinLeaseWindow(lease.observed, authorityDeadline);
    const started = await this.#run(async () => {
      if (this.#pendingOpen || this.#pendingClose || !live()) return null;
      let authorized: BrowserOnlyOpenCommand | undefined;
      const accepted = await this.#current(lease.observed, async tx => {
        if (!live() || await tx.get(operationKey) !== undefined) return false;
        const priorAttempt = await tx.get<unknown>(attemptKey);
        if (!v2 && priorAttempt !== undefined) return false;
        const policy = await policyNow(tx);
        if (!policy || !live()) return false;
        const a = await ports.readAuthorization(tx, siteId);
        if (!a || a.subject !== subject || a.ownerUserId !== b.ownerUserId ||
            a.sessionId.length !== 36 || !VIEW_GRANT_ID.test(a.sessionId) ||
            a.taskId.length !== 41 || !a.taskId.startsWith("task-") || !VIEW_GRANT_ID.test(a.taskId.slice(5)) ||
            a.policyRevision !== policy.policyRevision || a.originSha256 !== policy.originSha256 || !live()) return false;
        if (useObserved && (!a.expiresAtMs || !Number.isSafeInteger(a.expiresAtMs))) return false;
        authorityDeadline = Math.min(deadline, a.expiresAtMs ?? deadline);
        if (!live() || v2 && (!a.originSha256 || a.sessionId !== scope?.sessionId || a.taskId !== scope?.taskId)) return false;
        const candidate = Object.freeze({ ownerUserId: a.ownerUserId, sessionId: a.sessionId, taskId: a.taskId,
          policyRevision: a.policyRevision, operationId, siteId, registrationId: b.registrationId,
          runtimeId: b.runtimeId, browserEpoch: b.browserEpoch, slotRevision: b.slotRevision,
          connectionGeneration: b.connectionGeneration, attemptId: b.attemptId,
          expiresAtMs: authorityDeadline, leaseExpiresAtMs: b.reservedUntilMs,
          ...(policy.originSha256 ? { originSha256: policy.originSha256 } : {}),
        });
        const group = v2 ? reserveVm2Member(priorAttempt, groupScope(candidate), operationId) : null;
        if (v2 && (!group || group.members.length > 1 && !group.members.some(member => member.state === "opened" &&
            this.#openedByOwner.get(member.operationId)?.lease === lease))) return false;
        authorized = candidate;
        await tx.put(operationKey, { state: "reserved", command: authorized });
        await tx.put(attemptKey, group ?? operationId);
        if (!live()) throw new Error("B site opening no longer current");
        return true;
      });
      if (!accepted || !authorized || !live()) {
        if (v2 && authorized) this.#retire(lease);
        return null;
      }
      const command = authorized;
      const native = ports.dispatch === undefined ? Promise.withResolvers<BrowserOnlyOpenReply | null>() : undefined;
      const pending: PendingBrowserOnlyOpen = {
        lease, operationId, signal: combined, stop: () => lifecycle.abort(),
        ...(native ? { resolveNative: native.resolve } : {}),
        async check(tx) {
          const policy = await policyNow(tx);
          if (!policy || policy.policyRevision !== command.policyRevision || policy.originSha256 !== command.originSha256) return false;
          const a = await ports.readAuthorization(tx, siteId);
          return a?.subject === subject && a.ownerUserId === command.ownerUserId && a.sessionId === command.sessionId &&
            a.taskId === command.taskId && a.policyRevision === command.policyRevision && a.originSha256 === command.originSha256 &&
            (!useObserved || (a.expiresAtMs !== undefined && Date.now() < a.expiresAtMs));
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

    const timer = setTimeout(() => lifecycle.abort(), Math.max(0, authorityDeadline - Date.now()));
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
        let initialViewerMember = false;
        const finalized = await this.#current(lease.observed, async tx => {
          initialViewerMember = false;
          if (!live() || v2 && await tx.get(nativeTabMarkerKey(receipt.tabId)) !== undefined) return false;
          const priorAttempt = await tx.get<unknown>(attemptKey);
          const group = v2 ? moveVm2Member(priorAttempt, groupScope(receipt), operationId, "opened") : null;
          if (v2 ? !group : priorAttempt !== operationId) return false;
          const prior = await tx.get<{ state: string; command: BrowserOnlyOpenCommand }>(operationKey);
          if (prior?.state !== "reserved" || JSON.stringify(prior.command) !== JSON.stringify(started.command)) return false;
          if (!await started.pending.check(tx) || !live()) return false;
          if (group) await tx.put(attemptKey, group);
          await tx.put(operationKey, { state: "opened", command: started.command, receipt });
          await tx.put(nativeTabMarkerKey(receipt.tabId), true);
          if (!live()) throw new Error("B site opening no longer current");
          initialViewerMember = v2 && group?.members.length === 1;
          return true;
        });
        succeeded = finalized && live();
        if (succeeded && useObserved) {
          const member = Object.freeze({ lease, receipt });
          this.#openedByOwner.set(operationId, member);
          if (initialViewerMember) this.#viewerSelectedMember = member;
        }
        return succeeded ? Object.freeze({ receipt, tab: result.tab }) : null;
      });
    } finally {
      if (!succeeded && v2) {
        await this.#run(async () => { if (this.#lease === lease) this.#retire(lease); });
      } else if (!succeeded) {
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

  #selectOpenedMember(tabRef?: string, allowInternalNative = false): OpenedMember | undefined {
    if (tabRef === undefined) return this.#openedByOwner.size === 1 ? this.#openedByOwner.values().next().value : undefined;
    const operationId = browserVm2OpenOperationOf(tabRef);
    if (operationId) return this.#openedByOwner.get(operationId);
    return allowInternalNative ? [...this.#openedByOwner.values()].find(member => member.receipt.tabId === tabRef) : undefined;
  }

  /** The exact member receipt is not Viewer, read, or desktop authority.
   * Without a selector, callers may observe only a provably sole member. */
  async readBrowserOnlyOpenedSite(tx: Pick<AccountStorage, "get">,
    requestedOperationId?: string): Promise<BrowserOnlyOpenReceipt | null> {
    const lease = this.#lease;
    if (!lease || lease.socket.readyState !== 1 || !this.#withinLeaseWindow(lease.observed)) return null;
    const b = lease.observed.binding;
    if (!await this.#matchesAuthority(tx, lease.observed)) return null;
    const attempt = await tx.get<unknown>(openLeaseKey(b.attemptId));
    const scope = this.#scopeReady;
    const v2 = scope?.lease === lease && scope.siteLifecycleVersion === 2;
    const group = v2 ? readVm2MemberGroup(attempt) : null;
    const opened = group?.members.filter(member => member.state === "opened") ?? [];
    const operationId = v2
      ? (requestedOperationId ?? (opened.length === 1 ? opened[0]?.operationId : undefined))
      : (typeof attempt === "string" ? attempt : undefined);
    if (!operationId || !VIEW_GRANT_ID.test(operationId) || requestedOperationId && operationId !== requestedOperationId ||
        v2 && !opened.some(member => member.operationId === operationId)) return null;
    const row = await tx.get<{ state: string; receipt: BrowserOnlyOpenReceipt }>(openOperationKey(operationId));
    const receipt = row?.state === "opened" ? row.receipt : undefined;
    const member = this.#openedByOwner.get(operationId);
    if (!receipt || receipt.operationId !== operationId || receipt.attemptId !== b.attemptId ||
        receipt.ownerUserId !== b.ownerUserId || receipt.registrationId !== b.registrationId ||
        receipt.runtimeId !== b.runtimeId || receipt.browserEpoch !== b.browserEpoch ||
        receipt.connectionGeneration !== b.connectionGeneration || receipt.slotRevision !== b.slotRevision ||
        receipt.leaseExpiresAtMs !== b.reservedUntilMs ||
        v2 && (!group || group.scope !== groupScope(receipt) || receipt.sessionId !== scope?.sessionId ||
          receipt.taskId !== scope?.taskId || member?.lease !== lease ||
          JSON.stringify(member.receipt) !== JSON.stringify(receipt) ||
          await tx.get(nativeTabMarkerKey(receipt.tabId)) !== true) ||
        !await this.#currentOpenedSitePolicy(tx, b, receipt) ||
        this.#lease !== lease || lease.socket.readyState !== 1 ||
        v2 && this.#openedByOwner.get(operationId) !== member ||
        !this.#withinLeaseWindow(lease.observed)) return null;
    return Object.freeze(receipt);
  }

  /** Returns a target only, not input authority. Same independently proved
   * B socket and actually opened Page, never a caller URL or inventory tab. */
  async readBrowserOnlyDesktopTarget(tx: Pick<AccountStorage, "get">,
    scope?: BrowserOnlyViewerFrameScope): Promise<Readonly<{
    receipt: BrowserOnlyOpenReceipt;
    keyFingerprint: string;
    slot: BrowserOnlyInitialEnrollmentPolicy["slot"];
    clientId: string;
    authorityExpiresAtMs: number;
  }> | null> {
    const selected = this.#selectOpenedMember(scope?.tabId, this.#scopeReady?.siteLifecycleVersion !== 2);
    if (this.config.MCP_BROWSER_ONLY_DESKTOP_CONTROL_ENABLED !== "true" || !selected || selected.lease !== this.#lease) {
      return null;
    }
    const receipt = await this.readBrowserOnlyOpenedSite(tx, selected.receipt.operationId);
    // Protected setup with no selector may only use a single live member.
    // External v2 scopes are aliases, never native IDs or another task.
    if (!receipt?.originSha256 || selected.receipt.operationId !== receipt.operationId ||
        selected.receipt.selectionRevision !== receipt.selectionRevision ||
        scope && (receipt.runtimeId !== scope.runtimeId || receipt.browserEpoch !== scope.browserEpoch ||
          receipt.taskId !== scope.taskId || (receipt.tabId !== scope.tabId &&
            browserVm2TabRef(receipt.operationId) !== scope.tabId))) return null;
    const { lease } = selected;
    const { keyFingerprint } = lease.observed.binding;
    const policy = this.#readPolicy();
    if (!policy || !/^[0-9a-f]{64}$/u.test(keyFingerprint) || policy.deploymentIngress?.keyFingerprint !== keyFingerprint) return null;
    const approved = await this.#readObservedSite(tx, lease.observed.binding, receipt.siteId);
    if (!approved || approved.policyRevision !== receipt.policyRevision || approved.originSha256 !== receipt.originSha256 ||
        this.#openedByOwner.get(receipt.operationId) !== selected || this.#lease !== lease || !this.#deploymentStillCurrent(lease.observed) ||
        !this.#withinLeaseWindow(lease.observed) || this.config.MCP_BROWSER_ONLY_DESKTOP_CONTROL_ENABLED !== "true") return null;
    return Object.freeze({ receipt, keyFingerprint, slot: policy.slot, clientId: approved.clientId,
      authorityExpiresAtMs: Date.parse(policy.expiresAt) });
  }

  /** Must be called synchronously inside BrowserOnlyDesktopControl's
   * post-transaction authority fence. The in-process single-use ticket
   * proves fresh desktop PoP/admission; a site/Viewer receipt alone cannot send. */
  sendAuthorizedBrowserOnlyDesktopInput(command: BrowserOnlyDesktopWireRequest, signal: AbortSignal,
    ticket: BrowserOnlyDesktopDispatchTicket): Promise<"applied" | "refused" | null> | null {
    if (!consumeBrowserOnlyDesktopDispatchTicket(ticket, command) || signal.aborted) return null;
    const selected = this.#openedByOwner.get(command.binding.operationId);
    if (!selected) return null;
    const { lease, receipt } = selected;
    const originSha256 = receipt.originSha256;
    const current = () => this.config.MCP_BROWSER_ONLY_DESKTOP_CONTROL_ENABLED === "true" &&
      this.#openedByOwner.get(receipt.operationId) === selected && this.#lease === lease &&
      !signal.aborted && lease.socket.readyState === 1 &&
      this.#withinLeaseWindow(lease.observed, command.expiresAtMs) && this.#deploymentStillCurrent(lease.observed);
    if (!originSha256 || !matchBrowserOnlyDesktopBinding(command.binding, { ...receipt, originSha256 }) || !current()) {
      return null;
    }
    return this.#desktop.dispatch(lease.socket, command, signal, current);
  }

  async #currentOpenedSitePolicy(tx: Pick<AccountStorage, "get">, binding: BrowserOnlySiteAuthorityBinding,
    receipt: BrowserOnlyOpenReceipt): Promise<boolean> {
    if (receipt.originSha256 === undefined) {
      return await readBrowserOnlySitePolicyRevision(tx, binding, receipt.siteId) === receipt.policyRevision;
    }
    const approved = await this.#readObservedSite(tx, binding, receipt.siteId);
    return approved?.policyRevision === receipt.policyRevision && approved.originSha256 === receipt.originSha256;
  }

  /** No Viewer authority here: a current open receipt constrains which
   * Page may be watched. The expected profile comes from protected config. */
  async readBrowserOnlyViewerTarget(tx: Pick<AccountStorage, "get">, scope: BrowserOnlyViewerFrameScope,
    expectedProfile: string): Promise<Readonly<{ watch: BrowserOnlyWatchReceipt; selection: BrowserOnlyViewerSelection }> | null> {
    const lease = this.#lease;
    const operationId = browserVm2OpenOperationOf(scope.tabId);
    if (!lease || !operationId || !/^[A-Za-z0-9_-]{1,128}$/u.test(expectedProfile)) return null;
    const member = this.#openedByOwner.get(operationId);
    if (member?.lease !== lease) return null;
    const receipt = await this.readBrowserOnlyOpenedSite(tx, operationId);
    if (!receipt || this.#lease !== lease || this.#openedByOwner.get(operationId) !== member ||
        member.receipt.selectionRevision !== receipt.selectionRevision ||
        receipt.runtimeId !== scope.runtimeId || receipt.browserEpoch !== scope.browserEpoch ||
        receipt.taskId !== scope.taskId || browserVm2TabRef(receipt.operationId) !== scope.tabId) return null;
    const { ownerUserId, registrationId, runtimeId, browserEpoch, taskId, tabId, slotRevision,
      selectionRevision, connectionGeneration, attemptId, leaseExpiresAtMs, policyRevision } = receipt;
    const keyFingerprint = lease.observed.binding.keyFingerprint;
    if (!/^[0-9a-f]{64}$/u.test(keyFingerprint)) return null;
    return Object.freeze({
      watch: Object.freeze({ ownerUserId, registrationId, runtimeId, browserEpoch, taskId, tabId: scope.tabId, slotRevision,
        policyRevision, keyFingerprint, viewerProfileId: expectedProfile }),
      selection: Object.freeze({ slotId: "auxiliary", ownerUserId, registrationId, runtimeId, browserEpoch, taskId, tabId,
        slotRevision, selectionRevision, connectionGeneration, attemptId, leaseExpiresAtMs }),
    });
  }

  /** Observation only. For v2, a frame needs the exact selected member;
   * a valid watch link to a sibling grants no right to change selection. */
  isBrowserOnlyViewerScopeSelected(scope: BrowserOnlyViewerFrameScope): boolean {
    const lease = this.#lease;
    const ready = this.#scopeReady;
    if (ready?.siteLifecycleVersion !== 2) return true; // The legacy v1 lane remains single-member.
    const selected = this.#viewerSelectedMember;
    const receipt = selected?.receipt;
    return !!lease && ready.lease === lease && selected?.lease === lease && !!receipt &&
      this.#openedByOwner.get(receipt.operationId) === selected &&
      scope.runtimeId === receipt.runtimeId && scope.browserEpoch === receipt.browserEpoch &&
      scope.taskId === receipt.taskId && scope.tabId === receipt.tabId &&
      lease.socket.readyState === 1 && this.#deploymentStillCurrent(lease.observed) &&
      this.#withinLeaseWindow(lease.observed, receipt.leaseExpiresAtMs);
  }

  /** Called synchronously only by the first-party desktop controller after
   * challenge PoP and current policy/owner/device transaction verification,
   * within the shared authority mutation lane. No Viewer call can set it. */
  commitBrowserOnlyViewerSelectionAfterDesktopProof(snapshot: DesktopControlSnapshot): boolean {
    if (this.#scopeReady?.siteLifecycleVersion !== 2) return true;
    const lease = this.#lease;
    const member = this.#openedByOwner.get(snapshot.operationId);
    const receipt = member?.receipt;
    const policy = this.#readPolicy();
    if (!lease || this.#scopeReady.lease !== lease || member?.lease !== lease || !receipt?.originSha256 ||
        this.#pendingClose || this.config.MCP_BROWSER_ONLY_DESKTOP_CONTROL_ENABLED !== "true" ||
        this.config.MCP_BROWSER_ONLY_SITE_OPEN_ENABLED !== "true" ||
        lease.socket.readyState !== 1 || !this.#deploymentStillCurrent(lease.observed) ||
        !this.#withinLeaseWindow(lease.observed, Math.min(snapshot.expiresAtMs, receipt.leaseExpiresAtMs)) ||
        !policy || policy.slot.origin !== snapshot.origin ||
        policy.deploymentIngress?.keyFingerprint !== snapshot.serverKeyFingerprint ||
        !matchBrowserOnlyDesktopBinding({ ...snapshot, policyRevision: snapshot.sitePolicyRevision },
          { ...receipt, originSha256: receipt.originSha256 })) return false;
    if (this.#viewerSelectedMember === member) return true;
    this.#viewerSelectedMember = member;
    // Retire only the old visual grant. The sibling Page and its rules stay live.
    const phase = this.#viewerPhase;
    if (phase?.lease === lease && phase.operationId !== receipt.operationId) {
      this.#viewerPhase = undefined;
      phase.stop.abort();
    }
    if (this.#pendingViewerFrame?.lease === lease && this.#pendingViewerFrame.tabId !== receipt.tabId)
      this.#pendingViewerFrame.stop();
    return true;
  }

  /** Read the exact admitted child phase only for a request whose Viewer
   * session/policy were independently verified. The phase never grants a
   * session, an opening, a capture, or desktop input authority. */
  async requestBrowserOnlyViewerPhase(scope: BrowserOnlyViewerFrameScope, signal: AbortSignal,
    readAccess: (tx: Pick<AccountStorage, "get">, receipt: BrowserOnlyOpenReceipt) => Promise<boolean>,
  ): Promise<BrowserOnlyPhaseObservation | null> {
    const lease = this.#lease;
    if (!lease || signal.aborted) return null;
    const target = Object.freeze({ runtimeId: scope.runtimeId, browserEpoch: scope.browserEpoch,
      taskId: scope.taskId, tabId: scope.tabId });
    const live = () => this.#lease === lease && lease.socket.readyState === 1 && this.#withinLeaseWindow(lease.observed);
    const check = async () => {
      let selected: BrowserOnlyOpenReceipt | undefined;
      return live() && !signal.aborted && await this.#current(lease.observed, async tx => {
        const published = this.#selectOpenedMember(target.tabId, true);
        if (published?.lease !== lease || !this.isBrowserOnlyViewerScopeSelected(target)) return false;
        const opened = await this.readBrowserOnlyOpenedSite(tx, published.receipt.operationId);
        if (!opened || this.#openedByOwner.get(opened.operationId) !== published ||
            published.receipt.selectionRevision !== opened.selectionRevision || signal.aborted ||
            target.runtimeId !== opened.runtimeId || target.browserEpoch !== opened.browserEpoch ||
            target.taskId !== opened.taskId || target.tabId !== opened.tabId ||
            !await readAccess(tx, opened) || !live() || signal.aborted ||
            !this.isBrowserOnlyViewerScopeSelected(target)) return false;
        selected = opened;
        return true;
      }) ? selected ?? null : null;
    };
    try {
      const accepted = await this.#run(async () => {
        const receipt = await check();
        if (!receipt || !live() || signal.aborted) return null;
        let state = this.#viewerPhase;
        if (state?.stop.signal.aborted) this.#viewerPhase = state = undefined;
        if (state && (state.lease !== lease || state.operationId !== receipt.operationId)) return null;
        if (!state) {
          const stop = new AbortController();
          const pipe = createBrowserOnlyViewerPhase(live, message => {
            if (!live() || stop.signal.aborted) return false;
            try { lease.socket.send(message); return true; } catch { stop.abort(); return false; }
          }, stop.signal);
          if (!pipe) return null;
          this.#viewerPhase = state = { lease, operationId: receipt.operationId, stop, pipe };
        }
        return state.lease === lease && !state.stop.signal.aborted ? { receipt, pipe: state.pipe } : null;
      });
      if (!accepted) return null;
      const { receipt, pipe } = accepted;
      // The same-slot mutation queue is free while waiting on the socket.
      const phase = await pipe.observe({ binding: projectBrowserOnlyPassiveTabsBinding(receipt),
        tabId: receipt.tabId, selectionRevision: receipt.selectionRevision }, signal);
      if (!phase) return null;
      const repeated = await this.#run(check);
      if (!repeated || repeated.operationId !== receipt.operationId || !live() || signal.aborted || !phase.current()) {
        phase.close();
        return null;
      }
      return phase;
    } catch { return null; }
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
    if (!lease || (!source && !wire) || viewerSignal.aborted || wire?.phaseRevoked.aborted ||
        wire?.consumeFirst && wire.continuous) {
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
      const checkGrant = async (tx: Pick<AccountStorage, "get">, beforeClaim = false) => {
        if (nativeGrant) {
          // Never hand off a frame grant for an inventory tab or an older
          // selection. The opened-site receipt is independently authoritative.
          const member = this.#selectOpenedMember(nativeGrant.tabId, true);
          if (!member || member.lease !== lease || !this.isBrowserOnlyViewerScopeSelected(nativeGrant)) return false;
          const opened = await this.readBrowserOnlyOpenedSite(tx, member.receipt.operationId);
          if (!opened || this.#openedByOwner.get(opened.operationId) !== member ||
              opened.taskId !== nativeGrant.taskId || opened.tabId !== nativeGrant.tabId ||
              opened.selectionRevision !== nativeGrant.selectionRevision) return false;
        }
        if (!await checkCurrentGrant(tx, grant)) return false;
        return beforeClaim || !wire?.checkClaim || await wire.checkClaim(tx, grant) === true;
      };
      const opening = await this.#run(async () => {
        const claim = wire
          ? async (tx: AccountStorage) => await checkGrant(tx, true) && await wire.claimGrant(tx, grant) === true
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
          lease, tabId: grant.tabId, stop: () => stop.abort(), ...(wire ? { checkWireGrant: checkGrant } : {}),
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
      if (wire?.consumeFirst) {
        const captured = await releaseFirst(wire.consumeFirst);
        pending.stop();
        return captured ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } })
          : unavailableBrowserOnlyViewerFrame();
      }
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
    const closing = this.#pendingClose;
    if (closing?.lease.socket === socket) {
      if (typeof message === "string" && socket.readyState === 1 &&
          this.#withinLeaseWindow(closing.lease.observed, closing.command.deadlineAtMs) &&
          matchesClose(message, closing.command)) {
        closing.complete(true);
        return;
      }
      if (closeRetirement(closing.command) === "browser-slot-off") return;
      // A close for one member cannot suppress the live neighbor's wire.
      if (typeof message === "string" && message.startsWith('{"type":"close-result')) return;
    }
    if (typeof message !== "string") {
      await this.receiveBrowserTabs(socket, message);
      return;
    }
    if (this.#desktop.receive(socket, message)) return;
    if (isBrowserOnlyPhaseWireMessage(message)) {
      const phase = this.#viewerPhase;
      if (phase?.lease.socket === socket) phase.pipe.receive(message);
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
        if (envelope.type === "native-provider-lease-request") {
          await this.#renewNativeBrowserProviderLease(socket, envelope);
          return;
        }
        if (envelope.type === "native-provider-lease-confirmed") {
          await this.#confirmNativeBrowserProviderLease(socket, envelope);
          return;
        }
        if (envelope.type === "scope-ready" && Object.hasOwn(envelope, "browserExecutor")) {
          const lease = this.#lease, port = this.transport.nativeProvider;
          const b = lease?.observed.binding;
          const revision = port?.catalogContractRevision();
          const fields = ["type", "browserExecutor", "ownerUserId", "registrationId", "runtimeId",
            "attemptId", "browserEpoch", "connectionGeneration", "slotRevision", "catalogContractRevision"];
          if (!lease || lease.socket !== socket || !b || !port || !revision ||
              Object.keys(envelope).length !== fields.length || fields.some(key => !Object.hasOwn(envelope, key)) ||
              envelope.browserExecutor !== "personal-v1" || envelope.catalogContractRevision !== revision ||
              envelope.ownerUserId !== b.ownerUserId || envelope.registrationId !== b.registrationId ||
              envelope.runtimeId !== b.runtimeId || envelope.attemptId !== b.attemptId ||
              envelope.browserEpoch !== b.browserEpoch || envelope.connectionGeneration !== b.connectionGeneration ||
              envelope.slotRevision !== b.slotRevision) return;
          await this.#run(async () => {
            if (this.#nativeAdmission || this.#nativeProviderScope) return;
            if (this.#lease === lease) this.#observeNativePeer(lease, "peer-scope-received");
            const disposition = await this.#nativeAdmissionDisposition(lease, revision);
            if (disposition === "ready") {
              this.#admitNativeScope(lease, revision);
              return;
            }
            if (disposition !== "await-host-claim") return;
            const remaining = lease.observed.binding.reservedUntilMs - Date.now();
            if (!Number.isSafeInteger(remaining) || remaining <= 0 || remaining > NATIVE_BROWSER_PROVIDER_LEASE_MS) return;
            const timer = setTimeout(() => {
              void this.#run(async () => {
                if (this.#nativeAdmission?.lease === lease && this.#lease === lease) this.#retire(lease);
              });
            }, remaining);
            this.#nativeAdmission = { lease, catalogContractRevision: revision, timer };
          });
          return;
        }
        if (envelope.type === "scope-ready") {
          const lease = this.#lease;
          const binding = lease?.observed.binding;
          const { ownerUserId, sessionId, taskId } = envelope;
          const v2 = Object.hasOwn(envelope, "siteLifecycleVersion");
          const exactVersion = v2 ? envelope.siteLifecycleVersion === 2 && Object.keys(envelope).length === 9
            : Object.keys(envelope).length === 8;
          if (this.config.MCP_BROWSER_ONLY_SITE_OPEN_ENABLED === "true" && lease?.socket === socket &&
              !this.#scopeReady && !this.#nativeProviderScope && !this.#nativeAdmission && !this.#pendingClose && binding && exactVersion &&
              ownerUserId === binding.ownerUserId && typeof sessionId === "string" && VIEW_GRANT_ID.test(sessionId) &&
              typeof taskId === "string" && taskId.length === 41 && taskId.startsWith("task-") &&
              VIEW_GRANT_ID.test(taskId.slice(5)) && envelope.attemptId === binding.attemptId &&
              envelope.browserEpoch === binding.browserEpoch && envelope.connectionGeneration === binding.connectionGeneration &&
              envelope.slotRevision === binding.slotRevision) {
            await this.#run(async () => {
              if (!this.#scopeReady && !this.#nativeProviderScope && !this.#nativeAdmission && !this.#pendingClose && this.#lease === lease && socket.readyState === 1 &&
                  await this.#current(lease.observed) && this.#lease === lease && this.#withinLeaseWindow(lease.observed)) {
                this.#scopeReady = Object.freeze({ lease, ownerUserId: binding.ownerUserId, sessionId, taskId,
                  siteLifecycleVersion: v2 ? 2 : 1 });
                this.#launchWake?.();
              }
            });
          }
          return;
        }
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
