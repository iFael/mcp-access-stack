import type {
  BackgroundTaskListResult,
  BackgroundTaskLogsLookupResult,
  BackgroundTaskOutputResult,
  BackgroundTaskResult,
  BackgroundTaskStdinResult,
  BackgroundTaskWaitResult,
  CancelBackgroundTaskInput,
  GetBackgroundTaskInput,
  ListBackgroundTasksInput,
  ReadBackgroundTaskLogsInput,
  ReadBackgroundTaskOutputInput,
  StartBackgroundTaskInput,
  StartBackgroundTaskResult,
  WaitBackgroundTaskInput,
  WriteBackgroundTaskStdinInput,
} from "./background-task-contracts.js";
import type {
  GetReleaseStateInput,
  GetReleaseStateResult,
  PrepareReleaseInput,
  PrepareReleaseResult,
  PromoteReleaseInput,
  PromoteReleaseResult,
  ArchiveReleaseCandidateInput,
  ArchiveReleaseCandidateResult,
} from "./release-lifecycle-contracts.js";
import type { OracleListInstancesInput, OracleListInstancesResult } from "./oracle-instance-contracts.js";
import type { OracleDiskAuditInput, OracleDiskAuditResult, OracleDiskAuditProvisionInput, OracleDiskAuditProvisionResult } from "./oracle-disk-contracts.js";
import type { PruneReleasesInput, PruneReleasesResult } from "./release-prune-contracts.js";
import type {OracleReleaseAdvanceInput,OracleReleaseAdvanceResult} from "./release-orchestrator-contracts.js";
import type {
  GetWorkspaceContextInput,
  GetWorkspaceContextResult,
  HttpGetInput,
  HttpGetResult,
  GitReceiptInventoryInput,
  GitReceiptInventoryResult,
  GitReceiptOriginProbeInput,
  GitReceiptOriginProbeResult,
  GitReceiptFenceProbeInput,
  GitReceiptFenceProbeResult,
  InspectGitInput,
  InspectGitResult,
  ListFilesInput,
  ListFilesResult,
  ListWorkspaceRootsInput,
  ListWorkspaceRootsResult,
  OperationContext,
  PatchFileInput,
  PatchFileResult,
  DeleteFileInput,
  DeleteFileResult,
  ReadFileInput,
  ReadBinaryFileInput,
  ReadBinaryFileResult,
  RunWorkspaceValidationInput,
  RunWorkspaceValidationResult,
  ReadFileResult,
  RunCommandInput,
  RunCommandResult,
  SearchFilesInput,
  SearchFilesResult,
  WriteFileInput,
  WriteFileResult,
  WorkspaceSummary,
} from "./contracts.js";
import type {
  ManagedServiceSnapshot,
  ServiceGetStatusInput,
  ServiceStartInput,
  ServiceStartResult,
} from "./service-control-contracts.js";

/** Operations that may move to a worker/subprocess if the extension host is impacted. */
export const HEAVY_WORKSPACE_OPERATIONS = [
  "searchFiles",
  "listFiles",
  "inspectGit",
] as const;

export type HeavyWorkspaceOperation = (typeof HEAVY_WORKSPACE_OPERATIONS)[number];

/**
 * Port between MCP tool handlers and workspace data access.
 * Implementations: in-process LocalAgent, relay WSS, or future subprocess worker.
 */
export interface WorkspaceExecutor {
  listWorkspaces(context?: OperationContext): Promise<WorkspaceSummary[]>;
  listWorkspaceRoots(
    input: ListWorkspaceRootsInput,
    context?: OperationContext,
  ): Promise<ListWorkspaceRootsResult>;
  listFiles(input: ListFilesInput, context?: OperationContext): Promise<ListFilesResult>;
  readFile(input: ReadFileInput, context?: OperationContext): Promise<ReadFileResult>;
  readBinaryFile(
    input: ReadBinaryFileInput,
    context?: OperationContext,
  ): Promise<ReadBinaryFileResult>;
  writeFile(input: WriteFileInput, context?: OperationContext): Promise<WriteFileResult>;
  patchFile(input: PatchFileInput, context?: OperationContext): Promise<PatchFileResult>;
  deleteFile(input: DeleteFileInput, context?: OperationContext): Promise<DeleteFileResult>;
  oracleReleaseAdvance(input:OracleReleaseAdvanceInput,context?:OperationContext):Promise<OracleReleaseAdvanceResult>;
  mcpUpdate(input:import("./mcp-update-contracts.js").McpUpdateInput,context?:OperationContext):Promise<import("./mcp-update-contracts.js").McpUpdateResult>;
  oracleListInstances(
    input: OracleListInstancesInput,
    context?: OperationContext,
  ): Promise<OracleListInstancesResult>;
  oracleDiskAudit(input: OracleDiskAuditInput, context?: OperationContext): Promise<OracleDiskAuditResult>;
  oracleDiskAuditProvision(input: OracleDiskAuditProvisionInput, context?: OperationContext): Promise<OracleDiskAuditProvisionResult>;
  credentialServiceProvision?(input: import("./credential-service-provision-contracts.js").CredentialServiceProvisionInput, context?: OperationContext): Promise<import("./credential-service-provision-contracts.js").CredentialServiceProvisionResult>;
  oracleAdmin?(input: import("./oracle-admin-contracts.js").OracleAdminInput, context?: OperationContext): Promise<import("./oracle-admin-contracts.js").OracleAdminResult>;
  remoteHostAdmin?(input: import("./remote-host-admin-contracts.js").RemoteHostAdminInput, context?: OperationContext): Promise<import("./remote-host-admin-contracts.js").RemoteHostAdminResult>;
  remoteHostEnrollment?(input: import("./remote-host-enrollment-contracts.js").RemoteHostEnrollmentInput, context?: OperationContext): Promise<import("./remote-host-enrollment-contracts.js").RemoteHostEnrollmentResult>;
  oracleAptMaintenance(input: import("./oracle-apt-contracts.js").OracleAptMaintenanceInput, context?: OperationContext): Promise<import("./oracle-apt-contracts.js").OracleAptMaintenanceResult>;
  workspaceInstallDependencies?(input: import("./dependency-install-contracts.js").WorkspaceDependencyInstallInput, context?: OperationContext): Promise<StartBackgroundTaskResult>;
  getReleaseState(
    input: GetReleaseStateInput,
    context?: OperationContext,
  ): Promise<GetReleaseStateResult>;
  prepareRelease(
    input: PrepareReleaseInput,
    context?: OperationContext,
  ): Promise<PrepareReleaseResult>;
  promoteRelease(
    input: PromoteReleaseInput,
    context?: OperationContext,
  ): Promise<PromoteReleaseResult>;
  archiveReleaseCandidate?(input: ArchiveReleaseCandidateInput, context?: OperationContext): Promise<ArchiveReleaseCandidateResult>;
  pruneReleases(input: PruneReleasesInput, context?: OperationContext): Promise<PruneReleasesResult>;
  runValidation(
    input: RunWorkspaceValidationInput,
    context?: OperationContext,
  ): Promise<RunWorkspaceValidationResult>;
  runCommand(input: RunCommandInput, context?: OperationContext): Promise<RunCommandResult>;
  serviceGetStatus(
    input: ServiceGetStatusInput,
    context?: OperationContext,
  ): Promise<ManagedServiceSnapshot>;
  serviceStart(
    input: ServiceStartInput,
    context?: OperationContext,
  ): Promise<ServiceStartResult>;
  searchFiles(input: SearchFilesInput, context?: OperationContext): Promise<SearchFilesResult>;
  gitReceiptInventory?(input: GitReceiptInventoryInput, context?: OperationContext): Promise<GitReceiptInventoryResult>;
  /** Internal companion projection only; not an agent operation or public tool. */
  gitReceiptOriginProbe?(input: GitReceiptOriginProbeInput, context?: OperationContext): Promise<GitReceiptOriginProbeResult>;
  /** Internal read-only fence proof, separate from origin evidence and activation. */
  gitReceiptFenceProbe?(input: GitReceiptFenceProbeInput, context?: OperationContext): Promise<GitReceiptFenceProbeResult>;
  receiptSnapshotPage?(input: import("./receipt-snapshot-transport.js").ReceiptSnapshotPageInput, context?: OperationContext): Promise<import("./receipt-snapshot-transport.js").ReceiptSnapshotPageResult>;
  inspectGit(input: InspectGitInput, context?: OperationContext): Promise<InspectGitResult>;
  getWorkspaceContext(
    input: GetWorkspaceContextInput,
    context?: OperationContext,
  ): Promise<GetWorkspaceContextResult>;
  startBackgroundTask(
    input: StartBackgroundTaskInput,
    context?: OperationContext,
  ): Promise<StartBackgroundTaskResult>;
  getBackgroundTask(
    input: GetBackgroundTaskInput,
    context?: OperationContext,
  ): Promise<BackgroundTaskResult>;
  waitBackgroundTask(
    input: WaitBackgroundTaskInput,
    context?: OperationContext,
  ): Promise<BackgroundTaskWaitResult>;
  listBackgroundTasks(
    input: ListBackgroundTasksInput,
    context?: OperationContext,
  ): Promise<BackgroundTaskListResult>;
  cancelBackgroundTask(
    input: CancelBackgroundTaskInput,
    context?: OperationContext,
  ): Promise<BackgroundTaskResult>;
  readBackgroundTaskLogs(
    input: ReadBackgroundTaskLogsInput,
    context?: OperationContext,
  ): Promise<BackgroundTaskLogsLookupResult>;
  writeBackgroundTaskStdin(
    input: WriteBackgroundTaskStdinInput,
    context?: OperationContext,
  ): Promise<BackgroundTaskStdinResult>;
  readBackgroundTaskOutput(
    input: ReadBackgroundTaskOutputInput,
    context?: OperationContext,
  ): Promise<BackgroundTaskOutputResult>;
  /** Public HTTPS GET from the workspace host; absent where no node can fetch. */
  httpGet?(input: HttpGetInput, context?: OperationContext): Promise<HttpGetResult>;
}
