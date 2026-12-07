import type { ErrorCode, ShellName } from "@vs-code-gpt/shared";
import { PathSecurity, toNativeAbsolute } from "../path-security.js";
import type { ResolvedWorkspace } from "../internal-types.js";
import type { CommandRisk } from "./command-risk.js";
import {
  authorizeTrustedWorkspaceCommand,
  trustedWorkspaceCriticalReason,
} from "./trusted-workspace-authorization.js";

export type CommandAuthorizationDecision =
  | { disposition: "execute"; authorization: "standard" | "trusted-workspace" }
  | { disposition: "confirmation_required"; reasons: string[] }
  | { disposition: "blocked"; code: ErrorCode; reason: string };

export interface CommandAuthorizationInput {
  workspace: ResolvedWorkspace;
  shell: ShellName;
  command: string;
  confirmationId?: string;
  elevated?: boolean;
  logicalCwd: string;
  absoluteCwd: string;
  directRisk: CommandRisk;
  currentRequiresConfirmation: boolean;
  fallbackReasons: string[];
}

export async function decideCommandAuthorization(
  input: CommandAuthorizationInput,
): Promise<CommandAuthorizationDecision> {
  const trusted =
    input.workspace.confirmationMode === "trusted-workspace" &&
    input.workspace.permissionProfile === "full-repo-write";

  if (!trusted) {
    // Scope grants only reduce confirmations for a small set of literal
    // PowerShell file operations. They never grant elevation or arbitrary
    // build/script execution, and never change the standard fallback policy.
    if (input.currentRequiresConfirmation && !input.elevated && !input.confirmationId &&
        (input.shell === "powershell" || input.shell === "pwsh")) {
      // Exact spelling is intentional: Windows directories can opt into case sensitivity.
      const cwd = input.logicalCwd;
      const root = input.workspace.trustedShellRoots?.filter(value =>
        cwd === value || cwd.startsWith(value + "/"))
        .sort((a, b) => b.length - a.length)[0];
      if (root !== undefined) {
        const security = new PathSecurity(input.workspace);
        const directory = await security.authorizeExisting(root, "directory");
        if (directory.canonicalPath !== toNativeAbsolute(input.workspace.canonicalRootPath, root) ||
            input.absoluteCwd !== toNativeAbsolute(input.workspace.canonicalRootPath, input.logicalCwd)) {
          return { disposition: "blocked", code: "BLOCKED_PATH", reason: "Trusted shell directory was redirected." };
        }
        if (!await trustedWorkspaceCriticalReason(input.shell, input.command, input.absoluteCwd)) {
          const delegated = await authorizeTrustedWorkspaceCommand({
            workspace: { ...input.workspace, allowWrites: [root] },
            shell: input.shell, command: input.command,
            logicalCwd: input.logicalCwd, absoluteCwd: input.absoluteCwd,
            fallbackReasons: input.fallbackReasons, scopeRestricted: true,
          });
          if (delegated.disposition !== "confirmation_required") return delegated;
        }
      }
    }
    return input.currentRequiresConfirmation
      ? {
          disposition: "confirmation_required",
          reasons: input.fallbackReasons,
        }
      : { disposition: "execute", authorization: "standard" };
  }

  const criticalReason = await trustedWorkspaceCriticalReason(
    input.shell,
    input.command,
    input.absoluteCwd,
  );
  if (criticalReason) {
    if (input.confirmationId !== undefined) {
      return {
        disposition: "confirmation_required",
        reasons: [criticalReason],
      };
    }
    return {
      disposition: "blocked",
      code: "PERMISSION_DENIED",
      reason:
        "Trusted-workspace automation requires a typed MCP capability for privileged, external, nested-shell or otherwise unbounded effects.",
    };
  }

  if (!input.currentRequiresConfirmation) {
    return { disposition: "execute", authorization: "standard" };
  }

  const delegated = await authorizeTrustedWorkspaceCommand({
    workspace: input.workspace,
    shell: input.shell,
    command: input.command,
    logicalCwd: input.logicalCwd,
    absoluteCwd: input.absoluteCwd,
    fallbackReasons: input.fallbackReasons,
  });
  if (delegated.disposition === "confirmation_required") {
    if (input.confirmationId !== undefined) return delegated;
    return {
      disposition: "blocked",
      code: "PERMISSION_DENIED",
      reason:
        "Trusted-workspace automation could not prove this shell mutation is bounded by the workspace policy. Use a typed MCP capability or a more explicit workspace-local command.",
    };
  }
  return delegated;
}
