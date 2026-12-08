import { describe, expect, test } from "@jest/globals";
import {
  classifyCommandRisk,
  blockedGitIntegrationReason,
  classifyGitPushIntent,
  protectedGitPushReason,
} from "../../../src/shell/command-risk.js";

describe("Git integration shell policy", () => {
  test.each([
    ["bash", "git merge feature/task"],
    ["bash", "git -C repo merge --ff-only feature/task"],
    ["bash", "git status && git worktree add .worktrees/task"],
    ["bash", "git pull --rebase"],
    ["bash", "git merge feature/*"],
    ["bash", "git -C repo worktree add .worktrees/task > result.txt"],
    ["powershell", "git merge $branch"],
    ["powershell", "git.exe worktree add .worktrees/task"],
    ["powershell", "git -c core.autocrlf=false merge feature/task"],
    ["cmd", "git merge feature/task"],
  ] as const)("blocks direct integration in %s: %s", (shell, command) => {
    expect(blockedGitIntegrationReason(shell, command)).toBeDefined();
  });

  test.each([
    ["bash", "git merge-base HEAD main"],
    ["bash", "git worktree list --porcelain"],
    ["bash", "git grep -e merge -e worktree"],
    ["bash", "git grep -e merge > result.txt"],
    ["bash", "echo 'git merge feature/task'"],
    ["powershell", "Write-Output 'git worktree add .worktrees/task'"],
    ["bash", "git fetch origin main"],
  ] as const)("preserves non-integration commands in %s: %s", (shell, command) => {
    expect(blockedGitIntegrationReason(shell, command)).toBeUndefined();
  });
});

describe("Git push policy", () => {
  test("detects actual push commands", () => {
    expect(classifyGitPushIntent("powershell", "git push origin feature/safe")).toMatchObject({
      isPush: true,
      targetsMain: false,
    });
    expect(classifyGitPushIntent("git-bash", "cd repo && git push origin main")).toMatchObject({
      isPush: true,
      targetsMain: true,
    });
    expect(classifyCommandRisk("powershell", "git push origin feature/safe")).toMatchObject({
      destructive: true,
      reasons: expect.arrayContaining(["git push requires explicit user confirmation"]),
    });
  });

  test("does not treat documentation text as a push command", () => {
    const commands = [
      'Write-Output "git push origin main"',
      'echo git push origin main',
      'perl -e \'print "Git push origin main"\'',
    ] as const;

    for (const command of commands) {
      expect(classifyGitPushIntent("powershell", command)).toEqual({
        isPush: false,
        targetsMain: false,
        usesGitC: false,
        usesMirror: false,
      });
      expect(classifyCommandRisk("powershell", command)).toEqual({
        destructive: false,
        reasons: [],
      });
    }
  });

  test("lets main reach confirmation while keeping unsafe push forms hard-blocked", () => {
    const explicitMain = classifyGitPushIntent("powershell", "git push origin HEAD:main");
    expect(protectedGitPushReason(explicitMain)).toBeUndefined();

    const implicit = classifyGitPushIntent("powershell", "git push origin");
    expect(protectedGitPushReason(implicit)).toBeUndefined();
    expect(protectedGitPushReason(implicit)).toBeUndefined();

    const gitC = classifyGitPushIntent("powershell", "git -C repo push origin feature/safe");
    expect(protectedGitPushReason(gitC)).toMatch(/use the command cwd/i);

    const mirror = classifyGitPushIntent("powershell", "git push --mirror origin");
    expect(protectedGitPushReason(mirror)).toMatch(/mirror/i);
  });
});
