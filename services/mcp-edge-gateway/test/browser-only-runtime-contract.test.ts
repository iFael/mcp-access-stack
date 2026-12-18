import { selectBrowserExecutionRoute } from "../src/control-plane/browser-routing.js";
import { selectFixtureBrowserOnlyRuntime, type BrowserOnlyProbe } from "./browser-only-routing.fixture.js";

const PRIMARY = "rt_11111111-1111-4111-8111-111111111111";
const AUXILIARY = "rt_22222222-2222-4222-8222-222222222222";
const UNKNOWN = "rt_33333333-3333-4333-8333-333333333333";
const EPOCH = "11111111-1111-4111-8111-111111111112";
const OLD_EPOCH = "11111111-1111-4111-8111-111111111113";
const owner = { userId: "fixture-owner", ownerScope: "owner" };
const primary = { runtimeId: PRIMARY, ownerId: owner.userId, routeClass: "primary", online: true, browserEpoch: EPOCH } as const;
const auxiliary = { runtimeId: AUXILIARY, ownerId: owner.userId, routeClass: "browser-only", online: true, browserEpoch: EPOCH } as const;
const bound = { ownerId: owner.userId, runtimeId: AUXILIARY, browserEpoch: EPOCH, version: 3 } as const;

function probe(input: Partial<BrowserOnlyProbe> = {}) {
  const request: BrowserOnlyProbe = { operation: "browser_tabs", principal: owner, registry: [primary, auxiliary], ...input };
  const dispatches: Array<{ runtimeId: string; operation: string }> = [];
  const route = request.operation !== "browser_tabs" || request.runtimeId !== undefined || request.affinity !== undefined
    ? selectFixtureBrowserOnlyRuntime(request)
    : selectBrowserExecutionRoute({ remote: primary, companionDeviceIds: [] });
  if (route.kind === "error") return { code: route.code, dispatches };
  if (route.kind === "browser-only" || route.kind === "primary-default") {
    const runtimeId = route.kind === "browser-only" ? route.runtimeId : PRIMARY;
    dispatches.push({ runtimeId, operation: request.operation });
    return { tabs: [runtimeId === AUXILIARY ? "auxiliary-fixture-tab" : "primary-fixture-tab"], dispatches };
  }
  throw new Error("The contract did not select an explicit browser-only route or reserve the primary default.");
}

describe("browser-only routing contract (no live registry)", () => {
  it("delivers the fixture tab only on the registered owner-selected runtime", () => {
    expect(probe({ runtimeId: AUXILIARY })).toEqual({
      tabs: ["auxiliary-fixture-tab"],
      dispatches: [{ runtimeId: AUXILIARY, operation: "browser_tabs" }],
    });
  });

  it("keeps the primary default when the auxiliary is unavailable", () => {
    expect(probe({ registry: [primary, { ...auxiliary, online: false }] })).toEqual({
      tabs: ["primary-fixture-tab"],
      dispatches: [{ runtimeId: PRIMARY, operation: "browser_tabs" }],
    });
  });

  it("continues an owner-bound fixture tab on its exact runtime and epoch", () => {
    expect(probe({ operation: "browser_snapshot", affinity: bound })).toEqual({
      tabs: ["auxiliary-fixture-tab"],
      dispatches: [{ runtimeId: AUXILIARY, operation: "browser_snapshot" }],
    });
  });

  it.each([
    ["another owner", { runtimeId: AUXILIARY, principal: { userId: "fixture-other-owner", ownerScope: "owner" } }, "RUNTIME_UNAVAILABLE"],
    ["a non-owner role", { runtimeId: AUXILIARY, principal: { ...owner, ownerScope: "viewer" } }, "RUNTIME_UNAVAILABLE"],
    ["an unknown runtime", { runtimeId: UNKNOWN }, "RUNTIME_UNAVAILABLE"],
    ["an unregistered runtime", { runtimeId: AUXILIARY, registry: [] }, "RUNTIME_UNAVAILABLE"],
    ["an ambiguous identity", { runtimeId: AUXILIARY, registry: [auxiliary, auxiliary] }, "RUNTIME_UNAVAILABLE"],
    ["an offline registered runtime", { runtimeId: AUXILIARY, registry: [{ ...auxiliary, online: false }] }, "AGENT_UNAVAILABLE"],
    ["a connected runtime without browser capability", { runtimeId: AUXILIARY, registry: [primary, { runtimeId: AUXILIARY, ownerId: owner.userId, routeClass: "browser-only", online: true }] }, "BROWSER_WORKER_UNAVAILABLE"],
    ["an unbound snapshot with no selected runtime", { operation: "browser_snapshot" }, "RUNTIME_UNAVAILABLE"],
    ["a snapshot without verified tab affinity", { operation: "browser_snapshot", runtimeId: AUXILIARY }, "RUNTIME_UNAVAILABLE"],
    ["a stale tab epoch", { operation: "browser_snapshot", affinity: { ...bound, browserEpoch: OLD_EPOCH } }, "BROWSER_SESSION_STALE"],
    ["an affinity owned by someone else", { operation: "browser_snapshot", affinity: { ...bound, ownerId: "fixture-other-owner" } }, "RUNTIME_UNAVAILABLE"],
    ["a request to move a bound tab", { operation: "browser_snapshot", affinity: bound, runtimeId: PRIMARY }, "BROWSER_ROUTE_CONFLICT"],
    ["a non-browser operation", { operation: "run_command", runtimeId: AUXILIARY }, "CAPABILITY_UNSUPPORTED"],
    ["a file operation", { operation: "read_file", runtimeId: AUXILIARY }, "CAPABILITY_UNSUPPORTED"],
  ] as const)("does not dispatch to either runtime for %s", (_label, input, code) => {
    expect(probe(input)).toEqual({ code, dispatches: [] });
  });
});
