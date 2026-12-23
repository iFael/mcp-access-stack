import { vm2LaunchDiagnostic, type Vm2LaunchDiagnosticStage } from "./vm2-launch-diagnostics.js";
import {
  isVm2LaunchDigest, isVm2LaunchOperationId, readVm2LaunchAuthority, readVm2LaunchBootAuthority,
  readVm2AnyLaunchIntent, readVm2LaunchReceipt, vm2LaunchIntentSha256, type Vm2AnyLaunchIntent,
  type Vm2LaunchAuthority, type Vm2LaunchBootAuthority, type Vm2LaunchBootIntent, type Vm2LaunchHostClaim, type Vm2LaunchIntent,
  type Vm2LaunchPeerReady, type Vm2LaunchReceipt, type Vm2LaunchSlotOff,
} from "@vs-code-gpt/shared/browser-only-launch-contract";
import type { AccountStorage } from "./account-store.js";

// This module has no dispatch, signing, provisioning or routing authority.
const CURRENT = "browser-only:launch:v1:auxiliary";
const keyFor = (operationId: string) => CURRENT + ":operation:" + operationId;
export type Vm2LaunchTransaction = Pick<AccountStorage, "get" | "put" | "delete">;
export type Vm2LaunchStorage = { transaction<T>(work: (tx: Vm2LaunchTransaction) => Promise<T>): Promise<T> };
export type Vm2LaunchReadTransaction = Pick<Vm2LaunchTransaction, "get">;
type ReadAuthority<I extends Vm2AnyLaunchIntent = Vm2LaunchIntent> = (tx: Vm2LaunchTransaction, intent: I) => Promise<unknown>;
type ReadOnlyAuthority<I extends Vm2AnyLaunchIntent = Vm2LaunchIntent> = (tx: Vm2LaunchReadTransaction, intent: I) => Promise<unknown>;
type AnyAuthority = Vm2LaunchAuthority | Vm2LaunchBootAuthority;
type Dialect = Vm2AnyLaunchIntent["version"];
type IntentFor<V extends Dialect> = Extract<Vm2AnyLaunchIntent, { version: V }>;
function forDialect<V extends Dialect>(intent: Vm2AnyLaunchIntent | null, version: V): IntentFor<V> | null {
  return intent?.version === version ? intent as IntentFor<V> : null;
}
function readAuthorityFor(version: Dialect, raw: unknown): AnyAuthority | null {
  return version === 2 ? readVm2LaunchBootAuthority(raw) : readVm2LaunchAuthority(raw);
}
type Clock = Readonly<{ now?: () => number }>;
export type NativeLaunchReleasePredecessor = Readonly<{
  intent: Vm2LaunchBootIntent; intentSha256: string; off: Vm2LaunchSlotOff;
}>;
export type VerifyNativeLaunchReleasePlacement = (tx: Vm2LaunchReadTransaction,
  prior: NativeLaunchReleasePredecessor, next: Vm2LaunchBootIntent) => Promise<boolean>;
type ReservePorts<I extends Vm2AnyLaunchIntent = Vm2LaunchIntent> = Clock & Readonly<{
  readAuthority: ReadAuthority<I>;
  // Must check authenticated exact host OFF evidence and the live enrollment
  // challenge cursor. Never fetch or operate the host in this transaction.
  verifyPriorOff(tx: Vm2LaunchTransaction, intent: I): Promise<boolean>;
  verifyReleasePlacement?: VerifyNativeLaunchReleasePlacement;
}>;
type ReceiptPorts<I extends Vm2AnyLaunchIntent = Vm2LaunchIntent> = Clock & Readonly<{
  readAuthority: ReadAuthority<I>;
  // Trusted host/peer adapter only. Structural receipt validation is never
  // proof of a host action, current WSS peer, or slot quiescence.
  verifyReceipt(tx: Vm2LaunchTransaction, intent: I, receipt: Vm2LaunchReceipt): Promise<boolean>;
}>;
type Denied = Readonly<{ kind: "denied" | "unconfirmed" }>;
type Phase = "reserved" | "host-claimed" | "peer-ready" | "slot-off" | "unconfirmed" | "cancelled-before-dispatch";
export type Vm2LaunchState = Readonly<{ phase: Phase; operationId: string; intentSha256: string }>;
export type Vm2LaunchReserveResult<I extends Vm2AnyLaunchIntent = Vm2LaunchIntent> = Denied | Readonly<{
  kind: "reserved"; intent: I; intentSha256: string;
}>;
export type Vm2LaunchReceiptResult = Denied | Readonly<{ kind: "recorded" | "observed"; state: Vm2LaunchState }>;
type PriorPeer = Readonly<{ attemptId: string; browserEpoch: string }>;
type Row = Readonly<{
  version: 1; intent: Vm2AnyLaunchIntent; intentSha256: string; reservedAtMs: number;
  priorPeer: PriorPeer | null; priorCursor: Cursor | null;
  host: Vm2LaunchHostClaim | null; peer: Vm2LaunchPeerReady | null; off: Vm2LaunchSlotOff | null;
  unconfirmed: boolean; cancelled: boolean;
}>;
type Cursor = Readonly<{ version: 1; operationId: string; intentSha256: string }>;
const denied = (): Denied => ({ kind: "denied" });
const unresolved = (): Denied => ({ kind: "unconfirmed" });
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function readCursor(raw: unknown): Cursor | null {
  if (!exact(raw, ["version", "operationId", "intentSha256"]) || raw.version !== 1 ||
      !isVm2LaunchOperationId(raw.operationId) || !isVm2LaunchDigest(raw.intentSha256)) return null;
  return { version: 1, operationId: raw.operationId, intentSha256: raw.intentSha256 };
}

function state(row: Row): Vm2LaunchState {
  return Object.freeze({
    phase: row.cancelled ? "cancelled-before-dispatch" : row.unconfirmed ? "unconfirmed" : row.off ? "slot-off" : row.peer ? "peer-ready" :
      row.host ? "host-claimed" : "reserved",
    operationId: row.intent.operationId, intentSha256: row.intentSha256,
  });
}

function within(now: number, start: number, end: number): boolean {
  return positive(now) && now >= start && now < end;
}

function canAdmit(authority: AnyAuthority | null, intent: Vm2AnyLaunchIntent, now: number): authority is AnyAuthority {
  return !!authority && authority.version === intent.version && authority.policyRevision === intent.policyRevision &&
    JSON.stringify(authority.binding) === JSON.stringify(intent.binding) &&
    intent.issuedAtMs >= authority.notBeforeMs &&
    (authority.version === 2 || intent.expiresAtMs <= authority.expiresAtMs) &&
    within(now, intent.issuedAtMs, intent.expiresAtMs);
}

function sameIdentity(a: Vm2LaunchIntent["binding"], b: Vm2LaunchIntent["binding"]): boolean {
  // Ordinary use stays pinned to one admitted slot and release. A new
  // release/identity requires separately reconciled host and cursor evidence.
  return a.slotId === b.slotId && a.slotRevision === b.slotRevision && a.ownerUserId === b.ownerUserId &&
    a.registrationId === b.registrationId && a.runtimeId === b.runtimeId && a.keyFingerprint === b.keyFingerprint &&
    a.profileId === b.profileId && a.sourceCommit === b.sourceCommit && a.archiveSha256 === b.archiveSha256 &&
    a.launcherSha256 === b.launcherSha256 && a.unitSha256 === b.unitSha256;
}

function sameDialectIdentity(a: Vm2AnyLaunchIntent, b: Vm2AnyLaunchIntent): boolean {
  if (a.version === 1 && b.version === 1) return sameIdentity(a.binding, b.binding);
  // Explicit adoption of historical v1 is outside native launch. Native v2
  // requires the exact same approved client, profile, slot, key and release.
  return a.version === 2 && b.version === 2 && JSON.stringify(a.binding) === JSON.stringify(b.binding);
}

async function sameOrOfficiallyReplaced(tx: Vm2LaunchReadTransaction, prior: Row, next: Vm2AnyLaunchIntent,
  verify: VerifyNativeLaunchReleasePlacement | undefined): Promise<boolean> {
  if (sameDialectIdentity(prior.intent, next)) return true;
  if (prior.intent.version !== 2 || next.version !== 2 || !prior.off || !verify ||
      prior.intent.binding.sourceCommit === next.binding.sourceCommit ||
      prior.intent.binding.archiveSha256 === next.binding.archiveSha256) return false;
  const allowed = new Set(["sourceCommit", "archiveSha256", "launcherSha256", "unitSha256"]);
  const a = prior.intent.binding as Readonly<Record<string, unknown>>;
  const b = next.binding as Readonly<Record<string, unknown>>;
  if (Object.keys(a).length !== Object.keys(b).length ||
      Object.keys(a).some(key => !Object.hasOwn(b, key) || !allowed.has(key) && a[key] !== b[key])) return false;
  return await verify(tx, { intent: prior.intent, intentSha256: prior.intentSha256, off: prior.off }, next) === true;
}

function matchesOp(receipt: Vm2LaunchReceipt, row: Pick<Row, "intent" | "intentSha256">): boolean {
  return receipt.operationId === row.intent.operationId && receipt.intentSha256 === row.intentSha256;
}
function validHost(value: Vm2LaunchHostClaim, row: Row): boolean {
  return matchesOp(value, row) && within(value.observedAtMs, row.reservedAtMs, row.intent.expiresAtMs);
}
function validPeer(value: Vm2LaunchPeerReady, row: Row): boolean {
  return !!row.host && matchesOp(value, row) && within(value.observedAtMs, row.host.observedAtMs, row.intent.expiresAtMs) &&
    value.connectionGeneration === row.intent.priorGeneration + 1 &&
    value.attemptId !== row.priorPeer?.attemptId && value.browserEpoch !== row.priorPeer?.browserEpoch;
}
function validOff(value: Vm2LaunchSlotOff, row: Row): boolean {
  return !!row.peer && matchesOp(value, row) && value.observedAtMs >= row.peer.observedAtMs &&
    value.connectionGeneration === row.peer.connectionGeneration && value.attemptId === row.peer.attemptId &&
    value.browserEpoch === row.peer.browserEpoch && value.challengeExpiresAtMs >= row.peer.leaseExpiresAtMs;
}

async function readRow(tx: Vm2LaunchReadTransaction, cursor: Cursor): Promise<Row | null> {
  const raw = await tx.get<unknown>(keyFor(cursor.operationId));
  if (!exact(raw, ["version", "intent", "intentSha256", "reservedAtMs", "priorPeer", "priorCursor",
    "host", "peer", "off", "unconfirmed", "cancelled"]) ||
      raw.version !== 1 || raw.intentSha256 !== cursor.intentSha256 ||
      !positive(raw.reservedAtMs) || typeof raw.unconfirmed !== "boolean" || typeof raw.cancelled !== "boolean") return null;
  const intent = readVm2AnyLaunchIntent(raw.intent);
  if (!intent || intent.operationId !== cursor.operationId || raw.reservedAtMs < intent.issuedAtMs ||
      raw.reservedAtMs >= intent.expiresAtMs || await vm2LaunchIntentSha256(intent) !== cursor.intentSha256) return null;
  const h = readVm2LaunchReceipt(raw.host), p = readVm2LaunchReceipt(raw.peer), o = readVm2LaunchReceipt(raw.off);
  if ((raw.host !== null && h?.kind !== "host-claimed") || (raw.peer !== null && p?.kind !== "peer-ready") ||
      (raw.off !== null && o?.kind !== "slot-off")) return null;
  let priorPeer: PriorPeer | null = null;
  const priorCursor = readCursor(raw.priorCursor);
  if (intent.kind === "start") {
    if (raw.priorPeer !== null || raw.priorCursor !== null) return null;
  } else {
    if (!priorCursor || priorCursor.operationId === cursor.operationId) return null;
    const prior = raw.priorPeer;
    if (!exact(prior, ["attemptId", "browserEpoch"]) || typeof prior.attemptId !== "string" ||
        !prior.attemptId.startsWith("bca_") || !isVm2LaunchOperationId(prior.attemptId.slice(4)) ||
        !isVm2LaunchOperationId(prior.browserEpoch)) return null;
    priorPeer = { attemptId: prior.attemptId, browserEpoch: prior.browserEpoch };
  }
  const row: Row = { version: 1, intent, intentSha256: cursor.intentSha256, reservedAtMs: raw.reservedAtMs,
    priorPeer, priorCursor, host: h?.kind === "host-claimed" ? h : null, peer: p?.kind === "peer-ready" ? p : null,
    off: o?.kind === "slot-off" ? o : null, unconfirmed: raw.unconfirmed, cancelled: raw.cancelled };
  return (!row.host || validHost(row.host, row)) && (!row.peer || validPeer(row.peer, row)) &&
    (!row.off || validOff(row.off, row)) && (!row.unconfirmed || !row.peer && !row.off) &&
    (!row.cancelled || !row.host && !row.peer && !row.off && !row.unconfirmed) ? row : null;
}

/**
 * Must be called in the enclosing B authority lane, with callbacks that observe
 * the same owner's live policy/site/client and authenticated OFF evidence.
 * Only this exact successful reservation is dispatchable; replay/readback,
 * denied and unconfirmed are never permission to dispatch.
 */
export function reserveVm2Launch(storage: Vm2LaunchStorage, rawIntent: unknown, ports: ReservePorts):
  Promise<Vm2LaunchReserveResult> {
  return reserveLaunch(storage, rawIntent, 1, ports);
}

export function reserveVm2NativeLaunch(storage: Vm2LaunchStorage, rawIntent: unknown, ports: ReservePorts<Vm2LaunchBootIntent>):
  Promise<Vm2LaunchReserveResult<Vm2LaunchBootIntent>> {
  return reserveLaunch(storage, rawIntent, 2, ports);
}

async function reserveLaunch<V extends Dialect>(storage: Vm2LaunchStorage, rawIntent: unknown, version: V,
  ports: ReservePorts<IntentFor<V>>): Promise<Vm2LaunchReserveResult<IntentFor<V>>> {
  let attempted = false, diagnose = false;
  let denial: Vm2LaunchDiagnosticStage | undefined;
  const trace = (stage: Vm2LaunchDiagnosticStage) => { if (diagnose) vm2LaunchDiagnostic(stage); };
  try {
    const intent = forDialect(readVm2AnyLaunchIntent(rawIntent), version);
    diagnose = intent?.version === 2 && intent.kind === "start";
    const now = ports.now ?? Date.now;
    if (!intent || !within(now(), intent.issuedAtMs, intent.expiresAtMs)) {
      if (!intent && version === 2) vm2LaunchDiagnostic("reserve-intent-denied");
      else trace("reserve-intent-denied");
      return denied();
    }
    const intentSha256 = await vm2LaunchIntentSha256(intent);
    if (!intentSha256) {
      trace("reserve-digest-denied");
      return denied();
    }
    const cursor: Cursor = { version: 1, operationId: intent.operationId, intentSha256 };
    const committed = await storage.transaction(async tx => {
      if (await tx.get<unknown>(keyFor(intent.operationId)) !== undefined) {
        denial = "reserve-cas-denied";
        return null;
      }
      const previous = await tx.get<unknown>(CURRENT);
      let priorPeer: PriorPeer | null = null, priorCursor: Cursor | null = null;
      if (previous === undefined) {
        if (intent.kind !== "start") return null;
      } else {
        priorCursor = readCursor(previous);
        const prior = priorCursor && await readRow(tx, priorCursor);
        if (intent.kind !== "relaunch" || !prior || prior.unconfirmed || prior.cancelled || !prior.off ||
            prior.off.connectionGeneration !== intent.priorGeneration ||
            prior.off.challengeExpiresAtMs !== intent.priorChallengeExpiresAtMs ||
            intent.issuedAtMs < prior.off.observedAtMs || now() < intent.priorChallengeExpiresAtMs ||
            !await sameOrOfficiallyReplaced(tx, prior, intent, ports.verifyReleasePlacement)) {
          denial = "reserve-cas-denied";
          return null;
        }
        priorPeer = { attemptId: prior.off.attemptId, browserEpoch: prior.off.browserEpoch };
      }
      if (await ports.verifyPriorOff(tx, intent) !== true) {
        denial = "reserve-prior-off-denied";
        return null;
      }
      const authority = readAuthorityFor(intent.version, await ports.readAuthority(tx, intent));
      const reservedAtMs = now();
      if (!canAdmit(authority, intent, reservedAtMs)) {
        denial = "reserve-owner-authority-denied";
        return null;
      }
      attempted = true;
      const row: Row = { version: 1, intent, intentSha256, reservedAtMs, priorPeer, priorCursor,
        host: null, peer: null, off: null, unconfirmed: false, cancelled: false };
      await tx.put(keyFor(intent.operationId), row);
      await tx.put(CURRENT, cursor);
      const last = now();
      if (!within(last, reservedAtMs, intent.expiresAtMs)) throw Error("VM2 launch reservation window ended");
      return last;
    });
    if (committed === null) {
      if (denial) trace(denial);
      return denied();
    }
    if (!within(now(), committed, intent.expiresAtMs)) {
      trace("reserve-commit-window-ended");
      return unresolved();
    }
    trace("reserve-accepted");
    return { kind: "reserved", intent, intentSha256 };
  } catch {
    trace(attempted ? "reserve-write-exception" : "reserve-prewrite-exception");
    return attempted ? unresolved() : denied();
  }
}

export function recordVm2LaunchReceipt(storage: Vm2LaunchStorage, rawReceipt: unknown, ports: ReceiptPorts):
  Promise<Vm2LaunchReceiptResult> {
  return recordReceipt(storage, rawReceipt, 1, ports);
}
export function recordVm2NativeLaunchReceipt(storage: Vm2LaunchStorage, rawReceipt: unknown,
  ports: ReceiptPorts<Vm2LaunchBootIntent>): Promise<Vm2LaunchReceiptResult> {
  return recordReceipt(storage, rawReceipt, 2, ports);
}

async function recordReceipt<V extends Dialect>(storage: Vm2LaunchStorage, rawReceipt: unknown, version: V,
  ports: ReceiptPorts<IntentFor<V>>): Promise<Vm2LaunchReceiptResult> {
  let attempted = false;
  try {
    const receipt = readVm2LaunchReceipt(rawReceipt), now = ports.now ?? Date.now;
    if (!receipt || !positive(now()) || receipt.observedAtMs > now()) return denied();
    const outcome = await storage.transaction(async tx => {
      const cursor = readCursor(await tx.get<unknown>(CURRENT));
      if (!cursor || cursor.operationId !== receipt.operationId || cursor.intentSha256 !== receipt.intentSha256) return null;
      const row = await readRow(tx, cursor);
      if (!row || row.unconfirmed || row.cancelled) return null;
      const intent = forDialect(row.intent, version);
      if (!intent) return null;
      const prior = receipt.kind === "host-claimed" ? row.host : receipt.kind === "peer-ready" ? row.peer : row.off;
      if (prior && JSON.stringify(prior) !== JSON.stringify(receipt)) return null;
      if (receipt.kind === "host-claimed" ? !validHost(receipt, row) : receipt.kind === "peer-ready" ?
          !validPeer(receipt, row) : !validOff(receipt, row)) return null;
      if (await ports.verifyReceipt(tx, intent, receipt) !== true) return null;
      const authority = receipt.kind !== "slot-off" ? readAuthorityFor(version, await ports.readAuthority(tx, intent)) : null;
      const committedAt = now();
      if (!positive(committedAt) || committedAt < receipt.observedAtMs ||
          (receipt.kind !== "slot-off" && !canAdmit(authority, row.intent, committedAt))) return null;
      const deadline = receipt.kind === "peer-ready"
        ? Math.min(row.intent.expiresAtMs, receipt.leaseExpiresAtMs) : row.intent.expiresAtMs;
      // V2 receipt attests only initial attach. The continuing native
      // session is checked separately and never extends this launch receipt.
      const initialCeiling = authority?.version === 1 ? authority.expiresAtMs : row.intent.expiresAtMs;
      if (receipt.kind === "peer-ready" && (!authority || receipt.leaseExpiresAtMs > initialCeiling ||
          committedAt >= receipt.leaseExpiresAtMs)) return null;
      if (prior) return { kind: "observed" as const, state: state(row), committedAt, deadline };
      const next: Row = receipt.kind === "host-claimed" ? { ...row, host: receipt } :
        receipt.kind === "peer-ready" ? { ...row, peer: receipt } : { ...row, off: receipt };
      attempted = true;
      await tx.put(keyFor(row.intent.operationId), next);
      const last = now();
      if (!positive(last) || last < committedAt || (receipt.kind !== "slot-off" && last >= deadline))
        throw Error("VM2 launch receipt window ended");
      return { kind: "recorded" as const, state: state(next), committedAt: last, deadline };
    });
    if (!outcome) return denied();
    const complete = now();
    if (!positive(complete) || complete < outcome.committedAt ||
        (receipt.kind !== "slot-off" && complete >= outcome.deadline)) return unresolved();
    return { kind: outcome.kind, state: outcome.state };
  } catch { return attempted ? unresolved() : denied(); }
}

/** Internal, pre-submit cancellation only. The trusted caller must serialize
 * its positive proof that submission has not started with the started flag
 * and the operation's authorization lane. No evidence from a caller, a late
 * timeout, or a lost acknowledgement qualifies. The retired UUID remains
 * tombstoned even though the exact prior OFF cursor is restored. */
export function cancelVm2LaunchBeforeDispatch(
  storage: Vm2LaunchStorage, operationId: unknown, intentSha256: unknown,
  verifyNeverSubmitted: (tx: Vm2LaunchReadTransaction, intent: Vm2LaunchIntent) => Promise<boolean>,
): Promise<boolean> {
  return cancelBeforeDispatch(storage, operationId, intentSha256, 1, verifyNeverSubmitted);
}
export function cancelVm2NativeLaunchBeforeDispatch(storage: Vm2LaunchStorage, operationId: unknown, intentSha256: unknown,
  verifyNeverSubmitted: (tx: Vm2LaunchReadTransaction, intent: Vm2LaunchBootIntent) => Promise<boolean>,
  verifyReleasePlacement?: VerifyNativeLaunchReleasePlacement): Promise<boolean> {
  return cancelBeforeDispatch(storage, operationId, intentSha256, 2, verifyNeverSubmitted, verifyReleasePlacement);
}

async function cancelBeforeDispatch<V extends Dialect>(storage: Vm2LaunchStorage, operationId: unknown, intentSha256: unknown,
  version: V, verifyNeverSubmitted: (tx: Vm2LaunchReadTransaction, intent: IntentFor<V>) => Promise<boolean>,
  verifyReleasePlacement?: VerifyNativeLaunchReleasePlacement): Promise<boolean> {
  if (!isVm2LaunchOperationId(operationId) || !isVm2LaunchDigest(intentSha256)) return false;
  try {
    return await storage.transaction(async tx => {
      const cursor = readCursor(await tx.get<unknown>(CURRENT));
      if (!cursor || cursor.operationId !== operationId || cursor.intentSha256 !== intentSha256) return false;
      const row = await readRow(tx, cursor);
      const intent = forDialect(row?.intent ?? null, version);
      if (!row || !intent || state(row).phase !== "reserved" || await verifyNeverSubmitted(tx, intent) !== true) return false;
      if (row.priorCursor) {
        const prior = await readRow(tx, row.priorCursor);
        if (!prior || state(prior).phase !== "slot-off" || !prior.off || !row.priorPeer ||
            prior.off.connectionGeneration !== row.intent.priorGeneration ||
            prior.off.challengeExpiresAtMs !== row.intent.priorChallengeExpiresAtMs ||
            prior.off.attemptId !== row.priorPeer.attemptId || prior.off.browserEpoch !== row.priorPeer.browserEpoch ||
            !await sameOrOfficiallyReplaced(tx, prior, intent, verifyReleasePlacement)) return false;
      } else if (row.intent.kind !== "start" || row.intent.priorGeneration !== 0 || row.priorPeer !== null) {
        return false;
      }
      await tx.put(keyFor(operationId), { ...row, cancelled: true } satisfies Row);
      if (row.priorCursor) await tx.put(CURRENT, row.priorCursor);
      else if (await tx.delete(CURRENT) !== true) throw Error("VM2 launch cursor changed during pre-submit cancellation");
      return true;
    });
  } catch { return false; }
}

/** Mark ambiguous launch transport/dispatch ineligible for replay. A failure
 * to record the marker still leaves the durable exact reservation in place. */
export async function markVm2LaunchUnconfirmed(
  storage: Vm2LaunchStorage, operationId: unknown, intentSha256: unknown,
): Promise<boolean> {
  if (!isVm2LaunchOperationId(operationId) || !isVm2LaunchDigest(intentSha256)) return false;
  try {
    return await storage.transaction(async tx => {
      const cursor = readCursor(await tx.get<unknown>(CURRENT));
      if (!cursor || cursor.operationId !== operationId || cursor.intentSha256 !== intentSha256) return false;
      const row = await readRow(tx, cursor);
      if (!row || row.peer || row.off || row.cancelled) return false;
      if (!row.unconfirmed) await tx.put(keyFor(operationId), { ...row, unconfirmed: true } satisfies Row);
      return true;
    });
  } catch { return false; }
}

/** Internal metadata only; any future endpoint must independently authenticate
 * its reader. A recovered receipt never permits replay or issues a grant. */
export async function readVm2LaunchBack(
  storage: Vm2LaunchStorage, operationId: unknown, intentSha256: unknown,
): Promise<Vm2LaunchState | null> {
  if (!isVm2LaunchOperationId(operationId) || !isVm2LaunchDigest(intentSha256)) return null;
  try {
    return await storage.transaction(async tx => {
      const row = await readRow(tx, { version: 1, operationId, intentSha256 });
      return row ? state(row) : null;
    });
  } catch { return null; }
}


export type Vm2LaunchSlotCursor =
  { kind: "empty" } | { kind: "denied" } | { kind: "observed"; state: Vm2LaunchState };

/** Active-slot cursor projection for an authenticated, exact host OFF query.
 * Missing and unreadable state are deliberately distinct. */
export async function readVm2LaunchSlotCursorInTransaction(tx: Vm2LaunchReadTransaction): Promise<Vm2LaunchSlotCursor> {
  try {
    const raw = await tx.get<unknown>(CURRENT);
    if (raw === undefined) return { kind: "empty" };
    const cursor = readCursor(raw);
    const row = cursor && await readRow(tx, cursor);
    return row && !row.cancelled ? { kind: "observed", state: state(row) } : { kind: "denied" };
  } catch { return { kind: "denied" }; }
}

export async function readVm2LaunchSlotCursor(storage: Vm2LaunchStorage): Promise<Vm2LaunchSlotCursor> {
  try { return await storage.transaction(readVm2LaunchSlotCursorInTransaction); }
  catch { return { kind: "denied" }; }
}

/** For the authenticated issuer/relay integration only. The enclosing lane
 * must have released its reservation transaction before calling a remote
 * issuer. This reciprocal read cannot reserve, dispatch, sign, or treat a
 * historical receipt as a fresh launch. The adapter rechecks live authority. */
export function readVm2LaunchReservedInTransaction(
  tx: Vm2LaunchReadTransaction, operationId: unknown, intentSha256: unknown,
  ports: Clock & Readonly<{ readAuthority: ReadOnlyAuthority }>,
): Promise<Readonly<{ intent: Vm2LaunchIntent; intentSha256: string }> | null> {
  return readReserved(tx, operationId, intentSha256, 1, ports);
}

export function readVm2NativeLaunchReservedInTransaction(
  tx: Vm2LaunchReadTransaction, operationId: unknown, intentSha256: unknown,
  ports: Clock & Readonly<{ readAuthority: ReadOnlyAuthority<Vm2LaunchBootIntent> }>,
): Promise<Readonly<{ intent: Vm2LaunchBootIntent; intentSha256: string }> | null> {
  return readReserved(tx, operationId, intentSha256, 2, ports);
}

async function readReserved<V extends Dialect>(tx: Vm2LaunchReadTransaction, operationId: unknown, intentSha256: unknown,
  version: V, ports: Clock & Readonly<{ readAuthority: ReadOnlyAuthority<IntentFor<V>> }>):
  Promise<Readonly<{ intent: IntentFor<V>; intentSha256: string }> | null> {
  if (!isVm2LaunchOperationId(operationId) || !isVm2LaunchDigest(intentSha256)) return null;
  try {
    const cursor = readCursor(await tx.get<unknown>(CURRENT));
    if (!cursor || cursor.operationId !== operationId || cursor.intentSha256 !== intentSha256) return null;
    const row = await readRow(tx, cursor);
    const intent = forDialect(row?.intent ?? null, version);
    if (!row || !intent || state(row).phase !== "reserved") return null;
    const authority = readAuthorityFor(version, await ports.readAuthority(tx, intent));
    const now = (ports.now ?? Date.now)();
    return now >= row.reservedAtMs && canAdmit(authority, intent, now)
      ? Object.freeze({ intent, intentSha256 }) : null;
  } catch { return null; }
}

export type NativeBootWitness = Readonly<{
  intent: Vm2LaunchBootIntent;
  intentSha256: string;
  hostClaimed: Vm2LaunchHostClaim;
  peerReady: Vm2LaunchPeerReady;
}>;

/** The existing independent host claim and exact peer record are evidence for
 * admission of the protected provider. This is never a start/resume action. */
export async function readVm2NativeBootWitnessInTransaction(tx: Vm2LaunchReadTransaction,
  operationId: string, intentSha256: string): Promise<NativeBootWitness | null> {
  if (!isVm2LaunchOperationId(operationId) || !isVm2LaunchDigest(intentSha256)) return null;
  const cursor = readCursor(await tx.get<unknown>(CURRENT));
  if (!cursor || cursor.operationId !== operationId || cursor.intentSha256 !== intentSha256) return null;
  const row = await readRow(tx, cursor);
  return row?.intent.version === 2 && row.host && row.peer && state(row).phase === "peer-ready"
    ? Object.freeze({ intent: row.intent, intentSha256, hostClaimed: row.host, peerReady: row.peer }) : null;
}

/** Exact previously attested OFF cursor. Never returns a reservation, a live
 * peer, another generation, a legacy row or an uncertain dispatch. */
export async function readCurrentVm2NativeOffIntentInTransaction(tx: Vm2LaunchReadTransaction,
  intentSha256: string, generation: number): Promise<Vm2LaunchBootIntent | null> {
  if (!isVm2LaunchDigest(intentSha256) || !positive(generation)) return null;
  const cursor = readCursor(await tx.get<unknown>(CURRENT));
  if (!cursor || cursor.intentSha256 !== intentSha256) return null;
  const row = await readRow(tx, cursor);
  return row?.intent.version === 2 && state(row).phase === "slot-off" && row.off?.connectionGeneration === generation &&
    row.peer?.connectionGeneration === generation ? row.intent : null;
}

/** Called only inside the native admission transaction after validating the
 * real peer against the current attested B socket. Failure after a write
 * throws so the enclosing transaction cannot commit an unwitnessed action. */
export async function recordVm2NativePeerReadyInTransaction(tx: Vm2LaunchTransaction,
  raw: unknown, ports: ReceiptPorts<Vm2LaunchBootIntent>): Promise<NativeBootWitness | null> {
  const receipt = readVm2LaunchReceipt(raw);
  if (receipt?.kind !== "peer-ready") return null;
  // Reuse the same journal CAS without opening a nested Durable Object tx.
  const result = await recordReceipt({ transaction: work => work(tx) }, receipt, 2, ports);
  if (result.kind === "denied") return null;
  if (result.kind === "unconfirmed") throw new Error("Native VM2 peer receipt unconfirmed");
  const witness = await readVm2NativeBootWitnessInTransaction(tx, receipt.operationId, receipt.intentSha256);
  if (!witness) throw new Error("Native VM2 peer receipt readback changed");
  return witness;
}
