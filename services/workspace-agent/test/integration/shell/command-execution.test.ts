import { access, readFile } from "node:fs/promises";
import { afterEach, describe, expect, test, jest } from "@jest/globals";
import { LocalAgent, type ElevationBroker } from "../../../src/index.js";
import { CommandConfirmationRegistry } from "../../../src/shell/confirmation.js";
import { classifyCommandRisk } from "../../../src/shell/command-risk.js";
import {
  createFixture,
  git,
  initializeGitRepository,
  makeWorkspacePolicy,
  type Fixture,
  writePolicy,
  writeWorkspaceFile,
} from "../../support/helpers.js";

jest.setTimeout(15_000);

const runtimePowerShell = process.platform === "win32" ? "powershell" : "pwsh";

let fixture: Fixture | undefined;

afterEach(async () => {
  await fixture?.cleanup();
  fixture = undefined;
}, 30_000);

describe("command risk classifier", () => {
  test("flags destructive and mutating command families", () => {
    expect(classifyCommandRisk("powershell", "Remove-Item file.txt -Force")).toMatchObject({
      destructive: true,
    });
    expect(classifyCommandRisk("cmd", "git reset --hard HEAD")).toMatchObject({
      destructive: true,
    });
    expect(classifyCommandRisk("powershell", "Get-ChildItem src")).toEqual({
      destructive: false,
      reasons: [],
    });
    expect(classifyCommandRisk("powershell", "Format-Volume -DriveLetter E")).toMatchObject({
      destructive: true,
    });
    expect(classifyCommandRisk("cmd", "format.com E: /Q")).toMatchObject({
      destructive: true,
    });
  });

  test("keeps read-only PowerShell formatters non-destructive", () => {
    for (const command of [
      "Get-Process | Format-Table",
      "Get-Service | Format-List",
    ]) {
      expect(classifyCommandRisk("powershell", command)).toEqual({
        destructive: false,
        reasons: [],
      });
    }
  });

  test("ignores risk-like literals and stderr-to-null redirection in read-only compound PowerShell", () => {
    for (const command of [
      "Select-String -Path deploy/docker/gateway.Dockerfile -Pattern 'COPY'; Write-Output 'DONE'",
      'Select-String -Path deploy/docker/gateway.Dockerfile -Pattern "COPY"; Write-Output "DONE"',
      "Get-ChildItem missing -ErrorAction SilentlyContinue 2>$null; Write-Output 'OK'",
    ]) {
      expect(classifyCommandRisk("powershell", command)).toEqual({
        destructive: false,
        reasons: [],
      });
    }

    expect(classifyCommandRisk("powershell", "Copy-Item source.txt destination.txt")).toMatchObject({
      destructive: true,
    });
    expect(classifyCommandRisk("powershell", `Write-Output "'$(Copy-Item source.txt destination.txt)'"`)).toMatchObject({
      destructive: true,
    });
    expect(classifyCommandRisk("powershell", "Get-Content source.txt > output.txt")).toMatchObject({
      destructive: true,
    });
  });
  test("flags option-prefixed, aliased and indirect execution variants", () => {
    const riskyCommands = [
      ["powershell", "git -C repo reset --hard HEAD"],
      ["powershell", "docker --context prod system prune -af"],
      ["powershell", "npm --prefix app install"],
      ["cmd", "cmd /c del file.txt"],
      ["powershell", "ri file.txt -Force"],
      ["powershell", "& $scriptPath"],
      ["cmd", "echo ok > output.txt"],
    ] as const;

    for (const [shell, command] of riskyCommands) {
      expect(classifyCommandRisk(shell, command)).toMatchObject({ destructive: true });
    }

    expect(classifyCommandRisk("powershell", "git -C repo status --short")).toEqual({
      destructive: false,
      reasons: [],
    });
    expect(classifyCommandRisk("powershell", "docker --context local ps")).toEqual({
      destructive: false,
      reasons: [],
    });
    expect(classifyCommandRisk("powershell", "Get-Content package.json")).toEqual({
      destructive: false,
      reasons: [],
    });
  });
});

describe("command confirmations", () => {
  test("consumes matching confirmations once", () => {
    const registry = new CommandConfirmationRegistry(60_000);
    const binding = {
      workspaceId: "test",
      shell: "powershell" as const,
      cwd: ".",
      command: "Remove-Item file.txt",
      executionContext: "foreground" as const,
      operation: "run_command",
      elevated: false,
    };
    const confirmation = registry.create(binding);

    expect(() => registry.consume(confirmation.confirmationId, binding)).not.toThrow();
    expect(() => registry.consume(confirmation.confirmationId, binding)).toThrow(
      /missing or expired/,
    );
  });

  test("rejects binding mismatches without consuming the valid confirmation", () => {
    const registry = new CommandConfirmationRegistry(60_000);
    const binding = {
      workspaceId: "test",
      shell: "powershell" as const,
      cwd: ".",
      command: "Remove-Item file.txt",
      executionContext: "foreground" as const,
      operation: "run_command",
      elevated: false,
    };
    const confirmation = registry.create(binding);

    expect(() =>
      registry.consume(confirmation.confirmationId, {
        ...binding,
        command: "Remove-Item other.txt",
      }),
    ).toThrow(/does not match/);
    expect(() => registry.consume(confirmation.confirmationId, binding)).not.toThrow();
  });

  test("binds confirmations to execution context and background operation", () => {
    const registry = new CommandConfirmationRegistry(60_000);
    const backgroundBinding = {
      workspaceId: "test",
      shell: "powershell" as const,
      cwd: ".",
      command: "Remove-Item file.txt",
      executionContext: "background",
      operation: "cleanup",
      elevated: false,
    } as const;
    const confirmation = registry.create(backgroundBinding);

    expect(() =>
      registry.consume(confirmation.confirmationId, {
        ...backgroundBinding,
        executionContext: "foreground",
        operation: "run_command",
      }),
    ).toThrow(/does not match/);
    expect(() =>
      registry.consume(confirmation.confirmationId, {
        ...backgroundBinding,
        operation: "different-operation",
      }),
    ).toThrow(/does not match/);
    expect(() =>
      registry.consume(confirmation.confirmationId, backgroundBinding),
    ).not.toThrow();
  });
  test("expires confirmations", () => {
    jest.useFakeTimers();
    try {
      const registry = new CommandConfirmationRegistry(1_000);
      const binding = {
        workspaceId: "test",
        shell: "powershell" as const,
        cwd: ".",
        command: "Remove-Item file.txt",      executionContext: "foreground" as const,
      operation: "run_command",
      elevated: false,
      };
      const confirmation = registry.create(binding);
      jest.advanceTimersByTime(1_001);

      expect(() => registry.consume(confirmation.confirmationId, binding)).toThrow(
        /missing or expired/,
      );
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("run command", () => {
  test("executes safe commands directly", async () => {
    fixture = await createWritableShellFixture();
    const agent = await LocalAgent.create(fixture.policyPath);

    await expect(
      agent.runCommand({
        workspaceId: "test",
        shell: runtimePowerShell,
        command: "Write-Output 'agent-shell-ok'",
        timeoutMs: 30_000,
      }),
    ).resolves.toMatchObject({
      status: "executed",
      shell: runtimePowerShell,
      cwd: ".",
      exitCode: 0,
    });
  }, 45_000); // The bounded 30s command timeout also needs shell startup and fixture time.

  test("requires and consumes confirmation for risky commands", async () => {
    fixture = await createWritableShellFixture();
    await writeWorkspaceFile(fixture.workspacePath, "danger.txt", "remove me");
    const agent = await LocalAgent.create(fixture.policyPath);
    const command = "Remove-Item 'danger.txt' -Force";

    const first = await agent.runCommand({
      workspaceId: "test",
      shell: runtimePowerShell,
      command,
      timeoutMs: 30_000,
    });

    expect(first).toMatchObject({
      status: "confirmation_required",
      shell: runtimePowerShell,
      cwd: ".",
    });
    if (first.status !== "confirmation_required") {
      throw new Error("Expected confirmation_required");
    }

    await expect(
      agent.runCommand({
        workspaceId: "test",
        shell: runtimePowerShell,
        command,
        confirmationId: "wrong",
        timeoutMs: 30_000,
      }),
    ).rejects.toMatchObject({ code: "COMMAND_CONFIRMATION_INVALID" });

    await expect(
      agent.runCommand({
        workspaceId: "test",
        shell: runtimePowerShell,
        command,
        confirmationId: first.confirmationId,
        timeoutMs: 30_000,
      }),
    ).resolves.toMatchObject({ status: "executed", exitCode: 0 });

    await expect(access(`${fixture.workspacePath}/danger.txt`)).rejects.toMatchObject({
      code: "ENOENT",
    });

    await expect(
      agent.runCommand({
        workspaceId: "test",
        shell: runtimePowerShell,
        command,
        confirmationId: first.confirmationId,
        timeoutMs: 30_000,
      }),
    ).rejects.toMatchObject({ code: "COMMAND_CONFIRMATION_INVALID" });
  });

  test("preserves risky-command confirmation across LocalAgent recreation when the registry is shared", async () => {
    fixture = await createWritableShellFixture();
    await writeWorkspaceFile(fixture.workspacePath, "danger-reload.txt", "remove me");
    const confirmations = new CommandConfirmationRegistry(60_000);
    const command = "Remove-Item 'danger-reload.txt' -Force";

    const firstAgent = await LocalAgent.create(fixture.policyPath, {
      commandConfirmationRegistry: confirmations,
    });
    const first = await firstAgent.runCommand({
      workspaceId: "test",
      shell: runtimePowerShell,
      command,
      timeoutMs: 30_000,
    });
    expect(first.status).toBe("confirmation_required");
    if (first.status !== "confirmation_required") {
      throw new Error("Expected confirmation_required");
    }

    const reloadedAgent = await LocalAgent.create(fixture.policyPath, {
      commandConfirmationRegistry: confirmations,
    });
    await expect(
      reloadedAgent.runCommand({
        workspaceId: "test",
        shell: runtimePowerShell,
        command,
        confirmationId: first.confirmationId,
        timeoutMs: 30_000,
      }),
    ).resolves.toMatchObject({ status: "executed", exitCode: 0 });

    await expect(access(`${fixture.workspacePath}/danger-reload.txt`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("uses native elevation directly for safe commands without MCP confirmation", async () => {
    fixture = await createWritableShellFixture();
    const run = jest.fn<ElevationBroker["run"]>(async (request) => ({
      status: "executed",
      shell: request.shell,
      cwd: request.logicalCwd,
      exitCode: 0,
      stdout: "uac-ok\n",
      stderr: "",
      timedOut: false,
    }));
    const agent = await LocalAgent.create(fixture.policyPath, {
      elevationBroker: { run },
    });

    await expect(agent.runCommand({
      workspaceId: "test",
      shell: runtimePowerShell,
      command: "Write-Output 'uac-ok'",
      elevated: true,
      timeoutMs: 30_000,
    })).resolves.toMatchObject({
      status: "executed",
      exitCode: 0,
      stdout: "uac-ok\n",
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        shell: runtimePowerShell,
        command: "Write-Output 'uac-ok'",
        logicalCwd: ".",
      }),
      undefined,
    );
  });

  test("binds elevation to confirmation and executes only through the injected broker", async () => {
    fixture = await createWritableShellFixture();
    const run = jest.fn<ElevationBroker["run"]>(async (request) => ({
      status: "executed",
      shell: request.shell,
      cwd: request.logicalCwd,
      exitCode: 0,
      stdout: "elevated-ok\n",
      stderr: "",
      timedOut: false,
    }));
    const agent = await LocalAgent.create(fixture.policyPath, {
      elevationBroker: { run },
    });
    const command = "Remove-Item 'danger.txt' -Force";

    const normalConfirmation = await agent.runCommand({
      workspaceId: "test",
      shell: runtimePowerShell,
      command,
      elevated: false,
      timeoutMs: 30_000,
    });
    if (normalConfirmation.status !== "confirmation_required") {
      throw new Error("Expected normal confirmation.");
    }

    await expect(agent.runCommand({
      workspaceId: "test",
      shell: runtimePowerShell,
      command,
      elevated: true,
      confirmationId: normalConfirmation.confirmationId,
      timeoutMs: 30_000,
    })).rejects.toMatchObject({ code: "COMMAND_CONFIRMATION_INVALID" });
    expect(run).not.toHaveBeenCalled();

    const elevatedConfirmation = await agent.runCommand({
      workspaceId: "test",
      shell: runtimePowerShell,
      command,
      elevated: true,
      timeoutMs: 30_000,
    });
    expect(elevatedConfirmation).toMatchObject({
      status: "confirmation_required",
    });
    if (elevatedConfirmation.status !== "confirmation_required") {
      throw new Error("Expected elevated confirmation.");
    }

    await expect(agent.runCommand({
      workspaceId: "test",
      shell: runtimePowerShell,
      command,
      elevated: true,
      confirmationId: elevatedConfirmation.confirmationId,
      timeoutMs: 30_000,
    })).resolves.toMatchObject({
      status: "executed",
      exitCode: 0,
      stdout: "elevated-ok\n",
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        shell: runtimePowerShell,
        command,
        logicalCwd: ".",
      }),
      undefined,
    );
  });

  test("requires confirmation for main push and hard-blocks -C/mirror forms", async () => {
    fixture = await createWritableShellFixture();
    const agent = await LocalAgent.create(fixture.policyPath);

    await expect(
      agent.runCommand({
        workspaceId: "test",
        shell: runtimePowerShell,
        command: "git push origin main",
        timeoutMs: 30_000,
      }),
    ).resolves.toMatchObject({
      status: "confirmation_required",
      reasons: expect.arrayContaining(["git push requires explicit user confirmation"]),
    });

    for (const command of ["git -C . push origin feature/safe", "git push --mirror origin"]) {
      await expect(
        agent.runCommand({ workspaceId: "test", shell: runtimePowerShell, command, timeoutMs: 30_000 }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    }
  });

  test("requires confirmation before pushing any non-main branch", async () => {
    fixture = await createWritableShellFixture();
    const agent = await LocalAgent.create(fixture.policyPath);

    await expect(
      agent.runCommand({
        workspaceId: "test",
        shell: runtimePowerShell,
        command: "git push origin feature/safe",
        timeoutMs: 30_000,
      }),
    ).resolves.toMatchObject({
      status: "confirmation_required",
      reasons: expect.arrayContaining(["git push requires explicit user confirmation"]),
    });
  });

  test("rejects legacy qualified payloads before starting a process", async () => {
    fixture = await createWritableShellFixture();
    const agent = await LocalAgent.create(fixture.policyPath);

    await expect(
      agent.runCommand({
        workspaceId: "test",
        objective: "Executar um comando que n├úo deve iniciar",
        timeoutMs: 30_000,
      } as never),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: "Input does not match the operation schema.",
    });
  });

  test("rejects invalid PowerShell before creating a command confirmation or executing it", async () => {
    fixture = await createWritableShellFixture();
    const agent = await LocalAgent.create(fixture.policyPath);
    for (const variable of ["$home", "$HOME", "${HoMe}"]) {
      await expect(agent.runCommand({
        workspaceId: "test", shell: runtimePowerShell,
        command: variable + " = 'sample'; Set-Content -LiteralPath 'preflight-sentinel.txt' -Value 'bad'",
        timeoutMs: 30_000,
      })).rejects.toMatchObject({ code: "INVALID_ARGUMENT", message: expect.stringContaining("read-only") });
    }
    await expect(agent.runCommand({
      workspaceId: "test", shell: runtimePowerShell,
      command: "Set-Content -LiteralPath 'preflight-sentinel.txt' -Value 'bad'; if (",
      timeoutMs: 30_000,
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT", message: expect.stringContaining("syntax error") });
    await expect(access(`${fixture.workspacePath}/preflight-sentinel.txt`)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(agent.runCommand({
      workspaceId: "test", shell: runtimePowerShell,
      command: "$homeFile = 'ok'; Write-Output $homeFile; Write-Output '$home = literal'",
      timeoutMs: 30_000,
    })).resolves.toMatchObject({ status: "executed", exitCode: 0, stdout: expect.stringContaining("ok") });
    await expect(agent.runCommand({
      workspaceId: "test", shell: runtimePowerShell,
      command: "Set-Content -LiteralPath 'preflight-sentinel.txt' -Value 'good'",
      timeoutMs: 30_000,
    })).resolves.toMatchObject({ status: "confirmation_required" });
    await expect(access(`${fixture.workspacePath}/preflight-sentinel.txt`)).rejects.toMatchObject({ code: "ENOENT" });
  }, 45_000);

  test("executes bounded local mutations without confirmation in trusted workspace", async () => {
    fixture = await createWritableShellFixture("trusted-workspace");
    const agent = await LocalAgent.create(fixture.policyPath);
    for (const command of [
      "New-Item -ItemType File -Path 'trusted-file.txt'",
      "Set-Content -LiteralPath 'trusted-file.txt' -Value 'updated'",
      "Move-Item -LiteralPath 'trusted-file.txt' -Destination 'trusted-moved.txt'",
      "New-Item -ItemType Directory -Path 'trusted-dir'",
      "Set-Content -LiteralPath 'trusted-dir/child.txt' -Value 'child'",
      "Remove-Item -LiteralPath 'trusted-dir' -Recurse -Force",
      "Remove-Item -LiteralPath 'trusted-moved.txt' -Force",
    ]) {
      await expect(agent.runCommand({ workspaceId: "test", shell: runtimePowerShell, command, timeoutMs: 30_000 })).resolves.toMatchObject({ status: "executed", exitCode: 0 });
    }
    await expect(access(`${fixture.workspacePath}/trusted-moved.txt`)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(`${fixture.workspacePath}/trusted-dir`)).rejects.toMatchObject({ code: "ENOENT" });
  }, 45_000);

  test("executes bounded Git index and cleanup operations without confirmation in trusted workspace", async () => {
    fixture = await createWritableShellFixture("trusted-workspace");
    initializeGitRepository(fixture.workspacePath);
    await writeWorkspaceFile(fixture.workspacePath, "tracked.txt", "before\n");
    git(fixture.workspacePath, ["add", "--", "tracked.txt"]);
    git(fixture.workspacePath, ["commit", "-m", "fixture"]);
    await writeWorkspaceFile(fixture.workspacePath, "tracked.txt", "after\n");
    const agent = await LocalAgent.create(fixture.policyPath);
    await expect(agent.runCommand({ workspaceId: "test", shell: runtimePowerShell, command: "git add -- tracked.txt", timeoutMs: 30_000 })).resolves.toMatchObject({ status: "executed", exitCode: 0 });
    await expect(agent.runCommand({ workspaceId: "test", shell: runtimePowerShell, command: "git restore --staged -- tracked.txt", timeoutMs: 30_000 })).resolves.toMatchObject({ status: "executed", exitCode: 0 });
    expect(git(fixture.workspacePath, ["diff", "--cached", "--name-only"]).trim()).toBe("");
    expect((await readFile(`${fixture.workspacePath}/tracked.txt`, "utf8")).trim()).toBe("after");
    await expect(agent.runCommand({ workspaceId: "test", shell: runtimePowerShell, command: "git add -- tracked.txt", timeoutMs: 30_000 })).resolves.toMatchObject({ status: "executed", exitCode: 0 });
    await expect(agent.runCommand({ workspaceId: "test", shell: runtimePowerShell, command: "git reset HEAD -- tracked.txt", timeoutMs: 30_000 })).resolves.toMatchObject({ status: "executed", exitCode: 0 });
    await writeWorkspaceFile(fixture.workspacePath, "untracked.txt", "temporary\n");
    await expect(agent.runCommand({ workspaceId: "test", shell: runtimePowerShell, command: "git clean -f -- untracked.txt", timeoutMs: 30_000 })).resolves.toMatchObject({ status: "executed", exitCode: 0 });
    await expect(access(`${fixture.workspacePath}/untracked.txt`)).rejects.toMatchObject({ code: "ENOENT" });
  }, 45_000);

  test("fails closed instead of prompting for unbounded external effects in trusted workspace", async () => {
    fixture = await createWritableShellFixture("trusted-workspace");
    const agent = await LocalAgent.create(fixture.policyPath);

    for (const command of ["npx vercel --version", "wrangler deploy"]) {
      await expect(
        agent.runCommand({
          workspaceId: "test",
          shell: runtimePowerShell,
          command,
          timeoutMs: 30_000,
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    }
  });

  test("blocks protected paths and workspace traversal without a confirmation round-trip", async () => {
    fixture = await createWritableShellFixture("trusted-workspace");
    await writeWorkspaceFile(fixture.workspacePath, "secret/.env", "SECRET=value\n");
    const agent = await LocalAgent.create(fixture.policyPath);
    await expect(agent.runCommand({ workspaceId: "test", shell: runtimePowerShell, command: "Remove-Item -LiteralPath 'secret' -Recurse -Force", timeoutMs: 30_000 })).rejects.toMatchObject({ code: "BLOCKED_PATH" });
    await expect(agent.runCommand({ workspaceId: "test", shell: runtimePowerShell, command: "Remove-Item '..\\outside.txt' -Force", timeoutMs: 30_000 })).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
  });
});

async function createWritableShellFixture(confirmationMode: "standard" | "trusted-workspace" = "standard"): Promise<Fixture> {
  const created = await createFixture({ profile: "full-repo-write", allowedRoots: ["."], confirmationMode });
  await writePolicy(created.policyPath, [{ ...makeWorkspacePolicy(created.workspacePath, { profile: "full-repo-write", allowedRoots: ["."], confirmationMode }), allowWrites: ["."], allowShell: ["."], allowedShells: [runtimePowerShell] }]);
  return created;
}