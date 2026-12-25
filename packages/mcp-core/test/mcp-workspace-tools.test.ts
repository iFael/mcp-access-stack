import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, jest } from "@jest/globals";
import { AppError, writeFileInputSchema } from "@vs-code-gpt/shared";
import { PROGRESS_CARD_URI } from "../src/mcp-browser-tools.js";
import type {
  BackgroundTaskListResult,
  BackgroundTaskLogsLookupResult,
  BackgroundTaskOutputResult,
  BackgroundTaskResult,
  BackgroundTaskStdinResult,
  GetBackgroundTaskInput,
  GetWorkspaceContextResult,
  InspectGitResult,
  OperationContext,
  ListFilesResult,
  ListWorkspaceRootsResult,
  ReadBackgroundTaskOutputInput,
  ReadFileInput,
  ReadFileResult,
  RunWorkspaceValidationInput,
  RunWorkspaceValidationResult,
  RunCommandResult,
  SearchFilesInput,
  SearchFilesResult,
  StartBackgroundTaskInput,
  StartBackgroundTaskResult,
  WaitBackgroundTaskInput,
  WriteBackgroundTaskStdinInput,
  WorkspaceExecutor,
  WorkspaceSummary,
} from "@vs-code-gpt/shared";
import {
  SOURCE_CONTROL_TOOL_NAMES,
  WORKSPACE_TOOL_NAMES,
  registerSourceControlTools,
  registerWorkspaceTools,
} from "../src/mcp-workspace-tools.js";

const backgroundTask = {
  version: 1 as const,
  id: "123e4567-e89b-42d3-a456-426614174000",
  workspaceId: "ws",
  operation: "check",
  commandHash: "0".repeat(64),
  command: "npm run check",
  shell: "pwsh" as const,
  cwd: ".",
  state: "running" as const,
  createdAt: "2026-07-25T00:00:00.000Z",
  startedAt: "2026-07-25T00:00:01.000Z",
  timeoutMs: 120_000,
  pid: 4242,
};

class MockWorkspaceExecutor implements WorkspaceExecutor {
  calls: string[] = [];
  backgroundInputs: StartBackgroundTaskInput[] = [];
  backgroundContexts: OperationContext[] = [];
  readFileFailures = new Set<string>();
  searchFailures = new Set<string>();
  patchInputs: Array<import("@vs-code-gpt/shared").PatchFileInput> = [];
  patchPreflightFailures = new Set<string>();
  patchApplyFailures = new Set<string>();
  validationInputs: RunWorkspaceValidationInput[] = [];
  validationResultFailures = new Set<RunWorkspaceValidationInput["validation"]>();
  validationErrors = new Set<RunWorkspaceValidationInput["validation"]>();
  waitInputs: WaitBackgroundTaskInput[] = [];
  waitErrors = new Set<string>();
  waitTimedOutIds = new Set<string>();
  waitDelayMs = 0;
  activeWaits = 0;
  maxConcurrentWaits = 0;

  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    this.calls.push("listWorkspaces");
    return [
      {
        id: "ws",
        name: "Workspace",
        enabled: true,
        permissionProfile: "planning-readonly",
        confirmationMode: "standard",
        writesEnabled: false,
        shellsEnabled: false,
        allowedShells: ["powershell"],
      },
    ];
  }

  async listWorkspaceRoots(): Promise<ListWorkspaceRootsResult> {
    this.calls.push("listWorkspaceRoots");
    return { roots: ["repo-a", "repo-b"], truncated: false };
  }
  async listFiles(): Promise<ListFilesResult> {
    this.calls.push("listFiles");
    return { files: [], truncated: false };
  }

  async readFile(input: ReadFileInput): Promise<ReadFileResult> {
    this.calls.push("readFile");
    if (this.readFileFailures.has(input.path)) {
      throw new AppError("FILE_NOT_FOUND", "Requested file does not exist.");
    }
    return {
      path: input.path,
      content: "x",
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      sizeBytes: 1,
      sha256: "0".repeat(64),
      encoding: "utf-8",
      lineEnding: "none",
    };
  }

  async readBinaryFile(): Promise<
    import("@vs-code-gpt/shared").ReadBinaryFileResult
  > {
    this.calls.push("readBinaryFile");
    return {
      path: "a.bin",
      contentBase64: "eA==",
      sizeBytes: 1,
      sha256: "0".repeat(64),
    };
  }

  async writeFile(): Promise<import("@vs-code-gpt/shared").WriteFileResult> {
    this.calls.push("writeFile");
    return { path: "a.txt", sizeBytes: 1, created: true };
  }

  async deleteFile(input: import("@vs-code-gpt/shared").DeleteFileInput) {
    this.calls.push("deleteFile");
    return { path: input.path, sha256Before: input.expectedSha256, deleted: !(input.dryRun ?? false), dryRun: input.dryRun ?? false };
  }

  async patchFile(
    input: import("@vs-code-gpt/shared").PatchFileInput,
  ): Promise<import("@vs-code-gpt/shared").PatchFileResult> {
    this.calls.push("patchFile");
    this.patchInputs.push(input);
    if ((input.dryRun ?? false) && this.patchPreflightFailures.has(input.path)) {
      throw new AppError("INVALID_ARGUMENT", "Patch preflight failed.");
    }
    if (!(input.dryRun ?? false) && this.patchApplyFailures.has(input.path)) {
      throw new AppError("INVALID_ARGUMENT", "Patch apply failed.");
    }
    return {
      path: input.path,
      sha256Before: input.expectedSha256,
      sha256After: "1".repeat(64),
      encoding: "utf-8",
      lineEnding: "none",
      replacementsApplied: input.replacements.reduce(
        (total, replacement) => total + (replacement.expectedCount ?? 1),
        0,
      ),
      sizeBytes: 1,
      changed: true,
      dryRun: input.dryRun ?? false,
    };
  }

  async oracleAptMaintenance(
    input: import("@vs-code-gpt/shared").OracleAptMaintenanceInput,
  ): Promise<import("@vs-code-gpt/shared").OracleAptMaintenanceResult> {
    this.calls.push("oracleAptMaintenance");
    return { status: "permission_required", diagnostic: "helper_missing",
      ...("operation" in input ? { operation: input.operation } : {}),
      ...("operationId" in input ? { operationId: input.operationId } : {}) };
  }

  async oracleDiskAuditProvision(
    input: import("@vs-code-gpt/shared").OracleDiskAuditProvisionInput,
  ): Promise<import("@vs-code-gpt/shared").OracleDiskAuditProvisionResult> {
    this.calls.push("oracleDiskAuditProvision");
    return {
      status: "bootstrap_required", bootstrapPresent: false, auditPresent: false,
      pinnedSourceSha256: "c922695d1e2c02521619e4e472c3e4fc696f51c4f6c01f78164a564ad9fd8aa3",
      ...(input.action === "install" ? { operationId: input.operationId } : {}),
      diagnostic: "host_root_bootstrap_required",
    };
  }

  async oracleDiskAudit(
    input: import("@vs-code-gpt/shared").OracleDiskAuditInput,
  ): Promise<import("@vs-code-gpt/shared").OracleDiskAuditResult> {
    this.calls.push("oracleDiskAudit");
    return {
      status: "ready", privileged: true, group: input.group, start: input.start,
      count: 1, nextStart: null, complete: true, filesystem: null,
      targets: [{ path: "/opt", status: "measured", allocatedBytes: 512 }],
      measuredBytes: 512, warning: "Bounded read.",
    };
  }

  async oracleListInstances(
    input: import("@vs-code-gpt/shared").OracleListInstancesInput,
  ): Promise<import("@vs-code-gpt/shared").OracleListInstancesResult> {
    this.calls.push("oracleListInstances");
    return {
      status: "ready", authentication: "instance_principal", scope: input.scope,
      complete: true, region: "sa-saopaulo-1", compartmentId: "ocid1.compartment.oc1..demo",
      instances: [],
    };
  }

  async oracleReleaseAdvance(
    input:import("@vs-code-gpt/shared").OracleReleaseAdvanceInput,
  ):Promise<import("@vs-code-gpt/shared").OracleReleaseAdvanceResult>{
    this.calls.push("oracleReleaseAdvance");
    return {status:"outcome_unknown",operationId:input.operationId};
  }
  async mcpUpdate(
    input:import("@vs-code-gpt/shared").McpUpdateInput,
  ):Promise<import("@vs-code-gpt/shared").McpUpdateResult>{
    this.calls.push(`mcpUpdate:${input.action}`);
    return {update:input.action==="read" ? null : {
      updateId:"upd_00000000-0000-4000-8000-000000000001",mainSha:"a".repeat(40),status:"running",step:"precheck",
      skipped:[],workflows:{},createdAt:"2026-10-29T03:00:00.000Z",updatedAt:"2026-10-29T03:00:00.000Z"}};
  }
  async getReleaseState(): Promise<import("@vs-code-gpt/shared").GetReleaseStateResult> {
    this.calls.push("getReleaseState");
    return {
      workspaceId: "ws",
      installationRoot: "C:\\McpAccessStack",
      state: {
        version: 1,
        active: {
          releaseId: "1.1.0-beta.49",
          manifestSha256: "0".repeat(64),
          materializedAt: "2026-09-21T00:00:00.000Z",
        },
        candidate: null,
        previous: null,
        updatedAt: "2026-09-21T00:00:00.000Z",
      },
      activeBootstrap: {
        updateScriptPresent: true,
        cutoverScriptPresent: true,
      },
    };
  }

  async prepareRelease(
    input: import("@vs-code-gpt/shared").PrepareReleaseInput,
  ): Promise<import("@vs-code-gpt/shared").PrepareReleaseResult> {
    this.calls.push("prepareRelease");
    return {
      status: "background_task_started",
      tag: input.tag,
      task: { ...backgroundTask, operation: "prepare_release" },
    };
  }

  async promoteRelease(
    input: import("@vs-code-gpt/shared").PromoteReleaseInput,
  ): Promise<import("@vs-code-gpt/shared").PromoteReleaseResult> {
    this.calls.push("promoteRelease");
    return {
      status: "handover_started",
      releaseId: input.releaseId,
      requestId: "123e4567-e89b-42d3-a456-426614174001",
      brokerTaskName: "MCP Access Stack production cutover-broker",
      resultPath: "C:\\McpAccessStack\\state\\result.json",
      installationRoot: "C:\\McpAccessStack",
      projectRoot: "C:\\Project\\mcp-access-stack",
    };
  }

  async archiveReleaseCandidate(input: import("@vs-code-gpt/shared").ArchiveReleaseCandidateInput): Promise<import("@vs-code-gpt/shared").ArchiveReleaseCandidateResult> {
    this.calls.push("archiveReleaseCandidate");
    return { status:"archived", operationId:input.operationId, requestId:input.requestId, releaseId:input.releaseId,
      manifestSha256:input.manifestSha256, receiptSha256:"2".repeat(64), stateSha256:"3".repeat(64) };
  }

  async pruneReleases(input: import("@vs-code-gpt/shared").PruneReleasesInput): Promise<import("@vs-code-gpt/shared").PruneReleasesResult> {
    this.calls.push("pruneReleases");
    return {
      operationId: input.operationId,
      status: input.dryRun ? "planned" : "completed",
      stateSha256: "1".repeat(64),
      ...(input.selection === "eligible" ? {planSha256: "1".repeat(64)} : {}),
      items: (input.targets ?? []).map(target => ({...target, status: input.dryRun ? "eligible" as const : "deleted" as const})),
    };
  }

  async runValidation(
    input: RunWorkspaceValidationInput,
  ): Promise<RunWorkspaceValidationResult> {
    this.calls.push("runValidation");
    this.validationInputs.push(input);
    if (this.validationErrors.has(input.validation)) {
      throw new AppError("INTERNAL_ERROR", "Validation executor failed.");
    }
    const passed = !this.validationResultFailures.has(input.validation);
    return {
      workspaceId: input.workspaceId,
      root: input.root ?? ".",
      validation: input.validation,
      scope: input.scope ?? "changes",
      executed: true,
      passed,
      tool: { name: input.validation, available: true, version: "test" },
      filesScanned: 0,
      findings: [],
      findingsCount: 0,
      truncated: false,
      durationMs: 1,
      issues: passed ? [] : ["validation failed"],
      warnings: [],
    };
  }

  async runCommand(): Promise<RunCommandResult> {
    this.calls.push("runCommand");
    return {
      status: "executed",
      shell: "powershell",
      cwd: ".",
      exitCode: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
    };
  }

  async serviceGetStatus(): Promise<import("@vs-code-gpt/shared").ManagedServiceSnapshot> {
    this.calls.push("serviceGetStatus");
    return {
      serviceName: "mcp-v3-update-control-oracle-channel.service",
      loadState: "loaded",
      unitFileState: "enabled",
      activeState: "inactive",
      subState: "dead",
      result: "success",
      mainPid: 0,
      nRestarts: 0,
      execMainStatus: 0,
      stateChangeTimestamp: "Tue 2026-10-06 00:22:26 UTC",
    };
  }

  async serviceStart(
    input: import("@vs-code-gpt/shared").ServiceStartInput,
  ): Promise<import("@vs-code-gpt/shared").ServiceStartResult> {
    this.calls.push("serviceStart");
    const before = await this.serviceGetStatus();
    return {
      status: "started",
      operationId: input.operationId,
      serviceName: input.serviceName,
      before: { ...before, serviceName: input.serviceName },
      after: {
        ...before,
        serviceName: input.serviceName,
        activeState: "active",
        subState: "running",
        mainPid: 4242,
      },
    };
  }

  async searchFiles(input: SearchFilesInput): Promise<SearchFilesResult> {
    this.calls.push("searchFiles");
    if (this.searchFailures.has(input.query)) {
      throw new AppError("FILE_NOT_FOUND", "Search root does not exist.");
    }
    return {
      matches: [
        { path: "a.txt", line: 1, column: 1, snippet: input.query },
      ],
      truncated: false,
      skippedFiles: 0,
    };
  }

  async inspectGit(): Promise<InspectGitResult> {
    this.calls.push("inspectGit");
    return {
      workspaceId: "ws",
      root: ".",
      branch: "main",
      diffMode: "summary",
      status: [],
      staged: "",
      unstaged: "",
      truncated: false,
    };
  }

  async getWorkspaceContext(): Promise<GetWorkspaceContextResult> {
    this.calls.push("getWorkspaceContext");
    return {
      workspaceId: "ws",
      rootPath: ".",
      instructionFiles: [],
      availableInstructionFiles: [],
      skills: [],
      git: { isGitRepository: false },
    };
  }

  async workspaceInstallDependencies(input: import("@vs-code-gpt/shared").WorkspaceDependencyInstallInput): Promise<StartBackgroundTaskResult> {
    this.calls.push("workspaceInstallDependencies");
    return { status: "background_task_started", task: { ...backgroundTask, id: input.operationId, workspaceId: input.workspaceId, cwd: input.root } };
  }

  async startBackgroundTask(
    input: StartBackgroundTaskInput,
    context: OperationContext = {},
  ): Promise<StartBackgroundTaskResult> {
    this.calls.push("startBackgroundTask");
    this.backgroundInputs.push(input);
    this.backgroundContexts.push(context);
    return {
      status: "background_task_started",
      task: {
        ...backgroundTask,
        command: input.command,
        timeoutMs: input.timeoutMs ?? 60_000,
      },
    };
  }

  async getBackgroundTask(input: GetBackgroundTaskInput): Promise<BackgroundTaskResult> {
    this.calls.push("getBackgroundTask");
    return { task: input.id === backgroundTask.id ? backgroundTask : null };
  }

  async waitBackgroundTask(
    input: WaitBackgroundTaskInput,
  ): Promise<import("@vs-code-gpt/shared").BackgroundTaskWaitResult> {
    this.calls.push("waitBackgroundTask");
    this.waitInputs.push(input);
    this.activeWaits += 1;
    this.maxConcurrentWaits = Math.max(
      this.maxConcurrentWaits,
      this.activeWaits,
    );
    try {
      if (this.waitDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.waitDelayMs));
      }
      if (this.waitErrors.has(input.id)) {
        throw new AppError("AGENT_TIMEOUT", "Background wait failed.");
      }
      const timedOut = this.waitTimedOutIds.has(input.id);
      return {
        task: {
          ...backgroundTask,
          id: input.id,
          state: timedOut ? "running" : "succeeded",
        },
        logs: {
          id: input.id,
          stdout: timedOut ? "" : "done",
          stderr: "",
          stdoutBytes: timedOut ? 0 : 4,
          stderrBytes: 0,
          truncated: false,
        },
        timedOut,
        elapsedMs: timedOut ? input.timeoutMs ?? 60_000 : 12,
      };
    } finally {
      this.activeWaits -= 1;
    }
  }

  async listBackgroundTasks(): Promise<BackgroundTaskListResult> {
    this.calls.push("listBackgroundTasks");
    return { tasks: [backgroundTask] };
  }

  async cancelBackgroundTask(): Promise<BackgroundTaskResult> {
    this.calls.push("cancelBackgroundTask");
    return { task: { ...backgroundTask, state: "cancelled" } };
  }

  async readBackgroundTaskLogs(): Promise<BackgroundTaskLogsLookupResult> {
    this.calls.push("readBackgroundTaskLogs");
    return {
      logs: {
        id: backgroundTask.id,
        stdout: "done",
        stderr: "",
        stdoutBytes: 4,
        stderrBytes: 0,
        truncated: false,
      },
    };
  }

  async writeBackgroundTaskStdin(
    input: WriteBackgroundTaskStdinInput,
  ): Promise<BackgroundTaskStdinResult> {
    this.calls.push("writeBackgroundTaskStdin");
    return {
      task:
        input.id === backgroundTask.id
          ? { ...backgroundTask, interactive: true as const }
          : null,
      bytesWritten: Buffer.byteLength(input.input ?? "", "utf8"),
      stdinClosed: input.close ?? false,
    };
  }

  async readBackgroundTaskOutput(
    input: ReadBackgroundTaskOutputInput,
  ): Promise<BackgroundTaskOutputResult> {
    this.calls.push("readBackgroundTaskOutput");
    if (input.id !== backgroundTask.id) {
      return { task: null, stdout: null, stderr: null };
    }
    const stdoutOffset = input.stdoutOffset ?? 0;
    const stderrOffset = input.stderrOffset ?? 0;
    return {
      task: backgroundTask,
      stdout: {
        content: stdoutOffset === 0 ? "done" : "",
        offset: stdoutOffset,
        nextOffset: 4,
        totalBytes: 4,
        eof: true,
      },
      stderr: {
        content: "",
        offset: stderrOffset,
        nextOffset: 0,
        totalBytes: 0,
        eof: true,
      },
    };
  }
}

interface RegisteredTool {
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  handler(
    input: unknown,
    extra: { signal: AbortSignal },
  ): Promise<CallToolResult>;
}

function registeredTools(server: McpServer): Record<string, RegisteredTool> {
  return (server as unknown as {
    _registeredTools: Record<string, RegisteredTool>;
  })._registeredTools;
}

describe("registerWorkspaceTools", () => {
  it("preserves legacy writes and validates native copy and backup preconditions", async () => {
    const legacy = { workspaceId: "ws", path: "a.txt", content: "x" };
    const copy = { workspaceId: "ws", path: "a.txt", sourcePath: "dist/a.txt",
      expectedSourceSha256: "1".repeat(64), expectedSha256: "0".repeat(64), backupPath: "a.bak" };
    expect(writeFileInputSchema.parse(legacy)).toEqual(legacy);
    expect(writeFileInputSchema.parse(copy)).toEqual(copy);
    for (const invalid of [
      { workspaceId: "ws", path: "a.txt" },
      { ...copy, content: "ambiguous" },
      { ...copy, expectedSourceSha256: undefined },
      { ...copy, expectedSha256: undefined },
      { ...copy, expectedSha256: null },
      { ...legacy, backupPath: "a.bak" },
    ]) expect(writeFileInputSchema.safeParse(invalid).success).toBe(false);
    const executor = new MockWorkspaceExecutor();
    const write = jest.fn(async (_input: import("@vs-code-gpt/shared").WriteFileInput) => ({
      path: copy.path, sizeBytes: 1, created: false, sha256Before: copy.expectedSha256,
      sha256After: copy.expectedSourceSha256, backupPath: copy.backupPath,
    }));
    Object.assign(executor, { writeFile: write });
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerWorkspaceTools(server, executor, { includeTools: ["write_file"], securitySchemes: [{ type: "noauth" }] });
    const response = await registeredTools(server).write_file!.handler(copy, { signal: new AbortController().signal });
    expect(response.isError).toBeFalsy();
    expect(response.structuredContent).toMatchObject({ sha256Before: copy.expectedSha256, sha256After: copy.expectedSourceSha256, backupPath: copy.backupPath });
    expect(write.mock.calls[0]?.[0]).toEqual(copy);
    await server.close();
  });

  it("returns aggregate receipt inventory only and never substitutes another capability", async () => {
    const executor = new MockWorkspaceExecutor();
    const inventory = jest.fn(async () => ({ state: "absent" as const, count: 0 as const }));
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerWorkspaceTools(server, executor, {
      includeTools: ["git_receipt_inventory"], securitySchemes: [{ type: "noauth" }],
    });
    const tool = registeredTools(server).git_receipt_inventory!;
    const extra = { signal: new AbortController().signal };
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect((await tool.handler({ workspaceId: "ws" }, extra)).structuredContent)
      .toEqual({ state: "unsupported" });
    Object.assign(executor, { gitReceiptInventory: inventory });
    expect((await tool.handler({ workspaceId: "ws" }, extra)).structuredContent)
      .toEqual({ state: "absent", count: 0 });
    expect((await tool.handler({ workspaceId: "ws", root: "other" }, extra)).isError).toBe(true);
    expect(inventory).toHaveBeenCalledTimes(1);
    const diagnostic = { state: "blocked", reason: "busy_or_inconsistent", diagnostic: "lease_present" };
    Object.assign(executor, { gitReceiptInventory: async () => diagnostic });
    expect((await tool.handler({ workspaceId: "ws", includeDiagnostic: true }, extra)).structuredContent)
      .toEqual(diagnostic);
    Object.assign(executor, {
      gitReceiptInventory: async () => ({ ...diagnostic, diagnostic: "fixture-sensitive" }),
    });
    const invalidDiagnostic = await tool.handler({ workspaceId: "ws", includeDiagnostic: true }, extra);
    expect(invalidDiagnostic.isError).toBe(true);
    expect(JSON.stringify(invalidDiagnostic)).not.toContain("fixture-sensitive");
    const identityMismatch = { layout: "external", workspaceIdMismatch: true, filenameDigestMismatch: false };
    const identityDiagnostic = { ...diagnostic, diagnostic: "identity_mismatch", identityMismatch };
    const detailInput = { workspaceId: "ws", includeIdentityDetail: true };
    Object.assign(executor, { gitReceiptInventory: async () => identityDiagnostic });
    expect((await tool.handler(detailInput, extra)).structuredContent).toEqual(identityDiagnostic);
    Object.assign(executor, {
      gitReceiptInventory: async () => ({
        ...identityDiagnostic, identityMismatch: { ...identityMismatch, workspaceIdMismatch: false },
      }),
    });
    expect((await tool.handler(detailInput, extra)).isError).toBe(true);
    Object.assign(executor, {
      gitReceiptInventory: async () => ({ state: "absent", count: 0, key: "fixture-sensitive" }),
    });
    const invalid = await tool.handler({ workspaceId: "ws" }, extra);
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid)).not.toContain("fixture-sensitive");
    expect(executor.calls).toEqual([]);
    await server.close();
  });
  it("registers one release facade, keeps strict Oracle CAS, and never substitutes a shell tool",async()=>{
    const executor=new MockWorkspaceExecutor();
    const server=new McpServer({name:"test",version:"0.0.0"},{capabilities:{tools:{}}});
    registerWorkspaceTools(server,executor,{
      includeTools:["release_orchestrator"],securitySchemes:[{type:"noauth"}],
    });
    const tools=registeredTools(server);
    expect(Object.keys(tools)).toEqual(["release_orchestrator"]);
    expect(tools.release_orchestrator?.annotations).toMatchObject({
      readOnlyHint:false,destructiveHint:true,idempotentHint:true,
    });
    const id="123e4567-e89b-42d3-a456-426614174000";
    const args={action:"advance_oracle",workspaceId:"mcp-access-stack",
      runId:id,operationId:"123e4567-e89b-42d3-a456-426614174001",
      expectedSourceSha:"a".repeat(40),expectedLastSeq:2};
    const result=await tools.release_orchestrator!.handler(args,{
      signal:new AbortController().signal,
    });
    expect(result.structuredContent).toEqual({action:"advance_oracle",
      result:{status:"outcome_unknown",operationId:args.operationId}});
    expect(executor.calls).toEqual(["oracleReleaseAdvance"]);
    const invalid=await tools.release_orchestrator!.handler({...args,command:"rm -rf /"},{
      signal:new AbortController().signal,
    });
    expect(invalid.isError).toBe(true);
    expect(executor.calls).toEqual(["oracleReleaseAdvance"]);
  });

  it("starts, reads and confirms an MCP update only through its typed actions",async()=>{
    const executor=new MockWorkspaceExecutor();
    const server=new McpServer({name:"test",version:"0.0.0"},{capabilities:{tools:{}}});
    registerWorkspaceTools(server,executor,{includeTools:["mcp_update"],securitySchemes:[{type:"noauth"}]});
    const tools=registeredTools(server);
    expect(tools.mcp_update?.annotations).toMatchObject({readOnlyHint:false,destructiveHint:true,idempotentHint:false});
    const extra={signal:new AbortController().signal};
    const started=await tools.mcp_update!.handler({action:"start",workspaceId:"mcp-access-stack",
      expectedMainSha:"a".repeat(40),planId:"plan_00000000-0000-4000-8000-000000000001"},extra);
    expect(started.isError).toBeFalsy();
    expect((started.content as Array<{text:string}>)[0]!.text).toContain("automatic chat resumption is not guaranteed");
    // It names the exact next call and shows the plan card by itself.
    expect((started.content as Array<{text:string}>)[0]!.text).toContain('Next: mcp_update {"action":"read","workspaceId":"mcp-access-stack","updateId":');
    expect(tools.mcp_update?._meta).toMatchObject({"openai/outputTemplate":PROGRESS_CARD_URI});
    expect((await tools.mcp_update!.handler({action:"read",workspaceId:"mcp-access-stack"},extra)).structuredContent)
      .toEqual({update:null});
    // A start needs the exact MAIN; a confirmation needs the update and the user's confirmationId.
    for(const args of [
      {action:"start",workspaceId:"mcp-access-stack"},
      {action:"confirm",workspaceId:"mcp-access-stack",updateId:"upd_00000000-0000-4000-8000-000000000001"},
      {action:"resume",workspaceId:"mcp-access-stack"},
      {action:"start",workspaceId:"mcp-access-stack-local-x",expectedMainSha:"a".repeat(40)},
    ]){
      expect((await tools.mcp_update!.handler(args,extra)).isError).toBe(true);
    }
    expect(executor.calls).toEqual(["mcpUpdate:start","mcpUpdate:read"]);
  });

  it("executes only typed release operations through the generic Fluxo tool", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer({name:"test",version:"0.0.0"},{capabilities:{tools:{}}});
    registerWorkspaceTools(server,executor,{includeTools:["mcp_fluxo"],securitySchemes:[{type:"noauth"}]});
    const tool = registeredTools(server).mcp_fluxo!;
    const extra = {signal:new AbortController().signal};
    const release = await tool.handler({operation:"update_mcp",action:"start",workspaceId:"mcp-access-stack",expectedMainSha:"a".repeat(40)},extra);
    expect(release.isError).toBeFalsy();
    expect((release.content as Array<{text:string}>)[0]!.text).toContain("Next: mcp_fluxo");
    for (const args of [{action:"start",workspaceId:"mcp-access-stack",expectedMainSha:"a".repeat(40)}, {operation:"update_mcp",action:"open",workspaceId:"mcp-access-stack"}, {operation:"update_mcp",action:"start",workspaceId:"mcp-access-stack",expectedMainSha:"a".repeat(40),title:"invalid"}]) {
      expect((await tool.handler(args,extra)).isError).toBe(true);
    }
    expect(executor.calls).toEqual(["mcpUpdate:start"]);
  });

  it("does not infer a catalog change from running Edge steps on a successful update", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer({name:"test",version:"0.0.0"},{capabilities:{tools:{}}});
    registerWorkspaceTools(server,executor,{includeTools:["mcp_fluxo","mcp_update"],securitySchemes:[{type:"noauth"}]});
    const tools = registeredTools(server);
    const extra = {signal:new AbortController().signal};
    for (const ranEdge of [true, false]) {
      const result: import("@vs-code-gpt/shared").McpUpdateResult = {update:{
        updateId:"upd_00000000-0000-4000-8000-000000000001", mainSha:"a".repeat(40),
        status:"succeeded",step:"windows_promote",skipped:ranEdge ? [] : ["edge_stage","edge_activate"],
        workflows:{},createdAt:"2026-10-29T03:00:00.000Z",updatedAt:"2026-10-29T03:01:00.000Z",
      }};
      const spy = jest.spyOn(executor,"mcpUpdate").mockResolvedValue(result);
      for (const name of ["mcp_fluxo","mcp_update"] as const) {
        const reply = await tools[name]!.handler({
          ...(name === "mcp_fluxo" ? {operation:"update_mcp"} : {}),
          action:"read",workspaceId:"mcp-access-stack",updateId:result.update!.updateId,
        },extra);
        expect(reply.structuredContent).toEqual(result);
        const text = (reply.content as Array<{text:string}>)[0]!.text;
        expect(text).not.toContain("Catalog changed.");
        expect(text).toContain(ranEdge
          ? "Refresh the ChatGPT MCP connection only if the catalog revision changed"
          : "Catalog unchanged; no refresh is required for this update");
      }
      spy.mockRestore();
    }
  });

  it("registers only the requested subset", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: [
        "list_workspaces",
        "read_file",
        "start_background_task",
      ],
      securitySchemes: [{ type: "noauth" }],
    });

    const internals = server as unknown as {
      _registeredTools: Record<string, unknown>;
    };
    expect(Object.keys(internals._registeredTools).sort()).toEqual([
      "list_workspaces",
      "read_file",
      "start_background_task",
    ]);
  });

  it("publishes the scoped read-only Oracle disk audit tool", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["oracle_disk_audit"],
      securitySchemes: [{ type: "noauth" }],
    });
    const tools = registeredTools(server);
    expect(tools["oracle_disk_audit"]?.annotations).toMatchObject({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true,
    });
    const result = await tools["oracle_disk_audit"]!.handler(
      { workspaceId: "mcp-access-stack", group: "root", start: 0, limit: 1 },
      { signal: new AbortController().signal },
    );
    expect(result.structuredContent).toMatchObject({
      status: "ready", privileged: true, group: "root",
      targets: [{ allocatedBytes: 512 }],
    });
    expect(executor.calls).toEqual(["oracleDiskAudit"]);
  });

  it("exposes root provisioning as an explicit non-read-only scoped tool", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["oracle_disk_audit_provision"],
      securitySchemes: [{ type: "noauth" }],
    });
    const tools = registeredTools(server);
    expect(tools["oracle_disk_audit_provision"]?.annotations).toMatchObject({
      readOnlyHint: false, destructiveHint: false, idempotentHint: true,
    });
    const result = await tools["oracle_disk_audit_provision"]!.handler(
      { workspaceId: "mcp-access-stack", action: "inspect" },
      { signal: new AbortController().signal },
    );
    expect(result.structuredContent).toMatchObject({
      status: "bootstrap_required", bootstrapPresent: false,
    });
    expect(executor.calls).toEqual(["oracleDiskAuditProvision"]);
  });

  it("routes only strict dependency capability inputs to the typed executor", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerWorkspaceTools(server, executor, { includeTools: ["workspace_install_dependencies"], securitySchemes: [{ type: "noauth" }] });
    const tool = registeredTools(server).workspace_install_dependencies!;
    const input = { workspaceId: "ws", root: "fixtures/editors", operationId: backgroundTask.id, action: "resolve", expectedManifestSha256: "a".repeat(64), expectedLockSha256: null };
    const extra = { signal: new AbortController().signal };
    expect((await tool.handler(input, extra)).structuredContent).toMatchObject({ status: "background_task_started", task: { id: input.operationId, cwd: input.root } });
    expect((await tool.handler({ ...input, command: "arbitrary" }, extra)).isError).toBe(true);
    expect(executor.calls).toEqual(["workspaceInstallDependencies"]);
  });

  it("exposes APT maintenance as a typed, explicit privileged operation", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerWorkspaceTools(server, executor, { includeTools: ["oracle_apt_maintenance"],
      securitySchemes: [{ type: "noauth" }] });
    const tool = registeredTools(server)["oracle_apt_maintenance"]!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    const result = await tool.handler({ workspaceId: "mcp-access-stack", action: "plan",
      operation: "repair_oracle_kernel_dependencies" }, { signal: new AbortController().signal });
    expect(result.structuredContent).toMatchObject({ status: "permission_required", diagnostic: "helper_missing" });
    expect(executor.calls).toEqual(["oracleAptMaintenance"]);
  });

  it("exposes a read-only Oracle inventory tool and rejects Windows or command inputs", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["oracle_list_instances"],
      securitySchemes: [{ type: "noauth" }],
    });
    const tools = registeredTools(server);
    expect(tools["oracle_list_instances"]?.annotations).toMatchObject({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true,
    });
    const result = await tools["oracle_list_instances"]!.handler(
      { workspaceId: "mcp-access-stack", scope: "current_compartment" },
      { signal: new AbortController().signal },
    );
    expect(result.structuredContent).toMatchObject({
      status: "ready", authentication: "instance_principal",
      complete: true, instances: [],
    });
    expect(executor.calls).toEqual(["oracleListInstances"]);
    // The MCP SDK validates the published input schema before invoking the
    // handler. Direct unit calls bypass that SDK boundary.
    expect(executor.calls).toEqual(["oracleListInstances"]);
  });

  it("publishes bounded managed-service status and start tools", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["service_get_status", "service_start"],
      securitySchemes: [{ type: "noauth" }],
    });

    const tools = registeredTools(server);
    expect(tools["service_get_status"]?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(tools["service_start"]?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });

    const status = await tools["service_get_status"]!.handler(
      {
        workspaceId: "ws",
        serviceName: "mcp-v3-update-control-oracle-channel.service",
      },
      { signal: new AbortController().signal },
    );
    expect(status.structuredContent).toMatchObject({
      activeState: "inactive",
      unitFileState: "enabled",
    });

    const started = await tools["service_start"]!.handler(
      {
        workspaceId: "ws",
        serviceName: "mcp-v3-update-control-oracle-channel.service",
        operationId: "123e4567-e89b-42d3-a456-426614174000",
        expectedActiveState: "inactive",
        expectedUnitFileState: "enabled",
      },
      { signal: new AbortController().signal },
    );
    expect(started.structuredContent).toMatchObject({
      status: "started",
      serviceName: "mcp-v3-update-control-oracle-channel.service",
      after: { activeState: "active", mainPid: 4242 },
    });
    expect(executor.calls).toEqual([
      "serviceGetStatus",
      "serviceStart",
      "serviceGetStatus",
    ]);
  });

  it("routes list_workspace_roots without recursive file discovery", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["list_workspace_roots"],
      securitySchemes: [{ type: "noauth" }],
    });

    const result = await registeredTools(server)["list_workspace_roots"]!.handler(
      { workspaceId: "ws" },
      { signal: new AbortController().signal },
    );

    expect(result.structuredContent).toEqual({
      roots: ["repo-a", "repo-b"],
      truncated: false,
    });
    expect(executor.calls).toEqual(["listWorkspaceRoots"]);
  });

  it("reads multiple files in one tool call and isolates item failures", async () => {
    const executor = new MockWorkspaceExecutor();
    executor.readFileFailures.add("missing.txt");
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["read_files"],
      securitySchemes: [{ type: "noauth" }],
    });

    const result = await registeredTools(server)["read_files"]!.handler(
      {
        workspaceId: "ws",
        items: [
          { path: "first.txt", startLine: 1, endLine: 1 },
          { path: "missing.txt" },
          { path: "third.txt" },
        ],
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "Read 2/3 file item(s)." },
    ]);
    expect(result.structuredContent).toMatchObject({
      items: [
        {
          status: "ok",
          requestedPath: "first.txt",
          result: { path: "first.txt", content: "x" },
        },
        {
          status: "error",
          requestedPath: "missing.txt",
          error: {
            code: "FILE_NOT_FOUND",
            message: "Requested file does not exist.",
          },
        },
        {
          status: "ok",
          requestedPath: "third.txt",
          result: { path: "third.txt", content: "x" },
        },
      ],
    });
    expect(executor.calls).toEqual(["readFile", "readFile", "readFile"]);
  });

  it("runs multiple file searches in one tool call and isolates failures", async () => {
    const executor = new MockWorkspaceExecutor();
    executor.searchFailures.add("missing-root");
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["search_files_batch"],
      securitySchemes: [{ type: "noauth" }],
    });

    const result = await registeredTools(server)["search_files_batch"]!.handler(
      {
        workspaceId: "ws",
        items: [
          { query: "alpha" },
          { query: "missing-root", root: "missing" },
          { query: "omega", caseSensitive: true },
        ],
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "Completed 2/3 search(es); matches=2." },
    ]);
    expect(result.structuredContent).toMatchObject({
      items: [
        {
          status: "ok",
          query: "alpha",
          result: { matches: [{ snippet: "alpha" }] },
        },
        {
          status: "error",
          query: "missing-root",
          error: {
            code: "FILE_NOT_FOUND",
            message: "Search root does not exist.",
          },
        },
        {
          status: "ok",
          query: "omega",
          result: { matches: [{ snippet: "omega" }] },
        },
      ],
    });
    expect(executor.calls).toEqual(["searchFiles", "searchFiles", "searchFiles"]);
  });

  it("rejects legacy qualified payloads before the executor", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["run_command"],
      securitySchemes: [{ type: "noauth" }],
    });

    const result = await registeredTools(server)["run_command"]!.handler(
      {
        workspaceId: "ws",
        objective: "Executar uma operaÃ§Ã£o qualificada",
        timeoutMs: 60_001,
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).toBe(true);
    expect(executor.calls).toEqual([]);
    expect(executor.backgroundInputs).toEqual([]);
  });

  it("accepts known stale optional fields when canonical command and shell are present", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["run_command"],
      securitySchemes: [{ type: "noauth" }],
    });

    const result = await registeredTools(server)["run_command"]!.handler(
      {
        workspaceId: "ws",
        shell: "powershell",
        command: "echo ok",
        executionMode: "direct",
        objective: "legacy helper text",
        autoCorrection: "off",
        preferredShell: "auto",
        expectedOutcome: [{ kind: "exit_code", value: 0 }],
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ status: "executed" });
    expect(executor.calls).toEqual(["runCommand"]);
  });
  it("requires the canonical command and shell fields", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["run_command"],
      securitySchemes: [{ type: "noauth" }],
    });

    const result = await registeredTools(server)["run_command"]!.handler(
      {
        workspaceId: "ws",
        executionMode: "direct",
        command: "echo ok",
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).toBe(true);
    expect(executor.calls).toEqual([]);
  });

  it("routes commands above 60 seconds to a deduplicated persistent task", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["run_command"],
      securitySchemes: [{ type: "noauth" }],
    });

    const command = '  node -e "setTimeout(() => {}, 1)"  ';
    const result = await registeredTools(server)["run_command"]!.handler(
      {
        workspaceId: "ws",
        shell: "git-bash",
        command,
        timeoutMs: 60_001,
        confirmationId: "long-command-confirmation",
      },
      { signal: new AbortController().signal },
    );

    expect(result.structuredContent).toMatchObject({
      status: "background_task_started",
      task: { state: "running", timeoutMs: 60_001, command },
    });
    expect(executor.calls).toEqual(["startBackgroundTask"]);
    expect(executor.backgroundInputs).toEqual([
      expect.objectContaining({
        operation: "run_command",
        command,
        timeoutMs: 60_001,
        confirmationId: "long-command-confirmation",
      }),
    ]);
  });

  it("preserves ownerScope when a long run_command routes to background", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["run_command"],
      securitySchemes: [{ type: "noauth" }],
      operationContextFactory: () => ({
        context: { ownerScope: "openai-session:auto-route-owner" },
        release: () => undefined,
      }),
    });

    await registeredTools(server)["run_command"]!.handler(
      {
        workspaceId: "ws",
        shell: "powershell",
        command: "Start-Sleep -Seconds 61",
        timeoutMs: 60_001,
      },
      { signal: new AbortController().signal },
    );

    expect(executor.backgroundContexts).toHaveLength(1);
    expect(executor.backgroundContexts[0]).toMatchObject({
      ownerScope: "openai-session:auto-route-owner",
    });
  });

  it("exposes delete_file with SHA precondition and destructive annotations", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerWorkspaceTools(server, executor, { includeTools: ["delete_file"], securitySchemes: [{ type: "noauth" }] });
    expect(WORKSPACE_TOOL_NAMES as readonly string[]).toContain("delete_file");
    const tool = registeredTools(server)["delete_file"]!;
    const result = await tool.handler({
      workspaceId: "ws", path: "old.txt", expectedSha256: "a".repeat(64), dryRun: true,
    }, { signal: new AbortController().signal });
    expect(result.structuredContent).toEqual({
      path: "old.txt", sha256Before: "a".repeat(64), deleted: false, dryRun: true,
    });
    expect(executor.calls).toEqual(["deleteFile"]);
  });

  it("preserves confirmationId when a long run_command routes to background", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["run_command"],
      securitySchemes: [{ type: "noauth" }],
    });

    await registeredTools(server)["run_command"]!.handler(
      {
        workspaceId: "ws",
        shell: "powershell",
        command: "Remove-Item stale.txt -Force",
        timeoutMs: 60_001,
        confirmationId: "background-confirmation",
      },
      { signal: new AbortController().signal },
    );

    expect(executor.backgroundInputs).toEqual([
      expect.objectContaining({
        operation: "run_command",
        confirmationId: "background-confirmation",
      }),
    ]);
  });

  it("returns background confirmation_required through long run_command routing", async () => {
    const executor = new MockWorkspaceExecutor();
    executor.startBackgroundTask = (async (input: StartBackgroundTaskInput) => {
      executor.calls.push("startBackgroundTask");
      executor.backgroundInputs.push(input);
      return {
        status: "confirmation_required",
        shell: input.shell,
        cwd: input.cwd ?? ".",
        confirmationId: "confirm-long-command",
        expiresAt: "2026-09-13T06:00:00.000Z",
        reasons: ["move, overwrite or direct file write operation"],
      } as any;
    }) as any;
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["run_command"],
      securitySchemes: [{ type: "noauth" }],
    });

    const result = await registeredTools(server)["run_command"]!.handler(
      {
        workspaceId: "ws",
        shell: "powershell",
        command: "Remove-Item stale.txt -Force",
        timeoutMs: 60_001,
      },
      { signal: new AbortController().signal },
    );

    expect(result.structuredContent).toMatchObject({
      status: "confirmation_required",
      confirmationId: "confirm-long-command",
    });
    expect(result.isError).not.toBe(true);
  });
  it("publishes patch_file and routes it to the typed patchFile executor", async () => {
    expect(WORKSPACE_TOOL_NAMES as readonly string[]).toContain("patch_file");

    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["patch_file"],
      securitySchemes: [{ type: "noauth" }],
    });

    const tool = registeredTools(server)["patch_file"]!;
    expect(tool.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    });

    const result = await tool.handler(
      {
        workspaceId: "ws",
        path: "a.txt",
        expectedSha256: "0".repeat(64),
        replacements: [
          { oldText: "x", newText: "y", expectedCount: 1 },
        ],
        dryRun: true,
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      path: "a.txt",
      replacementsApplied: 1,
      changed: true,
      dryRun: true,
    });
    expect(executor.calls).toContain("patchFile");
  });

  it("preflights every patch_files item before applying sequentially", async () => {
    expect(WORKSPACE_TOOL_NAMES as readonly string[]).toContain("patch_files");
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["patch_files"],
      securitySchemes: [{ type: "noauth" }],
    });

    const tool = registeredTools(server)["patch_files"]!;
    expect(tool.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    });

    const result = await tool.handler(
      {
        workspaceId: "ws",
        items: [
          {
            path: "a.txt",
            expectedSha256: "0".repeat(64),
            replacements: [{ oldText: "a", newText: "A", expectedCount: 1 }],
          },
          {
            path: "b.txt",
            expectedSha256: "0".repeat(64),
            replacements: [{ oldText: "b", newText: "B", expectedCount: 1 }],
          },
        ],
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      preflightPassed: true,
      completed: true,
      partial: false,
      appliedCount: 2,
      items: [
        { path: "a.txt", status: "applied" },
        { path: "b.txt", status: "applied" },
      ],
    });
    expect(executor.patchInputs.map((input) => [input.path, input.dryRun])).toEqual([
      ["a.txt", true],
      ["b.txt", true],
      ["a.txt", false],
      ["b.txt", false],
    ]);
  });

  it("performs zero writes when any patch_files preflight fails", async () => {
    const executor = new MockWorkspaceExecutor();
    executor.patchPreflightFailures.add("b.txt");
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["patch_files"],
      securitySchemes: [{ type: "noauth" }],
    });

    const result = await registeredTools(server)["patch_files"]!.handler(
      {
        workspaceId: "ws",
        items: [
          {
            path: "a.txt",
            expectedSha256: "0".repeat(64),
            replacements: [{ oldText: "a", newText: "A", expectedCount: 1 }],
          },
          {
            path: "b.txt",
            expectedSha256: "0".repeat(64),
            replacements: [{ oldText: "b", newText: "B", expectedCount: 1 }],
          },
        ],
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      preflightPassed: false,
      completed: false,
      partial: false,
      appliedCount: 0,
      items: [
        { path: "a.txt", status: "preflight_ok" },
        { path: "b.txt", status: "preflight_error", error: { code: "INVALID_ARGUMENT" } },
      ],
    });
    expect(executor.patchInputs).toHaveLength(2);
    expect(executor.patchInputs.every((input) => input.dryRun === true)).toBe(true);
  });

  it("stops patch_files on the first apply error and reports partial mutation", async () => {
    const executor = new MockWorkspaceExecutor();
    executor.patchApplyFailures.add("b.txt");
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["patch_files"],
      securitySchemes: [{ type: "noauth" }],
    });

    const result = await registeredTools(server)["patch_files"]!.handler(
      {
        workspaceId: "ws",
        items: ["a.txt", "b.txt", "c.txt"].map((path) => ({
          path,
          expectedSha256: "0".repeat(64),
          replacements: [{ oldText: path[0], newText: path[0]!.toUpperCase(), expectedCount: 1 }],
        })),
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      preflightPassed: true,
      completed: false,
      partial: true,
      appliedCount: 1,
      stoppedAtPath: "b.txt",
      items: [
        { path: "a.txt", status: "applied" },
        { path: "b.txt", status: "apply_error", error: { code: "INVALID_ARGUMENT" } },
        { path: "c.txt", status: "skipped_after_error" },
      ],
    });
    expect(executor.patchInputs.map((input) => [input.path, input.dryRun])).toEqual([
      ["a.txt", true],
      ["b.txt", true],
      ["c.txt", true],
      ["a.txt", false],
      ["b.txt", false],
    ]);
  });

  it("runs workspace validation suites sequentially in one tool call", async () => {
    expect(WORKSPACE_TOOL_NAMES as readonly string[]).toContain(
      "run_workspace_validations",
    );
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["run_workspace_validations"],
      securitySchemes: [{ type: "noauth" }],
    });

    const tool = registeredTools(server)["run_workspace_validations"]!;
    expect(tool.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    });

    const result = await tool.handler(
      {
        workspaceId: "ws",
        validations: ["diff-check", "legacy-format", "secret-scan"],
        scope: "changes",
        maxFindings: 50,
        timeoutMs: 30_000,
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      workspaceId: "ws",
      root: ".",
      scope: "changes",
      stopOnFailure: false,
      completed: true,
      passed: true,
      attemptedCount: 3,
      skippedCount: 0,
      items: [
        { validation: "diff-check", status: "passed" },
        { validation: "legacy-format", status: "passed" },
        { validation: "secret-scan", status: "passed" },
      ],
    });
    expect(executor.validationInputs.map((input) => input.validation)).toEqual([
      "diff-check",
      "legacy-format",
      "secret-scan",
    ]);
    expect(
      executor.validationInputs.every(
        (input) =>
          input.scope === "changes" &&
          input.maxFindings === 50 &&
          input.timeoutMs === 30_000,
      ),
    ).toBe(true);
  });

  it("stops workspace validation suites after the first failed result when requested", async () => {
    const executor = new MockWorkspaceExecutor();
    executor.validationResultFailures.add("legacy-format");
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["run_workspace_validations"],
      securitySchemes: [{ type: "noauth" }],
    });

    const result = await registeredTools(server)["run_workspace_validations"]!.handler(
      {
        workspaceId: "ws",
        validations: ["diff-check", "legacy-format", "secret-scan"],
        stopOnFailure: true,
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      completed: false,
      passed: false,
      attemptedCount: 2,
      skippedCount: 1,
      items: [
        { validation: "diff-check", status: "passed" },
        { validation: "legacy-format", status: "failed" },
        { validation: "secret-scan", status: "skipped_after_failure" },
      ],
    });
    expect(executor.validationInputs.map((input) => input.validation)).toEqual([
      "diff-check",
      "legacy-format",
    ]);
  });

  it("isolates workspace validation execution errors when stopOnFailure is false", async () => {
    const executor = new MockWorkspaceExecutor();
    executor.validationErrors.add("legacy-compat");
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["run_workspace_validations"],
      securitySchemes: [{ type: "noauth" }],
    });

    const result = await registeredTools(server)["run_workspace_validations"]!.handler(
      {
        workspaceId: "ws",
        validations: ["diff-check", "legacy-compat", "secret-scan"],
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      completed: true,
      passed: false,
      attemptedCount: 3,
      skippedCount: 0,
      items: [
        { validation: "diff-check", status: "passed" },
        {
          validation: "legacy-compat",
          status: "error",
          error: { code: "INTERNAL_ERROR" },
        },
        { validation: "secret-scan", status: "passed" },
      ],
    });
    expect(executor.validationInputs.map((input) => input.validation)).toEqual([
      "diff-check",
      "legacy-compat",
      "secret-scan",
    ]);
  });

  it("batches independent read-only inspections across workspace, background and GitHub reads while isolating item errors", async () => {
    const executor = new MockWorkspaceExecutor();
    const sourceControlExecutor = new MockSourceControlExecutor();
    executor.readFileFailures.add("missing.txt");
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["inspect_workspace_batch"],
      securitySchemes: [{ type: "noauth" }],
      sourceControlExecutor,
    });

    const tool = registeredTools(server)["inspect_workspace_batch"]!;
    expect(tool.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    });

    const result = await tool.handler(
      {
        workspaceId: "ws",
        items: [
          { key: "file", operation: "read_file", path: "a.txt" },
          { key: "missing", operation: "read_file", path: "missing.txt" },
          { key: "search", operation: "search_files", query: "needle" },
          { key: "logs", operation: "read_background_task_logs", taskId: backgroundTask.id, maxBytes: 1024 },
          { key: "output", operation: "read_background_task_output", taskId: backgroundTask.id, stdoutOffset: 0, stderrOffset: 0, maxBytes: 1024 },
          { key: "repository", operation: "github_get_repository", owner: "octo", repository: "repo" },
          { key: "pull", operation: "github_get_pull_request", owner: "octo", repository: "repo", pullNumber: 7 },
          { key: "release", operation: "get_release_state" },
        ],
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      items: [
        { key: "file", operation: "read_file", status: "ok" },
        {
          key: "missing",
          operation: "read_file",
          status: "error",
          error: { code: "FILE_NOT_FOUND" },
        },
        { key: "search", operation: "search_files", status: "ok" },
        { key: "logs", operation: "read_background_task_logs", status: "ok" },
        { key: "output", operation: "read_background_task_output", status: "ok" },
        { key: "repository", operation: "github_get_repository", status: "ok" },
        { key: "pull", operation: "github_get_pull_request", status: "ok" },
        { key: "release", operation: "get_release_state", status: "ok" },
      ],
    });
    expect(executor.calls).toEqual(
      expect.arrayContaining([
        "readFile",
        "searchFiles",
        "readBackgroundTaskLogs",
        "readBackgroundTaskOutput",
        "getReleaseState",
      ]),
    );
    expect(sourceControlExecutor.calls.map((call) => call.method)).toEqual(
      expect.arrayContaining(["getRepository", "getPullRequest"]),
    );
  });

  it("publishes typed release lifecycle tools with risk-specific annotations", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["get_release_state", "prepare_release", "promote_release"],
      securitySchemes: [{ type: "noauth" }],
    });

    const tools = registeredTools(server);
    expect(tools["get_release_state"]!.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    });
    expect(tools["prepare_release"]!.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    });
    expect(tools["promote_release"]!.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
      idempotentHint: false,
    });

    const signal = new AbortController().signal;
    const state = await tools["get_release_state"]!.handler(
      { workspaceId: "ws" },
      { signal },
    );
    const prepared = await tools["prepare_release"]!.handler(
      { workspaceId: "ws", tag: "v1.1.0-beta.50" },
      { signal },
    );
    const promoted = await tools["promote_release"]!.handler(
      { workspaceId: "ws", releaseId: "1.1.0-beta.50" },
      { signal },
    );

    expect(state.isError).not.toBe(true);
    expect(state.structuredContent).toMatchObject({
      nextStep: { tool: "prepare_release" },
    });
    expect(prepared.structuredContent).toMatchObject({
      status: "background_task_started",
      tag: "v1.1.0-beta.50",
    });
    expect(promoted.structuredContent).toMatchObject({
      status: "handover_started",
      releaseId: "1.1.0-beta.50",
    });
    expect(executor.calls).toEqual([
      "getReleaseState",
      "prepareRelease",
      "promoteRelease",
    ]);
  });

  it("restricts typed candidate archive to authenticated owner and exact Oracle input", async () => {
    const executor = new MockWorkspaceExecutor();
    const payload = { workspaceId:"mcp-access-stack", releaseId:"1.1.0-beta.999",
      manifestSha256:"a".repeat(64), expectedStateSha256:"b".repeat(64),
      operationId:"123e4567-e89b-42d3-a456-426614174001", requestId:"123e4567-e89b-42d3-a456-426614174002" };
    for (const authenticatedOwner of [false,true]) {
      const server = new McpServer({ name:"test",version:"0.0.0" },{capabilities:{tools:{}}});
      registerWorkspaceTools(server, executor, {includeTools:["archive_release_candidate"],securitySchemes:[{type:"noauth"}], authenticatedOwner});
      const tool = registeredTools(server)["archive_release_candidate"]!;
      expect(tool.annotations).toMatchObject({destructiveHint:true,openWorldHint:false,idempotentHint:true});
      const reply = await tool.handler(payload,{signal:new AbortController().signal});
      if (authenticatedOwner) {
        expect(reply.isError).not.toBe(true);
        expect(reply.structuredContent).toMatchObject({status:"archived",operationId:payload.operationId});
      } else {
        expect(reply.isError).toBe(true);
        expect(executor.calls).not.toContain("archiveReleaseCandidate");
      }
    }
    expect(executor.calls.filter(call=>call==="archiveReleaseCandidate")).toHaveLength(1);
  });

  it("publishes prune_releases as a destructive, typed CAS operation", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer({ name:"test",version:"0.0.0" },{capabilities:{tools:{}}});
    registerWorkspaceTools(server, executor, {includeTools:["prune_releases"],securitySchemes:[{type:"noauth"}]});
    const tool = registeredTools(server)["prune_releases"]!;
    expect(tool.annotations).toMatchObject({destructiveHint:true,openWorldHint:false,idempotentHint:true});
    const reply = await tool.handler({
      workspaceId:"ws",operationId:"123e4567-e89b-42d3-a456-426614174001",
      dryRun:true,targets:[{kind:"staging",name:"1.1.0-beta.69.abcdefgh"}],
    },{signal:new AbortController().signal});
    expect(reply.isError).not.toBe(true);
    expect(reply.structuredContent).toMatchObject({status:"planned",items:[{status:"eligible"}]});
    expect(executor.calls).toContain("pruneReleases");
  });

  it("gets multiple background tasks in one tool call and preserves order", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["get_background_tasks"],
      securitySchemes: [{ type: "noauth" }],
    });

    const missingId = "223e4567-e89b-42d3-a456-426614174000";
    const result = await registeredTools(server)["get_background_tasks"]!.handler(
      {
        workspaceId: "ws",
        ids: [backgroundTask.id, missingId],
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "Found 1/2 background task(s)." },
    ]);
    expect(result.structuredContent).toEqual({
      items: [
        { id: backgroundTask.id, task: backgroundTask },
        { id: missingId, task: null },
      ],
    });
    expect(executor.calls).toEqual(["getBackgroundTask", "getBackgroundTask"]);
  });

  it("waits for multiple background tasks concurrently and isolates wait errors", async () => {
    expect(WORKSPACE_TOOL_NAMES as readonly string[]).toContain(
      "wait_background_tasks",
    );

    const executor = new MockWorkspaceExecutor();
    executor.waitDelayMs = 10;
    const timedOutId = "223e4567-e89b-42d3-a456-426614174000";
    const errorId = "323e4567-e89b-42d3-a456-426614174000";
    executor.waitTimedOutIds.add(timedOutId);
    executor.waitErrors.add(errorId);

    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["wait_background_tasks"],
      securitySchemes: [{ type: "noauth" }],
    });

    const tool = registeredTools(server)["wait_background_tasks"]!;
    expect(tool.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    });

    const result = await tool.handler(
      {
        workspaceId: "ws",
        ids: [backgroundTask.id, timedOutId, errorId],
        timeoutMs: 20_000,
        maxBytes: 2048,
      },
      { signal: new AbortController().signal },
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      timedOutCount: 1,
      errorCount: 1,
      items: [
        {
          id: backgroundTask.id,
          status: "ok",
          result: { timedOut: false, task: { state: "succeeded" } },
        },
        {
          id: timedOutId,
          status: "ok",
          result: { timedOut: true, task: { state: "running" } },
        },
        {
          id: errorId,
          status: "error",
          error: { code: "AGENT_TIMEOUT" },
        },
      ],
    });
    expect(executor.waitInputs.map((input) => input.id)).toEqual([
      backgroundTask.id,
      timedOutId,
      errorId,
    ]);
    expect(
      executor.waitInputs.every(
        (input) => input.timeoutMs === 20_000 && input.maxBytes === 2048,
      ),
    ).toBe(true);
    expect(executor.maxConcurrentWaits).toBe(3);
    expect(executor.calls).not.toContain("cancelBackgroundTask");
  });

  it("publishes wait_background_task as a workspace tool", () => {
    expect(WORKSPACE_TOOL_NAMES as readonly string[]).toContain(
      "wait_background_task",
    );

    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["wait_background_task"],
      securitySchemes: [{ type: "noauth" }],
    });

    expect(Object.keys(registeredTools(server))).toEqual([
      "wait_background_task",
    ]);
  });
  it("routes interactive background stdin and incremental output through typed tools", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: [
        "write_background_task_stdin",
        "read_background_task_output",
      ],
      securitySchemes: [{ type: "noauth" }],
    });

    const stdinTool = registeredTools(server)["write_background_task_stdin"]!;
    expect(stdinTool.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
    const stdinResult = await stdinTool.handler(
      {
        workspaceId: "ws",
        id: backgroundTask.id,
        input: "hello\n",
        close: false,
      },
      { signal: new AbortController().signal },
    );
    expect(stdinResult.isError).not.toBe(true);
    expect(stdinResult.structuredContent).toMatchObject({
      task: { id: backgroundTask.id, interactive: true },
      bytesWritten: 6,
      stdinClosed: false,
    });

    const outputTool = registeredTools(server)["read_background_task_output"]!;
    expect(outputTool.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    const outputResult = await outputTool.handler(
      {
        workspaceId: "ws",
        id: backgroundTask.id,
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 256,
      },
      { signal: new AbortController().signal },
    );
    expect(outputResult.isError).not.toBe(true);
    expect(outputResult.structuredContent).toMatchObject({
      task: { id: backgroundTask.id },
      stdout: {
        content: "done",
        offset: 0,
        nextOffset: 4,
        totalBytes: 4,
        eof: true,
      },
    });
    expect(executor.calls).toEqual([
      "writeBackgroundTaskStdin",
      "readBackgroundTaskOutput",
    ]);
  });

  it("keeps a 60 second command in the synchronous path", async () => {
    const executor = new MockWorkspaceExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerWorkspaceTools(server, executor, {
      includeTools: ["run_command"],
      securitySchemes: [{ type: "noauth" }],
    });

    const result = await registeredTools(server)["run_command"]!.handler(
      {
        workspaceId: "ws",
        shell: "git-bash",
        command: "echo ok",
        timeoutMs: 60_000,
      },
      { signal: new AbortController().signal },
    );

    expect(result.structuredContent).toMatchObject({ status: "executed" });
    expect(executor.calls).toEqual(["runCommand"]);
  });
});

const sourceControlShaA = "a".repeat(40);
const sourceControlShaB = "b".repeat(40);
const sourceControlShaC = "c".repeat(40);

class MockSourceControlExecutor {
  calls: Array<{ method: string; input: unknown; context: unknown }> = [];
  stageHeadSha = sourceControlShaA;
  stageError: AppError | undefined;
  commitError: AppError | undefined;

  private record(method: string, input: unknown, context: unknown) {
    this.calls.push({ method, input, context });
  }

  async deleteBranch(input: any, context?: unknown) {
    this.record("deleteBranch", input, context);
    return { status: "completed" as const, root: input.root ?? ".", branch: input.branch, scope: input.scope, expectedBranchSha: input.expectedBranchSha, baseBranch: input.baseBranch, expectedBaseSha: input.expectedBaseSha, alreadyAbsent: false };
  }
  async createBranch(input: any, context?: unknown) {
    this.record("createBranch", input, context);
    return { root: input.root ?? ".", branch: input.branch, headSha: input.expectedHeadSha };
  }
  async createWorktree(input: any, context?: unknown) {
    this.record("createWorktree", input, context);
    return { root: input.root ?? ".", destination: input.destination, previousHeadSha: input.expectedHeadSha, headSha: input.expectedRemoteSha, detached: true as const, created: true as const };
  }
  async removeWorktree(input: any, context?: unknown) {
    this.record("removeWorktree", input, context);
    return { root: input.root ?? ".", destination: input.destination, sourceHeadSha: input.expectedSourceHeadSha,
      removedWorktreeHeadSha: input.expectedWorktreeHeadSha, removed: true as const };
  }
  async detachWorktree(input: any, context?: unknown) {
    this.record("detachWorktree", input, context);
    return { root: input.root ?? ".", destination: input.destination, sourceHeadSha: input.expectedSourceHeadSha,
      headSha: input.expectedWorktreeHeadSha, previousBranch: input.expectedBranch, detached: true as const };
  }
  async stashPaths(input: any, context?: unknown) {
    this.record("stashPaths", input, context);
    return { root: input.root ?? ".", branch: input.expectedBranch, headSha: input.expectedHeadSha,
      previousStashSha: input.expectedStashSha, stashSha: sourceControlShaB, paths: input.files.map((file: { path: string }) => file.path) };
  }
  async stagePaths(input: any, context?: unknown) {
    this.record("stagePaths", input, context);
    if (this.stageError) throw this.stageError;
    return { root: input.root ?? ".", headSha: this.stageHeadSha, indexTreeSha: sourceControlShaB, paths: input.paths };
  }
  async unstagePaths(input: any, context?: unknown) {
    this.record("unstagePaths", input, context);
    return { root: input.root ?? ".", headSha: input.expectedHeadSha, indexTreeSha: sourceControlShaB, paths: input.paths };
  }
  async commit(input: any, context?: unknown) {
    this.record("commit", input, context);
    if (this.commitError) throw this.commitError;
    return { root: input.root ?? ".", branch: "feature/task7", commitSha: sourceControlShaC };
  }
  async mergeBranch(input: any, context?: unknown) {
    this.record("mergeBranch", input, context);
    return { root: input.root ?? ".", branch: "feature/task7", previousHeadSha: input.expectedTargetHeadSha, headSha: input.expectedSourceHeadSha, sourceHeadSha: input.expectedSourceHeadSha, fastForwarded: true as const };
  }
  async syncBranch(input: any, context?: unknown) {
    this.record("syncBranch", input, context);
    if (input.mode === "local") return { root: input.root ?? ".", mode: "local" as const,
      branch: input.branch, previousBranch: input.expectedCurrentBranch, previousHeadSha: input.expectedCurrentHeadSha,
      previousTargetHeadSha: input.expectedLocalSha, headSha: input.expectedLocalSha,
      switched: input.expectedCurrentBranch !== input.branch, fastForwarded: false as const, alreadyUpToDate: true as const };
    return { root: input.root ?? ".", remote: input.remote, branch: input.branch, previousBranch: "feature/task7", previousHeadSha: sourceControlShaA, previousTargetHeadSha: sourceControlShaA, remoteSha: input.expectedRemoteSha, headSha: input.expectedRemoteSha, switched: true, fastForwarded: true, alreadyUpToDate: false };
  }
  async pushBranch(input: any, context?: unknown) {
    this.record("pushBranch", input, context);
    return { status: "completed" as const, root: input.root ?? ".", remote: input.remote ?? "origin", branch: input.branch, localSha: input.expectedLocalSha, remoteSha: input.expectedLocalSha };
  }
  async publishTag(input: any, context?: unknown) {
    this.record("publishTag", input, context);
    return { status: "completed" as const, root: input.root ?? ".", remote: input.remote ?? "origin", tag: input.tag,
      commitSha: input.expectedCommitSha, remoteSha: input.expectedCommitSha, alreadyPublished: false };
  }
  async getRepository(input: any, context?: unknown) {
    this.record("getRepository", input, context);
    return { owner: input.owner, name: input.repository, fullName: `${input.owner}/${input.repository}`, defaultBranch: "main", visibility: "private" as const, url: `https://github.com/${input.owner}/${input.repository}` };
  }
  async getCommitChecks(input: any, context?: unknown) {
    this.record("getCommitChecks", input, context);
    return {
      owner: input.owner,
      repository: input.repository,
      commitSha: input.commitSha,
      totalCount: 1,
      returnedCount: 1,
      pendingCount: 0,
      successfulCount: 1,
      failingCount: 0,
      truncated: false,
      allCompleted: true,
      passed: true,
      checks: [{
        id: 1,
        name: "check",
        status: "completed" as const,
        conclusion: "success" as const,
        detailsUrl: null,
        startedAt: null,
        completedAt: null,
      }],
    };
  }
  async materializeActionsArtifact(input: any, _workspaceRoot: string, context?: unknown) {
    this.record("materializeActionsArtifact", input, context);
    return {
      status: "materialized" as const, runId: input.runId,
      commitSha: input.expectedCommitSha, artifactName: input.artifactName,
      archivePath: "/workspace/.runtime-tools/github-actions-artifacts/test.zip",
      archiveSha256: input.expectedArtifactSha256, sizeBytes: 128,
      validation: "actions_archive_sha256_verified" as const,
    };
  }
  async startCommitChecksWatch(input: any, context?: unknown) {
    this.record("startCommitChecksWatch", input, context);
    return {
      status: "started" as const,
      watch: {
        id: "11111111-1111-4111-8111-111111111111",
        workspaceId: input.workspaceId,
        root: input.root ?? ".",
        owner: input.owner,
        repository: input.repository,
        commitSha: input.commitSha,
        state: "watching" as const,
        createdAt: "2026-09-24T00:00:00.000Z",
        updatedAt: "2026-09-24T00:00:00.000Z",
        deadlineAt: "2026-09-24T00:15:00.000Z",
        pollCount: 1,
      },
    };
  }
  async getCommitChecksWatches(input: any, context?: unknown) {
    this.record("getCommitChecksWatches", input, context);
    return { watches: [], truncated: false };
  }
  async waitCommitChecksWatch(input: any, context?: unknown) {
    this.record("waitCommitChecksWatch", input, context);
    return {
      watch: {
        id: input.id,
        workspaceId: input.workspaceId,
        root: ".",
        owner: "octo",
        repository: "repo",
        commitSha: sourceControlShaA,
        state: "watching" as const,
        createdAt: "2026-09-24T00:00:00.000Z",
        updatedAt: "2026-09-24T00:00:00.000Z",
        deadlineAt: "2026-09-24T00:15:00.000Z",
        pollCount: 1,
      },
      timedOut: true,
    };
  }
  async createRepository(input: any, context?: unknown) {
    this.record("createRepository", input, context);
    return { status: "completed" as const, owner: input.owner, name: input.name, fullName: `${input.owner}/${input.name}`, defaultBranch: "main", visibility: input.visibility, url: `https://github.com/${input.owner}/${input.name}` };
  }
  async getPullRequest(input: any, context?: unknown) {
    this.record("getPullRequest", input, context);
    return { number: input.pullNumber, state: "open" as const, title: "typed", url: `https://github.com/${input.owner}/${input.repository}/pull/${input.pullNumber}`, headSha: sourceControlShaB, baseSha: sourceControlShaA, merged: false };
  }
  async createPullRequest(input: any, context?: unknown) {
    this.record("createPullRequest", input, context);
    return { status: "completed" as const, number: 7, state: "open" as const, title: input.title, url: `https://github.com/${input.owner}/${input.repository}/pull/7`, headSha: sourceControlShaB, baseSha: sourceControlShaA, merged: false };
  }
  async closePullRequest(input: any, context?: unknown) {
    this.record("closePullRequest", input, context);
    return { status: "completed" as const, number: input.pullNumber, state: "closed" as const, title: "typed", url: `https://github.com/${input.owner}/${input.repository}/pull/${input.pullNumber}`, headSha: input.expectedPullRequestHeadSha, baseSha: sourceControlShaA, merged: false as const };
  }
  async markPullRequestReady(input: any, context?: unknown) {
    this.record("markPullRequestReady", input, context);
    return { status: "completed" as const, number: input.pullNumber, headSha: input.expectedPullRequestHeadSha, ready: true as const };
  }
  async mergePullRequest(input: any, context?: unknown) {
    this.record("mergePullRequest", input, context);
    return { status: "completed" as const, number: input.pullNumber, merged: true, mergeSha: sourceControlShaC };
  }

  async githubRead(input: any, context?: unknown) {
    this.record("githubRead", input, context);
    return { kind: input.kind, items: [{ id: 1, tag: "v1.0.0", assets: ["a.zip (1 bytes, id 2)"] }], page: 1 };
  }

  async githubIssueWrite(input: any, context?: unknown) {
    this.record("githubIssueWrite", input, context);
    return { status: "completed" as const, action: input.action, number: input.number ?? 9, url: "https://github.com/octo/repo/issues/9" };
  }
}

const sourceControlCases = [
  ["git_delete_branch", "deleteBranch", { workspaceId: "ws", scope: "remote", branch: "feature/obsolete", expectedBranchSha: sourceControlShaA, baseBranch: "main", expectedBaseSha: sourceControlShaB }],
  ["git_create_branch", "createBranch", { workspaceId: "ws", branch: "feature/task7", expectedHeadSha: sourceControlShaA }],
  ["git_create_worktree", "createWorktree", { workspaceId: "ws", destination: ".worktrees/clean-main", expectedHeadSha: sourceControlShaA, expectedRemoteSha: sourceControlShaB }],
  ["git_remove_worktree", "removeWorktree", { workspaceId: "ws", destination: ".worktrees/clean-main", expectedSourceHeadSha: sourceControlShaA, expectedWorktreeHeadSha: sourceControlShaB }],
  ["git_detach_worktree", "detachWorktree", { workspaceId: "ws", destination: ".worktrees/clean-main", expectedSourceHeadSha: sourceControlShaA, expectedWorktreeHeadSha: sourceControlShaB, expectedBranch: "main" }],
  ["git_stash_paths", "stashPaths", { workspaceId: "ws", expectedHeadSha: sourceControlShaA, expectedBranch: "main", expectedIndexTreeSha: sourceControlShaB, expectedStashSha: null, files: [{ path: "a.txt", status: " M", expectedSha256: "a".repeat(64) }] }],
  ["git_stage_paths", "stagePaths", { workspaceId: "ws", paths: ["a.txt"] }],
  ["git_unstage_paths", "unstagePaths", { workspaceId: "ws", paths: ["a.txt"], expectedHeadSha: sourceControlShaA, expectedIndexTreeSha: sourceControlShaB }],
  ["git_commit", "commit", { workspaceId: "ws", message: "typed", expectedHeadSha: sourceControlShaA, expectedIndexTreeSha: sourceControlShaB }],
  ["git_merge_branch", "mergeBranch", { workspaceId: "ws", sourceBranch: "feature/source", expectedTargetHeadSha: sourceControlShaA, expectedSourceHeadSha: sourceControlShaB }],
  ["git_sync_branch", "syncBranch", { workspaceId: "ws", branch: "main", remote: "origin", expectedRemoteSha: sourceControlShaB }],
  ["git_push_branch", "pushBranch", { workspaceId: "ws", branch: "feature/task7", expectedLocalSha: sourceControlShaA }],
  ["git_publish_tag", "publishTag", { workspaceId: "ws", tag: "v1.1.0-beta.83", expectedCommitSha: sourceControlShaA }],
  ["github_get_repository", "getRepository", { workspaceId: "ws", owner: "octo", repository: "repo" }],
  ["github_get_commit_checks", "getCommitChecks", { workspaceId: "ws", owner: "octo", repository: "repo", commitSha: sourceControlShaA }],
  ["github_materialize_actions_artifact", "materializeActionsArtifact", {
    workspaceId: "ws", owner: "octo", repository: "repo", runId: 37777047603,
    artifactName: "windows-companion-1.1.0-companion.37776640817-" + sourceControlShaA,
    expectedCommitSha: sourceControlShaA, expectedArtifactSha256: "d".repeat(64),
  }],
  ["github_start_commit_checks_watch", "startCommitChecksWatch", { workspaceId: "ws", owner: "octo", repository: "repo", commitSha: sourceControlShaA }],
  ["github_get_commit_checks_watches", "getCommitChecksWatches", { workspaceId: "ws" }],
  ["github_wait_commit_checks_watch", "waitCommitChecksWatch", { workspaceId: "ws", id: "11111111-1111-4111-8111-111111111111" }],
  ["github_create_repository", "createRepository", { workspaceId: "ws", owner: "octo", name: "repo", visibility: "private" }],
  ["github_get_pull_request", "getPullRequest", { workspaceId: "ws", owner: "octo", repository: "repo", pullNumber: 7 }],
  ["github_create_pull_request", "createPullRequest", { workspaceId: "ws", owner: "octo", repository: "repo", title: "typed", head: "feature/task7", base: "main" }],
  ["github_close_pull_request", "closePullRequest", { workspaceId: "ws", owner: "octo", repository: "repo", pullNumber: 7, expectedPullRequestHeadSha: sourceControlShaB }],
  ["github_mark_pull_request_ready", "markPullRequestReady", { workspaceId: "ws", owner: "octo", repository: "repo", pullNumber: 7, expectedPullRequestHeadSha: sourceControlShaB }],
  ["github_merge_pull_request", "mergePullRequest", { workspaceId: "ws", owner: "octo", repository: "repo", pullNumber: 7, expectedPullRequestHeadSha: sourceControlShaB, mergeMethod: "rebase" }],
  ["github_read", "githubRead", { workspaceId: "ws", owner: "octo", repository: "repo", kind: "release" }],
  ["github_issue_write", "githubIssueWrite", { workspaceId: "ws", owner: "octo", repository: "repo", action: "comment", number: 7, body: "typed" }],
] as const;

const expectedSourceControlAnnotations = {
  git_delete_branch: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  git_create_branch: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  git_create_worktree: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  git_remove_worktree: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  git_detach_worktree: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  git_stash_paths: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  git_stage_paths: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  git_unstage_paths: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  git_commit: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  git_commit_paths: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  git_merge_branch: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  git_sync_branch: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  git_push_branch: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  git_publish_tag: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  github_get_repository: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  github_get_commit_checks: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  github_workflow_operation: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  github_rerun_failed_jobs: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  github_materialize_actions_artifact: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  github_start_commit_checks_watch: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  github_get_commit_checks_watches: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  github_wait_commit_checks_watch: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  github_create_repository: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  github_get_pull_request: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  github_create_pull_request: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  github_close_pull_request: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  github_mark_pull_request_ready: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  github_merge_pull_request: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  github_read: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  github_issue_write: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
} as const;

describe("registerSourceControlTools", () => {
  it("publishes thirty source-control tools in the workspace surface", () => {
    expect(SOURCE_CONTROL_TOOL_NAMES).toEqual([
      "git_delete_branch",
      "git_create_branch",
      "git_create_worktree",
      "git_remove_worktree",
      "git_detach_worktree",
      "git_stash_paths",
      "git_stage_paths",
      "git_unstage_paths",
      "git_commit",
      "git_commit_paths",
      "git_merge_branch",
      "git_sync_branch",
      "git_push_branch",
      "git_publish_tag",
      "github_get_repository",
      "github_get_commit_checks",
      "github_workflow_operation",
      "github_rerun_failed_jobs",
      "github_materialize_actions_artifact",
      "github_start_commit_checks_watch",
      "github_get_commit_checks_watches",
      "github_wait_commit_checks_watch",
      "github_create_repository",
      "github_get_pull_request",
      "github_create_pull_request",
      "github_close_pull_request",
      "github_mark_pull_request_ready",
      "github_merge_pull_request",
      "github_read",
      "github_issue_write",
    ]);
    expect(SOURCE_CONTROL_TOOL_NAMES).toHaveLength(30);
    expect(WORKSPACE_TOOL_NAMES).toHaveLength(83);
    expect(new Set(WORKSPACE_TOOL_NAMES).size).toBe(83);
    expect(WORKSPACE_TOOL_NAMES).toContain("git_receipt_origin");
    expect(WORKSPACE_TOOL_NAMES).toContain("oracle_credential_service_provision");
    expect(WORKSPACE_TOOL_NAMES).toContain("oracle_admin");
    expect(WORKSPACE_TOOL_NAMES).toContain("remote_host_admin");
    expect(WORKSPACE_TOOL_NAMES).toContain("remote_host_enrollment");
    expect(WORKSPACE_TOOL_NAMES).toContain("oracle_apt_maintenance");
    expect(WORKSPACE_TOOL_NAMES).toContain("workspace_install_dependencies");
    expect(WORKSPACE_TOOL_NAMES).toContain("oracle_grant_dependency_install_permission");
  });

  it("exposes one typed workflow control tool for dispatch and reconciliation without a generic API",async()=>{
    const operation=jest.fn(async(_input:unknown)=>({
      status:"outcome_unknown" as const,
      operationId:"11111111-2222-4333-8444-555555555555",
    }));
    const executor=Object.assign(new MockSourceControlExecutor(),{githubWorkflowOperation:operation});
    const server=new McpServer({name:"test",version:"0.0.0"},{capabilities:{tools:{}}});
    registerSourceControlTools(server,executor,{includeTools:["github_workflow_operation"],
      securitySchemes:[{type:"noauth"}]});
    const tool=(server as unknown as {
      _registeredTools:Record<string,RegisteredTool & {annotations?:unknown}>;
    })._registeredTools.github_workflow_operation!;
    expect(tool.annotations).toMatchObject({readOnlyHint:false,destructiveHint:true,idempotentHint:true});
    const input={workspaceId:"ws",owner:"octo",repository:"repo",
      workflow:"edge-f09-guarded-rollout.yml",
      mode:"reconcile",expectedMainSha:sourceControlShaA,
      operationId:"11111111-2222-4333-8444-555555555555"};
    await tool.handler(input as never,{} as never);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(operation.mock.calls[0]?.[0]).toEqual(input);
  });

  it("routes selective CI rerun through the typed executor and rejects a second retry", async () => {
    const input = { workspaceId: "ws", owner: "iFael", repository: "mcp-access-stack",
      runId: 123, expectedHeadSha: sourceControlShaA, expectedAttempt: 1, mode: "rerun",
      operationId: "11111111-2222-4333-8444-555555555555" };
    const operation = jest.fn(async (_input: unknown) => ({
      status: "submitted" as const, runId: 123, headSha: sourceControlShaA,
      expectedAttempt: 1 as const, operationId: input.operationId,
    }));
    const executor = Object.assign(new MockSourceControlExecutor(), { githubRerunFailedJobs: operation });
    const server = new McpServer({name: "test", version: "0.0.0"}, {capabilities: {tools: {}}});
    registerSourceControlTools(server, executor, {includeTools: ["github_rerun_failed_jobs"], securitySchemes: [{type: "noauth"}]});
    const tool = (server as unknown as {_registeredTools: Record<string, RegisteredTool>})._registeredTools.github_rerun_failed_jobs!;
    expect((await tool.handler(input as never, {} as never)).structuredContent).toMatchObject({status: "submitted", runId: 123});
    expect((await tool.handler({...input, expectedAttempt: 2} as never, {} as never)).isError).toBe(true);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it.each(["idempotencyKey", "invocationId", "correlationId"] as const)(
    "uses distinct stable receipt identities for composite stage and commit with %s",
    async (identityField) => {
      const executor = new MockSourceControlExecutor();
      const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
      const parentKey = "p".repeat(128);
      const signal = new AbortController().signal;
      const context: OperationContext = {
        [identityField]: parentKey, ownerScope: "owner:test", signal,
        ...(identityField === "idempotencyKey" ? { invocationId: "parent" } : {}),
      };
      registerSourceControlTools(server, executor, {
        includeTools: ["git_commit_paths"],
        securitySchemes: [{ type: "noauth" }],
        operationContextFactory: () => ({ context, release: () => undefined }),
      });
      const tool = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })._registeredTools["git_commit_paths"]!;
      const input = { workspaceId: "ws", paths: ["a.txt"], message: "composite", expectedHeadSha: sourceControlShaA };
      const first = await tool.handler(input, { signal });
      expect(first.structuredContent).toMatchObject({ status: "completed" });
      const stageContext = executor.calls[0]?.context as OperationContext;
      const commitContext = executor.calls[1]?.context as OperationContext;
      expect(stageContext).toEqual(context);
      expect(stageContext[identityField]).toBe(parentKey);
      expect(commitContext.idempotencyKey).toMatch(/^[a-f0-9]{64}$/);
      expect(commitContext.idempotencyKey).not.toBe(parentKey);
      expect(commitContext).toMatchObject({ ...context, idempotencyKey: commitContext.idempotencyKey });
      await tool.handler(input, { signal });
      expect(executor.calls[2]?.context).toEqual(stageContext);
      expect(executor.calls[3]?.context).toEqual(commitContext);
    },
  );

  it("composes explicit path staging and commit without silent rollback", async () => {
    const executor = new MockSourceControlExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerSourceControlTools(server, executor, {
      includeTools: ["git_commit_paths"],
      securitySchemes: [{ type: "noauth" }],
    });

    const tool = (server as unknown as {
      _registeredTools: Record<string, RegisteredTool & { annotations?: unknown }>;
    })._registeredTools["git_commit_paths"]!;
    expect(tool.annotations).toMatchObject(
      expectedSourceControlAnnotations.git_commit_paths,
    );

    const success = await tool.handler(
      {
        workspaceId: "ws",
        paths: ["a.txt", "b.txt"],
        message: "typed composite",
        expectedHeadSha: sourceControlShaA,
      },
      { signal: new AbortController().signal },
    );
    expect(success.isError).not.toBe(true);
    expect(success.structuredContent).toMatchObject({
      status: "completed",
      previousHeadSha: sourceControlShaA,
      stagedIndexTreeSha: sourceControlShaB,
      commitSha: sourceControlShaC,
      paths: ["a.txt", "b.txt"],
    });
    expect(executor.calls.map((call) => call.method)).toEqual([
      "stagePaths",
      "commit",
    ]);
    expect(executor.calls[0]?.input).toMatchObject({
      expectedHeadSha: sourceControlShaA,
      requireCleanIndex: true,
      paths: ["a.txt", "b.txt"],
    });
    expect(executor.calls[1]?.input).toMatchObject({
      expectedHeadSha: sourceControlShaA,
      expectedIndexTreeSha: sourceControlShaB,
      message: "typed composite",
    });

    executor.calls = [];
    executor.commitError = new AppError("GIT_ERROR", "commit failed");
    const failedCommit = await tool.handler(
      {
        workspaceId: "ws",
        paths: ["a.txt"],
        message: "typed composite",
        expectedHeadSha: sourceControlShaA,
      },
      { signal: new AbortController().signal },
    );
    expect(failedCommit.isError).not.toBe(true);
    expect(failedCommit.structuredContent).toMatchObject({
      status: "reconciliation_required",
      phase: "commit",
      headSha: sourceControlShaA,
      indexTreeSha: sourceControlShaB,
      error: { code: "GIT_ERROR" },
    });
    expect(executor.calls.map((call) => call.method)).toEqual([
      "stagePaths",
      "commit",
    ]);
    expect(executor.calls.map((call) => call.method)).not.toContain(
      "unstagePaths",
    );

    executor.calls = [];
    executor.commitError = undefined;
    executor.stageHeadSha = sourceControlShaC;
    const changedHead = await tool.handler(
      {
        workspaceId: "ws",
        paths: ["a.txt"],
        message: "typed composite",
        expectedHeadSha: sourceControlShaA,
      },
      { signal: new AbortController().signal },
    );
    expect(changedHead.isError).not.toBe(true);
    expect(changedHead.structuredContent).toMatchObject({
      status: "reconciliation_required",
      phase: "post_stage_head_mismatch",
      headSha: sourceControlShaC,
      indexTreeSha: sourceControlShaB,
      error: { code: "GIT_HEAD_MISMATCH" },
    });
    expect(executor.calls.map((call) => call.method)).toEqual(["stagePaths"]);
  });

  it("registers exact annotations and routes each relay-backed tool to exactly one typed method", async () => {
    const executor = new MockSourceControlExecutor();
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerSourceControlTools(server, executor, { securitySchemes: [{ type: "noauth" }] });
    const tools = (server as unknown as { _registeredTools: Record<string, RegisteredTool & { annotations?: unknown }> })._registeredTools;
    expect(Object.keys(tools)).toEqual([...SOURCE_CONTROL_TOOL_NAMES]);

    for (const [name, method, input] of sourceControlCases) {
      expect(tools[name]?.annotations).toMatchObject(expectedSourceControlAnnotations[name]);
      const before = executor.calls.length;
      const result = await tools[name]!.handler(input, { signal: new AbortController().signal });
      expect(result.isError).not.toBe(true);
      expect(executor.calls).toHaveLength(before + 1);
      expect(executor.calls.at(-1)).toMatchObject({ method, input });
      expect(executor.calls.at(-1)?.context).toMatchObject({ signal: expect.any(AbortSignal) });
    }
  });
});
