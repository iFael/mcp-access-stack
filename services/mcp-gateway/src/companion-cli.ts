#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppError, asAppError } from "@vs-code-gpt/shared";
import { CompanionUpdateRunner, createLocalAgentReleasePort, WindowsElevationBroker, RemoteHostEnrollmentService } from "@vs-code-gpt/local-agent";
import { createGatewayApplication } from "./app.js";
import { credentialKeyEnrollmentHandler } from "./credentials/key-enrollment.js";
import { BrowserModeRouter } from "./browser/browser-mode-router.js";
import { CompanionConnector, DEFAULT_COMPANION_CAPABILITIES } from "./companion/connector.js";
import { CloudAuditQueue } from "./companion/cloud-audit-queue.js";
import { WakeOutbox } from "./edge/wake-outbox.js";
import { COMPANION_UPDATE_CAPABILITY, UPDATE_WAKE_CAPABILITY, WAKE_EVENTS_CAPABILITY, type WakeEvent } from "@mcp-access-stack/edge-protocol";
import { DesktopOAuthClient } from "./companion/desktop-oauth.js";
import { acquireCompanionInstanceLock } from "./companion/companion-instance-lock.js";
import { LocalRepositoryManager, parseGitHubAccountOwners, parseTrustedShellDirectories } from "./companion/local-repository-manager.js";
import { PersonalBrowserBridge } from "./companion/personal-browser-bridge.js";
import { ReloadableLocalAgent } from "./companion/reloadable-local-agent.js";
import { ChatWake } from "./companion/chat-wake.js";
import { createDesktopChatAppTarget } from "./companion/desktop-chat-app.js";
import { createDesktopNotifier } from "./companion/desktop-notifier.js";
import { ConversationBook } from "./companion/conversation-book.js";
import { createPlatformOAuthCredentialStore } from "./companion/platform-oauth-credential-store.js";
import { loadGatewayConfig } from "./config.js";
import { assertLoopbackMcpCompatibility } from "./edge/loopback-health.js";
import { closeLoopbackGateway, startLoopbackGateway } from "./edge/loopback-server.js";

type CompanionConfigFile = {
  version: 1;
  edgeBaseUrl: string;
  displayName?: string;
};

type CompanionRuntimeConfig = {
  edgeBaseUrl: URL;
  displayName?: string;
  releaseRoot: string;
  stateRoot: string;
  privateDirectory: string;
  managedRoot: string;
  credentialBrokerPath: string;
  elevationBrokerPath: string;
};

async function main(): Promise<void> {
  const runtime = await loadCompanionRuntimeConfig(process.env);
  const instanceLock = await acquireCompanionInstanceLock({
    stateRoot: runtime.stateRoot,
    releaseRoot: runtime.releaseRoot,
    ...(process.env.MCP_V3_HANDOVER_FROM_INSTANCE_ID?.trim()
      ? { handoverFromInstanceId: process.env.MCP_V3_HANDOVER_FROM_INSTANCE_ID.trim() }
      : {}),
  });
  configureBundledRuntimeTools(runtime.releaseRoot, process.env);
  const internalAssertion = randomBytes(32).toString("base64url");
  const elevationBroker =
    process.platform === "win32" &&
    await regularFileExists(runtime.elevationBrokerPath)
      ? new WindowsElevationBroker({
          brokerExecutablePath: runtime.elevationBrokerPath,
          privateDirectory: runtime.privateDirectory,
        })
      : undefined;
  if (!elevationBroker) {
    writeLog({
      event: "mcp_v3_local_elevation_unavailable",
      brokerPath: runtime.elevationBrokerPath,
    });
  }
  let personalBrowser: PersonalBrowserBridge | undefined;
  // Wakes the ChatGPT conversation each notice belongs to, in the app for
  // Windows and only while it shows that conversation. Otherwise it remains pending.
  const desktopChatApp = createDesktopChatAppTarget({ scriptDirectory: path.join(runtime.stateRoot, "browser") });
  const conversations = new ConversationBook({
    openConversations: async () => (await desktopChatApp?.openConversations?.()) ?? [],
    file: path.join(runtime.stateRoot, "state", "conversation-book.json"),
    log: writeLog,
  });
  const chatWake = new ChatWake({
    receiptFile: path.join(runtime.stateRoot, "state", "chat-wake-task-receipts.json"),
    targets: () => (desktopChatApp ? [desktopChatApp] : []),
    conversationOf: (event) => conversations.conversationOf(event),
    // A message that went with the result of one of the agent's calls was delivered: it is not written again.
    isOpen: (event) => event.kind !== "message" || (personalBrowser?.hasUserMessage(event.messageId) ?? false),
    onStatus: (status) => personalBrowser?.showChatWakeStatus(status),
    onSent: (events) => personalBrowser?.deliverWokenMessages(
      events.flatMap((event) => (event.kind === "message" ? [event.messageId] : []))),
    log: writeLog,
  });
  // Keep nonblocking audit-loss warnings, not task approval or completion popups.
  const notifier = createDesktopNotifier({ scriptDirectory: path.join(runtime.stateRoot, "browser"), log: writeLog });
  const cloudAudit = new CloudAuditQueue((status) => {
    writeLog({
      event: "mcp_v3_cloud_audit_status",
      state: status.state,
      pending: status.pending,
      dropped: status.dropped,
    });
    if (status.state !== "restored") {
      notifier?.({
        title: "MCP V3 — auditoria na nuvem",
        body: status.state === "records_lost"
          ? "Os registros excederam a fila temporária. Algumas operações não foram registradas na nuvem. O MCP continua funcionando."
          : "A auditoria está temporariamente indisponível. O MCP continua funcionando; os registros aguardam em memória.",
      });
    }
  });
  let connector: CompanionConnector | undefined;
  const wakeOutbox = new WakeOutbox(path.join(runtime.stateRoot, "state", "wake-outbox"), writeLog);
  const forwardProgress = (event: WakeEvent): void => {
    if (connector) connector.sendPersistentProgress(event);
    else wakeOutbox.enqueue(event);
    chatWake.queue(event);
  };
  const reloadable = new ReloadableLocalAgent({
    auditSink: cloudAudit,
    mutationReceiptStateRoot: runtime.stateRoot,
    ...(elevationBroker === undefined ? {} : { elevationBroker }),
    onBackgroundTaskFinished: (event) => forwardProgress({ kind: "task", taskId: event.taskId, workspaceId: event.workspaceId,
      state: event.state, ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }) }),
    onCommitChecksWatchFinished: (event) => forwardProgress({ kind: "checks", watchId: event.watchId,
      workspaceId: event.workspaceId, repository: `${event.owner}/${event.repository}`, commitSha: event.commitSha,
      state: event.state }),
  });
  let repositories!: LocalRepositoryManager;

  const reloadLocalRuntime = async (): Promise<void> => {
    try {
      await reloadable.reload(await repositories.buildPolicy());
    } catch (error) {
      const failure = asAppError(error);
      if (failure.code !== "AUDIT_FAILED") throw error;
      // Authentication and the personal browser must remain usable.
      // The LocalAgent has already revoked every executable workspace.
      writeLog({ event: "mcp_v3_local_workspace_audit_unavailable", code: failure.code });
    }
    await connector?.announceState();
  };

  repositories = await LocalRepositoryManager.create({
    stateDirectory: path.join(runtime.stateRoot, "state"),
    managedRoot: runtime.managedRoot,
    homeDirectory: os.homedir(),
    exposeComputerWorkspace: true,
    trustedShellDirectories: parseTrustedShellDirectories(process.env.MCP_V3_TRUSTED_SHELL_DIRECTORIES),
    githubAccountOwners: parseGitHubAccountOwners(process.env.MCP_V3_GITHUB_ACCOUNT_OWNERS),
    onChanged: reloadLocalRuntime,
  });
  if (process.platform === "win32" && process.env.MCP_V3_RELEASE_ROOT?.trim()) {
    const stackRoot = repositories.resolveCanonicalStackRoot();
    if (stackRoot) {
      const configuredRoot = process.env.VS_CODE_GPT_STACK_ROOT?.trim();
      if (configuredRoot &&
          path.resolve(configuredRoot).toLocaleLowerCase("en-US") !==
            path.resolve(stackRoot).toLocaleLowerCase("en-US")) {
        throw new AppError(
          "EXECUTION_STATE_INVALID",
          "Configured MCP stack root conflicts with the canonical local repository binding.",
        );
      }
      process.env.VS_CODE_GPT_STACK_ROOT = stackRoot;
      writeLog({ event: "mcp_v3_local_stack_root_resolved", stackRoot });
    } else {
      writeLog({ event: "mcp_v3_local_stack_root_unavailable" });
    }
  }
  await reloadLocalRuntime();

  if (process.platform === "win32") {
    try {
      personalBrowser = await PersonalBrowserBridge.start({
        stateRoot: runtime.stateRoot,
        ownerInputOrigin: runtime.edgeBaseUrl.origin,
        log: writeLog,
        onUserMessagesPending: (pending) => connector?.announceUserMessages(pending),
        chatWake,
        onCardMessage: (messageId) => conversations.noteCardMessage(messageId),
      });
    } catch (error) {
      const browserError = asAppError(error);
      writeLog({
        event: "mcp_v3_personal_browser_unavailable",
        error: browserError.toJSON(),
      });
    }
  }

  // The companion automates the user's existing Chrome profile exclusively.
  // Never start a separate persistent Chromium profile as a fallback.
  const browser = personalBrowser
    ? new BrowserModeRouter(undefined, personalBrowser)
    : undefined;

  const gatewayConfig = loadGatewayConfig({
    ...process.env,
    NODE_ENV: "production",
    PORT: "0",
    PUBLIC_BASE_URL: runtime.edgeBaseUrl.href,
    MCP_PATH: "/mcp",
    TRUST_PROXY: "0",
  });

  // Repository discovery/binding requires a validated active workspace policy.
  const auditedRepositories = reloadable.protectRepositoryOperations(repositories);
  const gateway = createGatewayApplication(gatewayConfig, {
    ...(process.platform === "win32" && personalBrowser ? {
      credentialKeyEnrollment: credentialKeyEnrollmentHandler(new RemoteHostEnrollmentService(), () => {
        const info = personalBrowser?.connectionInfo();
        return Boolean(info?.connected && !info.reloadPending &&
          info.extensionVersion === info.expectedExtensionVersion);
      }),
    } : {}),
    workspaceExecutor: reloadable.workspaceExecutor,
    sourceControlExecutor: reloadable.sourceControlExecutor,
    repositoryExecutor: auditedRepositories,
    companionRepositoryBinder: auditedRepositories,
    ...(browser === undefined
      ? {}
      : {
          browser,
        }),
    workspaceReady: () => reloadable.ready,
    edgeTrust: { internalAssertion },
    onConversationCall: (call) => conversations.noteCall(call),
  });
  const loopback = await startLoopbackGateway(gateway.app);

  const credentialStore = createPlatformOAuthCredentialStore({
    platform: process.platform,
    credentialBrokerPath: runtime.credentialBrokerPath,
    privateDirectory: runtime.privateDirectory,
    edgeBaseUrl: runtime.edgeBaseUrl,
  });
  const oauth = new DesktopOAuthClient({
    edgeBaseUrl: runtime.edgeBaseUrl,
    credentialStore,
  });
  // The Windows half of an mcp_update: this device's MCP Access Stack
  // workspace installs the companion release the execution node published.
  const companionUpdates = new CompanionUpdateRunner({
    stateDirectory: path.join(runtime.stateRoot, "state", "companion-updates"),
    port: () => {
      const workspaceId = repositories.canonicalStackWorkspaceId();
      return workspaceId === undefined ? null : createLocalAgentReleasePort(() => reloadable.localAgent(), workspaceId);
    },
    report: (status) => connector?.sendCompanionUpdateStatus(status),
  });
  const capabilities: string[] = [...DEFAULT_COMPANION_CAPABILITIES];
  if (personalBrowser) capabilities.push("browser");
  if (elevationBroker) capabilities.push("elevation");
  // Tasks and CI watches that end on the execution node wake this chat too.
  capabilities.push(WAKE_EVENTS_CAPABILITY, UPDATE_WAKE_CAPABILITY);
  if (process.platform === "win32") capabilities.push(COMPANION_UPDATE_CAPABILITY);

  connector = new CompanionConnector({
    edgeBaseUrl: runtime.edgeBaseUrl,
    oauth,
    internalAssertion,
    localBaseUrl: loopback.baseUrl,
    repositories,
    auditQueue: cloudAudit,
    wakeOutbox,
    workspaceReady: () => reloadable.ready,
    capabilities,
    ...(runtime.displayName === undefined ? {} : { displayName: runtime.displayName }),
    log: writeLog,
    ...(personalBrowser === undefined ? {} : {
      pendingUserMessages: () => personalBrowser?.pendingUserMessages() ?? 0,
    }),
    onWakeEvent: (event) => chatWake.queue(event),
    onCompanionUpdateRequest: (request) => {
      void companionUpdates.handle(request).catch((error) =>
        writeLog({ event: "mcp_v3_companion_update_failed", error: asAppError(error).toJSON() }));
    },
  });
  try {
    await companionUpdates.recover();
  } catch (error) {
    // An unreadable update ledger fences update admission, not the whole companion.
    // Keep the read-only diagnostics and the owner's normal tools available.
    if (!(error instanceof Error) || !("code" in error) || error.code !== "UPDATE_LEDGER_UNAVAILABLE") throw error;
    writeLog({ event: "mcp_v3_companion_update_recovery_blocked", code: "UPDATE_LEDGER_UNAVAILABLE" });
  }

  const controller = new AbortController();
  const stop = (signal: NodeJS.Signals): void => {
    writeLog({ event: "mcp_v3_local_signal", signal });
    controller.abort();
    connector?.stop();
  };
  const onSigint = () => stop("SIGINT");
  const onSigterm = () => stop("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  writeLog({
    event: "mcp_v3_local_started",
    pid: process.pid,
    platform: process.platform,
    edgeOrigin: runtime.edgeBaseUrl.origin,
    stateRoot: runtime.stateRoot,
    managedRoot: runtime.managedRoot,
    workspaceCount: (await repositories.listWorkspaceSummaries()).length,
  });

  // A bounded periodic status shows the last moment the process was alive.
  // A delayed tick after sleep is evidence of a gap, not proof of its cause.
  let lastTickMs = Date.now();
  const diagnostics = setInterval(() => {
    const now = Date.now();
    writeLog({
      event: "mcp_v3_local_liveness",
      uptimeSeconds: Math.floor(process.uptime()),
      tickGapMs: Math.max(0, now - lastTickMs),
      connection: connector?.diagnosticConnectionState ?? "disconnected",
      workspaceReady: reloadable.ready,
    });
    lastTickMs = now;
  }, 60_000);
  diagnostics.unref();
  try {
    await assertLoopbackMcpCompatibility(loopback.baseUrl, internalAssertion);
    writeLog({ event: "mcp_v3_local_loopback_ready" });
    await connector.run(controller.signal);
  } finally {
    clearInterval(diagnostics);
    connector.stop();
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    await gateway.close();
    await closeLoopbackGateway(loopback.server);
    chatWake.close();
    await personalBrowser?.close();
    await instanceLock.release();
    writeLog({ event: "mcp_v3_local_stopped" });
  }
}

async function loadCompanionRuntimeConfig(
  environment: NodeJS.ProcessEnv,
): Promise<CompanionRuntimeConfig> {
  const defaultStateRoot = process.platform === "win32"
    ? path.join(
        environment.LOCALAPPDATA?.trim() ||
          path.join(os.homedir(), "AppData", "Local"),
        "MCP V3",
      )
    : process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support", "MCP V3")
      : path.join(
          environment.XDG_STATE_HOME?.trim() ||
            path.join(os.homedir(), ".local", "state"),
          "mcp-v3",
        );
  const stateRoot = path.resolve(
    environment.MCP_V3_STATE_ROOT?.trim() || defaultStateRoot,
  );
  const configPath = path.resolve(environment.MCP_V3_CONFIG_PATH?.trim() || path.join(stateRoot, "config.json"));
  const fileConfig = await readOptionalConfig(configPath);
  const edgeBaseUrl = new URL(
    environment.MCP_EDGE_BASE_URL?.trim() ||
    fileConfig?.edgeBaseUrl ||
    "",
  );
  assertEdgeOrigin(edgeBaseUrl);

  const releaseRoot = environment.MCP_V3_RELEASE_ROOT?.trim()
    ? path.resolve(environment.MCP_V3_RELEASE_ROOT)
    : path.resolve(path.dirname(process.execPath), "..", "..");
  const credentialBrokerPath = path.resolve(
    environment.MCP_V3_CREDENTIAL_BROKER_PATH?.trim() ||
    path.join(releaseRoot, "compat", "McpCredentialBroker.exe"),
  );

  return {
    edgeBaseUrl,
    releaseRoot,
    ...(environment.MCP_V3_DEVICE_NAME?.trim()
      ? { displayName: environment.MCP_V3_DEVICE_NAME.trim() }
      : fileConfig?.displayName
        ? { displayName: fileConfig.displayName }
        : {}),
    stateRoot,
    privateDirectory: path.resolve(
      environment.MCP_V3_PRIVATE_DIRECTORY?.trim() ||
      path.join(stateRoot, "private"),
    ),
    managedRoot: path.resolve(
      environment.MCP_V3_REPOSITORIES_ROOT?.trim() ||
      path.join(os.homedir(), "MCP V3", "Repositórios"),
    ),
    credentialBrokerPath,
    elevationBrokerPath: path.resolve(
      environment.MCP_V3_ELEVATION_BROKER_PATH?.trim() ||
      path.join(releaseRoot, "native", "McpElevationBroker.exe"),
    ),
  };
}

async function readOptionalConfig(filePath: string): Promise<CompanionConfigFile | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new AppError("POLICY_INVALID", "MCP V3 local configuration could not be read.", { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new AppError("POLICY_INVALID", "MCP V3 local configuration contains invalid JSON.", { cause: error });
  }
  if (!isRecord(parsed) || parsed.version !== 1 || typeof parsed.edgeBaseUrl !== "string" ||
      (parsed.displayName !== undefined && typeof parsed.displayName !== "string")) {
    throw new AppError("POLICY_INVALID", "MCP V3 local configuration is invalid.");
  }
  return {
    version: 1,
    edgeBaseUrl: parsed.edgeBaseUrl,
    ...(parsed.displayName === undefined ? {} : { displayName: parsed.displayName }),
  };
}

function assertEdgeOrigin(url: URL): void {
  if (url.protocol !== "https:" || url.pathname !== "/" ||
      url.username || url.password || url.search || url.hash) {
    throw new AppError(
      "INVALID_ARGUMENT",
      "MCP V3 edge URL must be a credential-free HTTPS origin.",
    );
  }
}

function configureBundledRuntimeTools(
  releaseRoot: string,
  environment: NodeJS.ProcessEnv,
): void {
  if (process.platform !== "win32") return;
  const bundledGit = path.join(releaseRoot, "runtime", "git", "cmd");
  const pathKey = Object.keys(environment)
    .find((key) => key.toLowerCase() === "path") ?? "PATH";
  const current = environment[pathKey]?.trim() ?? "";
  environment[pathKey] = current
    ? `${bundledGit}${path.delimiter}${current}`
    : bundledGit;
}

async function regularFileExists(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function writeLog(entry: object): void {
  process.stderr.write(`${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

void main().catch((error) => {
  const appError = asAppError(error);
  writeLog({ event: "mcp_v3_local_failed", error: appError.toJSON() });
  process.exitCode = 1;
});
