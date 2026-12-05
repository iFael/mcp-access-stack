import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const sha = value => createHash("sha256").update(value).digest("hex");
const releasePattern = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9][A-Za-z0-9.-]*)?$/u;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const digestPattern = /^[0-9a-f]{64}$/u;
const refuse = code => { throw new Error(code); };
const validRelease = id => typeof id === "string" && id.length <= 64 && releasePattern.test(id) && !id.includes("..");
const validDigest = value => typeof value === "string" && digestPattern.test(value);
const validUuid = value => typeof value === "string" && uuidPattern.test(value);

async function statOrNull(file) {
  return lstat(file).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function physicalDirectory(dir) {
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(dir) !== dir) refuse("ARCHIVE_UNSAFE_DIRECTORY");
}

async function boundedFile(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024 || await realpath(file) !== file) {
    refuse("ARCHIVE_UNSAFE_FILE");
  }
  return readFile(file);
}

async function syncDirectory(dir) {
  const handle = await open(dir, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

async function atomicWrite(file, bytes) {
  const tmp = file + "." + randomUUID() + ".tmp";
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    await rename(tmp, file);
    await syncDirectory(path.dirname(file));
  } finally {
    await handle.close().catch(() => {});
    await unlink(tmp).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}

function normalizeInput(input) {
  if (!input || input.workspaceId !== "mcp-access-stack" || !validRelease(input.releaseId) ||
      !validDigest(input.manifestSha256) || !validDigest(input.expectedStateSha256) ||
      !validUuid(input.requestId) || !validUuid(input.operationId) ||
      Object.keys(input).length !== 6) refuse("ARCHIVE_INVALID_INPUT");
  return { workspaceId: input.workspaceId, releaseId: input.releaseId, manifestSha256: input.manifestSha256,
    expectedStateSha256: input.expectedStateSha256, requestId: input.requestId, operationId: input.operationId };
}

function assertState(state) {
  const validSlot = slot => slot && validRelease(slot.releaseId) && validDigest(slot.manifestSha256) &&
    typeof slot.materializedAt === "string" && Number.isFinite(Date.parse(slot.materializedAt));
  if (state.version !== 1 || !validSlot(state.active) ||
      !(state.previous === null || validSlot(state.previous)) ||
      !(state.candidate === null || validSlot(state.candidate)) ||
      typeof state.updatedAt !== "string" || !Number.isFinite(Date.parse(state.updatedAt))) refuse("ARCHIVE_INVALID_STATE");
}

async function checkManifest(releaseRoot, input) {
  await physicalDirectory(releaseRoot);
  const bytes = await boundedFile(path.join(releaseRoot, "linux-release-manifest.json"));
  const manifest = JSON.parse(bytes.toString("utf8"));
  if (sha(bytes) !== input.manifestSha256 || manifest.releaseId !== input.releaseId ||
      manifest.schemaVersion !== 1 || manifest.platform !== "linux-x64") refuse("ARCHIVE_MANIFEST_MISMATCH");
}

async function failedAttempt(stateRoot, input) {
  const runsRoot = path.join(stateRoot, "linux-cutover-runs");
  await physicalDirectory(runsRoot);
  let matched = null;
  for (const entry of await readdir(runsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !validUuid(entry.name)) refuse("ARCHIVE_UNRECONCILED_CUTOVER");
    const run = path.join(runsRoot, entry.name);
    const request = JSON.parse((await boundedFile(path.join(run, "request.json"))).toString("utf8"));
    if (request.schemaVersion !== 1 || request.requestId !== entry.name || !validRelease(request.releaseId)) {
      refuse("ARCHIVE_UNRECONCILED_CUTOVER");
    }
    if (request.releaseId !== input.releaseId) continue;
    const bytes = await boundedFile(path.join(run, "result.json"));
    const result = JSON.parse(bytes.toString("utf8"));
    if (result.schemaVersion !== 1 || result.requestId !== entry.name || result.releaseId !== input.releaseId ||
        result.status !== "failed" || result.recoveryVerified !== true ||
        !Number.isFinite(Date.parse(result.completedAt))) refuse("ARCHIVE_UNRECONCILED_CUTOVER");
    if (entry.name === input.requestId) {
      if (request.candidateManifestSha256 !== input.manifestSha256 ||
          request.expectedStateSha256 !== input.expectedStateSha256) refuse("ARCHIVE_ATTEMPT_MISMATCH");
      matched = sha(bytes);
    }
  }
  if (!matched) refuse("ARCHIVE_ATTEMPT_NOT_FOUND");
  return matched;
}

async function processReferences(releaseRoot) {
  const result = await promisify(execFile)("/usr/bin/ps", ["-eo", "args="], {
    timeout: 10000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8",
  });
  return result.stdout.includes(releaseRoot);
}

async function mountPoints() {
  const raw = await readFile("/proc/self/mountinfo", "utf8");
  return raw.split("\n").filter(Boolean).map(line => {
    const value = line.split(" ")[4];
    if (!value?.startsWith("/")) refuse("ARCHIVE_MOUNT_INSPECTION_FAILED");
    return value.replace(/\\([0-7]{3})/gu, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
  });
}

function receiptIdentity(receipt) {
  return { version: receipt.version, input: receipt.input, archivedAt: receipt.archivedAt,
    afterStateSha256: receipt.afterStateSha256, attemptReceiptSha256: receipt.attemptReceiptSha256 };
}

function validateReceipt(receipt, input) {
  if (receipt.version !== 1 || !["prepared", "archived"].includes(receipt.status) ||
      JSON.stringify(normalizeInput(receipt.input)) !== JSON.stringify(input) ||
      !Number.isFinite(Date.parse(receipt.archivedAt)) || !validDigest(receipt.afterStateSha256) ||
      !validDigest(receipt.attemptReceiptSha256)) refuse("ARCHIVE_RECEIPT_MISMATCH");
}

function resultFor(receipt, replayed) {
  const { input } = receipt;
  return { status: replayed ? "already_archived" : "archived", operationId: input.operationId,
    releaseId: input.releaseId, manifestSha256: input.manifestSha256, requestId: input.requestId,
    receiptSha256: sha(JSON.stringify(receiptIdentity(receipt))), stateSha256: receipt.afterStateSha256 };
}

async function acquirePruneFence(stateRoot, input, resume) {
  const file = path.join(stateRoot, "release-prune.lock");
  const marker = JSON.stringify({ type: "archive_release_candidate", input });
  let handle;
  try {
    handle = await open(file, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    // Only the caller holding the cross-process lifecycle flock can recover
    // this exact operation after process death. Never adopt a prune lock.
    if (!resume || (await boundedFile(file)).toString("utf8") !== marker) refuse("ARCHIVE_PRUNE_BUSY");
    return file;
  }
  try { await handle.writeFile(marker); await handle.sync(); }
  finally { await handle.close(); }
  await syncDirectory(stateRoot);
  return file;
}

/**
 * Called under the same Oracle lifecycle flock as prepare/cutover.
 * The archive receipt is durable before the candidate slot is cleared:
 * automatic and explicit retention must protect every receipt, even prepared.
 */
export async function archiveCandidate(root, rawInput, options = {}) {
  const input = normalizeInput(rawInput);
  root = path.resolve(root);
  const stateRoot = path.join(root, "state");
  const releasesRoot = path.join(root, "releases");
  const releaseRoot = path.join(releasesRoot, input.releaseId);
  const archivedPackagesRoot = path.join(root, "archived-releases");
  const archivedReleaseRoot = path.join(archivedPackagesRoot, input.releaseId);
  const archiveRoot = path.join(stateRoot, "release-candidate-archives");
  const receiptFile = path.join(archiveRoot, input.releaseId + ".json");
  const stateFile = path.join(stateRoot, "lifecycle-state.v1.json");
  await physicalDirectory(root);
  await physicalDirectory(stateRoot);
  await physicalDirectory(releasesRoot);
  const initial = await boundedFile(stateFile);
  const state = JSON.parse(initial.toString("utf8"));
  assertState(state);

  let receipt = null;
  if (await statOrNull(archiveRoot)) {
    await physicalDirectory(archiveRoot);
    if (await statOrNull(receiptFile)) {
      receipt = JSON.parse((await boundedFile(receiptFile)).toString("utf8"));
      validateReceipt(receipt, input);
    }
    // An operation ID cannot be reused for another release.
    for (const entry of await readdir(archiveRoot, { withFileTypes: true })) {
      if (entry.name.endsWith(".tmp")) continue; // An atomic write interrupted before publication.
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".json")) refuse("ARCHIVE_INVALID_RECEIPT");
      const existing = JSON.parse((await boundedFile(path.join(archiveRoot, entry.name))).toString("utf8"));
      const identity = normalizeInput(existing.input);
      validateReceipt(existing, identity);
      if (entry.name !== identity.releaseId + ".json" ||
          (identity.operationId === input.operationId && identity.releaseId !== input.releaseId)) refuse("ARCHIVE_OPERATION_CONFLICT");
    }
  }
  const stateSha = sha(initial);
  if (!receipt && (stateSha !== input.expectedStateSha256 || state.candidate?.releaseId !== input.releaseId ||
      state.candidate.manifestSha256 !== input.manifestSha256)) refuse("ARCHIVE_STATE_MISMATCH");
  if (await statOrNull(archivedPackagesRoot)) await physicalDirectory(archivedPackagesRoot);
  const sourceInfo = await statOrNull(releaseRoot);
  const archivedInfo = await statOrNull(archivedReleaseRoot);
  if (Boolean(sourceInfo) === Boolean(archivedInfo) || (archivedInfo && !receipt)) refuse("ARCHIVE_PACKAGE_LOCATION_CONFLICT");
  await checkManifest(archivedInfo ? archivedReleaseRoot : releaseRoot, input);
  if (state.active.releaseId === input.releaseId || state.previous?.releaseId === input.releaseId ||
      await realpath(path.join(root, "current")) !== path.join(releasesRoot, state.active.releaseId)) {
    refuse("ARCHIVE_ACTIVE_OR_PREVIOUS");
  }
  if (receipt?.status === "archived") {
    if (state.candidate?.releaseId === input.releaseId || !archivedInfo) refuse("ARCHIVE_RESTAGED");
    const fence = path.join(stateRoot, "release-prune.lock");
    if (options.resumeFence === true && await statOrNull(fence)) {
      const marker = JSON.stringify({ type: "archive_release_candidate", input });
      if ((await boundedFile(fence)).toString("utf8") === marker) {
        await unlink(fence);
        await syncDirectory(stateRoot);
      }
    }
    return resultFor(receipt, true);
  }
  const alreadyApplied = receipt && stateSha === receipt.afterStateSha256 && state.candidate === null;
  if (!alreadyApplied && (archivedInfo || stateSha !== input.expectedStateSha256 || state.candidate?.releaseId !== input.releaseId ||
      state.candidate.manifestSha256 !== input.manifestSha256)) refuse("ARCHIVE_STATE_MISMATCH");
  const attemptSha = await failedAttempt(stateRoot, input);
  if (receipt && receipt.attemptReceiptSha256 !== attemptSha) refuse("ARCHIVE_ATTEMPT_CHANGED");
  const assertUnused = async () => {
    if (await (options.processReferences ?? processReferences)(releaseRoot) ||
        (await (options.mountPoints ?? mountPoints)()).some(mount => mount === releaseRoot || mount.startsWith(releaseRoot + path.sep))) {
      refuse("ARCHIVE_CANDIDATE_IN_USE");
    }
  };
  if (!archivedInfo) await assertUnused();

  const fence = await acquirePruneFence(stateRoot, input, options.resumeFence === true);
  let complete = false;
  try {
    if (sha(await boundedFile(stateFile)) !== stateSha) refuse("ARCHIVE_STATE_CHANGED");
    await mkdir(archiveRoot, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    await physicalDirectory(archiveRoot);
    await syncDirectory(stateRoot);
    await mkdir(archivedPackagesRoot, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    await physicalDirectory(archivedPackagesRoot);
    await syncDirectory(root);
    if (sourceInfo && sourceInfo.dev !== (await lstat(archivedPackagesRoot)).dev) refuse("ARCHIVE_PACKAGE_FILESYSTEM_MISMATCH");
    if (!receipt) {
      const archivedAt = new Date().toISOString();
      const after = JSON.stringify({ ...state, candidate: null, updatedAt: archivedAt }) + "\n";
      receipt = { version: 1, status: "prepared", input, archivedAt, afterStateSha256: sha(after), attemptReceiptSha256: attemptSha };
      await atomicWrite(receiptFile, JSON.stringify(receipt) + "\n");
    }
    if (!alreadyApplied) {
      const after = JSON.stringify({ ...state, candidate: null, updatedAt: receipt.archivedAt }) + "\n";
      if (sha(after) !== receipt.afterStateSha256 || sha(await boundedFile(stateFile)) !== stateSha) refuse("ARCHIVE_STATE_CHANGED");
      await (options.persistState ?? atomicWrite)(stateFile, after);
    }
    if (sha(await boundedFile(stateFile)) !== receipt.afterStateSha256) refuse("ARCHIVE_STATE_NOT_PERSISTED");
    // Move only after the slot is durably cleared. The prepared receipt and
    // prune fence protect the package until the same operation completes.
    // Keeping it outside releases also protects it from older retention code.
    if (!archivedInfo) {
      await assertUnused();
      await checkManifest(releaseRoot, input);
      if (await statOrNull(archivedReleaseRoot)) refuse("ARCHIVE_PACKAGE_LOCATION_CONFLICT");
      await (options.movePackage ?? rename)(releaseRoot, archivedReleaseRoot);
      await syncDirectory(releasesRoot);
      await syncDirectory(archivedPackagesRoot);
    }
    if (await statOrNull(releaseRoot)) refuse("ARCHIVE_PACKAGE_LOCATION_CONFLICT");
    await checkManifest(archivedReleaseRoot, input);
    await atomicWrite(receiptFile, JSON.stringify({ ...receipt, status: "archived" }) + "\n");
    complete = true;
    return resultFor(receipt, Boolean(alreadyApplied));
  } finally {
    // An uncertain persistence outcome retains the fence. Only an exact
    // replay under the lifecycle lock can finish or remove it.
    if (complete || !receipt) {
      await unlink(fence);
      await syncDirectory(stateRoot);
    }
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.platform !== "linux" || process.argv.length !== 4) refuse("ARCHIVE_INVALID_INPUT");
    const result = await archiveCandidate(process.argv[2], JSON.parse(process.argv[3]), { resumeFence: true });
    console.log(JSON.stringify(result));
  } catch (error) {
    const reason = typeof error?.message === "string" && /^ARCHIVE_[A-Z_]+$/u.test(error.message)
      ? error.message : "ARCHIVE_RECONCILIATION_REQUIRED";
    console.log(JSON.stringify({ status: "refused", reason }));
  }
}
