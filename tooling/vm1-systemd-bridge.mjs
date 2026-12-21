import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const FIXTURE_UNIT = "mcp-v3-oracle-candidate-smoke.service";
export const FIXTURE_UNIT_PATH = "/run/systemd/system/" + FIXTURE_UNIT;
export const FIXTURE_WORKER_PATH = "/usr/local/libexec/mcp-v3-oracle-candidate-smoke-worker.mjs";
const props = ["Id","LoadState","FragmentPath","DropInPaths","NeedDaemonReload",
  "Type","RemainAfterExit","ActiveState","SubState","MainPID","Job","Result",
  "ExecMainCode","ExecMainStatus","InvocationID"];
const keys = new Set(props);
const refuse = () => { throw new Error("Disposable systemd smoke readback was not verified."); };

function decimal(value, emptyIsZero = false) {
  if (emptyIsZero && value === "") return 0;
  if (!/^(?:0|[1-9][0-9]{0,9})$/u.test(value ?? "")) return refuse();
  return Number(value);
}

export function parseDisposableSystemdState(raw) {
  if (typeof raw !== "string" || Buffer.byteLength(raw) > 8192 || !raw.endsWith("\n")) return refuse();
  const rows = new Map();
  for (const line of raw.slice(0, -1).split("\n")) {
    const at = line.indexOf("=");
    const key = line.slice(0, at);
    if (at < 1 || !keys.has(key) || rows.has(key)) return refuse();
    rows.set(key, line.slice(at + 1));
  }
  if (rows.size !== keys.size || rows.get("Id") !== FIXTURE_UNIT ||
      rows.get("FragmentPath") !== FIXTURE_UNIT_PATH) return refuse();
  for (const f of ["NeedDaemonReload","RemainAfterExit"]) {
    if (!["yes","no"].includes(rows.get(f))) return refuse();
  }
  const invocationId = rows.get("InvocationID");
  if (invocationId !== "" && !/^[a-f0-9]{32}$/u.test(invocationId)) return refuse();
  return Object.freeze({
    loaded:rows.get("LoadState")==="loaded", noDropIns:rows.get("DropInPaths")==="",
    needsReload:rows.get("NeedDaemonReload")==="yes",
    serviceType:rows.get("Type"), remainAfterExit:rows.get("RemainAfterExit")==="yes",
    activeState:rows.get("ActiveState"),subState:rows.get("SubState"),
    mainPid:decimal(rows.get("MainPID")),jobId:decimal(rows.get("Job"),true),
    result:rows.get("Result"),execMainCode:decimal(rows.get("ExecMainCode")),
    execMainStatus:decimal(rows.get("ExecMainStatus")),invocationId,
  });
}

export function disposableRunnerContext(env, pidOneComm) {
  return env?.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted" &&
    env.GITHUB_EVENT_NAME === "pull_request" && env.RUNNER_OS === "Linux" &&
    env.GITHUB_REPOSITORY === "iFael/mcp-access-stack" && env.GITHUB_BASE_REF === "main" &&
    pidOneComm === "systemd\n";
}

async function hashPinnedRegularFile(path) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat();
    if (!before.isFile() || before.nlink!==1 || before.uid!==0 || before.gid!==0 ||
        (before.mode & 0o7022)!==0 || before.size<1 || before.size>32768) return refuse();
    const bytes = Buffer.alloc(before.size + 1);
    const { bytesRead } = await fd.read(bytes,0,bytes.length,0);
    const after = await fd.stat();
    if (bytesRead!==before.size || after.size!==before.size || after.ctimeMs!==before.ctimeMs ||
        after.mtimeMs!==before.mtimeMs || after.mode!==before.mode || after.nlink!==before.nlink ||
        after.uid!==before.uid || after.gid!==before.gid) return refuse();
    return createHash("sha256").update(bytes.subarray(0,bytesRead)).digest("hex");
  } finally { await fd.close(); }
}

export async function connectDisposableSystemd({qualificationRoot=false}={}) {
  const elevated=process.geteuid?.()===0;
  if (process.platform !== "linux" || elevated!==qualificationRoot ||
      !disposableRunnerContext(process.env, await readFile("/proc/1/comm","utf8"))) return refuse();
  async function run(args, timeout) {
    try {
      const {stdout} = await exec(elevated?"/usr/bin/systemctl":"/usr/bin/sudo",
        elevated?args:["-n","--","/usr/bin/systemctl",...args], {
        encoding:"utf8", timeout, maxBuffer:8192, cwd:"/",
        env:{PATH:"/usr/bin:/bin",LANG:"C",LC_ALL:"C"},
      });
      return stdout;
    } catch { return refuse(); }
  }
  return Object.freeze({
    async observe() {
      const state = parseDisposableSystemdState(await run(
        ["show","--all","--no-pager","--property="+props.join(","),"--",FIXTURE_UNIT],5000));
      const [unitSha256,workerSha256] = await Promise.all([
        hashPinnedRegularFile(FIXTURE_UNIT_PATH),hashPinnedRegularFile(FIXTURE_WORKER_PATH),
      ]);
      return Object.freeze({...state,unitSha256,workerSha256});
    },
    async startAndWait() { await run(["start","--",FIXTURE_UNIT],40000); },
    async stopAndWait() { await run(["stop","--",FIXTURE_UNIT],12000); },
  });
}
