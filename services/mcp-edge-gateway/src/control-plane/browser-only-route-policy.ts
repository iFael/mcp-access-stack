import type { AuthenticatedEdgePrincipal } from "@mcp-access-stack/edge-protocol";
import {
  selectBrowserExecutionRoute,
  type BrowserRemoteRuntime,
  type BrowserRouteDecision,
  type BrowserRuntimeAffinity,
} from "./browser-routing.js";

type BrowserOnlyRegistration = Readonly<BrowserRemoteRuntime> & {
  readonly ownerId: string;
  readonly routeClass: "primary" | "browser-only";
};

export type BrowserOnlyTrustedContext = {
  readonly principal: Readonly<Pick<AuthenticatedEdgePrincipal, "userId" | "ownerScope">>;
  readonly registry: readonly BrowserOnlyRegistration[];
  readonly affinity?: Readonly<BrowserRuntimeAffinity> & { readonly ownerId: string };
};

export type BrowserOnlyRouteRequest = {
  readonly operation: string;
  readonly runtimeId?: string;
};

type BrowserOnlyDecision =
  | Extract<BrowserRouteDecision, { kind: "error" }>
  | { kind: "browser-only"; runtimeId: string };

/**
 * Isolated selection for an explicitly addressed browser-only runtime.
 * Context must come from the server's authenticated principal, registry and
 * tab binding, not request parameters. This policy does not do authentication,
 * admission, dispatch, or default route selection.
 */
export function selectRegisteredBrowserOnlyRuntime(
  context: BrowserOnlyTrustedContext,
  request: BrowserOnlyRouteRequest,
): BrowserOnlyDecision {
  const { affinity, principal, registry } = context;
  const { operation, runtimeId } = request;

  if (operation !== "browser_tabs" && operation !== "browser_snapshot") {
    return { kind: "error", code: "CAPABILITY_UNSUPPORTED", message: "This runtime permits only browser reads." };
  }

  if (principal.ownerScope !== "owner" || !principal.userId ||
      (affinity !== undefined && affinity.ownerId !== principal.userId) ||
      (operation === "browser_snapshot" && affinity === undefined)) return unavailable();

  const selectedId = affinity?.runtimeId ?? runtimeId;
  if (selectedId === undefined) return unavailable();
  const matches = registry.filter((entry) => entry.runtimeId === selectedId);
  const selected = matches[0];
  if (matches.length !== 1 || selected === undefined ||
      selected.ownerId !== principal.userId || selected.routeClass !== "browser-only") return unavailable();

  const route = selectBrowserExecutionRoute({
    ...(runtimeId === undefined ? {} : { requestedRuntimeId: runtimeId }),
    ...(affinity === undefined ? {} : { affinityRuntime: affinity }),
    remote: selected,
    companionDeviceIds: [],
  });
  if (route.kind === "error") return route;
  if (route.kind !== "remote") return unavailable();
  return { kind: "browser-only", runtimeId: selected.runtimeId };
}

function unavailable(): Extract<BrowserRouteDecision, { kind: "error" }> {
  return { kind: "error", code: "RUNTIME_UNAVAILABLE", message: "No such browser runtime is available to this owner." };
}
