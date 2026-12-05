import { describe, expect, it } from "@jest/globals";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { InProcessWorkspaceExecutor } from "../../src/in-process-workspace-executor.js";
import { LocalAgent } from "../../src/local-agent.js";
import { FileMutationReceiptStore } from "../../src/source-control/file-mutation-receipt-store.js";
import { createFixture } from "../support/helpers.js";

describe("typed workspace receipt inventory", () => {
  it("isolates the selected workspace and projects only aggregate counts", async () => {
    const fixture = await createFixture({ profile: "full-repo-write" });
    try {
      const stateRoot = path.join(fixture.workspacePath, "..", "inventory-state");
      const agent = await LocalAgent.create(fixture.policyPath, { mutationReceiptStateRoot: stateRoot });
      const executor = new InProcessWorkspaceExecutor(agent);
      const input = { workspaceId: "test" };
      expect(await executor.gitReceiptInventory(input)).toEqual({ state: "absent", count: 0 });
      const store = new FileMutationReceiptStore(fixture.workspacePath, { workspaceId: "test", stateRoot });
      await store.reserve({
        workspaceId: "test",
        operation: "git_commit",
        targetResource: "fixture-private-resource",
        canonicalArgumentsDigest: "a".repeat(64),
        idempotencyKey: "fixture-private-key",
      });
      expect(await executor.gitReceiptInventory(input)).toEqual({
        state: "ready", layout: "external", count: 1,
        counts: { reserved: 1, executing: 0, completed: 0, reconciliation_required: 0 },
      });
      await expect(executor.gitReceiptInventory({ workspaceId: "other" })).rejects.toMatchObject({
        code: "WORKSPACE_NOT_FOUND",
      });
      await mkdir(path.join(fixture.workspacePath, ".runtime-private", "source-control-receipts.migrating"), {
        recursive: true,
      });
      expect(await executor.gitReceiptInventory(input)).toEqual({
        state: "blocked", reason: "busy_or_inconsistent",
      });
      const withDiagnostic = { ...input, includeDiagnostic: true };
      expect(await executor.gitReceiptInventory(withDiagnostic)).toEqual({
        state: "blocked", reason: "busy_or_inconsistent", diagnostic: "migration_incomplete",
      });
      const withPath = { ...input, path: "../other" };
      await expect(executor.gitReceiptInventory(withPath)).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
    } finally {
      await fixture.cleanup();
    }
  });
});
