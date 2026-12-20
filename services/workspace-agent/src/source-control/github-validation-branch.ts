import type { OperationContext } from "@vs-code-gpt/shared";
import { validationBranchRequests, ValidationBranchRejection, type ValidationInstallation } from "./github-http-client.js";

const repo = "iFael/mcp-access-stack";
const sha = /^(?!0{40}$)[a-f0-9]{40}$/u;
const branchName = /^validation\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

// Host-only dependency. Never deserialize a grant from MCP input. The owner ledger
// must atomically consume the approved operation once, returning readback on replay.
// Permissions must come from the issuance record for this exact installation token.
export interface ValidationBranchAuthority {
  inspect?(operationId: string, context: OperationContext): { approvalDigest: string; unconsumed: boolean };
  readback?: ValidationBranchAuthority["claim"];
  claim(operationId: string, context: OperationContext,
    expected?: Target & { approvalDigest?: string },
    preflight?: (repositoryId: number, installation: ValidationInstallation) => Promise<void>): Promise<Readonly<{
    operation: "github_create_validation_branch";
    operationId: string;
    ownerScope: string;
    workspaceId: string;
    repository: string;
    repositoryId: number;
    branch: string;
    baseSha: string;
    commitSha: string;
    treeSha: string;
    approved: boolean;
    // Bound by the host to this exact owner, operation, target and grant revision.
    // Must reread the independent authority, never the execution receipt.
    stillApproved: () => Promise<boolean>;
    mode: "create" | "readback";
    expiresAt: number;
    installation: ValidationInstallation;
  }>>;
}

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}

function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value), "GITHUB_INVALID_RESPONSE");
  return value as Record<string, unknown>;
}

type Target = { branch: string; baseSha: string; commitSha: string; treeSha: string };
type Reads = Omit<Awaited<ReturnType<typeof validationBranchRequests>>, "create">;

function validateTarget({ branch, baseSha, commitSha, treeSha }: Target) {
  check(typeof branch === "string" && branch.length <= 100 && branchName.test(branch) &&
    !/(?:^|[-/])(?:19|20)\d{2}(?:-?\d{2}){2}(?=$|-)/u.test(branch) &&
    [baseSha, commitSha, treeSha].every(s => typeof s === "string" && sha.test(s)) &&
    baseSha !== commitSha, "INVALID_VALIDATION_TARGET");
}

function matches(data: Record<string, unknown>, name: string, expected: string) {
  const target = record(data.object);
  return data.ref === name && target.type === "commit" && target.sha === expected;
}

async function verifyInstallation(api: Reads, repositoryId: number) {
  const scope = record(await api.installation());
  check(scope.total_count === 1 && Array.isArray(scope.repositories) && scope.repositories.length === 1,
    "INSTALLATION_SCOPE_MISMATCH");
  const repository = record(scope.repositories[0]);
  check(repository.id === repositoryId && repository.full_name === repo &&
    repository.default_branch === "main" && repository.fork === false, "REPOSITORY_MISMATCH");
}

async function verifyTarget(api: Reads, { branch, baseSha, commitSha, treeSha }: Target) {
  check(await api.lookup() === undefined, "BRANCH_EXISTS");
  const commit = record(await api.commit());
  check(commit.sha === commitSha && record(commit.tree).sha === treeSha &&
    Array.isArray(commit.parents) && commit.parents.length === 1 &&
    record(commit.parents[0]).sha === baseSha &&
    (commit.message === branch || commit.message === branch + "\n"), "COMMIT_MISMATCH");
  check(matches(record(await api.main()), "refs/heads/main", baseSha), "BASE_CHANGED");
}

// Private host preview. No approval authority, operation ID or mutation receipt.
// The dispatch path independently repeats the checks with its own pinned identity.
export async function previewValidationRef(
  host: { ownerScope: string; repositoryId: number; installation: ValidationInstallation },
  target: Target, context: OperationContext, transport: typeof fetch = fetch,
) {
  const { ownerScope, repositoryId, installation } = host;
  check(typeof ownerScope === "string" && /^user:[^\s]+$/u.test(ownerScope) &&
    context.ownerScope === ownerScope && !context.signal?.aborted &&
    Number.isSafeInteger(repositoryId) && repositoryId > 0, "HOST_BINDING_REQUIRED");
  const { branch, baseSha, commitSha, treeSha } = target;
  const snapshot = { branch, baseSha, commitSha, treeSha };
  validateTarget(snapshot);
  const readOnly: typeof fetch = (url, init) => {
    check(init?.method === "GET" && init.body === undefined, "READ_ONLY_REQUIRED");
    return transport(url, init);
  };
  const api: Reads = await validationBranchRequests(installation, repositoryId, readOnly, branch, commitSha, context);
  await verifyInstallation(api, repositoryId);
  await verifyTarget(api, snapshot);
  check(!context.signal?.aborted, "PREVIEW_CANCELLED");
  return Object.freeze({
    purpose: "create-only-validation-ref", status: "review_required", repository: repo, repositoryId,
    ref: "refs/heads/" + branch, baseSha, commitSha, treeSha,
  } as const);
}

export function createGitHubValidationBranchClient(authority: ValidationBranchAuthority | undefined, transport: typeof fetch = fetch) {
  return async function createValidationBranch(operationId: string, context: OperationContext) {
    const { ownerScope, signal } = context;
    check(typeof operationId === "string" && uuid.test(operationId) &&
      typeof ownerScope === "string" && ownerScope.trim() && !signal?.aborted, "APPROVAL_REQUIRED");
    check(authority, "VALIDATION_BRANCH_AUTHORITY_UNAVAILABLE");
    const grant = await authority.claim(operationId, context);
    const { branch, baseSha, commitSha, treeSha, repositoryId, expiresAt, mode } = grant;
    check(grant.approved === true && grant.operation === "github_create_validation_branch" &&
      grant.operationId === operationId && grant.ownerScope === ownerScope &&
      grant.workspaceId === "mcp-access-stack" && grant.repository === repo &&
      Number.isSafeInteger(repositoryId) && repositoryId > 0 &&
      (mode === "create" || mode === "readback"), "APPROVAL_MISMATCH");
    validateTarget(grant);
    const ref = "refs/heads/" + branch;
    function active() {
      check(!signal?.aborted && Number.isSafeInteger(expiresAt) && expiresAt > Date.now(), "APPROVAL_EXPIRED");
    }
    active();
    const api = await validationBranchRequests(grant.installation, repositoryId, transport, branch, commitSha, context);
    await verifyInstallation(api, repositoryId);

    async function reconcile(accepted: boolean) {
      try {
        const same = matches(record(await api.lookup()), ref, commitSha);
        return { operationId, ref, commitSha, status: !same ? "conflict" :
          accepted ? "created" : "observed" } as const;
      } catch {
        return { operationId, ref, commitSha, status: "unknown" } as const;
      }
    }
    if (mode === "readback") return reconcile(false);
    await verifyTarget(api, grant);

    // GitHub creates the ref atomically. Never PATCH, retry POST or infer authorship
    // from a matching ref after a lost response. Main is a preflight, not a CAS.
    active();
    let current: boolean;
    try {
      current = await grant.stillApproved();
    } catch {
      throw new Error("APPROVAL_NOT_CURRENT");
    }
    check(current === true, "APPROVAL_NOT_CURRENT");
    active();
    let accepted = false;
    try {
      accepted = matches(record(await api.create()), ref, commitSha);
    } catch (error) {
      if (error instanceof ValidationBranchRejection) throw error;
      // Transport loss, server errors and malformed success require readback.
    }
    return reconcile(accepted);
  };
}
