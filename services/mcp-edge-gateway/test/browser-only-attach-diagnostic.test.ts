import { expect, it, jest } from "@jest/globals";
import { createBrowserOnlyAttachDiagnostic } from "../src/control-plane/browser-only-attach-diagnostic.js";

it("emits no data for an unauthorized or fast successful upgrade", () => {
  for (const authenticated of [false, true]) {
    const controller = new AbortController();
    const messages: string[] = [];
    let now = 100;
    const trace = createBrowserOnlyAttachDiagnostic("worker", controller.signal, () => now, value => messages.push(value));
    if (authenticated) trace.mark("credential");
    now += authenticated ? 999 : 4000;
    if (!authenticated) controller.abort("private reason");
    trace.finish();
    expect(messages).toEqual([]);
  }
});

it("emits one bounded summary for a canceled protected upgrade", () => {
  const controller = new AbortController();
  const messages: string[] = [];
  let now = 100;
  const trace = createBrowserOnlyAttachDiagnostic("durable-object", controller.signal, () => now, value => messages.push(value));
  trace.mark("credential");
  now += 260;
  trace.mark("gate");
  now += 20_000;
  controller.abort("private reason");
  trace.mark("socket");
  trace.finish();
  expect(messages).toEqual([
    'VM2_ATTACH_DIAGNOSTIC {"surface":"durable-object","canceled":true,"elapsed250ms":40,"stages250ms":{"credential":0,"gate":1}}',
  ]);
});

it("records completion only after the protected upgrade exceeds the reporting threshold", () => {
  const controller = new AbortController();
  const messages: string[] = [];
  let now = 100;
  const trace = createBrowserOnlyAttachDiagnostic("worker", controller.signal, () => now, value => messages.push(value));
  trace.mark("credential");
  trace.mark("forward");
  now += 1200;
  trace.mark("socket");
  trace.finish();
  controller.abort("private reason");
  expect(messages).toEqual([
    'VM2_ATTACH_DIAGNOSTIC {"surface":"worker","canceled":false,"elapsed250ms":4,"stages250ms":{"credential":0,"forward":0,"socket":4}}',
  ]);
});

it("reports where authenticated upgrades are waiting without depending on cancellation", () => {
  jest.useFakeTimers({ now: 0 });
  try {
    const worker = new AbortController();
    const durable = new AbortController();
    const messages: string[] = [];
    const emit = (value: string) => { messages.push(value); };
    const waitingForDurableObject = createBrowserOnlyAttachDiagnostic("worker", worker.signal, Date.now, emit);
    const waitingForProof = createBrowserOnlyAttachDiagnostic("durable-object", durable.signal, Date.now, emit);
    waitingForDurableObject.mark("credential");
    waitingForDurableObject.mark("forward");
    waitingForProof.mark("credential");
    waitingForProof.mark("gate");
    waitingForProof.mark("proof-read");
    jest.advanceTimersByTime(1_000);
    expect(messages).toEqual([
      'VM2_ATTACH_PENDING {"surface":"worker","elapsed250ms":4,"stages250ms":{"credential":0,"forward":0}}',
      'VM2_ATTACH_PENDING {"surface":"durable-object","elapsed250ms":4,"stages250ms":{"credential":0,"gate":0,"proof-read":0}}',
    ]);
    jest.advanceTimersByTime(4_000);
    expect(messages).toHaveLength(2);
    waitingForDurableObject.finish();
    durable.abort("private reason");
    expect(messages.filter(message => message.startsWith("VM2_ATTACH_DIAGNOSTIC "))).toHaveLength(2);
  } finally {
    jest.useRealTimers();
  }
});

it("does not leave a pending event scheduled after early settlement or failed authentication", () => {
  jest.useFakeTimers({ now: 0 });
  try {
    const messages: string[] = [];
    const emit = (value: string) => { messages.push(value); };
    const unauthenticated = createBrowserOnlyAttachDiagnostic("worker", new AbortController().signal, Date.now, emit);
    const settled = createBrowserOnlyAttachDiagnostic("worker", new AbortController().signal, Date.now, emit);
    const controller = new AbortController();
    const canceled = createBrowserOnlyAttachDiagnostic("durable-object", controller.signal, Date.now, emit);
    settled.mark("credential");
    canceled.mark("credential");
    jest.advanceTimersByTime(500);
    settled.finish();
    controller.abort("private reason");
    jest.advanceTimersByTime(5_000);
    unauthenticated.finish();
    expect(messages.some(message => message.startsWith("VM2_ATTACH_PENDING "))).toBe(false);
    expect(messages).toHaveLength(1);
  } finally {
    jest.useRealTimers();
  }
});
