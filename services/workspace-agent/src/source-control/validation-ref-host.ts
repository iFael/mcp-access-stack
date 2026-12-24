import { AppError, createOracleProtectedApprovalReader } from "@vs-code-gpt/shared";
import type { LocalAgentOptions } from "../local-agent.js";
import { createValidationRefAuthority, openBranchApprovalStore } from "./validation-ref-authority.js";
import type { ValidationInstallation } from "./github-http-client.js";
import { bindInstallationEnrollment, installationRecord, validationPurpose,
  type GitHubProtectedReader } from "./github-credential-provider.js";
import { commitRepo } from "./commit-branch-plan.js";

type Binding = NonNullable<LocalAgentOptions["validationBranch"]>;

function unavailable() {
  return new AppError("CAPABILITY_UNSUPPORTED", "Protected validation ref enrollment unavailable.");
}

export function bindValidationEnrollment(read: GitHubProtectedReader, enrollmentId: string) {
  return bindInstallationEnrollment(read, enrollmentId, validationPurpose);
}

export function validationInstallation(read: GitHubProtectedReader, enrollmentId: string, repositoryId: number,
  installationId: number, appId: number, enrollmentRevision: string): ValidationInstallation {
  return {
    async getCredential(context) {
      const entry = installationRecord(await read(enrollmentId));
      if (context.signal?.aborted || entry.purpose !== validationPurpose || entry.enrollmentId !== enrollmentId ||
          entry.enrollmentRevision !== enrollmentRevision || entry.repository !== commitRepo || entry.repositoryId !== repositoryId || entry.installationId !== installationId ||
          entry.appId !== appId || entry.actions !== undefined || entry.permissions !== undefined ||
          entry.contents !== "write" || entry.workflows !== "write" ||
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
  if (process.platform !== "linux") throw unavailable();
  try {
    const prefix = "/etc/mcp-access-stack";
    const enrollment = await bindValidationEnrollment(
      createOracleProtectedApprovalReader(prefix + "/validation-ref-enrollments"), id);
    const { ownerId, repositoryId, installationId, appId, revision } = enrollment;
    const installation = validationInstallation(createOracleProtectedApprovalReader(prefix + "/validation-ref-installations"),
      id, repositoryId, installationId, appId, revision);
    const { database: db, assertDurable } = await openBranchApprovalStore(installationRoot, "validation");
    try {
      const authority = createValidationRefAuthority({
        authenticatedOwnerId: ownerId, repositoryId, installation, database: db,
        assertEnrollmentCurrent: async () => { await enrollment.assertCurrent(); assertDurable(); },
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
