import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { GITHUB_OPERATION_WORKFLOWS, parseMutationReceipt } from "@vs-code-gpt/shared";
import { createOracleProtectedApprovalReader } from "../services/oracle-release-orchestrator/src/oracle-protected-approval-reader.ts";
import { FileMutationReceiptStore } from "../services/workspace-agent/dist/source-control/file-mutation-receipt-store.js";
import { HardenedGitProcessRunner } from "../services/workspace-agent/dist/source-control/git-process-runner.js";
import { parseGitHubRepositoryOrigin } from "../services/workspace-agent/dist/source-control/github-http-client.js";
import { openGitReceiptStaging } from "./oracle-update-migration-staging.mjs";

const workspaceId = "mcp-access-stack";
const canonicalRepository = "ifael/mcp-access-stack";
const approvalDirectory = "/etc/mcp-access-stack/git-receipt-rehearsal";
const pendingApprovalDirectory = "/etc/mcp-access-stack/git-receipt-reconciliation";
const pendingPurpose = "pending-receipt-reconciliation";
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

function validApproval(plan, operationId, host, now, purpose) {
  const requiredKeys = purpose === undefined ? keys : [...keys, "purpose"];
  return !!plan && typeof plan === "object" && Object.keys(plan).length === requiredKeys.length &&
    requiredKeys.every(key => Object.hasOwn(plan, key)) && plan.purpose === purpose && plan.operationId === operationId &&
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

async function withRestoredCopy(snapshot, inventory, scope, temporaryRoot, inspect) {
  let directory;
  let failure = "staging_unavailable";
  let result;
  try {
    directory = await mkdtemp(join(temporaryRoot, "mcp-git-receipt-rehearsal-"));
    const filename = join(directory, "recovery.sqlite");
    await writeFile(filename, "", { flag: "wx", mode: 0o600 });
    const db = new DatabaseSync(":memory:");
    try {
      openGitReceiptStaging(db, scope).importSnapshot(snapshot, inventory);
      await backup(db, filename);
    } finally {
      db.close();
    }
    failure = "restore_unavailable";
    const restored = new DatabaseSync(filename, { readOnly: true });
    try {
      const staging = openGitReceiptStaging(restored, scope, { readOnly: true });
      const { count, counts } = staging.verifySnapshot(inventory);
      if (!isDeepStrictEqual(counts, inventory.counts)) throw new Error("GIT_RECEIPT_COUNTS_MISMATCH");
      failure = "assessment_unavailable";
      result = inspect(staging, count, counts);
    } finally {
      restored.close();
    }
  } catch {
    // Only fixed phase codes leave the protected process, never exceptions.
    result = blocked(failure);
  } finally {
    if (directory !== undefined) {
      try {
        await rm(directory, { recursive: true, force: true });
      } catch {
        result = blocked("cleanup_unavailable");
      }
    }
  }
  return result;
}

async function verifyRestoredCopy(snapshot, inventory, scope, temporaryRoot) {
  return withRestoredCopy(snapshot, inventory, scope, temporaryRoot, (staging, count, counts) => {
    if (staging.assessPending(inventory).length !== count - counts.completed) {
      throw new Error("GIT_RECEIPT_COUNTS_MISMATCH");
    }
    return { status: "verified", count, counts, testedStates: testReplay(staging, snapshot, inventory) };
  });
}

function safeRef(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u.test(value) &&
    !value.includes("..") && !value.endsWith(".") &&
    value.split("/").every(part => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

function safeRoot(value) {
  return value === "." || (typeof value === "string" && value.startsWith(".worktrees/") &&
    safeRef(value.slice(".worktrees/".length)));
}

// Locators identify where to look, never whether an effect occurred. Reject
// arbitrary targets, other repositories, absolute paths and traversal.
function evidenceLocator({ operation, targetResource }) {
  const remote = /^github:([^:]+):(.+)$/u.exec(targetResource);
  if (remote) {
    if (remote[1].toLowerCase() !== canonicalRepository) return undefined;
    if (operation === "github_merge_pull_request" || operation === "github_close_pull_request") {
      const match = /^pull\/([1-9][0-9]{0,15})$/u.exec(remote[2]);
      if (match && Number.isSafeInteger(Number(match[1]))) return { kind: "github_pull", pullNumber: Number(match[1]) };
    } else if (operation === "github_create_pull_request") {
      const match = /^pulls:([^:]+)->([^:]+)$/u.exec(remote[2]);
      if (match && safeRef(match[1]) && safeRef(match[2])) return { kind: "github_pull_create", head: match[1], base: match[2] };
    } else if (operation === "github_workflow_operation") {
      const match = /^workflow\/([^:]+):operation\/(.+)$/u.exec(remote[2]);
      if (match && GITHUB_OPERATION_WORKFLOWS.includes(match[1]) && operationPattern.test(match[2])) {
        return { kind: "github_workflow", workflow: match[1], operationId: match[2] };
      }
    }
    return undefined;
  }
  if (!operation.startsWith("git_")) return undefined;
  const local = /^git:mcp-access-stack:([^:]+)(?::(.*))?$/u.exec(targetResource);
  if (!local || !safeRoot(local[1])) return undefined;
  const root = local[1];
  if (["git_create_worktree", "git_remove_worktree", "git_detach_worktree"].includes(operation)) {
    if (safeRoot(local[2]) && local[2] !== ".") return { kind: "git_worktree", root, destination: local[2] };
  } else if (operation === "git_delete_branch") {
    const match = /^(origin|local):refs\/heads\/(.+)$/u.exec(local[2] ?? "");
    if (match && safeRef(match[2])) return { kind: "git_branch", root, branch: match[2], scope: match[1] === "origin" ? "remote" : "local" };
  } else if (["git_push_branch", "git_sync_branch"].includes(operation)) {
    if (operation === "git_sync_branch") {
      const checkout = /^local:checkout:refs\/heads\/(.+)$/u.exec(local[2] ?? "");
      if (checkout && safeRef(checkout[1])) return { kind: "git_root", root };
    }
    const match = /^origin:refs\/heads\/(.+)$/u.exec(local[2] ?? "");
    if (match && safeRef(match[1])) return { kind: "git_branch", root, branch: match[1] };
  } else if (local[2] === undefined) {
    return { kind: "git_root", root };
  }
  return undefined;
}

async function describePendingReceipts(snapshot, inventory, scope, temporaryRoot) {
  return withRestoredCopy(snapshot, inventory, scope, temporaryRoot, (staging, count, counts) => {
    // The live inspection has no independently authenticated historical
    // corroboration source. Never substitute observations of current refs,
    // PRs or absent history for exact evidence. All such receipts stay blocked.
    const pending = staging.assessPending(inventory).map(row => {
      const receipt = parseMutationReceipt(JSON.parse(snapshot.files[row.slot - 1].content.toString("utf8")));
      if (receipt.state !== row.state || receipt.identity.operation !== row.operation) {
        throw new Error("GIT_RECEIPT_REPLAY_VERIFICATION_FAILED");
      }
      const locator = evidenceLocator(receipt.identity);
      return { ...row, ...(locator === undefined ? {} : { locator }) };
    });
    if (pending.length !== count - counts.completed) throw new Error("GIT_RECEIPT_COUNTS_MISMATCH");
    return { status: "inspected", scope, snapshotDigest: snapshot.digest, count, counts, pending };
  });
}

/** The callback sees receipt bytes only inside this protected host process. */
async function withApprovedOracleSnapshot(operationId, {
  readApproval, hostName = hostname, now = Date.now, temporaryRoot = "/tmp", gitExecutable,
}, purpose, inspect) {
  if (typeof operationId !== "string" || !operationPattern.test(operationId)) return blocked("approval_unavailable");
  let plan;
  let failure = "approval_unavailable";
  try {
    plan = await readApproval(operationId);
    if (!validApproval(plan, operationId, hostName(), now(), purpose)) return blocked("approval_unavailable");
    failure = "scope_unverified";
    const git = gitExecutable === undefined
      ? await HardenedGitProcessRunner.create()
      : new HardenedGitProcessRunner({ gitExecutable });
    if (!await scopeMatches(plan, git)) return blocked("scope_unverified");

    failure = "snapshot_unavailable";
    const store = new FileMutationReceiptStore(plan.workspaceRoot, { workspaceId, stateRoot: plan.stateRoot });
    const inventory = await store.inventory();
    if (inventory.state !== "ready" || inventory.layout !== "external" || inventory.count === 0) {
      return blocked("snapshot_unavailable");
    }
    const snapshot = await store.snapshotForMigration(inventory.digest);

    const stillApproved = async () => {
      const latest = await readApproval(operationId);
      return validApproval(latest, operationId, hostName(), now(), purpose) && isDeepStrictEqual(latest, plan);
    };
    failure = "approval_unavailable";
    if (!await stillApproved()) return blocked("approval_unavailable");
    failure = "verification_unavailable";
    const result = await inspect(snapshot, inventory, {
      source: "oracle", ownerId: plan.ownerId, repositoryId: plan.repositoryId,
      materializationId: plan.materializationId, hostId: plan.hostId, workspaceId,
    }, temporaryRoot);
    failure = "scope_unverified";
    if (!await scopeMatches(plan, git)) return blocked("scope_unverified");
    failure = "approval_unavailable";
    if (!await stillApproved()) return blocked("approval_unavailable");
    // Keep the legacy rehearsal's error contract; the pending report supports
    // more precise fixed diagnostics after its distinct approval.
    return purpose === undefined && result.status === "blocked"
      ? blocked("verification_unavailable") : result;
  } catch {
    return blocked(purpose === undefined ? "verification_unavailable" : failure);
  }
}

/** The old rehearsal approval cannot authorize the individual projection. */
export function rehearseOracleGitReceipts(operationId, options) {
  return withApprovedOracleSnapshot(operationId, options, undefined, verifyRestoredCopy);
}

/** Read-only evidence and staged replay report, bound to the snapshot digest.
 * No effect is executed, no production receipt state or writer is changed. */
export function inspectOraclePendingGitReceipts(operationId, options) {
  return withApprovedOracleSnapshot(operationId, options, pendingPurpose, describePendingReceipts);
}

if (import.meta.main) {
  const pending = process.argv.length === 4 && process.argv[2] === "--pending";
  const result = process.platform === "linux" && (pending || process.argv.length === 3)
    ? await (pending ? inspectOraclePendingGitReceipts : rehearseOracleGitReceipts)(process.argv[pending ? 3 : 2], {
      readApproval: createOracleProtectedApprovalReader(pending ? pendingApprovalDirectory : approvalDirectory),
      gitExecutable: "/usr/bin/git",
    })
    : blocked("approval_unavailable");
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exitCode = result.status === (pending ? "inspected" : "verified") ? 0 : 1;
}
