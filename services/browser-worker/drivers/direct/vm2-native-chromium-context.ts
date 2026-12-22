import { chromium, type BrowserContext } from "playwright";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import {
  duringVm2SnapStartup, isLiveVm2SnapChromiumQualification, VM2_SNAP_CHROMIUM_LAUNCHER,
  type Vm2SnapChromiumQualification,
} from "./vm2-snap-chromium-provider.js";
import type { InstalledVm2SnapSupervisor } from "../../services/vm2-snap-supervisor-client.js";
import type { BrowserNetworkGuardCredentials } from "./browser-network-guard-proxy.js";

export type NativeVm2ChromiumEndpoints = Readonly<{ proxyPort: number; bridgePort: number }>;
export type NativeVm2ChromiumFence = Readonly<{
  signal: AbortSignal;
  isCurrent(): boolean;
}>;

/** Reuses the persistent Snap profile and the same native slot qualification.
 * Only an already bound loopback WebSocket gets a route exception. The
 * independently enforced host egress fence is required before Chrome starts. */
export async function launchVm2NativeCloudChromium(
  supervisor: InstalledVm2SnapSupervisor,
  input: Readonly<{
    extensionDirectory: string;
    endpoints: NativeVm2ChromiumEndpoints;
    proxyCredentials: BrowserNetworkGuardCredentials;
    lifetime: AbortSignal;
    startup: AbortSignal;
    fence: NativeVm2ChromiumFence;
  }>,
): Promise<Readonly<{
  context: BrowserContext;
  qualification: Vm2SnapChromiumQualification;
}> | null> {
  const { endpoints: { proxyPort, bridgePort }, extensionDirectory, proxyCredentials, fence, lifetime } = input;
  const fenceCurrent = () => {
    if (fence.signal.aborted) return false;
    try { return fence.isCurrent() === true && !fence.signal.aborted; } catch { return false; }
  };
  const validPort = (port: number) => Number.isSafeInteger(port) && port >= 1024 && port <= 65_535;
  if (!validPort(proxyPort) || !validPort(bridgePort) || proxyPort === bridgePort ||
      !isAbsolute(extensionDirectory) || normalize(extensionDirectory) !== extensionDirectory ||
      dirname(dirname(dirname(extensionDirectory))) !== supervisor.privateDirectory ||
      basename(dirname(extensionDirectory)) !== "browser" || basename(extensionDirectory) !== "personal-extension" ||
      !/^\.native-bridge-[A-Za-z0-9]{6}$/u.test(basename(dirname(dirname(extensionDirectory)))) ||
      fence.signal.aborted || lifetime.aborted || input.startup.aborted || !fenceCurrent()) return null;
  const uid = process.geteuid?.();
  const home = userInfo().homedir;
  if (!uid || dirname(home) !== "/home") return null;
  const run = "/run/user/" + uid;
  const live = AbortSignal.any([lifetime, fence.signal, supervisor.ended]);
  let context: BrowserContext | undefined;
  let selected = false;
  const { provider, privateDirectory, userDataDirectory } = supervisor;
  try {
    const startup = provider.beginStartup(live, 12_000);
    const bounded = AbortSignal.any([startup, input.startup]);
    await duringVm2SnapStartup(bounded, () => provider.verifyInstalled(privateDirectory, userDataDirectory, startup));
    if (!fenceCurrent()) return null;
    context = await duringVm2SnapStartup(bounded, async () => {
      const result = await chromium.launchPersistentContext(userDataDirectory, {
        executablePath: VM2_SNAP_CHROMIUM_LAUNCHER, headless: true, chromiumSandbox: true,
        timeout: 12_000,
        env: { PATH: "/usr/bin:/bin", HOME: home, XDG_RUNTIME_DIR: run,
          DBUS_SESSION_BUS_ADDRESS: "unix:path=" + run + "/bus" },
        proxy: { server: "http://127.0.0.1:" + proxyPort, ...proxyCredentials,
          bypass: "<-loopback>,ws://127.0.0.1:" + bridgePort },
        args: ["--disable-extensions-except=" + extensionDirectory, "--load-extension=" + extensionDirectory,
          "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
      });
      if (bounded.aborted) {
        void result.close().catch(() => undefined);
        bounded.throwIfAborted();
      }
      return result;
    });
    const exact = context;
    const qualification = await duringVm2SnapStartup(bounded, () =>
      provider.qualifyLaunched(exact, privateDirectory, userDataDirectory, startup));
    if (!isLiveVm2SnapChromiumQualification(qualification) || !fenceCurrent() || live.aborted) return null;
    selected = true;
    return Object.freeze({ context, qualification });
  } catch { return null; }
  finally {
    if (!selected) {
      provider.requestReap();
      void context?.close().catch(() => undefined);
    }
  }
}
