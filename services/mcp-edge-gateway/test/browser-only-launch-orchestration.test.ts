import assert from "node:assert/strict";
import { jest } from "@jest/globals";
import type { Vm2LaunchBinding, Vm2LaunchBootBinding, Vm2LaunchIntent } from "@vs-code-gpt/shared/browser-only-launch-contract";
import {
  launchVm2AndOpenOnce, matchesVm2HostOff, signVm2LaunchThroughBinding, type Vm2LaunchOrchestration,
} from "../src/control-plane/browser-only-launch-orchestration.js";
import { vm2LaunchDiagnostic, type Vm2LaunchDiagnosticStage } from "../src/control-plane/vm2-launch-diagnostics.js";
import { authorityUrl, makeVm2LaunchRequest, signerUrl } from "../src/control-plane/vm2-launch-authority-protocol.js";

const intent = (): Vm2LaunchIntent => {
  const now = Date.now();
  return { version: 1, operationId: "00000000-0000-4000-8000-000000000001", kind: "start",
    policyRevision: 1, priorGeneration: 0, priorChallengeExpiresAtMs: 0,
    issuedAtMs: now, expiresAtMs: now + 10_000, binding: {} as Vm2LaunchBinding };
};
const peer = Object.freeze({ attemptId: "synthetic-new-peer" });
function fakePorts(events: string[]): Vm2LaunchOrchestration<typeof peer, string> {
  return {
    async reserve() { events.push("reserved"); return { kind: "reserved", intent: intent(), intentSha256: "a".repeat(64) }; },
    async dispatchOnce() { events.push("dispatch"); return { claim: true }; },
    async recordHostClaim() { events.push("host-claimed"); return true; },
    async waitForPeer() { events.push("wait"); return peer; },
    async recordPeerReady(_, p) { events.push("peer-ready"); return p === peer; },
    async openOnPeer(p) { assert.equal(p, peer); events.push("open"); return "opened"; },
    async markUnconfirmed() { events.push("unconfirmed"); },
  };
}
test("VM2 cold opening waits for both the host claim and the proved new peer", async () => {
  const events: string[] = [], entered = Promise.withResolvers<void>(), proof = Promise.withResolvers<typeof peer>();
  const result = launchVm2AndOpenOnce(new AbortController().signal, { ...fakePorts(events),
    async waitForPeer() { events.push("wait"); entered.resolve(); return proof.promise; },
  });
  await entered.promise;
  assert.deepEqual(events, ["reserved", "dispatch", "host-claimed", "wait"]);
  proof.resolve(peer);
  assert.equal(await result, "opened");
  assert.deepEqual(events, ["reserved", "dispatch", "host-claimed", "wait", "peer-ready", "open"]);
});
test("VM2 absent authority never dispatches; unknown ACK or stale peer never opens or retries", async () => {
  const signal = new AbortController().signal, first: string[] = [], second: string[] = [], third: string[] = [];
  assert.equal(await launchVm2AndOpenOnce(signal, { ...fakePorts(first),
    async reserve() { return { kind: "denied" }; },
  }), null);
  assert.deepEqual(first, []);
  assert.equal(await launchVm2AndOpenOnce(signal, { ...fakePorts(second),
    async dispatchOnce() { second.push("dispatch"); throw new Error("synthetic lost acknowledgement"); },
  }), null);
  assert.deepEqual(second, ["reserved", "dispatch", "unconfirmed"]);
  assert.equal(await launchVm2AndOpenOnce(signal, { ...fakePorts(third),
    async recordPeerReady() { third.push("peer-refused"); return false; },
  }), null);
  assert.deepEqual(third, ["reserved", "dispatch", "host-claimed", "wait", "peer-refused", "unconfirmed"]);
});
test("VM2 cancellation during mutating delivery seals ambiguity and never opens", async () => {
  const events: string[] = [], abort = new AbortController();
  const result = await launchVm2AndOpenOnce(abort.signal, { ...fakePorts(events),
    async dispatchOnce() { events.push("dispatch"); abort.abort(); return new Promise(() => {}); },
  });
  assert.equal(result, null);
  assert.deepEqual(events, ["reserved", "dispatch", "unconfirmed"]);
});
test("VM2 OFF evidence is time-bound, checks genesis separately, and cannot substitute production signing", async () => {
  const now = Date.now(), binding = { slotId: "auxiliary" } as Vm2LaunchBinding;
  const genesis = { version: 1, kind: "host-off", policyRevision: 2, binding,
    connectionGeneration: 0, observedAtMs: now - 10 };
  assert.equal(matchesVm2HostOff(binding, 2, null, genesis, now), true);
  assert.equal(matchesVm2HostOff(binding, 2, null, { ...genesis, connectionGeneration: 1 }, now), false);
  assert.equal(matchesVm2HostOff(binding, 2, null, { ...genesis, observedAtMs: now - 15001 }, now), false);
  const prepared = { kind: "reserved" as const, intent: intent(), intentSha256: "b".repeat(64) };
  const signal = new AbortController().signal;
  assert.equal(await signVm2LaunchThroughBinding(undefined, "x".repeat(43), prepared, signal), null);
  const other = { fetch: async () => Response.json({ signature: "c".repeat(128), unexpected: true }) };
  assert.equal(await signVm2LaunchThroughBinding(other, "x".repeat(43), prepared, signal), null);
});

test("VM2 no-submit proof can restore durable OFF; a failed CAS keeps reconciliation", async () => {
  for (const proved of [true, false]) {
    const events: string[] = [];
    assert.equal(await launchVm2AndOpenOnce(new AbortController().signal, { ...fakePorts(events),
      async dispatchOnce() { events.push("signature-unavailable"); return null; },
      async cancelNeverSubmitted() { events.push("prove-never-submitted"); return proved; },
    }), null);
    assert.deepEqual(events, ["reserved", "signature-unavailable", "prove-never-submitted",
      ...(proved ? [] : ["unconfirmed"])]);
  }
});

test("VM2 native first-boot diagnostics never expose payloads or affect a signer refusal", async () => {
  const spy = jest.spyOn(console, "info").mockImplementation(() => {});
  const deployed = { kind: "reserved" as const, intent: { ...intent(), version: 2 as const,
    binding: {} as Vm2LaunchBootBinding }, intentSha256: "b".repeat(64) };
  const token = "S".repeat(43);
  const signal = new AbortController().signal;
  const marker = (value: string) => ["VM2_NATIVE_LAUNCH_DIAGNOSTIC " + value];
  try {
    assert.equal(await signVm2LaunchThroughBinding(undefined, token, deployed, signal), null);
    assert.equal(await signVm2LaunchThroughBinding({ fetch: async () =>
      new Response("must-not-appear:" + token, { status: 404 }) }, token, deployed, signal), null);
    assert.equal(await signVm2LaunchThroughBinding({ fetch: async () =>
      Response.json({ signature: "c".repeat(128), credential: token }) }, token, deployed, signal), null);
    assert.equal(await signVm2LaunchThroughBinding({ fetch: async () =>
      { throw new Error("must-not-appear:" + token); } }, token, deployed, signal), null);
    assert.equal(await signVm2LaunchThroughBinding({ fetch: async () =>
      Response.json({ signature: "d".repeat(128) }) }, token, deployed, signal), "d".repeat(128));
    vm2LaunchDiagnostic(token as Vm2LaunchDiagnosticStage);
    assert.deepEqual(Array.from(spy.mock.calls, call => Array.from(call)), [
      marker("sign-attempt"), marker("sign-config-denied"),
      marker("sign-attempt"), marker("sign-http-rejected"),
      marker("sign-attempt"), marker("sign-response-rejected"),
      marker("sign-attempt"), marker("sign-transport-exception"),
      marker("sign-attempt"), marker("sign-accepted"),
    ]);
    spy.mockImplementation(() => { throw new Error("logging unavailable"); });
    assert.equal(await signVm2LaunchThroughBinding(undefined, token, deployed, signal), null);
  } finally {
    spy.mockRestore();
  }
});

test("VM2 initial launch uses manual redirects on both private hops and refuses a redirected signer response", async () => {
  const prepared = { kind: "reserved" as const, intent: intent(), intentSha256: "b".repeat(64) };
  const signal = new AbortController().signal;
  const token = "x".repeat(43);
  const requests: Array<{url: string; redirect: RequestRedirect | undefined}> = [];
  const result = await signVm2LaunchThroughBinding({
    async fetch(url, init) {
      requests.push({url, redirect: init.redirect});
      return new Response(JSON.stringify({signature: "c".repeat(128)}), {
        status: 307, headers: {location: "https://vm2-launch-signing.internal/never-follow"},
      });
    },
  }, token, prepared, signal);
  assert.equal(result, null);
  assert.deepEqual(requests, [{url: signerUrl, redirect: "manual"}]);

  const authorityRequest = makeVm2LaunchRequest(authorityUrl, token,
    {intent: prepared.intent, intentSha256: prepared.intentSha256}, signal);
  assert.equal(authorityRequest.url, authorityUrl);
  assert.equal(authorityRequest.method, "POST");
  assert.equal(authorityRequest.redirect, "manual");
});
