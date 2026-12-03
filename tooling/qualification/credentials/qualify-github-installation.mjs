import { qualifyGitHubInstallation } from "../../../services/workspace-agent/dist/credentials/github-installation-qualification.js";

// This process is run only inside the fixed GitHub-hosted, read-only job.
// The provider creates the short-lived token; never accept it as a CLI argument.
const credential = Buffer.from(process.env.GITHUB_TOKEN ?? "", "utf8");
delete process.env.GITHUB_TOKEN;
try {
  const operationId = process.env.OPERATION_ID;
  const expectedMainSha = process.env.EXPECTED_MAIN_SHA;
  if (process.env.GITHUB_ACTIONS !== "true" || process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
      process.env.GITHUB_REPOSITORY !== "iFael/mcp-access-stack" || process.env.GITHUB_REF !== "refs/heads/main" ||
      process.env.GITHUB_RUN_ATTEMPT !== "1" || process.env.GITHUB_SHA !== expectedMainSha ||
      typeof operationId !== "string" || typeof expectedMainSha !== "string") throw Error("job_identity_invalid");
  const state = await qualifyGitHubInstallation({ operationId, expectedMainSha, credential });
  if (state !== "succeeded") throw Error("qualification_failed");
  // Only a fixed sanitized marker. No token, envelope, API response, or provider detail.
  console.log("github_installation_credential_qualification_pass");
} catch {
  console.error("github_installation_credential_qualification_failed");
  process.exitCode = 1;
} finally { credential.fill(0); }
