#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  AppError,
  asAppError,
  policyFileSchema,
  ORACLE_EDITOR_DEPENDENCY_ROOT,
  type PolicyFile,
} from "@vs-code-gpt/shared";
import { createGatewayApplication } from "./app.js";
import { credentialQualificationRelay } from "./credentials/qualification-relay.js";
import { CentralMemoryStore } from "./memory/central-memory.js";
import { CentralMemoryOperationalMonitor } from "./memory/operational-monitor.js";
import { loadGatewayConfig } from "./config.js";
import { ScopedBrowserWorkerPool } from "./browser/scoped-browser-worker-pool.js";
import { LocalRepositoryManager, parseGitHubAccountOwners, withGlobalGitHubRepositoryCreatePolicy } from "./companion/local-repository-manager.js";
import { ReloadableLocalAgent } from "./companion/reloadable-local-agent.js";
import { loadCommitBranchHost, loadValidationRefHost } from "@vs-code-gpt/local-agent";
import {createLocalAgentMcpUpdatePort, loadOracleControlBindingFromEnvironment, McpUpdateRunner, ReadyReviewPolicyGrant, WorktreePolicyGrant, DependencyInstallPolicyGrant, type LocalAgent} from "@vs-code-gpt/local-agent";
import { EdgeConnector, type RuntimeProgressUpdate } from "./edge/connector.js";
import { WakeOutbox } from "./edge/wake-outbox.js";
import type { CompanionUpdateRequest, WakeEvent } from "@mcp-access-stack/edge-protocol";
import {OracleSourceProviderConnector} from "./edge/oracle-source-provider.js";
import {loadOracleSourceProviderFromEnvironment} from "./edge/oracle-source-provider-host.js";
import {OracleWorkflowProviderConnector} from "./edge/oracle-workflow-provider.js";
import {loadOracleWorkflowProviderFromEnvironment} from "./edge/oracle-workflow-provider-host.js";
import { assertLoopbackMcpCompatibility } from "./edge/loopback-health.js";
import { closeLoopbackGateway, startLoopbackGateway } from "./edge/loopback-server.js";
import { createMcpServer, getMcpServerCatalogMetadata } from "./mcp/server.js";

const execFileAsync = promisify(execFile);

interface ConnectorRuntimeConfig {
  edgeBaseUrl: URL;
  connectorUrl: URL;
  tokenFile: string;
  policyPath: string;
  releaseRoot: string;
  runtimeRoot: string;
  installationRoot: string;
  repositoryStateDirectory: string;
  managedRepositoryRoot: string;
  maxConcurrentRequests?: number;
}

async function main(): Promise<void> {
  const startupStarted = performance.now();
  const startupPhase = (phase: string): void => {
    writeLog({ event: "edge_connector_startup_phase", phase, elapsedMs: Math.round(performance.now() - startupStarted) });
  };
  startupPhase("entry");
  const connectorInstanceId = randomUUID();
  const processStartedAt = new Date().toISOString();
  const runtime = loadConnectorRuntimeConfig(process.env);
  // A transient connector has an isolated runtime, not the canonical memory authority.
  const memoryStore = process.env.MCP_CONNECTOR_HANDOVER === "1" ? undefined : CentralMemoryStore.open(path.join(runtime.runtimeRoot,"central-memory","memory.sqlite"),runtime.releaseRoot);
  if (memoryStore) startupPhase("memory-open");
  else startupPhase("memory-skipped");
  const connectorToken = await readConnectorToken(runtime.tokenFile);
  const gatewayConfig = loadGatewayConfig({
    ...process.env,
    NODE_ENV: "production",
    PORT: "0",
    PUBLIC_BASE_URL: runtime.edgeBaseUrl.href,
    MCP_PATH: "/mcp",
    TRUST_PROXY: "0",
  });
  const internalAssertion = randomBytes(32).toString("base64url");

  let basePolicy = await readPrimaryPolicy(runtime.policyPath);
  let effectivePolicy = basePolicy;
  const githubAccountOwners = parseGitHubAccountOwners(process.env.MCP_V3_GITHUB_ACCOUNT_OWNERS);
  const oracleControl = await loadOracleControlBindingFromEnvironment(process.env);
  const commitBranch = await loadCommitBranchHost(process.env, runtime.installationRoot);
  const validationBranch = await loadValidationRefHost(process.env, runtime.installationRoot);
  // What ends here and the agent may be waiting for reaches the user's companions through the Edge.
  const wakeOutbox = new WakeOutbox(path.join(runtime.runtimeRoot, "wake-outbox"), writeLog);
  let sendWakeEvent: (event: WakeEvent) => void = (event) => wakeOutbox.enqueue(event);
  let sendProgress: (update: RuntimeProgressUpdate) => void = () => undefined;
  let requestCompanionUpdate: (request: CompanionUpdateRequest) => void = () => undefined;
  // One runner for the process: every policy generation shares it, and the
  // process this update's promote starts resumes it from the same records.
  // A transient handover has an isolated runtime; only the persistent service
  // may admit and recover publications from the canonical ledger.
  const mcpUpdates = process.env.MCP_CONNECTOR_HANDOVER === "1" ? undefined : new McpUpdateRunner({
    stateDirectory: path.join(runtime.runtimeRoot, "mcp-updates"),
    workspaceId: "mcp-access-stack",
    port: createLocalAgentMcpUpdatePort((): LocalAgent => reloadable.localAgent(), {
      progress: (planId, title, steps, activity) => sendProgress({ planId, title, steps, ...(activity ? { activity } : {}) }),
      requestCompanionUpdate: (request) => requestCompanionUpdate(request),
      finished: (record) => sendWakeEvent({ kind: "update", updateId: record.updateId,
        workspaceId: record.workspaceId, state: record.status === "running" ? "failed" : record.status,
        occurredAt: record.updatedAt }),
    }),
  });
  const reloadable: ReloadableLocalAgent = new ReloadableLocalAgent({
    ...(mcpUpdates ? { mcpUpdates } : {}),
    mutationReceiptStateRoot: runtime.installationRoot,
    ...(oracleControl ? { oracleControl } : {}),
    ...(commitBranch ? { commitBranch } : {}),
    ...(validationBranch ? { validationBranch } : {}),
    onBackgroundTaskFinished: (event) => sendWakeEvent({ kind: "task", taskId: event.taskId,
      workspaceId: event.workspaceId, state: event.state, ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }) }),
    onCommitChecksWatchFinished: (event) => sendWakeEvent({ kind: "checks", watchId: event.watchId,
      workspaceId: event.workspaceId, repository: `${event.owner}/${event.repository}`, commitSha: event.commitSha,
      state: event.state }),
  });
  let repositories!: LocalRepositoryManager;
  const reloadPrimaryRuntime = async (): Promise<void> => {
    const managedPolicy = await repositories.buildPolicy();
    await reloadable.reload(withGlobalGitHubRepositoryCreatePolicy(
      mergePrimaryPolicies(basePolicy, managedPolicy), githubAccountOwners,
    ));
    effectivePolicy = basePolicy;
  };
  repositories = await LocalRepositoryManager.create({
    stateDirectory: runtime.repositoryStateDirectory,
    managedRoot: runtime.managedRepositoryRoot,
    primaryRepositoryRoot: () => effectivePolicy.workspaces.find(item =>
      item.enabled && item.id === "mcp-access-stack" && item.workspaceKind !== "aggregate")?.rootPath,
    githubAccountOwners,
    onChanged: reloadPrimaryRuntime,
  });
  await reloadPrimaryRuntime();
  startupPhase("local-agent-ready");
  const hasEffectiveCapability = (capability: "github.pull_request.ready" | "git.worktree.write") =>
    effectivePolicy.workspaces.some((item) => item.id === "mcp-access-stack" &&
      (item.sourceControl?.capabilities.includes(capability) ?? false));
  const reloadGrantedPolicy = async () => {
    basePolicy = await readPrimaryPolicy(runtime.policyPath);
    await reloadPrimaryRuntime();
  };
  const policyAdmin = new ReadyReviewPolicyGrant(
    runtime.policyPath,
    path.join(runtime.runtimeRoot, "policy-ready-grant-audit.jsonl"),
    () => hasEffectiveCapability("github.pull_request.ready"),
    reloadGrantedPolicy,
  );
  const worktreePolicyAdmin = new WorktreePolicyGrant(
    runtime.policyPath,
    path.join(runtime.runtimeRoot, "policy-worktree-grant-audit.jsonl"),
    () => hasEffectiveCapability("git.worktree.write"),
    reloadGrantedPolicy,
  );
  const dependencyInstallPolicyAdmin = new DependencyInstallPolicyGrant(
    runtime.policyPath,
    path.join(runtime.runtimeRoot, "policy-dependency-install-grant-audit.jsonl"),
    () => effectivePolicy.workspaces.some((item) => item.id === "mcp-access-stack" &&
      item.enabled && item.permissionProfile === "full-repo-write" &&
      item.confirmationMode === "trusted-workspace" &&
      (item.dependencyInstallRoots?.includes(ORACLE_EDITOR_DEPENDENCY_ROOT) ?? false)),
    reloadGrantedPolicy,
  );
  const sourceOptions=await loadOracleSourceProviderFromEnvironment(process.env,
    config=>reloadable.oracleSourceReadPort(config));
  const sourceConnector=sourceOptions===undefined?undefined:new OracleSourceProviderConnector(sourceOptions);
  const workflowOptions=await loadOracleWorkflowProviderFromEnvironment(process.env,
    (config,policy)=>reloadable.oracleWorkflowPort(config,policy));
  const workflowConnector=workflowOptions===undefined?undefined:
    new OracleWorkflowProviderConnector(workflowOptions);

  let browserPool: ScopedBrowserWorkerPool | undefined;
  try {
    await assertLinuxBrowserRuntimeDependencies(runtime.releaseRoot);
    browserPool = await ScopedBrowserWorkerPool.create({
      releaseRoot: runtime.releaseRoot,
      stateRoot: path.join(runtime.runtimeRoot, "remote-browser"),
      ownerInputOrigin: runtime.edgeBaseUrl.origin,
      nodePath: process.execPath,
      headless: true,
      log: writeLog,
    });
  } catch (error) {
    writeLog({
      event: "mcp_v3_remote_browser_unavailable",
      error: asAppError(error).toJSON(),
    });
  }
  startupPhase("browser-probed");
  const browserEpoch = browserPool === undefined ? undefined : randomUUID();

  const workspaceExecutor = reloadable.workspaceExecutor;
  const sourceControlExecutor = reloadable.sourceControlExecutor;
  const identityServer = createMcpServer({
    workspaceExecutor,
    sourceControlExecutor,
    companionRepositoryBinder: repositories,
  });
  const catalogMetadata = getMcpServerCatalogMetadata(identityServer);
  const gateway = createGatewayApplication(gatewayConfig, {
    commitBranchPort: reloadable.commitBranchPort(),
    validationRefPort: reloadable.validationRefPort(),
    credentialQualificationRelay: credentialQualificationRelay(),
    workspaceExecutor,
    sourceControlExecutor,
    companionRepositoryBinder: repositories,
    ...(memoryStore === undefined ? {} : { memoryStore }),
    policyAdmin,
    worktreePolicyAdmin,
    dependencyInstallPolicyAdmin,
    ...(browserPool === undefined
      ? {}
      : {
          browser: browserPool,
          browserLiveFrame: (
            input: {
              taskId: string;
              tabId: string;
              afterSeq: number;
              controlId?: string;
              signal?: AbortSignal;
            },
            context: { ownerScope: string },
          ) => browserPool.readLiveFrame(input, context),
          browserViewerControl: (input, context) => browserPool.viewerControl(input, context),
        }),
    workspaceReady: () => reloadable.ready,
    edgeTrust: { internalAssertion },
  });
  const loopback = await startLoopbackGateway(gateway.app);
  const localBaseUrl = loopback.baseUrl;
  startupPhase("loopback-listening");
  // A timer in the Oracle process observes runtime signals even without MCP calls.
  // It does not execute autonomous code changes or infer an unverified cause.
  let edgeConnectorReady = false;
  const connector = new EdgeConnector({
    edgeUrl: runtime.connectorUrl,
    token: connectorToken,
    internalAssertion,
    localBaseUrl,
    wakeOutbox,
    runtimeIdentity: {
      version: 1,
      connectorInstanceId,
      ...(browserEpoch === undefined ? {} : { browserEpoch }),
      processStartedAt,
      catalogContractRevision: catalogMetadata.contractRevision,
      toolSetRevision: catalogMetadata.toolSetRevision,
      toolCount: catalogMetadata.toolCount,
      serverVersion: catalogMetadata.serverVersion,
      nodePid: process.pid,
      hostPid: process.ppid,
    },
    ...(runtime.maxConcurrentRequests === undefined ? {} : { maxConcurrentRequests: runtime.maxConcurrentRequests }),
    // The temporary cutover connector must detect a dead transport within the broker's health budget.
    ...(process.env.MCP_CONNECTOR_HANDOVER === "1" ? { heartbeatIntervalMs: 2_000 } : {}),
    log: entry => {
      if (entry.event === "edge_connector_ready") edgeConnectorReady = true;
      if (["edge_connector_disconnected", "edge_connector_heartbeat_timeout",
        "edge_connector_reconnecting"].includes(entry.event)) edgeConnectorReady = false;
      writeLog(entry);
    },
    onCompanionUpdateStatus: (status) => mcpUpdates?.observeCompanionUpdate(status),
  });
  sendWakeEvent = (event) => connector.sendWakeEvent(event);
  sendProgress = (update) => connector.sendProgress(update);
  requestCompanionUpdate = (request) => connector.requestCompanionUpdate(request);
  try {
    await mcpUpdates?.recover();
  } catch {
    // Keep the execution plane reachable for diagnosis. Admission remains
    // fail-closed against the same unavailable/inconsistent ledger.
    writeLog({ event: "mcp_update_recovery_blocked", reason: "UPDATE_LEDGER_UNAVAILABLE" });
  }
  startupPhase("update-recovered");

  const controller = new AbortController();
  const operationalMonitor = memoryStore === undefined ? undefined : new CentralMemoryOperationalMonitor(memoryStore,
    () => ({workspaceBackendReady: reloadable.ready, edgeConnectorReady}),
    code => writeLog({event: "mcp_operational_monitor_error", reason: code}));
  operationalMonitor?.start(controller.signal);
  const stop = (signal: NodeJS.Signals) => {
    writeLog({ event: "edge_connector_process_signal", signal, at: new Date().toISOString(), connectorInstanceId });
    controller.abort();
    connector.stop();
  };
  const onSigint = () => stop("SIGINT");
  const onSigterm = () => stop("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  writeLog({
    event: "edge_connector_process_started",
    connectorInstanceId,
    processStartedAt,
    catalogContractRevision: catalogMetadata.contractRevision,
    toolSetRevision: catalogMetadata.toolSetRevision,
    toolCount: catalogMetadata.toolCount,
    serverVersion: catalogMetadata.serverVersion,
    edgeOrigin: runtime.edgeBaseUrl.origin,
    authMode: "edge-trusted",
    browserAvailable: browserPool !== undefined,
    ...(browserEpoch === undefined ? {} : { browserEpoch }),
  });

  try {
    await assertLoopbackMcpCompatibility(localBaseUrl, internalAssertion);
    writeLog({ event: "edge_connector_loopback_health_passed" });
    let providerFailure:unknown;
    const providerFailed=(error:unknown)=>{
      providerFailure=error;
      controller.abort();
      connector.stop();
    };
    const sourceTask=sourceConnector?.run(controller.signal).catch(providerFailed);
    const workflowTask=workflowConnector?.run(controller.signal).catch(providerFailed);
    try{
      await connector.run(controller.signal);
    }finally{
      controller.abort();
      await Promise.all([sourceTask,workflowTask]);
    }
    if(providerFailure!==undefined)throw providerFailure;
  } finally {
    connector.stop();
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    operationalMonitor?.stop();
    await gateway.close();
    await closeLoopbackGateway(loopback.server);
    await browserPool?.close();
    memoryStore?.close();
    writeLog({ event: "edge_connector_process_stopped" });
  }
}

function loadConnectorRuntimeConfig(environment: NodeJS.ProcessEnv): ConnectorRuntimeConfig {
  const edgeBaseUrl = new URL(requireValue(environment.MCP_EDGE_BASE_URL, "MCP_EDGE_BASE_URL"));
  if (
    edgeBaseUrl.protocol !== "https:" ||
    edgeBaseUrl.pathname !== "/" ||
    edgeBaseUrl.username ||
    edgeBaseUrl.password ||
    edgeBaseUrl.search ||
    edgeBaseUrl.hash
  ) {
    throw new AppError("INVALID_ARGUMENT", "MCP_EDGE_BASE_URL must be a credential-free HTTPS origin.");
  }
  const connectorUrl = new URL("/connector", edgeBaseUrl);
  connectorUrl.protocol = "wss:";

  const runtimeRoot = path.resolve(requireValue(
    environment.MCP_ACCESS_STACK_RUNTIME_ROOT,
    "MCP_ACCESS_STACK_RUNTIME_ROOT",
  ));
  const releaseRoot = path.resolve(requireValue(
    environment.MCP_RELEASE_ROOT,
    "MCP_RELEASE_ROOT",
  ));
  return {
    edgeBaseUrl,
    connectorUrl,
    tokenFile: path.resolve(requireValue(environment.MCP_CONNECTOR_TOKEN_FILE, "MCP_CONNECTOR_TOKEN_FILE")),
    policyPath: path.resolve(requireValue(environment.VS_CODE_GPT_POLICY_PATH, "VS_CODE_GPT_POLICY_PATH")),
    releaseRoot,
    runtimeRoot,
    installationRoot: path.resolve(requireValue(environment.MCP_ACCESS_STACK_INSTALLATION_ROOT, "MCP_ACCESS_STACK_INSTALLATION_ROOT")),
    repositoryStateDirectory: path.join(runtimeRoot, "repository-state"),
    managedRepositoryRoot: path.join(runtimeRoot, "repositories"),
    ...readOptionalPositiveInteger(environment.MCP_CONNECTOR_MAX_CONCURRENT_REQUESTS, "MCP_CONNECTOR_MAX_CONCURRENT_REQUESTS", "maxConcurrentRequests"),
  };
}

async function assertLinuxBrowserRuntimeDependencies(
  releaseRoot: string,
): Promise<void> {
  if (process.platform === "win32") return;
  const browsersRoot = path.join(
    releaseRoot,
    "node_modules",
    "playwright-core",
    ".local-browsers",
  );
  let revisions: string[];
  try {
    revisions = (await readdir(browsersRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("chromium_headless_shell-"))
      .map((entry) => entry.name)
      .sort()
      .reverse();
  } catch (error) {
    throw new AppError(
      "CAPABILITY_UNSUPPORTED",
      "Remote Browser binaries are missing from the MCP V3 Linux release.",
      { cause: error },
    );
  }
  const revision = revisions[0];
  if (!revision) {
    throw new AppError(
      "CAPABILITY_UNSUPPORTED",
      "Remote Browser headless Chromium is missing from the MCP V3 Linux release.",
    );
  }
  const executable = path.join(
    browsersRoot,
    revision,
    "chrome-headless-shell-linux64",
    "chrome-headless-shell",
  );
  try {
    const info = await stat(executable);
    if (!info.isFile() || info.size <= 0) throw new Error("browser executable is not a regular file");
  } catch (error) {
    throw new AppError(
      "CAPABILITY_UNSUPPORTED",
      "Remote Browser headless Chromium executable is missing from the MCP V3 Linux release.",
      { cause: error },
    );
  }

  let output: string;
  try {
    const result = await execFileAsync("ldd", [executable], {
      encoding: "utf8",
      maxBuffer: 512 * 1024,
    });
    output = `${result.stdout}\n${result.stderr}`;
  } catch (error) {
    throw new AppError(
      "CAPABILITY_UNSUPPORTED",
      "Remote Browser Linux dependency probe could not execute ldd.",
      { cause: error },
    );
  }
  const missing = [...output.matchAll(/^\s*([^\s]+)\s+=>\s+not found\s*$/gmu)]
    .map((match) => match[1]!)
    .filter((value, index, values) => values.indexOf(value) === index);
  if (missing.length > 0) {
    throw new AppError(
      "CAPABILITY_UNSUPPORTED",
      `Remote Browser requires Linux shared libraries: ${missing.join(", ")}.`,
    );
  }
}

async function readPrimaryPolicy(filePath: string): Promise<PolicyFile> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    throw new AppError("POLICY_INVALID", "Primary workspace policy could not be read.", { cause: error });
  }
  const result = policyFileSchema.safeParse(parsed);
  if (!result.success) {
    throw new AppError("POLICY_INVALID", "Primary workspace policy is invalid.");
  }
  return result.data;
}

function mergePrimaryPolicies(base: PolicyFile, managed: PolicyFile | null): PolicyFile {
  if (!managed) return base;
  const ids = new Set(base.workspaces.map((workspace) => workspace.id));
  for (const workspace of managed.workspaces) {
    if (ids.has(workspace.id)) {
      throw new AppError(
        "POLICY_INVALID",
        `Managed remote workspace id conflicts with the primary policy: ${workspace.id}.`,
      );
    }
    ids.add(workspace.id);
  }
  return policyFileSchema.parse({
    version: 1,
    workspaces: [...base.workspaces, ...managed.workspaces],
  });
}

async function readConnectorToken(filePath: string): Promise<string> {
  const info = await stat(filePath);
  if (!info.isFile() || info.size <= 0 || info.size > 4096) {
    throw new AppError("POLICY_INVALID", "Connector token file must be a non-empty regular file smaller than 4 KiB.");
  }
  const token = (await readFile(filePath, "utf8")).trim();
  if (token.length < 32 || token.length > 2048 || /[\r\n\0]/u.test(token)) {
    throw new AppError("POLICY_INVALID", "Connector token file contains an invalid token.");
  }
  return token;
}

function requireValue(value: string | undefined, name: string): string {
  const resolved = value?.trim();
  if (!resolved) throw new AppError("INVALID_ARGUMENT", `${name} is required.`);
  return resolved;
}

function readOptionalPositiveInteger(
  value: string | undefined,
  name: string,
  outputName: string,
): Record<string, number> {
  if (value === undefined || value.trim() === "") return {};
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 64) {
    throw new AppError("INVALID_ARGUMENT", `${name} must be a positive integer no greater than 64.`);
  }
  return { [outputName]: parsed };
}

function writeLog(entry: object): void {
  process.stderr.write(`${JSON.stringify(entry)}\n`);
}

void main().catch((error) => {
  const appError = asAppError(error);
  process.stderr.write(`${JSON.stringify({ event: "edge_connector_process_failed", error: appError.toJSON() })}\n`);
  process.exitCode = 1;
});
