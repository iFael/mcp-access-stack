import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { remoteHostEnrollmentInputSchema, type RemoteHostEnrollmentInput, type RemoteHostEnrollmentResult } from "@vs-code-gpt/shared";

const HOSTS = { primary: "168.75.104.15", auxiliary: "163.176.102.65" } as const;
type Target = keyof typeof HOSTS;
type Phase = "inspect" | "prepare" | "activate";
type HostStatus = NonNullable<RemoteHostEnrollmentResult["primary"]>;
type Receipt = { status: HostStatus; publicKey?: string; peerKeySha256?: string };
const CAPSULE = "tooling/remote-host-enrollment.py";
const PINS = {
  [CAPSULE]: "bbc42f309eeb5c52f3470f6b279af73f3da3d67f0ca3cc4b3d0984a9836da080",
  "deploy/linux/Install-McpV3RemoteHostAdmin.sh": "e004a088a6f421c2bf6983ec880769316b8d3749ca74ccc74d756c4d80cfdfaf",
  "deploy/linux/mcp-v3-remote-host-admin.socket": "c537ee9f04842da4f8d9fbda4d49bc9c958416d53f7e47107eb7cab1ec4cafb3",
  "deploy/linux/mcp-v3-remote-host-admin@.service": "7f43c149fac703d4a09e2c309d25d238cf15c40818550e3cb0b16cb4b08c2723",
  "deploy/linux/mcp-v3-remote-host-admin-shell": "535e93bb4b1c00209f86967e5e1358cb62eed15a239ed9cdc4ec784f03d330b4",
  "deploy/linux/mcp-v3-remote-host-admin.sudoers": "4b90929c2492618a0c5784d357fd7e626f4f67e7dbb17df48f488d7e44994708",
  "tooling/remote-host-admin.py": "b25f1637042f9b3ed93ea87ff1c1e6c94bf682f5f5731ed35396c0684916703d",
} as const;
const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const quote = (value: string) => "'" + value.replace(/'/gu, "'\\''") + "'";
function validKey(value: unknown): value is string {
  if (typeof value !== "string" || !/^ssh-ed25519 [A-Za-z0-9+/=]{68}$/u.test(value)) return false;
  const bytes = Buffer.from(value.slice(12), "base64");
  return bytes.length === 51 && bytes.subarray(0, 19).equals(Buffer.from("0000000b7373682d6564323535313900000020", "hex"));
}
function parseReceipt(raw: string, target: Target, operationId: string): Receipt {
  const value = JSON.parse(raw);
  if (!value || value.target !== target || value.operationId !== operationId) throw new Error("receipt_binding");
  const status: HostStatus = value.status;
  if (status === "prepared" || status === "active") {
    const expected = status === "active" ? 5 : 4;
    if (Object.keys(value).length !== expected || !validKey(value.publicKey) ||
        (status === "active" && !/^[0-9a-f]{64}$/u.test(value.peerKeySha256))) throw new Error("receipt_key");
    return { status, publicKey: value.publicKey, ...(status === "active" ? { peerKeySha256: value.peerKeySha256 } : {}) };
  }
  if (!["not_found", "blocked", "busy", "operation_conflict", "outcome_unknown"].includes(status) ||
      Object.keys(value).length !== 3) throw new Error("receipt_status");
  return { status };
}
async function regular(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("untrusted_file");
}
async function run(executable: string, args: string[], payload: string, signal?: AbortSignal): Promise<{ code: number | null; stdout: string }> {
  if (signal?.aborted) throw new Error("cancelled");
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { shell: false, windowsHide: false, stdio: ["pipe", "pipe", "ignore"], signal });
    let output = Buffer.alloc(0);
    let failed = false;
    const timer = setTimeout(() => { failed = true; child.kill(); }, 45000);
    child.stdout.on("data", (data: Buffer) => {
      if (output.length + data.length > 4096) { failed = true; child.kill(); return; }
      output = Buffer.concat([output, data]);
    });
    child.stdin.on("error", () => { failed = true; child.kill(); });
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("close", code => {
      clearTimeout(timer);
      if (failed) reject(new Error("unknown_outcome"));
      else resolve({ code, stdout: output.toString("utf8") });
    });
    child.stdin.end(payload);
  });
}

interface EnrollmentContext {
  approval(): Promise<string | undefined>;
  reserve(name: string, operationId: string): Promise<boolean>;
  approve(operationId: string, signal?: AbortSignal): Promise<boolean>;
  request(target: Target, phase: Phase, operationId: string, peerKey?: string, signal?: AbortSignal): Promise<Receipt>;
}

async function prepareContext(): Promise<EnrollmentContext> {
  const root = process.env.MCP_V3_RELEASE_ROOT;
  const state = process.env.MCP_V3_STATE_ROOT;
  const windows = process.env.WINDIR;
  if (!root || !state || !windows || ![root, state, windows].every(isAbsolute)) throw new Error("companion_required");
  const info = await lstat(state);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("untrusted_state");
  const ssh = join(windows, "System32", "OpenSSH", "ssh.exe");
  const broker = join(root, "compat", "McpCredentialBroker.exe");
  const identity = join(homedir(), ".ssh", "mcp-oracle-ed25519");
  const knownHosts = join(homedir(), ".ssh", "known_hosts");
  for (const file of [ssh, broker, identity, knownHosts]) await regular(file);
  const artifacts: Record<string, string> = {};
  let capsule = "";
  for (const [relative, pin] of Object.entries(PINS)) {
    const file = join(root, relative);
    await regular(file);
    const data = await readFile(file);
    if (digest(data) !== pin) throw new Error("artifact_mismatch");
    if (relative === CAPSULE) capsule = data.toString("utf8");
    else artifacts[relative] = data.toString("base64");
  }
  const command = "sudo -n /usr/bin/python3 -I -B -c " + quote(capsule);
  const configPath = knownHosts.replace(/\\/gu, "/");
  if (/["\r\n]/u.test(configPath)) throw new Error("invalid_config_path");
  const marker = (name: string) => join(state, "remote-host-enrollment-" + name + ".json");
  async function reserve(name: string, operationId: string): Promise<boolean> {
    let handle;
    try { handle = await open(marker(name), "wx", 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
    try { await handle.writeFile(JSON.stringify({ operationId })); await handle.sync(); }
    finally { await handle.close(); }
    return true;
  }
  return {
    async approval() {
      try { await regular(marker("approval")); return JSON.parse(await readFile(marker("approval"), "utf8")).operationId; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    },
    reserve,
    async approve(operationId, signal) {
      if (!await reserve("consent-request", operationId)) return false;
      const result = await run(broker, ["--mode", "approve-host-enrollment", "--operation-id", operationId], "", signal);
      return result.code === 0 && await reserve("approval", operationId);
    },
    async request(target, phase, operationId, peerKey, signal) {
      const payload = JSON.stringify({ target, phase, operationId, ...(phase !== "inspect" ? { artifacts } : {}),
        ...(phase === "activate" ? { peerKey } : {}) });
      if (Buffer.byteLength(payload) > 131072) throw new Error("payload_limit");
      const result = await run(ssh, ["-F", "NUL", "-T", "-o", "StrictHostKeyChecking=yes",
        "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
        "-o", "GlobalKnownHostsFile=NUL", "-o", 'UserKnownHostsFile="' + configPath + '"',
        "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "ProxyCommand=none",
        "-o", "ConnectTimeout=8", "-i", identity, "--", "ubuntu@" + HOSTS[target], command], payload, signal);
      if (result.code !== 0) throw new Error("remote_outcome_unknown");
      return parseReceipt(result.stdout, target, operationId);
    },
  };
}

/** Independent owner-only enrollment; no caller-supplied commands, keys, hosts or paths. */
export class RemoteHostEnrollmentService {
  constructor(private readonly deps: { platform?: NodeJS.Platform; context?: () => Promise<EnrollmentContext> } = {}) {}

  async execute(raw: RemoteHostEnrollmentInput, signal?: AbortSignal): Promise<RemoteHostEnrollmentResult> {
    const input = remoteHostEnrollmentInputSchema.parse(raw);
    const { action, ...binding } = input;
    const result = (status: RemoteHostEnrollmentResult["status"], states?: Partial<Record<Target, HostStatus>>): RemoteHostEnrollmentResult =>
      ({ ...binding, status, ...states });
    if ((this.deps.platform ?? process.platform) !== "win32" || signal?.aborted) return result("unavailable");
    try {
      const ctx = await (this.deps.context ?? prepareContext)();
      const approved = await ctx.approval();
      if (approved && approved !== input.operationId) return result("operation_conflict");
      if (action === "inspect") return result(approved ? "authorized" : "consent_required");
      if (!approved) {
        if (action !== "authorize") return result("consent_required");
        return result(await ctx.approve(input.operationId, signal) ? "authorized" : "blocked");
      }
      if (action === "authorize") return result("authorized");
      const observe = (target: Target) => ctx.request(target, "inspect", input.operationId, undefined, signal);
      if (action === "status") {
        const primary = await observe("primary"), auxiliary = await observe("auxiliary");
        const states = { primary: primary.status, auxiliary: auxiliary.status };
        if (primary.status === "active" && auxiliary.status === "active") {
          return result(primary.peerKeySha256 === digest(auxiliary.publicKey!) &&
            auxiliary.peerKeySha256 === digest(primary.publicKey!) ? "active" : "operation_conflict", states);
        }
        if (primary.status === "prepared" && auxiliary.status === "prepared") return result("prepared", states);
        for (const status of ["outcome_unknown", "operation_conflict", "busy", "blocked"] as const)
          if (primary.status === status || auxiliary.status === status) return result(status, states);
        return result("authorized", states);
      }
      const target: Target = action.endsWith("_primary") ? "primary" : "auxiliary";
      const phase: Phase = action.startsWith("prepare_") ? "prepare" : "activate";
      const current = await observe(target);
      const peer: Target = target === "primary" ? "auxiliary" : "primary";
      if (phase === "prepare" && current.status !== "not_found") return result(current.status, { [target]: current.status });
      let peerKey: string | undefined;
      if (phase === "activate") {
        const other = await observe(peer);
        if (!other.publicKey || !current.publicKey || !["prepared", "active"].includes(other.status) ||
            (target === "primary" && other.status !== "active")) return result("blocked", { [target]: current.status, [peer]: other.status });
        peerKey = other.publicKey;
        if (current.status === "active") return result(current.peerKeySha256 === digest(peerKey) ? "active" : "operation_conflict", { [target]: current.status });
        if (current.status !== "prepared") return result(current.status, { [target]: current.status });
      }
      // A durable local dispatch marker also covers loss before the root receipt exists.
      if (!await ctx.reserve(action, input.operationId)) return result("outcome_unknown", { [target]: current.status });
      const receipt = await ctx.request(target, phase, input.operationId, peerKey, signal);
      if (phase === "activate" && receipt.status === "active" && receipt.peerKeySha256 !== digest(peerKey!))
        return result("operation_conflict", { [target]: receipt.status });
      return result(receipt.status, { [target]: receipt.status });
    } catch {
      return result(action === "inspect" ? "unavailable" : "outcome_unknown");
    }
  }
}
