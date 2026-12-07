import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseMutationReceipt } from "@vs-code-gpt/shared";
import { createOracleProtectedApprovalReader } from "../services/oracle-release-orchestrator/dist/oracle-host-approval-source.js";
import { FileMutationReceiptStore } from "../services/workspace-agent/dist/source-control/file-mutation-receipt-store.js";
import { HardenedGitProcessRunner } from "../services/workspace-agent/dist/source-control/git-process-runner.js";
import { parseGitHubRepositoryOrigin } from "../services/workspace-agent/dist/source-control/github-http-client.js";
import { openGitReceiptStaging } from "./oracle-update-migration-staging.mjs";

const workspaceId = "mcp-access-stack";
const canonicalRepository = "ifael/mcp-access-stack";
const approvalDirectory = "/etc/mcp-access-stack/git-receipt-rehearsal";
const id = "[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const operationPattern = new RegExp("^" + id + "$", "u");
const identityPatterns = [
  ["ownerId", new RegExp("^usr_" + id + "$", "u")],
  ["repositoryId", new RegExp("^repo_" + id + "$", "u")],
  ["materializationId", new RegExp("^mat_" + id + "$", "u")],
];
const keys = ["operationId", "workspaceId", "hostId", "ownerId", "repositoryId", "materializationId",
  "workspaceRoot", "stateRoot", "issuedAtMs", "expiresAtMs"];
const approvalLifetimeMs = 30 * 60 * 1000;
const blocked = reason => ({ status: "blocked", reason });

function isCanonicalAbsolute(value) {
  return typeof value === "string" && isAbsolute(value) && resolve(value) === value;
}

function validApproval(plan, operationId, host, now) {
  return !!plan && typeof plan === "object" && Object.keys(plan).length === keys.length &&
    keys.every(key => Object.hasOwn(plan, key)) && plan.operationId === operationId &&
    plan.workspaceId === workspaceId && plan.hostId === workspaceId && host === workspaceId &&
    identityPatterns.every(([key, pattern]) => typeof plan[key] === "string" && pattern.test(plan[key])) &&
    isCanonicalAbsolute(plan.workspaceRoot) && isCanonicalAbsolute(plan.stateRoot) &&
    Number.isSafeInteger(plan.issuedAtMs) && Number.isSafeInteger(plan.expiresAtMs) &&
    plan.issuedAtMs <= now && now < plan.expiresAtMs && plan.expiresAtMs - plan.issuedAtMs <= approvalLifetimeMs;
}

async function scopeMatches(plan, git) {
  try {
    if (await realpath(plan.workspaceRoot) !== plan.workspaceRoot || await realpath(plan.stateRoot) !== plan.stateRoot ||
        await realpath(await git.showTopLevel(plan.workspaceRoot)) !== plan.workspaceRoot) return false;
    const { fetch, push } = await git.remoteUrls(plan.workspaceRoot, "origin");
    return fetch.length > 0 && push.length > 0 && [...fetch, ...push].every(
      remote => parseGitHubRepositoryOrigin(remote)?.toLowerCase() === canonicalRepository,
    );
  } catch {
    return false;
  }
}

function testReplay(staging, snapshot, inventory) {
  const tested = new Set();
  for (const file of snapshot.files) {
    const original = parseMutationReceipt(JSON.parse(file.content.toString("utf8")));
    if (tested.has(original.state)) continue;
    const replayed = staging.replay(original.identity, inventory);
    const expected = original.state === "completed" ? "replay_completed" : "reconciliation_required";
    if (replayed.disposition !== expected || !isDeepStrictEqual(replayed.receipt, original)) {
      throw new Error("GIT_RECEIPT_REPLAY_VERIFICATION_FAILED");
    }
    tested.add(original.state);
  }
  return [...tested].sort();
}

async function verifyRestoredCopy(snapshot, inventory, scope, temporaryRoot) {
  const directory = await mkdtemp(join(temporaryRoot, "mcp-git-receipt-rehearsal-"));
  try {
    const filename = join(directory, "recovery.sqlite");
    await writeFile(filename, "", { flag: "wx", mode: 0o600 });
    const db = new DatabaseSync(":memory:");
    try {
      openGitReceiptStaging(db, scope).importSnapshot(snapshot, inventory);
      await backup(db, filename);
    } finally {
      db.close();
    }
    const restored = new DatabaseSync(filename, { readOnly: true });
    try {
      const staging = openGitReceiptStaging(restored, scope, { readOnly: true });
      const { count, counts } = staging.verifySnapshot(inventory);
      if (!isDeepStrictEqual(counts, inventory.counts)) throw new Error("GIT_RECEIPT_COUNTS_MISMATCH");
      return { status: "verified", count, counts, testedStates: testReplay(staging, snapshot, inventory) };
    } finally {
      restored.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Execute only a separately enrolled host approval. This routine has no
 * network effect, transport for receipt bytes, or writer authority. */
export async function rehearseOracleGitReceipts(operationId, {
  readApproval, hostName = hostname, now = Date.now, temporaryRoot = "/tmp", gitExecutable,
}) {
  if (typeof operationId !== "string" || !operationPattern.test(operationId)) return blocked("approval_unavailable");
  let plan;
  try {
    plan = await readApproval(operationId);
    if (!validApproval(plan, operationId, hostName(), now())) return blocked("approval_unavailable");
    const git = gitExecutable === undefined
      ? await HardenedGitProcessRunner.create()
      : new HardenedGitProcessRunner({ gitExecutable });
    if (!await scopeMatches(plan, git)) return blocked("scope_unverified");

    const store = new FileMutationReceiptStore(plan.workspaceRoot, { workspaceId, stateRoot: plan.stateRoot });
    const inventory = await store.inventory();
    if (inventory.state !== "ready" || inventory.layout !== "external" || inventory.count === 0) {
      return blocked("snapshot_unavailable");
    }
    const snapshot = await store.snapshotForMigration(inventory.digest);

    const stillApproved = async () => {
      const latest = await readApproval(operationId);
      return validApproval(latest, operationId, hostName(), now()) && isDeepStrictEqual(latest, plan);
    };
    if (!await stillApproved()) return blocked("approval_unavailable");
    const result = await verifyRestoredCopy(snapshot, inventory, {
      source: "oracle", ownerId: plan.ownerId, repositoryId: plan.repositoryId,
      materializationId: plan.materializationId, hostId: plan.hostId, workspaceId,
    }, temporaryRoot);
    if (!await scopeMatches(plan, git)) return blocked("scope_unverified");
    return await stillApproved() ? result : blocked("approval_unavailable");
  } catch {
    return blocked("verification_unavailable");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = process.platform === "linux" && process.argv.length === 3
    ? await rehearseOracleGitReceipts(process.argv[2], {
      readApproval: createOracleProtectedApprovalReader(approvalDirectory), gitExecutable: "/usr/bin/git",
    })
    : blocked("approval_unavailable");
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exitCode = result.status === "verified" ? 0 : 1;
}
