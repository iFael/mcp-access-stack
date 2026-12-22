import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { PersonalBrowserBridge, type NativeCloudMemberRenewal, type PersonalBrowserBridgeOptions } from "../companion/personal-browser-bridge.js";

type ProtectedNativeAdmission = Readonly<{ signal: AbortSignal; expiresAtMs: number; isCurrent(): boolean }>;
type PhysicalNativeLease = Readonly<{ leaseRevision: number; leaseExpiresAtMs: number }>;
type BrowserFence = Readonly<{ signal: AbortSignal; isCurrent(): boolean; close(): Promise<void> }>;
type SiteRequest = Parameters<NonNullable<PersonalBrowserBridgeOptions["cloudPolicy"]>["admit"]>[0];
type NativeProviderDeps = Readonly<{
  ownerUserId: string;
  releaseRoot: string;
  /** Positive protected start from the exact boot reservation, not a heartbeat. */
  boot: ProtectedNativeAdmission;
  /** Real provider connection permit; this getter does not mint or renew it. */
  authorizeOrigin(request: SiteRequest): Promise<ProtectedNativeAdmission | null>;
  /** Private, authenticated relay reauthorization only. No callback means
   * all member renewals are refused, regardless of physical lease state. */
  verifyMemberRenewal?(proof: NativeCloudMemberRenewal): boolean;
  /** Provisioned host witness for the two exact loopback endpoints. Each
   * actual listener must bind before launch. No fallback without proof. */
  prepareEgressFence(ports: Readonly<{ proxyPort: number; bridgePort: number }>,
    controls: Readonly<{ startup: AbortSignal; lifetime: AbortSignal }>): Promise<BrowserFence | null>;
  extensionPublicKey: string;
  /** Local deployment-owned control-plane origins, never a user URL policy. */
  protectedOrigins: readonly string[];
  lifetime: AbortSignal;
}>;
export type ProtectedNativeBrowser = Readonly<{
  bridge: PersonalBrowserBridge;
  ended: AbortSignal;
  isCurrent(): boolean;
  acceptLease(value: PhysicalNativeLease, signal: AbortSignal): Promise<boolean>;
  currentLease(): PhysicalNativeLease | null;
  revoke(): void;
  close(): Promise<boolean>;
}>;

const RELEASES = "/opt/mcp-vm2-browser-only/releases";
const RELEASE = /^release-[0-9a-f]{40}-[0-9a-f]{64}$/u;
const BRIDGE_PORT = 3361;
const PROXY_PORT = 3362;
const GRANT = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?![\s\S])/u;

async function installedModule<T>(release: string, suffix: string): Promise<T> {
  if (dirname(release) !== RELEASES || !RELEASE.test(basename(release)) || await realpath(release) !== release) {
    throw new Error("Invalid protected release");
  }
  const path = join(release, "services/browser-worker/dist", suffix);
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const data = await lstat(parent);
    if (!data.isDirectory() || data.uid !== 0 || (data.mode & 0o022) !== 0) throw new Error("Unprotected module parent");
    if (parent === "/") break;
  }
  const data = await lstat(path);
  if (!data.isFile() || data.uid !== 0 || data.nlink !== 1 || (data.mode & 0o7777) !== 0o444 || await realpath(path) !== path) {
    throw new Error("Unprotected module");
  }
  return await import(pathToFileURL(path).href) as T;
}

// Structural interfaces are deliberately private and stable across the two
// workspace build roots. All runtime imports are fixed installed paths above.
type SnapSupervisor = Readonly<{
  privateDirectory: string; ended: AbortSignal; close(): Promise<boolean>;
  acceptNativeLease(value: PhysicalNativeLease, signal: AbortSignal): Promise<boolean>;
  currentNativeLease(): PhysicalNativeLease | null;
}>;
type SnapChrome = Readonly<{ qualification: { ended: AbortSignal; isCurrent(): boolean };
  context: { close(): Promise<void> } }>;
type ProxyGuard = Readonly<{
  start(): Promise<URL>; credentials(): Readonly<{ username: string; password: string }>;
  leasePublicOrigin(input: { origin: string; expiresAtMs: number; signal: AbortSignal; isCurrent(): boolean }):
    ((() => void) & Readonly<{ renew(input: { expiresAtMs: number; isCurrent(): boolean }): boolean; confirmRetired(): void }>) | null;
  enablePublicSubresources(input: Readonly<{ signal: AbortSignal; isCurrent(): boolean }>): (() => void) | null;
  beginQuarantine(): void; endQuarantine(): void; stop(): Promise<void>;
}>;

/** One native bridge, one fixed Snap supervisor/protected profile. No extension
 * or browser starts when called from the portable OFF or legacy service path. */
export async function prepareVm2NativeBrowser(input: NativeProviderDeps): Promise<ProtectedNativeBrowser | null> {
  const liveBoot = () => !input.boot.signal.aborted && Date.now() < input.boot.expiresAtMs && input.boot.isCurrent();
  if (!process.geteuid?.() || input.lifetime.aborted || !liveBoot() ||
      input.protectedOrigins.length === 0 || input.protectedOrigins.length > 32) return null;
  const deniedOrigins = [...input.protectedOrigins];
  try {
    if (deniedOrigins.some(value => {
      const url = new URL(value);
      return url.protocol !== "https:" || url.origin !== value;
    })) return null;
  } catch { return null; }
  const stop = new AbortController();
  const revoke = () => {
    proxy?.beginQuarantine();
    stop.abort();
  };
  const active = AbortSignal.any([input.lifetime, stop.signal]);
  let supervisor: SnapSupervisor | null = null;
  let browser: SnapChrome | null = null;
  let proxy: ProxyGuard | undefined;
  let fence: BrowserFence | null = null;
  let bridge: PersonalBrowserBridge | undefined;
  let state: string | undefined;
  let closeResult: Promise<boolean> | undefined;
  let installed = false;
  const close = () => closeResult ??= (async () => {
    revoke();
    await Promise.allSettled([proxy?.stop(), bridge?.close()]);
    // Reap proof belongs to the same supervisor even if the context claims
    // it closed. The witness remains installed until that proof is positive.
    void browser?.context.close().catch(() => undefined);
    if (supervisor && await supervisor.close().catch(() => false) !== true) return false;
    if (state) await rm(state, { recursive: true, force: true });
    await fence?.close();
    return true;
  })().catch(() => false);
  const current = () => {
    if (!installed || active.aborted || !fence || fence.signal.aborted || !browser || !bridge?.isCloudReady()) return false;
    try { return fence.isCurrent() === true && browser.qualification.isCurrent() === true && !active.aborted; }
    catch { return false; }
  };
  active.addEventListener("abort", () => { if (installed) void close(); }, { once: true });
  const bootBudget = Math.max(0, Math.min(15_000, input.boot.expiresAtMs - Date.now()));
  const boot = AbortSignal.any([AbortSignal.timeout(bootBudget), input.boot.signal, active]);
  try {
    const snapSupervisor = await installedModule<{
      prepareInstalledVm2SnapSupervisor(owner: string, lifetime: AbortSignal, placement: "native-gateway"):
        Promise<SnapSupervisor | null>;
    }>(input.releaseRoot, "services/vm2-snap-supervisor-client.js");
    const { BrowserNetworkGuardProxy } = await installedModule<{
      BrowserNetworkGuardProxy: new (options: { privateOrigins: string[]; deniedOrigins: string[];
        denyUnknownHosts: true; allowPublicSiteLeases: true; nativeLoopbackPort: 3362 }) => ProxyGuard;
    }>(input.releaseRoot, "drivers/direct/browser-network-guard-proxy.js");
    const { launchVm2NativeCloudChromium } = await installedModule<{
      launchVm2NativeCloudChromium(sup: SnapSupervisor, args: {
        extensionDirectory: string; endpoints: { proxyPort: number; bridgePort: number };
        proxyCredentials: ReturnType<ProxyGuard["credentials"]>; lifetime: AbortSignal; startup: AbortSignal; fence: BrowserFence;
      }): Promise<SnapChrome | null>;
    }>(input.releaseRoot, "drivers/direct/vm2-native-chromium-context.js");
    if (boot.aborted || !liveBoot()) return null;
    const localGuard = new BrowserNetworkGuardProxy({ privateOrigins: [], deniedOrigins,
      denyUnknownHosts: true, allowPublicSiteLeases: true, nativeLoopbackPort: PROXY_PORT });
    proxy = localGuard;
    const address = await localGuard.start();
    if (address.protocol !== "http:" || address.hostname !== "127.0.0.1" ||
        address.port !== String(PROXY_PORT) || boot.aborted || !liveBoot()) return null;
    const endpoints = Object.freeze({ proxyPort: Number(address.port), bridgePort: BRIDGE_PORT });
    // A setup callback must observe both signals: boot bounds obtaining the
    // witness; the host fence itself is retained until proven slot reap.
    const stopped = Promise.withResolvers<null>();
    const cancel = () => stopped.resolve(null);
    boot.addEventListener("abort", cancel, { once: true });
    const preparing = Promise.resolve().then(() =>
      boot.aborted ? null : input.prepareEgressFence(endpoints, { startup: boot, lifetime: active }));
    try {
      if (boot.aborted) cancel();
      fence = await Promise.race([preparing, stopped.promise]);
    } finally { boot.removeEventListener("abort", cancel); }
    if (!fence && boot.aborted) {
      void preparing.then(late => late?.close()).catch(() => undefined);
      return null;
    }
    if (!fence || !fence.isCurrent() || fence.signal.aborted || !liveBoot() || boot.aborted) return null;
    fence.signal.addEventListener("abort", revoke, { once: true });
    supervisor = await snapSupervisor.prepareInstalledVm2SnapSupervisor(input.ownerUserId, active, "native-gateway");
    if (!supervisor || boot.aborted || !liveBoot()) return null;
    supervisor.ended.addEventListener("abort", revoke, { once: true });
    state = await mkdtemp(join(supervisor.privateDirectory, ".native-bridge-"));
    bridge = await PersonalBrowserBridge.start({ stateRoot: state, port: BRIDGE_PORT, cloudPolicy: {
      extensionPublicKey: input.extensionPublicKey,
      // Assets may negotiate the narrowed DNR resource mode only after
      // the real kernel witness. It is not yet a proxy admission.
      publicSubresources: true,
      async admit(request) {
        const expected = supervisor?.currentNativeLease();
        if (!expected || !current() || request.signal.aborted ||
            request.context.ownerScope !== "user:" + input.ownerUserId ||
            !GRANT.test(request.grantId) || request.memberRevision !== 1) return null;
        const accepted = await input.authorizeOrigin(request);
        if (!accepted || !current() || request.signal.aborted || accepted.signal.aborted ||
            supervisor?.currentNativeLease()?.leaseRevision !== expected.leaseRevision ||
            accepted.expiresAtMs > expected.leaseExpiresAtMs || Date.now() >= accepted.expiresAtMs ||
            !accepted.isCurrent()) return null;
        const memberLifetime = AbortSignal.any([active, accepted.signal]);
        const release = localGuard.leasePublicOrigin({ origin: request.origin,
          expiresAtMs: accepted.expiresAtMs, signal: memberLifetime,
          isCurrent: () => current() && !!supervisor?.currentNativeLease() && accepted.isCurrent() });
        if (!release) return null;
        if (request.signal.aborted || !current()) {
          // No approved Bridge reply was possible: the native extension
          // could not install rules using this lease.
          release();
          release.confirmRetired();
          return null;
        }
        const binding = Object.freeze({
          ownerScope: request.context.ownerScope, nativeTabId: "personal:" + request.tabId,
          origin: request.origin, taskId: request.taskId, grantId: request.grantId,
        });
        let revision = 1;
        let expires = accepted.expiresAtMs;
        let retired = false;
        let standingProof: AbortSignal | undefined;
        const localRetire = () => {
          retired = true;
          standingProof?.removeEventListener("abort", localRetire);
          standingProof = undefined;
          release();
        };
        return Object.freeze({ expiresAtMs: expires, lifetime: memberLifetime,
          async release() { localRetire(); },
          confirmRetired() { if (retired || memberLifetime.aborted) release.confirmRetired(); },
          async renew(proof: NativeCloudMemberRenewal) {
            const live = supervisor?.currentNativeLease();
            if (retired || memberLifetime.aborted || !(proof.signal instanceof AbortSignal) || proof.signal.aborted ||
                !current() || !live || Date.now() >= expires ||
                proof.ownerScope !== binding.ownerScope || proof.nativeTabId !== binding.nativeTabId ||
                proof.origin !== binding.origin || proof.taskId !== binding.taskId || proof.grantId !== binding.grantId ||
                !GRANT.test(proof.authorizationId) || !Number.isSafeInteger(proof.memberRevision) ||
                proof.memberRevision !== revision + 1 || proof.previousExpiresAtMs !== expires ||
                !Number.isSafeInteger(proof.expiresAtMs) || proof.expiresAtMs <= expires ||
                proof.expiresAtMs > live.leaseExpiresAtMs || input.verifyMemberRenewal?.(proof) !== true ||
                !proof.isCurrent() || proof.signal.aborted) return false;
            const fresh = () => !retired && !proof.signal.aborted && current() &&
              !!supervisor?.currentNativeLease() && proof.isCurrent();
            if (!release.renew({ expiresAtMs: proof.expiresAtMs, isCurrent: fresh })) return false;
            standingProof?.removeEventListener("abort", localRetire);
            standingProof = proof.signal;
            standingProof.addEventListener("abort", localRetire, { once: true });
            if (standingProof.aborted) { localRetire(); return false; }
            revision = proof.memberRevision;
            expires = proof.expiresAtMs;
            return true;
          },
        });
      },
      failClosed: revoke,
    } });
    if (bridge.port !== BRIDGE_PORT || !liveBoot() || boot.aborted) return null;
    // An expired boot reservation must not undo a proven ready session;
    // renewable session authority for each operation is validated separately.
    const startupFence = Object.freeze({ signal: fence.signal, close: () => fence!.close(),
      isCurrent: () => fence?.isCurrent() === true && !boot.aborted && liveBoot() });
    browser = await launchVm2NativeCloudChromium(supervisor, { extensionDirectory: bridge.extensionDirectory,
      endpoints, proxyCredentials: localGuard.credentials(), lifetime: active, startup: boot, fence: startupFence });
    if (!browser || !liveBoot() || boot.aborted ||
        !await bridge.waitForCloudReady(boot, Math.min(input.boot.expiresAtMs, Date.now() + 4_000)) ||
        !bridge.isCloudSubresourceReady()) return null;
    browser.qualification.ended.addEventListener("abort", revoke, { once: true });
    installed = true;
    if (!current()) { installed = false; return null; }
    localGuard.endQuarantine();
    const exactBridge = bridge;
    const exactFence = fence;
    const resources = localGuard.enablePublicSubresources({
      signal: AbortSignal.any([active, exactFence.signal]),
      isCurrent: () => current() && exactBridge.isCloudSubresourceReady() && exactFence.isCurrent(),
    });
    if (!resources || !current()) { installed = false; return null; }
    const exactSupervisor = supervisor;
    return Object.freeze({ bridge, ended: active, isCurrent: current, revoke, close,
      acceptLease: (value: PhysicalNativeLease, signal: AbortSignal) => current()
        ? exactSupervisor.acceptNativeLease(value, signal) : Promise.resolve(false),
      currentLease: () => current() ? exactSupervisor.currentNativeLease() : null,
    });
  } catch { return null; }
  finally { if (!installed) await close(); }
}
