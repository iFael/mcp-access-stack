import type { BrowserContext, Page } from "playwright";
import {
  inspectVm2ProfileSlot,
  type Vm2ProfileSlotBinding,
  type Vm2ProfileSlotProvisioning,
} from "../../services/vm2-profile-slot.js";

type SnapPin = Readonly<{ snapId: string; revision: string; version: string }>;
type Vm2SnapChromiumEvidence = SnapPin & Readonly<{
  name: string; publisher: string; confinement: string; active: boolean;
}>;
type LaunchedSnapEvidence = Vm2SnapChromiumEvidence & Readonly<{
  sandboxed: boolean; userDataDirectory: string;
}>;

const providers = new WeakSet<object>();
export const VM2_SNAP_CHROMIUM_LAUNCHER = "/snap/bin/chromium";
export type Vm2SnapChromiumProvider = Readonly<{
  beginStartup(cancelled: AbortSignal, timeoutMs: number): AbortSignal;
  verifyInstalled(privateDirectory: string, userDataDirectory: string, signal: AbortSignal): Promise<void>;
  verifyLaunched(context: BrowserContext, privateDirectory: string, userDataDirectory: string, signal: AbortSignal): Promise<void>;
  requestReap(): void;
}>;

/** Race a trusted helper against the same startup cancellation signal. The
 * helper may finish late; callers still need to dispose late resources. */
export async function duringVm2SnapStartup<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let cancel: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    const running = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return work();
    });
    return await Promise.race([running, aborted]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export function isVm2SnapChromiumProvider(value: unknown): value is Vm2SnapChromiumProvider {
  return !!value && typeof value === "object" && providers.has(value);
}

const VM2_CHROMIUM_SANDBOX_URL = "chrome://sandbox/";

/** The OS receipt identifies the launched application/context. This second
 * gate reads Chromium-owned diagnostics in that same isolated context.
 * It runs during quarantine and owns the one temporary internal Page. */
export async function readVm2ChromiumSandboxDiagnostic(context: BrowserContext, signal: AbortSignal): Promise<boolean> {
  let diagnostic: Page | undefined;
  let verified = false;
  try {
    await duringVm2SnapStartup(signal, async () => {
      const candidate = await context.newPage();
      if (signal.aborted) {
        void candidate.close().catch(() => undefined);
        signal.throwIfAborted();
      }
      diagnostic = candidate;
      await candidate.goto(VM2_CHROMIUM_SANDBOX_URL, { waitUntil: "domcontentloaded" });
      signal.throwIfAborted();
      if (candidate.isClosed() || candidate.url() !== VM2_CHROMIUM_SANDBOX_URL) return;
      const positive = await candidate.evaluate(() => {
        // Chromium's own Desktop Linux WebUI sets this evaluated status.
        // Do not infer Chromium's sandbox from an AppArmor label or the CLI.
        return globalThis.location.href === "chrome://sandbox/" &&
          globalThis.document.querySelector("#evaluation")?.textContent?.trim() ===
            "You are adequately sandboxed.";
      });
      signal.throwIfAborted();
      verified = positive === true && !candidate.isClosed() && candidate.url() === VM2_CHROMIUM_SANDBOX_URL;
    });
  } catch { verified = false; }
  if (diagnostic) {
    // Send close even if the budget is exhausted. Failed/stalled close never
    // releases quarantine; the caller disposes of the isolated context.
    const closing = diagnostic.close().then(() => true, () => false);
    try {
      if (!await duringVm2SnapStartup(signal, () => closing)) return false;
    } catch { return false; }
  }
  return verified && !signal.aborted;
}

/**
 * A process-local seam for the trusted B supervisor, not a request option.
 * The supervisor owns the lock and must attest the actual launched context,
 * not infer its revision from the installed package before launch. This
 * module does not install Snap, acquire a lease or enable the B route.
 */
export function createVm2SnapChromiumProvider(input: Readonly<{
  pin: SnapPin;
  provisioned: Vm2ProfileSlotProvisioning;
  binding: Vm2ProfileSlotBinding;
  holdsProfileLock(): boolean;
  lifetime: AbortSignal;
  readInstalled(signal: AbortSignal): Promise<Vm2SnapChromiumEvidence | null>;
  observeLaunched(context: BrowserContext, signal: AbortSignal): Promise<LaunchedSnapEvidence | null>;
  /** Notify the supervisor for this attempt only. It must keep the OS slot
   * lock until the process family is reaped, not until this request returns. */
  requestReap(): void | Promise<void>;
}>): Vm2SnapChromiumProvider {
  const { snapId, revision, version } = input.pin;
  if (![snapId, revision, version].every(value => typeof value === "string") ||
      !/^[A-Za-z0-9]{32}$/u.test(snapId) || !/^[1-9][0-9]{0,8}$/u.test(revision) ||
      !/^[0-9]{1,5}(?:\.[0-9]{1,8}){3}$/u.test(version)) {
    throw new Error("Invalid deployment pin for VM2 Chromium Snap");
  }
  const provisioned = { ...input.provisioned };
  const binding = { ...input.binding };
  const { holdsProfileLock, readInstalled, observeLaunched, lifetime, requestReap } = input;
  if (!(lifetime instanceof AbortSignal) || typeof requestReap !== "function") {
    throw new Error("VM2 Chromium Snap needs a supervised process lifetime");
  }
  let attempted = false;
  let reapRequested = false;

  async function verifyProfile(privateDirectory: string, userDataDirectory: string) {
    const profile = await inspectVm2ProfileSlot(provisioned, binding);
    if (profile.status !== "supervisor-required" || profile.privateDirectory !== privateDirectory ||
        profile.userDataDirectory !== userDataDirectory || holdsProfileLock() !== true) {
      throw new Error("VM2 Chromium Snap profile is not the locked provisioned slot");
    }
  }

  function matches(receipt: Vm2SnapChromiumEvidence | null): boolean {
    return !!receipt && receipt.name === "chromium" && receipt.publisher === "canonical" &&
      receipt.confinement === "strict" && receipt.active === true &&
      receipt.snapId === snapId && receipt.revision === revision && receipt.version === version;
  }

  const provider: Vm2SnapChromiumProvider = Object.freeze({
    beginStartup(cancelled: AbortSignal, timeoutMs: number) {
      if (attempted || cancelled.aborted || lifetime.aborted) throw new Error("VM2 Chromium Snap startup is closed");
      attempted = true;
      return AbortSignal.any([lifetime, cancelled, AbortSignal.timeout(timeoutMs)]);
    },
    async verifyInstalled(privateDirectory, userDataDirectory, signal) {
      signal.throwIfAborted();
      await verifyProfile(privateDirectory, userDataDirectory);
      signal.throwIfAborted();
      const receipt = await readInstalled(signal);
      signal.throwIfAborted();
      if (!matches(receipt) || holdsProfileLock() !== true) {
        throw new Error("VM2 Chromium Snap is not the pinned active installation");
      }
    },
    async verifyLaunched(context, privateDirectory, userDataDirectory, signal) {
      signal.throwIfAborted();
      const receipt = await observeLaunched(context, signal);
      signal.throwIfAborted();
      if (!receipt || !matches(receipt) || receipt.sandboxed !== true || receipt.userDataDirectory !== userDataDirectory) {
        throw new Error("VM2 Chromium Snap process was not attested");
      }
      // Reject even an attested browser if a refresh or lock loss has
      // invalidated the deployment between the two observations.
      await provider.verifyInstalled(privateDirectory, userDataDirectory, signal);
    },
    requestReap() {
      if (reapRequested) return;
      reapRequested = true;
      void Promise.resolve().then(requestReap).catch(() => undefined);
    },
  });
  providers.add(provider);
  return provider;
}
