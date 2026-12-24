import type { CommitBranchInput, CommitBranchResult, OperationContext, TypedConfirmationRegistry } from "@vs-code-gpt/shared";
import { authorizeCommitBranch, type CommitBranchHost } from "./commit-branch-authority.js";
import { commitRepo, commitWorkspace, gitId, object, prepareCommitPlan, requireCommit, sha256, verifyCommitTree,
  type CommitPlan } from "./commit-branch-plan.js";
import { commitBranchRequests, ValidationBranchRejection } from "./github-http-client.js";

type Api = Awaited<ReturnType<typeof commitBranchRequests>>;
type Status = Exclude<CommitBranchResult["status"], "confirmation_required">;

function matchesRef(value: unknown, ref: string, sha: string) {
  const row = object(value);
  const target = object(row.object);
  return row.ref === ref && target.type === "commit" && target.sha === sha;
}

function checkCommit(value: unknown, plan: CommitPlan, expected?: string) {
  const row = object(value);
  requireCommit(typeof row.sha === "string" && gitId.test(row.sha) && row.sha !== plan.baseSha &&
    (expected === undefined || expected === row.sha) && row.message === plan.branch &&
    object(row.tree).sha === plan.treeSha && Array.isArray(row.parents) && row.parents.length === 1 &&
    object(row.parents[0]).sha === plan.baseSha, "BRANCH_COMMIT_MISMATCH");
  return row.sha;
}

async function verifyScope(api: Api, repositoryId: number) {
  const scope = object(await api.scope());
  requireCommit(scope.total_count === 1 && Array.isArray(scope.repositories) && scope.repositories.length === 1);
  const repo = object(scope.repositories[0]);
  requireCommit(repo.id === repositoryId && repo.full_name === commitRepo && repo.default_branch === "main" &&
    repo.fork === false && repo.archived === false && repo.disabled === false, "COMMIT_REPOSITORY_MISMATCH");
}

async function writable(api: Api, repositoryId: number, plan: CommitPlan) {
  const rules = await api.rules();
  requireCommit(Array.isArray(rules) && !rules.length, "BRANCH_RULES_PRESENT");
  const data = object(await api.classic());
  requireCommit(!Object.hasOwn(data, "errors"), "BRANCH_POLICY_UNAVAILABLE");
  const repo = object(object(data.data).repository);
  const classic = object(repo.branchProtectionRules);
  // Do not approximate fnmatch. A wildcard, a partial page or missing
  // branch-protection data requires review, even on a new ref.
  requireCommit(repo.nameWithOwner === commitRepo && repo.databaseId === repositoryId &&
    object(classic.pageInfo).hasNextPage === false && Array.isArray(classic.nodes) &&
    classic.nodes.length === classic.totalCount && classic.nodes.every(value => {
      const pattern = object(value).pattern;
      return typeof pattern === "string" && /^[a-zA-Z0-9._/-]+$/u.test(pattern) &&
        pattern.toLowerCase() !== plan.branch;
    }), "BRANCH_PROTECTION_UNVERIFIED");
  requireCommit(await api.lookup() === undefined, "BRANCH_ALREADY_EXISTS");
  requireCommit(matchesRef(await api.main(), "refs/heads/main", plan.baseSha), "COMMIT_BASE_CHANGED");
}

// One immutable owner decision, one branch and exactly one winner. The same
// operation ID can only observe once claimed, including a crash before POST.
export async function createCommitBranch(host: CommitBranchHost, confirmations: TypedConfirmationRegistry,
  input: CommitBranchInput, context: OperationContext, transport: typeof fetch = fetch): Promise<CommitBranchResult> {
  const { reconcile, confirmationId } = input;
  requireCommit(!(reconcile && confirmationId));
  const plan = prepareCommitPlan(input);
  const { branch, baseSha, treeSha, operationId } = plan;
  const ref = "refs/heads/" + branch;
  const grant = await authorizeCommitBranch(host, plan, context);
  const api = await commitBranchRequests(host.installation, host.repositoryId, transport, plan, context, grant);
  await verifyScope(api, host.repositoryId);

  const result = (status: Status, commitSha: string | null): CommitBranchResult =>
    ({ operationId, ref, treeSha, status, commitSha });
  async function readback(accepted: boolean, rejected = false) {
    const sha = grant.state().commitSha;
    if (!sha) return result("unknown", null);
    try {
      const actual = await api.lookup();
      if (actual === undefined) return result(rejected ? "rejected" : "unknown", sha);
      if (!matchesRef(actual, ref, sha)) return result("conflict", sha);
      checkCommit(await api.commit(sha), plan, sha);
      if (!matchesRef(await api.main(), "refs/heads/main", baseSha)) return result("base_changed", sha);
      return result(accepted ? "created" : "observed", sha);
    } catch {
      return result("unknown", sha);
    }
  }
  if (grant.initial.consumed) return readback(false);
  requireCommit(!reconcile, "NO_COMMIT_ADMISSION");

  const binding = {
    operation: "github_create_commit_branch" as const, workspaceId: commitWorkspace,
    targetResource: "github:" + commitRepo + ":" + ref,
    canonicalArgumentsDigest: sha256(JSON.stringify([plan.manifest, grant.digest, context.ownerScope])),
  };
  const base = object(await api.commit(baseSha));
  const baseTree = object(base.tree).sha;
  requireCommit(base.sha === baseSha && typeof baseTree === "string" && gitId.test(baseTree));
  const changes = verifyCommitTree(await api.tree(baseTree), baseTree, plan);
  await writable(api, host.repositoryId, plan);
  if (!confirmationId) {
    return { status: "confirmation_required", operation: binding.operation, targetResource: binding.targetResource,
      ...confirmations.create(binding) };
  }
  confirmations.consume(confirmationId, binding);
  if (!await grant.claim()) return readback(false);

  // Inline content creates only the approved Git tree and blobs, never a ref.
  // GitHub supplies the author and committer from the installed identity.
  let bound = false;
  let accepted = false;
  try {
    requireCommit(object(await api.createTree(baseTree, changes)).sha === treeSha, "COMMIT_TREE_NOT_CONFIRMED");
    const sha = checkCommit(await api.createCommit(), plan);
    checkCommit(await api.commit(sha), plan, sha);
    await grant.bind(sha);
    bound = true;
    await verifyScope(api, host.repositoryId);
    await writable(api, host.repositoryId, plan);
    // GitHub CAS protects absence, not the concurrent position of main.
    accepted = matchesRef(await api.createRef(sha), ref, sha);
  } catch (error) {
    const rejected = error instanceof ValidationBranchRejection;
    if (!bound) return result(rejected ? "rejected" : "unknown", null);
    return readback(false, rejected);
  }
  return readback(accepted);
}
