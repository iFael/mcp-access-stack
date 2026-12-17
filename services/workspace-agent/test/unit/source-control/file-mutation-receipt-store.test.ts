import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  canonicalSourceControlArgumentsDigest,
  reserveMutationReceipt,
  type MutationReceiptIdentity,
} from "@vs-code-gpt/shared";
import {
  FileMutationReceiptStore,
  type MutationReceiptFileOperations,
} from "../../../src/source-control/file-mutation-receipt-store.js";

import { git, initializeGitRepository } from "../../support/helpers.js";
import { CampaignRunLease } from "../../../src/campaign/campaign-run-lease.js";

let baseRoot = "";
let workspaceRoot = "";
let stateRoot = "";

beforeEach(async () => {
  baseRoot = await mkdtemp(path.join(tmpdir(), "mcp-receipts-"));
  workspaceRoot = path.join(baseRoot, "workspace");
  stateRoot = path.join(baseRoot, "state");
  await mkdir(workspaceRoot);
});

afterEach(async () => {
  if (baseRoot) {
    await rm(baseRoot, { recursive: true, force: true });
  }
});

function storeFor(workspaceId = "repo", fileOperations?: MutationReceiptFileOperations, activateExternal = true) {
  return new FileMutationReceiptStore(workspaceRoot, { workspaceId, stateRoot, activateExternal, ...(fileOperations === undefined ? {} : { fileOperations }) });
}

async function receiptDirectory() {
  const parent = path.join(stateRoot, ".runtime-private", "source-control-receipt-state");
  const [namespace] = await readdir(parent);
  return path.join(parent, namespace!);
}

function legacyDirectory() {
  return path.join(workspaceRoot, ".runtime-private", "source-control-receipts");
}

function receiptName() {
  return createHash("sha256").update(identity().idempotencyKey).digest("hex") + ".json";
}

function identity(
  overrides: Partial<MutationReceiptIdentity> = {},
): MutationReceiptIdentity {
  return {
    workspaceId: "repo",
    operation: "git_push_branch",
    targetResource: "origin/feature/task3",
    canonicalArgumentsDigest: canonicalSourceControlArgumentsDigest({
      branch: "feature/task3",
      expectedLocalSha: "a".repeat(40),
    }),
    idempotencyKey: "persistent-task3-key",
    ...overrides,
  };
}

async function readTextOrUndefined(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

describe("FileMutationReceiptStore", () => {
  const linuxIt = process.platform === "linux" ? it : it.skip;

  linuxIt("fences the exact snapshot without resolving reserved or unknown receipts", async () => {
    const store = storeFor();
    const reserved = identity();
    const unknown = identity({ idempotencyKey: "unknown" });
    const done = identity({ idempotencyKey: "done" });
    await store.reserve(reserved);
    await store.reserve(unknown);
    await store.markExecuting(unknown);
    await store.markReconciliationRequired(unknown);
    await store.reserve(done);
    await store.markExecuting(done);
    await store.markCompleted(done, { ok: true });
    const inventory = await store.inventory();
    if (inventory.state !== "ready") throw new Error("Fixture inventory unavailable");
    const before = await store.snapshotForMigration(inventory.digest);

    await expect(store.fencedSnapshotForMigration(inventory.digest)).rejects.toThrow();
    const fenced = await store.fenceForMigration(inventory.digest);
    expect(fenced).toEqual(before);
    expect(await store.fencedSnapshotForMigration(inventory.digest)).toEqual(before);
    const reloaded = storeFor();
    expect(await reloaded.inventory()).toEqual(inventory);
    expect(await reloaded.snapshotForMigration(inventory.digest)).toEqual(before);
    expect(await reloaded.fencedSnapshotForMigration(inventory.digest)).toEqual(before);
    await expect(reloaded.fencedSnapshotForMigration("0".repeat(64))).rejects.toThrow();
    expect(await reloaded.fenceForMigration(inventory.digest)).toEqual(before);
    await expect(reloaded.fenceForMigration("0".repeat(64))).rejects.toThrow();
    await expect(store.markExecuting(reserved)).rejects.toThrow();
    await expect(reloaded.reserve(identity({ idempotencyKey: "new" }))).rejects.toThrow();
    await expect(reloaded.markCompleted(unknown, { ok: true })).rejects.toThrow();
    await expect(storeFor("repo", undefined, false).reserve(done)).rejects.toThrow();
    expect(await reloaded.snapshotForMigration(inventory.digest)).toEqual(before);
  });

  linuxIt("refuses to fence executing receipts or a stale inventory without disabling the writer", async () => {
    const store = storeFor();
    const pending = identity();
    await store.reserve(pending);
    const initial = await store.inventory();
    if (initial.state !== "ready") throw new Error("Fixture inventory unavailable");
    await store.markExecuting(pending);
    const executing = await store.inventory();
    if (executing.state !== "ready") throw new Error("Fixture inventory unavailable");
    await expect(store.fenceForMigration(initial.digest)).rejects.toThrow();
    await expect(store.fenceForMigration(executing.digest)).rejects.toThrow();
    await store.markReconciliationRequired(pending);
    const current = await store.inventory();
    if (current.state !== "ready") throw new Error("Fixture inventory unavailable");
    await expect(store.fenceForMigration(executing.digest)).rejects.toThrow();
    expect((await store.reserve(identity({ idempotencyKey: "another" }))).disposition).toBe("execute");
  });

  linuxIt("serializes retirement with a competing execution and refuses an independently held lease", async () => {
    const store = storeFor();
    const pending = identity();
    await store.reserve(pending);
    const inventory = await store.inventory();
    if (inventory.state !== "ready") throw new Error("Fixture inventory unavailable");
    const lock = path.join(await receiptDirectory(), ".receipt.lock");
    await new CampaignRunLease().run(lock, async () => {
      await expect(store.fenceForMigration(inventory.digest)).rejects.toThrow();
    });
    const [fence, execution] = await Promise.allSettled([
      store.fenceForMigration(inventory.digest),
      storeFor().markExecuting(pending),
    ]);
    expect([fence.status, execution.status].filter(status => status === "fulfilled")).toHaveLength(1);
    if (fence.status === "fulfilled") {
      expect(await store.snapshotForMigration(inventory.digest)).toEqual(fence.value);
      await expect(storeFor().reserve(identity({ idempotencyKey: "after-race" }))).rejects.toThrow();
    } else {
      expect(await store.get(pending.idempotencyKey)).toMatchObject({ state: "executing" });
    }
  });

  linuxIt("rejects post-fence corruption and never resumes the old writer", async () => {
    const store = storeFor();
    await store.reserve(identity());
    const inventory = await store.inventory();
    if (inventory.state !== "ready") throw new Error("Fixture inventory unavailable");
    await store.fenceForMigration(inventory.digest);
    const filename = path.join(await receiptDirectory(), receiptName());
    const original = await readFile(filename, "utf8");
    await writeFile(filename, original + "\n");
    expect((await store.inventory()).state).toBe("blocked");
    await expect(store.snapshotForMigration(inventory.digest)).rejects.toThrow();
    await expect(store.fencedSnapshotForMigration(inventory.digest)).rejects.toThrow();
    await expect(store.fenceForMigration(inventory.digest)).rejects.toThrow();
    await expect(store.reserve(identity({ idempotencyKey: "after-corruption" }))).rejects.toThrow();
  });

  it("returns only a complete stable snapshot for the expected inventory digest", async () => {
    const store = storeFor();
    const expected = identity();
    await store.reserve(expected);
    const filename = path.join(await receiptDirectory(), receiptName());
    const original = await readFile(filename);
    const inventory = await store.inventory();
    if (inventory.state !== "ready") throw new Error("Fixture inventory unavailable");

    const snapshot = await store.snapshotForMigration(inventory.digest);
    expect(snapshot).toMatchObject({
      workspaceId: "repo", layout: "external", digest: inventory.digest,
      files: [{ name: receiptName(), content: original }],
    });
    expect(await store.inventory()).toEqual(inventory);
    expect(await readFile(filename)).toEqual(original);

    await store.markExecuting(expected);
    await expect(store.snapshotForMigration(inventory.digest)).rejects.toThrow("GIT_RECEIPT_SNAPSHOT_UNAVAILABLE");
  });

  it("rejects a legacy snapshot with an unverified workspace identity", async () => {
    initializeGitRepository(workspaceRoot);
    await storeFor("old-scope", undefined, false).reserve(identity({ workspaceId: "old-scope" }));
    await expect(storeFor().snapshotForMigration("a".repeat(64))).rejects.toThrow("GIT_RECEIPT_SNAPSHOT_UNAVAILABLE");
    expect(await readdir(legacyDirectory())).toEqual([receiptName()]);
  });

  it("projects only the stable first legacy mismatch and never mutates its bytes or layout", async () => {
    initializeGitRepository(workspaceRoot);
    const previousWorkspace = "fixture-old-private";
    const repository = "fixture-owner/fixture-repository";
    const targetResource = "github:" + repository + ":pulls:feature->main";
    const old = identity({
      workspaceId: previousWorkspace, operation: "github_create_pull_request", targetResource,
    });
    await storeFor(previousWorkspace, undefined, false).reserve(old);
    const filename = path.join(legacyDirectory(), receiptName());
    const before = await readFile(filename);
    const store = storeFor();
    expect(await store.legacyOriginProbe(repository)).toEqual({
      state: "candidate",
      workspaceDigest: createHash("sha256").update(JSON.stringify(["receipt-origin-workspace-v1", previousWorkspace])).digest("hex"),
      operationTargetDigest: createHash("sha256").update(JSON.stringify(["receipt-origin-operation-target-v1", "githubCreatePullRequest", targetResource])).digest("hex"),
      canonicalRepository: repository, repositoryTarget: "matching",
    });
    expect(await readFile(filename)).toEqual(before);
    expect(await readdir(legacyDirectory())).toEqual([receiptName()]);
    expect(await store.inventory()).toEqual({
      state: "blocked", reason: "busy_or_inconsistent", diagnostic: "identity_mismatch",
      identityMismatch: { layout: "legacy", workspaceIdMismatch: true, filenameDigestMismatch: false },
    });
    expect((await store.legacyOriginProbe("other/repo")).repositoryTarget).toBe("divergent");
    await rename(filename, path.join(legacyDirectory(), "f".repeat(64) + ".json"));
    expect(await store.legacyOriginProbe(repository)).toEqual({ state: "no_eligible_receipt" });
  });

  it("reads the entire explicitly bound historical identity without rewriting any receipt", async () => {
    initializeGitRepository(workspaceRoot);
    const historicalId = "old-private-workspace";
    const repository = "fixture-owner/fixture-repository";
    const historical = storeFor(historicalId, undefined, false);
    const reserved = identity({ workspaceId: historicalId, idempotencyKey: "old-reserved",
      targetResource: "git:" + historicalId + ":." });
    const uncertain = identity({ workspaceId: historicalId, idempotencyKey: "old-uncertain",
      operation: "github_create_pull_request", targetResource: "github:" + repository + ":pulls:feature->main" });
    const completed = identity({ ...reserved, idempotencyKey: "old-completed" });
    await historical.reserve(reserved);
    await historical.reserve(uncertain);
    await historical.markExecuting(uncertain);
    await historical.markReconciliationRequired(uncertain);
    await historical.reserve(completed);
    await historical.markExecuting(completed);
    await historical.markCompleted(completed, { ok: true });
    const before = await Promise.all((await readdir(legacyDirectory())).sort().map(async name => ({
      name, content: await readFile(path.join(legacyDirectory(), name)),
    })));
    const approval = { workspaceDigest: createHash("sha256").update(JSON.stringify(["receipt-origin-workspace-v1", historicalId])).digest("hex"),
      canonicalRepository: repository };
    const current = storeFor();
    expect(await current.inventory()).toMatchObject({ state: "blocked", diagnostic: "identity_mismatch" });
    const inventory = await current.inspectHistoricalLegacyInventory(approval);
    expect(inventory).toMatchObject({ state: "ready", layout: "legacy", count: 3,
      counts: { reserved: 1, executing: 0, completed: 1, reconciliation_required: 1 } });
    if (inventory.state !== "ready") throw new Error("Missing fixture inventory");
    const snapshot = await current.snapshotForHistoricalLegacyRehearsal(approval, inventory.digest);
    expect(snapshot.workspaceId).toBe(historicalId);
    expect(snapshot.files).toEqual(before);
    expect(snapshot.layout).toBe("legacy");
    await expect(current.snapshotForMigration(inventory.digest)).rejects.toThrow();
    await expect(current.fencedSnapshotForMigration(inventory.digest)).rejects.toThrow();
    await expect(current.snapshotForHistoricalLegacyRehearsal(approval, "0".repeat(64))).rejects.toThrow();
    expect(await current.inspectHistoricalLegacyInventory({ ...approval, workspaceDigest: "0".repeat(64) })).toMatchObject({ state: "blocked" });
    expect(await current.inspectHistoricalLegacyInventory({ ...approval, canonicalRepository: "other/repo" })).toMatchObject({ state: "blocked" });
    expect(await Promise.all((await readdir(legacyDirectory())).sort().map(async name => ({
      name, content: await readFile(path.join(legacyDirectory(), name)),
    })))).toEqual(before);
    expect(await current.inventory()).toMatchObject({ state: "blocked", diagnostic: "identity_mismatch" });
  });

  it("refuses a mixed historical identity or bad filename even if an initial receipt matches", async () => {
    initializeGitRepository(workspaceRoot);
    const historicalId = "old-private-workspace";
    const historical = storeFor(historicalId, undefined, false);
    const prior = identity({ workspaceId: historicalId });
    await historical.reserve(prior);
    const approval = { workspaceDigest: createHash("sha256").update(JSON.stringify(["receipt-origin-workspace-v1", historicalId])).digest("hex"),
      canonicalRepository: "fixture-owner/fixture-repository" };
    const current = storeFor();
    const before = await current.inspectHistoricalLegacyInventory(approval);
    if (before.state !== "ready") throw new Error("Missing fixture inventory");
    const otherKey = "other-identity";
    const other = storeFor("another-old-id", undefined, false);
    await other.reserve(identity({ workspaceId: "another-old-id", idempotencyKey: otherKey }));
    expect(await current.inspectHistoricalLegacyInventory(approval)).toMatchObject({ state: "blocked", diagnostic: "identity_mismatch" });
    await expect(current.snapshotForHistoricalLegacyRehearsal(approval, before.digest)).rejects.toThrow();
    const segregated = await current.inspectUnattributedLegacyInventory();
    if (segregated.state !== "unattributed") throw new Error("Missing segregated inventory");
    expect(segregated.count).toBe(2);
    const snapshot = await current.snapshotForUnattributedLegacyRehearsal(segregated.digest);
    expect(snapshot.layout).toBe("unattributed-legacy");
    expect(snapshot).not.toHaveProperty("workspaceId");
    for (const file of snapshot.files) expect(file.content).toEqual(await readFile(path.join(legacyDirectory(), file.name)));
    expect(await current.inventory()).toMatchObject({ state: "blocked", diagnostic: "identity_mismatch" });
    await expect(current.snapshotForUnattributedLegacyRehearsal(before.digest)).rejects.toThrow();
    const anotherName = createHash("sha256").update(otherKey).digest("hex") + ".json";
    await rename(path.join(legacyDirectory(), anotherName), path.join(legacyDirectory(), "f".repeat(64) + ".json"));
    expect(await current.inspectUnattributedLegacyInventory()).toMatchObject({ state: "blocked", diagnostic: "identity_mismatch" });
    expect(await current.inspectHistoricalLegacyInventory(approval)).toMatchObject({ state: "blocked", diagnostic: "identity_mismatch" });
  });

  it("refuses an explicitly foreign Git workspace target under an otherwise approved historical identity", async () => {
    initializeGitRepository(workspaceRoot);
    const historicalId = "old-private-workspace";
    await storeFor(historicalId, undefined, false).reserve(identity({ workspaceId: historicalId, targetResource: "git:foreign-workspace:." }));
    const approval = { workspaceDigest: createHash("sha256").update(JSON.stringify(["receipt-origin-workspace-v1", historicalId])).digest("hex"),
      canonicalRepository: "fixture-owner/fixture-repository" };
    expect(await storeFor().inspectHistoricalLegacyInventory(approval)).toMatchObject({ state: "blocked", diagnostic: "identity_mismatch" });
  });

  it("keeps executing and changed historical receipts ineligible for rehearsal", async () => {
    initializeGitRepository(workspaceRoot);
    const historicalId = "old-private-workspace";
    const historical = storeFor(historicalId, undefined, false);
    const pending = identity({ workspaceId: historicalId });
    await historical.reserve(pending);
    const approval = { workspaceDigest: createHash("sha256").update(JSON.stringify(["receipt-origin-workspace-v1", historicalId])).digest("hex"),
      canonicalRepository: "fixture-owner/fixture-repository" };
    const current = storeFor();
    const initial = await current.inspectHistoricalLegacyInventory(approval);
    if (initial.state !== "ready") throw new Error("Missing fixture inventory");
    await historical.markExecuting(pending);
    const now = await current.inspectHistoricalLegacyInventory(approval);
    if (now.state !== "ready") throw new Error("Missing fixture inventory");
    expect(now.counts.executing).toBe(1);
    await expect(current.snapshotForHistoricalLegacyRehearsal(approval, initial.digest)).rejects.toThrow();
    await expect(current.snapshotForHistoricalLegacyRehearsal(approval, now.digest)).rejects.toThrow();
    const segregated = await current.inspectUnattributedLegacyInventory();
    if (segregated.state !== "unattributed") throw new Error("Missing segregated inventory");
    await expect(current.snapshotForUnattributedLegacyRehearsal(segregated.digest)).rejects.toThrow();
  });

  it("persists receipts outside the worktree and reloads completed replay", async () => {
    const store = storeFor();
    const expected = identity();

    await store.reserve(expected);
    await store.markExecuting(expected);
    await store.markCompleted(expected, {
      remote: "origin",
      branch: "feature/task3",
      localSha: "a".repeat(40),
      remoteSha: "a".repeat(40),
    });

    const directory = await receiptDirectory();
    const entries = await readdir(directory);
    expect(entries.filter((entry) => entry.endsWith(".json"))).toHaveLength(1);
    expect(entries.some((entry) => entry.includes(".tmp"))).toBe(false);

    const reloaded = storeFor();
    const replay = await reloaded.reserve(expected);
    expect(replay).toMatchObject({
      disposition: "replay_completed",
      receipt: {
        state: "completed",
        result: {
          branch: "feature/task3",
          remoteSha: "a".repeat(40),
        },
      },
    });
  });

  it("keeps the old layout until activation and supports rollback to the compatibility reader", async () => {
    initializeGitRepository(workspaceRoot);
    const expected = identity();
    const bridge = storeFor("repo", undefined, false);
    await bridge.reserve(expected);
    await bridge.markExecuting(expected);
    await bridge.markCompleted(expected, { branch: "feature/task3" });
    expect(await readTextOrUndefined(path.join(legacyDirectory(), receiptName()))).toBeDefined();
    expect(await readTextOrUndefined(path.join(await receiptDirectory(), receiptName()))).toBeUndefined();
    expect(await storeFor().reserve(expected)).toMatchObject({ disposition: "replay_completed" });
    expect(git(workspaceRoot, ["status", "--porcelain"]).trim()).toBe("");
    // The same live bridge instance must discover activation, not cache the old path.
    expect(await bridge.reserve(expected)).toMatchObject({ disposition: "replay_completed" });
    const afterActivation = identity({ idempotencyKey: "new-after-activation" });
    await storeFor().reserve(afterActivation);
    await storeFor().markExecuting(afterActivation);
    await storeFor().markCompleted(afterActivation, { branch: "feature/task3" });
    expect(await storeFor("repo", undefined, false).reserve(afterActivation))
      .toMatchObject({ disposition: "replay_completed" });
    expect(git(workspaceRoot, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("migrates a legacy completed receipt without leaving a dirty Git repository", async () => {
    initializeGitRepository(workspaceRoot);
    const store = storeFor();
    const expected = identity();
    await store.reserve(expected);
    await store.markExecuting(expected);
    await store.markCompleted(expected, { branch: "feature/task3" });
    const original = path.join(await receiptDirectory(), receiptName());
    const legacy = legacyDirectory();
    await mkdir(legacy, { recursive: true });
    await rename(original, path.join(legacy, receiptName()));
    expect(git(workspaceRoot, ["status", "--porcelain"]).trim()).not.toBe("");
    expect(await storeFor().reserve(expected)).toMatchObject({
      disposition: "replay_completed", receipt: { result: { branch: "feature/task3" } },
    });
    expect(git(workspaceRoot, ["status", "--porcelain"]).trim()).toBe("");
    expect(await readTextOrUndefined(original)).toBeDefined();
  });

  it("migrates on receipt lookup before branch synchronization checks repository cleanliness", async () => {
    initializeGitRepository(workspaceRoot);
    const expected = identity();
    const bridge = storeFor("repo", undefined, false);
    await bridge.reserve(expected);
    await bridge.markExecuting(expected);
    await bridge.markCompleted(expected, { branch: "feature/task3" });
    expect(git(workspaceRoot, ["status", "--porcelain"]).trim()).not.toBe("");

    // Exercise the production default, not the explicit test activation seam.
    const active = new FileMutationReceiptStore(workspaceRoot, { workspaceId: "repo", stateRoot });
    expect(await active.get("new-sync-invocation")).toBeUndefined();
    expect(git(workspaceRoot, ["status", "--porcelain"]).trim()).toBe("");
    expect(await active.get(expected.idempotencyKey)).toMatchObject({
      state: "completed", result: { branch: "feature/task3" },
    });
    await writeFile(path.join(workspaceRoot, "unrelated.txt"), "keep");
    expect(await active.get("another-sync-invocation")).toBeUndefined();
    expect(git(workspaceRoot, ["status", "--porcelain"]).trim()).toBe("?? unrelated.txt");
  });

  it("distinguishes a live cross-process receipt lease from a migration conflict", async () => {
    const store = storeFor();
    await store.get(identity().idempotencyKey);
    const lock = path.join(await receiptDirectory(), ".receipt.lock");
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    const active = new CampaignRunLease().run(lock, async () => {
      entered();
      await hold;
    });
    await started;
    try {
      const original = await readFile(lock, "utf8");
      await expect(store.reserve(identity())).rejects.toMatchObject({
        code: "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        details: { reason: "receipt_lease_unavailable", retryable: true },
      });
      expect(await readFile(lock, "utf8")).toBe(original);
    } finally {
      release();
      await active;
    }
    expect(await store.reserve(identity())).toMatchObject({ disposition: "execute" });
  });

  it("fails closed on a conflicting legacy receipt and preserves both copies", async () => {
    const expected = identity();
    await storeFor().reserve(expected);
    const original = path.join(await receiptDirectory(), receiptName());
    const legacy = legacyDirectory();
    await mkdir(legacy, { recursive: true });
    const conflicting = reserveMutationReceipt(undefined, identity({ targetResource: "other" })).receipt;
    await writeFile(path.join(legacy, receiptName()), JSON.stringify(conflicting));
    const originalContent = await readFile(original, "utf8");
    await expect(storeFor().get(expected.idempotencyKey)).rejects.toMatchObject({
      code: "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
    });
    await expect(storeFor().get(expected.idempotencyKey)).rejects.toMatchObject({
      details: { reason: "receipt_store_conflict", retryable: false },
    });
    expect(await readFile(original, "utf8")).toBe(originalContent);
    expect(await readTextOrUndefined(path.join(legacy, receiptName()))).toBeDefined();
  });

  it("resumes a claimed legacy directory without replaying completed mutations", async () => {
    const store = storeFor();
    const expected = identity();
    await store.reserve(expected);
    await store.markExecuting(expected);
    await store.markCompleted(expected, { branch: "feature/task3" });
    const original = path.join(await receiptDirectory(), receiptName());
    const claimed = legacyDirectory() + ".migrating";
    await mkdir(claimed, { recursive: true });
    await rename(original, path.join(claimed, receiptName()));
    expect(await storeFor().reserve(expected)).toMatchObject({ disposition: "replay_completed" });
    expect(await readTextOrUndefined(original)).toBeDefined();
  });

  it("does not migrate a receipt tracked by Git", async () => {
    initializeGitRepository(workspaceRoot);
    const expected = identity();
    const legacy = legacyDirectory();
    await mkdir(legacy, { recursive: true });
    const filename = path.join(legacy, receiptName());
    const content = JSON.stringify(reserveMutationReceipt(undefined, expected).receipt);
    await writeFile(filename, content);
    git(workspaceRoot, ["add", "-f", "--", path.relative(workspaceRoot, filename)]);
    await expect(storeFor().reserve(expected)).rejects.toMatchObject({
      code: "SOURCE_CONTROL_RECONCILIATION_REQUIRED",
    });
    expect(await readFile(filename, "utf8")).toBe(content);
  });

  it("rejects an aliased state root before creating any directory in the worktree", async () => {
    const alias = path.join(baseRoot, "workspace-alias");
    await symlink(workspaceRoot, alias, "junction");
    const store = new FileMutationReceiptStore(workspaceRoot, {
      workspaceId: "repo", stateRoot: path.join(alias, "misconfigured", "nested"), activateExternal: true,
    });
    await expect(store.reserve(identity())).rejects.toMatchObject({ code: "SOURCE_CONTROL_RECONCILIATION_REQUIRED" });
    expect(await readdir(workspaceRoot)).toEqual([]);
  });

  it("leaves unrelated files at the original legacy path and refuses the migration", async () => {
    const legacy = legacyDirectory();
    await mkdir(legacy, { recursive: true });
    await writeFile(path.join(legacy, "unrelated.txt"), "keep");
    await expect(storeFor().reserve(identity())).rejects.toMatchObject({ code: "SOURCE_CONTROL_RECONCILIATION_REQUIRED" });
    expect(await readFile(path.join(legacy, "unrelated.txt"), "utf8")).toBe("keep");
  });

  it("isolates workspaces sharing a state root and serializes across store instances", async () => {
    const expected = identity();
    const results = await Promise.all([storeFor().reserve(expected), storeFor().reserve(expected)]);
    expect(results.map((result) => result.disposition).sort()).toEqual(["execute", "reconciliation_required"]);
    expect(await storeFor("another").reserve(identity({ workspaceId: "another" })))
      .toMatchObject({ disposition: "execute" });
  });

  it("does not write receipts inside a repository even if state is misconfigured", async () => {
    const store = new FileMutationReceiptStore(workspaceRoot, {
      workspaceId: "repo", stateRoot: path.join(workspaceRoot, "misconfigured"),
    });
    await expect(store.reserve(identity())).rejects.toMatchObject({ code: "SOURCE_CONTROL_RECONCILIATION_REQUIRED" });
    expect(await readdir(workspaceRoot)).toEqual([]);
  });

  it("writes through a same-directory temporary file and atomic rename", async () => {
    const events: Array<{ kind: "write" | "rename"; from: string; to?: string }> = [];
    const operations: MutationReceiptFileOperations = {
      ensureDirectory: async (directory) => {
        await mkdir(directory, { recursive: true });
      },
      readText: readTextOrUndefined,
      writeText: async (filePath, content) => {
        events.push({ kind: "write", from: filePath });
        await writeFile(filePath, content, "utf8");
      },
      rename: async (from, to) => {
        events.push({ kind: "rename", from, to });
        await rename(from, to);
      },
      remove: async (filePath) => {
        await rm(filePath, { force: true });
      },
    };
    const store = storeFor("repo", operations);

    await store.reserve(identity());

    const writeEvent = events.find((event) => event.kind === "write");
    const renameEvent = events.find((event) => event.kind === "rename");
    expect(writeEvent).toBeDefined();
    expect(renameEvent).toBeDefined();
    expect(path.dirname(writeEvent!.from)).toBe(path.dirname(renameEvent!.to!));
    expect(writeEvent!.from).toMatch(/\.tmp-/u);
    expect(renameEvent!.from).toBe(writeEvent!.from);
    expect(renameEvent!.to).toMatch(/\.json$/u);
  });

  it("serializes concurrent reservations for the same idempotency key", async () => {
    const store = storeFor();
    const expected = identity();

    const reservations = await Promise.all([
      store.reserve(expected),
      store.reserve(expected),
    ]);

    expect(reservations.map((entry) => entry.disposition).sort()).toEqual([
      "execute",
      "reconciliation_required",
    ]);
  });

  it("never persists confirmation ids or credential-like completed results", async () => {
    const store = storeFor();
    const expected = identity();
    await store.reserve(expected);
    await store.markExecuting(expected);

    await expect(
      store.markCompleted(expected, {
        confirmationId: "opaque-grant",
        token: "top-secret",
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    await store.markCompleted(expected, {
      remote: "origin",
      branch: "feature/task3",
      localSha: "a".repeat(40),
      remoteSha: "a".repeat(40),
    });

    const directory = await receiptDirectory();
    const [fileName] = (await readdir(directory)).filter((entry) =>
      entry.endsWith(".json"),
    );
    const persisted = await readFile(path.join(directory, fileName!), "utf8");
    expect(persisted).not.toContain("confirmationId");
    expect(persisted).not.toContain("opaque-grant");
    expect(persisted).not.toContain("top-secret");
    expect(persisted.toLowerCase()).not.toContain("authorization");
  });
});


describe("read-only mutation receipt inventory", () => {
  it("distinguishes uninitialized from initialized and never creates the state root", async () => {
    expect(await storeFor().inventory()).toEqual({ state: "absent", count: 0 });
    expect(await readdir(baseRoot)).toEqual(["workspace"]);
    expect(await readdir(workspaceRoot)).toEqual([]);
  });

  it("reports a stable digest and state counts without returning private receipt data", async () => {
    const store = storeFor();
    const ids = [identity(), identity({ idempotencyKey:"private-executing" }), identity({ idempotencyKey:"private-unknown" })];
    for (const id of ids) await store.reserve(id);
    await store.markExecuting(ids[0]!);
    await store.markCompleted(ids[0]!, { branch: "non-exported-result" });
    await store.markExecuting(ids[1]!);
    await store.markExecuting(ids[2]!);
    await store.markReconciliationRequired(ids[2]!);
    const found = await store.inventory();
    expect(found).toMatchObject({state:"ready",layout:"external",count:3,digest:expect.stringMatching(/^[a-f0-9]{64}$/u),
      counts:{reserved:0,executing:1,completed:1,reconciliation_required:1}});
    expect(await store.inventory()).toEqual(found);
    expect(JSON.stringify(found)).not.toMatch(/private-executing|non-exported-result|persistent-task3-key/u);
  });

  it("reads the legacy layout without activating it, and blocks an unfinished layout transition", async () => {
    initializeGitRepository(workspaceRoot);
    const store = storeFor("repo", undefined, false);
    await store.reserve(identity());
    const dir = await receiptDirectory();
    expect(await storeFor().inventory()).toMatchObject({state:"ready",layout:"legacy",count:1});
    expect(await storeFor("different").inventory()).toEqual({
      state: "blocked", reason: "busy_or_inconsistent", diagnostic: "identity_mismatch",
      identityMismatch: { layout: "legacy", workspaceIdMismatch: true, filenameDigestMismatch: false },
    });
    expect(await readdir(dir)).toEqual([]);
    await rename(legacyDirectory(), legacyDirectory() + ".migrating");
    expect(await storeFor().inventory()).toEqual({
      state: "blocked", reason: "busy_or_inconsistent", diagnostic: "migration_incomplete",
    });
    expect(await readdir(dir)).toEqual([]);
  });

  it("does not take a held lease or accept a partial or mismatched inventory", async () => {
    const store = storeFor();
    await store.reserve(identity());
    const dir = await receiptDirectory();
    const lock = path.join(dir, ".receipt.lock");
    await new CampaignRunLease().run(lock, async () => {
      expect(await store.inventory()).toEqual({
        state: "blocked", reason: "busy_or_inconsistent", diagnostic: "lease_present",
      });
      expect(await readTextOrUndefined(lock)).toBeDefined();
    });
    const file = path.join(dir, receiptName());
    const original = await readFile(file, "utf8");
    await writeFile(file, "{");
    expect(await store.inventory()).toEqual({
      state: "blocked", reason: "busy_or_inconsistent", diagnostic: "invalid_receipt",
    });
    expect(await readFile(file, "utf8")).toBe("{");
    await writeFile(file, original);
    expect(await store.inventory()).toMatchObject({state:"ready",count:1});
    const filename = receiptName();
    const otherFile = path.join(dir, (filename[0] === "0" ? "1" : "0") + filename.slice(1));
    await rename(file, otherFile);
    expect(await store.inventory()).toEqual({
      state: "blocked", reason: "busy_or_inconsistent", diagnostic: "identity_mismatch",
      identityMismatch: { layout: "external", workspaceIdMismatch: false, filenameDigestMismatch: true },
    });
    const inconsistent = original.replace('"workspaceId":"repo"', '"workspaceId":"wrong"');
    await writeFile(otherFile, inconsistent);
    expect(await store.inventory()).toEqual({
      state: "blocked", reason: "busy_or_inconsistent", diagnostic: "identity_mismatch",
      identityMismatch: { layout: "external", workspaceIdMismatch: true, filenameDigestMismatch: true },
    });
    expect(await readFile(otherFile, "utf8")).toBe(inconsistent);
  });
});
