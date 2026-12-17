import { z } from "zod";
import { repositoryIdSchema } from "./repository-contracts.js";
import { mutationReceiptOperationSchema } from "./mutation-receipts.js";
import { oracleListInstancesInputSchema, oracleListInstancesResultSchema } from "./oracle-instance-contracts.js";
import { oracleDiskAuditInputSchema, oracleDiskAuditResultSchema, oracleDiskAuditProvisionInputSchema, oracleDiskAuditProvisionResultSchema } from "./oracle-disk-contracts.js";
import { oracleAptMaintenanceInputSchema, oracleAptMaintenanceResultSchema } from "./oracle-apt-contracts.js";
import { credentialServiceProvisionInputSchema, credentialServiceProvisionResultSchema } from "./credential-service-provision-contracts.js";
import { oracleAdminInputSchema, oracleAdminResultSchema } from "./oracle-admin-contracts.js";
import { remoteHostAdminInputSchema, remoteHostAdminResultSchema } from "./remote-host-admin-contracts.js";
import { remoteHostEnrollmentInputSchema, remoteHostEnrollmentResultSchema } from "./remote-host-enrollment-contracts.js";
import { workspaceDependencyInstallInputSchema } from "./dependency-install-contracts.js";
import { errorCodes, errorDetailsSchema } from "./errors.js";
import { confirmationModeSchema, permissionProfileSchema, shellNameSchema, workspaceKindSchema } from "./policy.js";
import {
  operationDeadlineSchema,
  operationLifecycleSchema,
  routableCommandTimeoutMsSchema,
  synchronousTimeoutMsSchema,
} from "./timeout-policy.js";
import {
  gitCommitInputSchema,
  gitCommitResultSchema,
  gitCreateBranchInputSchema,
  gitCreateBranchResultSchema,
  gitDeleteBranchInputSchema,
  gitDeleteBranchResultSchema,
  gitCreateWorktreeInputSchema,
  gitCreateWorktreeResultSchema,
  gitRemoveWorktreeInputSchema,
  gitRemoveWorktreeResultSchema,
  gitDetachWorktreeInputSchema,
  gitDetachWorktreeResultSchema,
  gitStashPathsInputSchema,
  gitStashPathsResultSchema,
  gitMergeBranchInputSchema,
  gitMergeBranchResultSchema,
  gitSyncBranchInputSchema,
  gitSyncBranchResultSchema,
  gitPushBranchInputSchema,
  gitPushBranchResultSchema,
  gitPublishTagInputSchema,
  gitPublishTagResultSchema,
  gitStagePathsInputSchema,
  gitStagePathsResultSchema,
  gitUnstagePathsInputSchema,
  gitUnstagePathsResultSchema,
  githubCreatePullRequestInputSchema,
  githubCreatePullRequestResultSchema,
  githubClosePullRequestInputSchema,
  githubClosePullRequestResultSchema,
  githubCreateRepositoryInputSchema,
  githubCreateRepositoryResultSchema,
  githubCommitChecksResultSchema,
  githubGetCommitChecksInputSchema,
  githubWorkflowOperationInputSchema,
  githubWorkflowOperationResultSchema,
  githubRerunFailedJobsInputSchema,
  githubRerunFailedJobsResultSchema,
  githubMaterializeActionsArtifactInputSchema,
  githubMaterializeActionsArtifactResultSchema,
  githubGetCommitChecksWatchesInputSchema,
  githubGetPullRequestInputSchema,
  githubIssueWriteInputSchema,
  githubIssueWriteResultSchema,
  githubReadInputSchema,
  githubReadResultSchema,
  githubStartCommitChecksWatchInputSchema,
  githubStartCommitChecksWatchResultSchema,
  githubGetCommitChecksWatchesResultSchema,
  githubWaitCommitChecksWatchInputSchema,
  githubWaitCommitChecksWatchResultSchema,
  githubGetRepositoryInputSchema,
  githubMarkPullRequestReadyInputSchema,
  githubMarkPullRequestReadyResultSchema,
  githubMergePullRequestInputSchema,
  githubMergePullRequestResultSchema,
  githubPullRequestResultSchema,
  githubRepositoryResultSchema,
} from "./source-control-contracts.js";
import {
  backgroundTaskListResultSchema,
  backgroundTaskLogsLookupResultSchema,
  backgroundTaskOutputResultSchema,
  backgroundTaskStdinResultSchema,
  backgroundTaskWaitResultSchema,
  backgroundTaskRecordSchema,
  backgroundTaskResultSchema,
  backgroundTaskStartedResultSchema,
  startBackgroundTaskResultSchema,
  cancelBackgroundTaskInputSchema,
  getBackgroundTaskInputSchema,
  waitBackgroundTaskInputSchema,
  listBackgroundTasksInputSchema,
  readBackgroundTaskLogsInputSchema,
  readBackgroundTaskOutputInputSchema,
  startBackgroundTaskInputSchema,
  writeBackgroundTaskStdinInputSchema,
} from "./background-task-contracts.js";
import { commandConfirmationRequiredResultSchema } from "./command-confirmation-contracts.js";
import {
  getReleaseStateInputSchema,
  getReleaseStateResultSchema,
  prepareReleaseInputSchema,
  prepareReleaseResultSchema,
  promoteReleaseInputSchema,
  promoteReleaseResultSchema,
  archiveReleaseCandidateInputSchema,
  archiveReleaseCandidateResultSchema,
} from "./release-lifecycle-contracts.js";
import { pruneReleasesInputSchema, pruneReleasesResultSchema } from "./release-prune-contracts.js";
import {oracleReleaseAdvanceInputSchema,oracleReleaseAdvanceResultSchema} from "./release-orchestrator-contracts.js";
import {mcpUpdateInputSchema,mcpUpdateResultSchema} from "./mcp-update-contracts.js";

const workspaceIdSchema = z.string().trim().min(1);
const relativePathSchema = z.string().min(1);

export const listFilesInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    root: relativePathSchema.optional(),
    glob: z.string().min(1).optional(),
  })
  .strict();

export type ListFilesInput = z.infer<typeof listFilesInputSchema>;

export const listWorkspaceRootsInputSchema = z
  .object({ workspaceId: workspaceIdSchema })
  .strict();

export type ListWorkspaceRootsInput = z.infer<typeof listWorkspaceRootsInputSchema>;

export const readFileInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    path: relativePathSchema,
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    ({ startLine, endLine }) =>
      endLine === undefined || (startLine !== undefined && endLine >= startLine),
    { message: "endLine requires startLine and must be greater than or equal to it." },
  );

export type ReadFileInput = z.infer<typeof readFileInputSchema>;

export const readFilesItemInputSchema = z
  .object({
    path: relativePathSchema,
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    ({ startLine, endLine }) =>
      endLine === undefined || (startLine !== undefined && endLine >= startLine),
    { message: "endLine requires startLine and must be greater than or equal to it." },
  );

export const readFilesInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    items: z.array(readFilesItemInputSchema).min(1).max(20),
  })
  .strict();

export type ReadFilesInput = z.infer<typeof readFilesInputSchema>;

export const readBinaryFileInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    path: relativePathSchema,
  })
  .strict();

export type ReadBinaryFileInput = z.infer<typeof readBinaryFileInputSchema>;

export const writeFileInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    path: relativePathSchema,
    content: z.string().optional(),
    sourcePath: relativePathSchema.optional(),
    expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
    // null requires that the destination does not exist.
    expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i).nullable().optional(),
    // Explicit, independently authorized, new file for the original bytes.
    backupPath: relativePathSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const copy = value.sourcePath !== undefined;
    if (copy === (value.content !== undefined) ||
        copy !== (value.expectedSourceSha256 !== undefined) ||
        (copy && value.expectedSha256 === undefined) ||
        (value.backupPath !== undefined && typeof value.expectedSha256 !== "string")) {
      context.addIssue({ code: "custom", message: "Provide content or sourcePath with source/destination SHA-256 preconditions. Backup requires an existing destination SHA-256." });
    }
  });

export type WriteFileInput = z.infer<typeof writeFileInputSchema>;

export const writeFileResultSchema = z
  .object({
    path: z.string(),
    sizeBytes: z.number().int().nonnegative(),
    created: z.boolean(),
    sha256Before: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
    sha256After: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    backupPath: relativePathSchema.optional(),
  })
  .strict();

export type WriteFileResult = z.infer<typeof writeFileResultSchema>;

/** Delete one existing regular file only after matching its exact bytes. */
export const deleteFileInputSchema = z.object({
  workspaceId: workspaceIdSchema,
  path: relativePathSchema,
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i),
  dryRun: z.boolean().default(false),
}).strict();
export type DeleteFileInput = z.input<typeof deleteFileInputSchema>;

export const deleteFileResultSchema = z.object({
  path: relativePathSchema,
  sha256Before: z.string().regex(/^[a-f0-9]{64}$/),
  deleted: z.boolean(),
  dryRun: z.boolean(),
}).strict();
export type DeleteFileResult = z.infer<typeof deleteFileResultSchema>;

export const textEncodingSchema = z.enum([
  "utf-8",
  "utf-16le",
  "utf-16be",
  "windows-1252",
  "latin1",
]);

export type TextEncoding = z.infer<typeof textEncodingSchema>;

export const lineEndingSchema = z.enum(["lf", "crlf", "cr", "mixed", "none"]);

export type LineEnding = z.infer<typeof lineEndingSchema>;

export const patchReplacementSchema = z
  .object({
    oldText: z.string().min(1),
    newText: z.string(),
    expectedCount: z.number().int().positive().max(100).default(1),
  })
  .strict();

export const patchFileInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    path: relativePathSchema,
    expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i),
    replacements: z.array(patchReplacementSchema).min(1).max(20),
    dryRun: z.boolean().default(false),
  })
  .strict();

export type PatchFileInput = z.input<typeof patchFileInputSchema>;

export const patchFileResultSchema = z
  .object({
    path: z.string(),
    sha256Before: z.string().regex(/^[a-f0-9]{64}$/),
    sha256After: z.string().regex(/^[a-f0-9]{64}$/),
    encoding: textEncodingSchema,
    lineEnding: lineEndingSchema,
    replacementsApplied: z.number().int().nonnegative(),
    sizeBytes: z.number().int().nonnegative(),
    changed: z.boolean(),
    dryRun: z.boolean(),
  })
  .strict();

export type PatchFileResult = z.infer<typeof patchFileResultSchema>;

export const patchFilesItemInputSchema = z
  .object({
    path: relativePathSchema,
    expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i),
    replacements: z.array(patchReplacementSchema).min(1).max(20),
  })
  .strict();

export const patchFilesInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    items: z.array(patchFilesItemInputSchema).min(1).max(8),
    dryRun: z.boolean().default(false),
  })
  .strict()
  .superRefine(({ items }, context) => {
    const paths = new Set<string>();
    for (const [index, item] of items.entries()) {
      if (paths.has(item.path)) {
        context.addIssue({
          code: "custom",
          path: ["items", index, "path"],
          message: "Patch batch paths must be unique.",
        });
      }
      paths.add(item.path);
    }
  });

export type PatchFilesInput = z.input<typeof patchFilesInputSchema>;

const patchFilesErrorSchema = z
  .object({
    code: z.enum(errorCodes),
    message: z.string(),
  })
  .strict();

export const patchFilesItemResultSchema = z
  .object({
    path: relativePathSchema,
    status: z.enum([
      "preflight_ok",
      "preflight_error",
      "validated",
      "applied",
      "apply_error",
      "skipped_after_error",
    ]),
    result: patchFileResultSchema.optional(),
    error: patchFilesErrorSchema.optional(),
  })
  .strict()
  .superRefine((item, context) => {
    const requiresResult = ["preflight_ok", "validated", "applied"].includes(item.status);
    const requiresError = ["preflight_error", "apply_error"].includes(item.status);
    if (requiresResult && item.result === undefined) {
      context.addIssue({
        code: "custom",
        path: ["result"],
        message: "result is required for successful patch batch items.",
      });
    }
    if (requiresError && item.error === undefined) {
      context.addIssue({
        code: "custom",
        path: ["error"],
        message: "error is required for failed patch batch items.",
      });
    }
  });

export const patchFilesResultSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    dryRun: z.boolean(),
    preflightPassed: z.boolean(),
    completed: z.boolean(),
    partial: z.boolean(),
    appliedCount: z.number().int().nonnegative().max(8),
    stoppedAtPath: relativePathSchema.optional(),
    items: z.array(patchFilesItemResultSchema).min(1).max(8),
  })
  .strict();

export type PatchFilesResult = z.infer<typeof patchFilesResultSchema>;

export const workspaceValidationNameSchema = z.enum([
  "diff-check",
  "legacy-format",
  "legacy-compat",
  "secret-scan",
]);

export type WorkspaceValidationName = z.infer<typeof workspaceValidationNameSchema>;

export const workspaceValidationScopeSchema = z.enum([
  "changes",
  "paths",
  "repository",
]);

export type WorkspaceValidationScope = z.infer<typeof workspaceValidationScopeSchema>;

export const runWorkspaceValidationInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    root: relativePathSchema.default("."),
    validation: workspaceValidationNameSchema,
    scope: workspaceValidationScopeSchema.default("changes"),
    paths: z.array(relativePathSchema).max(20).default([]),
    maxFindings: z.number().int().positive().max(200).default(100),
    timeoutMs: synchronousTimeoutMsSchema,
  })
  .strict()
  .superRefine(({ scope, paths }, context) => {
    if (scope === "paths" && paths.length === 0) {
      context.addIssue({
        code: "custom",
        path: ["paths"],
        message: "paths must contain at least one item when scope is paths.",
      });
    }
  });

export type RunWorkspaceValidationInput = z.input<typeof runWorkspaceValidationInputSchema>;

export const workspaceValidationFindingSchema = z
  .object({
    ruleId: z.string().min(1),
    severity: z.enum(["info", "warning", "error"]),
    message: z.string().min(1),
    path: z.string().min(1),
    line: z.number().int().positive().optional(),
    column: z.number().int().positive().optional(),
    source: z.enum(["git", "format", "ast-grep", "gitleaks"]),
    fingerprint: z.string().min(1).optional(),
  })
  .strict();

export type WorkspaceValidationFinding = z.infer<typeof workspaceValidationFindingSchema>;

export const workspaceValidationToolSchema = z
  .object({
    name: z.string().min(1),
    version: z.string().min(1).optional(),
    available: z.boolean(),
  })
  .strict();

export const runWorkspaceValidationResultSchema = z
  .object({
    workspaceId: z.string().min(1),
    root: z.string().min(1),
    validation: workspaceValidationNameSchema,
    scope: workspaceValidationScopeSchema,
    executed: z.boolean(),
    passed: z.boolean(),
    tool: workspaceValidationToolSchema,
    filesScanned: z.number().int().nonnegative(),
    findings: z.array(workspaceValidationFindingSchema),
    findingsCount: z.number().int().nonnegative(),
    truncated: z.boolean(),
    durationMs: z.number().int().nonnegative(),
    issues: z.array(z.string()),
    warnings: z.array(z.string()),
  })
  .strict();

export type RunWorkspaceValidationResult = z.infer<typeof runWorkspaceValidationResultSchema>;

export const runWorkspaceValidationsInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    root: relativePathSchema.default("."),
    validations: z.array(workspaceValidationNameSchema).min(1).max(4),
    scope: workspaceValidationScopeSchema.default("changes"),
    paths: z.array(relativePathSchema).max(20).default([]),
    maxFindings: z.number().int().positive().max(200).default(100),
    timeoutMs: synchronousTimeoutMsSchema,
    stopOnFailure: z.boolean().default(false),
  })
  .strict()
  .superRefine(({ validations, scope, paths }, context) => {
    if (scope === "paths" && paths.length === 0) {
      context.addIssue({
        code: "custom",
        path: ["paths"],
        message: "paths must contain at least one item when scope is paths.",
      });
    }

    const unique = new Set<WorkspaceValidationName>();
    for (const [index, validation] of validations.entries()) {
      if (unique.has(validation)) {
        context.addIssue({
          code: "custom",
          path: ["validations", index],
          message: "Validation names must be unique within a suite.",
        });
      }
      unique.add(validation);
    }
  });

export type RunWorkspaceValidationsInput = z.input<
  typeof runWorkspaceValidationsInputSchema
>;

const workspaceValidationSuiteErrorSchema = z
  .object({
    code: z.enum(errorCodes),
    message: z.string(),
  })
  .strict();

export const runWorkspaceValidationsItemResultSchema = z
  .object({
    validation: workspaceValidationNameSchema,
    status: z.enum(["passed", "failed", "error", "skipped_after_failure"]),
    result: runWorkspaceValidationResultSchema.optional(),
    error: workspaceValidationSuiteErrorSchema.optional(),
  })
  .strict()
  .superRefine((item, context) => {
    if (
      ["passed", "failed"].includes(item.status) &&
      item.result === undefined
    ) {
      context.addIssue({
        code: "custom",
        path: ["result"],
        message: "result is required when validation execution completed.",
      });
    }
    if (item.status === "error" && item.error === undefined) {
      context.addIssue({
        code: "custom",
        path: ["error"],
        message: "error is required when validation execution errors.",
      });
    }
  });

export const runWorkspaceValidationsResultSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    root: relativePathSchema,
    scope: workspaceValidationScopeSchema,
    stopOnFailure: z.boolean(),
    completed: z.boolean(),
    passed: z.boolean(),
    attemptedCount: z.number().int().nonnegative().max(4),
    skippedCount: z.number().int().nonnegative().max(4),
    items: z.array(runWorkspaceValidationsItemResultSchema).min(1).max(4),
  })
  .strict();

export type RunWorkspaceValidationsResult = z.infer<
  typeof runWorkspaceValidationsResultSchema
>;

const commandExecutionCommonSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    cwd: relativePathSchema.optional(),
    timeoutMs: routableCommandTimeoutMsSchema,
    elevated: z.boolean().optional(),
    confirmationId: z.string().min(1).max(128).optional(),
  })
  .strict();

export const directRunCommandInputSchema = commandExecutionCommonSchema
  .extend({
    command: z.string().min(1).max(32_000),
    shell: shellNameSchema,
  })
  .strict();

export type DirectRunCommandInput = z.infer<
  typeof directRunCommandInputSchema
>;

export const runCommandInputSchema = directRunCommandInputSchema;

export type RunCommandInput = z.infer<typeof runCommandInputSchema>;

/** Canonical object-shaped schema published through MCP tools/list. */
export const runCommandToolInputSchema = runCommandInputSchema;

export const commandExecutedResultSchema = z
  .object({
    status: z.literal("executed"),
    shell: shellNameSchema,
    cwd: z.string(),
    exitCode: z.number().int().nullable(),
    stdout: z.string(),
    stderr: z.string(),
    timedOut: z.boolean(),
    lifecycle: operationLifecycleSchema.optional(),
  })
  .strict();

export const commandBackgroundTaskResultSchema = backgroundTaskStartedResultSchema;

export const runCommandResultSchema = z.discriminatedUnion("status", [
  commandExecutedResultSchema,
  commandConfirmationRequiredResultSchema,
  commandBackgroundTaskResultSchema,
]);

export type RunCommandResult = z.infer<typeof runCommandResultSchema>;

export const commandMcpOutputSchema = z
  .object({
    status: z.enum([
      "executed",
      "confirmation_required",
      "background_task_started",
    ]),
    shell: shellNameSchema.optional(),
    cwd: z.string().optional(),
    exitCode: z.number().int().nullable().optional(),
    stdout: z.string().optional(),
    stderr: z.string().optional(),
    timedOut: z.boolean().optional(),
    lifecycle: operationLifecycleSchema.optional(),
    confirmationId: z.string().optional(),
    expiresAt: z.iso.datetime().optional(),
    reasons: z.array(z.string().min(1)).optional(),
    task: backgroundTaskRecordSchema.optional(),
  })
  .strict();

export const runCommandMcpResultSchema = commandMcpOutputSchema;

export const searchFilesInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    query: z.string().min(1),
    root: relativePathSchema.optional(),
    glob: z.string().min(1).optional(),
    caseSensitive: z.boolean().default(false),
  })
  .strict();

export type SearchFilesInput = z.input<typeof searchFilesInputSchema>;

export const searchFilesBatchItemInputSchema = z
  .object({
    query: z.string().min(1),
    root: relativePathSchema.optional(),
    glob: z.string().min(1).optional(),
    caseSensitive: z.boolean().default(false),
  })
  .strict();

export const searchFilesBatchInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    items: z.array(searchFilesBatchItemInputSchema).min(1).max(8),
  })
  .strict();

export type SearchFilesBatchInput = z.infer<typeof searchFilesBatchInputSchema>;

export const gitDiffModeSchema = z.enum(["none", "summary", "full"]);

export type GitDiffMode = z.infer<typeof gitDiffModeSchema>;

const receiptInventoryCount = z.number().int().min(0).max(10_000);
export const gitReceiptInventoryInputSchema = z.strictObject({
  workspaceId: workspaceIdSchema,
  includeDiagnostic: z.boolean().optional(),
  includeIdentityDetail: z.boolean().optional(),
  includePendingOperations: z.boolean().optional(),
});
export type GitReceiptInventoryInput = z.infer<typeof gitReceiptInventoryInputSchema>;
const receiptInventoryReason = z.enum(["busy_or_inconsistent", "inaccessible"]);
const receiptInventoryDiagnostic = z.enum([
  "layout_conflict",
  "migration_incomplete",
  "lease_present",
  "unexpected_entry",
  "inventory_limit",
  "invalid_receipt",
  "identity_mismatch",
  "snapshot_changed",
]);
export type GitReceiptInventoryDiagnostic = z.infer<typeof receiptInventoryDiagnostic>;
const receiptInventoryLayout = z.enum(["legacy", "external"]);
const receiptInventoryIdentityMismatch = z.strictObject({
  layout: receiptInventoryLayout,
  workspaceIdMismatch: z.boolean(),
  filenameDigestMismatch: z.boolean(),
}).refine((value) => value.workspaceIdMismatch || value.filenameDigestMismatch,
  "At least one receipt identity check must disagree.");
export type GitReceiptInventoryIdentityMismatch = z.infer<typeof receiptInventoryIdentityMismatch>;
const receiptInventoryCounts = z.strictObject({
  reserved: receiptInventoryCount,
  executing: receiptInventoryCount,
  completed: receiptInventoryCount,
  reconciliation_required: receiptInventoryCount,
});
const pendingReceiptStates = ["reserved", "executing", "reconciliation_required"] as const;
const receiptPendingOperation = z.strictObject({
  operation: mutationReceiptOperationSchema,
  reserved: receiptInventoryCount,
  executing: receiptInventoryCount,
  reconciliation_required: receiptInventoryCount,
});
export type GitReceiptPendingOperation = z.infer<typeof receiptPendingOperation>;
const receiptPendingOperations = z.array(receiptPendingOperation).refine((groups) =>
  new Set(groups.map(({ operation }) => operation)).size === groups.length &&
  groups.every(group => pendingReceiptStates.some(state => group[state] > 0)),
  "Each operation must appear once and have at least one pending receipt.");

export const gitReceiptInventoryResultSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("absent"), count: z.literal(0) }),
  z.strictObject({ state: z.literal("unsupported") }),
  z.strictObject({
    state: z.literal("blocked"),
    reason: receiptInventoryReason,
    diagnostic: receiptInventoryDiagnostic.optional(),
    identityMismatch: receiptInventoryIdentityMismatch.optional(),
  }),
  z.strictObject({
    state: z.literal("ready"),
    layout: receiptInventoryLayout,
    count: receiptInventoryCount,
    counts: receiptInventoryCounts,
    pendingByOperation: receiptPendingOperations.optional(),
  }),
]).refine((value) => value.state !== "ready" ||
  Object.values(value.counts).reduce((sum, count) => sum + count, 0) === value.count,
  "Receipt totals must match the inventory count.")
  .refine((value) => {
    if (value.state !== "ready" || value.pendingByOperation === undefined) return true;
    const groups = value.pendingByOperation;
    return pendingReceiptStates.every(state =>
      groups.reduce((total, group) => total + group[state], 0) === value.counts[state]);
  }, "Pending operation totals must match the inventory.")
  .refine((value) => value.state !== "blocked" || value.identityMismatch === undefined ||
    (value.diagnostic === "identity_mismatch" && value.reason === "busy_or_inconsistent"),
    "Receipt identity details require an identity mismatch.");
export type GitReceiptInventoryResult = z.infer<typeof gitReceiptInventoryResultSchema>;

// The MCP SDK publishes output schemas with an object root. Keep the strict
// state-specific contract for execution and use the same validator here.
export const gitReceiptInventoryMcpOutputSchema = z.strictObject({
  state: z.enum(["absent", "unsupported", "blocked", "ready"]),
  reason: receiptInventoryReason.optional(),
  diagnostic: receiptInventoryDiagnostic.optional(),
  identityMismatch: receiptInventoryIdentityMismatch.optional(),
  layout: receiptInventoryLayout.optional(),
  count: receiptInventoryCount.optional(),
  counts: receiptInventoryCounts.optional(),
  pendingByOperation: receiptPendingOperations.optional(),
}).refine((value) => gitReceiptInventoryResultSchema.safeParse(value).success,
  "Receipt inventory must match its state.");

// The public query is served by Edge, which owns the account-scoped audit.
export const gitReceiptOriginInputSchema = z.strictObject({
  workspaceId: workspaceIdSchema,
  repositoryId: repositoryIdSchema,
});
export const gitReceiptOriginResultSchema = z.strictObject({
  status: z.enum(["verified", "insufficient", "ambiguous", "unavailable"]),
  reason: z.enum([
    "historical_scope_match", "no_eligible_receipt", "scope_unresolved",
    "device_mismatch", "repository_mismatch", "repository_binding_unproven",
    "history_missing_or_expired", "audit_incomplete", "conflicting_evidence",
    "unsupported_or_unavailable",
  ]),
}).refine(value =>
  value.status === "verified" ? value.reason === "historical_scope_match" :
  value.status === "ambiguous" ? value.reason === "conflicting_evidence" :
  value.status === "unavailable" ? value.reason === "unsupported_or_unavailable" :
  !["historical_scope_match", "conflicting_evidence", "unsupported_or_unavailable"].includes(value.reason),
  "Receipt origin reason must match its status.");
export type GitReceiptOriginResult = z.infer<typeof gitReceiptOriginResultSchema>;

// Internal Edge-to-companion projection, never a public MCP output schema.
// Do not include receipt contents, keys, paths, or the historical workspace ID.
export const gitReceiptOriginProbeInputSchema = z.strictObject({ workspaceId: workspaceIdSchema });
export type GitReceiptOriginProbeInput = z.infer<typeof gitReceiptOriginProbeInputSchema>;
const originDigest = z.string().regex(/^[a-f0-9]{64}$/u);
const originRepository = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u).max(200);
export const gitReceiptOriginProbeResultSchema = z.strictObject({
  state: z.enum(["candidate", "no_eligible_receipt", "scope_unresolved", "unavailable"]),
  workspaceDigest: originDigest.optional(),
  operationTargetDigest: originDigest.optional(),
  canonicalRepository: originRepository.optional(),
  repositoryTarget: z.enum(["matching", "divergent", "unproven"]).optional(),
}).refine(value => value.state === "candidate"
  ? value.workspaceDigest !== undefined && value.operationTargetDigest !== undefined &&
    value.canonicalRepository !== undefined && value.repositoryTarget !== undefined
  : value.workspaceDigest === undefined && value.operationTargetDigest === undefined &&
    value.canonicalRepository === undefined && value.repositoryTarget === undefined,
  "Only an eligible legacy receipt can carry an internal origin projection.");
export type GitReceiptOriginProbeResult = z.infer<typeof gitReceiptOriginProbeResultSchema>;

// Internal host observation only; never transfers receipt bytes or authorizes activation.
export const gitReceiptFenceProbeInputSchema = z.strictObject({
  workspaceId: workspaceIdSchema,
  materializationPath: z.string().min(1).max(4096).refine(value => !/[\u0000\r\n]/u.test(value)),
  canonicalRepository: originRepository,
  digest: originDigest,
});
export type GitReceiptFenceProbeInput = z.infer<typeof gitReceiptFenceProbeInputSchema>;
export const gitReceiptFenceProbeResultSchema = z.strictObject({
  state: z.enum(["verified", "unavailable"]),
  workspaceId: workspaceIdSchema.optional(),
  canonicalRepository: originRepository.optional(),
  digest: originDigest.optional(),
  count: z.number().int().min(0).max(10_000).optional(),
}).refine(value => value.state === "verified"
  ? value.workspaceId !== undefined && value.canonicalRepository !== undefined &&
    value.digest !== undefined && value.count !== undefined
  : value.workspaceId === undefined && value.canonicalRepository === undefined &&
    value.digest === undefined && value.count === undefined,
  "Only a verified fence can carry a proof.");
export type GitReceiptFenceProbeResult = z.infer<typeof gitReceiptFenceProbeResultSchema>;

export const inspectGitInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    root: relativePathSchema.default("."),
    diffMode: gitDiffModeSchema.default("summary"),
    paths: z.array(relativePathSchema).max(20).default([]),
    maxDiffBytes: z.number().int().positive().max(1_000_000).default(40_000),
    timeoutMs: synchronousTimeoutMsSchema,
  })
  .strict();

export type InspectGitInput = z.input<typeof inspectGitInputSchema>;

export const getWorkspaceContextInputSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    root: relativePathSchema.optional(),
  })
  .strict();

export type GetWorkspaceContextInput = z.infer<typeof getWorkspaceContextInputSchema>;

export const instructionFileSchema = z
  .object({
    name: z.string(),
    path: z.string(),
    exists: z.literal(true),
  })
  .strict();

export const skillSummarySchema = z
  .object({
    name: z.string(),
    /** Path relative to the workspace root. */
    skillFilePath: z.string(),
    source: z.enum(["project-cursor", "project-pi"]),
  })
  .strict();

export type SkillSummary = z.infer<typeof skillSummarySchema>;

export const gitWorktreeHintSchema = z
  .object({
    isGitRepository: z.boolean(),
    currentBranch: z.string().optional(),
    isDirty: z.boolean().optional(),
    suggestedWorktreeRoot: z.string().optional(),
  })
  .strict();

export const getWorkspaceContextResultSchema = z
  .object({
    workspaceId: z.string(),
    rootPath: z.string(),
    instructionFiles: z.array(instructionFileSchema),
    availableInstructionFiles: z.array(z.string()),
    skills: z.array(skillSummarySchema),
    git: gitWorktreeHintSchema,
    /** Untrusted operational observations injected by the authenticated Edge. */
    operationalBriefing: z.string().max(18_000).optional(),
  })
  .strict();

export type GetWorkspaceContextResult = z.infer<typeof getWorkspaceContextResultSchema>;

export const workspaceSummarySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    workspaceKind: workspaceKindSchema.optional(),
    enabled: z.literal(true),
    permissionProfile: permissionProfileSchema,
    confirmationMode: confirmationModeSchema,
    writesEnabled: z.boolean(),
    shellsEnabled: z.boolean(),
    allowedShells: z.array(shellNameSchema),
  })
  .strict();

export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>;

export const listWorkspacesResultSchema = z.array(workspaceSummarySchema);

export const listFilesResultSchema = z
  .object({
    files: z.array(z.string()),
    truncated: z.boolean(),
  })
  .strict();

export type ListFilesResult = z.infer<typeof listFilesResultSchema>;

export const listWorkspaceRootsResultSchema = z
  .object({
    roots: z.array(z.string()),
    truncated: z.boolean(),
  })
  .strict();

export type ListWorkspaceRootsResult = z.infer<typeof listWorkspaceRootsResultSchema>;

export const readFileResultSchema = z
  .object({
    path: z.string(),
    content: z.string(),
    startLine: z.number().int(),
    endLine: z.number().int(),
    totalLines: z.number().int().nonnegative(),
    sizeBytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    encoding: textEncodingSchema,
    lineEnding: lineEndingSchema,
  })
  .strict();

export type ReadFileResult = z.infer<typeof readFileResultSchema>;

export const readFilesItemResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ok"),
      requestedPath: z.string(),
      result: readFileResultSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("error"),
      requestedPath: z.string(),
      error: z
        .object({
          code: z.enum(errorCodes),
          message: z.string(),
        })
        .strict(),
    })
    .strict(),
]);

export const readFilesResultSchema = z
  .object({
    items: z.array(readFilesItemResultSchema),
  })
  .strict();

export type ReadFilesResult = z.infer<typeof readFilesResultSchema>;

export const readBinaryFileResultSchema = z
  .object({
    path: z.string(),
    contentBase64: z.string(),
    sizeBytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type ReadBinaryFileResult = z.infer<typeof readBinaryFileResultSchema>;

export const searchMatchSchema = z
  .object({
    path: z.string(),
    line: z.number().int().positive(),
    column: z.number().int().positive(),
    snippet: z.string(),
  })
  .strict();

export type SearchMatch = z.infer<typeof searchMatchSchema>;

export const searchFilesResultSchema = z
  .object({
    matches: z.array(searchMatchSchema),
    truncated: z.boolean(),
    skippedFiles: z.number().int().nonnegative(),
  })
  .strict();

export type SearchFilesResult = z.infer<typeof searchFilesResultSchema>;

export const searchFilesBatchItemResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ok"),
      query: z.string(),
      result: searchFilesResultSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("error"),
      query: z.string(),
      error: z
        .object({
          code: z.enum(errorCodes),
          message: z.string(),
        })
        .strict(),
    })
    .strict(),
]);

export const searchFilesBatchResultSchema = z
  .object({
    items: z.array(searchFilesBatchItemResultSchema),
  })
  .strict();

export type SearchFilesBatchResult = z.infer<typeof searchFilesBatchResultSchema>;

export const gitStatusEntrySchema = z
  .object({
    path: z.string(),
    indexStatus: z.string(),
    workTreeStatus: z.string(),
    originalPath: z.string().optional(),
  })
  .strict();

export type GitStatusEntry = z.infer<typeof gitStatusEntrySchema>;

export const inspectGitResultSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    root: z.string().min(1),
    branch: z.string().min(1),
    diffMode: gitDiffModeSchema,
    status: z.array(gitStatusEntrySchema),
    repositoryDirty: z.boolean().optional(),
    staged: z.string(),
    unstaged: z.string(),
    truncated: z.boolean(),
  })
  .strict();

export type InspectGitResult = z.infer<typeof inspectGitResultSchema>;

export const operationContextSchema = z
  .object({
    correlationId: z.string().min(1).max(128).optional(),
    invocationId: z.string().min(1).max(128).optional(),
    idempotencyKey: z.string().min(1).max(128).optional(),
    ownerScope: z.string().min(1).max(256).optional(),
    deadline: operationDeadlineSchema.optional(),
  })
  .strict();

export type OperationContext = z.infer<typeof operationContextSchema> & {
  signal?: AbortSignal;
  latency?: { requestId?: string; relayRequestId?: string; gatewayRequestId?: string; gatewayStartedAt?: number };
};

export const relayOperationContextSchema = operationContextSchema.pick({
  correlationId: true,
  invocationId: true,
  idempotencyKey: true,
  ownerScope: true,
});

export type RelayOperationContext = z.infer<typeof relayOperationContextSchema>;

export const httpGetInputSchema = z
  .object({
    workspaceId: z.string().trim().min(1),
    url: z.string().min(9).max(2_048).regex(/^https:\/\//iu, "http_get only fetches https:// URLs."),
    maxBytes: z.number().int().min(1_024).max(262_144).default(65_536),
  })
  .strict();
export type HttpGetInput = z.input<typeof httpGetInputSchema>;

export const httpGetResultSchema = z
  .object({
    url: z.string().url(),
    status: z.number().int().min(100).max(599),
    contentType: z.string().max(256).nullable(),
    body: z.string(),
    bodyEncoding: z.enum(["utf8", "base64"]),
    truncated: z.boolean(),
    redirects: z.number().int().min(0).max(3),
  })
  .strict();
export type HttpGetResult = z.infer<typeof httpGetResultSchema>;

export const sourceControlRelayOperations = [
  "gitCreateBranch",
  "gitDeleteBranch",
  "gitCreateWorktree",
  "gitRemoveWorktree",
  "gitDetachWorktree",
  "gitStashPaths",
  "gitStagePaths",
  "gitUnstagePaths",
  "gitCommit",
  "gitMergeBranch",
  "gitSyncBranch",
  "gitPushBranch",
  "gitPublishTag",
  "githubGetRepository",
  "githubGetCommitChecks",
  "githubWorkflowOperation",
  "githubRerunFailedJobs",
  "githubMaterializeActionsArtifact",
  "githubStartCommitChecksWatch",
  "githubGetCommitChecksWatches",
  "githubWaitCommitChecksWatch",
  "githubCreateRepository",
  "githubGetPullRequest",
  "githubCreatePullRequest",
  "githubClosePullRequest",
  "githubMarkPullRequestReady",
  "githubMergePullRequest",
  "githubRead",
  "githubIssueWrite",
] as const;
export type SourceControlRelayOperation = (typeof sourceControlRelayOperations)[number];

export const relayOperations = [
  "listWorkspaces",
  "listWorkspaceRoots",
  "listFiles",
  "readFile",
  "readBinaryFile",
  "writeFile",
  "patchFile",
  "deleteFile",
  "getReleaseState",
  "oracleListInstances",
  "oracleDiskAudit",
  "oracleDiskAuditProvision",
  "credentialServiceProvision",
  "oracleAdmin",
  "remoteHostAdmin",
  "remoteHostEnrollment",
  "oracleAptMaintenance",
  "workspaceInstallDependencies",
  "oracleReleaseAdvance",
  "mcpUpdate",
  "prepareRelease",
  "promoteRelease",
  "archiveReleaseCandidate",
  "pruneReleases",
  "runValidation",
  "runCommand",
  "searchFiles",
  "inspectGit",
  "gitReceiptInventory",
  "getWorkspaceContext",
  "startBackgroundTask",
  "getBackgroundTask",
  "waitBackgroundTask",
  "listBackgroundTasks",
  "cancelBackgroundTask",
  "readBackgroundTaskLogs",
  "writeBackgroundTaskStdin",
  "readBackgroundTaskOutput",
  "httpGet",
  ...sourceControlRelayOperations,
] as const;

export const relayOperationSchema = z.enum(relayOperations);

export type RelayOperation = z.infer<typeof relayOperationSchema>;

const relayRequestBase = {
  version: z.literal(1),
  type: z.literal("request"),
  requestId: z.uuid(),
  deadline: operationDeadlineSchema,
  context: relayOperationContextSchema.optional(),
};

export const relayRequestSchema = z.discriminatedUnion("operation", [
  z.object({
    ...relayRequestBase,
    operation: z.literal("listWorkspaces"),
    input: z.object({}).strict(),
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("listWorkspaceRoots"),
    input: listWorkspaceRootsInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("listFiles"),
    input: listFilesInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("readFile"),
    input: readFileInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("readBinaryFile"),
    input: readBinaryFileInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("writeFile"),
    input: writeFileInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("patchFile"),
    input: patchFileInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("deleteFile"),
    input: deleteFileInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("getReleaseState"),
    input: getReleaseStateInputSchema,
  }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("oracleListInstances"), input: oracleListInstancesInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("oracleDiskAudit"), input: oracleDiskAuditInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("oracleDiskAuditProvision"), input: oracleDiskAuditProvisionInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("credentialServiceProvision"), input: credentialServiceProvisionInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("oracleAdmin"), input: oracleAdminInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("remoteHostAdmin"), input: remoteHostAdminInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("remoteHostEnrollment"), input: remoteHostEnrollmentInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("oracleAptMaintenance"), input: oracleAptMaintenanceInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("workspaceInstallDependencies"), input: workspaceDependencyInstallInputSchema }).strict(),
  z.object({...relayRequestBase,operation:z.literal("oracleReleaseAdvance"),
    input:oracleReleaseAdvanceInputSchema}).strict(),
  z.object({...relayRequestBase,operation:z.literal("mcpUpdate"),input:mcpUpdateInputSchema}).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("prepareRelease"),
    input: prepareReleaseInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("promoteRelease"),
    input: promoteReleaseInputSchema,
  }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("archiveReleaseCandidate"), input: archiveReleaseCandidateInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("pruneReleases"), input: pruneReleasesInputSchema }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("runValidation"),
    input: runWorkspaceValidationInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("runCommand"),
    input: runCommandInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("searchFiles"),
    input: searchFilesInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("gitReceiptInventory"),
    input: gitReceiptInventoryInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("inspectGit"),
    input: inspectGitInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("getWorkspaceContext"),
    input: getWorkspaceContextInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("startBackgroundTask"),
    input: startBackgroundTaskInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("getBackgroundTask"),
    input: getBackgroundTaskInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("waitBackgroundTask"),
    input: waitBackgroundTaskInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("listBackgroundTasks"),
    input: listBackgroundTasksInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("cancelBackgroundTask"),
    input: cancelBackgroundTaskInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("readBackgroundTaskLogs"),
    input: readBackgroundTaskLogsInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("writeBackgroundTaskStdin"),
    input: writeBackgroundTaskStdinInputSchema,
  }).strict(),
  z.object({
    ...relayRequestBase,
    operation: z.literal("readBackgroundTaskOutput"),
    input: readBackgroundTaskOutputInputSchema,
  }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("gitCreateBranch"), input: gitCreateBranchInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("gitDeleteBranch"), input: gitDeleteBranchInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("gitCreateWorktree"), input: gitCreateWorktreeInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("gitRemoveWorktree"), input: gitRemoveWorktreeInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("gitDetachWorktree"), input: gitDetachWorktreeInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("gitStashPaths"), input: gitStashPathsInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("gitStagePaths"), input: gitStagePathsInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("gitUnstagePaths"), input: gitUnstagePathsInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("gitCommit"), input: gitCommitInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("gitMergeBranch"), input: gitMergeBranchInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("gitSyncBranch"), input: gitSyncBranchInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("gitPushBranch"), input: gitPushBranchInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("gitPublishTag"), input: gitPublishTagInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubGetRepository"), input: githubGetRepositoryInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubGetCommitChecks"), input: githubGetCommitChecksInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubWorkflowOperation"), input: githubWorkflowOperationInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubRerunFailedJobs"), input: githubRerunFailedJobsInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubMaterializeActionsArtifact"), input: githubMaterializeActionsArtifactInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubStartCommitChecksWatch"), input: githubStartCommitChecksWatchInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubGetCommitChecksWatches"), input: githubGetCommitChecksWatchesInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubWaitCommitChecksWatch"), input: githubWaitCommitChecksWatchInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubCreateRepository"), input: githubCreateRepositoryInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubGetPullRequest"), input: githubGetPullRequestInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubCreatePullRequest"), input: githubCreatePullRequestInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubClosePullRequest"), input: githubClosePullRequestInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubMarkPullRequestReady"), input: githubMarkPullRequestReadyInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubMergePullRequest"), input: githubMergePullRequestInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubRead"), input: githubReadInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("githubIssueWrite"), input: githubIssueWriteInputSchema }).strict(),
  z.object({ ...relayRequestBase, operation: z.literal("httpGet"), input: httpGetInputSchema }).strict(),
]);

export type RelayRequest = z.infer<typeof relayRequestSchema>;

export const relayCancellationSchema = z
  .object({
    version: z.literal(1),
    type: z.literal("cancel"),
    requestId: z.uuid(),
    reason: z.enum(["cancelled", "client_disconnected", "upstream_timeout"]),
  })
  .strict();
export type RelayCancellation = z.infer<typeof relayCancellationSchema>;

export const relayAgentMessageSchema = z.union([
  relayRequestSchema,
  relayCancellationSchema,
]);
export type RelayAgentMessage = z.infer<typeof relayAgentMessageSchema>;

export const serializedErrorSchema = z
  .object({
    code: z.enum(errorCodes),
    message: z.string(),
    lifecycle: operationLifecycleSchema.optional(),
    details: errorDetailsSchema.optional(),
  })
  .strict();

export const relayResponseSchema = z.discriminatedUnion("ok", [
  z
    .object({
      version: z.literal(1),
      type: z.literal("response"),
      requestId: z.uuid(),
      ok: z.literal(true),
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      version: z.literal(1),
      type: z.literal("response"),
      requestId: z.uuid(),
      ok: z.literal(false),
      error: serializedErrorSchema,
    })
    .strict(),
]);

export type RelayResponse = z.infer<typeof relayResponseSchema>;

export const agentHelloSchema = z
  .object({
    version: z.literal(1),
    type: z.literal("hello"),
    agentId: z.string().min(1).max(128),
    // Aceita operacoes futuras no hello; o gateway filtra pelo relayResultSchemas local.
    capabilities: z.array(z.string().min(1).max(64)).min(1),
  })
  .strict();

export type AgentHello = z.infer<typeof agentHelloSchema>;

export const relayResultSchemas = {
  listWorkspaces: listWorkspacesResultSchema,
  listWorkspaceRoots: listWorkspaceRootsResultSchema,
  listFiles: listFilesResultSchema,
  readFile: readFileResultSchema,
  readBinaryFile: readBinaryFileResultSchema,
  writeFile: writeFileResultSchema,
  patchFile: patchFileResultSchema,
  deleteFile: deleteFileResultSchema,
  getReleaseState: getReleaseStateResultSchema,
  oracleListInstances: oracleListInstancesResultSchema,
  oracleDiskAudit: oracleDiskAuditResultSchema,
  oracleDiskAuditProvision: oracleDiskAuditProvisionResultSchema,
  credentialServiceProvision: credentialServiceProvisionResultSchema,
  oracleAdmin: oracleAdminResultSchema,
  remoteHostAdmin: remoteHostAdminResultSchema,
  remoteHostEnrollment: remoteHostEnrollmentResultSchema,
  oracleAptMaintenance: oracleAptMaintenanceResultSchema,
  workspaceInstallDependencies: startBackgroundTaskResultSchema,
  oracleReleaseAdvance:oracleReleaseAdvanceResultSchema,
  mcpUpdate:mcpUpdateResultSchema,
  prepareRelease: prepareReleaseResultSchema,
  promoteRelease: promoteReleaseResultSchema,
  archiveReleaseCandidate: archiveReleaseCandidateResultSchema,
  pruneReleases: pruneReleasesResultSchema,
  runValidation: runWorkspaceValidationResultSchema,
  runCommand: runCommandResultSchema,
  searchFiles: searchFilesResultSchema,
  inspectGit: inspectGitResultSchema,
  gitReceiptInventory: gitReceiptInventoryResultSchema,
  getWorkspaceContext: getWorkspaceContextResultSchema,
  startBackgroundTask: startBackgroundTaskResultSchema,
  getBackgroundTask: backgroundTaskResultSchema,
  waitBackgroundTask: backgroundTaskWaitResultSchema,
  listBackgroundTasks: backgroundTaskListResultSchema,
  cancelBackgroundTask: backgroundTaskResultSchema,
  readBackgroundTaskLogs: backgroundTaskLogsLookupResultSchema,
  writeBackgroundTaskStdin: backgroundTaskStdinResultSchema,
  readBackgroundTaskOutput: backgroundTaskOutputResultSchema,
  gitCreateBranch: gitCreateBranchResultSchema,
  gitDeleteBranch: gitDeleteBranchResultSchema,
  gitCreateWorktree: gitCreateWorktreeResultSchema,
  gitRemoveWorktree: gitRemoveWorktreeResultSchema,
  gitDetachWorktree: gitDetachWorktreeResultSchema,
  gitStashPaths: gitStashPathsResultSchema,
  gitStagePaths: gitStagePathsResultSchema,
  gitUnstagePaths: gitUnstagePathsResultSchema,
  gitCommit: gitCommitResultSchema,
  gitMergeBranch: gitMergeBranchResultSchema,
  gitSyncBranch: gitSyncBranchResultSchema,
  gitPushBranch: gitPushBranchResultSchema,
  gitPublishTag: gitPublishTagResultSchema,
  githubGetRepository: githubRepositoryResultSchema,
  githubGetCommitChecks: githubCommitChecksResultSchema,
  githubWorkflowOperation: githubWorkflowOperationResultSchema,
  githubRerunFailedJobs: githubRerunFailedJobsResultSchema,
  githubMaterializeActionsArtifact: githubMaterializeActionsArtifactResultSchema,
  githubStartCommitChecksWatch: githubStartCommitChecksWatchResultSchema,
  githubGetCommitChecksWatches: githubGetCommitChecksWatchesResultSchema,
  githubWaitCommitChecksWatch: githubWaitCommitChecksWatchResultSchema,
  githubCreateRepository: githubCreateRepositoryResultSchema,
  githubGetPullRequest: githubPullRequestResultSchema,
  githubCreatePullRequest: githubCreatePullRequestResultSchema,
  githubClosePullRequest: githubClosePullRequestResultSchema,
  githubMarkPullRequestReady: githubMarkPullRequestReadyResultSchema,
  githubMergePullRequest: githubMergePullRequestResultSchema,
  githubRead: githubReadResultSchema,
  githubIssueWrite: githubIssueWriteResultSchema,
  httpGet: httpGetResultSchema,
} as const;
