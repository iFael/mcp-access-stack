import assert from "node:assert/strict";
import { it } from "@jest/globals";
import {
  browserOnlyCloseBudgetMs, createBrowserOnlyCloseLatch, encodeBrowserOnlyCloseSite,
  readBrowserOnlyCloseResult, readBrowserOnlyCloseSite,
  type BrowserOnlyCloseBinding, type BrowserOnlyCloseCommand,
} from "../src/browser-only-lifecycle-close.js";

const begin = 70_000;
const uuid = (n: string) => n + "0000000-0000-4000-8000-000000000000";
const native: BrowserOnlyCloseBinding = Object.freeze({
  ownerUserId: "usr_" + uuid("1"), registrationId: "bcr_registration", runtimeId: "rt_" + uuid("2"),
  browserEpoch: uuid("3"), slotRevision: 5, connectionGeneration: 6, attemptId: "bca_" + uuid("4"),
  sessionId: uuid("5"), taskId: "task-" + uuid("6"), siteId: "site-b", policyRevision: 7,
  originSha256: "a".repeat(64), leaseExpiresAtMs: 100_000, operationId: uuid("7"),
  tabId: uuid("8"), selectionRevision: 9,
});
const close: BrowserOnlyCloseCommand = { binding: native, closeOperationId: uuid("9"), deadlineAtMs: 95_000 };

function fixture() {
  let now = begin;
  const changes: string[] = [];
  const transport = new AbortController();
  const group = new AbortController();
  const worker = new AbortController();
  let timer: (() => void) | undefined;
  const ports = {
    fenceData: () => { changes.push("fence"); return !latch.acceptsData(); },
    proveOwnedPageAndRulesRetired: async (_command: BrowserOnlyCloseCommand, _signal: AbortSignal) => {
      changes.push("page"); group.abort(); return true;
    },
    proveDedicatedWorkerReaped: async (_signal: AbortSignal) => { changes.push("worker"); worker.abort(); return true; },
    proveInstalledSlotOff: async (_signal: AbortSignal) => { changes.push("off"); return true; },
  };
  const latch = createBrowserOnlyCloseLatch(native, {
    closeTransportLifetime: transport.signal, now: () => now,
    schedule(ms, callback) { assert.equal(ms, browserOnlyCloseBudgetMs); timer = callback; return () => { timer = undefined; }; },
  }, ports);
  return { latch, ports, changes, transport, group, worker,
    fireTimeout() { now = close.deadlineAtMs; timer?.(); },
    setTime(value: number) { now = value; },
    pendingTimer() { return !!timer; },
  };
}

it("canonical close-site accepts only the sealed complete native selection and the old lease ceiling", () => {
  const wire = encodeBrowserOnlyCloseSite(close, begin);
  assert.ok(wire, "valid close must produce one canonical wire command");
  assert.deepEqual(readBrowserOnlyCloseSite(wire, begin), close);
  assert.equal(readBrowserOnlyCloseSite(wire.replace('"version":1', '"version":1,"version":1'), begin), null);
  assert.equal(readBrowserOnlyCloseSite(wire.replace('"taskId":', '"extra":true,"taskId":'), begin), null);
  assert.equal(readBrowserOnlyCloseSite(wire.replace('"site-b"', '"https://different.example"'), begin), null);
  assert.equal(readBrowserOnlyCloseSite(wire, close.deadlineAtMs), null);
  assert.equal(encodeBrowserOnlyCloseSite({ ...close, deadlineAtMs: begin + browserOnlyCloseBudgetMs + 1 }, begin), null);
  assert.equal(encodeBrowserOnlyCloseSite({ ...close, binding: {...native, leaseExpiresAtMs: close.deadlineAtMs - 1} }, begin), null);
  assert.equal(encodeBrowserOnlyCloseSite({ ...close, closeOperationId: native.operationId }, begin), null);
});

it("close latches before fencing; only exact proof sequence yields ACK despite expected group and Worker end", async () => {
  const f = fixture();
  const wire = encodeBrowserOnlyCloseSite(close, begin);
  assert.ok(wire);
  assert.equal(f.latch.acceptsData(), true);
  const pending = f.latch.accept(wire);
  assert.equal(f.latch.acceptsData(), false);
  assert.equal(await f.latch.accept(wire), null);
  const ack = await pending;
  assert.ok(ack);
  assert.deepEqual(f.changes, ["fence", "page", "worker", "off"]);
  assert.equal(f.group.signal.aborted && f.worker.signal.aborted, true);
  assert.deepEqual(readBrowserOnlyCloseResult(ack, close, begin), { command: close, state: "browser-slot-off" });
  assert.equal(readBrowserOnlyCloseResult(ack, { ...close, closeOperationId: uuid("0") }, begin), null);
  assert.equal(readBrowserOnlyCloseResult(ack, { ...close, binding: {...native, connectionGeneration: 7} }, begin), null);
  assert.equal(readBrowserOnlyCloseResult(ack, { ...close, binding: {...native, originSha256: "b".repeat(64)} }, begin), null);
  assert.equal(readBrowserOnlyCloseResult(ack.replace('"browser-slot-off"', '"page-retired"'), close, begin), null);
  assert.equal(readBrowserOnlyCloseResult(ack, close, close.deadlineAtMs), null);
  assert.equal(await f.latch.accept(wire), null);
  assert.equal(f.pendingTimer(), false);
});

it("stale or foreign exact binding leaves other authority untouched", async () => {
  const f = fixture();
  for (const binding of [
    { ...native, browserEpoch: uuid("0") }, { ...native, connectionGeneration: 7 },
    { ...native, taskId: "task-" + uuid("0") }, { ...native, tabId: uuid("0") }, { ...native, originSha256: "b".repeat(64) },
  ]) {
    const wire = encodeBrowserOnlyCloseSite({ ...close, binding }, begin);
    assert.ok(wire);
    assert.equal(await f.latch.accept(wire), null);
  }
  assert.equal(f.latch.acceptsData(), true);
  assert.deepEqual(f.changes, []);
});

it("unproved native isolation never ACKs or permits a replay", async () => {
  const f = fixture();
  f.ports.proveInstalledSlotOff = async () => { f.changes.push("off-failed"); return false; };
  const wire = encodeBrowserOnlyCloseSite(close, begin);
  assert.ok(wire);
  assert.equal(await f.latch.accept(wire), null);
  assert.equal(await f.latch.accept(wire), null);
  assert.equal(f.latch.acceptsData(), false);
  assert.deepEqual(f.changes, ["fence", "page", "worker", "off-failed"]);
});

it("the original deadline cuts off a hung proof without invoking later ports", async () => {
  const f = fixture();
  const wire = encodeBrowserOnlyCloseSite(close, begin);
  assert.ok(wire);
  f.ports.proveOwnedPageAndRulesRetired = () => { f.changes.push("hung-page"); return new Promise(() => {}); };
  const pending = f.latch.accept(wire);
  f.fireTimeout();
  assert.equal(await pending, null);
  assert.deepEqual(f.changes, ["fence", "hung-page"]);
  assert.equal(f.latch.acceptsData(), false);
  assert.equal(f.pendingTimer(), false);
});

it("a lost close-only transport blocks a late true proof and further work", async () => {
  const f = fixture();
  const wire = encodeBrowserOnlyCloseSite(close, begin);
  assert.ok(wire);
  f.ports.proveOwnedPageAndRulesRetired = async () => { f.changes.push("page"); f.transport.abort(); return true; };
  assert.equal(await f.latch.accept(wire), null);
  assert.deepEqual(f.changes, ["fence", "page"]);
  assert.equal(f.latch.acceptsData(), false);
});

it("a backwards clock fails closed permanently for this latch", async () => {
  const f = fixture();
  const wire = encodeBrowserOnlyCloseSite(close, begin);
  assert.ok(wire);
  assert.equal(f.latch.acceptsData(), true);
  f.setTime(begin - 1);
  assert.equal(f.latch.acceptsData(), false);
  f.setTime(begin);
  assert.equal(await f.latch.accept(wire), null);
  assert.deepEqual(f.changes, []);
});
