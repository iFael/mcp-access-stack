export { RemoteHostEnrollmentService } from "./oracle/remote-host-enrollment.js";
export { CredentialHandoff, type CredentialBinding, type CredentialConsumer, type CredentialChallenge, type CredentialEnvelope, type CredentialHandoffState } from "./credentials/credential-handoff.js";
export { InProcessWorkspaceExecutor } from "./in-process-workspace-executor.js";
export { LocalAgent, type LocalAgentOptions } from "./local-agent.js";
export { loadOracleControlBindingFromEnvironment } from "./release/oracle-control-host-binding.js";
export { createOracleReleaseGitHubReadPort } from "./release/oracle-github-read-port.js";
export { createOracleReleaseGitHubWorkflowPort } from "./release/oracle-github-workflow-port.js";
export type {OracleReleaseGitHubWorkflowPolicy} from "./release/oracle-github-workflow-port.js";
export type {OracleReleaseGitHubReadConfig} from "./release/oracle-github-read-port.js";
export { CommandConfirmationRegistry, type CommandConfirmationBinding } from "./shell/confirmation.js";
export { WindowsElevationBroker, type ElevationBroker, type ElevatedCommandRequest, type WindowsElevationBrokerOptions } from "./shell/elevation-broker.js";
export type { ValidationBranchAuthority } from "./source-control/github-validation-branch.js";
export { GitHubCommitChecksWatchManager, type GitHubCommitChecksWatchManagerOptions, type GitHubCommitChecksWatchFinishedEvent } from "./source-control/github-checks-watch-manager.js";
export {
  BackgroundTaskManager,
  BACKGROUND_TASK_STATES,
  type BackgroundTaskFinishedEvent,
  type BackgroundTaskManagerOptions,
  type BackgroundTaskRecord,
  type BackgroundTaskRunner,
  type BackgroundTaskState,
  type StartBackgroundTaskInput,
} from "./tasks/background-task-manager.js";
export {
  applyPolicyFile,
  validatePolicyFile,
  ReadyReviewPolicyGrant,
  WorktreePolicyGrant,
  DependencyInstallPolicyGrant,
  type PolicyApplyResult,
  type PolicyValidationResult,
} from "./policy-deployment.js";
export { SubprocessWorkspaceExecutor } from "./subprocess-workspace-executor.js";
export { McpUpdateRunner, MCP_UPDATE_STEPS, nextConnectorRelease, type McpUpdatePort, type McpUpdateRecord, type McpUpdateRunnerOptions } from "./mcp-update/mcp-update-runner.js";
export { createLocalAgentMcpUpdatePort, createLocalAgentReleasePort, type LocalAgentMcpUpdateCallbacks } from "./mcp-update/local-agent-port.js";
export {
  CompanionUpdateRunner,
  type CompanionUpdateRecord,
  type CompanionUpdateRequest,
  type CompanionUpdateStatus,
} from "./mcp-update/companion-update-runner.js";

export { loadCommitBranchHost } from "./source-control/commit-branch-host.js";
export { loadValidationRefHost } from "./source-control/validation-ref-host.js";
