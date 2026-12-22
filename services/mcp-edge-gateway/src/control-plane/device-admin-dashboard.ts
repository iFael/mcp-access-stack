// Private account-scoped device dashboard; reuses the owner's existing credential.
// No new admin password, public device list, or browser-side OAuth tokens.
import { readPinnedOwnerCredentialVersion, verifyPinnedOwnerPassword } from "@mcp-access-stack/mcp-owner-auth";
import { EdgeAccountStore, pendingBrowserOnlyEnrollmentKey } from "./account-store.js";
import type { BrowserOnlyViewerConsentAuthority } from "./browser-only-viewer-consent.js";
import { validateCanonicalBrowserOnlyPublicKey, type prepareBrowserOnlyPublicPin } from "./browser-only-public-pin.js";
import {
  browserOnlyAuthenticatedProofChallengeKey, browserOnlyChallengeRequestLedgerKey, browserOnlyInitialProofChallengeKey, planBrowserOnlyInitialProofChallenge, readCurrentObservedBrowserOnlyEnrollment, readPendingBrowserOnlyEnrollment,
  sameUnobservedBrowserOnlyEnrollment, type BrowserOnlyInitialProofChallenge, type PendingBrowserOnlyEnrollment,
} from "./browser-only-pending-enrollment.js";
import {
  AUXILIARY_SLOT_AUTHORITY_KEY, matchesDurableBrowserOnlySlotAuthority, planBrowserOnlySlotAuthorityTransition,
  readBrowserOnlySlotAuthorityObservation, readBrowserOnlySlotAuthorityRecord, type BrowserOnlyEnrollmentSlotPolicy,
  isCurrentBrowserOnlyInitialEnrollmentPolicy, type BrowserOnlyInitialEnrollmentPolicy, type BrowserOnlySlotAdminSettings,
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
  browserOnlySlot?: BrowserOnlySlotAdminSettings | null;
  automaticViewer?: Readonly<{ origin: string; authority: Pick<BrowserOnlyViewerConsentAuthority, "readAutomaticPanel" | "configureAutomatic"> }>;
  runBrowserOnlyAuthorityMutation?<T>(commit: () => Promise<T>): Promise<T>;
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

type InitialEnrollmentDraft = Readonly<{
  version: 1;
  state: "pending" | "consumed";
  purpose: "browser-only-initial-enrollment";
  operationId: string;
  issuedAtMs: number;
  expiresAtMs: number;
  sessionStorageKey: string;
  credentialVersion: string;
  ownerUserId: string;
  slotRevision: number;
  keyFingerprint: string;
  publicKeySpkiDer: Uint8Array<ArrayBuffer>;
  pinExpiresAt: string;
  deploymentIngressSha256?: string;
}>;

type InitialEnrollmentDisplay = Readonly<{
  operationId: string;
  confirmationDigest: string;
  expiresAtMs: number;
  scope: BrowserOnlyConsentDisplay["scope"] & { slotRevision: number };
}>;

type SlotPreparationExpectation =
  Parameters<typeof planBrowserOnlySlotAuthorityTransition>[1]["expectedPrevious"];
type SlotAuthorityRecord = NonNullable<ReturnType<typeof planBrowserOnlySlotAuthorityTransition>>["next"];
type SlotPreparationScope = Omit<SlotAuthorityRecord, "version" | "state">;
type SlotAuthorityFlow = Readonly<
  { action: "approve"; origin: string; policy: BrowserOnlyEnrollmentSlotPolicy } |
  { action: "revoke"; origin: string }
>;
type SlotAuthorityAction = SlotAuthorityFlow["action"];

type SlotPreparationDisplay = Readonly<{
  action: SlotAuthorityAction;
  operationId: string;
  confirmationDigest: string;
  expiresAtMs: number;
  scope: SlotPreparationScope;
}>;

// A seal records timely observation, never a reusable approval or capability.
type SlotPreparationContent = SlotPreparationDisplay & Readonly<{
  version: 1;
  issuedAtMs: number;
  expectedPrevious: SlotPreparationExpectation;
  sessionStorageKey: string;
  credentialVersion: string;
}>;
type SlotPreparation = SlotPreparationContent & Readonly<
  { state: "pending" | "prepared"; preparedCommitObservedAtMs?: never } |
  { state: "sealed" | "consumed"; preparedCommitObservedAtMs: number }
>;
type SlotSealWitness = Readonly<{
  sealed: SlotPreparationContent & Readonly<{ state: "sealed"; preparedCommitObservedAtMs: number }>;
  sealCommitObservedAtMs: number;
}>;
type SlotStructuralOutcome = "approved" | "revoked" | "denied" | "unconfirmed";
type SlotStructuralDisposition = Readonly<{
  outcome: "approved" | "revoked";
  revision: number;
  currentState: "approved" | "revoked" | "absent" | "unavailable";
  currentRevision?: number;
}>;

const BROWSER_ONLY_SLOT_PREPARATION_KEY = "device-admin-browser-slot-preparation:v1:auxiliary";
const BROWSER_ONLY_SLOT_PREPARATION_MS = 120_000;

const BROWSER_ONLY_APPROVAL_KEY = "device-admin-browser-approval:v1:auxiliary";
const BROWSER_ONLY_INITIAL_ENROLLMENT_DRAFT_KEY = "device-admin-browser-initial-enrollment:v1:auxiliary";
const BROWSER_ONLY_ATTEMPT_LIMIT = 5;
const BROWSER_ONLY_ATTEMPT_WINDOW_MS = 60_000;

const COOKIE = "__Host-mcpv3-admin";
const CONNECTION_COOKIE = "__Host-mcpv3-vm2-connection";
type OwnerSessionSurface = "dashboard" | "vm2-connection";
const CONNECTION_SESSION_MS = 5 * 60_000;
const SESSION_MS = 60 * 60 * 1000;
const PAGE = "/admin/devices";
const JSON_PATH = "/admin/devices/data";
const AUDIT_PATH = "/admin/devices/audit";
const LOGOUT = "/admin/devices/logout";
const SLOT_AUTHORITY_PATH = "/admin/devices/browser-slot";

/** Internal structural slot operations. A trusted adapter must resolve the
 * owner session key; the service rechecks it and the pinned credential in
 * storage. No HTML, cookie parsing, request routing, or chat identity. */
export class BrowserOnlySlotAdmin {
  constructor(
    private readonly storage: AdminStorage,
    private readonly runAuthorityMutation?: AdminDependencies["runBrowserOnlyAuthorityMutation"],
  ) {}

  async prepare(sessionStorageKey: string, flow: SlotAuthorityFlow, operationId: unknown,
    confirmationDigest: unknown, password: unknown): Promise<boolean> {
    return (await this.sealSlotAuthorityAction(sessionStorageKey, flow, operationId, confirmationDigest, password)) !== null;
  }

  /** Read-only reconciliation for the retained consumed action and its original operation ID. */
  async disposition(
    sessionStorageKey: string, action: SlotAuthorityAction, operationId: unknown,
  ): Promise<SlotStructuralDisposition | null> {
    if ((action !== "approve" && action !== "revoke") || !isSlotOperationId(operationId)) return null;
    try {
      const transact = dashboardTransaction(this.storage);
      if (!sessionStorageKey || !transact) return null;
      return await transact(async tx => {
        const session = await tx.get<AdminSession>(sessionStorageKey);
        const row = readSlotPreparation(await tx.get<unknown>(slotPreparationKey(action)));
        if (!session || row?.state !== "consumed" || row.action !== action ||
            row.operationId !== operationId || row.scope.ownerUserId !== session.userId ||
            !(await currentVersionedBrowserOnlyOwnerSession(tx, sessionStorageKey, session.userId,
              session.credentialVersion, session.expiresAt))) return null;
        const disposition = { outcome: action === "approve" ? "approved" as const : "revoked" as const,
          revision: row.scope.revision };
        try {
          const observed = await readBrowserOnlySlotAuthorityObservation(tx);
          const current = readBrowserOnlySlotAuthorityRecord(observed);
          return current?.ownerUserId === session.userId
            ? { ...disposition, currentState: current.state, currentRevision: current.revision }
            : { ...disposition, currentState: observed === undefined ? "absent" : "unavailable" };
        } catch { return { ...disposition, currentState: "unavailable" }; }
      });
    } catch {
      return null;
    }
  }

  async begin(sessionStorageKey: string, flow: SlotAuthorityFlow): Promise<SlotPreparationDisplay | null> {
    try {
      const transact = dashboardTransaction(this.storage);
      if (!sessionStorageKey || !transact) return null;
      const operationId = crypto.randomUUID();
      const key = slotPreparationKey(flow.action);
      const selected = await transact(async tx => {
        const session = await tx.get<AdminSession>(sessionStorageKey);
        const issuedAtMs = Date.now();
        if (!session || !Number.isSafeInteger(issuedAtMs) || !Number.isSafeInteger(session.expiresAt)) return null;
        const expiresAtMs = Math.min(issuedAtMs + BROWSER_ONLY_SLOT_PREPARATION_MS, session.expiresAt);
        if (!(await currentVersionedBrowserOnlyOwnerSession(tx, sessionStorageKey, session.userId,
          session.credentialVersion, expiresAtMs))) return null;
        const active = await tx.get<unknown>(key);
        if (active !== undefined) {
          const previous = readSlotPreparation(active);
          if (!previous || previous.action !== flow.action || previous.expiresAtMs > issuedAtMs) return null;
        }
        const observed = await readBrowserOnlySlotAuthorityObservation(tx);
        const expectedPrevious: SlotPreparationExpectation = observed === undefined
          ? { kind: "absent" } : { kind: "present", record: observed };
        const next = await this.planChange(tx, flow, session.userId, observed, expectedPrevious);
        if (!next) return null;
        const scope = projectSlotScope(next);
        const draft = {
          version: 1 as const, state: "pending" as const, action: flow.action, operationId, sessionStorageKey,
          credentialVersion: session.credentialVersion, issuedAtMs, expiresAtMs, expectedPrevious, scope,
        };
        const confirmationDigest = await slotPreparationDigest(flow.origin, draft);
        if (!withinSlotWindow(Date.now(), issuedAtMs, expiresAtMs)) return null;
        await tx.put(key, { ...draft, confirmationDigest } satisfies SlotPreparation);
        return { action: flow.action, operationId, confirmationDigest, expiresAtMs, scope };
      });
      return selected && Date.now() < selected.expiresAtMs ? selected : null;
    } catch {
      return null;
    }
  }

  private async sealSlotAuthorityAction(
    sessionStorageKey: string, flow: SlotAuthorityFlow, operationId: unknown, confirmationDigest: unknown, password: unknown,
  ): Promise<SlotSealWitness | null> {
    if (!isSlotOperationId(operationId) || typeof confirmationDigest !== "string" ||
        confirmationDigest.length !== 64 || !/^[0-9a-f]{64}$/u.test(confirmationDigest) ||
        typeof password !== "string" || password.length === 0 || password.length > 2048) return null;
    try {
      const transact = dashboardTransaction(this.storage);
      if (!sessionStorageKey || !transact) return null;
      const key = slotPreparationKey(flow.action);
      const candidate = await transact(async tx => {
        const read = await this.currentSlotAuthorityIntent(tx, flow, sessionStorageKey, operationId,
          confirmationDigest, "pending");
        if (!read) return null;
        const { row } = read;
        const budgetKey = `device-admin-browser-slot-${flow.action}-budget:v1:auxiliary:${row.scope.ownerUserId}`;
        return await reserveBrowserOnlyPasswordAttempt(tx, budgetKey, row.expiresAtMs) ? row : null;
      });
      if (!candidate || Date.now() >= candidate.expiresAtMs ||
          !(await verifyPinnedOwnerPassword(this.storage, candidate.scope.ownerUserId,
            candidate.credentialVersion, password))) return null;

      const prepared = await transact(async tx => {
        const read = await this.currentSlotAuthorityIntent(tx, flow, sessionStorageKey, operationId,
          confirmationDigest, "pending");
        const decisionAtMs = Date.now();
        if (read?.row.state !== "pending" || read.row.credentialVersion !== candidate.credentialVersion ||
            !withinSlotWindow(decisionAtMs, read.row.issuedAtMs, read.row.expiresAtMs)) return null;
        const row = Object.freeze({ ...read.row, state: "prepared" as const });
        await tx.put(key, row satisfies SlotPreparation);
        return { row, decisionAtMs };
      });
      const preparedCommitObservedAtMs = Date.now();
      if (!prepared || !withinSlotWindow(preparedCommitObservedAtMs, prepared.decisionAtMs, prepared.row.expiresAtMs)) return null;
      // No durable readback can recreate the original prepare acknowledgement.
      const sealed = await transact(async tx => {
        const read = await this.currentSlotAuthorityIntent(tx, flow, sessionStorageKey, operationId,
          confirmationDigest, "prepared");
        const decisionAtMs = Date.now();
        if (read?.row.state !== "prepared" || read.row.credentialVersion !== prepared.row.credentialVersion ||
            read.row.issuedAtMs !== prepared.row.issuedAtMs || read.row.expiresAtMs !== prepared.row.expiresAtMs ||
            !withinSlotWindow(decisionAtMs, preparedCommitObservedAtMs, read.row.expiresAtMs)) return null;
        const row = Object.freeze({ ...read.row, state: "sealed" as const, preparedCommitObservedAtMs });
        await tx.put(key, row satisfies SlotPreparation);
        return { row, decisionAtMs };
      });
      const sealCommitObservedAtMs = Date.now();
      // An already sealed row or a late/unknown acknowledgement never becomes a fresh witness.
      return sealed && withinSlotWindow(sealCommitObservedAtMs, sealed.decisionAtMs, sealed.row.expiresAtMs)
        ? { sealed: sealed.row, sealCommitObservedAtMs } : null;
    } catch {
      return null;
    }
  }

  async confirm(
    sessionStorageKey: string, flow: SlotAuthorityFlow, operationId: unknown, confirmationDigest: unknown, password: unknown,
  ): Promise<SlotStructuralOutcome> {
    const witness = await this.sealSlotAuthorityAction(sessionStorageKey, flow, operationId, confirmationDigest, password);
    if (!witness) return "denied";
    const transact = dashboardTransaction(this.storage);
    if (!transact) return "denied";
    let attempted = false;
    try {
      const { sealed, sealCommitObservedAtMs } = witness;
      const commit = async (): Promise<SlotStructuralOutcome> => {
        const decision = await transact(async tx => {
          const read = await this.currentSlotAuthorityIntent(tx, flow, sealed.sessionStorageKey, sealed.operationId,
            sealed.confirmationDigest, "sealed");
          const decisionAtMs = Date.now();
          if (read?.row.state !== "sealed" || read.row.credentialVersion !== sealed.credentialVersion ||
              read.row.issuedAtMs !== sealed.issuedAtMs || read.row.expiresAtMs !== sealed.expiresAtMs ||
              read.row.preparedCommitObservedAtMs !== sealed.preparedCommitObservedAtMs ||
              !withinSlotWindow(decisionAtMs, sealCommitObservedAtMs, sealed.expiresAtMs)) return null;
          attempted = true;
          await tx.put(AUXILIARY_SLOT_AUTHORITY_KEY, read.next);
          await tx.put(slotPreparationKey(flow.action), { ...read.row, state: "consumed" } satisfies SlotPreparation);
          if (!withinSlotWindow(Date.now(), decisionAtMs, sealed.expiresAtMs)) {
            throw new Error("Structural authority window ended before transaction decision");
          }
          return { decisionAtMs, outcome: read.next.state };
        });
        if (!decision) return "denied";
        // The structural decision is atomic; observing its acknowledgement is
        // separate. Never retry a possibly committed action or infer admission.
        return withinSlotWindow(Date.now(), decision.decisionAtMs, sealed.expiresAtMs) ? decision.outcome : "unconfirmed";
      };
      return await (this.runAuthorityMutation?.(commit) ?? commit());
    } catch {
      return attempted ? "unconfirmed" : "denied";
    }
  }

  async planChange(
    tx: AdminStorage, flow: SlotAuthorityFlow, ownerUserId: string, observed: unknown,
    expectedPrevious: SlotPreparationExpectation,
  ): Promise<SlotAuthorityRecord | null> {
    const target = { confirmedOwnerUserId: ownerUserId, expectedPrevious };
    const plan = planBrowserOnlySlotAuthorityTransition(observed, flow.action === "approve"
      ? { ...target, action: "approve", policy: flow.policy } : { ...target, action: "revoke" });
    if (plan?.effect !== "change") return null;
    if (flow.action === "approve" && !(await new EdgeAccountStore(tx).hasNoBrowserOnlyGrantOrPin(plan.next.registrationId))) {
      return null;
    }
    return plan.next;
  }

  private async currentSlotAuthorityIntent(
    tx: AdminStorage, flow: SlotAuthorityFlow, sessionStorageKey: string, operationId: string, confirmationDigest: string,
    state: "pending" | "prepared" | "sealed",
  ): Promise<{ row: SlotPreparation; next: SlotAuthorityRecord } | null> {
    const row = readSlotPreparation(await tx.get<unknown>(slotPreparationKey(flow.action)));
    if (!row || row.state !== state || row.action !== flow.action || row.operationId !== operationId ||
        row.confirmationDigest !== confirmationDigest || row.sessionStorageKey !== sessionStorageKey ||
        !(await currentVersionedBrowserOnlyOwnerSession(tx, sessionStorageKey, row.scope.ownerUserId,
          row.credentialVersion, row.expiresAtMs))) return null;
    const next = await this.planChange(tx, flow, row.scope.ownerUserId,
      await readBrowserOnlySlotAuthorityObservation(tx), row.expectedPrevious);
    if (!next) return null;
    const scope = projectSlotScope(next);
    if (JSON.stringify(scope) !== JSON.stringify(row.scope) ||
        await slotPreparationDigest(flow.origin, { ...row, scope }) !== confirmationDigest ||
        !withinSlotWindow(Date.now(), row.issuedAtMs, row.expiresAtMs)) return null;
    return { row, next };
  }

}

async function currentVersionedBrowserOnlyOwnerSession(
  tx: AdminStorage, sessionStorageKey: string, ownerUserId: string, credentialVersion: string, deadline: number,
): Promise<boolean> {
  const session = await tx.get<AdminSession>(sessionStorageKey);
  if (session?.userId !== ownerUserId || session.credentialVersion !== credentialVersion ||
      !Number.isSafeInteger(session.expiresAt) || deadline > session.expiresAt) return false;
  if (await readPinnedOwnerCredentialVersion(tx, ownerUserId) !== credentialVersion ||
      (await new EdgeAccountStore(tx).getUser(ownerUserId))?.id !== ownerUserId) return false;
  return Date.now() < deadline;
}

export class DeviceAdminDashboard {
  private readonly slotAuthority: BrowserOnlySlotAdmin;

  constructor(private readonly storage: AdminStorage, private readonly deps: AdminDependencies,
    private readonly ownerSessionSurface: OwnerSessionSurface = "dashboard") {
    this.slotAuthority = new BrowserOnlySlotAdmin(storage, commit =>
      deps.runBrowserOnlyAuthorityMutation?.(commit) ?? commit());
  }

  async handle(request: Request): Promise<Response> {
    if (this.ownerSessionSurface !== "dashboard") return empty(404);
    const url = new URL(request.url);
    if (url.pathname === "/admin") {
      return new Response(null, { status: 303, headers: { location: PAGE, "cache-control": "no-store" } });
    }
    if (url.pathname === SLOT_AUTHORITY_PATH) return this.handleSlotAuthority(request, url);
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
      return page(session ? dashboardPage(await this.slotPanelCard(request) + await this.automaticViewerCard(request)) : loginPage(), 200);
    }
    if (request.method !== "POST") return empty(405);
    if (!sameOrigin(request, url) ||
        !(request.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) {
      return page(loginPage(false, true), 403);
    }
    if (session && this.deps.automaticViewer) return this.handleAutomaticViewerSwitch(request);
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
    const login = new URLSearchParams(body);
    if (this.deps.automaticViewer && login.has("action")) return empty(404);
    const password = login.get("owner_password") ?? "";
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


  private async automaticViewerCard(request: Request): Promise<string> {
    const capability = this.deps.automaticViewer;
    if (!capability) return "";
    const owner = await this.currentSlotPanelOwner(request, capability.origin);
    if (!owner) return "";
    const state = await capability.authority.readAutomaticPanel(owner);
    if (!state) return "";
    const enabled = state.enabled;
    const label = enabled ? "Desligar" : "Ligar";
    const observed = state.selection?.selection;
    const detail = observed ? "<p>Destino: " + slotEscape(observed.runtimeId) + " · Aba: " + slotEscape(observed.tabId) + "</p>"
      : "<p>Nenhuma aba autorizável está disponível no momento.</p>";
    const form = enabled || observed ? '<form method="post" action="' + PAGE + '">' +
      '<input type="hidden" name="action" value="browser_viewer_' + (enabled ? "off" : "on") + '">' +
      '<input type="hidden" name="revision" value="' + slotEscape(state.revision ?? "") + '">' +
      '<input type="hidden" name="selection_digest" value="' + slotEscape(enabled ? "" : state.confirmationDigest) + '">' +
      '<label>Senha da conta <input type="password" name="owner_password" maxlength="2048" autocomplete="current-password" required></label> ' +
      '<button class="button" type="submit">' + label + '</button></form>' : "";
    return '<section class="card"><h2>Visualização automática da VM2</h2><p>' +
      (enabled ? (observed ? "Ligada para a aba aprovada." : "Ligada, imagem pausada.") : "Desligada.") +
      '</p>' + detail + form + '</section>';
  }

  private async handleAutomaticViewerSwitch(request: Request): Promise<Response> {
    const capability = this.deps.automaticViewer;
    if (!capability || request.headers.get("sec-fetch-site") !== "same-origin") return empty(404);
    const owner = await this.currentSlotPanelOwner(request, capability.origin);
    if (!owner) return empty(404);
    const form = await readSlotForm(request);
    if (typeof form === "number") return empty(form);
    if (!hasFormFields(form, ["action", "revision", "selection_digest", "owner_password"])) return empty(400);
    const action = form.get("action");
    if (action !== "browser_viewer_on" && action !== "browser_viewer_off") return empty(400);
    const desired = action === "browser_viewer_on";
    const state = await capability.authority.readAutomaticPanel(owner);
    const password = form.get("owner_password");
    if (!state || state.enabled === desired || !password || form.get("revision") !== (state.revision ?? "") ||
        (desired ? !state.selection || form.get("selection_digest") !== state.confirmationDigest : form.get("selection_digest") !== "")) {
      return empty(409);
    }
    const panelToken = cookie(request);
    if (!panelToken) return empty(404);
    const panelKey = await sessionKey(panelToken);
    const result = await capability.authority.configureAutomatic(
      request, password, state.revision, desired ? state.selection : null,
      (tx, identity) => identity.userId === owner.userId && identity.credentialVersion === owner.credentialVersion
        ? currentVersionedBrowserOnlyOwnerSession(tx, panelKey, owner.userId, owner.credentialVersion, owner.expiresAt)
        : Promise.resolve(false),
    );
    return result ? new Response(null, { status: 303, headers: { ...commonHeaders, location: PAGE } }) : empty(409);
  }

  private async currentSlotPanelOwner(request: Request, origin: string): Promise<AdminSession | null> {
    try {
      if (new URL(request.url).origin !== origin) return null;
      const token = cookie(request);
      if (!token || !/^[0-9a-f]{64}$/u.test(token)) return null;
      const session = await this.readSession(request, false);
      return session && await currentVersionedBrowserOnlyOwnerSession(this.storage, await sessionKey(token),
        session.userId, session.credentialVersion, session.expiresAt) ? session : null;
    } catch { return null; }
  }

  private async slotPanelCard(request: Request): Promise<string> {
    const settings = this.deps.browserOnlySlot;
    if (!settings) return "";
    const owner = await this.currentSlotPanelOwner(request, settings.origin);
    if (!owner) return "";
    try {
      const observed = await readBrowserOnlySlotAuthorityObservation(this.storage);
      const current = readBrowserOnlySlotAuthorityRecord(observed);
      if (observed !== undefined && current?.ownerUserId !== owner.userId) return slotCard("Estado do slot indisponível.", false, false);
      const canRevoke = current?.state === "approved";
      const policy = settings.approvalPolicy;
      const canApprove = policy?.ownerUserId === owner.userId && Boolean(await this.slotAuthority.planChange(
        this.storage, { action: "approve", origin: settings.origin, policy }, owner.userId, observed,
        observed === undefined ? { kind: "absent" } : { kind: "present", record: observed },
      ));
      if (!current && !canApprove) return "";
      const state = current ? "Revisão " + current.revision + (canRevoke ? " autorizada." : " revogada.") : "Nenhuma revisão autorizada.";
      return slotCard(state, canApprove, canRevoke);
    } catch { return slotCard("Estado do slot indisponível.", false, false); }
  }

  private async handleSlotAuthority(request: Request, url: URL): Promise<Response> {
    const settings = this.deps.browserOnlySlot;
    if (!settings || !(await this.currentSlotPanelOwner(request, settings.origin))) return empty(404);
    if (request.method !== "POST" && request.method !== "GET") return empty(405);
    if (!(await readSlotPreparationSessionKey(request, settings.origin, request.method))) return empty(404);
    if (request.method === "GET") {
      if (!hasFormFields(url.searchParams, ["action", "operation_id"])) return empty(404);
      const action = url.searchParams.get("action");
      const operation = url.searchParams.get("operation_id");
      if ((action !== "approve" && action !== "revoke") || !isSlotOperationId(operation)) return empty(404);
      const disposition = await this.readBrowserOnlySlotAuthorityDisposition(request, settings.origin, action, operation);
      if (!disposition) return page(slotNotice("Não foi possível confirmar esta operação. Não repita automaticamente. Confira a revisão no painel."), 404);
      const result = disposition.outcome === "approved" ? "autorizada" : "revogada";
      const current = disposition.currentState === "approved" ? "autorizada" : "revogada";
      const detail = disposition.currentRevision !== undefined
        ? "Estado atual: revisão " + disposition.currentRevision + " " + current + "."
        : disposition.currentState === "absent" ? "Estado atual: sem registro atual." : "Estado do slot indisponível.";
      return page(slotNotice("Revisão " + disposition.revision + " " + result + ". " + detail), 200);
    }

    if (url.search || !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/iu.test(request.headers.get("content-type") ?? "")) return empty(400);
    const form = await readSlotForm(request);
    if (typeof form === "number") return empty(form);
    const action = form.get("action");
    if (action === "begin_approve" || action === "begin_revoke") {
      if (!hasFormFields(form, ["action"])) return empty(400);
      const display = action === "begin_approve"
        ? await this.beginBrowserOnlySlotAuthorityPreparation(request, settings.approvalPolicy)
        : await this.beginBrowserOnlySlotAuthorityRevocation(request, settings.origin);
      return display ? page(slotConfirmation(display), 200) : empty(404);
    }
    if ((action !== "approve" && action !== "revoke") ||
        !hasFormFields(form, ["action", "operation_id", "confirmation_digest", "owner_password"])) return empty(400);
    if (action === "approve" && !settings.approvalPolicy) return empty(404);
    const operation = form.get("operation_id");
    if (!isSlotOperationId(operation)) return empty(400);
    const digest = form.get("confirmation_digest");
    const password = form.get("owner_password");
    const result = action === "approve"
      ? await this.confirmBrowserOnlySlotAuthority(request, settings.approvalPolicy, operation, digest, password)
      : await this.confirmBrowserOnlySlotAuthorityRevocation(request, settings.origin, operation, digest, password);
    if (result === "denied") return page(slotNotice("Não foi possível confirmar. Confira a senha e o prazo da confirmação."), 403);
    // Confirmed and ambiguous commits both go to a fresh read-only check. Never re-submit these forms.
    const location = SLOT_AUTHORITY_PATH + "?" + new URLSearchParams({ action, operation_id: operation });
    return new Response(null, { status: 303, headers: { ...commonHeaders, location } });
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

  /** A dedicated, short owner session. It cannot grant legacy admin, Viewer,
   * site or connector authority. State is stored only after real owner authentication. */
  async beginBrowserOnlyConnectionSession(request: Request, slot: BrowserOnlyEnrollmentSlotPolicy, password: unknown): Promise<string | null> {
    if (this.ownerSessionSurface !== "vm2-connection" || request.method !== "POST" ||
        new URL(request.url).origin !== slot.origin || request.headers.get("origin") !== slot.origin ||
        request.headers.get("sec-fetch-site") !== "same-origin" || typeof password !== "string" ||
        password.length === 0 || password.length > 2048) return null;
    try {
      const transact = dashboardTransaction(this.storage);
      if (!transact) return null;
      const expiresAt = Date.now() + CONNECTION_SESSION_MS;
      const budgetKey = "browser-only-connection-login-budget:v1:" + slot.ownerUserId;
      if (!await transact(tx => reserveBrowserOnlyPasswordAttempt(tx, budgetKey, expiresAt))) return null;
      const identity = await this.deps.authenticate(password);
      if (!identity || identity.userId !== slot.ownerUserId || Date.now() >= expiresAt) return null;
      const token = randomToken();
      const key = await sessionKey(token, this.ownerSessionSurface);
      const committed = await transact(async tx => {
        if ((await EdgeAccountStore.readUser(tx, slot.ownerUserId))?.id !== slot.ownerUserId ||
            !(await verifyPinnedOwnerPassword(tx, slot.ownerUserId, identity.credentialVersion, password)) ||
            Date.now() >= expiresAt || await tx.get<unknown>(key) !== undefined) return false;
        await tx.put(key, { ...identity, expiresAt } satisfies AdminSession);
        return true;
      });
      if (!committed || !(await currentVersionedBrowserOnlyOwnerSession(this.storage, key, identity.userId,
        identity.credentialVersion, expiresAt))) return null;
      return CONNECTION_COOKIE + "=" + token + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" +
        Math.floor((expiresAt - Date.now()) / 1000);
    } catch { return null; }
  }

  async hasBrowserOnlyConnectionSession(request: Request, slot: BrowserOnlyEnrollmentSlotPolicy): Promise<boolean> {
    if (this.ownerSessionSurface !== "vm2-connection") return false;
    try {
      const method = request.method === "GET" ? "GET" : "POST";
      const key = await this.readOperationSessionKey(request, slot.origin, method);
      const session = key && await this.readSession(request, false);
      return !!(key && session && await currentVersionedBrowserOnlyOwnerSession(this.storage, key,
        slot.ownerUserId, session.credentialVersion, session.expiresAt));
    } catch { return false; }
  }

  /** Transaction-scoped setup authentication, not approval for another capability. */
  async readBrowserOnlyConnectionOwner(tx: AdminStorage, request: Request, slot: BrowserOnlyEnrollmentSlotPolicy) {
    if (this.ownerSessionSurface !== "vm2-connection" || request.signal.aborted ||
        (request.method !== "GET" && request.method !== "POST")) return null;
    const sessionStorageKey = await this.readOperationSessionKey(request, slot.origin, request.method);
    const row = sessionStorageKey ? await tx.get<AdminSession>(sessionStorageKey) : null;
    if (!sessionStorageKey || !row || !await currentVersionedBrowserOnlyOwnerSession(tx, sessionStorageKey,
      slot.ownerUserId, row.credentialVersion, row.expiresAt) || request.signal.aborted) return null;
    return { sessionStorageKey, userId: row.userId, credentialVersion: row.credentialVersion, expiresAt: row.expiresAt };
  }

  private readOperationSessionKey(request: Request, origin: string, method: "GET" | "POST" = "POST") {
    return readSlotPreparationSessionKey(request, origin, method, this.ownerSessionSurface);
  }

  /** Creates a bound structural draft without granting access. */
  async beginBrowserOnlySlotAuthorityPreparation(
    request: Request, policy: BrowserOnlyEnrollmentSlotPolicy | null,
  ): Promise<SlotPreparationDisplay | null> {
    return policy ? this.withSlotSession(request, policy.origin, "POST", null, session =>
      this.slotAuthority.begin(session, { action: "approve", origin: policy.origin, policy })) : null;
  }

  /** Revocation is a separate deliberate act; no slot policy or live VM is required. */
  async beginBrowserOnlySlotAuthorityRevocation(request: Request, trustedOrigin: string): Promise<SlotPreparationDisplay | null> {
    return this.withSlotSession(request, trustedOrigin, "POST", null, session =>
      this.slotAuthority.begin(session, { action: "revoke", origin: trustedOrigin }));
  }

  /** Keeps the existing inert sealing operation; its boolean cannot be used to finalize. */
  async confirmBrowserOnlySlotAuthorityPreparation(
    request: Request, policy: BrowserOnlyEnrollmentSlotPolicy | null,
    operationId: unknown, confirmationDigest: unknown, password: unknown,
  ): Promise<boolean> {
    return policy !== null && this.withSlotSession(request, policy.origin, "POST", false, session =>
      this.slotAuthority.prepare(session, { action: "approve", origin: policy.origin, policy },
        operationId, confirmationDigest, password));
  }

  async confirmBrowserOnlySlotAuthority(
    request: Request, policy: BrowserOnlyEnrollmentSlotPolicy | null,
    operationId: unknown, confirmationDigest: unknown, password: unknown,
  ): Promise<SlotStructuralOutcome> {
    return policy ? this.withSlotSession<SlotStructuralOutcome>(request, policy.origin, "POST", "denied", session =>
      this.slotAuthority.confirm(session, { action: "approve", origin: policy.origin, policy },
        operationId, confirmationDigest, password)) : "denied";
  }

  async confirmBrowserOnlySlotAuthorityRevocation(
    request: Request, trustedOrigin: string,
    operationId: unknown, confirmationDigest: unknown, password: unknown,
  ): Promise<SlotStructuralOutcome> {
    return this.withSlotSession<SlotStructuralOutcome>(request, trustedOrigin, "POST", "denied", session =>
      this.slotAuthority.confirm(session, { action: "revoke", origin: trustedOrigin },
        operationId, confirmationDigest, password));
  }

  /** Reconciles the existing operation ID without resubmitting it. */
  async readBrowserOnlySlotAuthorityDisposition(
    request: Request, trustedOrigin: string, action: SlotAuthorityAction, operationId: unknown,
  ): Promise<SlotStructuralDisposition | null> {
    return this.withSlotSession(request, trustedOrigin, "GET", null, session =>
      this.slotAuthority.disposition(session, action, operationId));
  }

  private async withSlotSession<T>(request: Request, origin: string, method: "GET" | "POST", unavailable: T,
    action: (sessionStorageKey: string) => Promise<T>): Promise<T> {
    try {
      const session = await this.readOperationSessionKey(request, origin, method);
      return session ? await action(session) : unavailable;
    } catch {
      return unavailable;
    }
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
   * Records the exact candidate displayed to the owner. Neither this internal
   * action nor its pending draft asserts that the VM possesses the key.
   */
  async beginBrowserOnlyInitialEnrollment(
    request: Request, policy: BrowserOnlyInitialEnrollmentPolicy | null,
    publicKeySpkiDer: unknown, keyFingerprint: unknown,
  ): Promise<InitialEnrollmentDisplay | null> {
    if (!isCurrentBrowserOnlyInitialEnrollmentPolicy(policy) || typeof keyFingerprint !== "string") return null;
    try {
      const transact = dashboardTransaction(this.storage);
      const sessionStorageKey = await this.readOperationSessionKey(request, policy.slot.origin);
      const session = sessionStorageKey && await this.readSession(request, false);
      if (!transact || !sessionStorageKey || !session || session.userId !== policy.slot.ownerUserId) return null;
      const spki = await validateCanonicalBrowserOnlyPublicKey(publicKeySpkiDer, keyFingerprint);
      if (!spki) return null;
      const ingress = policy.deploymentIngress;
      if (ingress && (!ingress.stillConfigured() || ingress.keyFingerprint !== keyFingerprint)) return null;
      const issuedAtMs = Date.now();
      const draft: InitialEnrollmentDraft = {
        version: 1, state: "pending", purpose: "browser-only-initial-enrollment",
        // Protected setup already commits to this one enrollment operation.
        operationId: ingress?.enrollmentOperationId ?? crypto.randomUUID(), issuedAtMs,
        expiresAtMs: Math.min(issuedAtMs + BROWSER_ONLY_SLOT_PREPARATION_MS, session.expiresAt, Date.parse(policy.expiresAt)),
        sessionStorageKey, credentialVersion: session.credentialVersion, ownerUserId: session.userId,
        slotRevision: policy.slot.revision, keyFingerprint, publicKeySpkiDer: spki, pinExpiresAt: policy.expiresAt,
        ...(ingress ? { deploymentIngressSha256: ingress.ingressSha256 } : {}),
      };
      const snapshot = await this.initialEnrollmentSnapshot(request, policy, draft);
      if (!snapshot) return null;
      const stored = await transact(async tx => {
        if (!(await this.currentInitialEnrollmentAuthority(tx, policy, draft))) return false;
        const previous = await tx.get<unknown>(BROWSER_ONLY_INITIAL_ENROLLMENT_DRAFT_KEY);
        if (previous !== undefined) {
          const old = readInitialEnrollmentDraft(previous);
          if (!old || old.state !== "pending" || old.ownerUserId !== draft.ownerUserId || old.expiresAtMs > issuedAtMs) return false;
        }
        if (!withinSlotWindow(Date.now(), issuedAtMs, draft.expiresAtMs)) return false;
        await tx.put(BROWSER_ONLY_INITIAL_ENROLLMENT_DRAFT_KEY, draft);
        return true;
      });
      return stored && withinSlotWindow(Date.now(), issuedAtMs, draft.expiresAtMs) ? {
        operationId: draft.operationId, confirmationDigest: snapshot.initialDigest, expiresAtMs: draft.expiresAtMs,
        scope: Object.freeze({ ...snapshot.display.scope, slotRevision: draft.slotRevision }),
      } : null;
    } catch { return null; }
  }

  /** Uses only a receipt freshly acknowledged in this call. This never admits a host. */
  async confirmBrowserOnlyInitialEnrollment(
    request: Request, policy: BrowserOnlyInitialEnrollmentPolicy | null,
    operationId: unknown, confirmationDigest: unknown, password: unknown, expectedFingerprint?: string,
  ): Promise<"recorded" | "denied" | "unconfirmed"> {
    if (!isCurrentBrowserOnlyInitialEnrollmentPolicy(policy) ||
        !isSlotOperationId(operationId) || typeof confirmationDigest !== "string" ||
        !/^[0-9a-f]{64}$/u.test(confirmationDigest)) return "denied";
    let attempted = false;
    try {
      const transact = dashboardTransaction(this.storage);
      if (!transact || !(await this.readOperationSessionKey(request, policy.slot.origin))) return "denied";
      const draft = readInitialEnrollmentDraft(await this.storage.get<unknown>(BROWSER_ONLY_INITIAL_ENROLLMENT_DRAFT_KEY));
      if (!draft || draft.state !== "pending" || draft.operationId !== operationId ||
          (this.ownerSessionSurface === "vm2-connection" && draft.keyFingerprint !== expectedFingerprint)) return "denied";
      const snapshot = await this.initialEnrollmentSnapshot(request, policy, draft);
      if (!snapshot || snapshot.initialDigest !== confirmationDigest ||
          !(await new EdgeAccountStore(this.storage).hasNoBrowserOnlyGrantOrPin(policy.slot.registrationId))) return "denied";

      if (!(await this.recordBrowserOnlyEnrollmentApproval(request, policy.slot, snapshot.intent,
        snapshot.display.confirmationDigest, password))) return "denied";
      const receiptObservedAtMs = Date.now();
      if (!withinSlotWindow(receiptObservedAtMs, draft.issuedAtMs, draft.expiresAtMs)) return "denied";

      const recorded = await transact(async tx => {
        const live = readInitialEnrollmentDraft(await tx.get<unknown>(BROWSER_ONLY_INITIAL_ENROLLMENT_DRAFT_KEY));
        if (!live || !sameInitialEnrollmentDraft(live, draft) || !(await this.currentInitialEnrollmentAuthority(tx, policy, live))) return null;
        const receipt = await tx.get<unknown>(BROWSER_ONLY_APPROVAL_KEY);
        if (!matchesInitialEnrollmentReceipt(receipt, live, snapshot.display, receiptObservedAtMs)) return null;
        const now = Date.now();
        if (!withinSlotWindow(now, receiptObservedAtMs, live.expiresAtMs)) return null;
        const { ownerUserId, slotId, revision, registrationId, runtimeId, audience, purpose } = policy.slot;
        const record: PendingBrowserOnlyEnrollment = {
          version: 2, state: "pending-possession", operationId, recordedAtMs: now,
          confirmationExpiresAtMs: live.expiresAtMs,
          binding: { ownerUserId, slotId, slotRevision: revision, registrationId, runtimeId, audience, purpose },
          grant: { routeClass: "browser-only", expiresAt: policy.expiresAt },
          pin: { keyVersion: 1, keyFingerprint: live.keyFingerprint, publicKeySpkiDer: live.publicKeySpkiDer },
        };
        attempted = true;
        await tx.put(pendingBrowserOnlyEnrollmentKey(registrationId), record);
        await tx.put(BROWSER_ONLY_INITIAL_ENROLLMENT_DRAFT_KEY, { ...live, state: "consumed" } satisfies InitialEnrollmentDraft);
        await tx.put(BROWSER_ONLY_APPROVAL_KEY, { ...receipt, consumedAtMs: now });
        if (!withinSlotWindow(Date.now(), now, live.expiresAtMs)) throw new Error("Initial enrollment decision window ended");
        return record;
      });
      const observedAtMs = Date.now();
      if (!recorded) return "denied";
      return await this.witnessInitialEnrollmentCommit(transact, policy, draft,
        snapshot.display, recorded, observedAtMs) ? "recorded" : "unconfirmed";
    } catch { return attempted ? "unconfirmed" : "denied"; }
  }

  /** Read-only administrative reconciliation; no stored row or GET can mark an ACK. */
  async readBrowserOnlyInitialEnrollmentDisposition(
    request: Request, slot: BrowserOnlyEnrollmentSlotPolicy | null, operationId: unknown,
    connection?: Readonly<{ policy: BrowserOnlyInitialEnrollmentPolicy; keyFingerprint: string }>,
  ): Promise<Readonly<{ outcome: "observed" | "unconfirmed" | "stale"; slotRevision: number }> | null> {
    if (!slot || !isSlotOperationId(operationId)) return null;
    try {
      const key = await this.readOperationSessionKey(request, slot.origin, "GET");
      const transact = dashboardTransaction(this.storage);
      if (!key || !transact) return null;
      return await transact(async tx => {
        const session = await tx.get<AdminSession>(key);
        if (!session || !(await currentVersionedBrowserOnlyOwnerSession(tx, key, slot.ownerUserId,
          session.credentialVersion, session.expiresAt))) return null;
        const record = await readPendingBrowserOnlyEnrollment(
          await tx.get<unknown>(pendingBrowserOnlyEnrollmentKey(slot.registrationId)), slot);
        if (!record || record.operationId !== operationId) return null;
        const isConnection = this.ownerSessionSurface === "vm2-connection";
        const current = await matchesDurableBrowserOnlySlotAuthority(tx, slot) &&
          record.binding.slotRevision === slot.revision && Date.now() < Date.parse(record.grant.expiresAt) &&
          (!isConnection || (connection?.policy.slot === slot && isCurrentBrowserOnlyInitialEnrollmentPolicy(connection.policy) &&
            record.grant.expiresAt === connection.policy.expiresAt && record.pin.keyFingerprint === connection.keyFingerprint &&
            (!record.commitObservation ||
              (await readCurrentObservedBrowserOnlyEnrollment(tx, connection.policy))?.operationId === operationId)));
        return { outcome: current ? record.commitObservation ? "observed" : "unconfirmed" : "stale",
          slotRevision: record.binding.slotRevision };
      });
    } catch { return null; }
  }

  /** Initial owner-side reservation only, not authentication of a host or admission. */
  async issueBrowserOnlyInitialProofChallenge(
    request: Request, policy: BrowserOnlyInitialEnrollmentPolicy | null, operationId: unknown,
  ): Promise<BrowserOnlyInitialProofChallenge | null> {
    if (!isCurrentBrowserOnlyInitialEnrollmentPolicy(policy) || !isSlotOperationId(operationId)) return null;
    try {
      const transact = dashboardTransaction(this.storage);
      const key = await this.readOperationSessionKey(request, policy.slot.origin);
      if (!key || !transact) return null;
      const { slot, expiresAt } = policy;
      const challenge = await transact(async tx => {
        const session = await tx.get<AdminSession>(key);
        if (!session || !(await this.currentBrowserOnlyApprovalSession(tx, key, slot,
          session.credentialVersion, session.expiresAt))) return null;
        const record = await readPendingBrowserOnlyEnrollment(
          await tx.get<unknown>(pendingBrowserOnlyEnrollmentKey(slot.registrationId)), slot);
        if (!record || record.commitObservation?.credentialVersion !== session.credentialVersion ||
            record.operationId !== operationId || record.binding.slotRevision !== slot.revision ||
            record.grant.expiresAt !== expiresAt) return null;
        // Once the pinned host starts issuing, the legacy owner-side issuer
        // must never overwrite or reset its durable generation cursor.
        if (await tx.get<unknown>(browserOnlyChallengeRequestLedgerKey(slot.registrationId)) !== undefined ||
            await tx.get<unknown>(browserOnlyAuthenticatedProofChallengeKey(slot.registrationId)) !== undefined) return null;
        const challengeKey = browserOnlyInitialProofChallengeKey(slot.registrationId);
        const previous = await tx.get<unknown>(challengeKey);
        const proposed = planBrowserOnlyInitialProofChallenge(record, previous, Date.now(),
          Math.min(session.expiresAt, Date.parse(expiresAt)));
        if (!proposed) return null;
        await tx.put(challengeKey, proposed);
        if (!withinSlotWindow(Date.now(), proposed.issuedAtMs, proposed.expiresAtMs)) throw new Error("Initial challenge window ended");
        return proposed;
      });
      return challenge && withinSlotWindow(Date.now(), challenge.issuedAtMs, challenge.expiresAtMs) ? challenge : null;
    } catch { return null; }
  }

  private async witnessInitialEnrollmentCommit(
    transact: NonNullable<ReturnType<typeof dashboardTransaction>>, policy: BrowserOnlyInitialEnrollmentPolicy,
    draft: InitialEnrollmentDraft, display: BrowserOnlyConsentDisplay, record: PendingBrowserOnlyEnrollment,
    observedAtMs: number,
  ): Promise<boolean> {
    if (!withinSlotWindow(observedAtMs, record.recordedAtMs, draft.expiresAtMs)) return false;
    const markedAtMs = await transact(async tx => {
      const draftAtCommit = readInitialEnrollmentDraft(await tx.get<unknown>(BROWSER_ONLY_INITIAL_ENROLLMENT_DRAFT_KEY));
      if (!draftAtCommit || !sameInitialEnrollmentDraft(draftAtCommit, { ...draft, state: "consumed" }) ||
          !isCurrentBrowserOnlyInitialEnrollmentPolicy(policy) || !matchesInitialEnrollmentIngress(policy, draft) ||
          !(await this.currentBrowserOnlyApprovalSession(tx, draft.sessionStorageKey, policy.slot,
            draft.credentialVersion, draft.expiresAtMs))) return null;
      const receipt = await tx.get<BrowserOnlyEnrollmentReceipt & { consumedAtMs: number }>(BROWSER_ONLY_APPROVAL_KEY);
      if (!receipt) return null;
      const { consumedAtMs, ...unconsumedFields } = receipt;
      if (consumedAtMs !== record.recordedAtMs || !matchesInitialEnrollmentReceipt(unconsumedFields, draft, display, record.recordedAtMs)) return null;
      const enrollmentKey = pendingBrowserOnlyEnrollmentKey(policy.slot.registrationId);
      const current = await readPendingBrowserOnlyEnrollment(await tx.get<unknown>(enrollmentKey), policy.slot);
      if (!current || !sameUnobservedBrowserOnlyEnrollment(current, record)) return null;
      const now = Date.now();
      if (!withinSlotWindow(now, observedAtMs, draft.expiresAtMs)) return null;
      await tx.put(enrollmentKey, { ...current, commitObservation: { observedAtMs, credentialVersion: draft.credentialVersion } } satisfies PendingBrowserOnlyEnrollment);
      if (!withinSlotWindow(Date.now(), now, draft.expiresAtMs)) throw new Error("Initial enrollment witness window ended");
      return now;
    });
    return markedAtMs !== null && withinSlotWindow(Date.now(), markedAtMs, draft.expiresAtMs);
  }

  private async currentInitialEnrollmentAuthority(
    tx: AdminStorage, policy: BrowserOnlyInitialEnrollmentPolicy, draft: InitialEnrollmentDraft,
  ): Promise<boolean> {
    return isCurrentBrowserOnlyInitialEnrollmentPolicy(policy) && draft.ownerUserId === policy.slot.ownerUserId &&
      draft.slotRevision === policy.slot.revision && draft.pinExpiresAt === policy.expiresAt &&
      matchesInitialEnrollmentIngress(policy, draft) &&
      await this.currentBrowserOnlyApprovalSession(tx, draft.sessionStorageKey, policy.slot,
        draft.credentialVersion, draft.expiresAtMs) &&
      await new EdgeAccountStore(tx).hasNoBrowserOnlyGrantOrPin(policy.slot.registrationId);
  }

  private async initialEnrollmentSnapshot(
    request: Request, policy: BrowserOnlyInitialEnrollmentPolicy, draft: InitialEnrollmentDraft,
  ): Promise<{ intent: BrowserOnlyConsentIntent; display: BrowserOnlyConsentDisplay; initialDigest: string } | null> {
    if (draft.state !== "pending" || draft.ownerUserId !== policy.slot.ownerUserId ||
        draft.slotRevision !== policy.slot.revision || draft.pinExpiresAt !== policy.expiresAt ||
        !matchesInitialEnrollmentIngress(policy, draft) ||
        !(await validateCanonicalBrowserOnlyPublicKey(draft.publicKeySpkiDer, draft.keyFingerprint))) return null;
    const { ownerUserId, registrationId, runtimeId, slotId, purpose, audience } = policy.slot;
    const intent: BrowserOnlyConsentIntent = {
      operationId: draft.operationId, issuedAtMs: draft.issuedAtMs, expiresAtMs: draft.expiresAtMs,
      proposal: { expectedKeyVersion: null, next: { version: 2, ownerUserId, registrationId, runtimeId,
        auxiliaryInventoryId: slotId, purpose, audience, keyVersion: 1, keyFingerprint: draft.keyFingerprint,
        expiresAt: draft.pinExpiresAt, publicKeySpkiDer: draft.publicKeySpkiDer } },
    };
    const snapshot = await this.browserOnlyEnrollmentSnapshot(request, policy.slot, intent);
    if (!snapshot || snapshot.sessionStorageKey !== draft.sessionStorageKey ||
        snapshot.credentialVersion !== draft.credentialVersion) return null;
    const initialDigest = await hashHex(JSON.stringify([draft.purpose, snapshot.display.confirmationDigest,
      ...(draft.deploymentIngressSha256 ? [draft.deploymentIngressSha256] : []),
    ]));
    return { intent, display: snapshot.display, initialDigest };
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
      currentVersionedBrowserOnlyOwnerSession(tx, sessionStorageKey, policy.ownerUserId, credentialVersion, deadline);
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
    const token = cookie(request, this.ownerSessionSurface);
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
    const sessionStorageKey = await sessionKey(token, this.ownerSessionSurface);
    const confirmationDigest = await hashHex(JSON.stringify([
      "browser-only-owner-consent:v1", trustedOrigin, sessionStorageKey,
      session.credentialVersion, issuedAtMs, expiresAtMs, scope,
    ]));
    const finished = Date.now();
    return finished < now || finished >= expiresAtMs ? null :
      { display: Object.freeze({ scope, confirmationDigest, expiresAtMs }), credentialVersion: session.credentialVersion, sessionStorageKey };
  }

  private async readSession(request: Request, clearInvalid = true): Promise<AdminSession | null> {
    const token = cookie(request, this.ownerSessionSurface);
    if (!token || !/^[0-9a-f]{64}$/u.test(token)) return null;
    const key = await sessionKey(token, this.ownerSessionSurface);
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

export function dashboardTransaction(storage: AdminStorage): (<T>(action: (tx: AdminStorage) => Promise<T>) => Promise<T>) | null {
  const method = (storage as { transaction?: unknown }).transaction;
  return typeof method === "function" ? method.bind(storage) as
    <T>(action: (tx: AdminStorage) => Promise<T>) => Promise<T> : null;
}

export async function reserveBrowserOnlyPasswordAttempt(tx: AdminStorage, key: string, deadline: number): Promise<boolean> {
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

function exactInitialFields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function matchesInitialEnrollmentIngress(policy: BrowserOnlyInitialEnrollmentPolicy, draft: InitialEnrollmentDraft): boolean {
  const ingress = policy.deploymentIngress;
  return ingress ? ingress.stillConfigured() && draft.operationId === ingress.enrollmentOperationId &&
    draft.keyFingerprint === ingress.keyFingerprint && draft.deploymentIngressSha256 === ingress.ingressSha256 :
    draft.deploymentIngressSha256 === undefined;
}

function readInitialEnrollmentDraft(value: unknown): InitialEnrollmentDraft | null {
  const fields = ["version", "state", "purpose", "operationId", "issuedAtMs", "expiresAtMs",
    "sessionStorageKey", "credentialVersion", "ownerUserId", "slotRevision", "keyFingerprint", "publicKeySpkiDer", "pinExpiresAt"];
  if (!exactInitialFields(value, fields) && !exactInitialFields(value, [...fields, "deploymentIngressSha256"])) return null;
  const draft = value as InitialEnrollmentDraft;
  if (draft.version !== 1 || (draft.state !== "pending" && draft.state !== "consumed") ||
      draft.purpose !== "browser-only-initial-enrollment" || !isSlotOperationId(draft.operationId) ||
      !Number.isSafeInteger(draft.issuedAtMs) || draft.issuedAtMs > Date.now() ||
      !Number.isSafeInteger(draft.expiresAtMs) || draft.expiresAtMs <= draft.issuedAtMs ||
      draft.expiresAtMs - draft.issuedAtMs > BROWSER_ONLY_SLOT_PREPARATION_MS ||
      typeof draft.sessionStorageKey !== "string" || typeof draft.credentialVersion !== "string" ||
      typeof draft.ownerUserId !== "string" || !Number.isSafeInteger(draft.slotRevision) || draft.slotRevision < 1 ||
      typeof draft.keyFingerprint !== "string" || !/^[0-9a-f]{64}$/u.test(draft.keyFingerprint) ||
      !(draft.publicKeySpkiDer instanceof Uint8Array) || draft.publicKeySpkiDer.byteLength !== 44 ||
      typeof draft.pinExpiresAt !== "string" ||
      (Object.hasOwn(draft, "deploymentIngressSha256") && (typeof draft.deploymentIngressSha256 !== "string" ||
        !/^[0-9a-f]{64}$/u.test(draft.deploymentIngressSha256)))) return null;
  return draft;
}

function sameExactInitialFields(value: unknown, expected: Record<string, unknown>): boolean {
  return exactInitialFields(value, Object.keys(expected)) && Object.keys(expected).every(key => value[key] === expected[key]);
}

function sameInitialEnrollmentDraft(live: InitialEnrollmentDraft, previous: InitialEnrollmentDraft): boolean {
  return sameExactInitialFields(live, { ...previous, publicKeySpkiDer: live.publicKeySpkiDer }) &&
    live.publicKeySpkiDer.every((byte, index) => previous.publicKeySpkiDer[index] === byte);
}

function matchesInitialEnrollmentReceipt(
  value: unknown, draft: InitialEnrollmentDraft, display: BrowserOnlyConsentDisplay, observedAtMs: number,
): value is BrowserOnlyEnrollmentReceipt {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const { scope, approvedAtMs } = value as BrowserOnlyEnrollmentReceipt;
  return withinSlotWindow(approvedAtMs, draft.issuedAtMs, draft.expiresAtMs) && approvedAtMs <= observedAtMs &&
    sameExactInitialFields(scope, display.scope) &&
    sameExactInitialFields(value, { version: 1, slotId: "auxiliary", configurationRevision: draft.slotRevision,
      scope, confirmationDigest: display.confirmationDigest, sessionStorageKey: draft.sessionStorageKey,
      credentialVersion: draft.credentialVersion, approvedAtMs, expiresAtMs: draft.expiresAtMs });
}

function slotPreparationKey(action: SlotAuthorityAction): string {
  return action === "approve" ? BROWSER_ONLY_SLOT_PREPARATION_KEY : "device-admin-browser-slot-revocation:v1:auxiliary";
}

function projectSlotScope(next: SlotAuthorityRecord): SlotPreparationScope {
  const { version: _version, state: _state, ...scope } = next;
  return Object.freeze(scope);
}

function withinSlotWindow(now: number, lowerBound: number, expiresAtMs: number): boolean {
  return Number.isSafeInteger(now) && now >= lowerBound && now < expiresAtMs;
}

function isSlotOperationId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
}

async function readSlotPreparationSessionKey(request: Request, origin: string, method: "GET" | "POST" = "POST",
  surface: OwnerSessionSurface = "dashboard"): Promise<string | null> {
  const trusted = new URL(origin);
  if (trusted.origin !== origin || trusted.protocol !== "https:" || request.method !== method ||
      request.headers.get("sec-fetch-site") !== "same-origin" || new URL(request.url).origin !== origin ||
      (method === "POST" && request.headers.get("origin") !== origin)) return null;
  const token = cookie(request, surface);
  return token && token.length === 64 && /^[0-9a-f]{64}$/u.test(token) ? sessionKey(token, surface) : null;
}

function readSlotPreparation(value: unknown): SlotPreparation | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const fields = ["version", "state", "action", "operationId", "confirmationDigest", "expiresAtMs", "scope",
    "issuedAtMs", "expectedPrevious", "sessionStorageKey", "credentialVersion"];
  const row = value as SlotPreparation;
  if (row.state === "sealed" || row.state === "consumed") fields.push("preparedCommitObservedAtMs");
  if (Object.keys(value).length !== fields.length || !fields.every(key => Object.hasOwn(value, key))) return null;
  if (row.version !== 1 || (row.state !== "pending" && row.state !== "prepared" && row.state !== "sealed" &&
      row.state !== "consumed") || (row.action !== "approve" && row.action !== "revoke") || !isSlotOperationId(row.operationId) ||
      typeof row.confirmationDigest !== "string" || row.confirmationDigest.length !== 64 ||
      !/^[0-9a-f]{64}$/u.test(row.confirmationDigest) || !Number.isSafeInteger(row.expiresAtMs) ||
      !Number.isSafeInteger(row.issuedAtMs) || row.issuedAtMs > Date.now() ||
      row.issuedAtMs >= row.expiresAtMs || row.expiresAtMs - row.issuedAtMs > BROWSER_ONLY_SLOT_PREPARATION_MS ||
      typeof row.sessionStorageKey !== "string" || typeof row.credentialVersion !== "string" ||
      row.credentialVersion.length !== 36 || row.scope === null || typeof row.scope !== "object" ||
      row.expectedPrevious === null || typeof row.expectedPrevious !== "object") return null;
  if ((row.state === "sealed" || row.state === "consumed") && (!Number.isSafeInteger(row.preparedCommitObservedAtMs) ||
      row.preparedCommitObservedAtMs < row.issuedAtMs || row.preparedCommitObservedAtMs >= row.expiresAtMs ||
      row.preparedCommitObservedAtMs > Date.now())) return null;
  return row;
}

function slotPreparationDigest(origin: string, intent: Omit<SlotPreparationContent, "confirmationDigest">): Promise<string> {
  return hashHex(JSON.stringify(["browser-only-slot-authority-preparation:v1", origin,
    intent.action, intent.operationId, intent.sessionStorageKey, intent.credentialVersion,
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
function cookie(request: Request, surface: OwnerSessionSurface = "dashboard"): string | undefined {
  const name = surface === "dashboard" ? COOKIE : CONNECTION_COOKIE;
  const matches = request.headers.get("cookie")?.split(";").map(value => value.trim())
    .filter(value => value.startsWith(name + "="));
  if (surface === "vm2-connection" && matches?.length !== 1) return undefined;
  return matches?.[0]?.slice(name.length + 1);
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
async function sessionKey(token: string, surface: OwnerSessionSurface = "dashboard"): Promise<string> {
  return (surface === "dashboard" ? "device-admin-session:v1:" : "browser-only-connection-session:v1:") + await hashHex(token);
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
export function hasFormFields(form: URLSearchParams, keys: readonly string[]): boolean {
  return [...form.keys()].length === keys.length && keys.every(key => form.getAll(key).length === 1);
}

export async function readSlotForm(request: Request): Promise<URLSearchParams | 400 | 413> {
  const reader = request.body?.getReader();
  if (!reader) return 400;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) {
        body += decoder.decode();
        // URLSearchParams otherwise repairs invalid % escapes and invalid escaped UTF-8.
        decodeURIComponent(body);
        return new URLSearchParams(body);
      }
      bytes += part.value.byteLength;
      if (bytes > 4096) {
        await reader.cancel();
        return 413;
      }
      body += decoder.decode(part.value, { stream: true });
    }
  } catch { return 400; }
  finally { reader.releaseLock(); }
}

function slotEscape(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
}

function slotCard(state: string, canApprove: boolean, canRevoke: boolean): string {
  const begin = (action: "begin_approve" | "begin_revoke", title: string) =>
    '<form method="post" action="' + SLOT_AUTHORITY_PATH + '"><button class="button" name="action" value="' +
    action + '" type="submit">' + title + '</button></form>';
  return '<section class="card audit-section"><h2>VM auxiliar: autorização estrutural</h2><p>' + slotEscape(state) +
    '</p><div class="controls">' + (canApprove ? begin("begin_approve", "Revisar autorização") : "") +
    (canRevoke ? begin("begin_revoke", "Revisar revogação") : "") + '</div></section>';
}

function slotPage(content: string): string {
  return '<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>MCP V3 — VM auxiliar</title><style nonce="__CSP_NONCE__">' + CSS + '</style>' +
    '<main class="shell">' + content + '<p><a href="' + PAGE + '">Voltar ao painel</a></p></main></html>';
}

function slotConfirmation(display: SlotPreparationDisplay): string {
  const verb = display.action === "approve" ? "Autorizar" : "Revogar";
  return slotPage('<section class="card"><h1>' + verb + ' VM auxiliar</h1><p>Revisão ' +
    display.scope.revision + ' · Slot auxiliar · Somente navegador</p><p>Identidade: ' +
    slotEscape(display.scope.runtimeId) + '<br>Destino: ' + slotEscape(display.scope.audience) +
    '</p><p>Esta ação altera somente o registro estrutural e não liga a VM nem concede acesso.</p>' +
    '<form method="post" action="' + SLOT_AUTHORITY_PATH + '">' +
    '<input type="hidden" name="action" value="' + display.action + '">' +
    '<input type="hidden" name="operation_id" value="' + slotEscape(display.operationId) + '">' +
    '<input type="hidden" name="confirmation_digest" value="' + slotEscape(display.confirmationDigest) + '">' +
    '<label>Senha da conta <input type="password" name="owner_password" autocomplete="current-password" maxlength="2048" required></label> ' +
    '<button class="button" type="submit">Confirmar</button></form></section>');
}

function slotNotice(content: string): string {
  return slotPage('<section class="card"><h1>VM auxiliar</h1><p role="status">' + slotEscape(content) +
    '</p><p>Uma nova operação do mesmo tipo pode substituir este resultado.</p></section>');
}

function dashboardPage(slot: string): string {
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
${slot}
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
