export type BrowserRuntimeAffinity = {
  version: 3;
  runtimeId: string;
  browserEpoch: string;
};

export type BrowserRemoteRuntime = {
  runtimeId: string;
  online: boolean;
  browserEpoch?: string;
};

export type BrowserRouteDecision =
  | { kind: "remote" }
  | { kind: "auxiliary"; state: "ready" | "start" }
  | { kind: "companion"; deviceId: string }
  | { kind: "primary-default" }
  | { kind: "error"; code: string; message: string };

export interface BrowserRouteSelectionInput {
  requestedDeviceId?: string;
  requestedRuntimeId?: string;
  affinityDeviceId?: string;
  affinityRuntime?: BrowserRuntimeAffinity;
  remote: BrowserRemoteRuntime;
  // Trusted server-side capability, never populated from tool arguments.
  // A cold start is offered only for a fresh authorized browser_open.
  auxiliary?: Readonly<BrowserRemoteRuntime & { canStart: boolean }>;
  companionDeviceIds: readonly string[];
}

export function selectBrowserExecutionRoute(
  input: BrowserRouteSelectionInput,
): BrowserRouteDecision {
  if (input.requestedDeviceId && input.requestedRuntimeId) {
    return error(
      "BROWSER_ROUTE_CONFLICT",
      "Choose either deviceId or runtimeId for a browser operation, not both.",
    );
  }

  const targetRuntimeId = input.affinityRuntime?.runtimeId ?? input.requestedRuntimeId;
  const auxiliary = input.auxiliary?.runtimeId === targetRuntimeId ? input.auxiliary : undefined;
  if (auxiliary?.runtimeId === input.remote.runtimeId) {
    return error("BROWSER_ROUTE_CONFLICT", "Browser runtime registration is ambiguous.");
  }
  const remote = auxiliary ?? input.remote;

  if (input.affinityRuntime) {
    if (input.affinityDeviceId) {
      return error(
        "BROWSER_ROUTE_CONFLICT",
        "Browser tab/task affinity points to different MCP V3 runtimes.",
      );
    }
    if (input.requestedDeviceId) {
      return error(
        "BROWSER_ROUTE_CONFLICT",
        "Requested device conflicts with the existing remote browser affinity.",
      );
    }
    if (input.requestedRuntimeId &&
        input.requestedRuntimeId !== input.affinityRuntime.runtimeId) {
      return error(
        "BROWSER_ROUTE_CONFLICT",
        "Requested runtime conflicts with the existing remote browser affinity.",
      );
    }
    if (!remote.online) {
      return error(
        "AGENT_UNAVAILABLE",
        "The MCP V3 remote runtime owning this browser context is not online.",
      );
    }
    if (!remote.browserEpoch) {
      return error(
        "BROWSER_WORKER_UNAVAILABLE",
        "The MCP V3 remote runtime owning this browser context has not advertised Browser capability. The browser operation was not dispatched.",
      );
    }
    if (remote.runtimeId !== input.affinityRuntime.runtimeId ||
        remote.browserEpoch !== input.affinityRuntime.browserEpoch) {
      return error(
        "BROWSER_SESSION_STALE",
        "The remote Browser session was recreated; this task/tab reference is stale.",
      );
    }
    return auxiliary ? { kind: "auxiliary", state: "ready" } : { kind: "remote" };
  }

  if (input.affinityDeviceId) {
    if (input.requestedRuntimeId) {
      return error(
        "BROWSER_ROUTE_CONFLICT",
        "Requested runtime conflicts with the existing companion browser affinity.",
      );
    }
    if (input.requestedDeviceId &&
        input.requestedDeviceId !== input.affinityDeviceId) {
      return error(
        "BROWSER_ROUTE_CONFLICT",
        "Requested device conflicts with the existing browser tab/task affinity.",
      );
    }
    return input.companionDeviceIds.includes(input.affinityDeviceId)
      ? { kind: "companion", deviceId: input.affinityDeviceId }
      : error(
          "AGENT_UNAVAILABLE",
          "No ready MCP V3 device can serve this bound browser context. The browser operation was not dispatched.",
        );
  }

  if (input.requestedRuntimeId) {
    if (input.requestedRuntimeId !== remote.runtimeId) {
      return error(
        "RUNTIME_UNAVAILABLE",
        "The requested MCP V3 remote runtime is not available in this account session.",
      );
    }
    if (!remote.online) {
      if (auxiliary?.canStart === true) return { kind: "auxiliary", state: "start" };
      return error(
        "AGENT_UNAVAILABLE",
        "The requested MCP V3 remote runtime is not online.",
      );
    }
    if (!remote.browserEpoch) {
      return error(
        "BROWSER_WORKER_UNAVAILABLE",
        "The requested MCP V3 remote runtime has not advertised Browser capability. The browser operation was not dispatched.",
      );
    }
    return auxiliary ? { kind: "auxiliary", state: "ready" } : { kind: "remote" };
  }

  if (input.requestedDeviceId) {
    return input.companionDeviceIds.includes(input.requestedDeviceId)
      ? { kind: "companion", deviceId: input.requestedDeviceId }
      : error(
          "AGENT_UNAVAILABLE",
          "The selected MCP V3 device is not available for this browser operation. The browser operation was not dispatched.",
        );
  }

  if (input.companionDeviceIds.length === 0) {
    return { kind: "primary-default" };
  }
  if (input.companionDeviceIds.length === 1) {
    return { kind: "companion", deviceId: input.companionDeviceIds[0]! };
  }
  return error(
    "DEVICE_SELECTION_REQUIRED",
    "More than one browser-capable MCP V3 device is online; choose deviceId or runtimeId.",
  );
}

export function readBrowserRuntimeAffinity(
  value: unknown,
): BrowserRuntimeAffinity | null {
  if (!isRecord(value) ||
      value.version !== 3 ||
      typeof value.runtimeId !== "string" ||
      !/^rt_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value.runtimeId) ||
      typeof value.browserEpoch !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value.browserEpoch)) {
    return null;
  }
  return {
    version: 3,
    runtimeId: value.runtimeId,
    browserEpoch: value.browserEpoch,
  };
}

export function browserRuntimeAffinityKey(
  userId: string,
  kind: "tab" | "task",
  id: string,
): string {
  return `browser-affinity:v3:${userId}:${kind}:${encodeURIComponent(id)}`;
}

function error(code: string, message: string): BrowserRouteDecision {
  return { kind: "error", code, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
