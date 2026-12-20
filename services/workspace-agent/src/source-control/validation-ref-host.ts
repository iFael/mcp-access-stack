import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AppError, createOracleProtectedApprovalReader } from "@vs-code-gpt/shared";
import type { LocalAgentOptions } from "../local-agent.js";
import { createValidationRefAuthority } from "./validation-ref-authority.js";
import type { ValidationInstallation } from "./github-http-client.js";

type Binding = NonNullable<LocalAgentOptions["validationBranch"]>;
type Reader = (id: string) => Promise<unknown>;
const enrollmentPurpose = "create-only-validation-ref";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const repository = "iFael/mcp-access-stack";

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw unavailable();
  return value as Record<string, unknown>;
}

function unavailable() {
  return new AppError("CAPABILITY_UNSUPPORTED", "Protected validation ref enrollment unavailable.");
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export async function bindValidationEnrollment(read: Reader, enrollmentId: string) {
  const current = async () => {
    const entry = record(await read(enrollmentId));
    const { ownerId, repositoryId, installationId, appId, revision, expiresAt } = entry;
    if (entry.purpose !== enrollmentPurpose || entry.enrollmentId !== enrollmentId ||
        entry.repository !== repository || entry.state !== "active" || typeof ownerId !== "string" ||
        !ownerId.startsWith("usr_") || !uuid.test(ownerId.slice(4)) ||
        !positiveId(repositoryId) || !positiveId(installationId) || !positiveId(appId) ||
        typeof revision !== "string" || !uuid.test(revision) ||
        typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
      throw unavailable();
    }
    return { ownerId, repositoryId, installationId, appId, revision, expiresAt };
  };
  const enrolled = Object.freeze(await current());
  return {
    ...enrolled,
    async assertCurrent() {
      const actual = await current();
      if (JSON.stringify(actual) !== JSON.stringify(enrolled)) throw unavailable();
    },
  };
}

export function validationInstallation(read: Reader, enrollmentId: string, repositoryId: number,
  installationId: number, appId: number, enrollmentRevision: string): ValidationInstallation {
  return {
    async getCredential(context) {
      const entry = record(await read(enrollmentId));
      if (context.signal?.aborted || entry.purpose !== enrollmentPurpose || entry.enrollmentId !== enrollmentId ||
          entry.enrollmentRevision !== enrollmentRevision || entry.repository !== repository || entry.repositoryId !== repositoryId || entry.installationId !== installationId ||
          entry.appId !== appId || entry.contents !== "write" || entry.workflows !== "write" ||
          typeof entry.expiresAt !== "number" || !Number.isSafeInteger(entry.expiresAt) ||
          entry.expiresAt <= Date.now() || typeof entry.token !== "string" ||
          !/^ghs_[A-Za-z0-9_-]{20,254}$/u.test(entry.token)) throw unavailable();
      return {
        source: "github-app-installation", token: entry.token,
        issuance: { repositoryId, expiresAt: entry.expiresAt, permissions: { contents: "write", workflows: "write" } },
      };
    },
  };
}

/** Read only pre-existing enrollments. The host issuer must derive the
 * installation record from one authenticated GitHub issuance and replace it
 * atomically. No token, owner, scope or path is accepted from MCP requests. */
export async function loadValidationRefHost(env: Readonly<Record<string, string | undefined>>,
  installationRoot: string): Promise<Binding | undefined> {
  const id = env.MCP_VALIDATION_REF_ENROLLMENT_ID;
  if (id === undefined || env.MCP_CONNECTOR_HANDOVER === "1") return undefined;
  if (process.platform !== "linux" || !uuid.test(id)) throw unavailable();
  try {
    const prefix = "/etc/mcp-access-stack";
    const enrollment = await bindValidationEnrollment(
      createOracleProtectedApprovalReader(prefix + "/validation-ref-enrollments"), id);
    const { ownerId, repositoryId, installationId, appId, revision } = enrollment;
    const installation = validationInstallation(createOracleProtectedApprovalReader(prefix + "/validation-ref-installations"),
      id, repositoryId, installationId, appId, revision);
    const { DatabaseSync } = await import("node:sqlite");
    const dbPath = join(installationRoot, "validation-ref", "approvals.sqlite");
    const before = lstatSync(dbPath, { bigint: true });
    if (realpathSync(dbPath) !== dbPath || !before.isFile() || before.nlink !== 1n ||
        (before.mode & 0o077n) !== 0n || before.uid !== BigInt(process.geteuid!())) throw unavailable();
    // Open without CREATE. The trusted host provisions the database and schema.
    const db = new DatabaseSync(pathToFileURL(dbPath).href + "?mode=rw");
    try {
      const after = lstatSync(dbPath, { bigint: true });
      if (before.dev !== after.dev || before.ino !== after.ino) throw unavailable();
      const columns = db.prepare("PRAGMA main.table_info(validation_ref_approvals)").all();
      const key = columns.filter(column => Number(column.pk) > 0);
      if (key.length !== 1 || key[0]?.name !== "operation_id" ||
          !["binding", "state"].every(name => columns.some(column => column.name === name))) throw unavailable();
      const authority = createValidationRefAuthority({
        authenticatedOwnerId: ownerId, repositoryId, installation, database: db,
        assertEnrollmentCurrent: enrollment.assertCurrent,
      });
      return { ownerScope: "user:" + ownerId, authority };
    } catch (error) {
      db.close();
      throw error;
    }
  } catch {
    throw unavailable();
  }
}
