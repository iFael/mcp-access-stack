import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, open, readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pendingReceiptReportSchema, runtimeMaintenancePlanSchema, receiptRehearsalApprovalScopeSchema, remoteHostEnrollmentInputSchema, remoteHostEnrollmentResultSchema, type RemoteHostEnrollmentInput, type RemoteHostEnrollmentResult } from "@vs-code-gpt/shared";

const HOSTS = { primary: "168.75.104.15", auxiliary: "163.176.102.65" } as const;
type Target = keyof typeof HOSTS;
type Phase = "inspect" | "prepare" | "activate";
type HostStatus = NonNullable<RemoteHostEnrollmentResult["primary"]>;
type Receipt = { status: HostStatus; publicKey?: string; peerKeySha256?: string };
const CAPSULE = "tooling/remote-host-enrollment.py";
const SWAP_ID = "f66b469e-efcc-4c7b-831a-7c1975c711f3";
const INVENTORY_ID = "70cf105c-8bfd-45af-9384-099203f03099";
type SwapGrantStatus = "not_found" | "granted" | "blocked" | "busy" | "operation_conflict" | "outcome_unknown";
type CredentialBootstrapStatus = Exclude<SwapGrantStatus, "granted"> | "bootstrap_installed";
type NodeRepairStatus = Exclude<SwapGrantStatus, "granted"> | "repaired";
type CredentialKeyStatus = Exclude<SwapGrantStatus, "granted"> | "key_provisioned";
type CredentialKeyReceipt = { status: CredentialKeyStatus; wrappedKey?: string };
type CredentialKeyRequest = {
  phase: "inspect_credential_key" | "provision_credential_key";
  operationId: string; ownerUserId: string; wrappingKey: string;
};
const CREDENTIAL_PINS = {
    "deploy/linux/Install-McpV3CredentialQualificationBootstrap.sh": "37c392d31359668038180857b815c4847c25b006978446ddc0eb75d8901a0c39",
    "deploy/linux/mcp-v3-root-credential-qualification": "04d5b7c6c0ddeb7adfd89a730ba1d39d0af73da070a218fde575f2b87dadff3b",
    "tooling/credential-service-dispatcher.py": "d683f9d332e22044e81ce6154d34cbba4407b71d0df4634d72ec5be98caa4e4f",
    "deploy/linux/mcp-v3-credential-provision.socket": "ed96f51fa8d4d437778d36bee7973ab9c566d91c78876e0c0f2a44148e6d9f6e",
    "deploy/linux/mcp-v3-credential-provision@.service": "8a62933cfff1c56ae6ba48ab79dc4b2e58dddacd7a4323c66e746695fb37151a",
    "deploy/linux/mcp-v3-credential-qualification.service": "af3a9dc4d67ed2cbd18d246c1eb1e4d22b5022a387f6546a234969a5fd440e61",
    "services/mcp-gateway/dist/credentials/qualification-runtime.js": "0df47cd36d156afc400089204ed701c99a86a8aad04e71fd0d494d97b205a5c3",
} as const;
const PINS = {
  [CAPSULE]: "71701d6cbb30a114b96ac08ec4d71cc7bd2dfd3536529a35648345b1608210b7",
  "deploy/linux/Install-McpV3RemoteHostAdmin.sh": "bbfac67fda14d35065fae39afe8b05e3945a5a734eb6c54109b05900a3083b6b",
  "deploy/linux/mcp-v3-remote-host-admin.socket": "c537ee9f04842da4f8d9fbda4d49bc9c958416d53f7e47107eb7cab1ec4cafb3",
  "deploy/linux/mcp-v3-remote-host-admin@.service": "7f43c149fac703d4a09e2c309d25d238cf15c40818550e3cb0b16cb4b08c2723",
  "deploy/linux/mcp-v3-remote-host-admin-shell": "535e93bb4b1c00209f86967e5e1358cb62eed15a239ed9cdc4ec784f03d330b4",
  "deploy/linux/mcp-v3-remote-host-admin.sudoers": "4b90929c2492618a0c5784d357fd7e626f4f67e7dbb17df48f488d7e44994708",
  "tooling/remote-host-admin.py": "302c44ae35791dfa3ed84bbbc39df3c684682763e245ca6598ed0f9bcb9265bf",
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
async function run(executable: string, args: string[], payload: string, signal?: AbortSignal, timeoutMs = 45000, maxOutputBytes = 4096): Promise<{ code: number | null; stdout: string }> {
  if (signal?.aborted) throw new Error("cancelled");
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { shell: false, windowsHide: false, stdio: ["pipe", "pipe", "ignore"], signal });
    let output = Buffer.alloc(0);
    let failed = false;
    const timer = setTimeout(() => { failed = true; child.kill(); }, timeoutMs);
    child.stdout.on("data", (data: Buffer) => {
      if (output.length + data.length > maxOutputBytes) { failed = true; child.kill(); return; }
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

type ConsentStatus = "authorized" | "blocked" | "busy" | "operation_conflict" | "outcome_unknown";
const operationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const pendingConsent = new Set<string>();

type RehearsalBinding = ReturnType<typeof receiptRehearsalApprovalScopeSchema.parse> & {
  operationId: string;
  purpose?: "pending-receipt-reconciliation";
};
type RehearsalPhase = "inspect_receipt_rehearsal_approval" | "issue_receipt_rehearsal_approval" |
  "inspect_receipt_reconciliation_approval" | "issue_receipt_reconciliation_approval";
type RehearsalStatus = Exclude<SwapGrantStatus, "granted"> | "authorized";
type MaintenanceBinding = { operationId: string; plan: string; planSha256: string };
type MaintenancePhase = "inspect_runtime_maintenance_approval" | "issue_runtime_maintenance_approval";
type EnrollmentScope = "inventory" | "swap" | "credentials" | "node-repair" | `receipt-rehearsal-${string}` | `receipt-reconciliation-${string}` | `runtime-maintenance-${string}`;

// A durable binding is not a lock on the dialog. Publish complete markers
// atomically; an interrupted write must never create a false approval.
export function enrollmentMarkers(state: string, scope: EnrollmentScope = "inventory", planSha256?: string) {
  if (planSha256 !== undefined && !/^[a-f0-9]{64}$/u.test(planSha256)) throw new Error("invalid_plan_digest");
  const contents = (operationId: string) => JSON.stringify({ operationId, ...(planSha256 === undefined ? {} : { planSha256 }) });
  const marker = (name: string) => join(state, "remote-host-enrollment-" + (scope === "inventory" ? "" : scope + "-") + name + ".json");
  async function read(name: string, maxAgeMs?: number): Promise<string | undefined> {
    const path = marker(name);
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > (planSha256 === undefined ? 128 : 256)) throw new Error("invalid_marker");
      const age = Date.now() - info.mtimeMs;
      if (maxAgeMs !== undefined && (age < 0 || age >= maxAgeMs)) return undefined;
      const raw = await readFile(path, "utf8");
      const value = JSON.parse(raw);
      if (!value || typeof value.operationId !== "string" || !operationIdPattern.test(value.operationId) ||
          raw !== contents(value.operationId)) throw new Error("invalid_marker");
      return value.operationId;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  async function reserve(name: string, operationId: string): Promise<boolean> {
    if (!operationIdPattern.test(operationId)) throw new Error("invalid_operation");
    const destination = marker(name);
    const stage = destination + "." + randomUUID() + ".tmp";
    const handle = await open(stage, "wx", 0o600);
    try {
      try { await handle.writeFile(contents(operationId)); await handle.sync(); }
      finally { await handle.close(); }
      try { await link(stage, destination); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
    } finally { await unlink(stage); }
  }
  async function approval(maxAgeMs?: number): Promise<string | undefined> {
    const approved = await read("approval", maxAgeMs);
    if (approved && await read("consent-request") !== approved) throw new Error("unbound_approval");
    return approved;
  }
  return { read, reserve, approval };
}

export async function requestEnrollmentConsent(
  state: string, operationId: string, prompt: () => Promise<number | null>, signal?: AbortSignal, scope: EnrollmentScope = "inventory", planSha256?: string,
): Promise<ConsentStatus> {
  if (pendingConsent.has(state)) return "busy";
  pendingConsent.add(state);
  try {
    const markers = enrollmentMarkers(state, scope, planSha256);
    const approved = await markers.approval();
    if (approved) return approved === operationId ? "authorized" : "operation_conflict";
    // Preserve legacy reservations, including the interrupted first request.
    // A different ID cannot acquire or override that reservation.
    await markers.reserve("consent-request", operationId);
    if (await markers.read("consent-request") !== operationId) return "operation_conflict";
    if (signal?.aborted) return "outcome_unknown";
    const code = await prompt();
    if (code === 6) return "blocked";
    if (code === 8) return "busy";
    if (code !== 0 || signal?.aborted) return "outcome_unknown";
    await markers.reserve("approval", operationId);
    return await markers.read("approval") === operationId ? "authorized" : "operation_conflict";
  } catch {
    return "outcome_unknown";
  } finally { pendingConsent.delete(state); }
}

interface EnrollmentContext {
  inspectRuntimeMaintenance?(binding: MaintenanceBinding, signal?: AbortSignal): Promise<RehearsalStatus>;
  runtimeMaintenanceDispatched?(binding: MaintenanceBinding): Promise<boolean>;
  authorizeRuntimeMaintenance?(binding: MaintenanceBinding, signal?: AbortSignal): Promise<RehearsalStatus>;
  inspectReceiptRehearsal?(binding: RehearsalBinding, signal?: AbortSignal): Promise<RehearsalStatus>;
  readPendingReceiptReport?(binding: RehearsalBinding, signal?: AbortSignal): Promise<RemoteHostEnrollmentResult>;
  receiptRehearsalDispatched?(binding: RehearsalBinding): Promise<boolean>;
  authorizeReceiptRehearsal?(binding: RehearsalBinding, signal?: AbortSignal): Promise<RehearsalStatus | ConsentStatus>;
  approval(): Promise<string | undefined>;
  reserve(name: string, operationId: string): Promise<boolean>;
  approve(operationId: string, signal?: AbortSignal): Promise<ConsentStatus>;
  request(target: Target, phase: Phase, operationId: string, peerKey?: string, signal?: AbortSignal): Promise<Receipt>;
  swapApproval?(): Promise<string | undefined>;
  swapDispatched?(): Promise<string | undefined>;
  approveSwap?(operationId: string, signal?: AbortSignal): Promise<ConsentStatus>;
  swapRequest?(phase: "inspect_swap" | "grant_swap", signal?: AbortSignal): Promise<SwapGrantStatus>;
  credentialApproval?(): Promise<string | undefined>;
  credentialDispatched?(): Promise<string | undefined>;
  approveCredentials?(operationId: string, signal?: AbortSignal): Promise<ConsentStatus>;
  credentialRequest?(phase: "inspect_credentials" | "bootstrap_credentials", operationId: string, signal?: AbortSignal): Promise<CredentialBootstrapStatus>;
  nodeRepairApproval?(): Promise<string | undefined>;
  nodeRepairDispatched?(): Promise<string | undefined>;
  approveNodeRepair?(operationId: string, signal?: AbortSignal): Promise<ConsentStatus>;
  reserveNodeRepair?(operationId: string): Promise<boolean>;
  nodeRepairRequest?(phase: "repair_node_credentials" | "status_node_repair_credentials", operationId: string, signal?: AbortSignal): Promise<NodeRepairStatus>;
  credentialDiagnosticRequest?(operationId: string, signal?: AbortSignal): Promise<Pick<RemoteHostEnrollmentResult, "status" | "diagnostic">>;
  credentialKeyRequest?(input: CredentialKeyRequest, signal?: AbortSignal): Promise<CredentialKeyReceipt>;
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
  // Windows CreateProcess has a bounded command line. Stream the verified
  // capsule followed by its JSON request; root executes only the exact pin.
  const loader = "import hashlib,sys\n" +
    "code=sys.stdin.buffer.read(" + Buffer.byteLength(capsule) + ")\n" +
    "if hashlib.sha256(code).hexdigest()!=" + JSON.stringify(PINS[CAPSULE]) + ": sys.exit(1)\n" +
    "exec(compile(code,'mcp-remote-host-enrollment','exec'),{'__name__':'__main__'})";
  const command = "sudo -n /usr/bin/python3 -I -B -c " + quote(loader);
  const configPath = knownHosts.replace(/\\/gu, "/");
  if (/["\r\n]/u.test(configPath)) throw new Error("invalid_config_path");
  const markers = enrollmentMarkers(state);
  const swapMarkers = enrollmentMarkers(state, "swap");
  const credentialMarkers = enrollmentMarkers(state, "credentials");
  const nodeRepairMarkers = enrollmentMarkers(state, "node-repair");
  async function exchange(target: Target, payload: string, signal?: AbortSignal, timeoutMs = 45000, maxOutputBytes = 4096): Promise<string> {
    if (Buffer.byteLength(payload) > 131072) throw new Error("payload_limit");
    const result = await run(ssh, ["-F", "NUL", "-T", "-o", "StrictHostKeyChecking=yes",
      "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
      "-o", "GlobalKnownHostsFile=NUL", "-o", 'UserKnownHostsFile="' + configPath + '"',
      "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "ProxyCommand=none",
      "-o", "ConnectTimeout=8", "-i", identity, "--", "ubuntu@" + HOSTS[target], command], capsule + payload, signal, timeoutMs, maxOutputBytes);
    if (result.code !== 0) throw new Error("remote_outcome_unknown");
    return result.stdout;
  }
  const rehearsalScope = (binding: RehearsalBinding): EnrollmentScope =>
    ((binding.purpose === undefined ? "receipt-rehearsal-" : "receipt-reconciliation-") + digest(JSON.stringify(binding))) as EnrollmentScope;
  const rehearsalMarkers = (binding: RehearsalBinding) => enrollmentMarkers(state, rehearsalScope(binding));
  async function rehearsalRequest(phase: RehearsalPhase, binding: RehearsalBinding, signal?: AbortSignal): Promise<RehearsalStatus> {
    const { purpose: _purpose, ...wireBinding } = binding;
    const payload = JSON.stringify({ ...wireBinding, target: "primary", phase });
    const receipt = JSON.parse(await exchange("primary", payload, signal));
    if (!receipt || Object.keys(receipt).length !== 3 || receipt.operationId !== binding.operationId ||
        receipt.target !== "primary" ||
        !["not_found", "authorized", "blocked", "busy", "operation_conflict", "outcome_unknown"].includes(receipt.status))
      throw new Error("receipt_rehearsal_approval_binding");
    return receipt.status;
  }

  const maintenanceScope = (binding: MaintenanceBinding): EnrollmentScope => `runtime-maintenance-${binding.operationId}`;
  const maintenanceMarkers = (binding: MaintenanceBinding) => enrollmentMarkers(state, maintenanceScope(binding), binding.planSha256);
  async function maintenanceRequest(phase: MaintenancePhase, binding: MaintenanceBinding, signal?: AbortSignal): Promise<RehearsalStatus> {
    const raw = JSON.parse(await exchange("primary", JSON.stringify({ ...binding, target: "primary", phase }), signal, 90000));
    if (!raw || raw.target !== "primary" || raw.operationId !== binding.operationId ||
        !["not_found", "authorized", "blocked", "busy", "operation_conflict", "outcome_unknown"].includes(raw.status) ||
        Object.keys(raw).length !== (raw.status === "authorized" ? 4 : 3) ||
        (raw.status === "authorized" && raw.planSha256 !== binding.planSha256)) throw new Error("maintenance_approval_binding");
    return raw.status;
  }

  return {
    inspectRuntimeMaintenance: (binding, signal) => maintenanceRequest("inspect_runtime_maintenance_approval", binding, signal),
    runtimeMaintenanceDispatched: async binding => (await maintenanceMarkers(binding).read("dispatch")) === binding.operationId,
    async authorizeRuntimeMaintenance(binding, signal) {
      const consent = await requestEnrollmentConsent(state, binding.operationId, async () => {
        const result = await run(broker, ["--mode", "approve-host-runtime-maintenance", "--operation-id", binding.operationId,
          "--maintenance-plan", binding.plan, "--plan-sha256", binding.planSha256], "", signal, 120000);
        return result.code;
      }, signal, maintenanceScope(binding), binding.planSha256);
      if (consent !== "authorized") return consent;
      const markers = maintenanceMarkers(binding);
      if (signal?.aborted || await markers.approval(120000) !== binding.operationId ||
          JSON.parse(binding.plan).expiresAtUnixSeconds <= Math.floor(Date.now() / 1000)) return "blocked";
      if (!await markers.reserve("dispatch", binding.operationId)) return "outcome_unknown";
      return maintenanceRequest("issue_runtime_maintenance_approval", binding, signal);
    },
    inspectReceiptRehearsal: (binding, signal) => rehearsalRequest(binding.purpose === undefined ?
      "inspect_receipt_rehearsal_approval" : "inspect_receipt_reconciliation_approval", binding, signal),
    async readPendingReceiptReport(binding, signal) {
      const { purpose, ...wireBinding } = binding;
      if (purpose !== "pending-receipt-reconciliation") throw new Error("receipt_reconciliation_purpose");
      const payload = JSON.stringify({ ...wireBinding, target: "primary", phase: "read_pending_receipt_reconciliation" });
      const raw = JSON.parse(await exchange("primary", payload, signal, 100000, 70 * 1024));
      if (!raw || raw.target !== "primary" || raw.operationId !== binding.operationId)
        throw new Error("receipt_reconciliation_binding");
      const { target: _target, ...receipt } = raw;
      if (Object.keys(receipt).length !== (receipt.status === "inspected" || (receipt.status === "blocked" && receipt.receiptDiagnostic !== undefined) ? 3 : 2) ||
          !["inspected", "blocked", "not_found", "busy", "operation_conflict", "outcome_unknown"].includes(receipt.status))
        throw new Error("receipt_reconciliation_status");
      const result = remoteHostEnrollmentResultSchema.parse({ ...receipt, workspaceId: "mcp-access-stack-local-e3b4a051" });
      if (result.report) {
        const scope = pendingReceiptReportSchema.parse(result.report).scope;
        if (scope.ownerId !== binding.ownerId || scope.repositoryId !== binding.repositoryId ||
            scope.materializationId !== binding.materializationId) throw new Error("receipt_reconciliation_scope");
      }
      return result;
    },
    receiptRehearsalDispatched: async binding => (await rehearsalMarkers(binding).read("dispatch")) === binding.operationId,
    async authorizeReceiptRehearsal(binding, signal) {
      const consent = await requestEnrollmentConsent(state, binding.operationId, async () => {
        const mode = binding.purpose === undefined ? "approve-host-receipt-rehearsal" : "approve-host-receipt-reconciliation";
        const result = await run(broker, ["--mode", mode, "--operation-id", binding.operationId], "", signal, 120000);
        return result.code;
      }, signal, rehearsalScope(binding));
      if (consent !== "authorized") return consent;
      const markers = rehearsalMarkers(binding);
      if (signal?.aborted || await markers.approval(120000) !== binding.operationId) return "blocked";
      if (!await markers.reserve("dispatch", binding.operationId)) return "outcome_unknown";
      return rehearsalRequest(binding.purpose === undefined ? "issue_receipt_rehearsal_approval" : "issue_receipt_reconciliation_approval", binding, signal);
    },
    credentialApproval: credentialMarkers.approval,
    credentialDispatched: () => credentialMarkers.read("dispatch"),
    approveCredentials: (operationId, signal) => requestEnrollmentConsent(state, operationId, async () => {
      const result = await run(broker, ["--mode", "approve-host-credentials", "--operation-id", operationId], "", signal, 120000);
      return result.code;
    }, signal, "credentials"),
    async credentialRequest(phase, operationId, signal) {
      const credentialArtifacts: Record<string, string> = {};
      if (phase === "bootstrap_credentials") {
        for (const [relative, pin] of Object.entries(CREDENTIAL_PINS)) {
          const file = join(root, relative);
          await regular(file);
          const data = await readFile(file);
          if (digest(data) !== pin) throw new Error("credential_artifact_mismatch");
          credentialArtifacts[relative] = data.toString("base64");
        }
      }
      const value = JSON.parse(await exchange("primary", JSON.stringify({ target: "primary", phase, operationId,
        ...(phase === "bootstrap_credentials" ? { artifacts: credentialArtifacts } : {}) }), signal));
      if (!value || Object.keys(value).length !== 3 || value.operationId !== operationId || value.target !== "primary" ||
          !["not_found", "bootstrap_installed", "blocked", "busy", "operation_conflict", "outcome_unknown"].includes(value.status))
        throw new Error("credential_bootstrap_receipt");
      return value.status;
    },
    nodeRepairApproval: nodeRepairMarkers.approval,
    nodeRepairDispatched: () => nodeRepairMarkers.read("dispatch"),
    reserveNodeRepair: operationId => nodeRepairMarkers.reserve("dispatch", operationId),
    approveNodeRepair: (operationId, signal) => requestEnrollmentConsent(state, operationId, async () => {
      const result = await run(broker, ["--mode", "approve-host-node-repair", "--operation-id", operationId], "", signal, 120000);
      return result.code;
    }, signal, "node-repair"),
    async nodeRepairRequest(phase, operationId, signal) {
      const value = JSON.parse(await exchange("primary", JSON.stringify({ target: "primary", phase, operationId }), signal,
        phase === "repair_node_credentials" ? 120000 : 45000));
      if (!value || Object.keys(value).length !== 3 || value.operationId !== operationId || value.target !== "primary" ||
          !["not_found", "repaired", "blocked", "busy", "operation_conflict", "outcome_unknown"].includes(value.status))
        throw new Error("node_repair_receipt");
      return value.status;
    },
    async credentialDiagnosticRequest(operationId, signal) {
      const value = JSON.parse(await exchange("primary", JSON.stringify({ target: "primary", phase: "diagnose_credentials", operationId }), signal));
      if (!value || value.operationId !== operationId || value.target !== "primary" ||
          !["not_found", "bootstrap_installed", "blocked", "busy", "operation_conflict", "outcome_unknown"].includes(value.status) ||
          Object.keys(value).length !== (value.diagnostic === undefined ? 3 : 4) ||
          (value.status === "bootstrap_installed" ? value.diagnostic !== "host_preconditions_pass" :
            value.diagnostic !== undefined && (value.status !== "blocked" || value.diagnostic === "host_preconditions_pass")))
        throw new Error("credential_diagnostic_receipt");
      const { status, diagnostic } = remoteHostEnrollmentResultSchema.parse({
        workspaceId: "mcp-access-stack-local-e3b4a051", operationId, status: value.status, diagnostic: value.diagnostic,
      });
      return { status, ...(diagnostic === undefined ? {} : { diagnostic }) };
    },
    async credentialKeyRequest(input, signal) {
      const value = JSON.parse(await exchange("primary", JSON.stringify({ ...input, target: "primary" }), signal));
      if (!value || value.operationId !== input.operationId || value.target !== "primary" ||
          !["not_found", "key_provisioned", "blocked", "busy", "operation_conflict", "outcome_unknown"].includes(value.status) ||
          (value.status === "key_provisioned"
            ? Object.keys(value).length !== 4 || typeof value.wrappedKey !== "string" || !/^[A-Za-z0-9+/]{512}$/u.test(value.wrappedKey)
            : Object.keys(value).length !== 3)) throw new Error("credential_key_receipt");
      return { status: value.status, ...(value.status === "key_provisioned" ? { wrappedKey: value.wrappedKey } : {}) };
    },
    swapApproval: swapMarkers.approval,
    swapDispatched: () => markers.read("grant-swap"),
    approveSwap: (operationId, signal) => requestEnrollmentConsent(state, operationId, async () => {
      const result = await run(broker, ["--mode", "approve-host-swap", "--operation-id", operationId], "", signal, 120000);
      return result.code;
    }, signal, "swap"),
    async swapRequest(phase, signal) {
      const value = JSON.parse(await exchange("auxiliary", JSON.stringify({ target: "auxiliary", phase, operationId: SWAP_ID }), signal));
      if (!value || Object.keys(value).length !== 3 || value.operationId !== SWAP_ID || value.target !== "auxiliary" ||
          !["not_found", "granted", "blocked", "busy", "operation_conflict", "outcome_unknown"].includes(value.status))
        throw new Error("swap_grant_receipt");
      return value.status;
    },
    approval: markers.approval,
    reserve: markers.reserve,
    approve: (operationId, signal) => requestEnrollmentConsent(state, operationId, async () => {
      const result = await run(broker, ["--mode", "approve-host-enrollment", "--operation-id", operationId], "", signal, 120000);
      return result.code;
    }, signal),
    async request(target, phase, operationId, peerKey, signal) {
      const payload = JSON.stringify({ target, phase, operationId, ...(phase !== "inspect" ? { artifacts } : {}),
        ...(phase === "activate" ? { peerKey } : {}) });
      return parseReceipt(await exchange(target, payload, signal), target, operationId);
    },
  };
}

/** Independent owner-only enrollment; no caller-supplied commands, keys, hosts or paths. */
export class RemoteHostEnrollmentService {
  constructor(private readonly deps: { platform?: NodeJS.Platform; context?: () => Promise<EnrollmentContext> } = {}) {}

  // Internal authenticated companion channel only. Never register a tool
  // taking a signing key, and never audit this payload or return its contents.
  async provisionCredentialKey(input: CredentialKeyRequest, signal?: AbortSignal): Promise<CredentialKeyReceipt> {
    if ((this.deps.platform ?? process.platform) !== "win32" || signal?.aborted) return { status: "blocked" };
    if (!operationIdPattern.test(input.operationId) ||
        !/^usr_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(input.ownerUserId) ||
        !/^[A-Za-z0-9+/]{563}=$/u.test(input.wrappingKey) ||
        !["inspect_credential_key", "provision_credential_key"].includes(input.phase)) return { status: "blocked" };
    try {
      const ctx = await (this.deps.context ?? prepareContext)();
      if (await ctx.approval() !== INVENTORY_ID || !ctx.credentialApproval || !ctx.credentialRequest ||
          !ctx.credentialKeyRequest || await ctx.credentialApproval() !== input.operationId) return { status: "blocked" };
      if (await ctx.credentialRequest("inspect_credentials", input.operationId, signal) !== "bootstrap_installed") return { status: "blocked" };
      return await ctx.credentialKeyRequest(input, signal);
    } catch { return { status: "outcome_unknown" }; }
  }

  async execute(raw: RemoteHostEnrollmentInput, signal?: AbortSignal): Promise<RemoteHostEnrollmentResult> {
    const input = remoteHostEnrollmentInputSchema.parse(raw);
    const { action, workspaceId, operationId } = input;
    const binding = { workspaceId, operationId };
    const result = (status: RemoteHostEnrollmentResult["status"], states?: Partial<Record<Target, HostStatus>>): RemoteHostEnrollmentResult =>
      ({ ...binding, status, ...states });
    if ((this.deps.platform ?? process.platform) !== "win32" || signal?.aborted) return result("unavailable");
    try {
      // These actions are exclusively orchestrated by the authenticated
      // Edge. Local MCP execution must never obtain or generate the key.
      if (["provision_credentials", "status_credential_key", "activate_credentials"].includes(action)) return result("blocked");
      const ctx = await (this.deps.context ?? prepareContext)();
      const approved = await ctx.approval();
      if (action === "inspect_runtime_maintenance_approval" || action === "authorize_runtime_maintenance") {
        if (approved !== INVENTORY_ID || !ctx.inspectRuntimeMaintenance || !ctx.runtimeMaintenanceDispatched ||
            !ctx.authorizeRuntimeMaintenance) return result("blocked");
        const values = runtimeMaintenancePlanSchema.parse(input.maintenancePlan);
        const plan = JSON.stringify({ operationId, ...values });
        const scoped = { operationId, plan, planSha256: digest(plan) };
        const observed = await ctx.inspectRuntimeMaintenance(scoped, signal);
        const receipt = (status: RehearsalStatus): RemoteHostEnrollmentResult => ({
          ...binding, status, ...(status === "authorized" ? { planSha256: scoped.planSha256 } : {}),
        });
        if (observed !== "not_found") return receipt(observed);
        if (await ctx.runtimeMaintenanceDispatched(scoped)) return result("outcome_unknown");
        if (action === "inspect_runtime_maintenance_approval") return result("not_found");
        const now = Math.floor(Date.now() / 1000);
        if (values.expiresAtUnixSeconds <= now || values.expiresAtUnixSeconds > now + 2700) return result("blocked");
        return receipt(await ctx.authorizeRuntimeMaintenance(scoped, signal));
      }
      if (action === "inspect_receipt_rehearsal_approval" || action === "authorize_receipt_rehearsal" ||
          action === "inspect_receipt_reconciliation" || action === "authorize_receipt_reconciliation") {
        const pending = action === "inspect_receipt_reconciliation" || action === "authorize_receipt_reconciliation";
        if (approved !== INVENTORY_ID || !ctx.inspectReceiptRehearsal ||
            !ctx.receiptRehearsalDispatched || !ctx.authorizeReceiptRehearsal ||
            (pending && !ctx.readPendingReceiptReport)) return result("blocked");
        const scope: RehearsalBinding = { operationId, ...receiptRehearsalApprovalScopeSchema.parse(input),
          ...(pending ? { purpose: "pending-receipt-reconciliation" as const } : {}) };
        const observed = await ctx.inspectReceiptRehearsal(scope, signal);
        if (action === "inspect_receipt_reconciliation" && observed === "authorized")
          return await ctx.readPendingReceiptReport!(scope, signal);
        if (observed !== "not_found") return result(observed);
        if (await ctx.receiptRehearsalDispatched(scope)) return result("outcome_unknown");
        if (action === "inspect_receipt_rehearsal_approval" || action === "inspect_receipt_reconciliation") return result(observed);
        return result(await ctx.authorizeReceiptRehearsal(scope, signal));
      }
      if (action.endsWith("_credentials")) {
        if (approved !== INVENTORY_ID || !ctx.credentialApproval || !ctx.credentialDispatched ||
            !ctx.approveCredentials || !ctx.credentialRequest) return result("blocked");
        const primary = await ctx.request("primary", "inspect", INVENTORY_ID, undefined, signal);
        const auxiliary = await ctx.request("auxiliary", "inspect", INVENTORY_ID, undefined, signal);
        if (primary.status !== "active" || auxiliary.status !== "active" ||
            primary.peerKeySha256 !== digest(auxiliary.publicKey!) || auxiliary.peerKeySha256 !== digest(primary.publicKey!))
          return result("blocked");
        if (action === "authorize_node_repair_credentials" || action === "repair_node_credentials" ||
            action === "status_node_repair_credentials") {
          const credentialConsent = await ctx.credentialApproval();
          if (credentialConsent !== input.operationId) return result(credentialConsent ? "operation_conflict" : "consent_required");
          if (!ctx.nodeRepairApproval || !ctx.nodeRepairDispatched || !ctx.approveNodeRepair ||
              !ctx.reserveNodeRepair || !ctx.nodeRepairRequest) return result("unavailable");
          const consent = await ctx.nodeRepairApproval();
          if (consent && consent !== input.operationId) return result("operation_conflict");
          if (!consent) return result(action === "authorize_node_repair_credentials"
            ? await ctx.approveNodeRepair(input.operationId, signal) : "consent_required");
          const observed = await ctx.nodeRepairRequest("status_node_repair_credentials", input.operationId, signal);
          if (observed !== "not_found") return result(observed);
          const dispatched = await ctx.nodeRepairDispatched();
          if (dispatched) return result(dispatched === input.operationId ? "outcome_unknown" : "operation_conflict");
          if (action !== "repair_node_credentials") return result("authorized");
          if (signal?.aborted || !await ctx.reserveNodeRepair(input.operationId)) return result("outcome_unknown");
          return result(await ctx.nodeRepairRequest("repair_node_credentials", input.operationId, signal));
        }
        if (action === "diagnose_credentials") {
          const consent = await ctx.credentialApproval();
          if (consent !== input.operationId) return result(consent ? "operation_conflict" : "consent_required");
          if (!ctx.credentialDiagnosticRequest) return result("unavailable");
          return { workspaceId: input.workspaceId, operationId: input.operationId,
            ...await ctx.credentialDiagnosticRequest(input.operationId, signal) };
        }
        const observed = await ctx.credentialRequest("inspect_credentials", input.operationId, signal);
        if (observed !== "not_found") return result(observed);
        const dispatched = await ctx.credentialDispatched();
        if (dispatched) return result(dispatched === input.operationId ? "outcome_unknown" : "operation_conflict");
        const consent = await ctx.credentialApproval();
        if (consent && consent !== input.operationId) return result("operation_conflict");
        if (action === "inspect_credentials" || action === "status_credentials")
          return result(consent ? "authorized" : "consent_required");
        if (!consent) return result(action === "authorize_credentials" ? await ctx.approveCredentials(input.operationId, signal) : "consent_required");
        if (action === "authorize_credentials") return result("authorized");
        if (action !== "bootstrap_credentials") return result("blocked");
        if (signal?.aborted || !await ctx.reserve("credentials-dispatch", input.operationId)) return result("outcome_unknown");
        return result(await ctx.credentialRequest("bootstrap_credentials", input.operationId, signal));
      }
      if (action.endsWith("_swap")) {
        if (input.operationId !== SWAP_ID) return result("operation_conflict");
        if (approved !== INVENTORY_ID || !ctx.swapApproval || !ctx.swapDispatched || !ctx.approveSwap || !ctx.swapRequest) return result("blocked");
        const primary = await ctx.request("primary", "inspect", INVENTORY_ID, undefined, signal);
        const auxiliary = await ctx.request("auxiliary", "inspect", INVENTORY_ID, undefined, signal);
        if (primary.status !== "active" || auxiliary.status !== "active" ||
            primary.peerKeySha256 !== digest(auxiliary.publicKey!) || auxiliary.peerKeySha256 !== digest(primary.publicKey!))
          return result("blocked");
        const grant = await ctx.swapRequest("inspect_swap", signal);
        if (grant !== "not_found") return result(grant);
        const dispatched = await ctx.swapDispatched();
        if (dispatched) return result(dispatched === SWAP_ID ? "outcome_unknown" : "operation_conflict");
        const swapApproval = await ctx.swapApproval();
        if (swapApproval && swapApproval !== SWAP_ID) return result("operation_conflict");
        if (action === "inspect_swap" || action === "status_swap")
          return result(swapApproval ? "authorized" : "consent_required");
        if (!swapApproval) return result(action === "authorize_swap" ? await ctx.approveSwap(SWAP_ID, signal) : "consent_required");
        if (action === "authorize_swap") return result("authorized");
        if (action !== "grant_swap") return result("blocked");
        if (signal?.aborted || !await ctx.reserve("grant-swap", SWAP_ID)) return result("outcome_unknown");
        return result(await ctx.swapRequest("grant_swap", signal));
      }
      if (approved && approved !== input.operationId) return result("operation_conflict");
      if (action === "inspect") return result(approved ? "authorized" : "consent_required");
      if (!approved) {
        if (action !== "authorize") return result("consent_required");
        return result(await ctx.approve(input.operationId, signal));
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
        const states = { [target]: current.status, [peer]: other.status };
        for (const status of ["outcome_unknown", "operation_conflict", "busy"] as const)
          if (current.status === status || other.status === status) return result(status, states);
        if (!other.publicKey || !current.publicKey || !["prepared", "active"].includes(other.status) ||
            (target === "primary" && other.status !== "active")) return result("blocked", states);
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
