import { describe, expect, it } from "@jest/globals";
import { mkdir } from "node:fs/promises";
import { generateKeyPairSync } from "node:crypto";
import { openReceiptSnapshotPage } from "@vs-code-gpt/shared";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { InProcessWorkspaceExecutor } from "../../src/in-process-workspace-executor.js";
import { LocalAgent } from "../../src/local-agent.js";
import { FileMutationReceiptStore } from "../../src/source-control/file-mutation-receipt-store.js";
import { createFixture } from "../support/helpers.js";

describe("typed workspace receipt inventory", () => {
  (process.platform === "linux" ? it : it.skip)("proves only an existing exact fence without returning private receipts", async () => {
    const fixture = await createFixture({ profile: "full-repo-write" });
    try {
      execFileSync("git", ["init", "-q"], { cwd: fixture.workspacePath });
      execFileSync("git", ["remote", "add", "origin", "https://github.com/owner/repo.git"], { cwd: fixture.workspacePath });
      const stateRoot = path.join(fixture.workspacePath, "..", "fence-proof");
      const agent = await LocalAgent.create(fixture.policyPath, { mutationReceiptStateRoot: stateRoot });
      const executor = new InProcessWorkspaceExecutor(agent);
      const store = new FileMutationReceiptStore(fixture.workspacePath, { workspaceId: "test", stateRoot });
      await store.reserve({ workspaceId: "test", operation: "git_commit", targetResource: "fixture-private-target",
        canonicalArgumentsDigest: "a".repeat(64), idempotencyKey: "fixture-private-key" });
      const inventory = await store.inventory();
      if (inventory.state !== "ready") throw new Error("Fixture inventory not ready");
      const input = { workspaceId: "test", materializationPath: fixture.workspacePath, canonicalRepository: "owner/repo", digest: inventory.digest };
      const context = { ownerScope: "user:usr_11111111-1111-4111-8111-111111111111" };
      expect(await executor.gitReceiptFenceProbe(input, context)).toEqual({ state: "unavailable" });
      const {publicKey, privateKey} = generateKeyPairSync("rsa", { modulusLength: 3072 });
      const page = { ...input, operationId: "11111111-1111-4111-8111-111111111111", repositoryId: "repo_fixture",
        materializationId: "mat_fixture", inventoryRevision: "a".repeat(64), layout: "external" as const, offset: 0,
        recipientKey: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
      expect(await executor.receiptSnapshotPage(page, context)).toEqual({ state: "unavailable" });
      await store.fenceForMigration(inventory.digest);
      expect(await executor.receiptSnapshotPage(page)).toEqual({ state: "unavailable" });
      expect(await executor.receiptSnapshotPage({ ...page, materializationPath: "/other" }, context)).toEqual({ state: "unavailable" });
      const sealed = await executor.receiptSnapshotPage(page, context);
      expect(JSON.stringify(sealed)).not.toContain("fixture-private-key");
      const opened = openReceiptSnapshotPage(page, context.ownerScope.slice(5), privateKey, sealed);
      expect(opened.files).toEqual((await store.fencedSnapshotForMigration(inventory.digest)).files);
      expect(await executor.gitReceiptFenceProbe(input)).toEqual({ state: "unavailable" });
      expect(await executor.gitReceiptFenceProbe({ ...input, canonicalRepository: "other/repo" }, context))
        .toEqual({ state: "unavailable" });
      expect(await executor.gitReceiptFenceProbe({ ...input, digest: "b".repeat(64) }, context))
        .toEqual({ state: "unavailable" });
      expect(await executor.gitReceiptFenceProbe({ ...input, materializationPath: path.join(fixture.workspacePath, "other") }, context))
        .toEqual({ state: "unavailable" });
      expect(await executor.gitReceiptFenceProbe(input, context)).toEqual({ state: "verified", workspaceId: input.workspaceId,
        canonicalRepository: input.canonicalRepository, digest: input.digest, count: 1 });
    } finally {
      await fixture.cleanup();
    }
  });
  it("exposes identity details only when explicitly requested", async () => {
    const fixture = await createFixture({ profile: "full-repo-write" });
    try {
      const stateRoot = path.join(fixture.workspacePath, "..", "identity-state");
      const agent = await LocalAgent.create(fixture.policyPath, { mutationReceiptStateRoot: stateRoot });
      const executor = new InProcessWorkspaceExecutor(agent);
      const oldWorkspace = new FileMutationReceiptStore(fixture.workspacePath, {
        workspaceId: "fixture-legacy", stateRoot, activateExternal: false,
      });
      await oldWorkspace.reserve({
        workspaceId: "fixture-legacy",
        operation: "git_commit",
        targetResource: "fixture-private-resource",
        canonicalArgumentsDigest: "a".repeat(64),
        idempotencyKey: "fixture-private-key",
      });
      const input = { workspaceId: "test" };
      const blocked = { state: "blocked", reason: "busy_or_inconsistent" };
      expect(await executor.gitReceiptInventory(input)).toEqual(blocked);
      expect(await executor.gitReceiptInventory({ ...input, includeDiagnostic: true })).toEqual({
        ...blocked, diagnostic: "identity_mismatch",
      });
      const withDetail = { ...input, includeIdentityDetail: true };
      expect(await executor.gitReceiptInventory(withDetail)).toEqual({
        ...blocked, diagnostic: "identity_mismatch",
        identityMismatch: { layout: "legacy", workspaceIdMismatch: true, filenameDigestMismatch: false },
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it("groups pending receipts by operation only when requested", async () => {
    const fixture = await createFixture({ profile: "full-repo-write" });
    try {
      const stateRoot = path.join(fixture.workspacePath, "..", "inventory-pending");
      const agent = await LocalAgent.create(fixture.policyPath, { mutationReceiptStateRoot: stateRoot });
      const executor = new InProcessWorkspaceExecutor(agent);
      const store = new FileMutationReceiptStore(fixture.workspacePath, { workspaceId: "test", stateRoot });
      const identity = (operation: "git_commit" | "git_push_branch", suffix: string) => ({
        workspaceId: "test", operation, targetResource: "fixture-private-resource",
        canonicalArgumentsDigest: "a".repeat(64), idempotencyKey: "fixture-private-key-" + suffix,
      });
      const completed = identity("git_commit", "done");
      const pending = identity("git_push_branch", "pending");
      const executing = identity("git_push_branch", "executing");
      await store.reserve(identity("git_commit", "reserved"));
      await store.reserve(completed);
      await store.markExecuting(completed);
      await store.markCompleted(completed, { privateResult: "fixture-private-result" });
      await store.reserve(pending);
      await store.markExecuting(pending);
      await store.markReconciliationRequired(pending);
      await store.reserve(executing);
      await store.markExecuting(executing);
      const input = { workspaceId: "test" };

      const baseline = {
        state: "ready", layout: "external", count: 4,
        counts: { reserved: 1, executing: 1, completed: 1, reconciliation_required: 1 },
      };
      expect(await executor.gitReceiptInventory(input)).toEqual(baseline);
      const detailed = { ...input, includePendingOperations: true };
      expect(await executor.gitReceiptInventory(detailed)).toEqual({
        ...baseline,
        pendingByOperation: [
          { operation: "git_commit", reserved: 1, executing: 0, reconciliation_required: 0 },
          { operation: "git_push_branch", reserved: 0, executing: 1, reconciliation_required: 1 },
        ],
      });
      await mkdir(path.join(fixture.workspacePath, ".runtime-private", "source-control-receipts.migrating"), {
        recursive: true,
      });
      expect(await executor.gitReceiptInventory(detailed)).toEqual({
        state: "blocked", reason: "busy_or_inconsistent",
      });
    } finally {
      await fixture.cleanup();
    }
  });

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
