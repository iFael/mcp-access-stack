import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createVm2SnapChromiumProvider, duringVm2SnapStartup, type Vm2SnapChromiumProvider,
} from "../drivers/direct/vm2-snap-chromium-provider.js";
import { inspectVm2ProfileSlot } from "./vm2-profile-slot.js";

const RELEASES = "/opt/mcp-vm2-browser-only/releases";
const RELEASE = /^release-[0-9a-f]{40}-[0-9a-f]{64}(?![\s\S])/u;
const OWNER = /^usr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
const MAX_RECORD = 512;
const LEASE_TIMEOUT = 10_000;
const RETIRE_TIMEOUT = 9_000;

type Lease = Readonly<{
  state: "leased";
  slotId: "auxiliary";
  snapId: string;
  revision: string;
  version: string;
}>;
export type Vm2SnapNativeLease = Readonly<{ leaseRevision: number; leaseExpiresAtMs: number }>;
type Renewed = Readonly<{ state: "renewed" }> & Vm2SnapNativeLease;
type Receipt = Lease | Renewed | Readonly<{ state: "observed" | "reaped" }>;
export type InstalledVm2SnapSupervisor = Readonly<{
  provider: Vm2SnapChromiumProvider;
  releaseRoot: string;
  privateDirectory: string;
  userDataDirectory: string;
  ended: AbortSignal;
  close(): Promise<boolean>;
  acceptNativeLease(lease: Vm2SnapNativeLease, signal: AbortSignal): Promise<boolean>;
  currentNativeLease(): Vm2SnapNativeLease | null;
}>;

/** Exact records from a selected child's stdout, not bearer data, PIDs, paths
 * or authority from the repository's separate OFF preflight. */
export function readVm2SnapSupervisorRecord(source: string): Receipt | null {
  if (!source || Buffer.byteLength(source) > MAX_RECORD) return null;
  try {
    const value: unknown = JSON.parse(source);
    if (!value || typeof value !== "object" || Array.isArray(value) || JSON.stringify(value) !== source || !("state" in value)) return null;
    if (value.state === "observed" || value.state === "reaped") {
      return Object.keys(value).length === 1 ? { state: value.state } : null;
    }
    if (value.state === "renewed") {
      if (Object.keys(value).length !== 3 || !("leaseRevision" in value) || !("leaseExpiresAtMs" in value) ||
          typeof value.leaseRevision !== "number" || !Number.isSafeInteger(value.leaseRevision) || value.leaseRevision <= 0 ||
          typeof value.leaseExpiresAtMs !== "number" || !Number.isSafeInteger(value.leaseExpiresAtMs) ||
          value.leaseExpiresAtMs <= 0) return null;
      return Object.freeze({ state: "renewed", leaseRevision: value.leaseRevision, leaseExpiresAtMs: value.leaseExpiresAtMs });
    }
    if (value.state !== "leased" || Object.keys(value).length !== 5 ||
        !("slotId" in value) || value.slotId !== "auxiliary" ||
        !("snapId" in value) || typeof value.snapId !== "string" || !/^[A-Za-z0-9]{32}(?![\s\S])/u.test(value.snapId) ||
        !("revision" in value) || typeof value.revision !== "string" || !/^[1-9][0-9]{0,8}(?![\s\S])/u.test(value.revision) ||
        !("version" in value) || typeof value.version !== "string" || !/^[0-9]{1,5}(?:\.[0-9]{1,8}){3}(?![\s\S])/u.test(value.version)) return null;
    return Object.freeze({ state: "leased", slotId: value.slotId, snapId: value.snapId, revision: value.revision, version: value.version });
  } catch { return null; }
}

async function installedHelper(): Promise<{ releaseRoot: string; helper: string } | null> {
  if (process.platform !== "linux" || !process.geteuid?.()) return null;
  try {
    const releaseRoot = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
    if (dirname(releaseRoot) !== RELEASES || !RELEASE.test(basename(releaseRoot))) return null;
    const helper = join(releaseRoot, "deploy/linux/mcp-vm2-snap-runtime-supervisor.py");
    const content = await lstat(helper);
    if (!content.isFile() || content.uid !== 0 || (content.mode & 0o022) !== 0 || content.nlink !== 1 ||
        await realpath(helper) !== helper) return null;
    for (let parent = dirname(helper); ; parent = dirname(parent)) {
      const entry = await lstat(parent);
      if (!entry.isDirectory() || entry.uid !== 0 || (entry.mode & 0o022) !== 0) return null;
      if (dirname(parent) === parent) break;
    }
    return { releaseRoot, helper };
  } catch { return null; }
}

/** No test or environment supplies a provider. Open a single fixed helper in
 * the same dedicated Worker which owns the native Chromium context. */
export async function prepareInstalledVm2SnapSupervisor(
  ownerScope: string, lifetime: AbortSignal, placement: "inherited-worker" | "native-gateway" = "inherited-worker",
): Promise<InstalledVm2SnapSupervisor | null> {
  if (!(lifetime instanceof AbortSignal) || lifetime.aborted || typeof ownerScope !== "string" ||
      !OWNER.test(ownerScope) || process.argv.length !== 3) return null;
  const entry = await installedHelper();
  if (!entry || lifetime.aborted) return null;
  const native = placement === "native-gateway";
  const ownerEntry = native ? "services/mcp-gateway/dist/browser-only-vm2-cli.js" : "services/browser-worker/dist/server.js";
  const ownerArg = native ? "--run-protected-installed" : "--browser-only-supervised";
  if (process.argv[1] !== join(entry.releaseRoot, ownerEntry) || process.argv[2] !== ownerArg) return null;
  const slotId = "auxiliary";
  const home = userInfo().homedir;
  if (dirname(home) !== "/home" || !/^[A-Za-z0-9_-]+$/u.test(basename(home))) return null;
  const provisioned = { ownerScope, slotId, stateRoot: join(home, "snap/chromium/common/mcp-vm2-profiles") };
  const profile = await inspectVm2ProfileSlot(provisioned, { ownerScope, slotId });
  if (profile.status !== "supervisor-required" || lifetime.aborted) return null;
  const { privateDirectory, userDataDirectory } = profile;
  const child = spawn("/usr/bin/python3", ["-I", "-B", entry.helper], {
    cwd: entry.releaseRoot, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, stdio: ["pipe", "pipe", "ignore"],
  });

  const ended = new AbortController();
  const leaseReady = Promise.withResolvers<Lease | null>();
  const observed = Promise.withResolvers<boolean>();
  const reaped = Promise.withResolvers<boolean>();
  const current: { state: "starting" | "leased" | "observing" | "observed" | "retiring" | "reaped" | "closed" } = { state: "starting" };
  let stopTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let pending: Buffer = Buffer.alloc(0);
  let proof = false;
  let physicalLease: Vm2SnapNativeLease | undefined;
  let pendingLease: Readonly<{ value: Vm2SnapNativeLease; settle(accepted: boolean): void }> | undefined;
  let pidEnded = false;
  const started = setTimeout(retire, LEASE_TIMEOUT);
  started.unref();
  const active = () => !lifetime.aborted && !ended.signal.aborted && !pidEnded &&
    (current.state === "leased" || current.state === "observing" || current.state === "observed");
  function retire() {
    ended.abort();
    pendingLease?.settle(false);
    physicalLease = undefined;
    clearTimeout(started);
    leaseReady.resolve(null);
    observed.resolve(false);
    if (pidEnded || current.state === "retiring" || current.state === "reaped" || current.state === "closed") return;
    current.state = "retiring";
    if (!child.stdin.destroyed) {
      try { child.stdin.end("retire\n", "ascii"); }
      catch { child.stdin.destroy(); }
    }
    // Only this spawned helper. Unexpected termination leaves the kernel lock
    // released but the host marker intact, and is never a reaping proof.
    stopTimer = setTimeout(() => {
      if (pidEnded) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => { if (!pidEnded) child.kill("SIGKILL"); }, 2_000);
      killTimer.unref();
    }, RETIRE_TIMEOUT);
    stopTimer.unref();
  }
  function close() {
    retire();
    return reaped.promise;
  }
  function currentNativeLease(): Vm2SnapNativeLease | null {
    return native && current.state === "observed" && active() && physicalLease !== undefined &&
      Date.now() < physicalLease.leaseExpiresAtMs ? physicalLease : null;
  }
  /** Only called by an authenticated native Edge lease ACK. Return true
   * after the same exact child confirms it; never continue on a queued write. */
  async function acceptNativeLease(value: Vm2SnapNativeLease, signal: AbortSignal): Promise<boolean> {
    if (!native || current.state !== "observed" || !active() || signal.aborted || pendingLease ||
        !Number.isSafeInteger(value.leaseRevision) || value.leaseRevision !== (physicalLease?.leaseRevision ?? 0) + 1 ||
        !Number.isSafeInteger(value.leaseExpiresAtMs) || value.leaseExpiresAtMs <= (physicalLease?.leaseExpiresAtMs ?? 0)) return false;
    const now = Date.now();
    const remaining = value.leaseExpiresAtMs - now;
    if (!(remaining > 0 && remaining <= 60_000) ||
        (physicalLease && now >= physicalLease.leaseExpiresAtMs) || child.stdin.destroyed || !child.stdin.writable) return false;
    const done = Promise.withResolvers<boolean>();
    const exact = Object.freeze({ leaseRevision: value.leaseRevision, leaseExpiresAtMs: value.leaseExpiresAtMs });
    const until = Math.min(now + 2_000, exact.leaseExpiresAtMs, physicalLease?.leaseExpiresAtMs ?? Number.POSITIVE_INFINITY);
    const fail = () => { holder.settle(false); retire(); };
    let timer: NodeJS.Timeout;
    const holder = Object.freeze({ value: exact, settle(accepted: boolean) {
      if (pendingLease !== holder) return;
      pendingLease = undefined;
      clearTimeout(timer);
      signal.removeEventListener("abort", fail);
      const valid = accepted && !signal.aborted && active() && Date.now() < until;
      if (valid) physicalLease = exact;
      done.resolve(valid);
      if (accepted && !valid) retire();
    } });
    pendingLease = holder;
    timer = setTimeout(fail, Math.max(0, until - Date.now()));
    timer.unref();
    signal.addEventListener("abort", fail, { once: true });
    try {
      if (signal.aborted || Date.now() >= until ||
          !child.stdin.write(`renew ${exact.leaseRevision} ${exact.leaseExpiresAtMs}\n`, "ascii", error => { if (error) fail(); })) fail();
    } catch { fail(); }
    return await done.promise;
  }
  function receive(record: Receipt) {
    if (record.state === "renewed" && native && current.state === "observed" && pendingLease && active() &&
        record.leaseRevision === pendingLease.value.leaseRevision &&
        record.leaseExpiresAtMs === pendingLease.value.leaseExpiresAtMs) {
      pendingLease.settle(true);
      return;
    }
    if (current.state === "starting" && record.state === "leased") {
      current.state = "leased";
      clearTimeout(started);
      leaseReady.resolve(record);
      return;
    }
    if (current.state === "observing" && record.state === "observed") {
      current.state = "observed";
      observed.resolve(true);
      return;
    }
    if (current.state === "retiring" && record.state === "observed") return;
    if (current.state === "retiring" && record.state === "reaped") {
      current.state = "reaped";
      proof = true;
      return;
    }
    proof = false;
    retire();
  }
  child.stdout.on("data", (bytes: Buffer) => {
    if (bytes.length > 2 * MAX_RECORD || pending.length + bytes.length > 2 * MAX_RECORD) { proof = false; retire(); return; }
    pending = Buffer.concat([pending, bytes]);
    for (let at = pending.indexOf(10); at >= 0; at = pending.indexOf(10)) {
      const source = pending.subarray(0, at).toString("utf8");
      pending = pending.subarray(at + 1);
      const record = readVm2SnapSupervisorRecord(source);
      if (!record) { proof = false; retire(); return; }
      receive(record);
    }
    if (pending.length > MAX_RECORD) { proof = false; retire(); }
  });
  child.stdout.once("error", retire);
  child.stdin.once("error", retire);
  child.once("error", retire);
  child.once("exit", () => { pidEnded = true; ended.abort(); });
  child.once("close", code => {
    pidEnded = true;
    current.state = "closed";
    clearTimeout(started);
    clearTimeout(stopTimer);
    clearTimeout(killTimer);
    lifetime.removeEventListener("abort", retire);
    ended.abort();
    pendingLease?.settle(false);
    physicalLease = undefined;
    leaseReady.resolve(null);
    observed.resolve(false);
    reaped.resolve(code === 0 && proof && pending.length === 0);
  });
  lifetime.addEventListener("abort", retire, { once: true });
  if (lifetime.aborted) retire();
  if (current.state === "starting") {
    try { child.stdin.write(ownerScope + "\n", "ascii", error => { if (error) retire(); }); }
    catch { retire(); }
  }
  const lease = await leaseReady.promise;
  if (!lease || !active()) { await close(); return null; }

  const pinned = Object.freeze({ snapId: lease.snapId, revision: lease.revision, version: lease.version });
  const installed = Object.freeze({ ...pinned, name: "chromium", publisher: "canonical", confinement: "strict", active: true });
  const provider = createVm2SnapChromiumProvider({
    pin: pinned, provisioned, binding: { ownerScope, slotId },
    lifetime: ended.signal,
    holdsProfileLock: active,
    async readInstalled(signal) { return !signal.aborted && active() ? installed : null; },
    async observeLaunched(context, signal) {
      if (current.state !== "leased" || !active() || signal.aborted) return null;
      current.state = "observing";
      try {
        child.stdin.write("observe\n", "ascii", error => { if (error) retire(); });
        const yes = await duringVm2SnapStartup(signal, () => observed.promise);
        // The supervisor found the unique browser in this Worker's dedicated
        // profile and rechecked Snap metadata. The Driver independently checks
        // the sandbox diagnostic in its exact Playwright context.
        return yes && active() && !signal.aborted && context.browser()?.isConnected() !== false
          ? { ...installed, sandboxed: true, userDataDirectory } : null;
      } catch { retire(); return null; }
    },
    requestReap: retire,
  });
  return Object.freeze({ provider, privateDirectory, userDataDirectory, releaseRoot: entry.releaseRoot,
    ended: ended.signal, close, acceptNativeLease, currentNativeLease });
}
