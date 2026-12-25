import { AppError, type OperationContext } from "@vs-code-gpt/shared";
import { commitPurpose, commitRepo, commitRepoId, commitWorkspace, sha256 } from "./commit-branch-plan.js";

export interface GitHubCredential {
  readonly token: string;
  readonly source: "gh-cli-user" | "git-credential-user" | "github-app-installation" | "account-provisioning";
}

export interface GitHubCredentialProvider {
  getCredential(context?: OperationContext): Promise<GitHubCredential>;
}

export type GitHubProtectedReader = (id: string) => Promise<unknown>;
export const validationPurpose = "create-only-validation-ref";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function installationRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw unavailable();
  return value as Record<string, unknown>;
}

function unavailable() {
  return new AppError("CAPABILITY_UNSUPPORTED", "Protected GitHub enrollment unavailable.");
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export const recoveryPurpose = "recovery-preserve";
type GitHubPurpose = typeof validationPurpose | typeof commitPurpose | typeof recoveryPurpose;

export async function bindInstallationEnrollment(read: GitHubProtectedReader, enrollmentId: string, purpose: GitHubPurpose) {
  if (![validationPurpose, commitPurpose, recoveryPurpose].includes(purpose) || !uuid.test(enrollmentId)) throw unavailable();
  const current = async () => {
    const entry = installationRecord(await read(enrollmentId));
    const { ownerId, repositoryId, installationId, appId, revision, expiresAt } = entry;
    if (entry.purpose !== purpose || entry.enrollmentId !== enrollmentId ||
        (purpose !== validationPurpose && (entry.workspaceId !== commitWorkspace || repositoryId !== commitRepoId)) ||
        entry.repository !== commitRepo || entry.state !== "active" || typeof ownerId !== "string" ||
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
    ...enrolled, purpose, enrollmentId,
    async assertCurrent() {
      const actual = await current();
      if (JSON.stringify(actual) !== JSON.stringify(enrolled)) throw unavailable();
    },
  };
}

// Only the protected host issuer may supply the complete permissions and
// selected repository IDs from a single issuance. A user scope, permission
// request, API response header or successful GET cannot replace this evidence.
export async function bindScopedInstallation(purpose: typeof commitPurpose | typeof recoveryPurpose,
  id: string, enroll: GitHubProtectedReader, issue: GitHubProtectedReader, issuanceId?: string) {
  if (purpose !== commitPurpose && purpose !== recoveryPurpose) throw unavailable();
  if (issuanceId !== undefined && (purpose !== recoveryPurpose || typeof issuanceId !== "string" || !uuid.test(issuanceId))) {
    throw unavailable();
  }
  // The host revision is opaque and survives reload. Detect reuse with
  // different bytes in this process without persisting a token or its hash.
  let selected: string | undefined;
  const binding = await bindInstallationEnrollment(enroll, id, purpose);
  const { ownerId, repositoryId, installationId, appId, revision } = binding;
  async function getCredential(context: OperationContext) {
    if (context.ownerScope !== "user:" + ownerId || context.signal?.aborted) throw unavailable();
    await binding.assertCurrent();
    const item = installationRecord(await issue(id));
    const { token, expiresAt, repositoryIds } = item;
    const permissions = installationRecord(item.permissions);
    const branch = purpose === commitPurpose;
    const workflows = branch && permissions.workflows === "write";
    const expected = branch
      ? { contents:"write", metadata:"read", ...(workflows ? { workflows:"write" } : {}) }
      : { contents:"read", metadata:"read", actions:"write" };
    if (item.purpose !== purpose || item.enrollmentId !== id || item.enrollmentRevision !== revision ||
        item.repository !== commitRepo || item.repositoryId !== repositoryId || item.ownerId !== ownerId ||
        item.workspaceId !== commitWorkspace || item.appId !== appId || item.installationId !== installationId ||
        !Array.isArray(repositoryIds) || repositoryIds.length !== 1 || repositoryIds[0] !== repositoryId ||
        !positiveId(expiresAt) || expiresAt <= Date.now() || typeof token !== "string" ||
        !/^ghs_[A-Za-z0-9_-]{20,254}$/u.test(token) || (branch && item.classicProtectionRead !== true) ||
        Object.keys(permissions).length !== Object.keys(expected).length ||
        !Object.entries(expected).every(([key, level]) => Object.hasOwn(permissions, key) && permissions[key] === level) ||
        ["contents","workflows","actions","administration"].some(key => Object.hasOwn(item, key))) throw unavailable();
    if (issuanceId !== undefined) {
      if (item.issuanceId !== issuanceId) throw unavailable();
      const fingerprint = sha256(JSON.stringify([expiresAt, token]));
      selected ??= fingerprint;
      if (fingerprint !== selected) throw unavailable();
    }
    await binding.assertCurrent();
    if (context.signal?.aborted || Date.now() >= expiresAt) throw unavailable();
    return { source:"github-app-installation" as const, token, issuance: {
      purpose, repositoryId, expiresAt: Math.min(binding.expiresAt, expiresAt),
      permissions: { contents: expected.contents, workflows: workflows ? "write" : "none",
        actions: branch ? "none" : "write" },
    } };
  }
  return { ownerId, repositoryId, appId, installationId, enrollmentId: id, enrollmentRevision: revision, issuanceId,
    installation: { getCredential }, assertCurrent: binding.assertCurrent };
}
