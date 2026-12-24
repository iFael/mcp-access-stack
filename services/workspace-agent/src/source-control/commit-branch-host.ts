import { openBranchApprovalStore } from "./validation-ref-authority.js";
import { AppError, createOracleProtectedApprovalReader } from "@vs-code-gpt/shared";
import { operationIdPattern, type CommitBranchHost } from "./commit-branch-authority.js";
import { commitPurpose, requireCommit } from "./commit-branch-plan.js";
import { bindScopedInstallation, type GitHubProtectedReader } from "./github-credential-provider.js";

export function commitBranchEnrollment(id: string, load: GitHubProtectedReader, issue: GitHubProtectedReader) {
  return bindScopedInstallation(commitPurpose, id, load, issue);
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
    const store = await openBranchApprovalStore(installationRoot, "commit");
    return { ...enrollment, readApproval, ...store };
  } catch {
    throw new AppError("CAPABILITY_UNSUPPORTED", "Protected commit branch enrollment unavailable.");
  }
}
