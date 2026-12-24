import { isNativeBrowserProviderToolCall } from "@mcp-access-stack/edge-protocol/browser-provider-tools";
import type { BrowserOnlyAttachDiagnostic } from "./browser-only-attach-diagnostic.js";

// The signed VM2 transport keeps its 4 KiB receiver limit after handoff.
const MAX_NATIVE_RELAY_BYTES = 4_096;
const wireEncoder = new TextEncoder();

export function encodeNativeBrowserRelayEnvelope(envelope: object): string | null {
  const wire = JSON.stringify(envelope);
  return wireEncoder.encode(wire).byteLength <= MAX_NATIVE_RELAY_BYTES ? wire : null;
}

export type NativePeerStage = "peer-socket-accepted" | "peer-scope-received" | "peer-scope-admitted" |
  "peer-lease-sent" | "peer-lease-confirmed";
type AttachPhase = NonNullable<BrowserOnlyAttachDiagnostic["progress"]["last"]>;
export type NativeOpenStage = NativePeerStage | "peer-challenge-issued" | `peer-do-${AttachPhase}` |
  "route" | "request" | "session-id" | "oauth" | "oauth-expiring" | "membership" |
  "provider-check" | "provider-busy" | "recovery-observation-active" | "provider-storage" | "boot-policy" |
  "quiescence" | "enrollment" | "consent" |
  "launch-deadline" | "launch-start" | "recovery-terminal" | "recovery-placement" | "recovery-grant" |
  "reservation-intent" | "reservation-predecessor" | "reservation-authority" | "reservation-proof" |
  "reservation-storage" | "signer" | "relay" | "host-receipt" | "peer" | "peer-authority" | "browser-result";
export type NativeOpenReservation = "not-reserved" | "reserved" | "indeterminate";
// A request-local observation, never an input to an authorization decision.
export type NativeOpenReport = (stage: NativeOpenStage, reservation?: NativeOpenReservation) => void;

export function nativeRecoveryOpenBlocker(facts: Readonly<{
  failed: { terminal?: unknown } | null;
  context: unknown;
  grant: { state: string } | null;
}>): "recovery-placement" | "recovery-grant" | null {
  // Observing an as-yet unrecorded terminal is allowed without a recovery grant.
  if (!facts.failed?.terminal) return null;
  if (!facts.context) return "recovery-placement";
  return facts.grant?.state === "approved" ? null : "recovery-grant";
}

export type NativeBrowserProviderTarget = Readonly<{
  runtimeId: string;
  browserEpoch: string;
  check(): Promise<boolean>;
}>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}


export function prepareNativeBrowserProviderRequest(body: unknown, runtimeId: string,
  defaultTaskId?: string): string | null {
  if (!record(body) || !record(body.params) ||
      body.params.arguments !== undefined && !record(body.params.arguments)) return null;
  const values = record(body.params.arguments) ? body.params.arguments : {};
  const { runtimeId: requested, ...args } = values;
  if (requested !== undefined && requested !== runtimeId || Object.hasOwn(args, "deviceId")) return null;
  if (defaultTaskId && args.taskId === undefined) args.taskId = defaultTaskId;
  if (args.url !== undefined) {
    if (typeof args.url !== "string" || args.url.length > 4_096) return null;
    try {
      const url = new URL(args.url);
      if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    } catch { return null; }
  }
  const wire = JSON.stringify({ ...body, params: { ...body.params, arguments: args } });
  return isNativeBrowserProviderToolCall(wire) ? wire : null;
}

/** Execute once on the already-selected native Browser provider. Retain the
 * exact RPC id, arguments and tool contract; routing selectors stay at Edge. */
export async function runNativeBrowserProvider<T>(input: Readonly<{
  body: unknown;
  target: NativeBrowserProviderTarget;
  runtimeId: string;
  browserEpoch?: string;
  defaultTaskId?: string;
  signal: AbortSignal;
  send(body: string): Promise<T>;
}>): Promise<T | null> {
  const { body, runtimeId, browserEpoch, target, defaultTaskId, signal } = input;
  if (signal.aborted || target.runtimeId !== runtimeId ||
      browserEpoch !== undefined && target.browserEpoch !== browserEpoch) return null;
  const wire = prepareNativeBrowserProviderRequest(body, runtimeId, defaultTaskId);
  if (wire === null) return null;
  try {
    if (!await target.check() || signal.aborted) return null;
    const result = await input.send(wire);
    return !signal.aborted && await target.check() && !signal.aborted ? result : null;
  } catch { return null; }
}
