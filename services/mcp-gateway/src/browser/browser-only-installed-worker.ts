import { fork, spawn, type ChildProcess } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import {
  createBrowserOnlyPassiveTabsSender, type BrowserOnlyInheritedGrant, type BrowserOnlyPassiveTabsIpcBinding,
} from "@vs-code-gpt/shared";
import { createBrowserOnlyInheritedWorkerFrameSource } from "./browser-only-inherited-worker-frame-source.js";

type Bootstrap = Readonly<{
  releaseRoot: string;
  workerPort: number;
  transportBearer: string;
  runtimeDirectory: string;
  privateDirectory: string;
  binding: Readonly<{ ownerScope: string; sessionId: string; taskId: string }>;
  // Installed by the dedicated B admission path, not by an HTTP request or
  // legacy browser pool. A live owner grant is still required per frame.
  lifetime: AbortSignal;
  // The enrolled caller ID is independent of the process/profile owner scope.
  // Only the protected deployment can supply it; without it tabs stay off.
  passiveTabsOwnerUserId?: string;
  // A trusted deployment can explicitly request the OFF local Snap preflight.
  // There is no setting here that allows a Snap launch or asserts readiness.
  vm2SnapPreflight?: Readonly<{ complete(status: "verified_off" | "blocked_off"): void }>;
  isAdmittedClaim(grant: BrowserOnlyInheritedGrant): boolean;
}>;
type InstalledWorker = Readonly<{
  signal: AbortSignal;
  read: NonNullable<ReturnType<typeof createBrowserOnlyInheritedWorkerFrameSource>>["read"];
  listTabs(binding: BrowserOnlyPassiveTabsIpcBinding, signal: AbortSignal, isCurrent: () => boolean): Promise<readonly string[] | null>;
  closed: Promise<void>;
  close(): Promise<void>;
}>;
const STARTUP_TIMEOUT_MS = 15_000;
const MAX_FRAME_BYTES = 384 * 1024;
const ENROLLED_OWNER = /^usr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;

function dedicatedEnvironment(input: Bootstrap): NodeJS.ProcessEnv {
  const inherited: NodeJS.ProcessEnv = {};
  // Keep only runtime lookup variables already used by the installed Chromium
  // bundle. Do not inherit process hooks, A credentials or site policies.
  for (const name of ["PATH", "HOME", "PLAYWRIGHT_BROWSERS_PATH", "LD_LIBRARY_PATH", "FONTCONFIG_FILE", "FONTCONFIG_PATH"]) {
    const value = process.env[name];
    if (value !== undefined) inherited[name] = value;
  }
  return {
    ...inherited, BROWSER_WORKER_HOST: "127.0.0.1", BROWSER_WORKER_PORT: String(input.workerPort),
    BROWSER_WORKER_TOKEN: input.transportBearer, BROWSER_WORKER_HEADLESS: "true",
    BROWSER_WORKER_MODE: "interactive", BROWSER_WORKER_PROFILE_MODE: "persistent",
    BROWSER_WORKER_RUNTIME_DIR: input.runtimeDirectory, BROWSER_WORKER_PRIVATE_DIR: input.privateDirectory,
  };
}

const SNAP_OFF_TIMEOUT_MS = 5_000;
const SNAP_OFF_ACK = "VM2_SNAP_SLOT_PREFLIGHT_OFF_OK\n";

export async function checkBrowserOnlyVm2InstalledSlotOff(input: Readonly<{
  releaseRoot: string; ownerScope: string; lifetime: AbortSignal;
}>): Promise<boolean> {
  const { lifetime, ownerScope } = input;
  if (process.platform !== "linux" || !process.getuid?.() || !(lifetime instanceof AbortSignal) || lifetime.aborted ||
      !isAbsolute(input.releaseRoot) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}(?![\s\S])/u.test(ownerScope)) return false;
  try {
    const release = await realpath(input.releaseRoot);
    const helper = join(release, "deploy/linux/mcp-vm2-snap-supervisor-preflight.py");
    const source = await lstat(helper);
    if (await realpath(helper) !== helper || !source.isFile() || source.uid !== 0 || (source.mode & 0o022) !== 0) return false;
    // The provisioned release is admin-owned. The dedicated browser UID
    // must not be able to replace its helper by renaming an ancestor.
    for (let parent = dirname(helper); ; parent = dirname(parent)) {
      const entry = await lstat(parent);
      if (!entry.isDirectory() || entry.uid !== 0 || (entry.mode & 0o022) !== 0) return false;
      if (dirname(parent) === parent) break;
    }
    if (lifetime.aborted) return false;
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(SNAP_OFF_TIMEOUT_MS)]);
    return await new Promise<boolean>(resolve => {
      const probe = spawn("/usr/bin/python3", ["-I", "-B", helper, "--check-installed-slot-off"], {
        cwd: release, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
        stdio: ["pipe", "pipe", "ignore"], signal, killSignal: "SIGKILL",
      });
      // The inherited pipe carries just the existing authenticated owner
      // selector. No caller controls UID, paths, commands or scope targets.
      let output = "";
      probe.once("error", () => resolve(false));
      probe.stdin.once("error", () => { probe.kill("SIGKILL"); resolve(false); });
      probe.stdout.setEncoding("utf8");
      probe.stdout.on("data", (chunk: string) => {
        if (output.length + chunk.length > SNAP_OFF_ACK.length) {
          probe.kill("SIGKILL");
          resolve(false);
        } else output += chunk;
      });
      probe.once("close", code => resolve(code === 0 && !signal.aborted && output === SNAP_OFF_ACK));
      probe.stdin.end(ownerScope + "\n");
    });
  } catch { return false; }
}

/** The dedicated Linux launcher. No composition means no fork. Readiness
 * must come from the exact child on its inherited IPC channel, never from
 * a loopback HTTP probe, another child, or the default Worker. */
export async function launchBrowserOnlyInstalledWorker(input?: Bootstrap): Promise<InstalledWorker | null> {
  if (input?.vm2SnapPreflight) {
    const checked = await checkBrowserOnlyVm2InstalledSlotOff({
      releaseRoot: input.releaseRoot, ownerScope: input.binding.ownerScope, lifetime: input.lifetime,
    });
    // The probe can verify deployment facts, never authorize browser launch.
    // No live renderer, scope and observer proof means no B IPC or old Worker.
    input.vm2SnapPreflight.complete(checked ? "verified_off" : "blocked_off");
    return null;
  }
  if (!input || process.platform !== "linux" || !(input.lifetime instanceof AbortSignal) || input.lifetime.aborted ||
      typeof input.isAdmittedClaim !== "function" || !isAbsolute(input.releaseRoot) ||
      !Number.isSafeInteger(input.workerPort) || input.workerPort < 1024 || input.workerPort > 65_535 ||
      input.transportBearer.length < 32 || !isAbsolute(input.runtimeDirectory) || !isAbsolute(input.privateDirectory) ||
      dirname(input.runtimeDirectory) !== dirname(input.privateDirectory) || basename(input.runtimeDirectory) !== "runtime" ||
      basename(input.privateDirectory) !== "private") return null;

  const { lifetime, isAdmittedClaim, passiveTabsOwnerUserId } = input;
  const { ownerScope, sessionId, taskId } = input.binding;
  let child: ChildProcess;
  try {
    const release = await realpath(input.releaseRoot);
    const entry = join(release, "services/browser-worker/dist/server.js");
    const state = relative(release, dirname(input.runtimeDirectory));
    if ((state !== ".." && !state.startsWith("../")) || await realpath(entry) !== entry ||
        !(await stat(entry)).isFile() || input.lifetime.aborted) return null;
    child = fork(entry, ["--browser-only-inherited"], {
      cwd: release, execArgv: [], env: dedicatedEnvironment(input), stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
  } catch { return null; }

  const terminal = new AbortController();
  const ready = Promise.withResolvers<boolean>();
  const reaped = Promise.withResolvers<void>();
  let source: ReturnType<typeof createBrowserOnlyInheritedWorkerFrameSource> = null;
  let tabsSender: ReturnType<typeof createBrowserOnlyPassiveTabsSender> = null;
  type CapturedTabs = { binding: BrowserOnlyPassiveTabsIpcBinding; signal: AbortSignal; isCurrent: () => boolean };
  let readingTabs: CapturedTabs | undefined;
  function canReadTabs(claim: CapturedTabs) {
    const request = claim.binding;
    if (readingTabs !== claim || terminal.signal.aborted || lifetime.aborted || claim.signal.aborted ||
        request.ownerUserId !== passiveTabsOwnerUserId || request.sessionId !== sessionId || request.taskId !== taskId || !(Date.now() < request.leaseExpiresAtMs)) return false;
    try { return claim.isCurrent() === true && !claim.signal.aborted && !terminal.signal.aborted; } catch { return false; }
  }
  let phase: "starting" | "bound" | "ready" = "starting";
  let terminating = false;
  let exited = false;
  let forceStop: ReturnType<typeof setTimeout> | undefined;
  const startup = setTimeout(stop, STARTUP_TIMEOUT_MS);

  function stop() {
    if (terminating) return;
    terminating = true;
    terminal.abort();
    ready.resolve(false);
    clearTimeout(startup);
    child.off("message", receive);
    lifetime.removeEventListener("abort", stop);
    source?.close();
    tabsSender?.close();
    if (!exited) {
      forceStop = setTimeout(() => { if (!exited) child.kill("SIGKILL"); }, 2_000);
      if (child.connected) {
        try { child.disconnect(); } catch { /* Only this selected child can be reaped below. */ }
      } else child.kill("SIGTERM");
    }
  }
  function receive(message: unknown) {
    if (terminating || terminal.signal.aborted || lifetime.aborted ||
        !message || typeof message !== "object" || Array.isArray(message) ||
        Object.keys(message).length !== 1 || !("type" in message)) return stop();
    if (phase === "starting" && message.type === "mcp:browser-only-worker:awaiting-binding") {
      phase = "bound";
      try {
        if (!child.send({ type: "mcp:browser-only-worker:bind", ownerScope, sessionId, taskId },
          error => { if (error) stop(); })) stop();
      } catch { stop(); }
      return;
    }
    if (phase === "bound" && message.type === "mcp:browser-only-worker:ready") {
      phase = "ready";
      clearTimeout(startup);
      child.off("message", receive);
      ready.resolve(true);
      return;
    }
    stop();
  }

  child.on("message", receive);
  child.on("error", stop);
  child.once("disconnect", stop);
  const confirmExit = () => {
    if (exited) return;
    exited = true;
    clearTimeout(forceStop);
    stop();
    reaped.resolve();
  };
  // Exit is the proof the selected PID is gone. Node's 'close' may wait on
  // the IPC handle; retain it only as a fallback for a spawn error.
  child.once("exit", confirmExit);
  child.once("close", confirmExit);
  lifetime.addEventListener("abort", stop, { once: true });
  if (lifetime.aborted) stop();
  if (!await ready.promise || terminal.signal.aborted || lifetime.aborted || !child.connected) {
    stop();
    await reaped.promise;
    return null;
  }
  source = createBrowserOnlyInheritedWorkerFrameSource(child, {
    origin: "http://127.0.0.1:" + input.workerPort, transportBearer: input.transportBearer, maxPayloadBytes: MAX_FRAME_BYTES,
  }, grant => !terminal.signal.aborted && !lifetime.aborted && isAdmittedClaim(grant));
  if (!source) {
    stop();
    await reaped.promise;
    return null;
  }
  if (typeof passiveTabsOwnerUserId === "string" && ENROLLED_OWNER.test(passiveTabsOwnerUserId)) {
    tabsSender = createBrowserOnlyPassiveTabsSender(child, terminal.signal, candidate => {
      const active = readingTabs;
      return !!active && JSON.stringify(candidate) === JSON.stringify(active.binding) && canReadTabs(active);
    });
  }
  return Object.freeze({
    signal: terminal.signal,
    read: source.read,
    async listTabs(binding: BrowserOnlyPassiveTabsIpcBinding, signal: AbortSignal, isCurrent: () => boolean) {
      if (readingTabs || !tabsSender || !(signal instanceof AbortSignal) || typeof isCurrent !== "function") return null;
      const checked = { binding, signal, isCurrent };
      readingTabs = checked;
      try {
        if (!canReadTabs(checked)) return null;
        const refs = await tabsSender.read(binding, signal);
        return canReadTabs(checked) ? refs : null;
      } catch { return null; }
      finally { if (readingTabs === checked) readingTabs = undefined; }
    },
    closed: reaped.promise,
    async close() { stop(); await reaped.promise; },
  });
}
