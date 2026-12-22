import assert from "node:assert/strict";
import {
  canonicalVm2LaunchIntent, vm2LaunchIntentSha256, type Vm2LaunchIntent, type Vm2LaunchReceipt,
} from "@vs-code-gpt/shared/browser-only-launch-contract";
import {
  cancelVm2LaunchBeforeDispatch, markVm2LaunchUnconfirmed, readVm2LaunchBack, recordVm2LaunchReceipt, readVm2LaunchSlotCursor, readVm2LaunchReservedInTransaction,
  reserveVm2Launch, type Vm2LaunchStorage, type Vm2LaunchTransaction,
} from "../src/control-plane/browser-only-launch-intent.js";

const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const nowBase = 1_800_000_000_000;
const binding: Vm2LaunchIntent["binding"] = {
  slotId: "auxiliary", slotRevision: 1, ownerUserId: "usr_" + id(1), registrationId: "brg_" + id(2),
  runtimeId: "rt_" + id(3), keyFingerprint: "1".repeat(64), mcpClientId: "mcp-" + id(4),
  siteId: "example", sitePolicyRevision: 2, originSha256: "2".repeat(64), profileId: "fixture",
  sourceCommit: "3".repeat(40), archiveSha256: "4".repeat(64),
  launcherSha256: "5".repeat(64), unitSha256: "6".repeat(64),
};
function first(): Vm2LaunchIntent {
  return { version: 1, operationId: id(5), kind: "start", policyRevision: 1, binding,
    priorGeneration: 0, priorChallengeExpiresAtMs: 0, issuedAtMs: nowBase, expiresAtMs: nowBase + 5000 };
}
function fixture() {
  let rows = new Map<string, unknown>();
  let pending: Promise<unknown> = Promise.resolve();
  let now = nowBase + 10, active = true, off = true, valid = true, lost = false;
  const db: Vm2LaunchStorage = {
    transaction<T>(action: (tx: Vm2LaunchTransaction) => Promise<T>) {
      const dispatched = pending.then(async () => {
        const copy = new Map(rows);
        const result = await action({
          async get<R>(key: string) { return copy.get(key) as R | undefined; },
          async put<R>(key: string, value: R) { copy.set(key, value); },
          async delete(key: string) { return copy.delete(key); },
        });
        rows = copy;
        if (lost) { lost = false; throw Error("commit acknowledgement lost"); }
        return result;
      });
      pending = dispatched.then(() => {}, () => {});
      return dispatched;
    },
  };
  const ports = {
    now: () => now,
    readAuthority: async () => active ? { version: 1, enabled: true, policyRevision: 1,
      binding, notBeforeMs: nowBase, expiresAtMs: nowBase + 60_000 } : null,
    verifyPriorOff: async () => off,
    verifyReceipt: async () => valid,
  };
  return {
    reserve: (intent: unknown) => reserveVm2Launch(db, intent, ports),
    receipt: (receipt: unknown) => recordVm2LaunchReceipt(db, receipt, ports),
    mark: (op: string, digest: string) => markVm2LaunchUnconfirmed(db, op, digest),
    cancel: (op: string, digest: string, neverSubmitted: boolean) =>
      cancelVm2LaunchBeforeDispatch(db, op, digest, async () => neverSubmitted),
    read: (op: string, digest: string) => readVm2LaunchBack(db, op, digest),
    at: (delta: number) => { now = nowBase + delta; },
    disable: () => { active = false; }, noOff: () => { off = false; },
    spoof: (yes: boolean) => { valid = !yes; },
    loseCommit: () => { lost = true; },
    count: () => rows.size, cursor: () => readVm2LaunchSlotCursor(db),
    signingRead: (op: string, digest: string) => db.transaction(tx => readVm2LaunchReservedInTransaction(tx, op, digest, ports)),
    corruptCursor: () => {
      const key = [...rows.keys()].find(entry => !entry.includes(":operation:"));
      if (key) rows.set(key, { version: 1 });
    },
  };
}

test("the bounded wire codec canonicalizes ordering and rejects expanded, malformed and invalid windows", async () => {
  const source = first();
  const { version, ...rest } = source;
  const reordered = { ...rest, version, binding: Object.fromEntries(Object.entries(binding).reverse()) };
  assert.equal(canonicalVm2LaunchIntent(reordered), canonicalVm2LaunchIntent(source));
  assert.equal(canonicalVm2LaunchIntent(source), "mcp-vm2-launch-intent/v1\n" + JSON.stringify(source));
  assert.match((await vm2LaunchIntentSha256(source))!, /^[0-9a-f]{64}$/);
  for (const bad of [
    { ...source, argv: [] },
    { ...source, binding: { ...binding, profileId: "../fixture" } },
    { ...source, binding: { ...binding, unitSha256: "a".repeat(64) + "\n" } },
    { ...source, kind: "relaunch", priorGeneration: 1, priorChallengeExpiresAtMs: nowBase + 1 },
    { ...source, expiresAtMs: nowBase + 60_001 },
  ]) assert.equal(canonicalVm2LaunchIntent(bad), null);
});

test("reservation is fail-closed, atomic, single-slot and non-replayable", async () => {
  const f = fixture();
  const i = first();
  assert.equal((await f.cursor()).kind, "empty");
  assert.equal((await f.reserve({ ...i, binding: { ...binding, mcpClientId: "mcp-" + id(9) } })).kind, "denied");
  assert.equal(f.count(), 0);
  const pair = await Promise.all([f.reserve(i), f.reserve({ ...i, operationId: id(6) })]);
  assert.deepEqual(pair.map(r => r.kind), ["reserved", "denied"]);
  const reserved = pair[0];
  assert.equal(reserved?.kind, "reserved");
  if (reserved?.kind !== "reserved") throw Error("No reservation");
  assert.equal(f.count(), 2);
  assert.equal((await f.reserve(i)).kind, "denied");
  assert.equal((await f.read(i.operationId, reserved.intentSha256))?.phase, "reserved");
  assert.deepEqual(await f.cursor(), { kind: "observed",
    state: { phase: "reserved", operationId: i.operationId, intentSha256: reserved.intentSha256 } });
  assert.equal((await f.signingRead(i.operationId, reserved.intentSha256))?.intent.operationId, i.operationId);
  assert.equal(await f.signingRead(i.operationId, "0".repeat(64)), null);
  f.disable();
  assert.equal(await f.signingRead(i.operationId, reserved.intentSha256), null);
  f.corruptCursor();
  assert.equal((await f.cursor()).kind, "denied");
  assert.equal((await f.reserve({ ...i, operationId: id(8) })).kind, "denied");
  const g = fixture();
  g.noOff();
  assert.equal((await g.reserve(i)).kind, "denied");
  assert.equal(g.count(), 0);
});

test("unconfirmed commit or dispatch cannot become a new start", async () => {
  const f = fixture();
  const i = first();
  f.loseCommit();
  assert.equal((await f.reserve(i)).kind, "unconfirmed");
  const digest = await vm2LaunchIntentSha256(i);
  assert.ok(digest);
  assert.equal((await f.reserve(i)).kind, "denied");
  assert.equal(await f.mark(i.operationId, digest), true);
  assert.equal((await f.read(i.operationId, digest))?.phase, "unconfirmed");
  assert.equal((await f.reserve({ ...i, operationId: id(6) })).kind, "denied");
  assert.equal((await f.receipt({ version: 1, kind: "host-claimed", operationId: i.operationId,
    intentSha256: digest, observedAtMs: nowBase + 10 })).kind, "denied");
});

test("host claim, real fresh peer and host OFF are distinct; cooldown and replay survive relaunch", async () => {
  const f = fixture();
  const i = first();
  const result = await f.reserve(i);
  if (result.kind !== "reserved") throw Error("No start claim");
  const base = { version: 1 as const, operationId: i.operationId, intentSha256: result.intentSha256 };
  const host: Vm2LaunchReceipt = { ...base, kind: "host-claimed", observedAtMs: nowBase + 13 };
  const peer: Vm2LaunchReceipt = { ...base, kind: "peer-ready", observedAtMs: nowBase + 14,
    attemptId: "bca_" + id(7), browserEpoch: id(8), connectionGeneration: 1, leaseExpiresAtMs: nowBase + 7000 };
  const off: Vm2LaunchReceipt = { ...base, kind: "slot-off", observedAtMs: nowBase + 15,
    attemptId: peer.attemptId, browserEpoch: peer.browserEpoch, connectionGeneration: 1,
    challengeExpiresAtMs: nowBase + 7200 };
  f.at(20);
  assert.equal((await f.receipt(peer)).kind, "denied");
  f.spoof(true);
  assert.equal((await f.receipt(host)).kind, "denied");
  f.spoof(false);
  assert.equal((await f.receipt(host)).kind, "recorded");
  assert.equal(await f.signingRead(i.operationId, result.intentSha256), null);
  assert.equal((await f.receipt(host)).kind, "observed");
  assert.equal((await f.read(i.operationId, result.intentSha256))?.phase, "host-claimed");
  assert.equal((await f.receipt({ ...peer, connectionGeneration: 2 })).kind, "denied");
  assert.equal((await f.receipt(peer)).kind, "recorded");
  assert.equal((await f.receipt({ ...off, browserEpoch: id(9) })).kind, "denied");
  assert.equal((await f.receipt(off)).kind, "recorded");
  const next: Vm2LaunchIntent = { ...i, operationId: id(6), kind: "relaunch", priorGeneration: 1,
    priorChallengeExpiresAtMs: nowBase + 7200, issuedAtMs: nowBase + 7200, expiresAtMs: nowBase + 9000 };
  f.at(7199);
  assert.equal((await f.reserve(next)).kind, "denied");
  f.at(7200);
  assert.equal((await f.reserve({ ...next, priorChallengeExpiresAtMs: nowBase + 7199 })).kind, "denied");
  const restarted = await f.reserve(next);
  if (restarted.kind !== "reserved") throw Error("Relaunch not reserved");
  assert.equal((await f.receipt(host)).kind, "denied");
  const second = { version: 1 as const, operationId: next.operationId, intentSha256: restarted.intentSha256 };
  f.at(7210);
  assert.equal((await f.receipt({ ...second, kind: "host-claimed", observedAtMs: nowBase + 7205 })).kind, "recorded");
  const candidate = { ...peer, ...second, connectionGeneration: 2, observedAtMs: nowBase + 7206,
    leaseExpiresAtMs: nowBase + 15_000 };
  assert.equal((await f.receipt(candidate)).kind, "denied");
  assert.equal((await f.receipt({ ...candidate, attemptId: "bca_" + id(12), browserEpoch: id(13) })).kind, "recorded");
  assert.equal((await f.read(i.operationId, result.intentSha256))?.phase, "slot-off");
});

test("revocation or deadline before readiness denies admission and does not imply a free slot", async () => {
  const f = fixture();
  const i = first();
  const result = await f.reserve(i);
  if (result.kind !== "reserved") throw Error("No start claim");
  const base = { version: 1 as const, operationId: i.operationId, intentSha256: result.intentSha256 };
  const host = { ...base, kind: "host-claimed", observedAtMs: nowBase + 10 };
  const peer = { ...base, kind: "peer-ready", observedAtMs: nowBase + 11,
    attemptId: "bca_" + id(7), browserEpoch: id(8), connectionGeneration: 1, leaseExpiresAtMs: nowBase + 7000 };
  assert.equal((await f.receipt(host)).kind, "recorded");
  f.disable();
  f.at(12);
  assert.equal((await f.receipt(peer)).kind, "denied");
  assert.equal((await f.read(i.operationId, result.intentSha256))?.phase, "host-claimed");
  assert.equal((await f.reserve({ ...i, operationId: id(6) })).kind, "denied");
  const g = fixture();
  g.at(5000);
  assert.equal((await g.reserve(i)).kind, "denied");
});

test("pre-submit cancellation needs positive proof, restores only exact OFF, and keeps a terminal tombstone", async () => {
  const f = fixture();
  const i = first();
  const genesis = await f.reserve(i);
  if (genesis.kind !== "reserved") throw Error("No first reservation");
  assert.equal(await f.cancel(i.operationId, genesis.intentSha256, false), false);
  assert.equal((await f.cursor()).kind, "observed");
  assert.equal(await f.cancel(i.operationId, genesis.intentSha256, true), true);
  assert.equal((await f.cursor()).kind, "empty");
  assert.equal((await f.read(i.operationId, genesis.intentSha256))?.phase, "cancelled-before-dispatch");
  assert.equal(await f.signingRead(i.operationId, genesis.intentSha256), null);
  assert.equal((await f.reserve(i)).kind, "denied");

  const j = { ...i, operationId: id(20) };
  const next = await f.reserve(j);
  if (next.kind !== "reserved") throw Error("Genesis not restored");
  const base = { version: 1 as const, operationId: j.operationId, intentSha256: next.intentSha256 };
  const peer = { ...base, kind: "peer-ready", observedAtMs: nowBase + 14, attemptId: "bca_" + id(7),
    browserEpoch: id(8), connectionGeneration: 1, leaseExpiresAtMs: nowBase + 7000 };
  f.at(20);
  assert.equal((await f.receipt({ ...base, kind: "host-claimed", observedAtMs: nowBase + 13 })).kind, "recorded");
  assert.equal(await f.cancel(j.operationId, next.intentSha256, true), false);
  assert.equal((await f.receipt(peer)).kind, "recorded");
  assert.equal((await f.receipt({ version: 1, kind: "slot-off", operationId: j.operationId,
    intentSha256: next.intentSha256, observedAtMs: nowBase + 15, attemptId: peer.attemptId,
    browserEpoch: peer.browserEpoch, connectionGeneration: 1, challengeExpiresAtMs: nowBase + 7200 })).kind, "recorded");
  f.at(7200);
  const reload = { ...j, operationId: id(21), kind: "relaunch", priorGeneration: 1,
    priorChallengeExpiresAtMs: nowBase + 7200, issuedAtMs: nowBase + 7200, expiresAtMs: nowBase + 9000 };
  const reserved = await f.reserve(reload);
  if (reserved.kind !== "reserved") throw Error("No relaunch reservation");
  assert.equal(await f.cancel(reload.operationId, reserved.intentSha256, true), true);
  assert.deepEqual(await f.cursor(), { kind: "observed", state: { phase: "slot-off",
    operationId: j.operationId, intentSha256: next.intentSha256 } });
  assert.equal((await f.reserve(reload)).kind, "denied");
  const after = await f.reserve({ ...reload, operationId: id(22) });
  if (after.kind !== "reserved") throw Error("Exact prior OFF cursor not restored");
  assert.equal(await f.mark(after.intent.operationId, after.intentSha256), true);
  assert.equal(await f.cancel(after.intent.operationId, after.intentSha256, true), false);
  assert.equal((await f.read(after.intent.operationId, after.intentSha256))?.phase, "unconfirmed");
});
