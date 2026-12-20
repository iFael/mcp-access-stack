import { expect, it } from "@jest/globals";
import { createBrowserOnlyPhaseSender, createBrowserOnlyPhaseRelay, createBrowserOnlyPhaseWireChannel } from "../src/browser-only-phase-ipc.js";

const id = (tail: number) => "10000000-0000-4000-8000-" + String(tail).padStart(12, "0");
const selected = () => ({
  binding: {
    operationId: id(1), ownerUserId: "owner-fixture", sessionId: id(2), taskId: "task-" + id(3),
    registrationId: "registration", slotRevision: 3, runtimeId: "rt_" + id(4), browserEpoch: id(5),
    connectionGeneration: 4, attemptId: "bca_" + id(6), policyRevision: 2, leaseExpiresAtMs: Date.now() + 60_000,
  },
  tabId: "tab-2", selectionRevision: 3,
});

it("runs the phase query over the bounded text wire and stops on exact child END", async () => {
  const lifetime = new AbortController();
  const terminal = new AbortController();
  const expected = selected();
  let observed = 0;
  const phase = {
    phase: "view-only-safe" as const, profileId: "pinned-fixture", tabId: expected.tabId,
    selectionRevision: expected.selectionRevision, expiresAtMs: Date.now() + 2_000,
  };
  const edge = createBrowserOnlyPhaseWireChannel(() => !lifetime.signal.aborted, (text): boolean => {
    queueMicrotask(() => gateway.receive(text));
    return true;
  });
  const gateway = createBrowserOnlyPhaseWireChannel(() => !lifetime.signal.aborted, (text): boolean => {
    queueMicrotask(() => edge.receive(text));
    return true;
  });
  const sender = createBrowserOnlyPhaseSender(edge.link, lifetime.signal, () => true);
  const stop = createBrowserOnlyPhaseRelay(gateway.link, lifetime.signal, async (request, signal) => {
    observed++;
    if (signal.aborted || JSON.stringify(request) !== JSON.stringify(expected)) return null;
    return { ended: terminal.signal, current: () => terminal.signal.aborted ? null : phase, close: () => terminal.abort() };
  });
  if (!sender || !stop) throw new Error("Expected phase wire pair");
  try {
    expect(gateway.receive('{"type":"mcp:browser-only-phase:request","oversize":"' + "a".repeat(5000) + '"}')).toBe(true);
    expect(gateway.receive('{"type":"open-result"}')).toBe(false);
    expect(observed).toBe(0);
    await expect(sender.observe({ ...expected, tabId: "foreign-tab" }, lifetime.signal)).resolves.toBeNull();
    const read = await sender.observe(expected, lifetime.signal);
    expect(read?.current()).toEqual(phase);
    expect(observed).toBe(2);
    if (!read) throw new Error("Expected current phase");
    const ended = new Promise<boolean>(resolve => read.ended.addEventListener("abort", () => resolve(true), { once: true }));
    terminal.abort();
    await expect(ended).resolves.toBe(true);
    expect(read.current()).toBeNull();
    await expect(sender.observe(expected, lifetime.signal)).resolves.toBeNull();
  } finally {
    lifetime.abort(); sender.close(); stop();
  }
});
