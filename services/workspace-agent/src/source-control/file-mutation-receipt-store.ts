import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  AppError,
  markMutationReceiptCompleted,
  markMutationReceiptExecuting,
  markMutationReceiptReconciliationRequired,
  parseMutationReceipt,
  reserveMutationReceipt,
  type GitReceiptInventoryDiagnostic,
  type GitReceiptInventoryIdentityMismatch,
  type GitReceiptInventoryResult,
  type GitReceiptPendingOperation,
  type GitReceiptOriginProbeResult,
  type MutationReceipt,
  type MutationReceiptIdentity,
  type MutationReceiptReservation,
  type MutationReceiptStore,
} from "@vs-code-gpt/shared";
import { getDataDirectory } from "../audit-log.js";
import { isContained } from "../path-security.js";
import { HardenedGitProcessRunner } from "./git-process-runner.js";
import { CampaignRunLease } from "../campaign/campaign-run-lease.js";

export interface MutationReceiptFileOperations {
  ensureDirectory(directory: string): Promise<void>;
  readText(filePath: string): Promise<string | undefined>;
  writeText(filePath: string, content: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(filePath: string): Promise<void>;
}

export interface FileMutationReceiptStoreOptions {
  workspaceId: string;
  stateRoot?: string;
  /** Host-owned aggregate workspaces can contain an entire disk. */
  aggregate?: boolean;
  fileOperations?: MutationReceiptFileOperations;
  /** Test seam for the two-release receipt-format transition. */
  activateExternal?: boolean;
}

// The compatibility release must already be installed before activation.
// After activation, rollback requires a marker-aware reader/writer (the bridge
// release or later) using the same persistent state root and namespace lease.
const ACTIVATE_EXTERNAL_RECEIPTS = true;
const EXTERNAL_RECEIPTS_MARKER = "external-receipts-v1";
// Older marker-aware runtimes reject this value instead of reviving the writer.
const FENCED_RECEIPTS_MARKER = /^fenced-v1:([a-f0-9]{64})\n$/u;
const receiptQueues = new Map<string, Promise<unknown>>();
const receiptLease = new CampaignRunLease();

async function withReceiptLease<T>(lockPath: string, task: () => Promise<T>): Promise<T> {
  let entered = false;
  try {
    return await receiptLease.run(lockPath, () => {
      entered = true;
      return task();
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      // Only acquisition failure is retryable. An error after the callback
      // entered may follow a durable receipt transition; never hide it.
      if (!entered) throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED",
        "The source-control receipt lease is unavailable; retry acquisition without bypassing the lease.",
        { details: { reason: "receipt_lease_unavailable", retryable: true } });
      throw migrationConflict();
    }
    throw error;
  }
}

async function assertUntrackedLegacyDirectory(workspaceRoot: string): Promise<void> {
  // An enclosing worktree may use a .git directory or a linked-worktree file.
  let candidate = workspaceRoot;
  while (true) {
    if (await entryStat(path.join(candidate, ".git")) !== undefined) {
      const runner = await HardenedGitProcessRunner.create();
      const signal = AbortSignal.timeout(15000);
      if (await runner.hasTrackedPaths(workspaceRoot, ".runtime-private/source-control-receipts", signal) ||
          await runner.hasTrackedPaths(workspaceRoot, ".runtime-private/source-control-receipts.migrating", signal)) {
        throw migrationConflict();
      }
      return;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return;
    candidate = parent;
  }
}

function receiptDigest(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function comparablePath(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function migrationConflict(): AppError {
  return new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED",
    "The source-control receipt store cannot be safely reconciled; explicit reconciliation is required.",
    { details: { reason: "receipt_store_conflict", retryable: false } });
}

async function entryStat(filePath: string) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

// Resolve existing ancestors before creating any directories: Windows short
// names and junctions (and POSIX symlinks) can alias the worktree.
async function canonicalCreationPath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // A dangling link is not an absent directory.
    if (await entryStat(target) !== undefined) throw migrationConflict();
    const parent = path.dirname(target);
    if (parent === target) throw migrationConflict();
    return path.join(await canonicalCreationPath(parent), path.basename(target));
  }
}

async function assertDirectory(directory: string, conflict: () => Error = migrationConflict): Promise<boolean> {
  const entry = await entryStat(directory);
  if (entry === undefined) return false;
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw conflict();
  if (comparablePath(await realpath(directory)) !== comparablePath(directory)) throw conflict();
  return true;
}

async function readRegularReceipt(filePath: string): Promise<string | undefined> {
  const entry = await entryStat(filePath);
  if (entry === undefined) return undefined;
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1) throw migrationConflict();
  return readFile(filePath, "utf8");
}

function validateLegacyReceipt(name: string, content: string, workspaceId: string): void {
  try {
    const receipt = parseMutationReceipt(JSON.parse(content) as unknown);
    if (receipt.identity.workspaceId !== workspaceId ||
        name !== receiptDigest(receipt.identity.idempotencyKey) + ".json") throw migrationConflict();
  } catch {
    throw migrationConflict();
  }
}

async function publishMigratedReceipt(target: string, content: string): Promise<void> {
  const temporary = target + ".migration-" + process.pid + "-" + randomBytes(8).toString("hex");
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx", flush: true });
    // A hard link atomically claims an absent destination without overwriting a
    // receipt another runtime may have written. The temporary name is on the
    // destination volume, so cross-volume workspace imports work too.
    try {
      await link(temporary, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

async function migrateLegacyReceipts(workspaceRoot: string, destination: string, workspaceId: string): Promise<void> {
  const parent = path.join(workspaceRoot, ".runtime-private");
  const legacy = path.join(parent, "source-control-receipts");
  const claimed = legacy + ".migrating";
  if (!(await assertDirectory(parent))) return;
  const hasLegacy = await assertDirectory(legacy);
  const hasClaim = await assertDirectory(claimed);
  if (hasLegacy && hasClaim) throw migrationConflict();
  if (!hasLegacy && !hasClaim) return;
  await assertUntrackedLegacyDirectory(workspaceRoot);
  // Validate the entire source and destination before moving any directory.
  const sourceDirectory = hasLegacy ? legacy : claimed;
  const receipts: Array<{ name: string; content: string }> = [];
  for (const name of await readdir(sourceDirectory)) {
    if (!/^[a-f0-9]{64}\.json$/u.test(name)) throw migrationConflict();
    const content = await readRegularReceipt(path.join(sourceDirectory, name));
    if (content === undefined) throw migrationConflict();
    validateLegacyReceipt(name, content, workspaceId);
    receipts.push({ name, content });
  }
  for (const { name, content } of receipts) {
    const target = path.join(destination, name);
    const existing = await readRegularReceipt(target);
    if (existing !== undefined && existing !== content) throw migrationConflict();
  }
  if (hasLegacy) await rename(legacy, claimed);
  if (!(await assertDirectory(claimed)) || await entryStat(legacy) !== undefined) throw migrationConflict();
  const claimedNames = await readdir(claimed);
  if (claimedNames.length !== receipts.length) throw migrationConflict();
  for (const { name, content } of receipts) {
    if (await readRegularReceipt(path.join(claimed, name)) !== content) throw migrationConflict();
  }
  for (const { name, content } of receipts) {
    const target = path.join(destination, name);
    if (await readRegularReceipt(target) === undefined) await publishMigratedReceipt(target, content);
    if (await readRegularReceipt(target) !== content) throw migrationConflict();
  }
  if (await entryStat(legacy) !== undefined) throw migrationConflict();
  for (const { name, content } of receipts) {
    const source = path.join(claimed, name);
    if (await readRegularReceipt(source) !== content ||
        await readRegularReceipt(path.join(destination, name)) !== content) throw migrationConflict();
    await unlink(source);
  }
  await rmdir(claimed);
  if (await entryStat(legacy) !== undefined) throw migrationConflict();
}

const nodeFileOperations: MutationReceiptFileOperations = {
  ensureDirectory: async (directory) => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  },
  readText: async (filePath) => {
    return readRegularReceipt(filePath);
  },
  writeText: async (filePath, content) => {
    await writeFile(filePath, content, { encoding: "utf8", mode: 0o600, flag: "wx", flush: true });
  },
  rename: async (from, to) => {
    await rename(from, to);
  },
  remove: async (filePath) => {
    await rm(filePath, { force: true });
  },
};

export type MutationReceiptInventory =
  | { state: "absent"; count: 0 }
  | Extract<GitReceiptInventoryResult, { state: "blocked" }>
  | (Extract<GitReceiptInventoryResult, { state: "ready" }> & { digest: string });

interface ReceiptSnapshotFile {
  name: string;
  content: Buffer;
}

/** Private migration input. Keep the contents inside the trusted host. */
export interface MutationReceiptSnapshot {
  workspaceId: string;
  layout: "legacy" | "external";
  namespace: string;
  digest: string;
  files: readonly ReceiptSnapshotFile[];
}

const INVENTORY_MAX_FILES = 10_000;
const INVENTORY_MAX_BYTES = 512 * 1024;
const INVENTORY_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const RECEIPT_FILE = /^[a-f0-9]{64}\.json$/u;
const HISTORICAL_WORKSPACE_DIGEST = /^[a-f0-9]{64}$/u;
type ApprovedHistoricalIdentity = { workspaceDigest: string; canonicalRepository: string };
const historicalWorkspaceDigest = (workspaceId: string) => receiptDigest(JSON.stringify(["receipt-origin-workspace-v1", workspaceId]));

class ReceiptInventoryBlocked extends Error {
  constructor(
    readonly diagnostic: GitReceiptInventoryDiagnostic,
    readonly identityMismatch?: GitReceiptInventoryIdentityMismatch,
  ) {
    super(diagnostic);
  }
}

function assertInventoryDirectory(directory: string): Promise<boolean> {
  return assertDirectory(directory, () => new ReceiptInventoryBlocked("layout_conflict"));
}

async function inventoryNames(directory: string, allowMarker = false, heldLease = false): Promise<string[]> {
  if (!(await assertInventoryDirectory(directory))) throw new ReceiptInventoryBlocked("snapshot_changed");
  const dir = await opendir(directory);
  const names: string[] = [];
  for await (const child of dir) {
    if (!child.isFile() || child.isSymbolicLink()) throw new ReceiptInventoryBlocked("unexpected_entry");
    if (allowMarker && child.name === EXTERNAL_RECEIPTS_MARKER) continue;
    if (heldLease && child.name === ".receipt.lock") continue;
    if (!RECEIPT_FILE.test(child.name)) throw new ReceiptInventoryBlocked("unexpected_entry");
    if (names.length >= INVENTORY_MAX_FILES) throw new ReceiptInventoryBlocked("inventory_limit");
    names.push(child.name);
  }
  return names.sort();
}

async function boundedReceiptForInventory(filename: string, budget: number): Promise<Buffer> {
  const before = await lstat(filename, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size < 1n) {
    throw new ReceiptInventoryBlocked("unexpected_entry");
  }
  if (before.size > BigInt(Math.min(INVENTORY_MAX_BYTES, budget))) {
    throw new ReceiptInventoryBlocked("inventory_limit");
  }
  const same = (current: typeof before) => current.isFile() && current.nlink === 1n &&
    current.dev === before.dev && current.ino === before.ino && current.size === before.size &&
    current.mtimeNs === before.mtimeNs && current.ctimeNs === before.ctimeNs;
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!same(await handle.stat({ bigint: true }))) throw new ReceiptInventoryBlocked("snapshot_changed");
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== Number(before.size) || !same(await handle.stat({ bigint: true })) ||
        !same(await lstat(filename, { bigint: true }))) throw new ReceiptInventoryBlocked("snapshot_changed");
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

export class FileMutationReceiptStore implements MutationReceiptStore {
  private readonly fileOperations: MutationReceiptFileOperations;
  private namespacePromise: Promise<{ workspaceRoot: string; directory: string }> | undefined;

  constructor(
    private readonly workspaceRoot: string,
    private readonly options: FileMutationReceiptStoreOptions,
  ) {
    this.fileOperations = options.fileOperations ?? nodeFileOperations;
  }

  private async initialize(): Promise<{ workspaceRoot: string; directory: string }> {
    const workspaceRoot = await realpath(path.resolve(this.workspaceRoot));
    const stateRoot = path.resolve(this.options.stateRoot ?? getDataDirectory());
    if (!this.options.aggregate && (isContained(workspaceRoot, stateRoot) ||
        isContained(workspaceRoot, await canonicalCreationPath(stateRoot)))) throw migrationConflict();
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    const canonicalStateRoot = await realpath(stateRoot);
    if (!this.options.aggregate && isContained(workspaceRoot, canonicalStateRoot)) throw migrationConflict();
    // This private path segment is denied by workspace path security.
    const privateRoot = path.join(canonicalStateRoot, ".runtime-private");
    const parent = path.join(privateRoot, "source-control-receipt-state");
    await mkdir(privateRoot, { recursive: true, mode: 0o700 });
    await assertDirectory(privateRoot);
    const namespace = receiptDigest(JSON.stringify([this.options.workspaceId, comparablePath(workspaceRoot)]));
    const directory = path.join(parent, namespace);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await assertDirectory(parent);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await assertDirectory(directory);
    return { workspaceRoot, directory };
  }

  private namespace(): Promise<{ workspaceRoot: string; directory: string }> {
    this.namespacePromise ??= this.initialize().catch((error) => {
      this.namespacePromise = undefined;
      throw error;
    });
    return this.namespacePromise;
  }

  /** Called only while holding the shared namespace lease, including in the
   * compatibility release. Never cache the active layout across operations. */
  private async activeDirectory(workspaceRoot: string, directory: string): Promise<string> {
    const marker = path.join(directory, EXTERNAL_RECEIPTS_MARKER);
    const marked = await readRegularReceipt(marker);
    if (marked !== undefined && marked !== "1\n") throw migrationConflict();
    if (marked !== undefined || (this.options.activateExternal ?? ACTIVATE_EXTERNAL_RECEIPTS)) {
      // Publish the marker before moving the source. If migration stops midway,
      // both generations must resume/reconcile it, never recreate legacy state.
      if (marked === undefined) await writeFile(marker, "1\n", { encoding: "utf8", mode: 0o600, flag: "wx", flush: true });
      await migrateLegacyReceipts(workspaceRoot, directory, this.options.workspaceId);
      return directory;
    }
    // The old runtime has no marker support. Before activation, the legacy
    // directory is the sole receipt authority, not a dual-write mirror.
    if ((await readdir(directory)).some((entry) => /^[a-f0-9]{64}\.json$/u.test(entry))) throw migrationConflict();
    const parent = path.join(workspaceRoot, ".runtime-private");
    const legacy = path.join(parent, "source-control-receipts");
    if (await entryStat(legacy + ".migrating") !== undefined) throw migrationConflict();
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await assertDirectory(parent);
    await mkdir(legacy, { recursive: true, mode: 0o700 });
    await assertDirectory(legacy);
    return legacy;
  }

  /** Read only the first eligible mismatch, using the inventory's path and
   * snapshot checks. The public inventory never returns these projections. */
  async legacyOriginProbe(canonicalRepository: string): Promise<GitReceiptOriginProbeResult> {
    let identity: MutationReceiptIdentity | undefined;
    const result = await this.scanInventory(candidate => { identity = candidate; });
    if (!identity || result.state !== "blocked" || result.diagnostic !== "identity_mismatch") {
      return { state: result.state === "blocked" && result.diagnostic !== "identity_mismatch"
        ? "unavailable" : "no_eligible_receipt" };
    }
    const legacy = identity as MutationReceiptIdentity;
    const targetRepo = /^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?=:|$)/u.exec(legacy.targetResource)?.[1];
    const repositoryTarget = targetRepo === undefined ? "unproven" :
      targetRepo.toLowerCase() === canonicalRepository.toLowerCase() ? "matching" : "divergent";
    return {
      state: "candidate",
      workspaceDigest: historicalWorkspaceDigest(legacy.workspaceId),
      operationTargetDigest: receiptDigest(JSON.stringify(["receipt-origin-operation-target-v1",
        legacy.operation.replace(/_([a-z])/gu, (_, letter: string) => letter.toUpperCase()),
        legacy.targetResource])),
      canonicalRepository,
      repositoryTarget,
    };
  }

  /** Inspect the namespace without creating files, taking a lease or migrating. */
  async inventory({ includePendingOperations = false }: { includePendingOperations?: boolean } = {}): Promise<MutationReceiptInventory> {
    return this.scanInventory(undefined, undefined, includePendingOperations);
  }

  /** Private read-only inspection of an independently approved historical
   * workspace digest. The entire legacy set must match that one identity.
   * This never repairs, retires, or permits replay of the old writer. */
  async inspectHistoricalLegacyInventory(approval: ApprovedHistoricalIdentity): Promise<MutationReceiptInventory> {
    return this.scanInventory(undefined, undefined, false, undefined, undefined, { ...approval });
  }

  /** Only for a trusted offline rehearsal, never an activation proof.
   * Preserve the old identity, every filename and every byte verbatim. */
  async snapshotForHistoricalLegacyRehearsal(
    approval: ApprovedHistoricalIdentity, expectedDigest: string,
  ): Promise<MutationReceiptSnapshot> {
    let snapshot: MutationReceiptSnapshot | undefined;
    const inventory = await this.scanInventory(undefined, candidate => { snapshot = candidate; },
      false, undefined, undefined, { ...approval });
    if (inventory.state !== "ready" || inventory.layout !== "legacy" ||
        inventory.digest !== expectedDigest || inventory.counts.executing !== 0 || !snapshot) throw migrationConflict();
    return snapshot;
  }

  /** Private segregated inspection; this result is never an attributed inventory. */
  async inspectUnattributedLegacyInventory() {
    const result = await this.scanInventory(undefined, undefined, false, undefined, undefined, { unattributed: true });
    if (result.state !== "ready") return result;
    return { state: "unattributed" as const, count: result.count, counts: result.counts, digest: result.digest };
  }

  /** Offline quarantine rehearsal only. Deliberately incompatible with a migration snapshot. */
  async snapshotForUnattributedLegacyRehearsal(expectedDigest: string) {
    let snapshot: MutationReceiptSnapshot | undefined;
    const inventory = await this.scanInventory(undefined, candidate => { snapshot = candidate; },
      false, undefined, undefined, { unattributed: true });
    if (inventory.state !== "ready" || inventory.layout !== "legacy" ||
        inventory.digest !== expectedDigest || inventory.counts.executing !== 0 || !snapshot) throw migrationConflict();
    return { layout: "unattributed-legacy" as const, observedWorkspaceId: this.options.workspaceId,
      namespace: snapshot.namespace, digest: snapshot.digest, files: snapshot.files };
  }

  /** Prepare a copy for an offline rehearsal. A live cutover still needs a writer fence. */
  async snapshotForMigration(expectedDigest: string): Promise<MutationReceiptSnapshot> {
    let snapshot: MutationReceiptSnapshot | undefined;
    const inventory = await this.scanInventory(undefined, candidate => { snapshot = candidate; });
    if (inventory.state !== "ready" || inventory.digest !== expectedDigest || !snapshot) {
      throw new Error("GIT_RECEIPT_SNAPSHOT_UNAVAILABLE");
    }
    return snapshot;
  }

  /** Read back the durable fence and exact snapshot without acquiring a
   * write lease or creating a marker. An ordinary snapshot is not proof of retirement. */
  async fencedSnapshotForMigration(expectedDigest: string): Promise<MutationReceiptSnapshot> {
    // A marker written on another platform is not a verified durable fence.
    if (process.platform !== "linux" || !/^[a-f0-9]{64}$/u.test(expectedDigest)) throw migrationConflict();
    let snapshot: MutationReceiptSnapshot | undefined;
    const inventory = await this.scanInventory(undefined, candidate => { snapshot = candidate; },
      false, undefined, expectedDigest);
    if (inventory.state !== "ready" || inventory.digest !== expectedDigest ||
        inventory.counts.executing !== 0 || !snapshot) throw migrationConflict();
    return snapshot;
  }

  /**
   * Internal Oracle migration primitive, not a public capability or permission grant.
   * The caller must separately authorize retirement, quiesce admission and verify
   * outstanding external effects. Never use this as a replacement for that gate.
   * Under the same lease as reserve/markExecuting, bind the irreversible fence
   * to exact receipt bytes. Old marker-aware binaries fail closed on this value.
   */
  async fenceForMigration(expectedDigest: string): Promise<MutationReceiptSnapshot> {
    if (process.platform !== "linux" || !/^[a-f0-9]{64}$/u.test(expectedDigest)) {
      throw migrationConflict();
    }
    return this.withNamespaceLease(async (_workspaceRoot, directory) => {
      let snapshot: MutationReceiptSnapshot | undefined;
      const inventory = await this.scanInventory(undefined, candidate => { snapshot = candidate; }, false, directory);
      if (inventory.state !== "ready" || inventory.layout !== "external" ||
          inventory.digest !== expectedDigest || inventory.counts.executing !== 0 || !snapshot) {
        throw migrationConflict();
      }
      const marker = path.join(directory, EXTERNAL_RECEIPTS_MARKER);
      const fenced = "fenced-v1:" + expectedDigest + "\n";
      const current = await readRegularReceipt(marker);
      if (current !== "1\n" && current !== fenced) throw migrationConflict();
      if (current !== fenced) {
        const temporary = marker + ".fence-" + randomBytes(8).toString("hex");
        try {
          await writeFile(temporary, fenced, { encoding: "utf8", mode: 0o600, flag: "wx", flush: true });
          await rename(temporary, marker);
        } finally {
          await rm(temporary, { force: true });
        }
      }
      // Do not report retirement before the directory entry is durable.
      // An uncertain response can be reconciled against the same digest.
      const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
      try { await handle.sync(); } finally { await handle.close(); }
      return snapshot;
    });
  }

  private async scanInventory(
    onLegacyMismatch?: (identity: MutationReceiptIdentity) => void,
    onSnapshot?: (snapshot: MutationReceiptSnapshot) => void,
    includePendingOperations = false,
    heldLeaseDirectory?: string,
    requiredFenceDigest?: string,
    historical?: ApprovedHistoricalIdentity | { unattributed: true },
  ): Promise<MutationReceiptInventory> {
    try {
      const approvedHistory = historical && "workspaceDigest" in historical ? historical : undefined;
      const unattributed = historical !== undefined && "unattributed" in historical;
      if (historical && (heldLeaseDirectory !== undefined || requiredFenceDigest !== undefined)) {
        throw new ReceiptInventoryBlocked("identity_mismatch");
      }
      if (approvedHistory && (!HISTORICAL_WORKSPACE_DIGEST.test(approvedHistory.workspaceDigest) ||
          approvedHistory.workspaceDigest === historicalWorkspaceDigest(this.options.workspaceId) ||
          !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(approvedHistory.canonicalRepository) ||
          approvedHistory.canonicalRepository.length > 201)) {
        throw new ReceiptInventoryBlocked("identity_mismatch");
      }
      const workspaceRoot = await realpath(path.resolve(this.workspaceRoot));
      const stateRoot = path.resolve(this.options.stateRoot ?? getDataDirectory());
      const canonicalState = await canonicalCreationPath(stateRoot);
      if (!this.options.aggregate && (isContained(workspaceRoot, stateRoot) ||
          isContained(workspaceRoot, canonicalState))) throw new ReceiptInventoryBlocked("layout_conflict");
      const privateRoot = path.join(canonicalState, ".runtime-private");
      const externalParent = path.join(privateRoot, "source-control-receipt-state");
      const namespace = receiptDigest(JSON.stringify([this.options.workspaceId, comparablePath(workspaceRoot)]));
      const external = path.join(externalParent, namespace);
      const legacyParent = path.join(workspaceRoot, ".runtime-private");
      const legacy = path.join(legacyParent, "source-control-receipts");

      // Only fenceForMigration passes its own lease directory, never an external caller.
      const heldLease = heldLeaseDirectory === external;
      if (heldLeaseDirectory !== undefined && !heldLease) throw new ReceiptInventoryBlocked("layout_conflict");
      const layout = async () => {
        const legacyExists = await assertInventoryDirectory(legacyParent) && await assertInventoryDirectory(legacy);
        if (await entryStat(legacy + ".migrating")) throw new ReceiptInventoryBlocked("migration_incomplete");
        const externalExists = await assertInventoryDirectory(privateRoot) &&
          await assertInventoryDirectory(externalParent) && await assertInventoryDirectory(external);
        if (externalExists && ((!heldLease && await entryStat(path.join(external, ".receipt.lock"))) ||
            await entryStat(path.join(external, ".receipt.lock.recovery.lock")))) {
          throw new ReceiptInventoryBlocked("lease_present");
        }
        const markerFile = path.join(external, EXTERNAL_RECEIPTS_MARKER);
        const marker = externalExists && await entryStat(markerFile) !== undefined;
        if (marker) {
          const value = (await boundedReceiptForInventory(markerFile, 75)).toString("utf8");
          if (legacyExists || (value !== "1\n" && !FENCED_RECEIPTS_MARKER.test(value))) {
            throw new ReceiptInventoryBlocked("layout_conflict");
          }
          return value === "1\n" ? "external" as const : value;
        }
        // During the compatibility release an empty external namespace can
        // coexist with legacy; any files without a marker make it ambiguous.
        if (externalExists && (await inventoryNames(external)).length !== 0) {
          throw new ReceiptInventoryBlocked("layout_conflict");
        }
        return legacyExists ? "legacy" as const : "absent" as const;
      };

      const initialLayout = await layout();
      if (historical && initialLayout !== "legacy") throw new ReceiptInventoryBlocked("layout_conflict");
      const fenceDigest = FENCED_RECEIPTS_MARKER.exec(initialLayout)?.[1];
      if (requiredFenceDigest !== undefined && fenceDigest !== requiredFenceDigest) {
        throw new ReceiptInventoryBlocked("snapshot_changed");
      }
      const mode = initialLayout === "absent" || initialLayout === "legacy" ? initialLayout : "external";
      if (mode === "absent") {
        if (await layout() !== initialLayout) throw new ReceiptInventoryBlocked("snapshot_changed");
        return { state: "absent", count: 0 };
      }
      const dir = mode === "external" ? external : legacy;
      const scan = async (captureFiles = false, collectPendingOperations = false): Promise<{
        count: number; counts: Record<MutationReceipt["state"], number>; digest: string;
        files: ReceiptSnapshotFile[];
        pendingByOperation?: GitReceiptPendingOperation[];
        mismatch?: MutationReceiptIdentity;
        historicalWorkspaceId?: string;
      }> => {
        const names = await inventoryNames(dir, mode === "external", heldLease && mode === "external");
        const hashes: string[] = [];
        const files: ReceiptSnapshotFile[] = [];
        const pending = collectPendingOperations ? new Map<MutationReceiptIdentity["operation"], GitReceiptPendingOperation>() : undefined;
        const counts = { reserved: 0, executing: 0, completed: 0, reconciliation_required: 0 };
        let budget = INVENTORY_MAX_TOTAL_BYTES;
        let historicalWorkspaceId: string | undefined;
        let sawMismatch = false;
        for (const name of names) {
          const content = await boundedReceiptForInventory(path.join(dir, name), budget);
          budget -= content.length;
          let receipt: MutationReceipt;
          try { receipt = parseMutationReceipt(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content)) as unknown); }
          catch { throw new ReceiptInventoryBlocked("invalid_receipt"); }
          const workspaceIdMismatch = receipt.identity.workspaceId !== this.options.workspaceId;
          const filenameDigestMismatch = name !== receiptDigest(receipt.identity.idempotencyKey) + ".json";
          if (unattributed) {
            if (filenameDigestMismatch) throw new ReceiptInventoryBlocked("identity_mismatch", { layout: mode, workspaceIdMismatch, filenameDigestMismatch });
            sawMismatch ||= workspaceIdMismatch;
          } else if (approvedHistory) {
            // Never infer a historical workspace from the first file alone.
            // An explicitly foreign GitHub target makes this set ineligible.
            const origin = /^github:([^:]+)(?=:|$)/u.exec(receipt.identity.targetResource)?.[1];
            if (!workspaceIdMismatch || filenameDigestMismatch ||
                historicalWorkspaceDigest(receipt.identity.workspaceId) !== approvedHistory.workspaceDigest ||
                (historicalWorkspaceId !== undefined && historicalWorkspaceId !== receipt.identity.workspaceId) ||
                (receipt.identity.operation.startsWith("github_") && origin?.toLowerCase() !== approvedHistory.canonicalRepository.toLowerCase()) ||
                (receipt.identity.operation.startsWith("git_") && receipt.identity.targetResource.startsWith("git:") &&
                  !receipt.identity.targetResource.startsWith("git:" + receipt.identity.workspaceId + ":"))) {
              throw new ReceiptInventoryBlocked("identity_mismatch", { layout: mode, workspaceIdMismatch, filenameDigestMismatch });
            }
            historicalWorkspaceId = receipt.identity.workspaceId;
          } else if (workspaceIdMismatch || filenameDigestMismatch) {
            if (onLegacyMismatch && mode === "legacy" && workspaceIdMismatch && !filenameDigestMismatch) {
              // The prefix and the first mismatching receipt must remain stable
              // across both scans. Do not continue past an untrusted identity.
              hashes.push(name + ":" + createHash("sha256").update(content).digest("hex"));
              if (JSON.stringify(names) !== JSON.stringify(await inventoryNames(dir))) {
                throw new ReceiptInventoryBlocked("snapshot_changed");
              }
              return { count: names.length, counts,
                digest: receiptDigest(JSON.stringify([namespace, names, hashes])),
                mismatch: receipt.identity, files };
            }
            throw new ReceiptInventoryBlocked("identity_mismatch", {
              layout: mode, workspaceIdMismatch, filenameDigestMismatch,
            });
          }
          counts[receipt.state]++;
          if (pending && receipt.state !== "completed") {
            const operation = receipt.identity.operation;
            const operationCounts = pending.get(operation) ?? {
              operation, reserved: 0, executing: 0, reconciliation_required: 0,
            };
            operationCounts[receipt.state]++;
            pending.set(operation, operationCounts);
          }
          hashes.push(name + ":" + createHash("sha256").update(content).digest("hex"));
          if (captureFiles) files.push({ name, content });
        }
        if (JSON.stringify(names) !== JSON.stringify(await inventoryNames(dir, mode === "external", heldLease && mode === "external"))) {
          throw new ReceiptInventoryBlocked("snapshot_changed");
        }
        if ((approvedHistory && historicalWorkspaceId === undefined) || (unattributed && !sawMismatch)) throw new ReceiptInventoryBlocked("identity_mismatch");
        const pendingByOperation = pending && [...pending.values()].sort((a, b) => a.operation.localeCompare(b.operation));
        return {
          count: names.length, counts, digest: receiptDigest(JSON.stringify([namespace, hashes])), files,
          ...(pendingByOperation === undefined ? {} : { pendingByOperation }),
          ...(historicalWorkspaceId === undefined ? {} : { historicalWorkspaceId }),
        };
      };

      const first = await scan();
      if (requiredFenceDigest !== undefined) {
        // Readback can follow an interrupted rename before directory fsync.
        // Finish durability on the already existing marker and directory,
        // without creating state or granting permission to retire a writer.
        const marker = await open(path.join(external, EXTERNAL_RECEIPTS_MARKER), constants.O_RDONLY | constants.O_NOFOLLOW);
        try { await marker.sync(); } finally { await marker.close(); }
        const directory = await open(external, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { await directory.sync(); } finally { await directory.close(); }
      }
      if (await layout() !== initialLayout) throw new ReceiptInventoryBlocked("snapshot_changed");
      const second = await scan(onSnapshot !== undefined, includePendingOperations);
      if (first.digest !== second.digest || first.historicalWorkspaceId !== second.historicalWorkspaceId || await layout() !== initialLayout ||
          (fenceDigest !== undefined && fenceDigest !== second.digest)) throw new ReceiptInventoryBlocked("snapshot_changed");
      if (second.mismatch) {
        if (!first.mismatch || !onLegacyMismatch) throw new ReceiptInventoryBlocked("snapshot_changed");
        onLegacyMismatch(second.mismatch);
        throw new ReceiptInventoryBlocked("identity_mismatch", {
          layout: "legacy", workspaceIdMismatch: true, filenameDigestMismatch: false,
        });
      }
      if (first.mismatch) throw new ReceiptInventoryBlocked("snapshot_changed");
      onSnapshot?.({
        workspaceId: second.historicalWorkspaceId ?? this.options.workspaceId, layout: mode, namespace, digest: second.digest, files: second.files,
      });
      return {
        state: "ready", layout: mode, count: second.count, counts: second.counts, digest: second.digest,
        ...(second.pendingByOperation === undefined ? {} : { pendingByOperation: second.pendingByOperation }),
      };
    } catch (error) {
      if (error instanceof ReceiptInventoryBlocked) {
        return {
          state: "blocked",
          reason: "busy_or_inconsistent",
          diagnostic: error.diagnostic,
          ...(error.identityMismatch ? { identityMismatch: error.identityMismatch } : {}),
        };
      }
      const errno = (error as NodeJS.ErrnoException)?.code;
      return { state: "blocked", reason: errno === "EACCES" || errno === "EPERM" || errno === "EIO" ?
        "inaccessible" : "busy_or_inconsistent" };
    }
  }

  async reserve(
    identity: MutationReceiptIdentity,
  ): Promise<MutationReceiptReservation> {
    return this.serialize(async (directory) => {
      const existing = await this.readReceipt(directory, identity.idempotencyKey);
      const reservation = reserveMutationReceipt(existing, identity);
      if (reservation.disposition === "execute") {
        await this.writeReceipt(directory, reservation.receipt);
      }
      return reservation;
    });
  }

  async markExecuting(identity: MutationReceiptIdentity): Promise<MutationReceipt> {
    return this.serialize(async (directory) => {
      const receipt = markMutationReceiptExecuting(
        await this.readReceipt(directory, identity.idempotencyKey),
        identity,
      );
      await this.writeReceipt(directory, receipt);
      return receipt;
    });
  }

  async markReconciliationRequired(
    identity: MutationReceiptIdentity,
  ): Promise<MutationReceipt> {
    return this.serialize(async (directory) => {
      const receipt = markMutationReceiptReconciliationRequired(
        await this.readReceipt(directory, identity.idempotencyKey),
        identity,
      );
      await this.writeReceipt(directory, receipt);
      return receipt;
    });
  }

  async markCompleted(
    identity: MutationReceiptIdentity,
    result: unknown,
  ): Promise<MutationReceipt> {
    return this.serialize(async (directory) => {
      const receipt = markMutationReceiptCompleted(
        await this.readReceipt(directory, identity.idempotencyKey),
        identity,
        result,
      );
      await this.writeReceipt(directory, receipt);
      return receipt;
    });
  }

  async get(idempotencyKey: string): Promise<MutationReceipt | undefined> {
    return this.serialize((directory) => this.readReceipt(directory, idempotencyKey));
  }

  private async readReceipt(
    directory: string,
    idempotencyKey: string,
  ): Promise<MutationReceipt | undefined> {
    const serialized = await this.fileOperations.readText(
      this.receiptPath(directory, idempotencyKey),
    );
    if (serialized === undefined) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(serialized) as unknown;
    } catch (error) {
      throw new Error("Persisted source-control mutation receipt is invalid JSON.", {
        cause: error,
      });
    }
    const receipt = parseMutationReceipt(parsed);
    if (receipt.identity.workspaceId !== this.options.workspaceId ||
        receipt.identity.idempotencyKey !== idempotencyKey) throw migrationConflict();
    return receipt;
  }

  private async writeReceipt(directory: string, receipt: MutationReceipt): Promise<void> {
    if (receipt.identity.workspaceId !== this.options.workspaceId) throw migrationConflict();
    const targetPath = this.receiptPath(directory, receipt.identity.idempotencyKey);
    await this.fileOperations.ensureDirectory(path.dirname(targetPath));
    const temporaryPath = `${targetPath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
    const content = `${JSON.stringify(parseMutationReceipt(receipt))}\n`;
    try {
      await this.fileOperations.writeText(temporaryPath, content);
      await this.fileOperations.rename(temporaryPath, targetPath);
    } catch (error) {
      try {
        await this.fileOperations.remove(temporaryPath);
      } catch {}
      throw error;
    }
  }

  private receiptPath(directory: string, idempotencyKey: string): string {
    return path.join(directory, receiptDigest(idempotencyKey) + ".json");
  }

  private async serialize<T>(operation: (directory: string) => Promise<T>): Promise<T> {
    return this.withNamespaceLease(async (workspaceRoot, directory) => {
      const active = await this.activeDirectory(workspaceRoot, directory);
      if (!(await assertDirectory(active))) throw migrationConflict();
      return operation(active);
    });
  }

  private async withNamespaceLease<T>(operation: (workspaceRoot: string, directory: string) => Promise<T>): Promise<T> {
    const { workspaceRoot, directory } = await this.namespace();
    const previous = receiptQueues.get(directory) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(async () => {
      if (!(await assertDirectory(directory))) throw migrationConflict();
      return withReceiptLease(path.join(directory, ".receipt.lock"), () => operation(workspaceRoot, directory));
    });
    receiptQueues.set(directory, current);
    return current.finally(() => {
      if (receiptQueues.get(directory) === current) receiptQueues.delete(directory);
    });
  }
}
