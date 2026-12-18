// Private account-scoped device dashboard; reuses the owner's existing credential.
// No new admin password, public device list, or browser-side OAuth tokens.
import { readPinnedOwnerCredentialVersion, verifyPinnedOwnerPassword } from "@mcp-access-stack/mcp-owner-auth";
import { EdgeAccountStore } from "./account-store.js";
import type { prepareBrowserOnlyPublicPin } from "./browser-only-public-pin.js";
import {
  matchesDurableBrowserOnlySlotAuthority, planBrowserOnlySlotAuthorityTransition,
  readBrowserOnlySlotAuthorityObservation, type BrowserOnlyEnrollmentSlotPolicy,
} from "./runtime.js";

export type AdminDevice = {
  id: string;
  displayName: string;
  platform: string;
  status: "online" | "offline" | "revoked";
  createdAt: string;
  lastSeenAt?: string;
};

type AdminSession = {
  userId: string;
  credentialVersion: string;
  expiresAt: number;
};

export type AdminStorage = {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
};

export type AdminDependencies = {
  authenticate(password: string): Promise<{ userId: string; credentialVersion: string } | null>;
  credentialVersion(): Promise<string>;
  devices(userId: string): Promise<AdminDevice[]>;
  audit?(userId: string): Promise<unknown[]>;
};

type BrowserOnlyPinProposal = NonNullable<Awaited<ReturnType<typeof prepareBrowserOnlyPublicPin>>>;

export type BrowserOnlyConsentIntent = Readonly<{
  operationId: string;
  issuedAtMs: number;
  expiresAtMs: number;
  proposal: BrowserOnlyPinProposal;
}>;

type BrowserOnlyConsentDisplay = Readonly<{
  scope: Readonly<Omit<BrowserOnlyPinProposal["next"], "version" | "publicKeySpkiDer"> & {
    operationId: string;
    expectedKeyVersion: number | null;
  }>;
  confirmationDigest: string;
  expiresAtMs: number;
}>;

type BrowserOnlyEnrollmentReceipt = Readonly<{
  version: 1;
  slotId: "auxiliary";
  configurationRevision: number;
  scope: BrowserOnlyConsentDisplay["scope"];
  confirmationDigest: string;
  sessionStorageKey: string;
  credentialVersion: string;
  approvedAtMs: number;
  expiresAtMs: number;
}>;

type SlotPreparationExpectation =
  Parameters<typeof planBrowserOnlySlotAuthorityTransition>[1]["expectedPrevious"];
type SlotPreparationScope = Omit<NonNullable<ReturnType<typeof planBrowserOnlySlotAuthorityTransition>>["next"],
  "version" | "state">;

type SlotPreparationDisplay = Readonly<{
  operationId: string;
  confirmationDigest: string;
  expiresAtMs: number;
  scope: SlotPreparationScope;
}>;

// Neither preparation nor its seal is slot authority or enrollment approval.
// A seal records an observation in this invocation, never a reusable capability.
type SlotPreparationContent = SlotPreparationDisplay & Readonly<{
  version: 1;
  issuedAtMs: number;
  expectedPrevious: SlotPreparationExpectation;
  sessionStorageKey: string;
  credentialVersion: string;
}>;
type SlotPreparation = SlotPreparationContent & Readonly<
  { state: "pending" | "prepared"; preparedCommitObservedAtMs?: never } |
  { state: "sealed"; preparedCommitObservedAtMs: number }
>;

const BROWSER_ONLY_SLOT_PREPARATION_KEY = "device-admin-browser-slot-preparation:v1:auxiliary";
const BROWSER_ONLY_SLOT_PREPARATION_MS = 120_000;

const BROWSER_ONLY_APPROVAL_KEY = "device-admin-browser-approval:v1:auxiliary";
const BROWSER_ONLY_ATTEMPT_LIMIT = 5;
const BROWSER_ONLY_ATTEMPT_WINDOW_MS = 60_000;

const COOKIE = "__Host-mcpv3-admin";
const SESSION_MS = 60 * 60 * 1000;
const PAGE = "/admin/devices";
const JSON_PATH = "/admin/devices/data";
const AUDIT_PATH = "/admin/devices/audit";
const LOGOUT = "/admin/devices/logout";

export class DeviceAdminDashboard {
  constructor(private readonly storage: AdminStorage, private readonly deps: AdminDependencies) {}

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/admin") {
      return new Response(null, { status: 303, headers: { location: PAGE, "cache-control": "no-store" } });
    }
    if (![PAGE, JSON_PATH, AUDIT_PATH, LOGOUT].includes(url.pathname)) return new Response(null, { status: 404 });
    const session = await this.readSession(request);
    if (url.pathname === JSON_PATH) {
      if (request.method !== "GET") return empty(405);
      if (!session) return json({ error: "authentication_required" }, 401);
      const devices = await this.deps.devices(session.userId);
      return json({ devices }, 200);
    }
    if (url.pathname === AUDIT_PATH) {
      if (request.method !== "GET") return empty(405);
      if (!session) return json({ error: "authentication_required" }, 401);
      return json({ events: await this.deps.audit?.(session.userId) ?? [] }, 200);
    }
    if (url.pathname === LOGOUT) {
      if (request.method !== "POST") return empty(405);
      if (!sameOrigin(request, url)) return empty(403);
      const token = cookie(request);
      if (token && /^[0-9a-f]{64}$/u.test(token)) await this.storage.delete(await sessionKey(token));
      const headers = new Headers({ location: PAGE, "cache-control": "no-store" });
      headers.set("set-cookie", `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
      return new Response(null, { status: 303, headers });
    }
    if (request.method === "GET") {
      return page(session ? dashboardPage() : loginPage(), 200);
    }
    if (request.method !== "POST") return empty(405);
    if (!sameOrigin(request, url) ||
        !(request.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) {
      return page(loginPage(false, true), 403);
    }
    if (session) return new Response(null, {
      status: 303, headers: { location: PAGE, "cache-control": "no-store" },
    });
    const body = await request.text();
    if (body.length > 4096) return empty(413);
    const ipHash = await hashHex(request.headers.get("cf-connecting-ip") ?? "unknown");
    const throttleKey = `device-admin-attempts:v1:${ipHash}`;
    const throttle = await this.storage.get<{ attempts: number; resetAt: number }>(throttleKey);
    if (throttle && throttle.resetAt > Date.now() && throttle.attempts >= 5) {
      return new Response(null, { status: 429, headers: { "retry-after": "60", "cache-control": "no-store" } });
    }
    const password = new URLSearchParams(body).get("owner_password") ?? "";
    const identity = password.length <= 2048 ? await this.deps.authenticate(password) : null;
    if (!identity) {
      await this.storage.put(throttleKey, {
        attempts: throttle && throttle.resetAt > Date.now() ? throttle.attempts + 1 : 1,
        resetAt: throttle && throttle.resetAt > Date.now() ? throttle.resetAt : Date.now() + 60_000,
      });
      return page(loginPage(true), 401);
    }
    await this.storage.delete(throttleKey);
    const token = randomToken();
    await this.storage.put(await sessionKey(token), {
      userId: identity.userId,
      credentialVersion: identity.credentialVersion,
      expiresAt: Date.now() + SESSION_MS,
    } satisfies AdminSession);
    const headers = new Headers({ location: PAGE, "cache-control": "no-store" });
    headers.set("set-cookie", `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=3600`);
    return new Response(null, { status: 303, headers });
  }

  /**
   * Prepares the exact scope for a future permanent owner confirmation. The
   * proposal and origin must come from trusted server state, not request fields.
   * No route exposes this method and no approval or pin is persisted here.
   */
  async describeBrowserOnlyConsent(
    request: Request, trustedOrigin: string, intent: BrowserOnlyConsentIntent | null,
  ): Promise<BrowserOnlyConsentDisplay | null> {
    if (request.method !== "GET") return null;
    try {
      return (await this.browserOnlyConsentSnapshot(request, trustedOrigin, intent))?.display ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Checks deliberate reauthentication for one exact displayed intent. A future
   * live caller must enforce a failed-attempt budget before password checks and
   * consume a session-bound reservation transactionally; true is not a grant.
   */
  async confirmBrowserOnlyConsent(
    request: Request, trustedOrigin: string, intent: BrowserOnlyConsentIntent | null,
    confirmationDigest: unknown, password: unknown,
  ): Promise<boolean> {
    if (request.method !== "POST" || request.headers.get("origin") !== trustedOrigin ||
        request.headers.get("sec-fetch-site") !== "same-origin" || typeof password !== "string" ||
        password.length === 0 || password.length > 2048 || typeof confirmationDigest !== "string" ||
        confirmationDigest.length !== 64 || !/^[0-9a-f]{64}$/u.test(confirmationDigest)) return false;
    try {
      const before = await this.browserOnlyConsentSnapshot(request, trustedOrigin, intent);
      if (!before || before.display.confirmationDigest !== confirmationDigest) return false;
      const identity = await this.deps.authenticate(password);
      if (!identity || identity.userId !== before.display.scope.ownerUserId ||
          identity.credentialVersion !== before.credentialVersion) return false;
      const after = await this.browserOnlyConsentSnapshot(request, trustedOrigin, intent);
      return after !== null && after.display.confirmationDigest === confirmationDigest &&
        after.credentialVersion === identity.credentialVersion;
    } catch {
      return false;
    }
  }

  /** Internal draft creation; there is no dashboard route or authority write here. */
  async beginBrowserOnlySlotAuthorityPreparation(
    request: Request, policy: BrowserOnlyEnrollmentSlotPolicy | null,
  ): Promise<SlotPreparationDisplay | null> {
    try {
      if (!policy) return null;
      const sessionStorageKey = await readSlotPreparationSessionKey(request, policy.origin);
      const transact = dashboardTransaction(this.storage);
      if (!sessionStorageKey || !transact) return null;
      const operationId = crypto.randomUUID();
      const selected = await transact(async tx => {
        const session = await tx.get<AdminSession>(sessionStorageKey);
        const issuedAtMs = Date.now();
        if (!session || !Number.isSafeInteger(session.expiresAt)) return null;
        const expiresAtMs = Math.min(issuedAtMs + BROWSER_ONLY_SLOT_PREPARATION_MS, session.expiresAt);
        if (!(await this.currentVersionedBrowserOnlyOwnerSession(tx, sessionStorageKey, policy.ownerUserId,
          session.credentialVersion, expiresAtMs))) return null;
        const active = await tx.get<unknown>(BROWSER_ONLY_SLOT_PREPARATION_KEY);
        if (active !== undefined) {
          const previous = readSlotPreparation(active);
          if (!previous || previous.expiresAtMs > issuedAtMs) return null;
        }
        const observed = await readBrowserOnlySlotAuthorityObservation(tx);
        const expectedPrevious: SlotPreparationExpectation = observed === undefined
          ? { kind: "absent" } : { kind: "present", record: observed };
        const scope = await this.planBrowserOnlySlotPreparation(tx, policy, observed, expectedPrevious);
        if (!scope) return null;
        const draft = {
          version: 1 as const, state: "pending" as const, operationId, sessionStorageKey,
          credentialVersion: session.credentialVersion, issuedAtMs, expiresAtMs, expectedPrevious, scope,
        };
        const confirmationDigest = await slotPreparationDigest(policy.origin, draft);
        if (Date.now() >= expiresAtMs) return null;
        await tx.put(BROWSER_ONLY_SLOT_PREPARATION_KEY, { ...draft, confirmationDigest } satisfies SlotPreparation);
        return { operationId, confirmationDigest, expiresAtMs, scope };
      });
      return selected && Date.now() < selected.expiresAtMs ? selected : null;
    } catch {
      return null;
    }
  }

  /** Consumes only its own versioned owner intent and seals a timely observation. */
  async confirmBrowserOnlySlotAuthorityPreparation(
    request: Request, policy: BrowserOnlyEnrollmentSlotPolicy | null,
    operationId: unknown, confirmationDigest: unknown, password: unknown,
  ): Promise<boolean> {
    if (!policy || typeof operationId !== "string" || operationId.length !== 36 ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(operationId) ||
        typeof confirmationDigest !== "string" || confirmationDigest.length !== 64 ||
        !/^[0-9a-f]{64}$/u.test(confirmationDigest) || typeof password !== "string" ||
        password.length === 0 || password.length > 2048) return false;
    try {
      const sessionStorageKey = await readSlotPreparationSessionKey(request, policy.origin);
      const transact = dashboardTransaction(this.storage);
      if (!sessionStorageKey || !transact) return false;
      const budgetKey = `device-admin-browser-slot-preparation-budget:v1:auxiliary:${policy.ownerUserId}`;
      const pending = await transact(async tx => {
        const current = await this.slotPreparationForConfirmation(tx, policy, sessionStorageKey,
          operationId, confirmationDigest);
        return current && await reserveBrowserOnlyPasswordAttempt(tx, budgetKey, current.expiresAtMs) ? current : null;
      });
      if (!pending || Date.now() >= pending.expiresAtMs ||
          !(await verifyPinnedOwnerPassword(this.storage, policy.ownerUserId, pending.credentialVersion, password))) return false;
      const prepared = await transact(async tx => {
        const current = await this.slotPreparationForConfirmation(tx, policy, sessionStorageKey,
          operationId, confirmationDigest);
        if (current?.state !== "pending" || current.credentialVersion !== pending.credentialVersion ||
            Date.now() >= current.expiresAtMs) return null;
        const draft = Object.freeze({ ...current, state: "prepared" as const });
        await tx.put(BROWSER_ONLY_SLOT_PREPARATION_KEY, draft satisfies SlotPreparation);
        return draft;
      });
      const preparedCommitObservedAtMs = Date.now();
      // Only this successful original await yields a witness. Readback after
      // a crash or lost acknowledgement cannot establish timely observation.
      if (!prepared || !Number.isSafeInteger(preparedCommitObservedAtMs) ||
          preparedCommitObservedAtMs < prepared.issuedAtMs || preparedCommitObservedAtMs >= prepared.expiresAtMs) {
        return false;
      }
      const sealed = await transact(async tx => {
        const current = await this.slotPreparationForConfirmation(tx, policy, sessionStorageKey,
          prepared.operationId, prepared.confirmationDigest, "seal");
        const now = Date.now();
        if (!current || current.credentialVersion !== prepared.credentialVersion ||
            current.issuedAtMs !== prepared.issuedAtMs || current.expiresAtMs !== prepared.expiresAtMs ||
            !Number.isSafeInteger(now) || now < preparedCommitObservedAtMs || now >= current.expiresAtMs) return false;
        // A transaction retry carrying this exact witness needs no second write.
        if (current.state === "sealed") return current.preparedCommitObservedAtMs === preparedCommitObservedAtMs;
        if (current.state !== "prepared") return false;
        await tx.put(BROWSER_ONLY_SLOT_PREPARATION_KEY, {
          ...current, state: "sealed", preparedCommitObservedAtMs,
        } satisfies SlotPreparation);
        return true;
      });
      const finishedAtMs = Date.now();
      // The seal attests only timely observation of the first commit. A late
      // or uncertain second acknowledgement never reports success or grants access.
      return sealed && Number.isSafeInteger(finishedAtMs) &&
        finishedAtMs >= preparedCommitObservedAtMs && finishedAtMs < prepared.expiresAtMs;
    } catch {
      return false;
    }
  }

  private async planBrowserOnlySlotPreparation(
    tx: AdminStorage, policy: BrowserOnlyEnrollmentSlotPolicy, observed: unknown,
    expectedPrevious: SlotPreparationExpectation,
  ): Promise<SlotPreparationScope | null> {
    const plan = planBrowserOnlySlotAuthorityTransition(observed, {
      action: "approve", confirmedOwnerUserId: policy.ownerUserId, expectedPrevious, policy,
    });
    if (plan?.effect !== "change" || !(await new EdgeAccountStore(tx).hasNoBrowserOnlyGrantOrPin(policy.registrationId))) {
      return null;
    }
    const { version: _version, state: _state, ...scope } = plan.next;
    return Object.freeze(scope);
  }

  private async slotPreparationForConfirmation(
    tx: AdminStorage, policy: BrowserOnlyEnrollmentSlotPolicy, sessionStorageKey: string,
    operationId: string, confirmationDigest: string, phase: "pending" | "seal" = "pending",
  ): Promise<SlotPreparation | null> {
    const pending = readSlotPreparation(await tx.get<unknown>(BROWSER_ONLY_SLOT_PREPARATION_KEY));
    if (!pending || (phase === "pending" ? pending.state !== "pending" : pending.state === "pending") ||
        pending.operationId !== operationId ||
        pending.confirmationDigest !== confirmationDigest || pending.sessionStorageKey !== sessionStorageKey ||
        !(await this.currentVersionedBrowserOnlyOwnerSession(tx, sessionStorageKey, policy.ownerUserId,
          pending.credentialVersion, pending.expiresAtMs))) return null;
    const scope = await this.planBrowserOnlySlotPreparation(tx, policy, await readBrowserOnlySlotAuthorityObservation(tx),
      pending.expectedPrevious);
    if (!scope || JSON.stringify(scope) !== JSON.stringify(pending.scope) ||
        await slotPreparationDigest(policy.origin, { ...pending, scope }) !== confirmationDigest ||
        Date.now() >= pending.expiresAtMs) return null;
    return pending;
  }

  /** Internal projection for a configured, pinned slot. Never changes storage. */
  async describeBrowserOnlyEnrollmentApproval(
    request: Request, policy: BrowserOnlyEnrollmentSlotPolicy | null, intent: BrowserOnlyConsentIntent,
  ): Promise<BrowserOnlyConsentDisplay | null> {
    if (request.method !== "GET") return null;
    try {
      return (await this.browserOnlyEnrollmentSnapshot(request, policy, intent))?.display ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Records a short, non-activating owner decision only. No request handler
   * calls this method. A future consumer must independently compare the
   * receipt against its live proposal and consume it in the same transaction
   * as the enrollment CAS; this method neither issues nor assigns a pin.
   */
  async recordBrowserOnlyEnrollmentApproval(
    request: Request, policy: BrowserOnlyEnrollmentSlotPolicy | null, intent: BrowserOnlyConsentIntent,
    confirmationDigest: unknown, password: unknown,
  ): Promise<boolean> {
    if (policy === null || request.method !== "POST" || request.headers.get("origin") !== policy.origin ||
        request.headers.get("sec-fetch-site") !== "same-origin" || typeof password !== "string" ||
        password.length === 0 || password.length > 2048 || typeof confirmationDigest !== "string" ||
        confirmationDigest.length !== 64 || !/^[0-9a-f]{64}$/u.test(confirmationDigest)) return false;
    try {
      const transact = dashboardTransaction(this.storage);
      if (!transact) return false;
      const snapshot = await this.browserOnlyEnrollmentSnapshot(request, policy, intent);
      if (!snapshot || snapshot.display.confirmationDigest !== confirmationDigest) return false;
      const { sessionStorageKey, credentialVersion, display: { scope, expiresAtMs } } = snapshot;
      const budgetKey = `device-admin-browser-approval-budget:v1:${policy.slotId}:${scope.ownerUserId}`;
      const attemptReserved = await transact(async tx => {
        if (!(await this.currentBrowserOnlyApprovalSession(tx, sessionStorageKey, policy,
          credentialVersion, expiresAtMs))) return false;
        const now = Date.now();
        const existing = await tx.get<unknown>(BROWSER_ONLY_APPROVAL_KEY);
        if (!mayReplaceExpiredBrowserOnlyApproval(existing, scope, now)) return false;
        return reserveBrowserOnlyPasswordAttempt(tx, budgetKey, expiresAtMs);
      });
      if (!attemptReserved || Date.now() >= expiresAtMs ||
          !(await verifyPinnedOwnerPassword(this.storage, scope.ownerUserId, credentialVersion, password))) return false;
      const stored = await transact(async tx => {
        if (!(await this.currentBrowserOnlyApprovalSession(tx, sessionStorageKey, policy,
          credentialVersion, expiresAtMs))) return false;
        const existing = await tx.get<unknown>(BROWSER_ONLY_APPROVAL_KEY);
        const approvedAtMs = Date.now();
        if (approvedAtMs >= expiresAtMs || !mayReplaceExpiredBrowserOnlyApproval(existing, scope, approvedAtMs)) return false;
        await tx.put(BROWSER_ONLY_APPROVAL_KEY, {
          version: 1, slotId: policy.slotId, configurationRevision: policy.revision, scope,
          confirmationDigest, sessionStorageKey, credentialVersion, approvedAtMs, expiresAtMs,
        } satisfies BrowserOnlyEnrollmentReceipt);
        return true;
      });
      // Late commits cannot report a usable approval; a consumer must also
      // enforce expiresAtMs when atomically consuming the receipt.
      return stored && Date.now() < expiresAtMs;
    } catch {
      return false;
    }
  }

  private async browserOnlyEnrollmentSnapshot(
    request: Request, policy: BrowserOnlyEnrollmentSlotPolicy | null, intent: BrowserOnlyConsentIntent,
  ): Promise<{ display: BrowserOnlyConsentDisplay; credentialVersion: string; sessionStorageKey: string } | null> {
    const next = intent?.proposal?.next;
    if (!policy || !next || next.ownerUserId !== policy.ownerUserId ||
        next.registrationId !== policy.registrationId || next.runtimeId !== policy.runtimeId ||
        next.auxiliaryInventoryId !== policy.slotId || next.purpose !== policy.purpose ||
        next.audience !== policy.audience) return null;
    const snapshot = await this.browserOnlyConsentSnapshot(request, policy.origin, intent);
    if (!snapshot) return null;
    const { sessionStorageKey, credentialVersion, display } = snapshot;
    if (!(await this.currentBrowserOnlyApprovalSession(this.storage, sessionStorageKey, policy,
      credentialVersion, display.expiresAtMs))) return null;
    const confirmationDigest = await hashHex(JSON.stringify([
      "browser-only-enrollment-approval:v1", policy.revision, display.confirmationDigest,
    ]));
    return Date.now() < display.expiresAtMs ? {
      sessionStorageKey, credentialVersion, display: Object.freeze({ ...display, confirmationDigest }),
    } : null;
  }

  private async currentBrowserOnlyApprovalSession(
    tx: AdminStorage, sessionStorageKey: string, policy: BrowserOnlyEnrollmentSlotPolicy,
    credentialVersion: string, deadline: number,
  ): Promise<boolean> {
    return await matchesDurableBrowserOnlySlotAuthority(tx, policy) &&
      this.currentVersionedBrowserOnlyOwnerSession(tx, sessionStorageKey, policy.ownerUserId, credentialVersion, deadline);
  }

  private async currentVersionedBrowserOnlyOwnerSession(
    tx: AdminStorage, sessionStorageKey: string, ownerUserId: string, credentialVersion: string, deadline: number,
  ): Promise<boolean> {
    const session = await tx.get<AdminSession>(sessionStorageKey);
    if (session?.userId !== ownerUserId || session.credentialVersion !== credentialVersion ||
        !Number.isSafeInteger(session.expiresAt) || deadline > session.expiresAt) return false;
    if (await readPinnedOwnerCredentialVersion(tx, ownerUserId) !== credentialVersion ||
        (await new EdgeAccountStore(tx).getUser(ownerUserId))?.id !== ownerUserId) return false;
    return Date.now() < deadline;
  }

  private async browserOnlyConsentSnapshot(
    request: Request, trustedOrigin: string, intent: BrowserOnlyConsentIntent | null,
  ): Promise<{ display: BrowserOnlyConsentDisplay; credentialVersion: string; sessionStorageKey: string } | null> {
    const origin = new URL(trustedOrigin);
    if (!intent || origin.protocol !== "https:" || origin.origin !== trustedOrigin ||
        new URL(request.url).origin !== trustedOrigin) return null;

    const { operationId, issuedAtMs, expiresAtMs, proposal } = intent;
    const { expectedKeyVersion, next } = proposal;
    const {
      version, ownerUserId, registrationId, runtimeId, auxiliaryInventoryId, purpose, audience,
      keyFingerprint, keyVersion, expiresAt, publicKeySpkiDer,
    } = next;
    const audienceUrl = new URL(audience);
    const pinExpiryMs = Date.parse(expiresAt);
    const now = Date.now();
    if (typeof operationId !== "string" || operationId.length !== 36 ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(operationId) ||
        !Number.isSafeInteger(issuedAtMs) || !Number.isSafeInteger(expiresAtMs) ||
        issuedAtMs > now || expiresAtMs <= now || expiresAtMs - issuedAtMs > 120_000 ||
        version !== 2 || purpose !== "browser-only" || audienceUrl.origin !== trustedOrigin ||
        audienceUrl.origin + audienceUrl.pathname !== audience || !Number.isFinite(pinExpiryMs) ||
        new Date(pinExpiryMs).toISOString() !== expiresAt || expiresAtMs > pinExpiryMs ||
        ![ownerUserId, registrationId, runtimeId, auxiliaryInventoryId].every(value =>
          typeof value === "string" && value.length > 0 && value.length <= 128) ||
        !Number.isSafeInteger(keyVersion) || (expectedKeyVersion === null ? keyVersion !== 1 :
          !Number.isSafeInteger(expectedKeyVersion) || expectedKeyVersion < 1 || keyVersion !== expectedKeyVersion + 1) ||
        typeof keyFingerprint !== "string" || keyFingerprint.length !== 64 || !/^[0-9a-f]{64}$/u.test(keyFingerprint) ||
        !(publicKeySpkiDer instanceof Uint8Array) || publicKeySpkiDer.byteLength !== 44) return null;

    const publicBytes = new Uint8Array(publicKeySpkiDer);
    const token = cookie(request);
    if (!token || token.length !== 64 || !/^[0-9a-f]{64}$/u.test(token)) return null;
    const session = await this.readSession(request, false);
    if (!session || session.userId !== ownerUserId || !Number.isSafeInteger(session.expiresAt) ||
        expiresAtMs > session.expiresAt || typeof session.credentialVersion !== "string" ||
        session.credentialVersion.length === 0 || session.credentialVersion.length > 128) return null;

    const keyDigest = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", publicBytes)));
    if (keyDigest !== keyFingerprint) return null;
    const scope = Object.freeze({
      operationId, ownerUserId, registrationId, runtimeId, auxiliaryInventoryId,
      purpose, audience, keyFingerprint, expectedKeyVersion, keyVersion, expiresAt,
    });
    const sessionStorageKey = await sessionKey(token);
    const confirmationDigest = await hashHex(JSON.stringify([
      "browser-only-owner-consent:v1", trustedOrigin, sessionStorageKey,
      session.credentialVersion, issuedAtMs, expiresAtMs, scope,
    ]));
    const finished = Date.now();
    return finished < now || finished >= expiresAtMs ? null :
      { display: Object.freeze({ scope, confirmationDigest, expiresAtMs }), credentialVersion: session.credentialVersion, sessionStorageKey };
  }

  private async readSession(request: Request, clearInvalid = true): Promise<AdminSession | null> {
    const token = cookie(request);
    if (!token || !/^[0-9a-f]{64}$/u.test(token)) return null;
    const key = await sessionKey(token);
    const value = await this.storage.get<AdminSession>(key);
    if (!value) return null;
    if (value.expiresAt <= Date.now() ||
        value.credentialVersion !== await this.deps.credentialVersion()) {
      if (clearInvalid) await this.storage.delete(key);
      return null;
    }
    return value;
  }
}

function dashboardTransaction(storage: AdminStorage): (<T>(action: (tx: AdminStorage) => Promise<T>) => Promise<T>) | null {
  const method = (storage as { transaction?: unknown }).transaction;
  return typeof method === "function" ? method.bind(storage) as
    <T>(action: (tx: AdminStorage) => Promise<T>) => Promise<T> : null;
}

async function reserveBrowserOnlyPasswordAttempt(tx: AdminStorage, key: string, deadline: number): Promise<boolean> {
  const budget = await tx.get<{ attempts: number; resetAt: number }>(key);
  if (budget !== undefined && (budget === null || !Number.isSafeInteger(budget.resetAt) ||
      !Number.isSafeInteger(budget.attempts) || budget.attempts < 1 ||
      budget.attempts > BROWSER_ONLY_ATTEMPT_LIMIT)) return false;
  const now = Date.now();
  const fresh = budget !== undefined && budget.resetAt > now;
  if (now >= deadline || (fresh && budget.attempts >= BROWSER_ONLY_ATTEMPT_LIMIT)) return false;
  await tx.put(key, { attempts: fresh ? budget.attempts + 1 : 1,
    resetAt: fresh ? budget.resetAt : now + BROWSER_ONLY_ATTEMPT_WINDOW_MS });
  return true;
}

async function readSlotPreparationSessionKey(request: Request, origin: string): Promise<string | null> {
  if (request.method !== "POST" || request.headers.get("origin") !== origin ||
      request.headers.get("sec-fetch-site") !== "same-origin" || new URL(request.url).origin !== origin) return null;
  const token = cookie(request);
  return token && token.length === 64 && /^[0-9a-f]{64}$/u.test(token) ? sessionKey(token) : null;
}

function readSlotPreparation(value: unknown): SlotPreparation | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const fields = ["version", "state", "operationId", "confirmationDigest", "expiresAtMs", "scope",
    "issuedAtMs", "expectedPrevious", "sessionStorageKey", "credentialVersion"];
  const row = value as SlotPreparation;
  if (row.state === "sealed") fields.push("preparedCommitObservedAtMs");
  if (Object.keys(value).length !== fields.length || !fields.every(key => Object.hasOwn(value, key))) return null;
  if (row.version !== 1 || (row.state !== "pending" && row.state !== "prepared" && row.state !== "sealed") ||
      typeof row.operationId !== "string" || row.operationId.length !== 36 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(row.operationId) ||
      typeof row.confirmationDigest !== "string" || row.confirmationDigest.length !== 64 ||
      !/^[0-9a-f]{64}$/u.test(row.confirmationDigest) || !Number.isSafeInteger(row.expiresAtMs) ||
      !Number.isSafeInteger(row.issuedAtMs) || row.issuedAtMs > Date.now() ||
      row.issuedAtMs >= row.expiresAtMs || row.expiresAtMs - row.issuedAtMs > BROWSER_ONLY_SLOT_PREPARATION_MS ||
      typeof row.sessionStorageKey !== "string" || typeof row.credentialVersion !== "string" ||
      row.credentialVersion.length !== 36 || row.scope === null || typeof row.scope !== "object" ||
      row.expectedPrevious === null || typeof row.expectedPrevious !== "object") return null;
  if (row.state === "sealed" && (!Number.isSafeInteger(row.preparedCommitObservedAtMs) ||
      row.preparedCommitObservedAtMs < row.issuedAtMs || row.preparedCommitObservedAtMs >= row.expiresAtMs ||
      row.preparedCommitObservedAtMs > Date.now())) return null;
  return row;
}

function slotPreparationDigest(origin: string, intent: Omit<SlotPreparationContent, "confirmationDigest">): Promise<string> {
  return hashHex(JSON.stringify(["browser-only-slot-authority-preparation:v1", origin,
    intent.operationId, intent.sessionStorageKey, intent.credentialVersion,
    intent.issuedAtMs, intent.expiresAtMs, intent.expectedPrevious, intent.scope,
  ]));
}

function mayReplaceExpiredBrowserOnlyApproval(
  value: unknown, scope: BrowserOnlyConsentDisplay["scope"], now: number,
): boolean {
  if (value === undefined) return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prior = value as Partial<BrowserOnlyEnrollmentReceipt>;
  return prior.version === 1 && prior.slotId === "auxiliary" &&
    prior.scope?.ownerUserId === scope.ownerUserId && prior.scope.registrationId === scope.registrationId &&
    prior.scope.runtimeId === scope.runtimeId && prior.scope.auxiliaryInventoryId === scope.auxiliaryInventoryId &&
    prior.scope.purpose === scope.purpose && prior.scope.audience === scope.audience &&
    typeof prior.scope.operationId === "string" && prior.scope.operationId !== scope.operationId &&
    typeof prior.expiresAtMs === "number" && Number.isSafeInteger(prior.expiresAtMs) && prior.expiresAtMs <= now;
}

function sameOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  // Fetch Metadata is browser-controlled. Reject cross-site requests even
  // when an Origin header appears to match our own host.
  if (site !== null && site !== "same-origin") return false;
  if (origin === url.origin) return true;
  // Some legitimate form navigations omit Origin (or send "null").
  // Never accept this fallback without affirmative same-origin metadata.
  return (origin === null || origin === "null") && site === "same-origin";
}
function cookie(request: Request): string | undefined {
  return request.headers.get("cookie")?.split(";").map((v) => v.trim())
    .find((value) => value.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
}
function randomToken(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))]
    .map((value) => value.toString(16).padStart(2, "0")).join("");
}
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
}
async function hashHex(value: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}
async function sessionKey(token: string): Promise<string> {
  return "device-admin-session:v1:" + await hashHex(token);
}
const commonHeaders = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;
function empty(status: number): Response {
  return new Response(null, { status, headers: commonHeaders });
}
function json(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...commonHeaders, "content-type": "application/json; charset=utf-8" },
  });
}
function page(markup: string, status: number): Response {
  const nonce = randomToken();
  return new Response(markup.replaceAll("__CSP_NONCE__", nonce), {
    status,
    headers: {
      ...commonHeaders,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy":
        "default-src 'none'; connect-src 'self'; style-src 'nonce-" + nonce +
        "'; script-src 'nonce-" + nonce + "'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}

// shadcn/ui-compatible dark design tokens; native Worker markup avoids introducing
// a React runtime or an independent frontend deployment solely for read-only data.
const CSS = `
:root{color-scheme:dark;--background:#09090b;--foreground:#fafafa;--muted:#a1a1aa;--card:#101013;--border:#27272a;--accent:#e4e4e7;--radius:.8rem}
*{box-sizing:border-box}body{margin:0;background:var(--background);color:var(--foreground);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif}
a{color:inherit}button,input{font:inherit}button{cursor:pointer}button:focus-visible,input:focus-visible{outline:2px solid #a1a1aa;outline-offset:2px}
.shell{max-width:1150px;margin:auto;padding:32px 26px}header{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:0 0 28px;border-bottom:1px solid var(--border)}
.brand{display:flex;align-items:center;gap:12px;font-size:15px;font-weight:650;letter-spacing:-.02em}
.mark{display:inline-flex;width:34px;height:34px;border-radius:10px;background:#fafafa;color:#09090b;align-items:center;justify-content:center;font-weight:800}
.pill{display:inline-flex;gap:6px;align-items:center;border:1px solid var(--border);border-radius:999px;padding:4px 10px;font-size:12px;color:var(--muted)}
h1{font-size:clamp(27px,4vw,38px);letter-spacing:-.045em;line-height:1.15;margin:38px 0 10px}h2{font-size:15px;letter-spacing:-.02em;margin:0}p{color:var(--muted);margin:0 0 22px}
.controls{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.button{border:1px solid var(--border);background:#18181b;color:#fafafa;border-radius:8px;padding:10px 14px;font-weight:550}
.button:hover{background:#27272a}.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin:28px 0}
.card{background:var(--card);border:1px solid var(--border);border-radius:var(--radius);padding:22px}
.stat-label{font-size:12px;color:var(--muted);font-weight:550}.stat{font-size:32px;letter-spacing:-.04em;font-weight:650;margin:10px 0 0}
.panel-header{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:20px}
.table-wrap{overflow-x:auto}table{width:100%;border-collapse:collapse;text-align:left;white-space:nowrap}th{text-transform:none;color:var(--muted);font-size:12px;font-weight:500;border-bottom:1px solid var(--border);padding:12px}
td{padding:16px 12px;border-bottom:1px solid var(--border)}tr:last-child td{border-bottom:0}
.name{font-weight:600}.small{color:var(--muted);font-size:12px}.status{display:inline-flex;align-items:center;gap:7px;border:1px solid var(--border);border-radius:999px;padding:3px 9px;font-size:12px}
.dot{width:7px;height:7px;border-radius:50%;background:#71717a}.online .dot{background:#34d399}.offline .dot{background:#fbbf24}
.empty{padding:50px 10px;text-align:center;color:var(--muted)}.audit-section{margin-top:16px}
.login{max-width:390px;margin:13vh auto 0;padding:30px}.login h1{font-size:25px;margin:22px 0 8px}.login label{display:block;margin:22px 0 7px;font-weight:550}
.login input{width:100%;padding:12px;border:1px solid var(--border);border-radius:8px;background:#09090b;color:var(--foreground)}
.login button{width:100%;margin-top:18px;background:#fafafa;color:#09090b;border:0;border-radius:8px;padding:12px;font-weight:650}
footer{margin:30px 0;color:var(--muted);font-size:12px}#error{color:#fca5a5}
@media(max-width:700px){.shell{padding:22px 14px}.stats{grid-template-columns:1fr}.card{padding:18px}.panel-header{align-items:flex-start;flex-direction:column}}
`;

function loginPage(invalid = false, invalidRequest = false): string {
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MCP V3 — Acesso</title>
<style nonce="__CSP_NONCE__">${CSS}</style><main class="card login"><div class="brand"><span class="mark">M</span>MCP V3</div>
<h1>Painel de dispositivos</h1><p>Entre com a senha da sua conta MCP V3 para visualizar os computadores conectados.</p>
${invalid ? '<p id="error" role="alert">Credenciais não reconhecidas.</p>' : ""}
${invalidRequest ? '<p id="error" role="alert">Não foi possível validar esta tentativa de login. Recarregue a página e tente novamente.</p>' : ""}
<form method="post" action="/admin/devices"><label for="password">Senha da conta</label><input id="password" name="owner_password" type="password" autocomplete="current-password" required><button type="submit">Entrar</button></form>
</main></html>`;
}
function dashboardPage(): string {
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MCP V3 — Dispositivos</title>
<style nonce="__CSP_NONCE__">${CSS}</style>
<div class="shell">
<header><div class="brand"><span class="mark">M</span>MCP V3 <span class="pill">Administração</span></div><form method="post" action="/admin/devices/logout"><button type="submit" class="button">Sair</button></form></header>
<main><h1>Computadores conectados</h1><p>Visão dos dispositivos vinculados à sua conta. O registro acontece após a autorização OAuth na instalação.</p>
<div class="controls"><button class="button" id="refresh" type="button">Atualizar</button><span class="small" id="updated" role="status">Carregando…</span></div>
<section class="stats" aria-label="Resumo">
<div class="card"><div class="stat-label">Total de dispositivos</div><div class="stat" id="total">—</div></div>
<div class="card"><div class="stat-label">Conectados</div><div class="stat" id="online">—</div></div>
<div class="card"><div class="stat-label">Desconectados</div><div class="stat" id="offline">—</div></div>
</section>
<section class="card"><div class="panel-header"><h2>Seus dispositivos</h2><span class="pill">Somente leitura</span></div><div class="table-wrap">
<table><thead><tr><th>Computador</th><th>Plataforma</th><th>Status</th><th>Última atividade</th><th>Registrado em</th></tr></thead><tbody id="devices"><tr><td colspan="5" class="empty">Carregando…</td></tr></tbody></table>
</div></section>
<section class="card audit-section"><div class="panel-header"><h2>Auditoria na nuvem</h2><span class="pill">Privada por conta</span></div><p id="audit-status" role="status">Carregando registros…</p>
<div class="table-wrap"><table><thead><tr><th>Recebido</th><th>Dispositivo</th><th>Operação</th><th>Resultado</th><th>Workspace</th></tr></thead><tbody id="audit-events"></tbody></table></div></section>
<footer>Os registros são enviados à nuvem. Sem conexão, a auditoria pode atrasar ou perder eventos; as permissões das ferramentas continuam independentes.</footer></main></div>
<script nonce="__CSP_NONCE__">
(function(){
  const byId=id=>document.getElementById(id);
  const when=value=>{if(!value)return "—";const date=new Date(value);return isNaN(date.getTime())?"—":new Intl.DateTimeFormat("pt-BR",{dateStyle:"short",timeStyle:"short"}).format(date)};
  const cell=(row,value,cls)=>{const td=document.createElement("td");td.textContent=value;if(cls)td.className=cls;row.appendChild(td);return td};
  async function refresh(){
    byId("updated").textContent="Atualizando…";
    try{
      const response=await fetch("/admin/devices/data",{credentials:"same-origin",cache:"no-store"});
      if(response.status===401){location.reload();return}
      if(!response.ok)throw new Error("unavailable");
      const data=await response.json(),devices=Array.isArray(data.devices)?data.devices:[];
      byId("total").textContent=String(devices.length);
      byId("online").textContent=String(devices.filter(d=>d.status==="online").length);
      byId("offline").textContent=String(devices.filter(d=>d.status==="offline").length);
      const body=byId("devices");body.replaceChildren();
      if(!devices.length){const tr=document.createElement("tr");cell(tr,"Nenhum computador registrado ainda.","empty").colSpan=5;body.appendChild(tr)}
      for(const d of devices){
        const tr=document.createElement("tr");
        const name=cell(tr,d.displayName||"Computador","name");
        name.title=d.id||"";
        cell(tr,d.platform||"—");
        const badge=cell(tr,"");badge.className="status "+(d.status==="online"?"online":d.status==="offline"?"offline":"");
        const dot=document.createElement("span");dot.className="dot";badge.appendChild(dot);
        badge.appendChild(document.createTextNode(d.status==="online"?"Conectado":d.status==="revoked"?"Revogado":"Desconectado"));
        cell(tr,when(d.lastSeenAt),"small");cell(tr,when(d.createdAt),"small");
        body.appendChild(tr);
      }
      byId("updated").textContent="Atualizado às "+new Date().toLocaleTimeString("pt-BR");
      const auditResponse=await fetch("/admin/devices/audit",{credentials:"same-origin",cache:"no-store"});
      if(!auditResponse.ok)throw new Error("audit unavailable");
      const auditData=await auditResponse.json(),events=Array.isArray(auditData.events)?auditData.events:[];
      const tbody=byId("audit-events");tbody.replaceChildren();
      let lost=false;
      for(const event of events){
        const row=document.createElement("tr"),entry=event.entry||{};
        cell(row,when(event.receivedAt),"small");
        cell(row,devices.find(d=>d.id===event.deviceId)?.displayName||"Computador","small");
        cell(row,String(entry.operation||"—"));
        cell(row,String(entry.status||"—"));
        cell(row,String(entry.workspaceId||"—"),"small");
        tbody.appendChild(row);
        if(Number(event.dropped)>0)lost=true;
      }
      byId("audit-status").textContent=lost
        ?"Atenção: alguns eventos foram perdidos durante uma indisponibilidade. As operações continuaram funcionando."
        :events.length?"Registros armazenados na conta. Eventos recentes podem levar alguns segundos para aparecer.":"Nenhum registro recebido ainda.";
    }catch{byId("updated").textContent="Não foi possível atualizar os dispositivos."}
  }
  byId("refresh").addEventListener("click",refresh);refresh();
  document.addEventListener("visibilitychange",()=>{if(!document.hidden)refresh()});
  setInterval(()=>{if(!document.hidden)refresh()},15000);
})();
</script></html>`;
}
