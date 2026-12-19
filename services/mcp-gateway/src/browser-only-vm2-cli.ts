import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import type WebSocket from "ws";
import {
  checkBrowserOnlyVm2InstalledSlotOff, type launchBrowserOnlyInstalledWorker,
} from "./browser/browser-only-installed-worker.js";
import { prepareBrowserOnlyChallengeRequest, type BrowserOnlySignerBinding } from "./edge/browser-only-initial-proof-signer.js";
import { connectBrowserOnlyVm2Wss, type BrowserOnlyEarlyMessageDrain } from "./edge/browser-only-wss-transport.js";
import {
  serveBrowserOnlyInheritedPeer, type BrowserOnlyInheritedPeerContext, type BrowserOnlyPassiveTabsRead,
} from "./edge/browser-only-inherited-peer.js";

type InstalledWorker = NonNullable<Awaited<ReturnType<typeof launchBrowserOnlyInstalledWorker>>>;
type Enrollment = Readonly<{
  binding: BrowserOnlySignerBinding;
  key: CryptoKey;
  protectedIngress: Readonly<{ audience: string; token: string; lifetime: AbortSignal }>;
}>;
type Composition = Readonly<{
  enrollment: Enrollment;
  lifetime: AbortSignal;
  scope: BrowserOnlyInheritedPeerContext["binding"];
  // Only the local, protected B deployment may supply these capabilities.
  // A transport handshake can neither construct them nor admit a site.
  openInstalledWorker(scope: BrowserOnlyInheritedPeerContext["binding"], signal: AbortSignal): Promise<InstalledWorker | null>;
  site: BrowserOnlyInheritedPeerContext["site"];
  passiveTabs?: Readonly<{
    authorizeTabs: NonNullable<BrowserOnlyInheritedPeerContext["authorizeTabs"]>;
    mount(read: BrowserOnlyPassiveTabsRead): () => void;
  }>;
}>;
type Connect = (enrollment: Enrollment, signal: AbortSignal) => Promise<Readonly<{
  socket: WebSocket; drainEarly: BrowserOnlyEarlyMessageDrain;
}> | null>;
type Result = "off" | "blocked" | "closed";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
const INGRESS_TOKEN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048](?![\s\S])/u;

const connectEnrolled: Connect = async (enrollment, signal) => {
  const result = await connectBrowserOnlyVm2Wss(enrollment.binding, enrollment.key, {
    protectedIngress: enrollment.protectedIngress, signal, preserveFirstMessages: true,
  });
  if (result.kind !== "attached") return null;
  if (!result.drainEarly) { result.socket.terminate(); return null; }
  return { socket: result.socket, drainEarly: result.drainEarly };
};

/** Single selected B deployment lifetime. Does not reconnect, reuse the A
 * connector, or promote an IPC-ready worker to an admitted site. */
export async function runBrowserOnlyVm2Service(input?: Composition, connect: Connect = connectEnrolled): Promise<Result> {
  if (!input) return "off";
  const stop = new AbortController();
  let worker: InstalledWorker | null = null;
  let socket: WebSocket | null = null;
  let retirePeer: (() => void) | null = null;
  let unmountPassiveTabs: (() => void) | undefined;
  let result: Result = "blocked";
  const retire = () => stop.abort();
  try {
    const { enrollment: provisioned, lifetime, site, passiveTabs } = input;
    const binding = Object.freeze({ ...provisioned.binding });
    const protectedIngress = Object.freeze({ ...provisioned.protectedIngress });
    const { key } = provisioned;
    const scope = Object.freeze({ ...input.scope });
    if (!(lifetime instanceof AbortSignal) || lifetime.aborted ||
        !(protectedIngress.lifetime instanceof AbortSignal) || protectedIngress.lifetime.aborted ||
        protectedIngress.audience !== binding.audience || typeof protectedIngress.token !== "string" ||
        binding.ownerUserId !== scope.ownerUserId || typeof scope.sessionId !== "string" || !UUID_V4.test(scope.sessionId) ||
        typeof scope.taskId !== "string" || !scope.taskId.startsWith("task-") || !UUID_V4.test(scope.taskId.slice(5)) ||
        !INGRESS_TOKEN.test(protectedIngress.token) || key.type !== "private" || key.extractable ||
        key.algorithm.name !== "Ed25519" || key.usages.length !== 1 || key.usages[0] !== "sign" ||
        !prepareBrowserOnlyChallengeRequest(binding, "bcr_" + randomUUID(), Date.now()) ||
        typeof input.openInstalledWorker !== "function" ||
        typeof site.authorizeOpen !== "function" || typeof site.open !== "function" ||
        typeof site.cancel !== "function" || typeof site.authorizeFrame !== "function" ||
        (passiveTabs && (typeof passiveTabs.authorizeTabs !== "function" || typeof passiveTabs.mount !== "function"))) return "blocked";
    // Static enrollment pins never replace the site's live admission or the
    // exact operation/connection checks performed by the B peer.
    const enrollmentDelay = binding.grantExpiresAtMs - Date.now();
    if (enrollmentDelay <= 0) return "blocked";
    const enrollmentEnds = AbortSignal.timeout(Math.min(enrollmentDelay, 2_147_483_647));
    const active = AbortSignal.any([lifetime, protectedIngress.lifetime, enrollmentEnds, stop.signal]);
    worker = await input.openInstalledWorker(scope, active);
    if (!worker || active.aborted || worker.signal.aborted) return "blocked";
    const peerLifetime = AbortSignal.any([active, worker.signal]);
    void worker.closed.then(retire, retire);
    const enrollment = Object.freeze({ binding, key, protectedIngress });
    const connected = await connect(enrollment, peerLifetime);
    socket = connected?.socket ?? null;
    if (!connected || !socket || peerLifetime.aborted) return "blocked";
    socket.once("close", retire);
    socket.once("error", retire);
    const scopedSite: BrowserOnlyInheritedPeerContext["site"] = {
      authorizeOpen(command) {
        return command.registrationId === binding.registrationId && command.runtimeId === binding.runtimeId &&
          command.slotRevision === binding.slotRevision && command.leaseExpiresAtMs <= binding.grantExpiresAtMs &&
          Date.now() < binding.grantExpiresAtMs && site.authorizeOpen(command) === true;
      },
      open: (command, signal) => site.open(command, signal),
      cancel: operationId => site.cancel(operationId),
      authorizeFrame: (grant, opened) => Date.now() < binding.grantExpiresAtMs &&
        site.authorizeFrame(grant, opened) === true,
    };
    const peer = serveBrowserOnlyInheritedPeer(socket, {
      binding: scope, lifetime: peerLifetime, worker, site: scopedSite,
      ...(passiveTabs ? { authorizeTabs: passiveTabs.authorizeTabs } : {}),
    }, connected.drainEarly);
    if (!peer) return "blocked";
    retirePeer = peer;
    if (passiveTabs) unmountPassiveTabs = passiveTabs.mount(peer.listTabs);
    await new Promise<void>(resolve => {
      peerLifetime.addEventListener("abort", () => resolve(), { once: true });
      if (peerLifetime.aborted) resolve();
    });
    result = "closed";
  } catch {
    // Never leak enrollment, credential, request or raw transport details.
    result = "blocked";
  } finally {
    retire();
    try { retirePeer?.(); } catch { result = "blocked"; }
    try { unmountPassiveTabs?.(); } catch { result = "blocked"; }
    if (socket) {
      try { socket.terminate(); } catch { result = "blocked"; }
      socket.off("close", retire);
      // Leave our sanitized error listener attached until the socket dies.
    }
    if (worker) {
      try { await worker.close(); } catch { result = "blocked"; }
    }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const marker = async () => {
    const [action, ...extra] = process.argv.slice(2);
    if (action === undefined) {
      return await runBrowserOnlyVm2Service() === "off" ? "VM2_BROWSER_ONLY_OFF" : "VM2_BROWSER_ONLY_BLOCKED";
    }
    if (action !== "--check-installed-slot-off" || extra.length) return "VM2_BROWSER_ONLY_BLOCKED";
    // This explicit administrative preflight cannot connect to Edge or start a Worker.
    const ok = await checkBrowserOnlyVm2InstalledSlotOff({
      releaseRoot: fileURLToPath(new URL("../../../", import.meta.url)),
      ownerScope: process.env.MCP_VM2_OWNER_SCOPE ?? "",
      lifetime: AbortSignal.timeout(6_000),
    });
    return ok ? "VM2_BROWSER_ONLY_VERIFIED_OFF" : "VM2_BROWSER_ONLY_BLOCKED";
  };
  void marker().catch(() => "VM2_BROWSER_ONLY_BLOCKED").then(status => {
    process.stdout.write(status + "\n");
    if (status === "VM2_BROWSER_ONLY_BLOCKED") process.exitCode = 1;
  });
}
