import {
  hasPinnedBrowserOnlyOAuthClient, isPinnedBrowserOnlyOAuthClient, readPinnedOwnerCredentialVersion,
  verifyPinnedOwnerPassword, type PinnedBrowserOnlyOAuthClient,
} from "@mcp-access-stack/mcp-owner-auth";
import { BROWSER_ONLY_SITE_AUTHORITY_KEY } from "./browser-only-connector.js";
import { readCurrentObservedBrowserOnlyEnrollment } from "./browser-only-pending-enrollment.js";
import {
  dashboardTransaction, reserveBrowserOnlyPasswordAttempt, type AdminStorage, type DeviceAdminDashboard,
} from "./device-admin-dashboard.js";
import type { BrowserOnlyInitialEnrollmentPolicy } from "./runtime.js";

const DRAFT = "account:browser-only-site-decision:v2:auxiliary";
const WINDOW_MS = 120_000;
const SHA = /^[0-9a-f]{64}(?![\s\S])/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
const SITE_ID = /^[a-z0-9][a-z0-9-]{0,63}(?![\s\S])/u;
type Site = Readonly<{ siteId: string; origin: string; mcpRead?: true; mcpClose?: true }>;
export type BrowserOnlySiteCeiling = PinnedBrowserOnlyOAuthClient & Readonly<{
  revision: number; sites: readonly Site[];
}>;
export type BrowserOnlySiteTarget = Readonly<{
  policy: BrowserOnlyInitialEnrollmentPolicy;
  fingerprint: string;
  ceiling: BrowserOnlySiteCeiling;
}>;
type Action = "approve" | "revoke";
type Session = NonNullable<Awaited<ReturnType<DeviceAdminDashboard["readBrowserOnlyConnectionOwner"]>>>;
type Row = Readonly<{
  version: 2; state: "approved" | "revoked"; policyRevision: number; configRevision: number;
  operationId: string; ownerUserId: string; registrationId: string; runtimeId: string; slotRevision: number;
  keyFingerprint: string; credentialVersion: string; configDigest: string; clientId: string;
  siteIds: readonly string[]; decidedAtMs: number; observedAtMs: number | null; expiresAtMs: number;
}>;
type Draft = Readonly<{ operationId: string; action: Action; issuedAtMs: number; expiresAtMs: number; confirmationDigest: string }>;

function exact(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}
function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function canonicalOrigin(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length > 300) return false;
  try {
    const origin = new URL(raw);
    return origin.protocol === "https:" && origin.origin === raw && !origin.username && !origin.password;
  } catch { return false; }
}
export function readBrowserOnlySiteCeiling(raw: unknown): BrowserOnlySiteCeiling | null {
  if (typeof raw !== "string" || raw.length > 8_192) return null;
  try {
    const input: unknown = JSON.parse(raw);
    if (!exact(input, ["version", "revision", "clientId", "redirectUri", "sites"]) ||
        input.version !== 1 || !positive(input.revision) || typeof input.clientId !== "string" ||
        typeof input.redirectUri !== "string" || !Array.isArray(input.sites) ||
        input.sites.length < 1 || input.sites.length > 20) return null;
    const client = { clientId: input.clientId, redirectUri: input.redirectUri };
    if (!isPinnedBrowserOnlyOAuthClient(client)) return null;
    const unique = new Map<string, Site>();
    for (const site of input.sites) {
      if ((!exact(site, ["siteId", "origin"]) && !exact(site, ["siteId", "origin", "mcpRead"]) &&
          !exact(site, ["siteId", "origin", "mcpClose"]) && !exact(site, ["siteId", "origin", "mcpRead", "mcpClose"])) ||
          ("mcpRead" in site && site.mcpRead !== true) || ("mcpClose" in site && site.mcpClose !== true) ||
          typeof site.siteId !== "string" || !SITE_ID.test(site.siteId) ||
          !canonicalOrigin(site.origin) || unique.has(site.siteId)) return null;
      unique.set(site.siteId, Object.freeze({ siteId: site.siteId, origin: site.origin,
        ...("mcpRead" in site ? { mcpRead: true as const } : {}),
        ...("mcpClose" in site ? { mcpClose: true as const } : {}),
      }));
    }
    const sites = [...unique.values()].sort((a, b) => a.siteId < b.siteId ? -1 : a.siteId > b.siteId ? 1 : 0);
    return Object.freeze({ ...client, revision: input.revision, sites: Object.freeze(sites) });
  } catch { return null; }
}
function readRow(raw: unknown): Row | null {
  if (!exact(raw, ["version", "state", "policyRevision", "configRevision", "operationId", "ownerUserId",
    "registrationId", "runtimeId", "slotRevision", "keyFingerprint", "credentialVersion", "configDigest",
    "clientId", "siteIds", "decidedAtMs", "observedAtMs", "expiresAtMs"]) ||
    raw.version !== 2 || (raw.state !== "approved" && raw.state !== "revoked") ||
    !positive(raw.policyRevision) || !positive(raw.configRevision) || !positive(raw.slotRevision) ||
    typeof raw.operationId !== "string" || !UUID.test(raw.operationId) ||
    ![raw.ownerUserId, raw.registrationId, raw.runtimeId, raw.credentialVersion, raw.clientId].every(x =>
      typeof x === "string" && x.length > 0 && x.length <= 128) ||
    typeof raw.keyFingerprint !== "string" || !SHA.test(raw.keyFingerprint) ||
    typeof raw.configDigest !== "string" || !SHA.test(raw.configDigest) ||
    !Array.isArray(raw.siteIds) || raw.siteIds.length > 20 || new Set(raw.siteIds).size !== raw.siteIds.length ||
    !raw.siteIds.every(x => typeof x === "string" && SITE_ID.test(x)) ||
    (raw.state === "approved" ? raw.siteIds.length === 0 : raw.siteIds.length !== 0) ||
    !positive(raw.decidedAtMs) || !positive(raw.expiresAtMs) || raw.expiresAtMs <= raw.decidedAtMs ||
    (raw.observedAtMs !== null && (!positive(raw.observedAtMs) || raw.observedAtMs < raw.decidedAtMs ||
      raw.observedAtMs >= raw.expiresAtMs))) return null;
  return raw as Row;
}
async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    x => x.toString(16).padStart(2, "0")).join("");
}
function targetFacts(t: BrowserOnlySiteTarget) {
  const s = t.policy.slot;
  return [s.origin, s.ownerUserId, s.registrationId, s.runtimeId, s.revision, t.fingerprint, t.policy.expiresAt, t.ceiling];
}
function sameRow(a: Row | null, b: Row): boolean {
  return a !== null && Object.keys(b).every(key => key === "siteIds"
    ? JSON.stringify(a.siteIds) === JSON.stringify(b.siteIds)
    : a[key as keyof Row] === b[key as keyof Row]);
}
function sameOwner(row: Row, target: BrowserOnlySiteTarget): boolean {
  const s = target.policy.slot;
  return row.ownerUserId === s.ownerUserId && row.registrationId === s.registrationId && row.runtimeId === s.runtimeId;
}
async function currentPinAndClient(tx: Pick<AdminStorage, "get">, target: BrowserOnlySiteTarget): Promise<boolean> {
  const pin = await readCurrentObservedBrowserOnlyEnrollment(tx, target.policy);
  return pin?.pin.keyFingerprint === target.fingerprint && hasPinnedBrowserOnlyOAuthClient(tx, target.ceiling);
}

/** Read-only preparation for the future B opener, never an admission.
 * The caller separately proves the signed MCP client and the exact live B task/lease. */
export async function readCurrentBrowserOnlySiteConsent(tx: Pick<AdminStorage, "get">,
  target: BrowserOnlySiteTarget, siteId: string): Promise<Readonly<{
    clientId: string; credentialVersion: string; notBeforeMs: number; policyRevision: number;
    origin: string; consentExpiresAtMs: number; mcpRead?: true; mcpClose?: true;
  }> | null> {
  try {
    const row = readRow(await tx.get(BROWSER_ONLY_SITE_AUTHORITY_KEY));
    const site = target.ceiling.sites.find(item => item.siteId === siteId);
    const now = Date.now();
    if (!row || !site || row.state !== "approved" || row.observedAtMs === null || now < row.observedAtMs ||
        now >= row.expiresAtMs || !sameOwner(row, target) || row.slotRevision !== target.policy.slot.revision ||
        row.configRevision !== target.ceiling.revision || row.configDigest !== await digest(targetFacts(target)) ||
        row.clientId !== target.ceiling.clientId || row.keyFingerprint !== target.fingerprint ||
        !row.siteIds.includes(siteId) || await readPinnedOwnerCredentialVersion(tx, row.ownerUserId) !== row.credentialVersion ||
        !await currentPinAndClient(tx, target) || Date.now() >= row.expiresAtMs) return null;
    return { clientId: row.clientId, credentialVersion: row.credentialVersion, notBeforeMs: row.observedAtMs,
      policyRevision: row.policyRevision, origin: site.origin, consentExpiresAtMs: row.expiresAtMs,
      ...(site.mcpRead ? { mcpRead: true as const } : {}), ...(site.mcpClose ? { mcpClose: true as const } : {}) };
  } catch { return null; }
}

export class BrowserOnlySiteConsent {
  constructor(private readonly storage: AdminStorage, private readonly owner: DeviceAdminDashboard,
    private readonly getTarget: () => Promise<BrowserOnlySiteTarget | null>,
    private readonly runMutation: <T>(work: () => Promise<T>) => Promise<T>) {}

  private async draftDigest(target: BrowserOnlySiteTarget, actor: Session, prior: Row | null,
    draft: Omit<Draft, "confirmationDigest">): Promise<string> {
    return digest(["mcp-browser-only-site-consent-v2", targetFacts(target), actor, prior?.operationId ?? null,
      prior?.policyRevision ?? null, draft.operationId, draft.action, draft.issuedAtMs, draft.expiresAtMs]);
  }

  async begin(request: Request, action: Action): Promise<Readonly<{ operationId: string; confirmationDigest: string;
    ceiling: BrowserOnlySiteCeiling }> | null> {
    const transact = dashboardTransaction(this.storage);
    const target = await this.getTarget();
    if (!transact || !target || request.signal.aborted) return null;
    return transact(async tx => {
      const actor = await this.owner.readBrowserOnlyConnectionOwner(tx, request, target.policy.slot);
      const raw = await tx.get(BROWSER_ONLY_SITE_AUTHORITY_KEY);
      const prior = readRow(raw);
      if (!actor || (raw !== undefined && (!prior || !sameOwner(prior, target))) ||
          (action === "approve" ? !await currentPinAndClient(tx, target) : prior?.state !== "approved")) return null;
      const now = Date.now();
      if (request.signal.aborted || now >= actor.expiresAt) return null;
      // A fresh explicit review supersedes the previous preview. Its pending
      // operation ID/digest can no longer be confirmed.
      const draft = { action, operationId: crypto.randomUUID(), issuedAtMs: now,
        expiresAtMs: Math.min(now + WINDOW_MS, actor.expiresAt, Date.parse(target.policy.expiresAt)) } satisfies Omit<Draft, "confirmationDigest">;
      const confirmationDigest = await this.draftDigest(target, actor, prior, draft);
      if (request.signal.aborted || Date.now() >= draft.expiresAtMs) return null;
      await tx.put(DRAFT, { ...draft, confirmationDigest } satisfies Draft);
      return { operationId: draft.operationId, confirmationDigest, ceiling: target.ceiling };
    });
  }

  async confirm(request: Request, action: Action, id: string, supplied: string | null, password: string | null)
    : Promise<"recorded" | "denied" | "unconfirmed"> {
    if (!UUID.test(id) || !supplied || !SHA.test(supplied) || !password || password.length > 2048 || request.signal.aborted) return "denied";
    const transact = dashboardTransaction(this.storage);
    const target = await this.getTarget();
    if (!transact || !target) return "denied";
    let attempted = false;
    try {
      const current = async (tx: AdminStorage) => {
        const actor = await this.owner.readBrowserOnlyConnectionOwner(tx, request, target.policy.slot);
        const draft = await tx.get<Draft>(DRAFT);
        const raw = await tx.get(BROWSER_ONLY_SITE_AUTHORITY_KEY);
        const prior = readRow(raw);
        const liveTarget = await this.getTarget();
        if (!actor || !draft || !liveTarget || JSON.stringify(targetFacts(liveTarget)) !== JSON.stringify(targetFacts(target)) ||
            draft.operationId !== id || draft.action !== action || draft.confirmationDigest !== supplied ||
            !positive(draft.issuedAtMs) || !positive(draft.expiresAtMs) || draft.expiresAtMs - draft.issuedAtMs > WINDOW_MS ||
            Date.now() < draft.issuedAtMs || Date.now() >= draft.expiresAtMs || draft.expiresAtMs > actor.expiresAt ||
            (raw !== undefined && (!prior || !sameOwner(prior, target))) ||
            await this.draftDigest(target, actor, prior, draft) !== supplied ||
            (action === "approve" ? !await currentPinAndClient(tx, target) : prior?.state !== "approved") ||
            request.signal.aborted) return null;
        return { actor, draft, prior };
      };
      const allowed = await transact(async tx => {
        const candidate = await current(tx);
        return !!candidate && reserveBrowserOnlyPasswordAttempt(tx,
          "browser-only-site-password-budget:v2:" + candidate.actor.userId, candidate.draft.expiresAtMs);
      });
      if (!allowed) return "denied";
      const committed = await this.runMutation(() => transact(async tx => {
        const candidate = await current(tx);
        if (!candidate || !await verifyPinnedOwnerPassword(tx, candidate.actor.userId,
          candidate.actor.credentialVersion, password)) return null;
        const { actor, draft, prior } = candidate;
        const s = target.policy.slot;
        const policyRevision = (prior?.policyRevision ?? 0) + 1;
        const configDigest = await digest(targetFacts(target));
        const now = Date.now();
        if (!positive(policyRevision) || now < draft.issuedAtMs || now >= draft.expiresAtMs || request.signal.aborted) return null;
        const row: Row = { version: 2, state: action === "approve" ? "approved" : "revoked",
          policyRevision, configRevision: target.ceiling.revision, operationId: id, ownerUserId: actor.userId,
          registrationId: s.registrationId, runtimeId: s.runtimeId, slotRevision: s.revision,
          keyFingerprint: target.fingerprint, credentialVersion: actor.credentialVersion, configDigest,
          clientId: target.ceiling.clientId, siteIds: action === "approve" ? target.ceiling.sites.map(site => site.siteId) : [],
          decidedAtMs: now, observedAtMs: null, expiresAtMs: Date.parse(target.policy.expiresAt) };
        attempted = true;
        await tx.put(BROWSER_ONLY_SITE_AUTHORITY_KEY, row);
        await tx.delete(DRAFT);
        if (action === "approve" && (Date.now() >= draft.expiresAtMs || request.signal.aborted)) {
          throw new Error("Browser-only site decision ended before commit");
        }
        return { row, draft };
      }));
      if (!committed) return "denied";
      // A stored approval is inert until the same exact transaction receipt is
      // acknowledged and observed. A revocation stops authorization immediately.
      const witnessed = await this.runMutation(() => transact(async tx => {
        const actor = await this.owner.readBrowserOnlyConnectionOwner(tx, request, target.policy.slot);
        const row = readRow(await tx.get(BROWSER_ONLY_SITE_AUTHORITY_KEY));
        const liveTarget = await this.getTarget();
        const now = Date.now();
        if (!actor || actor.credentialVersion !== committed.row.credentialVersion ||
            !liveTarget || JSON.stringify(targetFacts(liveTarget)) !== JSON.stringify(targetFacts(target)) ||
            !sameRow(row, committed.row) || now < committed.row.decidedAtMs || now >= committed.draft.expiresAtMs ||
            (action === "approve" && (!await currentPinAndClient(tx, target) || request.signal.aborted))) return false;
        await tx.put(BROWSER_ONLY_SITE_AUTHORITY_KEY, { ...committed.row, observedAtMs: now } satisfies Row);
        if (action === "approve" && (Date.now() >= committed.draft.expiresAtMs || request.signal.aborted)) {
          throw new Error("Browser-only site observation ended before commit");
        }
        return true;
      }));
      return witnessed ? "recorded" : "unconfirmed";
    } catch { return attempted ? "unconfirmed" : "denied"; }
  }

  async status(request: Request, id: string | null): Promise<"approved" | "revoked" | "unconfirmed" | null> {
    const transact = dashboardTransaction(this.storage);
    const target = await this.getTarget();
    if (!id || !UUID.test(id) || !transact || !target) return null;
    return transact(async tx => {
      const actor = await this.owner.readBrowserOnlyConnectionOwner(tx, request, target.policy.slot);
      const row = readRow(await tx.get(BROWSER_ONLY_SITE_AUTHORITY_KEY));
      if (!actor || !row || row.operationId !== id || !sameOwner(row, target) || row.credentialVersion !== actor.credentialVersion ||
          row.configDigest !== await digest(targetFacts(target)) || Date.now() >= row.expiresAtMs) return null;
      if (row.state === "revoked") return row.observedAtMs === null ? "unconfirmed" : "revoked";
      return row.observedAtMs === null ? "unconfirmed" :
        await readCurrentBrowserOnlySiteConsent(tx, target, row.siteIds[0]!) ? "approved" : null;
    });
  }
}
