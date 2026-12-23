import { vm2LaunchDiagnostic, type Vm2LaunchDiagnosticStage } from "./vm2-launch-diagnostics.js";
import type { Vm2AnyLaunchIntent, Vm2RecoveryLaunchIntent, Vm2LaunchBinding, Vm2LaunchBootBinding, Vm2LaunchIntent } from
  "../../../../packages/mcp-core/src/browser-only-launch-contract.js";

type Reservation<I extends Vm2AnyLaunchIntent | Vm2RecoveryLaunchIntent> = Readonly<{ kind: "reserved"; intent: I; intentSha256: string }> |
  Readonly<{ kind: "denied" | "unconfirmed" }>;
export type Vm2ReservedLaunch<I extends Vm2AnyLaunchIntent | Vm2RecoveryLaunchIntent = Vm2LaunchIntent> = Extract<Reservation<I>, { kind: "reserved" }>;
export type Vm2LaunchOrchestration<Peer, Opened, I extends Vm2AnyLaunchIntent | Vm2RecoveryLaunchIntent = Vm2LaunchIntent> = Readonly<{
  reserve(): Promise<Reservation<I>>;
  dispatchOnce(reservation: Vm2ReservedLaunch<I>, signal: AbortSignal): Promise<unknown>;
  recordHostClaim(reservation: Vm2ReservedLaunch<I>, raw: unknown, signal: AbortSignal): Promise<boolean>;
  waitForPeer(reservation: Vm2ReservedLaunch<I>, signal: AbortSignal): Promise<Peer | null>;
  recordPeerReady(reservation: Vm2ReservedLaunch<I>, peer: Peer, signal: AbortSignal): Promise<boolean>;
  openOnPeer(peer: Peer, signal: AbortSignal): Promise<Opened | null>;
  /** Only a durable no-submit CAS may free the prior OFF cursor. */
  cancelNeverSubmitted?(reservation: Vm2ReservedLaunch<I>): Promise<boolean>;
  markUnconfirmed(reservation: Vm2ReservedLaunch<I>): Promise<unknown>;
}>;

function raceAbort<T>(value: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) {
    void value.catch(() => undefined);
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    const abort = () => resolve(null);
    signal.addEventListener("abort", abort, { once: true });
    void value.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** One owner request may arm exactly one host dispatch. Neither an ACK nor
 * an expired wait grants site access. Mutating transport is never retried. */
export async function launchVm2AndOpenOnce<Peer, Opened, I extends Vm2AnyLaunchIntent | Vm2RecoveryLaunchIntent = Vm2LaunchIntent>(
  requestSignal: AbortSignal, ports: Vm2LaunchOrchestration<Peer, Opened, I>): Promise<Opened | null> {
  if (requestSignal.aborted) return null;
  let reservation: Vm2ReservedLaunch<I> | undefined;
  let authoritativePeer = false;
  try {
    const prepared = await ports.reserve();
    if (prepared.kind !== "reserved") return null;
    reservation = prepared;
    const remaining = prepared.intent.expiresAtMs - Date.now();
    if (requestSignal.aborted || !Number.isSafeInteger(remaining) || remaining <= 0 || remaining > 60_000) return null;
    const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(remaining)]);
    const live = () => !signal.aborted && Date.now() < prepared.intent.expiresAtMs;
    if (!live()) return null;
    const claimed = await raceAbort(ports.dispatchOnce(prepared, signal), signal);
    if (claimed === null || !live() || await raceAbort(ports.recordHostClaim(prepared, claimed, signal), signal) !== true ||
        !live()) return null;
    const peer = await raceAbort(ports.waitForPeer(prepared, signal), signal);
    if (peer === null || !live() || await raceAbort(ports.recordPeerReady(prepared, peer, signal), signal) !== true) return null;
    authoritativePeer = true;
    return live() ? await ports.openOnPeer(peer, signal) : null;
  } catch { return null; }
  finally {
    // Missing ACK, cancellation or timeout leaves a durable reconciliation
    // barrier. An already-proven peer remains a fact even if site open failed.
    if (reservation && !authoritativePeer) {
      const cancelled = await ports.cancelNeverSubmitted?.(reservation).catch(() => false);
      if (!cancelled) await ports.markUnconfirmed(reservation).catch(() => undefined);
    }
  }
}

export type Vm2LaunchOffSelector = Readonly<{
  operationId: string;
  intentSha256: string;
  connectionGeneration: number;
}> | null;

type Vm2BootOrSiteBinding = Vm2LaunchBinding | Vm2LaunchBootBinding;
export function sameVm2LaunchBinding(expected: Vm2BootOrSiteBinding, actual: unknown): boolean {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
  const pinned = expected as unknown as Record<string, unknown>;
  const keys = Object.keys(pinned);
  const value = actual as Record<string, unknown>;
  return Object.keys(value).length === keys.length &&
    keys.every(k => Object.hasOwn(value, k) && value[k] === pinned[k]);
}

export function matchesVm2HostOff(expected: Vm2BootOrSiteBinding, policyRevision: number,
  selector: Vm2LaunchOffSelector, actual: unknown, now = Date.now()): actual is Record<string, unknown> {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
  const x = actual as Record<string, unknown>;
  if (typeof x.observedAtMs !== "number" || !Number.isSafeInteger(x.observedAtMs) ||
      x.observedAtMs <= 0 || x.observedAtMs > now || now - x.observedAtMs > 15_000) return false;
  const version = "browserProfile" in expected ? 2 : 1;
  if (selector === null) return Object.keys(x).length === 6 && x.version === version && x.kind === "host-off" &&
    x.policyRevision === policyRevision && x.connectionGeneration === 0 && sameVm2LaunchBinding(expected, x.binding);
  // The correlated previous-operation receipt format is unchanged. V2
  // journal/intent identity itself is separately pinned by the caller.
  return Object.keys(x).length === 6 && x.version === 1 && x.kind === "slot-off" && x.operationId === selector.operationId &&
    x.intentSha256 === selector.intentSha256 && x.connectionGeneration === selector.connectionGeneration;
}

/** Only a distinct deployment service binding can sign. No URL/token from
 * the owner request, no public fallback, and no presumption of authority. */
export async function signVm2LaunchThroughBinding(binding: {
  fetch(input: string, init: RequestInit): Promise<Response>;
} | undefined,
  token: string | undefined, prepared: Vm2ReservedLaunch<Vm2AnyLaunchIntent>, signal: AbortSignal): Promise<string | null> {
  const trace = (stage: Vm2LaunchDiagnosticStage) => {
    if (prepared.intent.version === 2 && prepared.intent.kind === "start") vm2LaunchDiagnostic(stage);
  };
  trace("sign-attempt");
  if (!binding || typeof token !== "string" || token.length < 43 || token.length > 128 ||
      !/^[A-Za-z0-9_-]+$/u.test(token) || signal.aborted) {
    trace(signal.aborted ? "sign-aborted" : "sign-config-denied");
    return null;
  }
  let reading = false;
  try {
    // Older Workers reject redirect:"error" before dispatch. Never follow a redirect;
    // the strict 200-only check below refuses the response on this fixed binding.
    const result = await binding.fetch("https://vm2-launch-signing.internal/v1/sign", {
      method: "POST", redirect: "manual", signal,
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ intent: prepared.intent, intentSha256: prepared.intentSha256 }),
    });
    if (result.status !== 200 || !result.body || signal.aborted) {
      trace(signal.aborted ? "sign-aborted" : result.status !== 200 ? "sign-http-rejected" : "sign-response-rejected");
      await result.body?.cancel().catch(() => undefined);
      return null;
    }
    reading = true;
    const reader = result.body.getReader(), bytes = new Uint8Array(512);
    let n = 0;
    try {
      for (;;) {
        const x = await reader.read();
        if (x.done) break;
        if (x.value.byteLength > bytes.length - n || signal.aborted) {
          trace(signal.aborted ? "sign-aborted" : "sign-response-rejected");
          return null;
        }
        bytes.set(x.value, n);
        n += x.value.byteLength;
      }
      const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, n)));
      if (signal.aborted || !payload || typeof payload !== "object" || Array.isArray(payload) ||
          Object.keys(payload).length !== 1 || !Object.hasOwn(payload, "signature")) {
        trace(signal.aborted ? "sign-aborted" : "sign-response-rejected");
        return null;
      }
      const { signature } = payload as { signature?: unknown };
      const accepted = typeof signature === "string" && signature.length === 128 && /^[a-f0-9]{128}$/u.test(signature)
        ? signature : null;
      trace(accepted ? "sign-accepted" : "sign-response-rejected");
      return accepted;
    } finally {
      bytes.fill(0);
      await reader.cancel().catch(() => undefined);
    }
  } catch {
    trace(signal.aborted ? "sign-aborted" : reading ? "sign-response-rejected" : "sign-transport-exception");
    return null;
  }
}
