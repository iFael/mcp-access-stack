import { readCurrentNativeBrowserProviderConsent } from "./native-browser-provider-authority.js";
import type { AccountStorage } from "./account-store.js";
import {
  capBrowserOnlyProofDeadline, hasVerifiedNativeAdmission, recoveryProofAdmission, sameNativeProofAdmission,
  BROWSER_ONLY_CHALLENGE_REQUEST_MAX_LIVE_JTIS,
  browserOnlyAuthenticatedProofChallengeKey, browserOnlyChallengeRequestLedgerKey, browserOnlyInitialProofChallengeKey,
  isBrowserOnlyChallengeRequestId, matchesBrowserOnlyChallengeRequestCursor, planBrowserOnlyAuthenticatedProofChallenge,
  readBrowserOnlyChallengeRequestLedger, readCurrentObservedBrowserOnlyEnrollment, sameObservedBrowserOnlyEnrollment,
  type BrowserOnlyChallengeRequestLedger, type BrowserOnlyInitialProofChallenge, type PendingBrowserOnlyEnrollment,
} from "./browser-only-pending-enrollment.js";
import { isCurrentBrowserOnlyInitialEnrollmentPolicy, type BrowserOnlyInitialEnrollmentPolicy } from "./runtime.js";

const REQUEST_TYPE = "mcp-browser-only-challenge-request-v2+jwt";
const REQUEST_PURPOSE = "browser-only-challenge-request";
const REQUEST_TTL_SECONDS = 30;
export const MAX_BROWSER_ONLY_WIRE_PROOF_CHARS = 4096;
const MAX_DATE_MS = 8_640_000_000_000_000;
const ALGORITHM = "Ed25519";
const REQUEST_FIELDS = [
  "iss", "sub", "aud", "jti", "iat", "exp", "ownerUserId", "registrationId", "runtimeId",
  "purpose", "slotRevision", "keyVersion", "keyFingerprint",
] as const;

const BUDGET_KEY = "account:browser-only-challenge-request-budget:v2:auxiliary";
const BUDGET_ATTEMPTS = 5;
const BUDGET_WINDOW_MS = 60_000;

type Storage = AccountStorage & {
  transaction<T>(work: (tx: AccountStorage) => Promise<T>): Promise<T>;
};

type RequestApproval = Readonly<{ requestId: string; validUntilMs: number; checkedAtMs: number }>;
type RequestOutcome = Readonly<
  { kind: "denied" | "unconfirmed" } |
  { kind: "issued"; challenge: BrowserOnlyInitialProofChallenge }
>;

function epoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_DATE_MS;
}

function numericDate(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return null;
  const millis = value * 1000;
  return epoch(millis) ? millis : null;
}

function timely(now: number, after: number, expires: number): boolean {
  return epoch(now) && after <= now && now < expires;
}

export function isBoundedBrowserOnlyJws(proof: unknown): proof is string {
  return typeof proof === "string" && proof.length <= MAX_BROWSER_ONLY_WIRE_PROOF_CHARS &&
    /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/u.test(proof);
}

/** Small durable slot-wide backstop before public-key parsing. It is not a
 * public ingress limit: a future transport must have its own cheap pre-auth
 * controls so unauthenticated traffic cannot exhaust the slot's budget. */
async function takeBudget(storage: Storage): Promise<boolean> {
  return storage.transaction(async tx => {
    const raw = await tx.get<unknown>(BUDGET_KEY);
    const now = Date.now();
    if (!epoch(now)) return false;
    if (raw !== undefined) {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
      const row = raw as { version?: unknown; openedAtMs?: unknown; lastAtMs?: unknown; attempts?: unknown };
      if (Object.keys(row).length !== 4 || row.version !== 2 || !epoch(row.openedAtMs) || !epoch(row.lastAtMs) ||
          row.lastAtMs < row.openedAtMs || row.lastAtMs - row.openedAtMs >= BUDGET_WINDOW_MS || now < row.lastAtMs ||
          typeof row.attempts !== "number" || !Number.isSafeInteger(row.attempts) || row.attempts < 1 || row.attempts > BUDGET_ATTEMPTS) return false;
      if (now - row.openedAtMs < BUDGET_WINDOW_MS) {
        if (row.attempts >= BUDGET_ATTEMPTS) return false;
        await tx.put(BUDGET_KEY, { version: 2, openedAtMs: row.openedAtMs, lastAtMs: now, attempts: row.attempts + 1 });
        return true;
      }
    }
    await tx.put(BUDGET_KEY, { version: 2, openedAtMs: now, lastAtMs: now, attempts: 1 });
    return true;
  });
}

async function verifyChallengeRequest(proof: string, enrollment: PendingBrowserOnlyEnrollment): Promise<RequestApproval | null> {
  const { ownerUserId, registrationId, runtimeId, audience, slotRevision } = enrollment.binding;
  const { keyVersion, keyFingerprint } = enrollment.pin;
  const grantExpiry = capBrowserOnlyProofDeadline(enrollment,Date.now()+REQUEST_TTL_SECONDS*1000);
  const observedAtMs = enrollment.commitObservation?.observedAtMs;
  const startedAtMs = Date.now();
  if (observedAtMs === undefined || !timely(startedAtMs, observedAtMs, grantExpiry)) return null;
  // The strict enrollment reader already matched these canonical SPKI bytes to
  // the stored pin. Copy and import only that key; never honor peer key hints.
  const spki = new Uint8Array(enrollment.pin.publicKeySpkiDer);
  const publicKey = await crypto.subtle.importKey("spki", spki, ALGORITHM, false, ["verify"]);
  const { jwtVerify } = await import("edge-browser-jose");
  const { payload, protectedHeader } = await jwtVerify(proof, publicKey, {
    algorithms: [ALGORITHM], typ: REQUEST_TYPE, issuer: registrationId, subject: runtimeId, audience,
    requiredClaims: [...REQUEST_FIELDS], currentDate: new Date(startedAtMs), maxTokenAge: REQUEST_TTL_SECONDS, clockTolerance: 0,
  });
  if (Object.keys(protectedHeader).length !== 2 || protectedHeader.alg !== ALGORITHM || protectedHeader.typ !== REQUEST_TYPE ||
      Object.keys(payload).length !== REQUEST_FIELDS.length || payload.iss !== registrationId || payload.sub !== runtimeId ||
      payload.aud !== audience || !isBrowserOnlyChallengeRequestId(payload.jti) ||
      payload.ownerUserId !== ownerUserId || payload.registrationId !== registrationId || payload.runtimeId !== runtimeId ||
      payload.purpose !== REQUEST_PURPOSE || payload.slotRevision !== slotRevision || payload.keyVersion !== keyVersion ||
      payload.keyFingerprint !== keyFingerprint) return null;
  const issuedAt = numericDate(payload.iat);
  const validUntilMs = numericDate(payload.exp);
  const checkedAtMs = Date.now();
  if (issuedAt === null || validUntilMs === null || issuedAt < Math.floor(observedAtMs / 1000) * 1000 ||
      issuedAt > startedAtMs || validUntilMs > grantExpiry || validUntilMs <= issuedAt ||
      validUntilMs - issuedAt > REQUEST_TTL_SECONDS * 1000 || !timely(checkedAtMs, startedAtMs, validUntilMs)) return null;
  return { requestId: payload.jti, validUntilMs, checkedAtMs };
}

/** Internal only: no endpoint, socket, bearer fallback, or ability to recover a
 * nonce from a previous response. A readback never returns a challenge. */
export async function issueBrowserOnlyChallengeFromRequest(
  storage: Storage, policy: BrowserOnlyInitialEnrollmentPolicy | null, proof: unknown,
  canIssueNative?:()=>boolean,
): Promise<RequestOutcome> {
  const nativeConfigured=policy?.nativeProvider?.stillConfigured()&&policy.deploymentIngress?.stillConfigured();
  const bootstrapCurrent:boolean=isCurrentBrowserOnlyInitialEnrollmentPolicy(policy);
  if (!isBoundedBrowserOnlyJws(proof) || !policy || (!bootstrapCurrent&&!nativeConfigured) ||
      typeof storage?.transaction !== "function") return { kind: "denied" };
  let attempted = false;
  const mayIssue=()=>!policy.nativeProvider||canIssueNative?.()===true;
  try {
    if (!mayIssue()||!await takeBudget(storage)) return { kind: "denied" };
    const expected = await storage.transaction(async tx => {
      const e=await readCurrentObservedBrowserOnlyEnrollment(tx,policy);
      return e&&(!policy.nativeProvider||await readCurrentNativeBrowserProviderConsent(tx,policy,e))?e:null;
    });
    if (!expected) return { kind: "denied" };
    const approved = await verifyChallengeRequest(proof, expected);
    if (!approved) return { kind: "denied" };
    const { registrationId, slotRevision } = expected.binding;
    const ledgerKey = browserOnlyChallengeRequestLedgerKey(registrationId);
    const challengeKey = browserOnlyAuthenticatedProofChallengeKey(registrationId);
    const decision = await storage.transaction(async tx => {
      if(!mayIssue())return null;
      const current = await readCurrentObservedBrowserOnlyEnrollment(tx, policy);
      if (!current || !sameObservedBrowserOnlyEnrollment(current, expected) || !sameNativeProofAdmission(current,expected) ||
          (policy.nativeProvider&&!await readCurrentNativeBrowserProviderConsent(tx,policy,current))) return null;
      const storedLedger = await tx.get<unknown>(ledgerKey);
      const hostPrevious = await tx.get<unknown>(challengeKey);
      const hasHostState = storedLedger !== undefined || hostPrevious !== undefined;
      const ledger = hasHostState ? readBrowserOnlyChallengeRequestLedger(storedLedger, current) : null;
      if (hasHostState && (!ledger || hostPrevious === null || typeof hostPrevious !== "object" ||
          !matchesBrowserOnlyChallengeRequestCursor(ledger, hostPrevious as BrowserOnlyInitialProofChallenge))) return null;
      // Migration reads the old owner cursor only for cooldown and generation;
      // it is never written, erased, or used for authenticating a host request.
      const previous = hasHostState ? hostPrevious :
        await tx.get<unknown>(browserOnlyInitialProofChallengeKey(registrationId));
      const decidedAt = Date.now();
      if (!timely(decidedAt, approved.checkedAtMs, approved.validUntilMs)) return null;
      const uses = ledger === null ? [] : ledger.uses.filter(use => decidedAt < use.expiresAtMs);
      if (uses.length >= BROWSER_ONLY_CHALLENGE_REQUEST_MAX_LIVE_JTIS ||
          uses.some(use => use.requestId === approved.requestId)) return null;
      const challenge = planBrowserOnlyAuthenticatedProofChallenge(current, previous, decidedAt, hasVerifiedNativeAdmission(current)||recoveryProofAdmission(current)?decidedAt+60_000:Date.parse(policy.expiresAt));
      if (!challenge) return null;
      if(!mayIssue())return null;
      attempted = true;
      await tx.put(ledgerKey, {
        version: 2, slotRevision, enrollmentOperationId: current.operationId,
        currentGeneration: challenge.connectionGeneration, currentAttemptId: challenge.attemptId,
        uses: [...uses, { requestId: approved.requestId, expiresAtMs: approved.validUntilMs }],
      } satisfies BrowserOnlyChallengeRequestLedger);
      await tx.put(challengeKey, challenge);
      const afterWrite = Date.now();
      const deadline = Math.min(challenge.expiresAtMs, approved.validUntilMs);
      if (!mayIssue()||!timely(afterWrite, decidedAt, deadline)) throw new Error("Browser challenge request window ended");
      return { challenge, afterWrite, deadline };
    });
    if (!decision) return { kind: "denied" };
    return timely(Date.now(), decision.afterWrite, decision.deadline)
      ? { kind: "issued", challenge: decision.challenge } : { kind: "unconfirmed" };
  } catch {
    return { kind: attempted ? "unconfirmed" : "denied" };
  }
}
