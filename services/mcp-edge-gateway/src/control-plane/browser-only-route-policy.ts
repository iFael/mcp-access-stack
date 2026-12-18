import type { AuthenticatedEdgePrincipal } from "@mcp-access-stack/edge-protocol";
import type { EdgeAccountStore } from "./account-store.js";
import {
  readBrowserRuntimeAffinity,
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

  if (!isBrowserOnlyOperation(operation)) return unsupported();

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

type BrowserOnlyRouteError = Extract<BrowserRouteDecision, { kind: "error" }>;

type ManagedBrowserOnlyHostProof = Readonly<{
  registrationId: string;
  ownerId: string;
  routeClass: "browser-only";
  runtimeId: string;
  browserEpoch: string;
  connectionGeneration: number;
}>;

type BrowserOnlyRouteAuthorities = Readonly<{
  accounts: EdgeAccountStore;
  authenticate: () => Promise<AuthenticatedEdgePrincipal | null>;
  // Only an independently authenticated host binding may furnish this proof.
  // An advertised connector identity or the client's request is not evidence.
  verifyHost?: (target: Readonly<{ ownerId: string; runtimeId: string }>) => Promise<ManagedBrowserOnlyHostProof | null>;
  // The trusted server lookup is scoped to the authenticated owner and tab.
  readSnapshotAffinity?: (ownerId: string) => Promise<unknown>;
}>;

type BrowserOnlyRouteRecheck = BrowserOnlyRouteError | Readonly<{
  kind: "browser-only";
  runtimeId: string;
  browserEpoch: string;
  connectionGeneration: number;
}>;

/**
 * Internal, inert preflight. The caller supplies request-scoped server
 * authorities separately from route hints. No managed verifier means deny.
 * The check observes authority again; it is not a lock, a live dispatch
 * capability, or a fence spanning a future transport send.
 */
export async function prepareRegisteredBrowserOnlyRoute(
  authorities: BrowserOnlyRouteAuthorities,
  request: BrowserOnlyRouteRequest,
): Promise<BrowserOnlyRouteError | { kind: "prepared"; checkBeforeDispatch: () => Promise<BrowserOnlyRouteRecheck> }> {
  const { operation, runtimeId } = request;
  if (!isBrowserOnlyOperation(operation)) return unsupported();
  const hints = { operation, ...(runtimeId === undefined ? {} : { runtimeId }) };
  const prepared = await observeBrowserOnlyRoute(authorities, hints);
  if (prepared.kind === "error") return prepared;

  return {
    kind: "prepared",
    checkBeforeDispatch: async () => {
      const current = await observeBrowserOnlyRoute(authorities, hints);
      if (current.kind === "error") return current;
      if (current.ownerId !== prepared.ownerId || current.registrationId !== prepared.registrationId ||
          current.runtimeId !== prepared.runtimeId) return unavailable();
      if (current.browserEpoch !== prepared.browserEpoch ||
          current.connectionGeneration !== prepared.connectionGeneration) {
        return { kind: "error", code: "BROWSER_SESSION_STALE", message: "The bound browser connection changed; this route was not selected." };
      }
      return {
        kind: "browser-only", runtimeId: current.runtimeId,
        browserEpoch: current.browserEpoch, connectionGeneration: current.connectionGeneration,
      };
    },
  };
}

async function observeBrowserOnlyRoute(
  authorities: BrowserOnlyRouteAuthorities,
  hints: BrowserOnlyRouteRequest,
): Promise<BrowserOnlyRouteError | (ManagedBrowserOnlyHostProof & { kind: "browser-only" })> {
  try {
    if (!authorities.verifyHost) return unavailable();
    const authenticated = await authorities.authenticate();
    const ownerId = authenticated?.userId;
    const subject = authenticated?.subject;
    if (authenticated?.ownerScope !== "owner" || !ownerId || !subject) return unavailable();
    const principal = { ownerScope: "owner", userId: ownerId } as const;

    let affinity: BrowserOnlyTrustedContext["affinity"];
    if (hints.operation === "browser_snapshot") {
      const observed = await authorities.readSnapshotAffinity?.(ownerId);
      const bound = readBrowserRuntimeAffinity(observed);
      if (!bound || observed === null || typeof observed !== "object" ||
          !("ownerId" in observed) || observed.ownerId !== ownerId) return unavailable();
      affinity = { ...bound, ownerId };
    }
    const target = affinity?.runtimeId ?? hints.runtimeId;
    if (!target) return unavailable();
    const proof = await authorities.verifyHost({ ownerId, runtimeId: target });
    if (!proof || proof.ownerId !== ownerId || proof.routeClass !== "browser-only" || proof.runtimeId !== target) return unavailable();
    const { registrationId, connectionGeneration } = proof;
    const browser = readBrowserRuntimeAffinity({ version: 3, runtimeId: proof.runtimeId, browserEpoch: proof.browserEpoch });
    if (!browser || !Number.isSafeInteger(connectionGeneration) || connectionGeneration <= 0) return unavailable();

    // Owner authentication or the runtime grant can change during verification.
    // Refresh both before deciding. Neither read fences later external sends.
    const reauthenticated = await authorities.authenticate();
    if (reauthenticated?.ownerScope !== "owner" || reauthenticated.userId !== ownerId ||
        reauthenticated.subject !== subject) return unavailable();
    const registration = await authorities.accounts.resolveActiveBrowserOnlyRegistration(principal, registrationId);
    if (!registration) return unavailable();
    const choice = selectRegisteredBrowserOnlyRuntime({
      principal,
      registry: [{
        runtimeId: browser.runtimeId, browserEpoch: browser.browserEpoch, online: true,
        ownerId: registration.ownerUserId, routeClass: registration.routeClass,
      }],
      ...(affinity === undefined ? {} : { affinity }),
    }, hints);
    if (choice.kind === "error") return choice;
    return {
      kind: "browser-only", ownerId: registration.ownerUserId, registrationId: registration.id,
      routeClass: registration.routeClass, runtimeId: choice.runtimeId, browserEpoch: browser.browserEpoch, connectionGeneration,
    };
  } catch {
    return unavailable();
  }
}

function isBrowserOnlyOperation(operation: string): operation is "browser_tabs" | "browser_snapshot" {
  return operation === "browser_tabs" || operation === "browser_snapshot";
}

function unsupported(): BrowserOnlyRouteError {
  return { kind: "error", code: "CAPABILITY_UNSUPPORTED", message: "This runtime permits only browser reads." };
}

function unavailable(): BrowserOnlyRouteError {
  return { kind: "error", code: "RUNTIME_UNAVAILABLE", message: "No such browser runtime is available to this owner." };
}
