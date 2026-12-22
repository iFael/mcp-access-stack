import assert from "node:assert/strict";
import { acceptsVm2OpenSse, vm2OpenEventStream } from "../src/control-plane/browser-only-open-sse.js";

test("VM2 open SSE is negotiated and does not start without downstream demand", async () => {
  assert.equal(acceptsVm2OpenSse(new Request("https://local.invalid/mcp", {
    headers: { accept: "application/json, text/event-stream;q=0" },
  })), false);
  assert.equal(acceptsVm2OpenSse(new Request("https://local.invalid/mcp", {
    headers: { accept: "application/json, text/event-stream" },
  })), true);
  const linked = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  const response = vm2OpenEventStream(new AbortController().signal, 5, async wire => {
    linked.resolve();
    await proceed.promise;
    if (await wire.waitForDemand(Date.now() + 10_000)) assert.equal(wire.emit("safe-result", () => true), true);
  }, value => value, 3);
  let started = false; void linked.promise.then(() => { started = true; });
  await Promise.resolve();
  assert.equal(started, false);
  assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const reader = response.body!.getReader(), decode = new TextDecoder();
  assert.equal(decode.decode((await reader.read()).value), ": waiting\n\n");
  await linked.promise;
  proceed.resolve();
  const finalEvent = decode.decode((await reader.read()).value);
  assert.equal(finalEvent, 'data: {"jsonrpc":"2.0","id":5,"result":"safe-result"}\n\n');
  assert.equal((await reader.read()).done, true);
});

test("VM2 open SSE rejects final publication after revoke and never leaks a result", async () => {
  const response = vm2OpenEventStream(new AbortController().signal, 6, async wire => {
    if (await wire.waitForDemand(Date.now() + 10_000)) assert.equal(wire.emit("must-not-escape", () => false), false);
  }, value => value);
  const text = await response.text();
  assert.match(text, /BROWSER_ONLY_SITE_OPEN_UNAVAILABLE/u);
  assert.doesNotMatch(text, /must-not-escape/u);
  assert.equal(text.split("data: ").length, 2);
});

test("VM2 open SSE disconnect aborts the same authenticated operation before a later result", async () => {
  const abort = new AbortController(), entered = Promise.withResolvers<void>(), later = Promise.withResolvers<void>();
  let checked: boolean | undefined;
  const response = vm2OpenEventStream(abort.signal, 7, async wire => {
    entered.resolve();
    await later.promise;
    checked = await wire.waitForDemand(Date.now() + 10_000);
  }, value => value, 60_000);
  const reader = response.body!.getReader(), reading = reader.read();
  await entered.promise;
  abort.abort();
  assert.equal((await reading).done, true);
  later.resolve();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(checked, false);
});

test("VM2 open SSE releases the final wait at receipt expiry, even without another pull", async () => {
  const letReceiptArrive = Promise.withResolvers<void>(), finalWait = Promise.withResolvers<boolean>();
  const response = vm2OpenEventStream(new AbortController().signal, 8, async wire => {
    await letReceiptArrive.promise;
    finalWait.resolve(await wire.waitForDemand(Date.now() + 20));
  }, value => value, 3);
  const reader = response.body!.getReader(), decode = new TextDecoder();
  assert.equal(decode.decode((await reader.read()).value), ": waiting\n\n");
  letReceiptArrive.resolve();
  assert.equal(await finalWait.promise, false);
  const final = decode.decode((await reader.read()).value);
  assert.match(final, /BROWSER_ONLY_SITE_OPEN_UNAVAILABLE/u);
  assert.equal((await reader.read()).done, true);
});
