import { spawnSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const ROOT = "/run/mcp-v3-oracle-smoke-candidate";
const NODE = "/usr/local/bin/node";
const WORKER = "/usr/local/libexec/mcp-v3-oracle-candidate-smoke-worker.mjs";
const PARENT = "services/oracle-release-orchestrator/dist";
const TARGETS = Object.freeze(["server.js", "oracle-channel-connector-server.js"]);
const SAFE_ENV = new Set(["INVOCATION_ID", "PATH", "HOME", "USER", "LOGNAME", "SHELL",
  "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "SYSTEMD_EXEC_PID"]);
const CHILD_ENV = Object.freeze({ PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" });
const SCRIPT = "await import(process.argv[1]);";
const STATUS = Object.freeze(["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]);
const MAX_PROC_BYTES = 256 * 1024;

function goodKernelStatus(text, uid) {
  if (typeof text !== "string" || Buffer.byteLength(text) > MAX_PROC_BYTES) return false;
  const table = new Map();
  const fields = new Set(["Uid", "NoNewPrivs", "Seccomp", "Seccomp_filters", ...STATUS]);
  for (const line of text.split("\n")) {
    const p = line.indexOf(":");
    const key = line.slice(0, p);
    if (!fields.has(key)) continue;
    if (table.has(key)) return false;
    table.set(key, line.slice(p + 1).trim());
  }
  const ids = table.get("Uid")?.split(/\s+/u);
  return ids?.length === 4 && ids.every((x) => x === String(uid))
    && STATUS.every((key) => /^0{16}$/u.test(table.get(key) ?? ""))
    && table.get("NoNewPrivs") === "1" && table.get("Seccomp") === "2"
    && /^[1-9][0-9]*$/u.test(table.get("Seccomp_filters") ?? "");
}

function hasReadOnlyCandidateMount(text) {
  if (typeof text !== "string" || Buffer.byteLength(text) > MAX_PROC_BYTES) return false;
  const table = text.split("\n").map((line) => {
    const [row, tail] = line.split(" - ");
    return { fields: row.split(" "), type: tail?.split(" ")[0] };
  });
  const found = (path) => table.filter(({ fields }) => fields[4] === path);
  const shadow = found("/run");
  const candidate = found(ROOT);
  return shadow.length === 1 && shadow[0].type === "tmpfs" &&
    shadow[0].fields[5]?.split(",").includes("ro") === true &&
    candidate.length === 1 && candidate[0].fields[5]?.split(",").includes("ro") === true &&
    candidate[0].fields[1] === shadow[0].fields[0];
}

function trustedFile(info, directory) {
  return info?.uid === 0 && info.gid === 0 && (info.mode & 0o7022) === 0
    && !info.isSymbolicLink()
    && (directory ? info.isDirectory() : info.isFile() && info.nlink === 1);
}

const PSI_ENV = new Set(["MEMORY_PRESSURE_WATCH", "MEMORY_PRESSURE_WRITE"]);
const LOCALE_ENV = new Set(["LANGUAGE", "LC_ADDRESS", "LC_COLLATE", "LC_IDENTIFICATION",
  "LC_MEASUREMENT", "LC_MESSAGES", "LC_MONETARY", "LC_NAME", "LC_NUMERIC",
  "LC_PAPER", "LC_TELEPHONE", "LC_TIME"]);

// Documented systemd exec metadata and its internal NSS flag. The map is
// diagnostic only. Unknown environment names never reach an output.
const SYSTEMD_DIAGNOSTIC = new Map([
  ["SYSTEMD_NSS_DYNAMIC_BYPASS", 57],
  ["JOURNAL_STREAM", 58], ["LOG_NAMESPACE", 58],
  ["MANAGERPID", 59], ["MAINPID", 59], ["FDSTORE", 59],
  ["XDG_RUNTIME_DIR", 60], ["XDG_SESSION_ID", 60], ["XDG_SESSION_TYPE", 60],
  ["RUNTIME_DIRECTORY", 61], ["STATE_DIRECTORY", 61], ["CACHE_DIRECTORY", 61],
  ["LOGS_DIRECTORY", 61], ["CONFIGURATION_DIRECTORY", 61],
  ["WATCHDOG_PID", 62], ["WATCHDOG_USEC", 62], ["CREDENTIALS_DIRECTORY", 62],
]);

// Fixed refusal categories for the disposable runner. Do not accept any of
// these variables or emit their names, values, counts or ordering.
function unexpectedEnvironmentStatus(outside) {
  if (!outside) return 41;
  if (outside.every((name) => PSI_ENV.has(name))) return 42;
  const categories = new Set(outside.flatMap((name) => {
    const category = SYSTEMD_DIAGNOSTIC.get(name);
    return category === undefined ? [] : [category];
  }));
  if (categories.size > 0) {
    const category = categories.size === 1 ? categories.values().next().value : 63;
    const mixed = outside.some((name) => !SYSTEMD_DIAGNOSTIC.has(name) && !PSI_ENV.has(name));
    return category + (mixed ? 64 : 0);
  }
  if (!outside.some((name) => LOCALE_ENV.has(name))) return 41;
  const pressure = outside.some((name) => PSI_ENV.has(name));
  const other = outside.some((name) => !LOCALE_ENV.has(name) && !PSI_ENV.has(name));
  return 53 + Number(pressure) + 2 * Number(other);
}

class SmokeRefusal extends Error {
  constructor(exitStatus, message) {
    super(message);
    this.exitStatus = exitStatus;
  }
}

// Internal diagnostic/test seam. A passing observation is not a receipt or an
// authorization. CI/archive contents cannot supply any adapter in the CLI.
export async function runOracleCandidateSmoke(runtime) {
  const r = runtime;
  let exitStatus = 52;
  let message = "Isolated worker failed.";
  try {
    const bootstrap = "Isolated smoke bootstrap refused.";
    if (r?.platform !== "linux" || r?.nodePath !== NODE ||
        typeof r?.nodeVersion !== "string" || !/^\d+\.\d+\.\d+$/u.test(r.nodeVersion) ||
        Number(r.nodeVersion.split(".")[0]) < 26 ||
        !Number.isSafeInteger(r.uid) || r.uid < 1 || r.uid !== r.euid ||
        r.argvCount !== 2 || !Array.isArray(r.execArgv) || r.execArgv.length !== 0) {
      exitStatus = 40; message = bootstrap; throw new Error();
    }
    const names = r.environmentNames;
    const outside = Array.isArray(names) ? names.filter((v) => !SAFE_ENV.has(v)) : null;
    const validInvocation = typeof r.invocationId === "string" && /^[a-f0-9]{32}$/u.test(r.invocationId);
    if (!outside || outside.length !== 0 || !validInvocation) {
      exitStatus = !validInvocation ? 40 : unexpectedEnvironmentStatus(outside);
      message = bootstrap; throw new Error();
    }
    exitStatus = 43; message = "Missing non-root kernel containment evidence.";
    if (!goodKernelStatus(await r.readFlag("/proc/self/status"), r.uid)) throw new Error();
    exitStatus = 44; message = "Missing read-only candidate mount evidence.";
    if (!hasReadOnlyCandidateMount(await r.readFlag("/proc/self/mountinfo"))) throw new Error();
    // These runtime observations are supplemental. They do not attest the
    // content of a systemd unit, its syscall policy, or the mount's producer.
    exitStatus = 45; message = "Unsafe candidate directory.";
    let cursor = ROOT;
    for (const part of ["", ...PARENT.split("/")]) {
      if (part !== "") cursor += "/" + part;
      if (!trustedFile(await r.lstat(cursor), true)) throw new Error();
    }
    const files = TARGETS.map((entry) => cursor + "/" + entry);
    exitStatus = 46; message = "Unsafe candidate entrypoint.";
    for (const [index, file] of files.entries()) {
      let info;
      try {
        info = await r.lstat(file);
      } catch (error) {
        if (index === 1 && error?.code === "ENOENT") exitStatus = 47;
        throw new Error();
      }
      if (!trustedFile(info, false)) throw new Error();
    }
    const run = (args, timeout) => {
      const result = r.spawn(NODE, args, {
        cwd: ROOT, env: { ...CHILD_ENV }, stdio: "ignore", shell: false, timeout,
        killSignal: "SIGKILL",
      });
      if (result?.error || result?.signal || result?.status !== 0) throw new Error();
    };
    message = "Isolated candidate import smoke failed.";
    for (const [index, file] of files.entries()) {
      exitStatus = 48 + 2 * index;
      run(["--no-addons", "--check", file], 5000);
      exitStatus += 1;
      run(["--no-addons", "--input-type=module", "--eval", SCRIPT, pathToFileURL(file).href], 10000);
    }
    // Exit zero is a liveness signal only; the imported code is not a trusted
    // observer and can exit early. No file/FD/stdout is used to prove authorization.
    return Object.freeze({ status: "smoke_completed", permitsMaintenance: false });
  } catch {
    throw new SmokeRefusal(exitStatus, message);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await runOracleCandidateSmoke({
    platform: process.platform, nodeVersion: process.versions.node, nodePath: process.execPath,
    uid: process.getuid?.(), euid: process.geteuid?.(), argvCount: process.argv.length,
    execArgv: process.execArgv, environmentNames: Object.keys(process.env),
    invocationId: process.env.INVOCATION_ID,
    readFlag: (name) => readFile(name, "utf8"), lstat, spawn: spawnSync,
  }).then(() => 0, (failure) => failure instanceof SmokeRefusal ? failure.exitStatus : 52);
}
