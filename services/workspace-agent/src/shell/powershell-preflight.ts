import { AppError, type ShellName } from "@vs-code-gpt/shared";
import { analyzeSimpleShellCommand } from "./command-analysis.js";
import { runShellCommand } from "./process-runner.js";

// The program is fixed. Command text is passed through stdin, never evaluated.
// Do not pass constructs that can import modules or load DSC resources during parsing.
const PARSE_TIME_LOAD = /\b(?:using|configuration|class|enum|import-dscresource)\b|#requires/iu;
const PREFLIGHT_PROGRAM = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)",
  "$mcpSource = [Console]::In.ReadToEnd()",
  "$mcpTokens = $null; $mcpErrors = $null",
  "$mcpAst = [System.Management.Automation.Language.Parser]::ParseInput($mcpSource, [ref]$mcpTokens, [ref]$mcpErrors)",
  "if ($mcpErrors.Count -gt 0) { [Console]::WriteLine('syntax:' + $mcpErrors[0].Extent.StartLineNumber); exit 0 }",
  "$mcpReadonly = @(Get-Variable | Where-Object { ($_.Options -band [System.Management.Automation.ScopedItemOptions]::AllScope) -and ($_.Options -band ([System.Management.Automation.ScopedItemOptions]::ReadOnly -bor [System.Management.Automation.ScopedItemOptions]::Constant)) } | ForEach-Object { $_.Name })",
  "$mcpAssignments = $mcpAst.FindAll({ param($mcpNode) $mcpNode -is [System.Management.Automation.Language.AssignmentStatementAst] }, $true)",
  "foreach ($mcpAssignment in $mcpAssignments) { $mcpLeft = $mcpAssignment.Left; if ($mcpLeft -is [System.Management.Automation.Language.VariableExpressionAst] -and $mcpLeft.VariablePath.IsUnqualified -and $mcpReadonly -contains $mcpLeft.VariablePath.UserPath) { [Console]::WriteLine('readonly:' + $mcpLeft.Extent.StartLineNumber); exit 0 } }",
  "[Console]::WriteLine('ok')",
].join("; ");

export async function validatePowerShellPreflight(
  shell: ShellName,
  command: string,
  absoluteCwd: string,
  logicalCwd: string,
  requiresConfirmation: boolean,
  remainingMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (shell !== "powershell" && shell !== "pwsh") return;
  const simple = analyzeSimpleShellCommand(shell, command);
  if (simple?.valid && !simple.usesShellFeatures) return;
  if (!requiresConfirmation && !/\$[\w{]/u.test(command) && simple?.valid !== false) return;
  // Parsing is not a sandbox: PowerShell can load modules at parse time.
  // Keep the existing authorization path for constructs we cannot safely inspect.
  if (PARSE_TIME_LOAD.test(command.replaceAll("`", ""))) return;

  if (remainingMs <= 0) throw new AppError("AGENT_TIMEOUT", "Command deadline expired before PowerShell preflight.");
  const result = await runShellCommand(
    shell, PREFLIGHT_PROGRAM, absoluteCwd, logicalCwd, Math.min(15_000, remainingMs), signal, undefined, command,
  );
  if (result.status !== "executed" || result.exitCode !== 0 || result.timedOut) {
    throw new AppError("SHELL_FAILED", "PowerShell preflight could not complete safely.");
  }
  const output = result.stdout.trim();
  if (output === "ok") return;
  const syntax = /^syntax:(\d+)$/u.exec(output);
  if (syntax) {
    throw new AppError("INVALID_ARGUMENT", `PowerShell syntax error on line ${syntax[1]}; command was not executed.`);
  }
  const readonly = /^readonly:(\d+)$/u.exec(output);
  if (readonly) {
    throw new AppError("INVALID_ARGUMENT", `PowerShell assignment to a read-only or constant automatic variable on line ${readonly[1]}; choose a different variable name.`);
  }
  throw new AppError("SHELL_FAILED", "PowerShell preflight returned an invalid diagnostic.");
}
