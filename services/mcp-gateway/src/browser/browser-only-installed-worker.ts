import { fork, type ChildProcess } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { BrowserOnlyInheritedGrant } from "@vs-code-gpt/shared";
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
  isAdmittedClaim(grant: BrowserOnlyInheritedGrant): boolean;
}>;
type InstalledWorker = Readonly<{
  signal: AbortSignal;
  read: NonNullable<ReturnType<typeof createBrowserOnlyInheritedWorkerFrameSource>>["read"];
  closed: Promise<void>;
  close(): Promise<void>;
}>;
const STARTUP_TIMEOUT_MS = 15_000;
const MAX_FRAME_BYTES = 384 * 1024;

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

/** The dedicated Linux launcher. No composition means no fork. Readiness
 * must come from the exact child on its inherited IPC channel, never from
 * a loopback HTTP probe, another child, or the default Worker. */
export async function launchBrowserOnlyInstalledWorker(input?: Bootstrap): Promise<InstalledWorker | null> {
  if (!input || process.platform !== "linux" || !(input.lifetime instanceof AbortSignal) || input.lifetime.aborted ||
      typeof input.isAdmittedClaim !== "function" || !isAbsolute(input.releaseRoot) ||
      !Number.isSafeInteger(input.workerPort) || input.workerPort < 1024 || input.workerPort > 65_535 ||
      input.transportBearer.length < 32 || !isAbsolute(input.runtimeDirectory) || !isAbsolute(input.privateDirectory) ||
      dirname(input.runtimeDirectory) !== dirname(input.privateDirectory) || basename(input.runtimeDirectory) !== "runtime" ||
      basename(input.privateDirectory) !== "private") return null;

  const { lifetime, isAdmittedClaim } = input;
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
  return Object.freeze({
    signal: terminal.signal,
    read: source.read,
    closed: reaped.promise,
    async close() { stop(); await reaped.promise; },
  });
}
