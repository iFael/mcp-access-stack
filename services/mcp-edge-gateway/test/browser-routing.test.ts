import { describe, expect, it } from "@jest/globals";
import {
  selectBrowserExecutionRoute,
  type BrowserRuntimeAffinity,
} from "../src/control-plane/browser-routing.js";

const runtimeId = "rt_11111111-1111-4111-8111-111111111111";
const epochA = "22222222-2222-4222-8222-222222222222";
const epochB = "33333333-3333-4333-8333-333333333333";
const deviceA = "dev_44444444-4444-4444-8444-444444444444";
const deviceB = "dev_55555555-5555-4555-8555-555555555555";
const remoteAffinity: BrowserRuntimeAffinity = {
  version: 3,
  runtimeId,
  browserEpoch: epochA,
};

describe("Browser runtime routing", () => {
  it("uses the primary runtime by default when no companion is available", () => {
    expect(selectBrowserExecutionRoute({
      remote: { runtimeId, online: true, browserEpoch: epochA },
      companionDeviceIds: [],
    })).toEqual({ kind: "primary-default" });
  });

  it("never falls back to remote when an affinity-owned companion is offline", () => {
    expect(selectBrowserExecutionRoute({
      affinityDeviceId: deviceA,
      remote: { runtimeId, online: true, browserEpoch: epochA },
      companionDeviceIds: [],
    })).toMatchObject({
      kind: "error",
      code: "AGENT_UNAVAILABLE",
    });
  });

  it("allows explicit remote selection even while a companion is online", () => {
    expect(selectBrowserExecutionRoute({
      requestedRuntimeId: runtimeId,
      remote: { runtimeId, online: true, browserEpoch: epochA },
      companionDeviceIds: [deviceA],
    })).toEqual({ kind: "remote" });
  });

  it("preserves a remote affinity when runtime and browser epoch still match", () => {
    expect(selectBrowserExecutionRoute({
      affinityRuntime: remoteAffinity,
      remote: { runtimeId, online: true, browserEpoch: epochA },
      companionDeviceIds: [deviceA],
    })).toEqual({ kind: "remote" });
  });

  it("marks remote task/tab references stale after Browser recreation", () => {
    expect(selectBrowserExecutionRoute({
      affinityRuntime: remoteAffinity,
      remote: { runtimeId, online: true, browserEpoch: epochB },
      companionDeviceIds: [],
    })).toMatchObject({
      kind: "error",
      code: "BROWSER_SESSION_STALE",
    });
  });

  it("does not couple Browser affinity to transport connection generation", () => {
    const before = selectBrowserExecutionRoute({
      affinityRuntime: remoteAffinity,
      remote: { runtimeId, online: true, browserEpoch: epochA },
      companionDeviceIds: [],
    });
    const afterTransportReconnect = selectBrowserExecutionRoute({
      affinityRuntime: remoteAffinity,
      remote: { runtimeId, online: true, browserEpoch: epochA },
      companionDeviceIds: [],
    });
    expect(before).toEqual({ kind: "remote" });
    expect(afterTransportReconnect).toEqual(before);
  });

  it("rejects conflicting explicit device/runtime selectors", () => {
    expect(selectBrowserExecutionRoute({
      requestedDeviceId: deviceA,
      requestedRuntimeId: runtimeId,
      remote: { runtimeId, online: true, browserEpoch: epochA },
      companionDeviceIds: [deviceA],
    })).toMatchObject({
      kind: "error",
      code: "BROWSER_ROUTE_CONFLICT",
    });
  });

  it("requires selection when more than one companion Browser is available", () => {
    expect(selectBrowserExecutionRoute({
      remote: { runtimeId, online: true, browserEpoch: epochA },
      companionDeviceIds: [deviceA, deviceB],
    })).toMatchObject({
      kind: "error",
      code: "DEVICE_SELECTION_REQUIRED",
    });
  });
});

describe("native auxiliary Browser provider", () => {
  const primary = "rt_8ca17cbe-a4c1-4dc1-819d-5b206bb3cbbc";
  const auxiliary = "rt_4b46ac28-5b15-4c70-9093-982ef52520fe";
  const epoch = "ec1bbb21-481a-4dbd-a8b2-feb96694b626";
  const current = { runtimeId: auxiliary, online: true, browserEpoch: epoch, canStart: false };
  const input = { remote: { runtimeId: primary, online: true, browserEpoch: epoch },
    auxiliary: current, companionDeviceIds: ["pc"] };
  const bound = { version: 3 as const, runtimeId: auxiliary, browserEpoch: epoch };
  it("selects the explicit runtime or its exact affinity, never as a default", () => {
    expect(selectBrowserExecutionRoute({ ...input, requestedRuntimeId: auxiliary })).toEqual({ kind: "auxiliary", state: "ready" });
    expect(selectBrowserExecutionRoute({ ...input, affinityRuntime: bound })).toEqual({ kind: "auxiliary", state: "ready" });
    expect(selectBrowserExecutionRoute({ ...input, requestedRuntimeId: primary })).toEqual({ kind: "remote" });
    expect(selectBrowserExecutionRoute(input)).toEqual({ kind: "companion", deviceId: "pc" });
  });
  it("allows a fresh authorized cold open but never revives an old affinity", () => {
    const cold = { ...input, auxiliary: { runtimeId: auxiliary, online: false, canStart: true } };
    expect(selectBrowserExecutionRoute({ ...cold, requestedRuntimeId: auxiliary })).toEqual({ kind: "auxiliary", state: "start" });
    expect(selectBrowserExecutionRoute({ ...cold, affinityRuntime: bound })).toMatchObject({ kind: "error", code: "AGENT_UNAVAILABLE" });
    expect(selectBrowserExecutionRoute({ ...input, affinityRuntime: { ...bound, browserEpoch: primary } }))
      .toMatchObject({ kind: "error", code: "BROWSER_SESSION_STALE" });
  });
  it("refuses conflicting selections and an unavailable auxiliary route without fallback", () => {
    expect(selectBrowserExecutionRoute({ ...input, requestedRuntimeId: auxiliary, affinityDeviceId: "pc" }))
      .toMatchObject({ kind: "error", code: "BROWSER_ROUTE_CONFLICT" });
    expect(selectBrowserExecutionRoute({ ...input, requestedRuntimeId: auxiliary, requestedDeviceId: "pc" }))
      .toMatchObject({ kind: "error", code: "BROWSER_ROUTE_CONFLICT" });
    expect(selectBrowserExecutionRoute({ ...input, requestedRuntimeId: primary, auxiliary: { ...current, runtimeId: primary } }))
      .toMatchObject({ kind: "error", code: "BROWSER_ROUTE_CONFLICT" });
    const { auxiliary: _missing, ...withoutAuxiliary } = input;
    expect(selectBrowserExecutionRoute({ ...withoutAuxiliary, requestedRuntimeId: auxiliary }))
      .toMatchObject({ kind: "error", code: "RUNTIME_UNAVAILABLE" });
  });
});
