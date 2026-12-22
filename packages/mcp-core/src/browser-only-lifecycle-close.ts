import {
  matchBrowserOnlyDesktopBinding, parseBrowserOnlyDesktopBinding, type BrowserOnlyDesktopInputBinding,
} from "./browser-only-desktop-input.js";

/** For one already admitted B attempt. No caller URLs, credentials, device
 * affinity or authority to reach a runtime. A valid packet is not permission. */
export type BrowserOnlyCloseBinding = BrowserOnlyDesktopInputBinding;
export type BrowserOnlyCloseCommand = Readonly<{
  binding: BrowserOnlyCloseBinding;
  closeOperationId: string;
  deadlineAtMs: number;
}>;
export type BrowserOnlyCloseResult = Readonly<{
  command: BrowserOnlyCloseCommand;
  state: "browser-slot-off";
}>;

export const browserOnlyCloseBudgetMs = 25_000;
const maxWireBytes = 4_096;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?![\s\S])/u;
const bytes = new TextEncoder();

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function readWire(raw: unknown): unknown {
  if (typeof raw !== "string" || raw.length > maxWireBytes || bytes.encode(raw).byteLength > maxWireBytes) return null;
  try {
    const value: unknown = JSON.parse(raw);
    // Reject duplicate keys, leading or trailing data, and noncanonical JSON.
    return JSON.stringify(value) === raw ? value : null;
  } catch { return null; }
}
function readBinding(value: unknown): BrowserOnlyCloseBinding | null {
  const binding = parseBrowserOnlyDesktopBinding(value);
  return binding && binding.ownerUserId !== "legacy-local" && uuid.test(binding.tabId) &&
    binding.runtimeId.startsWith("rt_") && uuid.test(binding.runtimeId.slice(3)) ? binding : null;
}
function readCommand(value: unknown, now: number): BrowserOnlyCloseCommand | null {
  if (!exact(value, ["binding", "closeOperationId", "deadlineAtMs"]) || !positive(now) ||
      typeof value.closeOperationId !== "string" || !uuid.test(value.closeOperationId) ||
      !positive(value.deadlineAtMs) || now >= value.deadlineAtMs || value.deadlineAtMs - now > browserOnlyCloseBudgetMs) return null;
  const binding = readBinding(value.binding);
  if (!binding || value.closeOperationId === binding.operationId || value.deadlineAtMs > binding.leaseExpiresAtMs) return null;
  return Object.freeze({ binding, closeOperationId: value.closeOperationId, deadlineAtMs: value.deadlineAtMs });
}

export function encodeBrowserOnlyCloseSite(command: BrowserOnlyCloseCommand, now = Date.now()): string | null {
  const parsed = readCommand(command, now);
  return parsed ? JSON.stringify({ type: "close-site", version: 1, command: parsed }) : null;
}

export function readBrowserOnlyCloseSite(raw: unknown, now = Date.now()): BrowserOnlyCloseCommand | null {
  const wire = readWire(raw);
  return exact(wire, ["type", "version", "command"]) && wire.type === "close-site" && wire.version === 1
    ? readCommand(wire.command, now) : null;
}

/** Caller must already have checked the exact admitted WSS and durable pending
 * close record. An ACK is matched, not retried and not accepted on another socket. */
export function readBrowserOnlyCloseResult(
  raw: unknown, expected: BrowserOnlyCloseCommand, now = Date.now(),
): BrowserOnlyCloseResult | null {
  const wire = readWire(raw);
  if (!exact(wire, ["type", "version", "command", "state"]) || wire.type !== "close-result" || wire.version !== 1 ||
      wire.state !== "browser-slot-off") return null;
  const command = readCommand(wire.command, now);
  const pinned = readCommand(expected, now);
  if (!command || !pinned || command.closeOperationId !== pinned.closeOperationId ||
      command.deadlineAtMs !== pinned.deadlineAtMs || !matchBrowserOnlyDesktopBinding(command.binding, pinned.binding)) return null;
  return Object.freeze({ command, state: wire.state });
}

/** Multi-member v2 is enabled only by a protected ready capability. A v1
 * terminal ACK is never a substitute for either of these proofs. */
export type BrowserOnlyMemberRetirement = "member-retired" | "browser-slot-off";
export type BrowserOnlyCloseCommandV2 = BrowserOnlyCloseCommand & Readonly<{
  expectedRetirement: BrowserOnlyMemberRetirement;
}>;
function readCloseCommandV2(value: unknown, now: number): BrowserOnlyCloseCommandV2 | null {
  if (!exact(value, ["binding", "closeOperationId", "deadlineAtMs", "expectedRetirement"])) return null;
  const { expectedRetirement, ...v1 } = value;
  if (expectedRetirement !== "member-retired" && expectedRetirement !== "browser-slot-off") return null;
  const command = readCommand(v1, now);
  return command && Object.freeze({ ...command, expectedRetirement });
}
export function readBrowserOnlyCloseSiteV2(raw: unknown, now = Date.now()): BrowserOnlyCloseCommandV2 | null {
  const wire = readWire(raw);
  return exact(wire, ["type", "version", "command"]) && wire.type === "close-site-v2" && wire.version === 2
    ? readCloseCommandV2(wire.command, now) : null;
}
export function encodeBrowserOnlyCloseSiteV2(expected: BrowserOnlyCloseCommandV2, now = Date.now()): string | null {
  const command = readCloseCommandV2(expected, now);
  return command && JSON.stringify({ type: "close-site-v2", version: 2, command });
}
export function encodeBrowserOnlyCloseResultV2(
  expected: BrowserOnlyCloseCommandV2, proof: BrowserOnlyMemberRetirement, now = Date.now(),
): string | null {
  const command = readCloseCommandV2(expected, now);
  return command && proof === command.expectedRetirement
    ? JSON.stringify({ type: "close-result-v2", version: 2, command, proof }) : null;
}
export function readBrowserOnlyCloseResultV2(
  raw: unknown, expected: BrowserOnlyCloseCommandV2, now = Date.now(),
): Readonly<{ command: BrowserOnlyCloseCommandV2; proof: BrowserOnlyMemberRetirement }> | null {
  const wire = readWire(raw);
  if (!exact(wire, ["type", "version", "command", "proof"]) || wire.type !== "close-result-v2" || wire.version !== 2)
    return null;
  const command = readCloseCommandV2(wire.command, now);
  const pinned = readCloseCommandV2(expected, now);
  if (!command || !pinned || command.closeOperationId !== pinned.closeOperationId ||
      command.deadlineAtMs !== pinned.deadlineAtMs || command.expectedRetirement !== pinned.expectedRetirement ||
      wire.proof !== pinned.expectedRetirement || !matchBrowserOnlyDesktopBinding(command.binding, pinned.binding))
    return null;
  return Object.freeze({ command, proof: pinned.expectedRetirement });
}

type CloseOnlyPorts = Readonly<{
  /** Synchronously make the exact selection unable to accept data work. */
  fenceData(command: BrowserOnlyCloseCommand): boolean;
  /** Must positively prove native network-rule retirement before group
   * teardown and disappearance of the exact page; an abort is not proof. */
  proveOwnedPageAndRulesRetired(command: BrowserOnlyCloseCommand, signal: AbortSignal): Promise<boolean>;
  proveDedicatedWorkerReaped(signal: AbortSignal): Promise<boolean>;
  /** Read-only lock, marker and slot preflight; not a new launch permission. */
  proveInstalledSlotOff(signal: AbortSignal): Promise<boolean>;
}>;
type CloseOnlyClock = Readonly<{
  // Incorporates the real admitted socket/service/deployment revocation and
  // original hard lease, NOT abort signals from the group or worker reaped here.
  closeTransportLifetime: AbortSignal;
  now?: () => number;
  schedule?: (delayMs: number, onTimeout: () => void) => () => void;
}>;
function systemSchedule(delayMs: number, onTimeout: () => void): () => void {
  const timer = setTimeout(onTimeout, delayMs) as ReturnType<typeof setTimeout> | object;
  if (typeof timer === "object" && timer && "unref" in timer && typeof timer.unref === "function") timer.unref();
  return () => clearTimeout(timer as ReturnType<typeof setTimeout>);
}

/** New close-only lifetime for the same installed attempt. The authenticated
 * caller must offer a packet only from its selected B socket. Consuming the
 * latch permanently fences it; a failed proof can never re-enable data or
 * cause a second close command. Host teardown still proceeds independently. */
export function createBrowserOnlyCloseLatch(
  binding: BrowserOnlyCloseBinding, clock: CloseOnlyClock, ports: CloseOnlyPorts,
) {
  const scope = readBinding(binding);
  const { closeTransportLifetime, now = Date.now, schedule = systemSchedule } = clock;
  let closing = false;
  let clockBroken = false;
  let lastTime = 0;
  function sample(): number | null {
    if (clockBroken) return null;
    const value = now();
    if (!positive(value) || value < lastTime) { clockBroken = true; return null; }
    return lastTime = value;
  }
  return Object.freeze({
    acceptsData(): boolean {
      if (!scope || closing || closeTransportLifetime.aborted) return false;
      const at = sample();
      return at !== null && at < scope.leaseExpiresAtMs;
    },
    async accept(raw: unknown): Promise<string | null> {
      if (!scope || closing || closeTransportLifetime.aborted) return null;
      const startedAt = sample();
      if (startedAt === null) return null;
      const command = readBrowserOnlyCloseSite(raw, startedAt);
      if (!command || !matchBrowserOnlyDesktopBinding(command.binding, scope)) return null;
      closing = true;
      const expires = new AbortController();
      const proofLifetime = AbortSignal.any([closeTransportLifetime, expires.signal]);
      let cancelTimer = () => {};
      let onAbort = () => {};
      try {
        const stopped = new Promise<false>(resolve => {
          onAbort = () => resolve(false);
          if (proofLifetime.aborted) onAbort();
          else proofLifetime.addEventListener("abort", onAbort, { once: true });
        });
        const live = () => {
          if (proofLifetime.aborted) return false;
          const at = sample();
          return at !== null && at < command.deadlineAtMs && at < scope.leaseExpiresAtMs;
        };
        if (ports.fenceData(command) !== true || !live()) return null;
        cancelTimer = schedule(command.deadlineAtMs - lastTime, () => expires.abort());
        if (!live() || await Promise.race([ports.proveOwnedPageAndRulesRetired(command, proofLifetime), stopped]) !== true ||
            !live() || await Promise.race([ports.proveDedicatedWorkerReaped(proofLifetime), stopped]) !== true ||
            !live() || await Promise.race([ports.proveInstalledSlotOff(proofLifetime), stopped]) !== true || !live()) return null;
        // Browser slot OFF, not a claim that this Gateway/service has exited.
        return JSON.stringify({ type: "close-result", version: 1, command, state: "browser-slot-off" });
      } catch { return null; }
      finally {
        proofLifetime.removeEventListener("abort", onAbort);
        expires.abort();
        try { cancelTimer(); } catch { /* The consumed latch cannot be used again. */ }
      }
    },
  });
}
