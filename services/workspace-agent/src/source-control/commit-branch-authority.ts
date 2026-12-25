import type { DatabaseSync } from "node:sqlite";
import type { OperationContext } from "@vs-code-gpt/shared";
import { commitPurpose, commitRepo, commitRepoId, commitWorkspace, gitId, object, requireCommit, sha256, type CommitPlan } from "./commit-branch-plan.js";
import type { ValidationInstallation } from "./github-http-client.js";

export const operationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export interface CommitBranchHost {
  ownerId: string;
  repositoryId: number;
  enrollmentId: string;
  enrollmentRevision: string;
  database: DatabaseSync;
  installation: ValidationInstallation;
  assertDurable(): void;
  assertCurrent(): Promise<void>;
  readApproval(operationId: string): Promise<unknown>;
}

const keys = ["purpose", "operationId", "revision", "decision", "workspaceId", "repository", "repositoryId",
  "ownerScope", "authenticatedActorId", "enrollmentId", "enrollmentRevision", "ref", "baseSha", "treeSha",
  "manifest", "issuedAtMs", "expiresAtMs"] as const;

// The protected issuer writes the decision and preallocates one row per operation.
// Admission is a single SQLite CAS. The host never mints an approval or resets it.
// A bound SHA is an execution checkpoint, never authority to issue another POST.
export async function authorizeCommitBranch(host: CommitBranchHost, plan: CommitPlan, context: OperationContext) {
  const { ownerId, repositoryId, database: db, enrollmentId, enrollmentRevision } = host;
  const { operationId, branch, manifest, baseSha, treeSha } = plan;
  const owner = "user:" + ownerId;
  const requestDeadline = context.deadline ? Date.parse(context.deadline.deadlineAt) : Infinity;
  requireCommit(ownerId.startsWith("usr_") && operationIdPattern.test(ownerId.slice(4)) &&
    repositoryId === commitRepoId && context.ownerScope === owner &&
    [enrollmentId, enrollmentRevision, operationId].every(value => operationIdPattern.test(value)) &&
    !context.signal?.aborted && Date.now() < requestDeadline);

  async function current() {
    await host.assertCurrent();
    const a = object(await host.readApproval(operationId));
    const { issuedAtMs, expiresAtMs } = a;
    requireCommit(Object.keys(a).length === keys.length && keys.every(key => Object.hasOwn(a, key)) &&
      a.purpose === commitPurpose && a.operationId === operationId && a.decision === "approved" &&
      typeof a.revision === "string" && operationIdPattern.test(a.revision) &&
      a.workspaceId === commitWorkspace && a.repository === commitRepo && a.repositoryId === repositoryId &&
      a.ownerScope === owner && a.authenticatedActorId === ownerId && a.enrollmentId === enrollmentId &&
      a.enrollmentRevision === enrollmentRevision && a.ref === "refs/heads/" + branch && a.baseSha === baseSha &&
      a.treeSha === treeSha && a.manifest === manifest && !context.signal?.aborted &&
      typeof issuedAtMs === "number" && Number.isSafeInteger(issuedAtMs) && issuedAtMs <= Date.now() &&
      typeof expiresAtMs === "number" && Number.isSafeInteger(expiresAtMs) &&
      expiresAtMs > issuedAtMs && expiresAtMs - issuedAtMs <= 30 * 60_000, "COMMIT_APPROVAL_REQUIRED");
    return { digest: sha256(JSON.stringify(keys.map(k => a[k]))), expiresAtMs };
  }
  const { digest, expiresAtMs } = await current();

  function state() {
    host.assertDurable();
    const row = db.prepare("SELECT state, commit_sha FROM main.commit_branch_approvals " +
      "WHERE operation_id=? AND binding_sha256=?").get(operationId, digest);
    requireCommit(row && ((row.state === "approved" && row.commit_sha === null) ||
      (row.state === "consumed" && (row.commit_sha === null ||
        (typeof row.commit_sha === "string" && gitId.test(row.commit_sha))))), "COMMIT_ADMISSION_DENIED");
    return { consumed: row.state === "consumed", commitSha: row.commit_sha as string | null };
  }
  function valid() {
    requireCommit(!context.signal?.aborted && Date.now() < Math.min(expiresAtMs, requestDeadline), "COMMIT_APPROVAL_EXPIRED");
  }
  async function guard() {
    requireCommit((await current()).digest === digest, "COMMIT_APPROVAL_CHANGED");
    valid();
    host.assertDurable();
  }
  let won = false;
  const initial = state();
  if (!initial.consumed) valid();
  return {
    digest, initial, state, expiresAtMs,
    async claim() {
      await guard();
      const result = db.prepare("UPDATE main.commit_branch_approvals SET state='consumed' " +
        "WHERE operation_id=? AND binding_sha256=? AND state='approved' AND commit_sha IS NULL")
        .run(operationId, digest);
      requireCommit(state().consumed && (result.changes === 0 || result.changes === 1));
      won = result.changes === 1;
      return won;
    },
    async beforeWrite(expectedSha: string | null, checkIssuance: () => Promise<void>) {
      await guard();
      await checkIssuance();
      // No asynchronous read after the final durable checkpoint and deadline.
      const slot = state();
      requireCommit(won && slot.consumed && slot.commitSha === expectedSha, "COMMIT_ADMISSION_CHANGED");
      valid();
    },
    async bind(sha: string) {
      requireCommit(won && gitId.test(sha) && sha !== baseSha);
      await guard();
      const result = db.prepare("UPDATE main.commit_branch_approvals SET commit_sha=? " +
        "WHERE operation_id=? AND binding_sha256=? AND state='consumed' AND commit_sha IS NULL")
        .run(sha, operationId, digest);
      requireCommit(result.changes === 1 && state().commitSha === sha, "COMMIT_BINDING_UNCONFIRMED");
    },
  };
}
