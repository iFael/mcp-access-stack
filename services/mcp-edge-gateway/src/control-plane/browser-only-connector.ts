import type { AuthenticatedEdgePrincipal } from "@mcp-access-stack/edge-protocol";
import { browserOnlyConnectorUnavailable, classifyConnectorIngress, jsonResponse } from "../protocol.js";
import type { AccountStorage } from "./account-store.js";
import type { BrowserOnlyWirePossession } from "./browser-only-wire.js";
import {
  browserOnlyAuthenticatedProofChallengeKey, browserOnlyChallengeRequestLedgerKey, matchesBrowserOnlyChallengeRequestCursor,
  matchesBrowserOnlyInactiveBinding, readBrowserOnlyChallengeRequestLedger,
  readCurrentObservedBrowserOnlyEnrollment, sameObservedBrowserOnlyEnrollment,
} from "./browser-only-pending-enrollment.js";
import type { TimelyBrowserOnlyBinding } from "./browser-only-proof-verifier.js";
import { readBrowserOnlyInitialEnrollmentPolicy, type EdgeControlPlaneEnv } from "./runtime.js";

type SlotStorage = AccountStorage & {
  transaction<T>(work: (tx: AccountStorage) => Promise<T>): Promise<T>;
};

type BrowserOnlyConnectorTransport = Readonly<{
  // Selectors only. The installed verifier, not this adapter, recognizes proof.
  readProof(request: Request): { attemptId: unknown; proof: unknown } | null;
  openPair(): { socket: WebSocket; response: Response };
}>;

type BrowserOnlyLease = Readonly<{
  observed: TimelyBrowserOnlyBinding;
  socket: WebSocket;
}>;

export const BROWSER_ONLY_CONNECTOR_TAG = "browser-only-connector";

/** One in-process lane for the single auxiliary slot. No production caller
 * constructs it yet. It accepts neither an existing lease nor a stored
 * witness, exposes no relay, and cannot select the primary connector. */
export class BrowserOnlyConnectorLane {
  #tail: Promise<unknown> = Promise.resolve();
  #lease: BrowserOnlyLease | undefined;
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
      const policy = readBrowserOnlyInitialEnrollmentPolicy(this.config);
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
              request.signal.aborted || !this.#withinLeaseWindow(observed)) return;
          let socket: WebSocket | undefined;
          try {
            const pair = this.transport.openPair();
            // The transport must hand us a new socket, never an existing A.
            if (pair.socket.deserializeAttachment() != null) return;
            socket = pair.socket;
            socket.serializeAttachment({ role: BROWSER_ONLY_CONNECTOR_TAG, version: 1 });
            if (request.signal.aborted || !this.#withinLeaseWindow(observed)) {
              this.#close(socket);
              return;
            }
            const response = pair.response;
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

  #run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(work);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async #current(observed: TimelyBrowserOnlyBinding): Promise<boolean> {
    try {
      const { binding, enrollment } = observed;
      const policy = readBrowserOnlyInitialEnrollmentPolicy(this.config);
      if (!policy || policy.slot.revision !== binding.slotRevision || !this.#withinLeaseWindow(observed)) return false;
      const unchanged = await this.storage.transaction(async tx => {
        const current = await readCurrentObservedBrowserOnlyEnrollment(tx, policy);
        if (!current || !sameObservedBrowserOnlyEnrollment(current, enrollment)) return false;
        if (observed.challengeStorageKey === browserOnlyAuthenticatedProofChallengeKey(binding.registrationId)) {
          const ledger = readBrowserOnlyChallengeRequestLedger(
            await tx.get<unknown>(browserOnlyChallengeRequestLedgerKey(binding.registrationId)), current);
          if (!ledger || !matchesBrowserOnlyChallengeRequestCursor(ledger, binding)) return false;
        }
        return matchesBrowserOnlyInactiveBinding(await tx.get<unknown>(observed.challengeStorageKey), binding);
      });
      return unchanged && this.#withinLeaseWindow(observed);
    } catch { return false; }
  }

  #withinLeaseWindow(observed: TimelyBrowserOnlyBinding): boolean {
    const now = Date.now();
    if (!Number.isSafeInteger(now) || now < this.#lastSample || now < observed.acknowledgedAtMs ||
        now >= observed.binding.reservedUntilMs) return false;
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
