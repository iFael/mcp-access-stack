import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import {
  CREDENTIAL_QUALIFICATION_UNIT_SHA256, credentialServiceProvisionInputSchema,
  type CredentialServiceProvisionInput, type CredentialServiceProvisionResult,
} from "@vs-code-gpt/shared";
import { SpawnServiceControlCommandRunner, type ServiceControlCommandRunner } from "../service-control/service.js";

import { assertTrustedUnixSocket, requestTrustedUnixSocket } from "./protected-unix-socket.js";

const SOCKET = "/run/mcp-v3-credential-provision.sock";
const HELPER = "/usr/local/libexec/mcp-v3-root-credential-qualification";
const UNIT = "mcp-v3-credential-qualification.service";
const TARGET = "/etc/systemd/system/" + UNIT;

type Inspection = { bootstrapPresent: boolean; unitPresent: boolean; trustedUnit: boolean };
type Mutation = Pick<Extract<CredentialServiceProvisionInput, { action: "install" | "start" }>, "action" | "operationId" | "expectedUnitSha256">;
type Request = (input: Mutation, signal?: AbortSignal) => Promise<string>;
async function trustedFile(path: string, hostRootUid: number): Promise<boolean> {
  const info = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  return Boolean(info?.isFile() && !info.isSymbolicLink() && info.uid === hostRootUid && info.nlink === 1 && (info.mode & 0o022) === 0);
}
async function inspectFiles(): Promise<Inspection> {
  const root = await lstat("/");
  if (!root.isDirectory() || root.uid === process.getuid?.() || (root.mode & 0o022) !== 0) throw new Error("Untrusted host root.");
  const socketPresent = await assertTrustedUnixSocket(SOCKET).then(() => true).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  const bootstrapPresent = socketPresent && await trustedFile(HELPER, root.uid);
  const info = await lstat(TARGET).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  const trustedUnit = Boolean(info && info.size <= 8192 && await trustedFile(TARGET, root.uid) &&
    createHash("sha256").update(await readFile(TARGET)).digest("hex") === CREDENTIAL_QUALIFICATION_UNIT_SHA256);
  return { bootstrapPresent, unitPresent: info !== null, trustedUnit };
}

/** Only the root-enrolled fixed qualification service. Never handles credentials. */
export class CredentialServiceProvision {
  constructor(private readonly deps: {
    platform?: NodeJS.Platform;
    inspect?: () => Promise<Inspection>;
    runner?: ServiceControlCommandRunner;
    request?: Request;
  } = {}) {}

  async execute(raw: CredentialServiceProvisionInput, signal?: AbortSignal): Promise<CredentialServiceProvisionResult> {
    const input = credentialServiceProvisionInputSchema.parse(raw);
    let observed: Inspection = { bootstrapPresent: false, unitPresent: false, trustedUnit: false };
    let activeState: CredentialServiceProvisionResult["activeState"] = "unknown";
    const result = (status: CredentialServiceProvisionResult["status"], diagnostic?: CredentialServiceProvisionResult["diagnostic"]): CredentialServiceProvisionResult => ({
      status, bootstrapPresent: observed.bootstrapPresent, unitPresent: observed.unitPresent,
      unitSha256: CREDENTIAL_QUALIFICATION_UNIT_SHA256, activeState,
      ...("operationId" in input ? { operationId: input.operationId } : {}),
      ...(diagnostic ? { diagnostic } : {}),
    });
    if ((this.deps.platform ?? process.platform) !== "linux") return result("unavailable", "linux_only");
    const runner = this.deps.runner ?? new SpawnServiceControlCommandRunner();
    const inspect = this.deps.inspect ?? inspectFiles;
    async function readState(): Promise<CredentialServiceProvisionResult["activeState"]> {
      const r = await runner.run("/usr/bin/systemctl", ["show", UNIT, "--no-pager", "-p", "LoadState,FragmentPath,DropInPaths,NeedDaemonReload,ActiveState"], 10_000, signal);
      if (r.timedOut || r.exitCode !== 0) return "unknown";
      const properties = new Map(r.stdout.trim().split(/\r?\n/u).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
      if (properties.get("LoadState") !== "loaded" || properties.get("FragmentPath") !== TARGET || properties.get("DropInPaths") !== "" || properties.get("NeedDaemonReload") !== "no") return "unknown";
      const state = properties.get("ActiveState");
      return state === "active" || state === "inactive" || state === "failed" ? state : "unknown";
    }
    try {
      observed = await inspect();
      if (observed.unitPresent && !observed.trustedUnit) return result("blocked", "untrusted_unit");
      if (observed.unitPresent) activeState = await readState();
    } catch { return result("unavailable", "status_unavailable"); }
    if (!observed.bootstrapPresent) return result("bootstrap_required", "host_enrollment_required");
    if (input.action === "inspect") {
      return result(!observed.unitPresent ? "ready" : activeState === "active" ? "active" : activeState === "unknown" ? "unavailable" : "installed",
        observed.unitPresent && activeState === "unknown" ? "status_unavailable" : undefined);
    }
    // Do not dispatch any action when its observed preconditions do not match.
    if (input.action === "install" && observed.unitPresent && activeState !== "unknown") return result("installed");
    if (input.action === "start" && activeState === "active") return result("active");
    if (input.action === "start" && (!observed.trustedUnit || activeState !== "inactive")) return result("blocked");
    try {
      const request = this.deps.request ?? ((payload: Mutation, abort?: AbortSignal) => requestTrustedUnixSocket(SOCKET, JSON.stringify(payload), abort));
      const expected = input.action === "install" ? "installed" : "active";
      const receipt: unknown = JSON.parse(await request({ action: input.action, operationId: input.operationId, expectedUnitSha256: input.expectedUnitSha256 }, signal));
      if (receipt && typeof receipt === "object" && (receipt as Record<string, unknown>).status === "outcome_unknown") return result("outcome_unknown", "inspect_before_retry");
      if (!receipt || typeof receipt !== "object" ||
          Object.keys(receipt).sort().join(",") !== "operationId,scope,status" ||
          (receipt as Record<string, unknown>).operationId !== input.operationId ||
          (receipt as Record<string, unknown>).status !== expected ||
          (receipt as Record<string, unknown>).scope !== "credential-qualification") return result("outcome_unknown", "invalid_receipt");
      observed = await inspect();
      activeState = await readState();
      if (!observed.trustedUnit || activeState === "unknown" || (input.action === "start" && activeState !== "active")) {
        return result("outcome_unknown", "inspect_before_retry");
      }
      return result(expected);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (["ENOENT", "EACCES", "ISSUER_NOT_ENROLLED"].includes(code ?? "")) return result("permission_required", "root_policy_denied");
      return result("outcome_unknown", "inspect_before_retry");
    }
  }
}
