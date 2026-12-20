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

// Internal diagnostic/test seam. A passing observation is not a receipt or an
// authorization. CI/archive contents cannot supply any adapter in the CLI.
export async function runOracleCandidateSmoke(runtime) {
  const r = runtime;
  if (r?.platform !== "linux" || r?.nodePath !== NODE ||
      typeof r?.nodeVersion !== "string" || !/^\d+\.\d+\.\d+$/u.test(r.nodeVersion) ||
      Number(r.nodeVersion.split(".")[0]) < 26 ||
      !Number.isSafeInteger(r.uid) || r.uid < 1 || r.uid !== r.euid ||
      r.argvCount !== 2 || !Array.isArray(r.execArgv) || r.execArgv.length !== 0 ||
      !Array.isArray(r.environmentNames) || !r.environmentNames.every((v) => SAFE_ENV.has(v)) ||
      typeof r.invocationId !== "string" || !/^[a-f0-9]{32}$/u.test(r.invocationId)) {
    throw new Error("Isolated smoke bootstrap refused.");
  }
  if (!goodKernelStatus(await r.readFlag("/proc/self/status"), r.uid)) {
    throw new Error("Missing non-root kernel containment evidence.");
  }
  if (!hasReadOnlyCandidateMount(await r.readFlag("/proc/self/mountinfo"))) {
    throw new Error("Missing read-only candidate mount evidence.");
  }
  // These runtime observations are supplemental. They do not attest the
  // content of a systemd unit, its syscall policy, or the mount's producer.
  let cursor = ROOT;
  for (const part of ["", ...PARENT.split("/")]) {
    if (part !== "") cursor += "/" + part;
    if (!trustedFile(await r.lstat(cursor), true)) {
      throw new Error("Unsafe candidate directory.");
    }
  }
  const files = TARGETS.map((entry) => cursor + "/" + entry);
  for (const file of files) {
    if (!trustedFile(await r.lstat(file), false)) {
      throw new Error("Unsafe candidate entrypoint.");
    }
  }
  const run = (args, timeout) => {
    const result = r.spawn(NODE, args, {
      cwd: ROOT, env: { ...CHILD_ENV }, stdio: "ignore", shell: false, timeout,
      killSignal: "SIGKILL",
    });
    if (result?.error || result?.signal || result?.status !== 0) {
      throw new Error("Isolated candidate import smoke failed.");
    }
  };
  for (const file of files) {
    run(["--no-addons", "--check", file], 5000);
    run(["--no-addons", "--input-type=module", "--eval", SCRIPT, pathToFileURL(file).href], 10000);
  }
  // Exit zero is a liveness signal only; the imported code is not a trusted
  // observer and can exit early. No file/FD/stdout is used to prove authorization.
  return Object.freeze({ status: "smoke_completed", permitsMaintenance: false });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const ok = await runOracleCandidateSmoke({
    platform: process.platform, nodeVersion: process.versions.node, nodePath: process.execPath,
    uid: process.getuid?.(), euid: process.geteuid?.(), argvCount: process.argv.length,
    execArgv: process.execArgv, environmentNames: Object.keys(process.env),
    invocationId: process.env.INVOCATION_ID,
    readFlag: (name) => readFile(name, "utf8"), lstat, spawn: spawnSync,
  }).then(() => true, () => false);
  if (!ok) process.exitCode = 1;
}
