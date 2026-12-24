import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AppError, createOracleProtectedApprovalReader } from "@vs-code-gpt/shared";
import { operationIdPattern, type CommitBranchHost } from "./commit-branch-authority.js";
import { commitPurpose, commitRepo, commitRepoId, commitWorkspace, object, requireCommit } from "./commit-branch-plan.js";

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function identity(path: string, directory: boolean) {
  const stat = lstatSync(path, { bigint: true });
  requireCommit(realpathSync(path) === path && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n) &&
    stat.uid === BigInt(process.geteuid!()) && !(stat.mode & 0o077n));
  return [stat.dev, stat.ino].join(":");
}

type Reader = (id: string) => Promise<unknown>;

// Independent enrollment. No inheritance from validation refs, a release
// approval, a workspace path, the command line or the Git credential helper.
export async function commitBranchEnrollment(id: string, load: Reader, issuance: Reader) {
  async function current() {
    const e = object(await load(id));
    const { ownerId, repositoryId, installationId, appId, revision, expiresAt } = e;
    requireCommit(operationIdPattern.test(id) && e.enrollmentId === id && e.state === "active" &&
      e.purpose === commitPurpose && e.workspaceId === commitWorkspace && e.repository === commitRepo &&
      typeof ownerId === "string" && ownerId.startsWith("usr_") && operationIdPattern.test(ownerId.slice(4)) &&
      repositoryId === commitRepoId && positive(installationId) && positive(appId) &&
      typeof revision === "string" && operationIdPattern.test(revision) && positive(expiresAt) && expiresAt > Date.now());
    return { ownerId, repositoryId, installationId, appId, revision, expiresAt };
  }
  const enrolled = await current();
  async function assertCurrent() {
    requireCommit(JSON.stringify(await current()) === JSON.stringify(enrolled), "COMMIT_ENROLLMENT_CHANGED");
  }
  const installation: CommitBranchHost["installation"] = {
    async getCredential(context) {
      await assertCurrent();
      const item = object(await issuance(id));
      const { token, expiresAt, contents, workflows } = item;
      requireCommit(!context.signal?.aborted && item.purpose === commitPurpose && item.enrollmentId === id &&
        item.enrollmentRevision === enrolled.revision && item.repository === commitRepo &&
        item.repositoryId === enrolled.repositoryId && item.installationId === enrolled.installationId &&
        item.appId === enrolled.appId && item.ownerId === enrolled.ownerId && item.workspaceId === commitWorkspace &&
        item.classicProtectionRead === true && contents === "write" &&
        (workflows === "write" || workflows === "read" || workflows === "none") &&
        positive(expiresAt) && expiresAt > Date.now() && typeof token === "string" &&
        /^ghs_[A-Za-z0-9_-]{20,254}$/u.test(token), "COMMIT_ISSUANCE_DENIED");
      return { source: "github-app-installation", token, issuance: { repositoryId: enrolled.repositoryId,
        expiresAt: Math.min(expiresAt, enrolled.expiresAt), permissions: { contents, workflows } } };
    },
  };
  return { ownerId: enrolled.ownerId, repositoryId: enrolled.repositoryId, enrollmentId: id,
    enrollmentRevision: enrolled.revision, installation, assertCurrent };
}

export async function loadCommitBranchHost(env: Readonly<Record<string, string | undefined>>,
  installationRoot: string): Promise<CommitBranchHost | undefined> {
  const id = env.MCP_COMMIT_BRANCH_ENROLLMENT_ID;
  if (id === undefined || env.MCP_CONNECTOR_HANDOVER === "1") return undefined;
  try {
    requireCommit(process.platform === "linux" && operationIdPattern.test(id));
    const root = "/etc/mcp-access-stack";
    const enrollment = await commitBranchEnrollment(id,
      createOracleProtectedApprovalReader(root + "/commit-branch-enrollments"),
      createOracleProtectedApprovalReader(root + "/commit-branch-installations"));
    const readApproval = createOracleProtectedApprovalReader(root + "/" + commitPurpose);
    const dir = join(installationRoot, "commit-branch");
    const path = join(dir, "approvals.sqlite");
    const dirId = identity(dir, true);
    const dbId = identity(path, false);
    const { DatabaseSync } = await import("node:sqlite");
    // Existing database only. Never initialize an absent decision or replay slot.
    const database = new DatabaseSync(pathToFileURL(path).href + "?mode=rw");
    try {
      const assertDurable = () => {
        requireCommit(database.location() === path && identity(dir, true) === dirId && identity(path, false) === dbId &&
          !database.isTransaction && Number(database.prepare("PRAGMA synchronous").get()?.synchronous) >= 2 &&
          ["delete", "truncate", "persist", "wal"].includes(String(database.prepare("PRAGMA journal_mode").get()?.journal_mode)));
      };
      assertDurable();
      const columns = database.prepare("PRAGMA main.table_info(commit_branch_approvals)").all();
      const primary = columns.filter(column => Number(column.pk) > 0);
      requireCommit(primary.length === 1 && primary[0]?.name === "operation_id" &&
        ["binding_sha256", "state", "commit_sha"].every(name => columns.some(column => column.name === name)));
      return { ...enrollment, readApproval, database, assertDurable };
    } catch (error) {
      database.close();
      throw error;
    }
  } catch {
    throw new AppError("CAPABILITY_UNSUPPORTED", "Protected commit branch enrollment unavailable.");
  }
}
