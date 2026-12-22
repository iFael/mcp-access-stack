import { fork, spawn, type ChildProcess } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { userInfo } from "node:os";
import {
  cancelBrowserOnlySiteOnChild, openBrowserOnlySiteOnChild, retireBrowserOnlyPageOnChild, retireBrowserOnlyMemberOnChild,
  type BrowserOnlyCloseCommand, type BrowserOnlyCloseCommandV2,
  createBrowserOnlyDesktopIpcSender, createBrowserOnlyPassiveTabsSender, createBrowserOnlyPhaseSender,
  type BrowserOnlyDesktopWireRequest,
  type BrowserOnlyInheritedGrant, type BrowserOnlyPassiveTabsIpcBinding, type BrowserOnlyOpenAck, type BrowserOnlyOpenCommand,
  type BrowserOnlyPhaseObservation, type BrowserOnlyPhaseRequest,
} from "@vs-code-gpt/shared";
import { createBrowserOnlyInheritedWorkerFrameSource } from "./browser-only-inherited-worker-frame-source.js";

type WorkerBinding = Readonly<{ ownerScope: string; sessionId: string; taskId: string }>;
type Bootstrap = Readonly<{
  releaseRoot: string;
  workerPort: number;
  transportBearer: string;
  runtimeDirectory: string;
  privateDirectory: string;
  binding?: WorkerBinding;
  // Protected installed launcher only. It supplies no task or session ID.
  supervised?: Readonly<{ ownerUserId: string; sitePoliciesPath: string }>;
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
  localScope?: WorkerBinding;
  openSite?(command: BrowserOnlyOpenCommand, signal: AbortSignal): Promise<BrowserOnlyOpenAck | null>;
  cancelSite?(operationId: string): void;
  retirePage?(command: BrowserOnlyCloseCommand, signal: AbortSignal): Promise<boolean>;
  siteLifecycleVersion?: 2;
  retireMember?(command: BrowserOnlyCloseCommandV2, signal: AbortSignal): Promise<boolean>;
  read: NonNullable<ReturnType<typeof createBrowserOnlyInheritedWorkerFrameSource>>["read"];
  listTabs(binding: BrowserOnlyPassiveTabsIpcBinding, signal: AbortSignal, isCurrent: () => boolean): Promise<readonly string[] | null>;
  observePhase?(request: BrowserOnlyPhaseRequest, signal: AbortSignal, isCurrent: () => boolean): Promise<BrowserOnlyPhaseObservation | null>;
  desktopInput?(request: BrowserOnlyDesktopWireRequest, signal: AbortSignal, isCurrent: () => boolean): Promise<"applied" | "refused" | null>;
  closed: Promise<void>;
  close(): Promise<void>;
}>;
const STARTUP_TIMEOUT_MS = 15_000;
const SUPERVISED_STARTUP_MS = 55_000;
const SUPERVISED_REAP_MS = 16_000;
const RELEASES = "/opt/mcp-vm2-browser-only/releases";
const SITE_POLICY = "/etc/mcp-vm2/browser-site-policies.json";
const RELEASE_ID = /^release-[0-9a-f]{40}-[0-9a-f]{64}(?![\s\S])/u;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
const MAX_FRAME_BYTES = 384 * 1024;
const ENROLLED_OWNER = /^usr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;

function readChildScope(value: object, exactOwner: string): WorkerBinding | null {
  if (Object.keys(value).length !== 4 || !("ownerScope" in value) || value.ownerScope !== exactOwner ||
      !("sessionId" in value) || typeof value.sessionId !== "string" || !UUID_V4.test(value.sessionId) ||
      !("taskId" in value) || typeof value.taskId !== "string" || !value.taskId.startsWith("task-") ||
      !UUID_V4.test(value.taskId.slice(5))) return null;
  return Object.freeze({ ownerScope: exactOwner, sessionId: value.sessionId, taskId: value.taskId });
}

async function protectedRegularFile(path: string): Promise<boolean> {
  try {
    if (await realpath(path) !== path) return false;
    const file = await lstat(path);
    if (!file.isFile() || file.uid !== 0 || (file.mode & 0o022) !== 0 || file.nlink !== 1) return false;
    for (let parent = dirname(path); ; parent = dirname(parent)) {
      const entry = await lstat(parent);
      if (!entry.isDirectory() || entry.uid !== 0 || (entry.mode & 0o022) !== 0) return false;
      if (dirname(parent) === parent) return true;
    }
  } catch { return false; }
}

function dedicatedEnvironment(input: Bootstrap): NodeJS.ProcessEnv {
  const inherited: NodeJS.ProcessEnv = {};
  // A supervised child gets only the fixed system paths and the dedicated
  // local user manager; legacy embedded Workers retain their environment.
  if (input.supervised) {
    const home = userInfo().homedir;
    const run = "/run/user/" + process.geteuid?.();
    Object.assign(inherited, { PATH: "/usr/bin:/bin", HOME: home, XDG_RUNTIME_DIR: run, DBUS_SESSION_BUS_ADDRESS: "unix:path=" + run + "/bus" });
  } else for (const name of ["PATH", "HOME", "PLAYWRIGHT_BROWSERS_PATH", "LD_LIBRARY_PATH", "FONTCONFIG_FILE", "FONTCONFIG_PATH"]) {
    const value = process.env[name];
    if (value !== undefined) inherited[name] = value;
  }
  return {
    ...inherited, BROWSER_WORKER_HOST: "127.0.0.1", BROWSER_WORKER_PORT: String(input.workerPort),
    BROWSER_WORKER_TOKEN: input.transportBearer, BROWSER_WORKER_HEADLESS: "true",
    BROWSER_WORKER_MODE: "interactive", BROWSER_WORKER_PROFILE_MODE: "persistent",
    BROWSER_WORKER_RUNTIME_DIR: input.runtimeDirectory, BROWSER_WORKER_PRIVATE_DIR: input.privateDirectory,
    ...(input.supervised ? { BROWSER_WORKER_SITE_POLICIES_PATH: SITE_POLICY } : {}),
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
    const checked = !!input.binding && !input.supervised && await checkBrowserOnlyVm2InstalledSlotOff({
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

  const { lifetime, isAdmittedClaim, passiveTabsOwnerUserId, supervised } = input;
  if (!!supervised === !!input.binding || (supervised && (!process.geteuid?.() ||
      !ENROLLED_OWNER.test(supervised.ownerUserId) || passiveTabsOwnerUserId !== supervised.ownerUserId ||
      supervised.sitePoliciesPath !== SITE_POLICY))) return null;
  let ownerScope = supervised?.ownerUserId ?? input.binding?.ownerScope;
  let sessionId = input.binding?.sessionId;
  let taskId = input.binding?.taskId;
  let localScope: WorkerBinding | undefined;
  let child: ChildProcess;
  try {
    const release = await realpath(input.releaseRoot);
    const entry = join(release, "services/browser-worker/dist/server.js");
    const state = relative(release, dirname(input.runtimeDirectory));
    if ((state !== ".." && !state.startsWith("../")) || await realpath(entry) !== entry ||
        !(await stat(entry)).isFile() || input.lifetime.aborted) return null;
    if (supervised && (input.releaseRoot !== release || dirname(release) !== RELEASES ||
        !RELEASE_ID.test(basename(release)) || !await protectedRegularFile(entry) ||
        !await protectedRegularFile(SITE_POLICY) || lifetime.aborted)) return null;
    child = fork(entry, [supervised ? "--browser-only-supervised" : "--browser-only-inherited"], {
      cwd: release, execArgv: [], env: dedicatedEnvironment(input), stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
  } catch { return null; }

  const terminal = new AbortController();
  const ready = Promise.withResolvers<boolean>();
  const reaped = Promise.withResolvers<void>();
  let source: ReturnType<typeof createBrowserOnlyInheritedWorkerFrameSource> = null;
  let tabsSender: ReturnType<typeof createBrowserOnlyPassiveTabsSender> = null;
  let phaseSender: ReturnType<typeof createBrowserOnlyPhaseSender> = null;
  let desktopSender: ReturnType<typeof createBrowserOnlyDesktopIpcSender> = null;
  type CapturedPhase = { request: BrowserOnlyPhaseRequest; signal: AbortSignal; isCurrent: () => boolean };
  let readingPhase: CapturedPhase | undefined;
  function canObservePhase(claim: CapturedPhase) {
    const { binding } = claim.request;
    if (readingPhase !== claim || terminal.signal.aborted || lifetime.aborted || claim.signal.aborted ||
        binding.ownerUserId !== ownerScope || binding.sessionId !== sessionId || binding.taskId !== taskId ||
        !(Date.now() < binding.leaseExpiresAtMs)) return false;
    try { return claim.isCurrent() === true && !claim.signal.aborted && !terminal.signal.aborted; }
    catch { return false; }
  }
  type CapturedTabs = { binding: BrowserOnlyPassiveTabsIpcBinding; signal: AbortSignal; isCurrent: () => boolean };
  let readingTabs: CapturedTabs | undefined;
  function canReadTabs(claim: CapturedTabs) {
    const request = claim.binding;
    if (readingTabs !== claim || terminal.signal.aborted || lifetime.aborted || claim.signal.aborted ||
        request.ownerUserId !== passiveTabsOwnerUserId || request.sessionId !== sessionId || request.taskId !== taskId || !(Date.now() < request.leaseExpiresAtMs)) return false;
    try { return claim.isCurrent() === true && !claim.signal.aborted && !terminal.signal.aborted; } catch { return false; }
  }
  let phase: "starting" | "bound" | "ready" = "starting";
  let siteLifecycleVersion: 2 | undefined;
  let terminating = false;
  let exited = false;
  let verifiedExit = false;
  let forceStop: ReturnType<typeof setTimeout> | undefined;
  const startup = setTimeout(stop, supervised ? SUPERVISED_STARTUP_MS : STARTUP_TIMEOUT_MS);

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
    phaseSender?.close();
    desktopSender?.close();
    if (!exited) {
      forceStop = setTimeout(() => { if (!exited) child.kill("SIGKILL"); }, supervised ? SUPERVISED_REAP_MS : 2_000);
      if (child.connected) {
        try { child.disconnect(); } catch { /* Only this selected child can be reaped below. */ }
      } else child.kill("SIGTERM");
    }
  }
  function receive(message: unknown) {
    if (terminating || terminal.signal.aborted || lifetime.aborted ||
        !message || typeof message !== "object" || Array.isArray(message) ||
        !("type" in message)) return stop();
    const fields = Object.keys(message).length;
    if (phase === "starting" && fields === 1 && message.type === (supervised
      ? "mcp:browser-only-worker:awaiting-supervision" : "mcp:browser-only-worker:awaiting-binding")) {
      phase = "bound";
      try {
        const prepare = supervised ? { type: "mcp:browser-only-worker:supervise", ownerScope }
          : { type: "mcp:browser-only-worker:bind", ownerScope, sessionId, taskId };
        if (!child.send(prepare, error => { if (error) stop(); })) stop();
      } catch { stop(); }
      return;
    }
    if (phase === "bound" && message.type === (supervised
      ? "mcp:browser-only-worker:scoped-ready" : "mcp:browser-only-worker:ready")) {
      if (supervised) {
        if (fields === 5 && "siteLifecycleVersion" in message && message.siteLifecycleVersion === 2) {
          const { siteLifecycleVersion: _capability, ...scope } = message;
          localScope = readChildScope(scope, supervised.ownerUserId) ?? undefined;
          siteLifecycleVersion = 2;
        } else {
          localScope = readChildScope(message, supervised.ownerUserId) ?? undefined;
        }
        if (!localScope) return stop();
        ({ ownerScope, sessionId, taskId } = localScope);
      } else if (fields !== 1) return stop();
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
  const confirmExit = (code: number | null) => {
    if (exited) return;
    exited = true;
    verifiedExit = code === 0;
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
  phaseSender = createBrowserOnlyPhaseSender(child, terminal.signal, candidate => {
    const active = readingPhase;
    return !!active && JSON.stringify(candidate) === JSON.stringify(active.request) && canObservePhase(active);
  });
  const bound = localScope;
  // Input is never installed on an embedded/legacy child.
  desktopSender = supervised && bound ? createBrowserOnlyDesktopIpcSender(child, terminal.signal) : null;
  return Object.freeze({
    signal: terminal.signal,
    ...(bound ? {
      localScope: bound,
      async openSite(command: BrowserOnlyOpenCommand, signal: AbortSignal) {
        if (command.ownerUserId !== bound.ownerScope || command.sessionId !== bound.sessionId ||
            command.taskId !== bound.taskId || !command.originSha256 || terminal.signal.aborted || lifetime.aborted) return null;
        const active = AbortSignal.any([terminal.signal, lifetime, signal]);
        if (active.aborted) return null;
        const opened = await openBrowserOnlySiteOnChild(child, command, active);
        return !active.aborted ? opened : null;
      },
      cancelSite(operationId: string) {
        if (!terminal.signal.aborted && UUID_V4.test(operationId)) cancelBrowserOnlySiteOnChild(child, operationId);
      },
    } : {}),
    read: source.read,
    ...(supervised && bound && siteLifecycleVersion !== 2 ? { async retirePage(command: BrowserOnlyCloseCommand, signal: AbortSignal) {
      const target = command.binding;
      if (target.ownerUserId !== bound.ownerScope || target.sessionId !== bound.sessionId || target.taskId !== bound.taskId ||
          terminal.signal.aborted || lifetime.aborted || signal.aborted) return false;
      return retireBrowserOnlyPageOnChild(child, command, AbortSignal.any([terminal.signal, lifetime, signal]));
    } } : {}),
    ...(supervised && bound && siteLifecycleVersion === 2 ? {
      siteLifecycleVersion: 2 as const,
      async retireMember(command: BrowserOnlyCloseCommandV2, signal: AbortSignal) {
        const target = command.binding;
        if (target.ownerUserId !== bound.ownerScope || target.sessionId !== bound.sessionId || target.taskId !== bound.taskId ||
            terminal.signal.aborted || lifetime.aborted || signal.aborted) return false;
        return retireBrowserOnlyMemberOnChild(child, command, AbortSignal.any([terminal.signal, lifetime, signal]));
      },
    } : {}),
    ...(supervised && bound && desktopSender ? {
      async desktopInput(request: BrowserOnlyDesktopWireRequest, signal: AbortSignal, isCurrent: () => boolean) {
        const sender = desktopSender;
        if (!sender || !(signal instanceof AbortSignal) || typeof isCurrent !== "function") return null;
        const active = AbortSignal.any([terminal.signal, lifetime, signal]);
        const current = () => {
          if (active.aborted || request.binding.ownerUserId !== bound.ownerScope ||
              request.binding.sessionId !== bound.sessionId || request.binding.taskId !== bound.taskId ||
              Date.now() >= request.expiresAtMs || Date.now() >= request.binding.leaseExpiresAtMs) return false;
          try { return isCurrent() === true && !active.aborted; } catch { return false; }
        };
        return current() ? sender.send(request, active, current) : null;
      },
    } : {}),
    async observePhase(request: BrowserOnlyPhaseRequest, signal: AbortSignal, isCurrent: () => boolean) {
      if (readingPhase || !phaseSender || !(signal instanceof AbortSignal) || typeof isCurrent !== "function") return null;
      const active = { request, signal, isCurrent };
      readingPhase = active;
      const end = () => { if (readingPhase === active) readingPhase = undefined; };
      let retain = false;
      try {
        if (!canObservePhase(active)) return null;
        const observed = await phaseSender.observe(request, signal);
        if (!observed) return null;
        if (!canObservePhase(active) || !observed.current()) { observed.close(); return null; }
        observed.ended.addEventListener("abort", end, { once: true });
        if (observed.ended.aborted) return null;
        retain = true;
        return observed;
      } catch { return null; }
      finally { if (!retain) end(); }
    },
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
    async close() {
      stop();
      await reaped.promise;
      if (supervised && !verifiedExit) throw new Error("Installed Chromium reaping is unconfirmed");
    },
  });
}
