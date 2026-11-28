import { describe, expect, it } from "@jest/globals";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  CREDENTIAL_QUALIFICATION_UNIT_SHA256 as pin,
  credentialServiceProvisionInputSchema, relayOperations, relayResultSchemas,
  credentialServiceProvisionResultSchema,
} from "@vs-code-gpt/shared";
import { CredentialServiceProvision } from "../../src/oracle/credential-service-provision.js";
import type { ServiceControlCommandRunner } from "../../src/service-control/service.js";

const workspaceId = "mcp-access-stack" as const;
const operationId = "123e4567-e89b-42d3-a456-426614174000";
const inspect = { workspaceId, action: "inspect" as const };
const install = { workspaceId, action: "install" as const, operationId, expectedUnitSha256: pin };
const start = { ...install, action: "start" as const };
const helper = "/usr/local/libexec/mcp-v3-root-credential-qualification";
const unit = "mcp-v3-credential-qualification.service";
const good = (stdout: string) => ({ exitCode: 0, stdout, stderr: "", timedOut: false });

function fixture() {
  let files = { bootstrapPresent: true, unitPresent: false, trustedUnit: false };
  let active = "inactive";
  let dropIn = "";
  let reload = "no";
  let failure: Awaited<ReturnType<ServiceControlCommandRunner["run"]>> | undefined;
  const calls: Array<{ executable: string; args: readonly string[] }> = [];
  const runner: ServiceControlCommandRunner = { async run(executable, args) {
    calls.push({ executable, args });
    if (executable === "/usr/bin/systemctl") return good(
      "LoadState=loaded\nFragmentPath=/etc/systemd/system/" + unit +
      "\nDropInPaths=" + dropIn + "\nNeedDaemonReload=" + reload + "\nActiveState=" + active + "\n");
    if (failure) return failure;
    if (args[2] === "install") { files = { ...files, unitPresent: true, trustedUnit: true }; reload = "no"; }
    if (args[2] === "start") active = "active";
    return good(JSON.stringify({ scope: "credential-qualification", status: args[2] === "install" ? "installed" : "active" }));
  } };
  return {
    service: new CredentialServiceProvision({ platform: "linux", inspect: async () => files, runner }),
    calls, setFiles: (value: typeof files) => { files = value; },
    setDropIn: (value: string) => { dropIn = value; }, setReload: (value: string) => { reload = value; },
    setFailure: (value: typeof failure) => { failure = value; },
  };
}

describe("fixed credential service provision", () => {
  it("rejects arbitrary workspace, path, command, secret and hash inputs", () => {
    for (const value of [
      { ...install, workspaceId: "other" }, { ...install, expectedUnitSha256: "0".repeat(64) },
      { ...install, path: "/tmp/unit" }, { ...start, command: "anything" },
      { ...install, hmac: "fixture" }, { ...start, action: "restart" },
    ]) expect(credentialServiceProvisionInputSchema.safeParse(value).success).toBe(false);
    expect(relayOperations).toContain("credentialServiceProvision");
    expect(relayResultSchemas.credentialServiceProvision).toBe(credentialServiceProvisionResultSchema);
  });

  it("never dispatches privilege before independent bootstrap", async () => {
    const f = fixture();
    f.setFiles({ bootstrapPresent: false, unitPresent: false, trustedUnit: false });
    expect((await f.service.execute(inspect)).status).toBe("bootstrap_required");
    expect((await f.service.execute(install)).status).toBe("bootstrap_required");
    expect((await f.service.execute(start)).status).toBe("bootstrap_required");
    expect(f.calls).toHaveLength(0);
  });

  it("installs and starts separately using only the fixed helper, verifies state and does not repeat satisfied effects", async () => {
    const f = fixture();
    expect((await f.service.execute(inspect)).status).toBe("ready");
    expect((await f.service.execute(start)).status).toBe("blocked");
    expect(await f.service.execute(install)).toMatchObject({ status: "installed", operationId, activeState: "inactive" });
    expect((await f.service.execute(install)).status).toBe("installed");
    expect((await f.service.execute(start)).status).toBe("active");
    expect((await f.service.execute(start)).status).toBe("active");
    expect((await f.service.execute(inspect)).status).toBe("active");
    expect(f.calls.filter(x => x.executable === "/usr/bin/sudo").map(x => x.args)).toEqual([
      ["-n", helper, "install"], ["-n", helper, "start"],
    ]);
  });

  it("rejects an untrusted unit and does not start an overridden or stale unit", async () => {
    const f = fixture();
    f.setFiles({ bootstrapPresent: true, unitPresent: true, trustedUnit: false });
    expect((await f.service.execute(start)).diagnostic).toBe("untrusted_unit");
    f.setFiles({ bootstrapPresent: true, unitPresent: true, trustedUnit: true });
    f.setDropIn("/etc/systemd/system/override.conf");
    expect((await f.service.execute(start)).status).toBe("blocked");
    f.setDropIn("");
    f.setReload("yes");
    expect((await f.service.execute(start)).status).toBe("blocked");
    expect(f.calls.filter(x => x.executable === "/usr/bin/sudo")).toHaveLength(0);
  });

  it("reports denial or uncertainty without retrying or leaking command output", async () => {
    const f = fixture();
    f.setFailure({ exitCode: 1, stdout: "", stderr: "a password is required", timedOut: false });
    expect((await f.service.execute(install)).status).toBe("permission_required");
    f.setFailure({ exitCode: null, stdout: "fixture", stderr: "fixture", timedOut: true });
    const result = await f.service.execute(install);
    expect(result).toMatchObject({ status: "outcome_unknown", operationId, diagnostic: "inspect_before_retry" });
    expect(JSON.stringify(result)).not.toContain("fixture");
    f.setFailure(good(JSON.stringify({ scope: "unexpected", status: "installed" })));
    expect((await f.service.execute(install)).diagnostic).toBe("invalid_receipt");
    expect(f.calls.filter(x => x.executable === "/usr/bin/sudo")).toHaveLength(3);
  });

  it("pins the exact systemd unit and only two literal sudoers actions", async () => {
    const root = path.resolve(import.meta.dirname, "../../../../");
    const source = await readFile(path.join(root, "deploy/linux/" + unit));
    expect(createHash("sha256").update(source).digest("hex")).toBe(pin);
    const policy = await readFile(path.join(root, "deploy/linux/mcp-v3-credential-qualification.sudoers"), "utf8");
    expect(policy.split(/\r?\n/u).filter(x => x.trim() && !x.startsWith("#"))).toEqual([
      "mcp-access-stack ALL=(root) NOPASSWD: " + helper + " install",
      "mcp-access-stack ALL=(root) NOPASSWD: " + helper + " start",
    ]);
    const script = await readFile(path.join(root, "deploy/linux/mcp-v3-root-credential-qualification"), "utf8");
    expect(script).toContain("pin=" + pin);
    expect(script).toContain('case "$1" in install|start)');
    expect(script).toContain('ln -- "$stage" "$target"');
    expect(script).toContain("NeedDaemonReload");
    expect(script).not.toMatch(/systemctl\s+(restart|enable|stop|disable)\b/u);
  });
});
