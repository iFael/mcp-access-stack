import { expect, it } from "@jest/globals";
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
