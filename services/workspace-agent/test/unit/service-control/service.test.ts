import { describe, expect, it } from "@jest/globals";
import { serviceGetStatusInputSchema, type ServiceStartInput } from "@vs-code-gpt/shared";
import {
  LinuxServiceControlService,
  type ServiceControlCommandResult,
  type ServiceControlCommandRunner,
} from "../../../src/service-control/service.js";

const CHANNEL = "mcp-v3-update-control-oracle-channel.service" as const;

class FakeRunner implements ServiceControlCommandRunner {
  readonly calls: Array<{ executable: string; args: readonly string[] }> = [];
  constructor(private readonly results: Array<ServiceControlCommandResult | Error>) {}

  async run(
    executable: string,
    args: readonly string[],
  ): Promise<ServiceControlCommandResult> {
    this.calls.push({ executable, args });
    const next = this.results.shift();
    if (!next) throw new Error("Unexpected command.");
    if (next instanceof Error) throw next;
    return next;
  }
}

function statusOutput(
  activeState: "inactive" | "active",
  mainPid: number,
): string {
  return [
    "LoadState=loaded",
    "UnitFileState=enabled",
    `ActiveState=${activeState}`,
    `SubState=${activeState === "active" ? "running" : "dead"}`,
    "Result=success",
    `MainPID=${mainPid}`,
    "NRestarts=0",
    "ExecMainStatus=0",
    "StateChangeTimestamp=Tue 2026-10-06 00:22:26 UTC",
    "",
  ].join("\n");
}

function commandResult(
  stdout = "",
  exitCode = 0,
): ServiceControlCommandResult {
  return {
    exitCode,
    stdout,
    stderr: "",
    timedOut: false,
  };
}

function startInput(): ServiceStartInput {
  return {
    workspaceId: "mcp-access-stack",
    serviceName: CHANNEL,
    operationId: "123e4567-e89b-42d3-a456-426614174000",
    expectedActiveState: "inactive",
    expectedUnitFileState: "enabled",
  };
}

describe("LinuxServiceControlService", () => {
  it("reads bounded status through fixed systemctl arguments", async () => {
    const runner = new FakeRunner([commandResult(statusOutput("inactive", 0))]);
    const service = new LinuxServiceControlService({ platform: "linux", runner });

    await expect(service.getStatus(CHANNEL)).resolves.toMatchObject({
      serviceName: CHANNEL,
      loadState: "loaded",
      unitFileState: "enabled",
      activeState: "inactive",
      subState: "dead",
      mainPid: 0,
      nRestarts: 0,
    });
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.executable).toBe("/usr/bin/systemctl");
    expect(runner.calls[0]?.args).toEqual([
      "show",
      CHANNEL,
      "--no-pager",
      expect.stringMatching(/^--property=/u),
    ]);
  });

  it("reads a bounded diagnostic window without exposing journal messages", async () => {
    const secret = "Bearer private-secret-value";
    const timestamp = String(Date.parse("2026-10-06T00:22:26.000Z") * 1_000);
    const events = [
      JSON.stringify({ __REALTIME_TIMESTAMP: timestamp, MESSAGE: "Stopping MCP V3 Oracle channel.", _PID: "1", _COMM: "systemd" }),
      JSON.stringify({ __REALTIME_TIMESTAMP: timestamp, MESSAGE: "Stopping " + secret, _PID: "42", _SYSTEMD_UNIT: CHANNEL }),
    ].join("\n");
    const hash = "a".repeat(64);
    const runner = new FakeRunner([
      commandResult(statusOutput("inactive", 0)),
      commandResult(events),
      commandResult("root:root:644"),
      commandResult(hash + "  /etc/polkit-1/rules.d/00-mcp-v3-service-control.rules"),
    ]);
    const service = new LinuxServiceControlService({ platform: "linux", runner });
    const result = await service.getStatus(CHANNEL, undefined, {
      since: "2026-10-05T23:00:00Z",
      until: "2026-10-06T01:00:00Z",
    });
    expect(result.diagnostics).toEqual({
      journal: {
        status: "available",
        events: [
          { timestamp: "2026-10-06T00:22:26.000Z", origin: "systemd_manager", kind: "stopping" },
          { timestamp: "2026-10-06T00:22:26.000Z", origin: "service", kind: "other" },
        ],
      },
      polkit: { status: "available", owner: "root:root", mode: "644", sha256: hash },
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(runner.calls[1]).toEqual({
      executable: "/usr/bin/journalctl",
      args: [
        "--unit", CHANNEL,
        "--since", "2026-10-05T23:00:00Z",
        "--until", "2026-10-06T01:00:00Z",
        "--output=json", "--no-pager", "--lines=50",
      ],
    });
    expect(runner.calls[2]).toEqual({
      executable: "/usr/bin/stat",
      args: ["-c", "%U:%G:%a", "--", "/etc/polkit-1/rules.d/00-mcp-v3-service-control.rules"],
    });
    expect(runner.calls[3]?.executable).toBe("/usr/bin/sha256sum");
  });

  it("reports journal and Polkit permission denial without escalation or raw text", async () => {
    const runner = new FakeRunner([
      commandResult(statusOutput("inactive", 0)),
      { ...commandResult("", 1), stderr: "No journal files were opened due to insufficient permissions." },
      { ...commandResult("", 1), stderr: "Permission denied" },
    ]);
    const service = new LinuxServiceControlService({ platform: "linux", runner });
    const result = await service.getStatus(CHANNEL, undefined, {
      since: "2026-10-05T23:00:00Z", until: "2026-10-06T01:00:00Z",
    });
    expect(result.diagnostics?.journal).toEqual({ status: "permission_denied", events: [] });
    expect(result.diagnostics?.polkit).toEqual({
      status: "permission_denied", owner: null, mode: null, sha256: null,
    });
    expect(runner.calls).toHaveLength(3);
  });

  it("rejects windows exceeding two hours before any command", async () => {
    expect(serviceGetStatusInputSchema.safeParse({
      workspaceId: "mcp-access-stack",
      serviceName: CHANNEL,
      diagnostics: { since: "2026-10-05T22:00:00Z", until: "2026-10-06T01:00:00Z" },
    }).success).toBe(false);
  });

  it("starts only the allowlisted unit through noninteractive systemctl without sudo", async () => {
    const runner = new FakeRunner([
      commandResult(statusOutput("inactive", 0)),
      commandResult(),
      commandResult(statusOutput("active", 4242)),
    ]);
    const service = new LinuxServiceControlService({ platform: "linux", runner });

    await expect(service.start(startInput())).resolves.toMatchObject({
      status: "started",
      serviceName: CHANNEL,
      after: {
        activeState: "active",
        subState: "running",
        mainPid: 4242,
      },
    });
    expect(runner.calls[1]).toEqual({
      executable: "/usr/bin/systemctl",
      args: ["--no-ask-password", "start", CHANNEL],
    });
  });

  it("fails closed on expected-state mismatch without invoking a start command", async () => {
    const runner = new FakeRunner([
      commandResult(statusOutput("active", 4242)),
    ]);
    const service = new LinuxServiceControlService({ platform: "linux", runner });

    await expect(service.start(startInput())).rejects.toMatchObject({
      code: "EXECUTION_STATE_INVALID",
    });
    expect(runner.calls).toHaveLength(1);
  });

  it.each(["Access denied", "Interactive authentication required."])(
    "reports explicit systemctl authorization denial (%s) as not-started",
    async (reason) => {
      const runner = new FakeRunner([
        commandResult(statusOutput("inactive", 0)),
        { ...commandResult("", 1), stderr: `Failed to start ${CHANNEL}: ${reason}` },
        commandResult(statusOutput("inactive", 0)),
      ]);
      const service = new LinuxServiceControlService({ platform: "linux", runner });

      await expect(service.start(startInput())).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: {
          operation: "service_start",
          outcome: "not_started",
        },
      });
      expect(runner.calls[1]).toEqual({
        executable: "/usr/bin/systemctl",
        args: ["--no-ask-password", "start", CHANNEL],
      });
      expect(runner.calls).toHaveLength(3);
    },
  );

  it.each([
    "",
    "Job failed because a dependency failed.",
    "Job failed: private diagnostic permission denied",
    "Failed to start ssh.service: Access denied",
  ])(
    "preserves an unknown outcome for an unclassified start failure (%s)",
    async (stderr) => {
      const runner = new FakeRunner([
        commandResult(statusOutput("inactive", 0)),
        { ...commandResult("", 1), stderr },
        commandResult(statusOutput("inactive", 0)),
      ]);
      const service = new LinuxServiceControlService({ platform: "linux", runner });
      await expect(service.start(startInput())).rejects.toMatchObject({
        code: "EXECUTION_OUTCOME_UNKNOWN",
        details: { operation: "service_start", outcome: "unknown" },
      });
      expect(runner.calls).toHaveLength(3);
    },
  );

  it("preserves an unknown outcome when state changed despite explicit denial", async () => {
    const runner = new FakeRunner([
      commandResult(statusOutput("inactive", 0)),
      { ...commandResult("", 1), stderr: `Failed to start ${CHANNEL}: Access denied` },
      commandResult(statusOutput("inactive", 0).replace("00:22:26", "00:22:27")),
    ]);
    const service = new LinuxServiceControlService({ platform: "linux", runner });
    await expect(service.start(startInput())).rejects.toMatchObject({
      code: "EXECUTION_OUTCOME_UNKNOWN",
      details: { operation: "service_start", outcome: "unknown" },
    });
    expect(runner.calls).toHaveLength(3);
  });

  it("requires an observed state-change timestamp to classify a denied start", async () => {
    const inactive = statusOutput("inactive", 0).replace("Tue 2026-10-06 00:22:26 UTC", "");
    const runner = new FakeRunner([
      commandResult(inactive),
      { ...commandResult("", 1), stderr: `Failed to start ${CHANNEL}: Access denied` },
      commandResult(inactive),
    ]);
    const service = new LinuxServiceControlService({ platform: "linux", runner });
    await expect(service.start(startInput())).rejects.toMatchObject({
      code: "EXECUTION_OUTCOME_UNKNOWN",
      details: { operation: "service_start", outcome: "unknown" },
    });
    expect(runner.calls).toHaveLength(3);
  });

  it("does not report a failed process as never started after systemctl accepted the job", async () => {
    const failed = statusOutput("inactive", 0)
      .replace("ActiveState=inactive", "ActiveState=failed")
      .replace("SubState=dead", "SubState=failed")
      .replace("Result=success", "Result=exit-code");
    const runner = new FakeRunner([
      commandResult(statusOutput("inactive", 0)),
      commandResult(),
      commandResult(failed),
    ]);
    const service = new LinuxServiceControlService({ platform: "linux", runner });

    await expect(service.start(startInput())).rejects.toMatchObject({
      code: "EXECUTION_OUTCOME_UNKNOWN",
      details: { operation: "service_start", outcome: "unknown" },
    });
    expect(runner.calls).toHaveLength(3);
  });

  it("requires a running substate before reporting that a start succeeded", async () => {
    const runner = new FakeRunner([
      commandResult(statusOutput("inactive", 0)),
      commandResult("", 1),
      commandResult(statusOutput("active", 4242).replace("SubState=running", "SubState=exited")),
    ]);
    const service = new LinuxServiceControlService({ platform: "linux", runner });

    await expect(service.start(startInput())).rejects.toMatchObject({
      code: "EXECUTION_OUTCOME_UNKNOWN",
      details: { operation: "service_start", outcome: "unknown" },
    });
    expect(runner.calls).toHaveLength(3);
  });

  it.each([0, 1])("preserves an unknown outcome when post-dispatch status cannot be read (exit %s)", async (exitCode) => {
    const runner = new FakeRunner([
      commandResult(statusOutput("inactive", 0)),
      commandResult("", exitCode),
      commandResult("", 1),
    ]);
    const service = new LinuxServiceControlService({ platform: "linux", runner });

    await expect(service.start(startInput())).rejects.toMatchObject({
      code: "EXECUTION_OUTCOME_UNKNOWN",
      details: { operation: "service_start", outcome: "unknown" },
    });
    expect(runner.calls).toHaveLength(3);
  });

  it("reconciles after a dispatch exception rather than declaring it unapplied", async () => {
    const runner = new FakeRunner([
      commandResult(statusOutput("inactive", 0)),
      new Error("transport disconnected"),
    ]);
    const service = new LinuxServiceControlService({ platform: "linux", runner });
    await expect(service.start(startInput())).rejects.toMatchObject({
      code: "EXECUTION_OUTCOME_UNKNOWN",
      details: { operation: "service_start", outcome: "unknown" },
    });
    expect(runner.calls).toHaveLength(2);
  });

  it("waits for the running substate when the start command succeeds", async () => {
    const runner = new FakeRunner([
      commandResult(statusOutput("inactive", 0)),
      commandResult(),
      commandResult(statusOutput("active", 4242).replace("SubState=running", "SubState=exited")),
      commandResult(statusOutput("active", 4242)),
    ]);
    const service = new LinuxServiceControlService({ platform: "linux", runner });
    await expect(service.start(startInput())).resolves.toMatchObject({
      status: "started", after: { subState: "running", mainPid: 4242 },
    });
    expect(runner.calls).toHaveLength(4);
  });

  it("rejects non-Linux runtimes and arbitrary unit names", async () => {
    const runner = new FakeRunner([]);
    const windows = new LinuxServiceControlService({ platform: "win32", runner });
    await expect(windows.getStatus(CHANNEL)).rejects.toMatchObject({
      code: "CAPABILITY_UNSUPPORTED",
    });

    const linux = new LinuxServiceControlService({ platform: "linux", runner });
    await expect(
      linux.getStatus("ssh.service" as never),
    ).rejects.toBeDefined();
    expect(runner.calls).toHaveLength(0);
  });
});
