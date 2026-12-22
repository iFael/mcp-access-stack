import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { isLiveVm2SnapChromiumQualification, type Vm2SnapChromiumQualification } from "../drivers/direct/vm2-snap-chromium-provider.js";
import {
  abortSignalError,
  AppError,
  clickAuthorizationAction,
  findBrowserElements,
  projectBrowserSnapshot,
  sanitizeBrowserEvaluation,
  containsBrowserEnterKey,
  validateBrowserKeySequence,
  remainingOperationTimeMs,
  parseBrowserOnlySiteOpen,
  type BrowserOnlyOpenCommand,
  type BrowserActionResult,
  type BrowserClickInput,
  type BrowserHoverInput,
  type BrowserDragInput,
  type BrowserScrollInput,
  type BrowserCloseTabInput,
  type BrowserConnectInput,
  type BrowserConnectResult,
  type BrowserContextRecoveryMetrics,
  type BrowserConsoleInput,
  type BrowserConsoleResult,
  type BrowserDiagnosticsInput,
  type BrowserDiagnosticsResult,
  type BrowserDownloadInput,
  type BrowserDownloadResult,
  type BrowserUploadInput,
  type BrowserUploadResult,
  type BrowserExecutor,
  type BrowserExtractInput,
  type BrowserExtractResult,
  type BrowserFillInput,
  type BrowserFormInputInput,
  type BrowserTypeInput,
  type BrowserFindInput,
  type BrowserEvaluateInput,
  type BrowserEvaluateResult,
  type BrowserFindResult,
  type BrowserFinishTaskInput,
  type BrowserFinishTaskResult,
  type BrowserFrameClickInput,
  type BrowserFrameExtractInput,
  type BrowserFrameExtractResult,
  type BrowserFrameFillInput,
  type BrowserDomIndexInput,
  type BrowserDomIndexResult,
  type BrowserFrameSequenceInput,
  type BrowserFrameSequenceResult,
  type BrowserNavigatePathInput,
  type BrowserNavigatePathResult,
  type BrowserProfilePageInput,
  type BrowserProfilePageResult,
  type BrowserNavigateInput,
  type BrowserNetworkInspectInput,
  type BrowserNetworkListInput,
  type BrowserNetworkResult,
  type BrowserOpenInput,
  type BrowserOpenAuthorizedSiteInput,
  type BrowserOpenAuthorizedSiteResult,
  type BrowserOnlyLocalSelection,
  type BrowserPdfInput,
  type BrowserPdfResult,
  type BrowserPressInput,
  type BrowserScreenshotInput,
  type BrowserScreenshotResult,
  type BrowserSequenceInput,
  type BrowserSequenceResult,
  type BrowserSnapshotInput,
  type BrowserSnapshotResult,
  type BrowserStatusInput,
  type BrowserStatusResult,
  type BrowserStateUpdate,
  type BrowserOperation,
  type BrowserOperationTiming,
  type BrowserTab,
  type BrowserTraceInput,
  type BrowserTraceStartResult,
  type BrowserTraceStopResult,
  type BrowserTabActionInput,
  type BrowserDialogInput,
  type BrowserDialogResult,
  type BrowserViewportInput,
  type BrowserViewportResult,
  type BrowserTabResult,
  type BrowserTabsInput,
  type BrowserTabsResult,
  type BrowserVideoStartInput,
  type BrowserVideoStartResult,
  type BrowserVideoStopInput,
  type BrowserVideoStopResult,
  type BrowserWaitInput,
  type OperationContext,
} from "@vs-code-gpt/shared";
import { isBrowserAdvancedDriver } from "../drivers/browser-advanced-driver.js";
import type { BrowserOperationTelemetry } from "../infrastructure/browser-operation-telemetry.js";
import {
  BrowserConfirmationRegistry,
  type BrowserConfirmationBinding,
} from "../domain/confirmation-registry.js";
import {
  resolveBrowserOperationMode,
  type BrowserOperationMode,
} from "../policies/browser-operation-mode.js";
import {
  assertBrowserOperationAllowed,
  type BrowserAdvancedOperation,
} from "../policies/browser-operation-policy.js";
import {
  unavailableAdvancedReadiness,
  type BrowserAdvancedCapabilityAvailability,
  type BrowserWorkerReadiness,
} from "./browser-readiness.js";
import type { BrowserWorkerConfig } from "../config/browser-worker-config.js";
import type {
  BrowserDriver,
  BrowserDriverFactory,
  BrowserDriverResponse,
  BrowserDriverTab,
} from "../drivers/browser-driver.js";
import { BrowserDiagnosticService } from "./browser-diagnostic-service.js";
import { BrowserTabBindingService } from "./browser-tab-binding-service.js";
import { BrowserTabSelectionService } from "./browser-tab-selection-service.js";
import { BrowserSessionStateService } from "./browser-session-state-service.js";
import { BrowserNavigationStateService } from "./browser-navigation-state-service.js";
import { BrowserInteractionContextService } from "./browser-interaction-context-service.js";
import { BrowserPageReadService } from "./browser-page-read-service.js";
import {
  BrowserExtractionCompletenessService,
  type BrowserCompletedExtraction,
} from "./browser-extraction-completeness-service.js";
import { BrowserPersistentTabService } from "./browser-persistent-tab-service.js";
import { BrowserConnectionBootstrapService } from "./browser-connection-bootstrap-service.js";
import { BrowserFrameOperationService } from "./browser-frame-operation-service.js";
import { BrowserLegacyAutomationService } from "./browser-legacy-automation-service.js";
import { BrowserFileTransferService } from "./browser-file-transfer-service.js";
import {
  applyBrowserSessionRouting,
  createBrowserSession,
  toPublicBrowserTab,
  touchBrowserSession,
  type BrowserSession,
  type UnifiedBrowserTab,
  remoteTabIdFor,
} from "../domain/browser-session-model.js";
import { NavigationCache, type NavigationCacheLookup } from "../domain/navigation-cache.js";
import {
  DirectPlaywrightDriver,
  isDirectPlaywrightDriver,
  type BrowserOnlyJpeg,
} from "../drivers/direct/direct-playwright-driver.js";
import {
  BrowserSessionRegistry,
  type BrowserNavigationTransition,
  type BrowserTabBinding,
} from "../domain/session-registry.js";
import { TabRegistry } from "../domain/tab-registry.js";
import {
  normalizeBrowserUrl as normalizeUrl,
  selectExactTabReuse,
  selectRecyclableTab,
} from "../domain/browser-tab-reuse.js";
import {
  BrowserTaskRegistry,
  hashOwnerScope,
  type BrowserTask,
  type BrowserTaskLease,
} from "../domain/browser-task-registry.js";
import type { BrowserLiveFrame } from "./browser-live-frame-mailbox.js";
import type { BrowserUserControlHandle } from "./browser-user-control.js";
import {
  BrowserSitePolicyRegistry,
  isAuthorizedSiteSemanticActionAllowed,
  type AuthorizedSitePolicy,
  type AuthorizedSiteSemanticActionDescriptor,
} from "../domain/authorized-site-policy.js";
import {
  BrowserSiteGrantRegistry,
  type BrowserSiteGrant,
} from "../domain/browser-site-grant-registry.js";
import {
  BrowserSiteAuthenticationService,
  type BrowserSiteAuthenticationOutcome,
} from "./browser-site-authentication-service.js";
import { FileCredentialBroker } from "./file-credential-broker.js";
import {
  WindowsCredentialBrokerClient,
  type BrowserCredentialBroker,
} from "./windows-credential-broker-client.js";


const PAGE_STABILIZATION_MAX_MS = 2_000;

interface BrowserEngineSelection {
  reason: string;
  policyReason: string;
}

export type BrowserOnlyPassiveTabBinding = Readonly<{ ownerScope: string; sessionId: string; taskId: string }>;
const BROWSER_ONLY_OPAQUE_REF = /^[A-Za-z0-9_-]{1,128}(?![\s\S])/u;
const BROWSER_ONLY_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const BROWSER_ONLY_FRAME_MAX_GRANT_MS = 30_000; // Owner consent authority's outer bound.
const BROWSER_ONLY_FRAME_MAX_UNEXPIRED_GRANTS = 128;

function copyBrowserOnlyPassiveTabBinding(
  binding: BrowserOnlyPassiveTabBinding | undefined,
): BrowserOnlyPassiveTabBinding | undefined {
  if (!binding) return undefined;
  const { ownerScope, sessionId, taskId } = binding;
  if (typeof ownerScope !== "string" || ownerScope === "legacy-local" || ownerScope.length > 256 ||
      !/^[A-Za-z0-9:_-]+(?![\s\S])/u.test(ownerScope) ||
      typeof sessionId !== "string" || sessionId.length !== 36 || !BROWSER_ONLY_SESSION_ID.test(sessionId) ||
      typeof taskId !== "string" || taskId.length !== 41 || !taskId.startsWith("task-") ||
      !BROWSER_ONLY_SESSION_ID.test(taskId.slice(5))) return undefined;
  return Object.freeze({ ownerScope, sessionId, taskId });
}

export type BrowserOnlyFrameBinding = BrowserOnlyPassiveTabBinding & Readonly<{
  purpose: "view-frame";
  grantId: string;
  viewerSessionRef: string;
  slotId: "auxiliary";
  slotRevision: number;
  runtimeId: string;
  browserEpoch: string;
  connectionGeneration: number;
  attemptId: string;
  tabId: string;
  expiresAtMs: number;
}>;

export type BrowserOnlyFrameGrant = Readonly<{
  binding: BrowserOnlyFrameBinding;
  revoked: AbortSignal;
  // Trusted, in-process observer. Unknown phases do not carry view authority.
  observe(): Readonly<{ phase: "view-only-safe"; binding: BrowserOnlyFrameBinding }> | null;
}>;

// The caller must consume synchronously. An async callback is not an emitter.
export type BrowserOnlyFrameEmit = (jpeg: BrowserOnlyJpeg) => true;
export type BrowserOnlyFrameDelivery = (emit: BrowserOnlyFrameEmit) => boolean;

function browserOnlyFrameKey(binding: BrowserOnlyFrameBinding): string | null {
  if (!copyBrowserOnlyPassiveTabBinding(binding) || binding.purpose !== "view-frame" ||
      binding.slotId !== "auxiliary" || typeof binding.grantId !== "string" || binding.grantId.length !== 36 ||
      !BROWSER_ONLY_SESSION_ID.test(binding.grantId) || typeof binding.viewerSessionRef !== "string" ||
      !BROWSER_ONLY_OPAQUE_REF.test(binding.viewerSessionRef) ||
      typeof binding.runtimeId !== "string" ||
      !/^rt_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u.test(binding.runtimeId) ||
      typeof binding.browserEpoch !== "string" || binding.browserEpoch.length !== 36 ||
      !BROWSER_ONLY_SESSION_ID.test(binding.browserEpoch) || typeof binding.attemptId !== "string" ||
      !binding.attemptId.startsWith("bca_") || binding.attemptId.length !== 40 ||
      !BROWSER_ONLY_SESSION_ID.test(binding.attemptId.slice(4)) ||
      typeof binding.tabId !== "string" || !BROWSER_ONLY_OPAQUE_REF.test(binding.tabId) ||
      !Number.isSafeInteger(binding.slotRevision) || binding.slotRevision <= 0 ||
      !Number.isSafeInteger(binding.connectionGeneration) || binding.connectionGeneration <= 0 ||
      !Number.isSafeInteger(binding.expiresAtMs) || binding.expiresAtMs <= 0) return null;
  return JSON.stringify([binding.ownerScope, binding.sessionId, binding.taskId, binding.tabId,
    binding.grantId, binding.viewerSessionRef, binding.slotRevision, binding.runtimeId, binding.browserEpoch,
    binding.connectionGeneration, binding.attemptId, binding.expiresAtMs]);
}

/** Trusted local B-only provider. A new native membership must have a new
 * terminal signal, never revive one that the browser retired. The tab
 * selection is independently supplied by the owning composition. */
export type BrowserOnlyNativeGroup = Readonly<{
  ended: AbortSignal;
  member(remoteTabId: string): AbortSignal | null;
  viewTabId?: string;
  memberLifecycleVersion?: 2;
}>;

export interface BrowserRuntimeDependencies {
  credentialBroker?: BrowserCredentialBroker;
  telemetry?: BrowserOperationTelemetry;
  // Internal VM2 composition only. No config/env/HTTP-input mapping.
  browserOnlyPassiveTabs?: BrowserOnlyPassiveTabBinding;
  browserOnlyNativeGroup?: BrowserOnlyNativeGroup;
  // Only a branded witness from this exact, already-started Direct driver.
  browserOnlyQualification?: Vm2SnapChromiumQualification;
}

const allocatedBrowserOnlyLaunches = new WeakSet<Vm2SnapChromiumQualification>();

export class BrowserRuntime implements BrowserExecutor {
  private state: "disconnected" | "connecting" | "connected" = "disconnected";
  private disconnectedReady = true;
  private readonly bindings = new Map<string, BrowserTabBinding>();
  private readonly sessions = new Map<string, BrowserSession>();
  private readonly unifiedTabs = new Map<string, UnifiedBrowserTab>();
  private readonly interactionContext: BrowserInteractionContextService;
  private readonly pageRead: BrowserPageReadService;
  private readonly persistentTabs: BrowserPersistentTabService;
  private readonly connectionBootstrap: BrowserConnectionBootstrapService;
  private readonly frameOperations: BrowserFrameOperationService;
  private readonly legacyAutomation: BrowserLegacyAutomationService;
  private readonly confirmations = new BrowserConfirmationRegistry();
  private readonly authenticatedSiteKeys = new Set<string>();
  private readonly tabBindings: BrowserTabBindingService;
  private readonly sessionState: BrowserSessionStateService;
  private readonly navigationState: BrowserNavigationStateService;
  private readonly tabSelection: BrowserTabSelectionService;
  private readonly advancedDiagnostics: BrowserDiagnosticService;
  private readonly fileTransfers: BrowserFileTransferService;
  private readonly taskRegistry: BrowserTaskRegistry;
  private readonly sitePolicies: BrowserSitePolicyRegistry;
  private readonly siteGrants = new BrowserSiteGrantRegistry();
  private readonly siteAuthentication: BrowserSiteAuthenticationService;
  private connectionTaskId: string | undefined;
  private lifecycleTail: Promise<void> = Promise.resolve();
  private readonly activeTraceTasks = new Set<string>();
  private readonly activeVideoTasks = new Set<string>();
  private readonly credentialActiveTabs = new Set<string>();
  #browserOnlySelection: AbortController | undefined;
  #browserOnlyReadSelection: (() => BrowserOnlyLocalSelection | null) | undefined;
  #browserOnlySelectionRevision = 0;
  #browserOnlyOpening = false;
  #browserOnlyQualification: Vm2SnapChromiumQualification | undefined;
  readonly #browserOnlyOpenedTabs = new Set<string>();
  readonly #browserOnlyMemberSelections = new Map<string, Readonly<{
    retire: AbortController; current(): BrowserOnlyLocalSelection | null;
  }>>();
  #browserOnlyFrameGrant: { retired: AbortController; busy: boolean } | undefined;
  readonly #browserOnlyFrameClaims = new Map<string, number>();
  #browserOnlyFrameClock = 0;
  private taskReaperTimer: ReturnType<typeof setInterval> | undefined;
  private contextIdleTimer: ReturnType<typeof setTimeout> | undefined;
  private connectPromise: Promise<void> | undefined;
  private recoveryInProgress = false;
  private recoveryRequired = false;
  private readonly recoveryMetrics: BrowserContextRecoveryMetrics = {
    zeroPageDetections: 0,
    contextRecoveriesAttempted: 0,
    contextRecoveriesSucceeded: 0,
    contextRecoveriesFailed: 0,
    pagesRecreated: 0,
    contextsRestarted: 0,
    staleBindingsRemoved: 0,
    staleReferencesRemoved: 0,
    recoveryContentionCount: 0,
    recoveryDurationMs: 0,
  };
  private shutdownRequested = false;

  private constructor(
    private readonly config: BrowserWorkerConfig,
    private readonly telemetry: BrowserOperationTelemetry | undefined,
    private readonly tabsRegistry: TabRegistry,
    sessionRegistry: BrowserSessionRegistry,
    private readonly navigationCache: NavigationCache,
    private readonly driver: BrowserDriver,
    private session: BrowserSession,
    persistedSessions: readonly BrowserSession[],
    persistedTabs: readonly UnifiedBrowserTab[],
    persistedTasks: readonly BrowserTask[],
    credentialBroker: BrowserCredentialBroker,
    private readonly browserOnlyPassiveTabs: BrowserOnlyPassiveTabBinding | undefined,
    private readonly browserOnlyNativeGroup: BrowserOnlyNativeGroup | undefined,
  ) {
    this.taskRegistry = new BrowserTaskRegistry(
      persistedTasks,
      config.taskIdleTtlMs ?? 10 * 60 * 1000,
    );
    this.sitePolicies = new BrowserSitePolicyRegistry(config.privateSitePolicies ?? [], config.ownerInputOrigin);
    this.siteAuthentication = new BrowserSiteAuthenticationService(
      driver,
      credentialBroker,
      {
        loginTimeoutMs: config.loginTimeoutMs ?? 30_000,
        invalidCredentialBackoffMs: config.loginInvalidBackoffMs ?? 5 * 60 * 1000,
      },
    );
    this.tabBindings = new BrowserTabBindingService({
      driverKind: driver.kind,
      tabsRegistry,
      bindings: this.bindings,
      unifiedTabs: this.unifiedTabs,
      getSession: () => this.session,
      setSession: (session) => {
        this.session = session;
      },
      normalizeUrl,
    });
    this.interactionContext = new BrowserInteractionContextService();
    this.sessionState = new BrowserSessionStateService({
      tabsRegistry,
      sessionStore: sessionRegistry,
      sessions: this.sessions,
      unifiedTabs: this.unifiedTabs,
      bindings: this.bindings,
      taskRegistry: this.taskRegistry,
      getSession: () => this.session,
      setSession: (session) => {
        this.session = session;
      },
      isActiveBinding: (binding) => this.tabBindings.isActive(binding),
      discardReferences: (tabId) => this.interactionContext.discardReferences(tabId),
      clearReferences: () => this.interactionContext.clearReferences(),
      clearConfirmations: () => this.confirmations.clear(),
    });
    this.navigationState = new BrowserNavigationStateService({
      navigationTimeoutMs: config.navigationTimeoutMs,
      tabsRegistry,
      bindings: this.bindings,
      tabBindings: this.tabBindings,
      normalizeUrl,
    });
    this.pageRead = new BrowserPageReadService({
      driver,
      interactionContext: this.interactionContext,
      updateSelectedTab: (tabId, response, fallbackUrl) =>
        this.updateSelectedTab(tabId, response, fallbackUrl),
      actionTimeoutMs: config.actionTimeoutMs,
    });
    this.frameOperations = new BrowserFrameOperationService({
      driver: driver as DirectPlaywrightDriver,
    });
    this.legacyAutomation = new BrowserLegacyAutomationService({
      driver: driver as DirectPlaywrightDriver,
    });
    this.tabSelection = new BrowserTabSelectionService({
      driver,
      tabsRegistry,
      bindings: this.bindings,
      tabBindings: this.tabBindings,
      ensureConnection: () => this.ensureConnection(),
      checkpoint: () => this.checkpoint(),
      discardOrphan: (tabId) => this.sessionState.discardTaskTab(tabId),
    });
    this.persistentTabs = new BrowserPersistentTabService({
      driver,
      tabsRegistry,
      bindings: this.bindings,
      tabBindings: this.tabBindings,
      tabSelection: this.tabSelection,
      ...(config.primaryPrivateSiteUrl
        ? {
            primaryPrivateSite: {
              url: config.primaryPrivateSiteUrl.href,
              siteId: config.primaryPrivateSiteId ?? "private-site",
            },
          }
        : {}),
      normalizeUrl,
      resolveRestoreTarget: (tab, targetUrl) =>
        this.resolvePersistentRestoreTarget(tab, targetUrl),
    });
    this.connectionBootstrap = new BrowserConnectionBootstrapService({
      driver,
      adoptExistingTabs: false,
      defaultTaskId: () => this.requireConnectionTaskId(),
      tabsRegistry,
      tabBindings: this.tabBindings,
      tabSelection: this.tabSelection,
      persistentTabs: this.persistentTabs,
    });
    this.advancedDiagnostics = new BrowserDiagnosticService(driver);
    this.fileTransfers = new BrowserFileTransferService(
      config.privateDirectory,
      driver as DirectPlaywrightDriver,
    );
    this.sessionState.hydrate(persistedSessions, persistedTabs);
    this.startTaskReaper();
  }

  static async create(
    config: BrowserWorkerConfig,
    driverFactory?: BrowserDriverFactory,
    dependencies: BrowserRuntimeDependencies = {},
  ): Promise<BrowserRuntime> {
    let passiveTabs = copyBrowserOnlyPassiveTabBinding(dependencies.browserOnlyPassiveTabs);
    const nativeGroup = dependencies.browserOnlyNativeGroup;
    const qualification = dependencies.browserOnlyQualification;
    const supervised = qualification !== undefined;
    if (supervised && (dependencies.browserOnlyPassiveTabs !== undefined ||
        !isLiveVm2SnapChromiumQualification(qualification) || qualification.slotId !== "auxiliary" ||
        !nativeGroup || nativeGroup.ended.aborted || nativeGroup.viewTabId !== undefined ||
        config.host !== "127.0.0.1" || config.headless !== true || config.mode !== "interactive" ||
        config.profileMode !== "persistent" || config.credentialsPath || config.credentialBrokerPath)) {
      throw new Error("Qualified dedicated browser scope unavailable");
    }
    const group = nativeGroup && Object.freeze({ ended: nativeGroup.ended, member: nativeGroup.member.bind(nativeGroup),
      ...(nativeGroup.viewTabId === undefined ? {} : { viewTabId: nativeGroup.viewTabId }) });
    const sessionRegistry = new BrowserSessionRegistry(config.runtimeDirectory);
    const [persisted, navigationCache] = await Promise.all([
      supervised ? Promise.resolve({ sessions: [], tabs: [], tasks: [], bindings: [] }) : sessionRegistry.load(),
      NavigationCache.load(config.runtimeDirectory, {
        maxEntries: config.navigationCacheMaxEntries ?? 100,
        retentionMs: config.navigationCacheRetentionMs ?? 30 * 24 * 60 * 60 * 1000,
      }),
    ]);

    let driver: BrowserDriver;
    let decision: BrowserEngineSelection;
    const mode: BrowserOperationMode = config.mode;

    if (driverFactory) {
      driver = driverFactory(config);
      decision = {
        reason: "injected-driver",
        policyReason: "test-or-embedded-driver-injection",
      };
    } else {
      driver = new DirectPlaywrightDriver(config);
      decision = {
        reason: "direct-engine-default",
        policyReason: "direct-engine-default",
      };
    }

    const session = selectRuntimeSession(
      persisted.sessions,
      driver.kind,
      mode,
      decision,
      config,
    );
    let initialTasks = persisted.tasks;
    if (qualification) {
      if (!isDirectPlaywrightDriver(driver) || driver.readVm2SnapQualification() !== qualification ||
          !nativeGroup || nativeGroup.ended.aborted || !qualification.isCurrent() ||
          allocatedBrowserOnlyLaunches.has(qualification)) {
        throw new Error("Qualified browser changed before task allocation");
      }
      // Retire the allocation capability even if subsequent registry setup
      // fails. A new attempt must prove a new local Chromium process.
      allocatedBrowserOnlyLaunches.add(qualification);
      const tasks = new BrowserTaskRegistry([], config.taskIdleTtlMs ?? 10 * 60 * 1000);
      const task = tasks.create({ ownerScope: qualification.ownerScope, signal: qualification.ended });
      passiveTabs = copyBrowserOnlyPassiveTabBinding({
        ownerScope: qualification.ownerScope, sessionId: session.sessionId, taskId: task.taskId,
      });
      if (!passiveTabs) throw new Error("Invalid local task binding");
      initialTasks = tasks.snapshot();
    }
    const activeTabs = persisted.tabs
      .filter(
        (tab) => tab.sessionId === session.sessionId && tab.driver === driver.kind,
      )
      .map(toPublicBrowserTab);
    const credentialBroker = dependencies.credentialBroker ??
      (config.credentialsPath
        ? new FileCredentialBroker(config.credentialsPath)
        : new WindowsCredentialBrokerClient({
            ...(config.credentialBrokerPath === undefined
              ? {}
              : { executablePath: config.credentialBrokerPath }),
            privateDirectory: config.privateDirectory,
            timeoutMs: config.credentialBrokerTimeoutMs ?? 10_000,
          }));
    const runtime = new BrowserRuntime(
      config,
      dependencies.telemetry,
      new TabRegistry(activeTabs),
      sessionRegistry,
      navigationCache,
      driver,
      session,
      persisted.sessions,
      persisted.tabs,
      initialTasks,
      credentialBroker,
      passiveTabs,
      group,
    );
    for (const binding of persisted.bindings) {
      runtime.bindings.set(binding.tabId, binding);
    }
    if (qualification && passiveTabs) {
      try {
        runtime.#browserOnlyQualification = qualification;
        // The Direct driver already holds the exact qualified Context. Reuse
        // normal connection bookkeeping with auto-adoption disabled.
        await runtime.ensureConnection(passiveTabs.taskId);
        if (!runtime.readBrowserOnlyPreparedScope()) throw new Error("Local task binding retired at startup");
      } catch (error) {
        await runtime.shutdown();
        throw error;
      }
    }
    return runtime;
  }

  /** Same runtime, exact already-registered disposable task. This is private
   * child bootstrap metadata, not admission to any site or image. */
  readBrowserOnlyPreparedScope(): BrowserOnlyPassiveTabBinding | null {
    const proof = this.#browserOnlyQualification;
    const scope = this.browserOnlyPassiveTabs;
    if (!isLiveVm2SnapChromiumQualification(proof) || !scope || this.shutdownRequested ||
        !isDirectPlaywrightDriver(this.driver) || this.driver.readVm2SnapQualification() !== proof ||
        this.browserOnlyNativeGroup?.ended.aborted !== false || this.session.sessionId !== scope.sessionId ||
        scope.ownerScope !== proof.ownerScope) return null;
    const exists = this.taskRegistry.accessibleTasks({ ownerScope: scope.ownerScope, signal: proof.ended })
      .some(task => task.taskId === scope.taskId && task.state === "active" && Date.parse(task.expiresAt) > Date.now());
    return exists && proof.isCurrent() ? scope : null;
  }

  isReady(): boolean {
    return (
      this.state === "connected" &&
      this.driver.isConnected() &&
      this.driverHasUsablePage()
    );
  }

  async readiness(): Promise<BrowserWorkerReadiness> {
    const connected = this.isReady();
    const idle = !this.shutdownRequested && this.state === "disconnected" && this.disconnectedReady;
    const ready = connected || idle;
    const profile = resolveBrowserOperationMode(this.session.mode);
    const advancedDriver = isBrowserAdvancedDriver(this.driver)
      ? this.driver
      : undefined;
    const advanced = advancedDriver?.getAdvancedReadiness
      ? await advancedDriver.getAdvancedReadiness().catch(() =>
          unavailableAdvancedReadiness(),
        )
      : unavailableAdvancedReadiness();
    const modeAllowsAdvanced = profile.allowAdvancedOperations;
    const advancedEnabled = connected && modeAllowsAdvanced && advancedDriver !== undefined;
    const capabilities: BrowserAdvancedCapabilityAvailability = {
      console: advancedEnabled,
      network: advancedEnabled,
      trace: advancedEnabled,
      video: advancedEnabled && advanced.ffmpegAvailable,
      pdf: advancedEnabled,
      diagnostics: advancedEnabled,
    };
    const advancedCapabilitiesAvailable =
      capabilities.console &&
      capabilities.network &&
      capabilities.trace &&
      capabilities.pdf &&
      capabilities.diagnostics;
    const degraded = !connected && (
      this.state === "connected" && this.driver.isConnected()
    );
    return {
      status: connected ? "ready" : idle ? "idle" : degraded ? "degraded" : "disconnected",
      ready,
      connected,
      mode: this.session.mode,
      driver: this.driver.kind,
      advancedCapabilitiesAvailable,
      capabilities,
      ffmpegAvailable: advanced.ffmpegAvailable,
      activeTraces: advanced.activeTraces,
      activeVideos: advanced.activeVideos,
      artifactStorageBytes: advanced.artifactStorageBytes,
      artifactCount: advanced.artifactCount,
    };
  }

  async status(_input: BrowserStatusInput): Promise<BrowserStatusResult> {
    if (this.state === "connected" && !this.driver.isConnected()) {
      this.recoveryRequired = true;
      this.disconnectedReady = false;
      this.state = "disconnected";
      this.sessionState.transition("disconnected");
    }
    const engineStatus = isDirectPlaywrightDriver(this.driver)
      ? this.driver.engineStatus()
      : undefined;
    return {
      state: this.state,
      ready: this.isReady(),
      browser: "chrome",
      profile: isDirectPlaywrightDriver(this.driver)
        ? "dedicated-persistent"
        : this.config.profileMode === "persistent"
          ? "dedicated-persistent"
          : "default",
      autoLaunch: true,
      tabGroup: "MCP",
      edgeFallback: "technical-necessity-only",
      tabCount: this.tabsRegistry.list().length,
      taskCount: this.taskRegistry.snapshot().filter((task) =>
        task.state === "active" || task.state === "suspended",
      ).length,
      recovery: { ...this.recoveryMetrics },
      ...(engineStatus
        ? {
            engine: engineStatus.engine,
            engineVersion: engineStatus.engineVersion,
            protocolVersion: engineStatus.protocolVersion,
            playwrightVersion: engineStatus.playwrightVersion,
            browserChannel: engineStatus.browserChannel,
            chromiumRevision: engineStatus.chromiumRevision,
            capabilities: {
              semanticSnapshots: true,
              incrementalSnapshots: engineStatus.incrementalSnapshots,
              actionState: true,
              perTabConcurrency: true,
              zeroPageRecovery: true,
              taskLifecycle: true,
            },
          }
        : {}),
    };
  }

  async connect(
    _input: BrowserConnectInput,
    context: OperationContext = {},
  ): Promise<BrowserConnectResult> {
    const task = this.taskRegistry.resolveForOpen(undefined, context);
    return this.withTaskLease(task.taskId, context, async () => {
      this.cancelContextIdleShutdown();
      await this.ensureConnection(task.taskId);
      await this.checkpoint();
      return this.status({});
    });
  }

  async selectTab(
    input: BrowserTabActionInput,
    _context: OperationContext = {},
  ): Promise<BrowserTabResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    await this.selectBrowserTab(tab);
    await this.checkpoint();
    return { tab: this.tabsRegistry.assertMcpOwned(tab.tabId) };
  }

  async dialog(
    input: BrowserDialogInput,
    _context: OperationContext = {},
  ): Promise<BrowserDialogResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    if (!this.driver.dialog) {
      throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Browser driver does not support JavaScript dialogs.");
    }
    await this.selectBrowserTab(tab);
    const result = await this.driver.dialog(input);
    await this.checkpoint();
    return result;
  }

  async viewport(
    input: BrowserViewportInput,
    _context: OperationContext = {},
  ): Promise<BrowserViewportResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    if (input.preset === "window") {
      throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Real window resize is available in personal Chrome mode.");
    }
    if (!this.driver.viewport) {
      throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Browser driver does not support viewport emulation.");
    }
    await this.selectBrowserTab(tab);
    const result = await this.driver.viewport(input);
    await this.checkpoint();
    return result;
  }

  /** Local composition only: do not produce a reader for any other bound
   * owner, persistent browser session or task. The read still revalidates it. */
  createBrowserOnlyPassiveTabReader(
    expected: BrowserOnlyPassiveTabBinding,
    requiredNativeGroupLifetime?: AbortSignal,
  ): ((signal: AbortSignal) => readonly string[] | null) | null {
    const binding = this.browserOnlyPassiveTabs;
    const canonical = copyBrowserOnlyPassiveTabBinding(expected);
    if (!binding || !canonical || this.shutdownRequested || this.session.sessionId !== binding.sessionId ||
        this.session.mode !== "interactive" || this.config.profileMode !== "persistent" ||
        canonical.ownerScope !== binding.ownerScope || canonical.sessionId !== binding.sessionId ||
        canonical.taskId !== binding.taskId || (requiredNativeGroupLifetime !== undefined &&
          (this.browserOnlyNativeGroup?.ended !== requiredNativeGroupLifetime || requiredNativeGroupLifetime.aborted))) return null;
    return signal => this.readPassiveBrowserOnlyTabRefs({ ownerScope: binding.ownerScope, signal });
  }

  /** Private B port. The local renderer opens only under the passed site
   * policy and can hold no general URL authority. Register the exact newly
   * created instance, never focus, navigator title or existing tab affinity. */
  async openBrowserOnlyConfiguredSite(
    input: BrowserOnlyOpenCommand, signal: AbortSignal,
    open: (policy: AuthorizedSitePolicy, signal: AbortSignal, stillAuthorized: () => boolean) =>
      Promise<Readonly<{ remote: BrowserDriverTab; close(): Promise<void>; confirmRetirement?(): Promise<boolean>;
        confirmMemberRetirement?(remaining: 0 | 1): Promise<boolean> }> | null>,
  ): Promise<Readonly<{ result: BrowserTabResult; selection: BrowserOnlyLocalSelection;
    confirmRetirement?(): Promise<boolean>;
    confirmMemberRetirement?(remaining: 0 | 1): Promise<boolean> }> | null> {
    const started = Date.now();
    const claim = parseBrowserOnlySiteOpen(input, started);
    const scope = this.browserOnlyPassiveTabs;
    const group = this.browserOnlyNativeGroup;
    const driver = this.driver;
    const members = group?.memberLifecycleVersion === 2;
    if (!claim || !scope || !group || group.viewTabId || this.#browserOnlyOpenedTabs.size >= (members ? 2 : 1) ||
        this.#browserOnlyOpening ||
        claim.ownerUserId !== scope.ownerScope || claim.sessionId !== scope.sessionId || claim.taskId !== scope.taskId ||
        this.config.host !== "127.0.0.1" || this.config.headless !== true ||
        !isDirectPlaywrightDriver(driver) || this.credentialActiveTabs.size) return null;
    const reader = this.createBrowserOnlyPassiveTabReader(scope);
    if (!reader) return null;
    const lifetime = AbortSignal.any([signal, group.ended]);
    const context = { ownerScope: scope.ownerScope, signal: lifetime };
    const live = () => {
      const now = Date.now();
      return !lifetime.aborted && now >= started && now < claim.expiresAtMs &&
        !this.shutdownRequested && this.credentialActiveTabs.size === 0 && reader(lifetime) !== null;
    };
    if (!live()) return null;
    let policy: AuthorizedSitePolicy;
    let approvedOrigin: string | undefined;
    try {
      policy = this.sitePolicies.require(claim.siteId);
      const entry = new URL(policy.entryUrl);
      if (policy.loginStrategy !== "none" || !policy.requestPolicy || entry.protocol !== "https:" ||
          this.sitePolicies.classify(policy.entryUrl).policy !== policy) return null;
      if (claim.originSha256 !== undefined) {
        // Runtime accepts a deployment-selected site only when its local
        // network authority matches the exact origin reviewed by the owner.
        // Never derive the navigation target from the witness.
        if (policy.allowedOrigins.length !== 1 || policy.allowedOrigins[0] !== entry.origin ||
            createHash("sha256").update(entry.origin, "utf8").digest("hex") !== claim.originSha256) return null;
        approvedOrigin = entry.origin;
      }
    } catch { return null; }

    const stillAuthorized = () => {
      try {
        return live() && this.sitePolicies.classify(policy.entryUrl).policy === policy &&
          (approvedOrigin === undefined ||
           (policy.allowedOrigins.length === 1 && policy.allowedOrigins[0] === approvedOrigin &&
             new URL(policy.entryUrl).origin === approvedOrigin));
      } catch { return false; }
    };
    this.#browserOnlyOpening = true;
    try {
      return await this.withTaskLease(scope.taskId, context, async () => {
        if (!stillAuthorized()) return null;
        const created = await open(policy, lifetime, stillAuthorized);
        if (!created) return null;
        const remote = created.remote;
        const reservedRemoteId = remote.id ? remoteTabIdFor("direct", remote) : undefined;
        let tabId: string | undefined;
        let cleanup: Promise<void> | undefined;
        let newPage = false;
        const retire = (proof?: true | 0 | 1) => cleanup ??= (async () => {
          try {
            if (tabId) this.#browserOnlyOpenedTabs.delete(tabId);
            if (tabId) {
              const registered = this.tabsRegistry.assertMcpOwned(tabId);
              const ownerTask = this.taskRegistry.snapshot().find(task => task.taskId === scope.taskId);
              const attachedTask = this.taskRegistry.taskIdForTab(tabId);
              const bound = this.bindings.get(tabId);
              if (!newPage || !reservedRemoteId || registered.lifecycle !== "task-scoped" ||
                  !registered.protected || !registered.sticky || registered.taskId !== scope.taskId ||
                  registered.purpose !== claim.siteId || ownerTask?.ownerScopeHash !== hashOwnerScope(scope.ownerScope) ||
                  (attachedTask !== undefined && attachedTask !== scope.taskId) ||
                  (promoted && (!bound || attachedTask !== scope.taskId || !ownerTask?.tabIds.includes(tabId))) ||
                  (bound && (bound.tabId !== tabId || bound.driver !== "direct" ||
                    bound.remoteTabId !== reservedRemoteId || bound.sessionId !== scope.sessionId))) {
                throw new AppError("TAB_NOT_OWNED", "The dedicated site tab no longer matches its reservation.");
              }
              // This is internal revocation of this operation's own protected
              // tab, not the public close path (which must refuse it).
              this.tabsRegistry.discard(tabId);
              this.bindings.delete(tabId);
              this.unifiedTabs.delete(tabId);
              this.taskRegistry.detachTab(tabId);
              this.interactionContext.discardReferences(tabId);
            }
          } catch (error) {
            this.telemetry?.record({ event: "browser_only_site_retirement", status: "error",
              reason: "LOCAL_RETIREMENT_FAILED", failureLayer: "browser_context" });
            throw error;
          } finally {
            try {
              if (proof !== undefined) {
                const proved = proof === true ? await created.confirmRetirement?.() :
                  await created.confirmMemberRetirement?.(proof);
                if (!newPage || proved !== true) throw new Error("Dedicated Page retirement was not observed");
              } else if (newPage) await created.close();
            } catch (error) {
              this.telemetry?.record({ event: "browser_only_site_retirement", status: "error",
                reason: "NATIVE_CLOSE_FAILED", failureLayer: "browser_context" });
              throw error;
            } finally { if (tabId && !this.shutdownRequested) await this.checkpoint(); }
          }
        })();
        let promoted = false;
        try {
          if (!reservedRemoteId) return null;
          const remoteId = reservedRemoteId;
          if ([...this.bindings.values()].some(candidate => candidate.remoteTabId === remoteId)) return null;
          newPage = true;
          const membership = this.readBrowserOnlyGroupMember(remoteId);
          if (!stillAuthorized() || remote.crashed || !membership || this.sitePolicies.classify(remote.url).policy !== policy ||
              (approvedOrigin !== undefined && new URL(remote.url).origin !== approvedOrigin) ||
              (members ? !driver.isVm2NativeOpenedRemoteCurrent(remoteId) :
                !driver.createBrowserOnlyJpegReader(remoteId, lifetime)?.isCurrent())) return null;
          const tab = this.tabsRegistry.registerMcp({
            taskId: scope.taskId, lifecycle: "task-scoped", purpose: claim.siteId, reusable: false,
            protected: true, sticky: true, url: remote.url, requestedUrl: policy.entryUrl, title: remote.title,
            lockedUrl: remote.url,
          });
          tabId = tab.tabId;
          this.taskRegistry.attachTab(scope.taskId, tabId, context);
          this.tabBindings.bind(tabId, remote);
          this.#browserOnlyOpenedTabs.add(tabId);
          const projection = this.createBrowserOnlyLocalSelection(lifetime, members ? tabId : undefined);
          if (!projection) return null;
          const selection = projection.current();
          if (!selection || selection.tabId !== tabId || !live()) return null;
          await this.checkpoint();
          if (!stillAuthorized() || projection.current() !== selection) return null;
          selection.ended.addEventListener("abort", () => { void retire().catch(() => {}); }, { once: true });
          promoted = true;
          return Object.freeze({ result: { tab }, selection,
            ...(created.confirmRetirement === undefined ? {} : { async confirmRetirement() {
              if (cleanup || !promoted || projection.current() !== selection) return false;
              await retire(true);
              return true;
            } }),
            ...(members && created.confirmMemberRetirement ? { async confirmMemberRetirement(remaining: 0 | 1) {
              if (cleanup || !promoted || projection.current() !== selection) return false;
              await retire(remaining);
              return true;
            } } : {}),
          });
        } finally {
          if (!promoted) await retire().catch(() => {});
        }
      });
    } catch { return null; }
    finally { this.#browserOnlyOpening = false; }
  }

  /** Inert B producer: derive the one already-owned Page from local state.
   * No frame capture, HTTP input, tab selection, browser launch or recovery. */
  createBrowserOnlyLocalSelection(upstream: AbortSignal, memberTabId?: string) {
    const binding = this.browserOnlyPassiveTabs;
    if (!binding || (memberTabId === undefined ? !!this.#browserOnlySelection :
        this.#browserOnlyMemberSelections.has(memberTabId)) || upstream.aborted || this.config.host !== "127.0.0.1" ||
        this.config.headless !== true || !isDirectPlaywrightDriver(this.driver) || this.credentialActiveTabs.size) return null;
    const passive = this.createBrowserOnlyPassiveTabReader(binding);
    const refs = passive?.(upstream);
    const group = this.browserOnlyNativeGroup;
    const driver = this.driver;
    const tabId = memberTabId !== undefined
      ? (group?.memberLifecycleVersion === 2 && this.#browserOnlyOpenedTabs.has(memberTabId) ? memberTabId : undefined)
      : group ? (this.#browserOnlyOpenedTabs.size === 1 ? [...this.#browserOnlyOpenedTabs][0] : group.viewTabId)
        : refs?.length === 1 ? refs[0] : undefined;
    const remote = tabId ? this.bindings.get(tabId) : undefined;
    if (!passive || !tabId || !refs?.includes(tabId) || !remote ||
        remote.sessionId !== binding.sessionId || remote.driver !== "direct") return null;
    const membership = group && this.readBrowserOnlyGroupMember(remote.remoteTabId);
    if (group && !membership) return null;
    const retired = new AbortController();
    const lifetime = AbortSignal.any([upstream, retired.signal, ...(membership && group ? [membership, group.ended] : [])]);
    const legacyDocument = memberTabId === undefined ? driver.createBrowserOnlyJpegReader(remote.remoteTabId, lifetime) : undefined;
    if (memberTabId === undefined && (!legacyDocument?.ended || legacyDocument.ended.aborted || !legacyDocument.isCurrent()) ||
        memberTabId !== undefined && !driver.isVm2NativeOpenedRemoteCurrent(remote.remoteTabId)) {
      retired.abort();
      return null;
    }
    // Captures retain their own document witness; normal navigation does
    // not revoke the stable owned Page or its tab alias in the installed v2.
    const ended = legacyDocument?.ended ? AbortSignal.any([lifetime, legacyDocument.ended]) : lifetime;
    const currentRevision = this.#browserOnlySelectionRevision + 1;
    if (!Number.isSafeInteger(currentRevision)) { retired.abort(); return null; }
    this.#browserOnlySelectionRevision = currentRevision;
    if (memberTabId === undefined) this.#browserOnlySelection = retired;
    const stop = () => {
      if (this.#browserOnlySelection === retired) {
        this.#browserOnlySelection = undefined;
        this.#browserOnlyReadSelection = undefined;
      }
      if (memberTabId && this.#browserOnlyMemberSelections.get(memberTabId)?.retire === retired)
        this.#browserOnlyMemberSelections.delete(memberTabId);
      retired.abort();
    };
    ended.addEventListener("abort", stop, { once: true });
    if (ended.aborted) { stop(); return null; }
    const selection = Object.freeze({ ...binding, tabId, selectionRevision: currentRevision,
      phase: "view-only-safe" as const, ended });
    const current = () => {
      const refs = passive(ended);
      const live = this.bindings.get(tabId);
      if (!ended.aborted && !this.credentialActiveTabs.size && refs?.includes(tabId) &&
          (group ? this.readBrowserOnlyGroupMember(remote.remoteTabId) === membership : refs.length === 1) &&
          live?.sessionId === remote.sessionId && live.driver === "direct" && live.remoteTabId === remote.remoteTabId &&
          (memberTabId === undefined ? legacyDocument?.isCurrent() === true :
             this.#browserOnlyOpenedTabs.has(tabId) && driver.isVm2NativeOpenedRemoteCurrent(remote.remoteTabId))) return selection;
      stop();
      return null;
    };
    if (memberTabId === undefined) this.#browserOnlyReadSelection = current;
    else this.#browserOnlyMemberSelections.set(memberTabId, Object.freeze({ retire: retired, current }));
    return Object.freeze({ current });
  }

  /** An already pinned native B Page only; never create or pick a Page in
   * response to an inherited frame offer. */
  readBrowserOnlyOpenedSitePage(tabId?: string): BrowserOnlyLocalSelection | null {
    if (!this.browserOnlyNativeGroup) return null;
    return this.browserOnlyNativeGroup.memberLifecycleVersion === 2
      ? tabId === undefined ? null : this.#browserOnlyMemberSelections.get(tabId)?.current() ?? null
      : this.#browserOnlyReadSelection?.() ?? null;
  }

  /** Private desktop lookup for the exact already opened selection. The native
   * input port separately verifies the same owned Page and protected phase. */
  readBrowserOnlyDesktopRemoteId(tabId: string, selectionRevision: number): string | null {
    const current = this.readBrowserOnlyOpenedSitePage(tabId);
    if (!current || current.tabId !== tabId || current.selectionRevision !== selectionRevision || current.ended.aborted) return null;
    const remote = this.bindings.get(tabId);
    return remote?.driver === "direct" && remote.sessionId === current.sessionId &&
      this.readBrowserOnlyOpenedSitePage(tabId) === current ? remote.remoteTabId : null;
  }

  /** One consultative grant at a time. A retired grant keeps the capture
   * slot until its producer drains; only a new owner grant can replace it. */
  createBrowserOnlyFrameReader(
    grant: BrowserOnlyFrameGrant,
  ): ((signal: AbortSignal) => Promise<BrowserOnlyFrameDelivery | null>) | null {
    if (this.#browserOnlyFrameGrant || !(grant.revoked instanceof AbortSignal) ||
        grant.revoked.aborted || typeof grant.observe !== "function" || !isDirectPlaywrightDriver(this.driver)) return null;
    const observe = grant.observe.bind(grant);
    const binding = Object.freeze({ ...grant.binding });
    const key = browserOnlyFrameKey(binding);
    const passive = this.createBrowserOnlyPassiveTabReader(binding);
    const now = Date.now();
    if (!key || !passive || !Number.isSafeInteger(now) || now < this.#browserOnlyFrameClock ||
        now >= binding.expiresAtMs || binding.expiresAtMs - now > BROWSER_ONLY_FRAME_MAX_GRANT_MS) return null;
    this.#browserOnlyFrameClock = now;
    // The authority supplies immutable grant IDs/deadlines. Never evict a
    // replay fence while that original grant could still be valid.
    for (const [id, expiresAtMs] of this.#browserOnlyFrameClaims) {
      if (now >= expiresAtMs) this.#browserOnlyFrameClaims.delete(id);
    }
    if (this.#browserOnlyFrameClaims.has(binding.grantId) ||
        this.#browserOnlyFrameClaims.size >= BROWSER_ONLY_FRAME_MAX_UNEXPIRED_GRANTS) return null;
    const group = this.browserOnlyNativeGroup;
    const selected = this.bindings.get(binding.tabId);
    const membership = group && selected?.driver === "direct" && this.readBrowserOnlyGroupMember(selected.remoteTabId);
    if (group && (!membership || !(this.#browserOnlyOpenedTabs.has(binding.tabId) || group.viewTabId === binding.tabId))) return null;
    const retired = new AbortController();
    const lifetime = AbortSignal.any([grant.revoked, retired.signal, ...(membership && group ? [membership, group.ended] : [])]);
    let previousTime = now;
    const currentRemoteTab = (): string | null => {
      try {
        const now = Date.now();
        if (lifetime.aborted || this.shutdownRequested || !Number.isSafeInteger(now) || now < previousTime ||
            now >= binding.expiresAtMs || this.credentialActiveTabs.size !== 0) return null;
        previousTime = now;
        const observed = observe();
        if (observed?.phase !== "view-only-safe" || browserOnlyFrameKey(observed.binding) !== key ||
            !passive(lifetime)?.includes(binding.tabId)) return null;
        const target = this.bindings.get(binding.tabId);
        if (group && (!target || target.remoteTabId !== selected?.remoteTabId ||
            this.readBrowserOnlyGroupMember(target.remoteTabId) !== membership)) return null;
        return target?.sessionId === binding.sessionId && target.driver === "direct" ? target.remoteTabId : null;
      } catch { return null; }
    };
    const remoteTabId = currentRemoteTab();
    if (!remoteTabId) return null;
    const capture = this.driver.createBrowserOnlyJpegReader(remoteTabId, lifetime);
    if (!capture || this.#browserOnlyFrameGrant || currentRemoteTab() !== remoteTabId) { retired.abort(); return null; }
    const active = { retired, busy: false };
    this.#browserOnlyFrameGrant = active;
    this.#browserOnlyFrameClaims.set(binding.grantId, binding.expiresAtMs);
    const retireAtExpiry = setTimeout(() => retired.abort(), Math.max(0, binding.expiresAtMs - Date.now()));
    retireAtExpiry.unref();
    const release = () => {
      clearTimeout(retireAtExpiry);
      if (!active.busy && this.#browserOnlyFrameGrant === active) this.#browserOnlyFrameGrant = undefined;
    };
    lifetime.addEventListener("abort", release, { once: true });
    if (lifetime.aborted) { release(); return null; }
    let latestRead: object | undefined;
    const stillBound = () => {
      if (this.#browserOnlyFrameGrant === active && currentRemoteTab() === remoteTabId && capture.isCurrent()) return true;
      retired.abort();
      return false;
    };
    return async signal => {
      if (!(signal instanceof AbortSignal) || signal.aborted || active.busy || !stillBound()) return null;
      const duration = Math.min(1_000, binding.expiresAtMs - Date.now());
      if (duration <= 0) { retired.abort(); return null; }
      const operation = AbortSignal.any([signal, lifetime, AbortSignal.timeout(duration)]);
      const request = {};
      latestRead = request;
      let onAbort!: () => void;
      const canceled = new Promise<null>(resolve => {
        onAbort = () => resolve(null);
        operation.addEventListener("abort", onAbort, { once: true });
        if (operation.aborted) onAbort();
      });
      active.busy = true;
      const reading = Promise.resolve().then(async () => {
        if (operation.aborted || !stillBound()) return null;
        try {
          const result = await capture.read(operation);
          if (!result && !operation.aborted) retired.abort();
          return result;
        } catch {
          retired.abort();
          return null;
        }
      }).finally(() => {
        active.busy = false;
        if (lifetime.aborted) release();
      });
      try {
        const result = await Promise.race([reading, canceled]);
        if (!result || operation.aborted || !stillBound()) return null;
        const prepared = Object.freeze({ data: result.data, width: result.width, height: result.height });
        let consumed = false;
        return emit => {
          if (consumed) return false;
          consumed = true;
          if (latestRead !== request || operation.aborted || !stillBound()) return false;
          // Linearization: the same synchronous turn as the last guard.
          // Do not put the image itself in a Promise visible to the caller.
          try { return emit(prepared) === true; } catch { return false; }
        };
      } finally {
        operation.removeEventListener("abort", onAbort);
      }
    };
  }

  private retireBrowserOnlyFrame(): void {
    this.#browserOnlySelection?.abort();
    for (const member of this.#browserOnlyMemberSelections.values()) member.retire.abort();
    this.#browserOnlyFrameGrant?.retired.abort();
  }

  private readBrowserOnlyGroupMember(remoteTabId: string): AbortSignal | null {
    const group = this.browserOnlyNativeGroup;
    if (!group || group.ended.aborted) return null;
    try {
      const member = group.member(remoteTabId);
      return member instanceof AbortSignal && !member.aborted && !group.ended.aborted ? member : null;
    } catch { return null; }
  }

  /** Internal, discovery-only snapshot of registered refs. This authorizes
   * neither a browser connection nor later use of these refs. The caller must
   * already hold the owner/session lease and its revocation signal. */
  readPassiveBrowserOnlyTabRefs(context: OperationContext): readonly string[] | null {
    const binding = this.browserOnlyPassiveTabs;
    const { signal } = context;
    if (!binding || !signal || signal.aborted || this.shutdownRequested ||
        context.ownerScope !== binding.ownerScope || this.session.sessionId !== binding.sessionId ||
        this.session.mode !== "interactive" || this.config.profileMode !== "persistent") return null;

    const matching = this.taskRegistry.accessibleTasks(context).filter(task => task.taskId === binding.taskId);
    const task = matching.length === 1 ? matching[0] : undefined;
    if (!task || task.state !== "active" || task.tabIds.length > 100) return null;
    const expiresAtMs = Date.parse(task.expiresAt);
    if (!(Date.now() < expiresAtMs)) return null;

    const refs = new Set<string>();
    const group = this.browserOnlyNativeGroup;
    if (group?.ended.aborted) return null;
    const memberships = new Map<string, AbortSignal>();
    for (const tabId of task.tabIds) {
      if (refs.has(tabId) || tabId.length > 128 || !BROWSER_ONLY_OPAQUE_REF.test(tabId) ||
          this.taskRegistry.taskIdForTab(tabId) !== binding.taskId) return null;
      const logical = this.unifiedTabs.get(tabId);
      if (!logical || logical.sessionId !== binding.sessionId || logical.taskId !== binding.taskId ||
          logical.ownership !== "mcp" || logical.lifecycle === "external") return null;
      try {
        // This is only an in-memory lookup; do not call resolveScoped or tabs.
        if (this.tabsRegistry.assertMcpOwned(tabId).taskId !== binding.taskId) return null;
      } catch { return null; }
      refs.add(tabId);
      if (group) {
        const target = this.bindings.get(tabId);
        const member = target?.sessionId === binding.sessionId && target.driver === "direct"
          ? this.readBrowserOnlyGroupMember(target.remoteTabId) : null;
        if (member) memberships.set(tabId, member);
      }
    }
    return !signal.aborted && !group?.ended.aborted && !this.shutdownRequested && Date.now() < expiresAtMs
      ? group ? [...memberships].filter(([, member]) => !member.aborted).map(([tabId]) => tabId) : [...refs]
      : null;
  }

  async tabs(
    input: BrowserTabsInput,
    context: OperationContext = {},
  ): Promise<BrowserTabsResult> {
    const accessible = input.taskId
      ? [this.taskRegistry.resolveScoped(input.taskId, context)]
      : this.taskRegistry.accessibleTasks(context);
    if (accessible.length === 0) return { tabs: [] };
    if (accessible.length > 1) {
      throw new AppError(
        "TASK_SCOPE_REQUIRED",
        "More than one browser task is accessible. Provide taskId explicitly.",
      );
    }

    const task = accessible[0]!;
    const tabIds = new Set(task.tabIds);
    const logicalTabs = () =>
      this.tabsRegistry.list().filter((tab) => tabIds.has(tab.tabId));
    if (task.tabIds.length === 0 || !this.driver.isConnected()) {
      return { tabs: logicalTabs() };
    }

    return this.withTaskLease(task.taskId, context, async () => {
      this.cancelContextIdleShutdown();
      await this.ensureConnection(task.taskId);
      await this.reconcileBindings(true);
      await this.checkpoint();
      return { tabs: logicalTabs() };
    });
  }

  async openAuthorizedSite(
    input: BrowserOpenAuthorizedSiteInput,
    context: OperationContext = {},
  ): Promise<BrowserOpenAuthorizedSiteResult> {
    // B must use its own authenticated, one-shot site-opening authority.
    // The managed opener's input and confirmation do not prove that scope.
    if (this.browserOnlyPassiveTabs) {
      throw new AppError("BROWSER_OPERATION_MODE_UNSUPPORTED", "Managed site opening is unavailable in the dedicated browser runtime.");
    }
    const policy = this.sitePolicies.require(input.siteId);
    const task = this.taskRegistry.resolveForOpen(input.taskId, context);
    return this.withTaskLease(task.taskId, context, async () => {
      const grant = input.confirmationId
        ? this.siteGrants.confirm(
            input.confirmationId,
            task,
            policy,
            input.purpose,
          )
        : this.siteGrants.grant(task, policy);
      if (policy.loginStrategy !== "none") this.retireBrowserOnlyFrame();
      this.syncPrivateOriginActivation();
      if (policy.loginStrategy === "none") {
        this.authenticatedSiteKeys.add(authenticatedSiteKey(task.taskId, policy.siteId));
      }
      try {
        const opened = await this.open({
          taskId: task.taskId,
          url: policy.entryUrl,
          purpose: policy.siteId,
          reusable: false,
          protected: true,
          sticky: true,
        }, context);
        const authentication = await this.authenticateAuthorizedSite(
          policy,
          task.taskId,
          opened.tab.tabId,
          context,
        );
        if (["performed", "session-reused", "not-required"].includes(authentication.status)) {
          this.authenticatedSiteKeys.add(authenticatedSiteKey(task.taskId, policy.siteId));
          this.applyActivePageGrant(grant);
        }
        if (authentication.status === "performed") {
          await this.reconcileBindings(true);
          await this.checkpoint();
        }
        return {
          status: "opened",
          taskId: task.taskId,
          tabId: opened.tab.tabId,
          authorization: {
            status: "granted",
            expiresAt: grant.expiresAt,
          },
          authentication,
          site: {
            siteId: policy.siteId,
            accessMode: policy.accessMode,
          },
          ...(opened.state === undefined || authentication.status === "performed"
            ? {}
            : { state: opened.state }),
          ...(opened.timing === undefined ? {} : { timing: opened.timing }),
        };
      } catch (error) {
        this.authenticatedSiteKeys.delete(authenticatedSiteKey(task.taskId, policy.siteId));
        this.siteGrants.revokeTaskSite(task.taskId, policy.siteId);
        this.syncPrivateOriginActivation();
        throw error;
      }
    });
  }

  async open(
    input: BrowserOpenInput,
    context: OperationContext = {},
  ): Promise<BrowserTabResult> {
    const task = this.taskRegistry.resolveForOpen(input.taskId, context);
    return this.withTaskLease(task.taskId, context, async () => {
      this.cancelContextIdleShutdown();
      if (input.sticky && !input.url) {
        throw new AppError("INVALID_ARGUMENT", "A sticky tab requires a locked URL.");
      }
      const cached = input.url === undefined && input.purpose !== undefined
        ? this.navigationCache.resolve(input.purpose)
        : undefined;
      const cacheState = input.url === undefined && input.purpose !== undefined
        ? (cached === undefined ? "miss" : "hit")
        : "not_applicable";
      const target = input.url ?? cached?.entry.url;
      if (!target) {
        throw new AppError(
          "INVALID_ARGUMENT",
          "browser_open requires a URL or a purpose with a cached URL; blank tabs are not created.",
        );
      }
      const targetUrl = normalizeUrl(target);
      if (targetUrl === "about:blank") {
        throw new AppError(
          "INVALID_ARGUMENT",
          "about:blank is not a supported Browser Worker target.",
        );
      }

      this.connectionTaskId = task.taskId;
      await this.ensureConnection(task.taskId);
      const actionStarted = performance.now();
      const targetGrant = this.requireTargetGrant(task, targetUrl);
      const primaryPrivateSiteUrl = this.config.primaryPrivateSiteUrl?.href;
      const isPrimaryPrivateSite = primaryPrivateSiteUrl === targetUrl;
      const sticky = isPrimaryPrivateSite || (input.sticky ?? false);
      const purpose = isPrimaryPrivateSite
        ? (this.config.primaryPrivateSiteId ?? "private-site")
        : (input.purpose ?? cached?.entry.purpose ?? "generic-research");
      const reusable = sticky ? false : (input.reusable ?? true);
      const protectedTab = sticky ? true : (input.protected ?? false);
      const reuseRequest = {
        targetUrl,
        purpose,
        reusable,
        protected: protectedTab,
        sticky,
      };

      const remoteTabs = await this.reconcileBindings(true);
      const registeredTabs = this.tabsRegistry.list().filter(
        (tab) => tab.taskId === task.taskId,
      );
      const exact = selectExactTabReuse(registeredTabs, reuseRequest);
      if (exact) {
        await this.selectBrowserTab(exact.tab, remoteTabs);
        this.applyActivePageGrant(targetGrant);
        if (exact.shouldNavigate) {
          await this.beginNavigation(exact.tab.tabId, "navigate", targetUrl);
          const response = await this.driver.navigate({ url: targetUrl });
          this.updateSelectedTab(exact.tab.tabId, response, targetUrl);
          this.interactionContext.discardReferences(exact.tab.tabId);
        }
        const current = this.tabsRegistry.assertMcpOwned(exact.tab.tabId);
        const requestedUrl =
          exact.source === "current" &&
          !exact.shouldNavigate &&
          exact.tab.requestedUrl !== undefined
            ? exact.tab.requestedUrl
            : targetUrl;
        const reused = this.tabsRegistry.reconfigureMcp(exact.tab.tabId, {
          taskId: task.taskId,
          lifecycle: "task-scoped",
          purpose,
          reusable,
          protected: protectedTab,
          sticky,
          url: current.url ?? targetUrl,
          requestedUrl,
          ...(current.title === undefined ? {} : { title: current.title }),
          ...(sticky ? { lockedUrl: targetUrl } : {}),
        });
        this.taskRegistry.attachTab(task.taskId, exact.tab.tabId, context);
        this.tabBindings.syncUnifiedTab(exact.tab.tabId);
        await this.checkpoint();
        await this.recordNavigation(reused);
        this.observeTabSelection(task.taskId, reused, "exact", cacheState, exact.shouldNavigate);
        return this.withTabState(
          cacheResult(reused, cached),
          input.knownRevision,
          elapsedMs(actionStarted),
        context,
        );
      }

      const recyclable = selectRecyclableTab(registeredTabs, reuseRequest);
      if (recyclable) {
        await this.selectBrowserTab(recyclable.tab, remoteTabs);
        this.applyActivePageGrant(targetGrant);
        if (recyclable.shouldNavigate) {
          await this.beginNavigation(recyclable.tab.tabId, "navigate", targetUrl);
          const response = await this.driver.navigate({ url: targetUrl });
          this.updateSelectedTab(recyclable.tab.tabId, response, targetUrl);
        }
        const current = this.tabsRegistry.assertMcpOwned(recyclable.tab.tabId);
        const repurposed = this.tabsRegistry.reconfigureMcp(recyclable.tab.tabId, {
          taskId: task.taskId,
          lifecycle: "task-scoped",
          purpose,
          reusable,
          protected: protectedTab,
          sticky,
          url: current.url ?? targetUrl,
          requestedUrl: targetUrl,
          ...(current.title === undefined ? {} : { title: current.title }),
          ...(sticky ? { lockedUrl: targetUrl } : {}),
        });
        this.taskRegistry.attachTab(task.taskId, recyclable.tab.tabId, context);
        this.interactionContext.discardReferences(recyclable.tab.tabId);
        this.tabBindings.syncUnifiedTab(recyclable.tab.tabId);
        await this.checkpoint();
        await this.recordNavigation(repurposed);
        this.observeTabSelection(task.taskId, repurposed, "recycled", cacheState, recyclable.shouldNavigate);
        return this.withTabState(
          cacheResult(repurposed, cached),
          input.knownRevision,
          elapsedMs(actionStarted),
          context,
        );
      }

      const maxOwnedTabs = this.config.maxOwnedTabs ?? 8;
      if (registeredTabs.length >= maxOwnedTabs) {
        throw new AppError(
          "LIMIT_EXCEEDED",
          `Browser Worker reached the limit of ${maxOwnedTabs} MCP-owned tabs. Reuse or close an existing tab before opening another.`,
        );
      }

      const createdRemoteTabs = targetGrant
        ? await this.newAuthorizedTab(targetUrl, targetGrant)
        : await this.driver.newTab(targetUrl);
      const current = requireCurrentTab(createdRemoteTabs);
      const tab = this.tabsRegistry.registerMcp({
        taskId: task.taskId,
        lifecycle: "task-scoped",
        purpose,
        reusable,
        protected: protectedTab,
        sticky,
        url: current.url,
        requestedUrl: targetUrl,
        title: current.title,
        ...(sticky ? { lockedUrl: targetUrl } : {}),
      });
      this.taskRegistry.attachTab(task.taskId, tab.tabId, context);
      this.tabBindings.bind(tab.tabId, current, createdRemoteTabs.length);
      await this.checkpoint();
      await this.recordNavigation(tab);
      this.observeTabSelection(task.taskId, tab, "created", cacheState, targetUrl !== "about:blank");
      return this.withTabState(
        cacheResult(tab, cached),
        input.knownRevision,
        elapsedMs(actionStarted),
          context,
      );
    });
  }

  async navigate(
    input: BrowserNavigateInput,
    context: OperationContext = {},
  ): Promise<BrowserTabResult> {
    const tab = this.tabsRegistry.assertNavigable(input.tabId, input.url);
    const task = this.taskRegistry.assertTabAccess(tab.tabId, context);
    const targetGrant = this.requireTargetGrant(task, normalizeUrl(input.url));
    await this.selectBrowserTab(tab, undefined, false);
    this.applyActivePageGrant(targetGrant);
    await this.beginNavigation(tab.tabId, "navigate", input.url);
    const actionStarted = performance.now();
    const response = await this.driver.navigate({
      url: input.url,
      ...(input.waitUntil === undefined ? {} : { waitUntil: input.waitUntil }),
    });
    const actionMs = elapsedMs(actionStarted);
    this.updateSelectedTab(tab.tabId, response, input.url);
    const updated = this.updateRequestedUrl(tab.tabId, input.url);
    await this.checkpoint();
    await this.recordNavigation(updated);
    return this.withTabState(
      { tab: updated },
      input.knownRevision,
      actionMs,
      context,
    );
  }

  async snapshot(
    input: BrowserSnapshotInput,
    context: OperationContext = {},
  ): Promise<BrowserSnapshotResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    if (input.includeAccessibility) {
      throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Native CDP accessibility is only available in personal Chrome mode.");
    }
    await this.selectBrowserTab(tab);
    const projected = input.filter !== undefined || input.depth !== undefined ||
      input.refId !== undefined || input.maxChars !== undefined;
    const result = isDirectPlaywrightDriver(this.driver)
      ? await this.captureDirectSnapshotSelected(
          tab.tabId,
          projected ? undefined : input.knownRevision,
          projected || input.forceFull === true,
          0,
          context,
        )
      : await this.captureSnapshotSelected(tab.tabId);
    return projectBrowserSnapshot(result, input);
  }

  async find(
    input: BrowserFindInput,
    context: OperationContext = {},
  ): Promise<BrowserFindResult> {
    // snapshot() enforces tab ownership and refreshes the reference registry.
    const snapshot = await this.snapshot({ tabId: input.tabId, forceFull: true }, context);
    return {
      tabId: input.tabId,
      url: snapshot.url,
      matches: findBrowserElements(snapshot.refs, input.query, input.role, input.limit),
    };
  }

  async evaluate(
    input: BrowserEvaluateInput,
    _context: OperationContext = {},
  ): Promise<BrowserEvaluateResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    if (this.isBusinessReadOnlyTab(tab)) {
      throw new AppError("ACTION_BLOCKED_BY_POLICY", "Evaluating JavaScript is blocked in business-read-only mode.");
    }
    const hash = createHash("sha256").update(input.function).digest("hex");
    this.authorizeAction(
      input.confirmationId,
      this.interactionContext.prepareConfirmation(tab, "execute-script", "evaluate", "sha256:" + hash),
    );
    await this.selectBrowserTab(tab);
    if (input.ref) this.interactionContext.requireReference(tab.tabId, input.ref);
    const result = await this.driver.evaluate({
      function: input.function,
      ...(input.ref ? { target: input.ref } : {}),
    });
    return { tabId: input.tabId, value: sanitizeBrowserEvaluation(result.result) };
  }

  async click(
    input: BrowserClickInput,
    context: OperationContext = {},
  ): Promise<BrowserActionResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    if (input.ref) this.assertBusinessReadOnlyReference(tab, input.ref, "click");
    await this.selectBrowserTab(tab);
    const variant = clickAuthorizationAction(input);
    let action: Parameters<typeof this.driver.click>[0];
    if (input.ref) {
      const reference = this.interactionContext.requireReference(tab.tabId, input.ref);
      const authorization = this.interactionContext.prepareDangerousAction(tab, reference, variant);
      if (authorization) this.authorizeAction(input.confirmationId, authorization);
      action = {
        target: reference.ref, element: reference.name || reference.role,
        ...(input.button ? { button: input.button } : {}),
        ...(input.clickCount ? { clickCount: input.clickCount } : {}),
        ...(input.modifiers ? { modifiers: input.modifiers } : {}),
      };
    } else {
      if (input.x === undefined || input.y === undefined || !this.driver.inspectPoint) {
        throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "The driver must classify a coordinate target before clicking.");
      }
      const inspected = await this.driver.inspectPoint({ x: input.x, y: input.y });
      const target = inspected.result as { role?: unknown; name?: unknown } | undefined;
      if (typeof target?.role !== "string" || typeof target?.name !== "string") {
        throw new AppError("LOCATOR_NOT_FOUND", "No classified interactive control at the CSS coordinates.");
      }
      this.assertBusinessReadOnlyTarget(tab, target.name, "click", target.role);
      const authorization = this.interactionContext.prepareDangerousTarget(tab, target.name, variant, target.role);
      if (authorization) this.authorizeAction(input.confirmationId, authorization);
      action = {
        x: input.x, y: input.y, role: target.role, element: target.name,
        ...(input.button ? { button: input.button } : {}),
        ...(input.clickCount ? { clickCount: input.clickCount } : {}),
        ...(input.modifiers ? { modifiers: input.modifiers } : {}),
      };
    }
    if (context.signal?.aborted) throw abortSignalError(context.signal, "Click was cancelled before dispatch.");
    if (input.expect && await this.pageRead.observeCondition(input.expect, context.signal)) {
      throw new AppError("STATE_NOT_REACHED", "Expected state already present. No click was dispatched.");
    }
    await this.beginNavigation(tab.tabId, "click");
    const actionStarted = performance.now();
    const response = await this.driver.click(action, context.signal === undefined ? {} : { signal: context.signal });
    this.updateSelectedTab(tab.tabId, response);
    this.updateRequestedUrl(tab.tabId);
    await this.checkpoint();
    const remaining = context.deadline === undefined ? 10_000 : remainingOperationTimeMs(context.deadline);
    const verified = input.expect && remaining > 0 ? await this.pageRead.waitCondition({
      ...input.expect, timeoutMs: Math.min(input.expect.timeoutMs ?? 3000, remaining),
    }, context.signal) : false;
    if (context.signal?.aborted) return { tabId: tab.tabId, completed: true, unverified: true };
    return { ...await this.withActionState(tab.tabId, input.knownRevision, elapsedMs(actionStarted), context),
      unverified: !verified };
  }

  async hover(
    input: BrowserHoverInput,
    context: OperationContext = {},
  ): Promise<BrowserActionResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    await this.selectBrowserTab(tab);
    if (!this.driver.hover) throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Browser driver does not support hover.");
    const target = input.ref
      ? { target: this.interactionContext.requireReference(tab.tabId, input.ref).ref }
      : input.x !== undefined && input.y !== undefined
        ? { x: input.x, y: input.y }
        : undefined;
    if (!target) throw new AppError("INVALID_ARGUMENT", "Hover requires a ref or viewport coordinates.");
    const started = performance.now();
    const response = await this.driver.hover(target);
    this.updateSelectedTab(tab.tabId, response);
    return this.withActionState(tab.tabId, input.knownRevision, elapsedMs(started), context);
  }

  async drag(
    input: BrowserDragInput,
    context: OperationContext = {},
  ): Promise<BrowserActionResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    if (this.isBusinessReadOnlyTab(tab)) {
      throw new AppError("ACTION_BLOCKED_BY_POLICY", "Dragging is blocked on business-read-only sites.");
    }
    if (!this.driver.drag) throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Browser driver does not support drag-and-drop.");
    await this.selectBrowserTab(tab);
    const resolve = async (endpoint: BrowserDragInput["from"]) => {
      if ("ref" in endpoint) {
        const reference = this.interactionContext.requireReference(tab.tabId, endpoint.ref);
        return { driver: { target: reference.ref }, reference };
      }
      if (!this.driver.inspectPoint) throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Cannot classify coordinate drag endpoint.");
      const observed = await this.driver.inspectPoint({ x: endpoint.x, y: endpoint.y });
      const point = observed.result as { role?: unknown; name?: unknown } | undefined;
      if (typeof point?.role !== "string" || typeof point?.name !== "string") {
        throw new AppError("LOCATOR_NOT_FOUND", "Coordinate drag endpoint has no actionable control.");
      }
      return {
        driver: { x: endpoint.x, y: endpoint.y, role: point.role, name: point.name },
        reference: { ref: "coordinate", role: point.role, name: point.name },
      };
    };
    const from = await resolve(input.from);
    const to = await resolve(input.to);
    const fromRisk = this.interactionContext.prepareDangerousAction(tab, from.reference, "drag");
    const toRisk = this.interactionContext.prepareDangerousAction(tab, to.reference, "drag");
    const category = fromRisk?.category ?? toRisk?.category;
    if (category) {
      const label = `${from.reference.role}:${from.reference.name}=>${to.reference.role}:${to.reference.name}|${JSON.stringify([input.from, input.to])}`;
      this.authorizeAction(input.confirmationId, this.interactionContext.prepareConfirmation(tab, category, "drag", label));
    }
    await this.beginNavigation(tab.tabId, "click");
    const started = performance.now();
    const response = await this.driver.drag({ from: from.driver, to: to.driver, ...(input.steps !== undefined ? { steps: input.steps } : {}) });
    this.updateSelectedTab(tab.tabId, response);
    this.updateRequestedUrl(tab.tabId);
    await this.checkpoint();
    return this.withActionState(tab.tabId, input.knownRevision, elapsedMs(started), context);
  }

  async scroll(
    input: BrowserScrollInput,
    context: OperationContext = {},
  ): Promise<BrowserActionResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    await this.selectBrowserTab(tab);
    const target = input.ref ? this.interactionContext.requireReference(tab.tabId, input.ref).ref : undefined;
    if (!this.driver.scroll) throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Browser driver does not support scroll.");
    const started = performance.now();
    const response = await this.driver.scroll({
      direction: input.direction,
      amount: input.amount,
      ...(target ? { target } : {}),
      ...(input.x !== undefined && input.y !== undefined ? { x: input.x, y: input.y } : {}),
    });
    this.updateSelectedTab(tab.tabId, response);
    return this.withActionState(tab.tabId, input.knownRevision, elapsedMs(started), context);
  }

  async fill(
    input: BrowserFillInput,
    context: OperationContext = {},
  ): Promise<BrowserActionResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    await this.selectBrowserTab(tab);
    const reference = this.interactionContext.requireReference(
      tab.tabId,
      input.ref,
    );
    const actionStarted = performance.now();
    const response = await this.driver.fill({
      target: reference.ref,
      element: reference.name || reference.role,
      text: input.value,
      slowly: false,
      submit: false,
    });
    const actionMs = elapsedMs(actionStarted);
    this.updateSelectedTab(tab.tabId, response);
    return this.withActionState(tab.tabId, input.knownRevision, actionMs, context);
  }

  async formInput(
    input: BrowserFormInputInput,
    context: OperationContext = {},
  ): Promise<BrowserActionResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    await this.selectBrowserTab(tab);
    const reference = this.interactionContext.requireReference(tab.tabId, input.ref);
    // Checking acceptance/contract controls is a deliberate commitment.
    if (typeof input.value === "boolean" && input.value === true) {
      const confirmation = this.interactionContext.prepareDangerousAction(
        tab, reference, "form-input",
      );
      if (confirmation) this.authorizeAction(input.confirmationId, confirmation);
    }
    if (this.isBusinessReadOnlyTab(tab)) {
      throw new AppError("ACTION_BLOCKED_BY_POLICY", "Changing form controls is blocked in business-read-only mode.");
    }
    if (!this.driver.formInput) throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Browser driver does not support form controls.");
    const started = performance.now();
    const response = await this.driver.formInput({ target: reference.ref, value: input.value });
    this.updateSelectedTab(tab.tabId, response);
    await this.checkpoint();
    return this.withActionState(tab.tabId, input.knownRevision, elapsedMs(started), context);
  }

  async type(
    input: BrowserTypeInput,
    context: OperationContext = {},
  ): Promise<BrowserActionResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    if (input.submit) {
      this.assertBusinessReadOnlyKey(tab, "Enter", "type");
      this.authorizeAction(
        input.confirmationId,
        this.interactionContext.prepareConfirmation(tab, "submit-form", "type", "keyboard:Enter:sha256:" + createHash("sha256").update(input.text).digest("hex")),
      );
    }
    await this.selectBrowserTab(tab);
    if (!this.driver.type) throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Browser driver does not support typing.");
    if (input.submit) await this.beginNavigation(tab.tabId, "press");
    const started = performance.now();
    const response = await this.driver.type({
      text: input.text,
      ...(input.slowly !== undefined ? { slowly: input.slowly } : {}),
      ...(input.submit !== undefined ? { submit: input.submit } : {}),
    });
    this.updateSelectedTab(tab.tabId, response);
    this.updateRequestedUrl(tab.tabId);
    await this.checkpoint();
    return this.withActionState(tab.tabId, input.knownRevision, elapsedMs(started), context);
  }

  async press(
    input: BrowserPressInput,
    context: OperationContext = {},
  ): Promise<BrowserActionResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    validateBrowserKeySequence(input.key, input.repeat);
    this.assertBusinessReadOnlyKey(tab, input.key, "press");
    await this.selectBrowserTab(tab);
    if (containsBrowserEnterKey(input.key)) {
      this.authorizeAction(
        input.confirmationId,
        this.interactionContext.prepareConfirmation(
          tab,
          "submit-form",
          "press",
          "keyboard:Enter",
        ),
      );
      await this.beginNavigation(tab.tabId, "press");
    }
    const actionStarted = performance.now();
    const response = await this.driver.press({ key: input.key, ...(input.repeat ? { repeat: input.repeat } : {}) });
    const actionMs = elapsedMs(actionStarted);
    this.updateSelectedTab(tab.tabId, response);
    this.updateRequestedUrl(tab.tabId);
    await this.checkpoint();
    return this.withActionState(tab.tabId, input.knownRevision, actionMs, context);
  }

  async wait(
    input: BrowserWaitInput,
    context: OperationContext = {},
  ): Promise<BrowserActionResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    if (input.forUser !== undefined) {
      throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Handing a tab to the user is available in personal Chrome mode.");
    }
    await this.selectBrowserTab(tab);
    const actionStarted = performance.now();
    await this.waitSelected(tab.tabId, input);
    return this.withActionState(
      tab.tabId,
      input.knownRevision,
      elapsedMs(actionStarted),
      context,
    );
  }

  async extract(
    input: BrowserExtractInput,
    context: OperationContext = {},
  ): Promise<BrowserExtractResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    await this.selectBrowserTab(tab);
    const format = input.format ?? "text";
    const extracted = await this.extractSelected(tab.tabId, input, context);
    return {
      tabId: tab.tabId,
      format,
      value: extracted.value,
      completeness: extracted.completeness,
    };
  }



  async sequence(
    input: BrowserSequenceInput,
    context: OperationContext = {},
  ): Promise<BrowserSequenceResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    this.assertBusinessReadOnlySequence(tab, input);
    await this.selectBrowserTab(tab);
    const sequenceStarted = performance.now();
    const results: BrowserSequenceResult["steps"] = [];
    try {
      for (const [index, step] of input.steps.entries()) {
        const stepStarted = performance.now();
        let unverified = false;
        switch (step.action) {
          case "navigate": {
            const current = this.tabsRegistry.assertNavigable(tab.tabId, step.url);
            if (
              !current.sticky &&
              this.config.primaryPrivateSiteUrl &&
              normalizeUrl(step.url) === this.config.primaryPrivateSiteUrl.href
            ) {
              throw new AppError(
                "NAVIGATION_BLOCKED",
                "Open the configured primary private site with browser_open so it can be registered as a protected sticky tab.",
              );
            }
            await this.beginNavigation(tab.tabId, "navigate", step.url, false);
            const response = await this.driver.navigate({ url: step.url });
            this.updateSelectedTab(tab.tabId, response, step.url);
            this.updateRequestedUrl(tab.tabId, step.url);
            break;
          }
          case "click": {
            const reference = this.interactionContext.requireReference(
              tab.tabId,
              step.ref,
            );
            const authorization = this.interactionContext.prepareDangerousAction(
              tab,
              reference,
              clickAuthorizationAction(step),
            );
            if (authorization) {
              this.authorizeAction(step.confirmationId, authorization);
            }
            await this.beginNavigation(tab.tabId, "click", undefined, false);
            const response = await this.driver.click({
              target: reference.ref,
              element: reference.name || reference.role,
              ...(step.button ? { button: step.button } : {}),
              ...(step.clickCount ? { clickCount: step.clickCount } : {}),
              ...(step.modifiers ? { modifiers: step.modifiers } : {}),
            });
            this.updateSelectedTab(tab.tabId, response);
            this.updateRequestedUrl(tab.tabId);
            unverified = true;
            break;
          }
          case "fill": {
            const reference = this.interactionContext.requireReference(
              tab.tabId,
              step.ref,
            );
            const response = await this.driver.fill({
              target: reference.ref,
              element: reference.name || reference.role,
              text: step.value,
              slowly: false,
              submit: false,
            });
            this.updateSelectedTab(tab.tabId, response);
            break;
          }
          case "hover": {
            await this.hover({ tabId: tab.tabId, ...step }, context);
            break;
          }
          case "scroll": {
            await this.scroll({ tabId: tab.tabId, ...step }, context);
            break;
          }
          case "drag": {
            await this.drag({ tabId: tab.tabId, ...step }, context);
            break;
          }
          case "formInput": {
            await this.formInput({ tabId: tab.tabId, ...step }, context);
            break;
          }
          case "type": {
            await this.type({ tabId: tab.tabId, ...step }, context);
            break;
          }
          case "press": {
            validateBrowserKeySequence(step.key, step.repeat);
            if (containsBrowserEnterKey(step.key)) {
              this.authorizeAction(
                step.confirmationId,
                this.interactionContext.prepareConfirmation(
                  tab,
                  "submit-form",
                  "press",
                  "keyboard:Enter",
                ),
              );
              await this.beginNavigation(tab.tabId, "press", undefined, false);
            }
            const response = await this.driver.press({ key: step.key, ...(step.repeat ? { repeat: step.repeat } : {}) });
            this.updateSelectedTab(tab.tabId, response);
            this.updateRequestedUrl(tab.tabId);
            break;
          }
          case "wait": {
            await this.waitSelected(tab.tabId, step);
            break;
          }
          case "extract": {
            const extracted = await this.extractSelected(tab.tabId, step, context);
            results.push({
              index,
              action: step.action,
              completed: true,
              value: extracted.value,
              completeness: extracted.completeness,
              durationMs: Math.max(0, performance.now() - stepStarted),
            });
            continue;
          }
        }
        results.push({ index, action: step.action, completed: true,
          ...(unverified ? { unverified: true } : {}),
          durationMs: Math.max(0, performance.now() - stepStarted) });
      }
      const snapshot = input.finalSnapshot
        ? isDirectPlaywrightDriver(this.driver)
          ? await this.captureDirectSnapshotSelected(
              tab.tabId,
              input.knownRevision,
              false,
              elapsedMs(sequenceStarted),
              context,
            )
          : await this.captureSnapshotSelected(tab.tabId)
        : undefined;
      const screenshot = input.finalScreenshot ? await this.screenshot({ tabId: tab.tabId }) : undefined;
      await this.checkpoint();
      await this.recordNavigation(this.tabsRegistry.assertMcpOwned(tab.tabId));
      return {
        tabId: tab.tabId,
        completed: true,
        steps: results,
        ...(results.some((step) => step.unverified) ? { unverified: true } : {}),
        actionSummary: results.map((result) => ({ index: result.index, action: result.action,
          durationMs: result.durationMs ?? 0 })),
        ...(screenshot === undefined ? {} : { screenshot }),
        ...(snapshot === undefined ? {} : { snapshot }),
        ...(snapshot?.state === undefined ? {} : { state: snapshot.state }),
        ...(snapshot?.timing === undefined ? {} : { timing: snapshot.timing }),
      };
    } catch (error) {
      await this.checkpoint().catch(() => undefined);
      throw error;
    }
  }

  async frameExtract(
    input: BrowserFrameExtractInput,
    context: OperationContext = {},
  ): Promise<BrowserFrameExtractResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    await this.selectBrowserTab(tab);
    const extracted = await this.extractFrameSelected(input, context);
    return {
      tabId: tab.tabId,
      frame: input.frame,
      format: input.format ?? "text",
      value: extracted.value,
      completeness: extracted.completeness,
    };
  }

  async frameClick(
    input: BrowserFrameClickInput,
    context: OperationContext = {},
  ): Promise<BrowserActionResult> {
    const actionStarted = performance.now();
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    const targetName = input.text ?? input.selector ?? input.frame;
    this.assertBusinessReadOnlyTarget(
      tab,
      targetName,
      "frame-click",
      "frame-element",
    );
    await this.selectBrowserTab(tab);
    const authorization = this.interactionContext.prepareDangerousTarget(
      tab,
      targetName,
      "frame-click",
      "frame-element",
    );
    if (authorization) {
      this.authorizeAction(input.confirmationId, authorization);
    }
    const releaseSemanticPermit = this.acquireSemanticRequestPermit(tab, [{
      operation: "frame-click",
      framePath: [input.frame],
      ...(input.selector === undefined ? {} : { selector: input.selector }),
      ...(input.text === undefined ? {} : { text: input.text }),
    }]);
    let response;
    try {
      await this.beginNavigation(tab.tabId, "click");
      response = await this.frameOperations.click(input);
    } finally {
      releaseSemanticPermit();
    }
    this.updateSelectedTab(tab.tabId, response);
    this.updateRequestedUrl(tab.tabId);
    await this.checkpoint();
    return this.withActionState(
      tab.tabId,
      input.knownRevision,
      actionStarted,
      context,
    );
  }

  async frameFill(
    input: BrowserFrameFillInput,
    context: OperationContext = {},
  ): Promise<BrowserActionResult> {
    const actionStarted = performance.now();
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    await this.selectBrowserTab(tab);
    const response = await this.frameOperations.fill(input);
    this.updateSelectedTab(tab.tabId, response);
    await this.checkpoint();
    return this.withActionState(
      tab.tabId,
      input.knownRevision,
      actionStarted,
      context,
    );
  }

  async profilePage(
    input: BrowserProfilePageInput,
    context?: OperationContext,
  ): Promise<BrowserProfilePageResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    await this.selectBrowserTab(tab);
    const execution = await this.legacyAutomation.profilePage(input, context?.signal);
    this.updateSelectedTab(tab.tabId, execution.response);
    return { tabId: tab.tabId, ...execution.result };
  }

  async domIndex(
    input: BrowserDomIndexInput,
    context?: OperationContext,
  ): Promise<BrowserDomIndexResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    await this.selectBrowserTab(tab);
    const execution = await this.legacyAutomation.domIndex(input, context?.signal);
    this.updateSelectedTab(tab.tabId, execution.response);
    return { tabId: tab.tabId, ...execution.result };
  }

  async frameSequence(
    input: BrowserFrameSequenceInput,
    context?: OperationContext,
  ): Promise<BrowserFrameSequenceResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    this.assertBusinessReadOnlyFrameSequence(tab, input);
    await this.selectBrowserTab(tab);
    const authorizedSteps = new Set<number>();
    for (const [index, step] of input.steps.entries()) {
      if (step.action !== "click" && !(step.action === "press" && step.key.toLowerCase() === "enter")) {
        continue;
      }
      const target = step.action === "press"
        ? `keyboard:${step.key}`
        : describeLegacyLocator(step.locator);
      const authorization = this.interactionContext.prepareDangerousTarget(
        tab,
        target,
        `legacy-${step.action}`,
        "legacy-element",
      );
      if (!authorization) continue;
      this.authorizeAction(step.confirmationId, authorization);
      authorizedSteps.add(index);
    }
    if (input.steps.some((step) => step.action === "click" || step.action === "press")) {
      await this.beginNavigation(tab.tabId, "click", undefined, false);
    }
    const semanticDescriptors: AuthorizedSiteSemanticActionDescriptor[] = input.steps
      .filter((step) => step.action === "click")
      .map((step) => ({
        operation: "frame-sequence-click" as const,
        framePath: step.framePath ?? [],
        ...(step.locator.selector === undefined ? {} : { selector: step.locator.selector }),
        ...(step.locator.text === undefined ? {} : { text: step.locator.text }),
      }));
    const releaseSemanticPermit = this.acquireSemanticRequestPermit(
      tab,
      semanticDescriptors,
    );
    let execution;
    try {
      while (true) {
        try {
          execution = await this.legacyAutomation.frameSequence(input, authorizedSteps, context?.signal);
          break;
        } catch (error) {
        const block = parseLegacyPolicyBlock(error);
        if (block?.kind !== "step" || block.index === undefined || authorizedSteps.has(block.index)) {
          throw error;
        }
        const step = input.steps[block.index];
        if (!step || (step.action !== "click" && step.action !== "press")) throw error;
        if (this.isBusinessReadOnlyTab(tab)) {
          throw new AppError(
            "ACTION_BLOCKED_BY_POLICY",
            "Business read-only policy blocked a mutating legacy action.",
          );
        }
        const category = block.risk === "destructive"
          ? "delete-or-cancel"
          : "submit-form";
        this.authorizeAction(
          step.confirmationId,
          this.interactionContext.prepareConfirmation(
            tab,
            category,
            `legacy-${step.action}`,
            block.target,
          ),
        );
          authorizedSteps.add(block.index);
        }
      }
    } finally {
      releaseSemanticPermit();
    }
    this.updateSelectedTab(tab.tabId, execution.response);
    if (input.steps.some((step) => step.action === "click" || step.action === "press")) {
      this.updateRequestedUrl(tab.tabId);
    }
    await this.checkpoint();
    return { tabId: tab.tabId, ...execution.result };
  }

  async navigatePath(
    input: BrowserNavigatePathInput,
    context?: OperationContext,
  ): Promise<BrowserNavigatePathResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    const target = input.path.join(" > ");
    this.assertBusinessReadOnlyTarget(
      tab,
      target,
      "legacy-navigate-path",
      "legacy-menu-path",
    );
    await this.selectBrowserTab(tab);
    const authorization = this.interactionContext.prepareDangerousTarget(
      tab,
      target,
      "legacy-navigate-path",
      "legacy-menu-path",
    );
    let authorized = false;
    if (authorization) {
      this.authorizeAction(input.confirmationId, authorization);
      authorized = true;
    }
    await this.beginNavigation(tab.tabId, "click", undefined, false);
    let execution;
    while (true) {
      try {
        execution = await this.legacyAutomation.navigatePath(input, authorized, context?.signal);
        break;
      } catch (error) {
        const block = parseLegacyPolicyBlock(error);
        if (block?.kind !== "path" || authorized) throw error;
        if (this.isBusinessReadOnlyTab(tab)) {
          throw new AppError(
            "ACTION_BLOCKED_BY_POLICY",
            "Business read-only policy blocked a mutating legacy path action.",
          );
        }
        const category = block.risk === "destructive"
          ? "delete-or-cancel"
          : "submit-form";
        this.authorizeAction(
          input.confirmationId,
          this.interactionContext.prepareConfirmation(
            tab,
            category,
            "legacy-navigate-path",
            block.target,
          ),
        );
        authorized = true;
      }
    }
    this.updateSelectedTab(tab.tabId, execution.response);
    this.updateRequestedUrl(tab.tabId);
    await this.checkpoint();
    await this.recordNavigation(this.tabsRegistry.assertMcpOwned(tab.tabId));
    return { tabId: tab.tabId, ...execution.result };
  }
  async screenshot(input: BrowserScreenshotInput): Promise<BrowserScreenshotResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    await this.selectBrowserTab(tab);
    if (input.region && !isDirectPlaywrightDriver(this.driver)) {
      throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Region screenshots require the direct browser driver.");
    }
    if (input.zoom !== undefined && input.zoom !== 1) {
      throw new AppError("BROWSER_CAPABILITY_UNSUPPORTED", "Zoomed region screenshots are available in personal Chrome mode.");
    }
    const relativePath = isDirectPlaywrightDriver(this.driver)
      ? path.join(
          "direct",
          "artifacts",
          "screenshots",
          `${tab.tabId}-${Date.now()}.png`,
        )
      : path.join("screenshots", `${tab.tabId}-${Date.now()}.png`);
    const absolutePath = path.join(this.config.privateDirectory, relativePath);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await this.driver.takeScreenshot({
      type: "png",
      scale: "css",
      filename: relativePath.replaceAll("\\", "/"),
      fullPage: input.fullPage ?? false,
      ...(input.region ? { region: input.region } : {}),
      ...(input.scale ? { scale: input.scale } : {}),
    });
    const metadata = await stat(absolutePath);
    return { tabId: tab.tabId, path: absolutePath, sizeBytes: metadata.size };
  }

  async goBack(input: BrowserTabActionInput): Promise<BrowserTabResult> {
    const tab = this.tabsRegistry.assertNavigable(input.tabId);
    if (tab.sticky) throw new AppError("NAVIGATION_BLOCKED", "Sticky tabs cannot change history.");
    await this.selectBrowserTab(tab);
    await this.beginNavigation(tab.tabId, "go-back");
    const response = await this.driver.goBack();
    this.updateSelectedTab(tab.tabId, response);
    const updated = this.updateRequestedUrl(tab.tabId);
    await this.checkpoint();
    return { tab: updated };
  }

  async goForward(input: BrowserTabActionInput): Promise<BrowserTabResult> {
    const tab = this.tabsRegistry.assertNavigable(input.tabId);
    if (tab.sticky) throw new AppError("NAVIGATION_BLOCKED", "Sticky tabs cannot change history.");
    await this.selectBrowserTab(tab);
    await this.beginNavigation(tab.tabId, "go-forward");
    const response = await this.driver.goForward();
    this.updateSelectedTab(tab.tabId, response);
    const updated = this.updateRequestedUrl(tab.tabId);
    await this.checkpoint();
    return { tab: updated };
  }

  async closeTab(input: BrowserCloseTabInput): Promise<BrowserActionResult> {
    const tab = this.tabsRegistry.assertClosable(input.tabId);
    const selected = await this.selectBrowserTab(tab, undefined, false);
    await this.driver.closeTab(selected.index);
    this.tabsRegistry.remove(tab.tabId);
    this.bindings.delete(tab.tabId);
    this.unifiedTabs.delete(tab.tabId);
    this.taskRegistry.detachTab(tab.tabId);
    this.interactionContext.discardReferences(tab.tabId);
    await this.checkpoint();
    return { tabId: tab.tabId, completed: true };
  }

  async finishTask(
    input: BrowserFinishTaskInput,
    context: OperationContext = {},
  ): Promise<BrowserFinishTaskResult> {
    return this.withLifecycleLock(async () => {
      if (input.keepOpen === true) {
        throw new AppError(
          "BROWSER_OPERATION_MODE_UNSUPPORTED",
          "keepOpen is supported only by personal browser mode.",
        );
      }
      const resolved = this.taskRegistry.resolveScoped(input.taskId, context, true);
      if (resolved.state === "finished") {
        this.telemetry?.record({
          event: "browser_task_finish_replayed",
          status: "allowed",
          taskRef: this.telemetry.reference("task", resolved.taskId),
          taskState: "finished",
          closedTabs: 0,
          browserClosed: !this.driver.isConnected(),
        });
        return {
          completed: true,
          taskId: resolved.taskId,
          closedTabs: 0,
          closedTabIds: [],
          browserClosed: !this.driver.isConnected(),
        };
      }

      if (this.hasLongLivedTaskActivity(resolved.taskId)) {
        throw new AppError(
          "TASK_SUSPENDED",
          "The browser task has an active trace or video and cannot be finalized yet.",
        );
      }
      const task = this.taskRegistry.beginFinish(resolved.taskId, context);
      try {
        await this.waitForTaskLeases(task.taskId, context);
        const tabs = task.tabIds
          .map((tabId) => this.tabsRegistry.list().find((tab) => tab.tabId === tabId))
          .filter((tab): tab is BrowserTab => tab !== undefined);
        for (const tab of tabs) this.navigationCache.record(tab, { closed: true });
        await this.navigationCache.save().catch(() => undefined);

        for (const tab of tabs) {
          if (this.driver.isConnected()) {
            try {
              const selected = await this.selectBrowserTab(tab, undefined, false);
              await this.driver.closeTab(selected.index);
            } catch (error) {
              if (!(error instanceof AppError) || !["TAB_NOT_FOUND", "TAB_NOT_OWNED", "BROWSER_DISCONNECTED"].includes(error.code)) {
                throw error;
              }
            }
          }
          this.sessionState.discardTaskTab(tab.tabId);
        }

        this.confirmations.discardTabs(task.tabIds);
        this.revokeTaskSiteGrants(task.taskId);
        this.activeTraceTasks.delete(task.taskId);
        this.activeVideoTasks.delete(task.taskId);
        this.taskRegistry.completeFinish(task.taskId);
        await this.checkpoint();

        const browserClosed = await this.closeIdleBrowserContext();
        if (!browserClosed) this.scheduleContextIdleShutdown();
        this.telemetry?.record({
          event: "browser_task_finished",
          status: "allowed",
          taskRef: this.telemetry.reference("task", task.taskId),
          taskState: "finished",
          closedTabs: tabs.length,
          browserClosed,
        });
        return {
          completed: true,
          taskId: task.taskId,
          closedTabs: tabs.length,
          closedTabIds: tabs.map((tab) => tab.tabId),
          browserClosed,
        };
      } catch (error) {
        this.taskRegistry.restoreAfterFailedFinalization(task.taskId);
        await this.checkpoint().catch(() => undefined);
        throw error;
      }
    });
  }

  async download(input: BrowserDownloadInput): Promise<BrowserDownloadResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    await this.selectBrowserTab(tab);
    return this.fileTransfers.download(input, {
      tab,
      resolveReference: (ref) =>
        this.interactionContext.requireReference(tab.tabId, ref),
    });
  }

  async upload(input: BrowserUploadInput): Promise<BrowserUploadResult> {
    const tab = this.tabsRegistry.assertMcpOwned(input.tabId);
    if (this.isBusinessReadOnlyTab(tab)) {
      throw new AppError(
        "ACTION_BLOCKED_BY_POLICY",
        "Business read-only policy blocks file uploads.",
      );
    }
    await this.selectBrowserTab(tab);
    return this.fileTransfers.upload(input, {
      tab,
      resolveReference: (ref) =>
        this.interactionContext.requireReference(tab.tabId, ref),
      authorizeUpload: (target) =>
        this.authorizeAction(
          input.confirmationId,
          this.interactionContext.prepareConfirmation(
            tab,
            "upload-file",
            "upload",
            target,
          ),
        ),
    });
  }

  async console(input: BrowserConsoleInput): Promise<BrowserConsoleResult> {
    const tab = await this.selectAdvancedTab(input.tabId, "console");
    return { tabId: tab.tabId, ...(await this.advancedDiagnostics.console(input)) };
  }

  async networkList(
    input: BrowserNetworkListInput,
  ): Promise<BrowserNetworkResult> {
    const tab = await this.selectAdvancedTab(input.tabId, "networkList");
    return {
      tabId: tab.tabId,
      ...(await this.advancedDiagnostics.networkList(input)),
    };
  }

  async networkInspect(
    input: BrowserNetworkInspectInput,
  ): Promise<BrowserNetworkResult> {
    const tab = await this.selectAdvancedTab(input.tabId, "networkInspect");
    return {
      tabId: tab.tabId,
      ...(await this.advancedDiagnostics.networkInspect(input)),
    };
  }

  async traceStart(input: BrowserTraceInput): Promise<BrowserTraceStartResult> {
    this.assertNoCredentialAuthentication("trace");
    const tab = await this.selectAdvancedTab(input.tabId, "traceStart");
    this.assertNoCredentialAuthentication("trace");
    const activityId = this.diagnosticActivityId(tab.tabId);
    this.activeTraceTasks.add(activityId);
    try {
      return {
        tabId: tab.tabId,
        ...(await this.advancedDiagnostics.traceStart()),
      };
    } catch (error) {
      this.activeTraceTasks.delete(activityId);
      throw error;
    }
  }

  async traceStop(input: BrowserTraceInput): Promise<BrowserTraceStopResult> {
    const tab = await this.selectAdvancedTab(input.tabId, "traceStop", false);
    const result = { tabId: tab.tabId, ...(await this.advancedDiagnostics.traceStop()) };
    this.activeTraceTasks.delete(this.diagnosticActivityId(tab.tabId));
    return result;
  }

  async videoStart(
    input: BrowserVideoStartInput,
  ): Promise<BrowserVideoStartResult> {
    this.assertNoCredentialAuthentication("video");
    const tab = await this.selectAdvancedTab(input.tabId, "videoStart");
    this.assertNoCredentialAuthentication("video");
    const activityId = this.diagnosticActivityId(tab.tabId);
    this.activeVideoTasks.add(activityId);
    try {
      return {
        tabId: tab.tabId,
        ...(await this.advancedDiagnostics.videoStart(input)),
      };
    } catch (error) {
      this.activeVideoTasks.delete(activityId);
      throw error;
    }
  }

  async videoStop(
    input: BrowserVideoStopInput,
  ): Promise<BrowserVideoStopResult> {
    const tab = await this.selectAdvancedTab(input.tabId, "videoStop", false);
    const result = { tabId: tab.tabId, ...(await this.advancedDiagnostics.videoStop()) };
    this.activeVideoTasks.delete(this.diagnosticActivityId(tab.tabId));
    return result;
  }

  async pdf(input: BrowserPdfInput): Promise<BrowserPdfResult> {
    const tab = await this.selectAdvancedTab(input.tabId, "pdf");
    return { tabId: tab.tabId, ...(await this.advancedDiagnostics.pdf(input)) };
  }

  async diagnostics(
    input: BrowserDiagnosticsInput,
  ): Promise<BrowserDiagnosticsResult> {
    const tab = await this.selectAdvancedTab(input.tabId, "diagnostics");
    return {
      tabId: tab.tabId,
      ...(await this.advancedDiagnostics.diagnostics(input)),
    };
  }

  async checkpoint(): Promise<void> {
    return this.sessionState.checkpoint();
  }

  acquireOperationLease(
    operation: BrowserOperation,
    input: Record<string, unknown>,
    context: OperationContext = {},
  ): BrowserTaskLease {
    const tabId = typeof input.tabId === "string" ? input.tabId : undefined;
    if (!tabId || ["open", "tabs", "connect", "finishTask", "status"].includes(operation)) {
      return { taskId: "unscoped", release: () => undefined };
    }
    const task = this.taskRegistry.assertTabAccess(tabId, context);
    const lease = this.taskRegistry.acquireForTask(task.taskId, context);
    try {
      if (operationRequiresPrivateGrant(operation)) {
        this.requireTabSiteGrant(task, tabId);
      }
      this.connectionTaskId = lease.taskId;
      return lease;
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    this.retireBrowserOnlyFrame();
    this.shutdownRequested = true;
    if (this.taskReaperTimer) clearInterval(this.taskReaperTimer);
    if (this.contextIdleTimer) clearTimeout(this.contextIdleTimer);
    this.taskReaperTimer = undefined;
    this.contextIdleTimer = undefined;
    this.recoveryRequired = false;
    try {
      await this.driver.close();
    } finally {
      this.state = "disconnected";
      this.sessionState.transition("disconnected");
      await this.checkpoint();
    }
  }

  private async captureDirectSnapshotSelected(
    tabId: string,
    knownRevision?: number,
    forceFull = false,
    actionMs = 0,
    context: OperationContext = {},
  ): Promise<BrowserSnapshotResult> {
    if (!isDirectPlaywrightDriver(this.driver)) {
      return this.captureSnapshotSelected(tabId);
    }
    const snapshotStarted = performance.now();
    await this.stabilizeSelectedPage(context);
    const captured = await this.driver.captureSemanticSnapshot({
      ...(knownRevision === undefined ? {} : { knownRevision }),
      ...(forceFull ? { forceFull: true } : {}),
    });
    const snapshotMs = elapsedMs(snapshotStarted);
    const page = this.driver.currentPage();
    const url = normalizeUrl(page.url());
    const title = await page.title().catch(() => "");
    const tab = this.tabsRegistry.touch(tabId, { url, title });
    const binding = this.bindings.get(tabId);
    if (binding) {
      this.bindings.set(tabId, { ...binding, url, title });
      this.tabBindings.syncUnifiedTab(tabId);
    }
    const refs = captured.referenceMode === "replace"
      ? this.interactionContext.captureReferences(tabId, captured.fullContent)
      : captured.referenceMode === "merge"
        ? this.interactionContext.mergeReferences(tabId, captured.fullContent)
        : this.interactionContext.currentReferences(tabId);
    const state = captured.update;
    const content = knownRevision === undefined || state.kind === "full"
      ? captured.fullContent
      : state.snapshot ?? "";
    const timing: BrowserOperationTiming = {
      actionMs,
      snapshotMs,
      totalMs: actionMs + snapshotMs,
    };
    return {
      tabId,
      url: tab.url ?? "about:blank",
      ...(tab.title === undefined ? {} : { title: tab.title }),
      content,
      refs,
      state,
      timing,
    };
  }

  supportsLiveView(): boolean {
    return isDirectPlaywrightDriver(this.driver) && !this.shutdownRequested;
  }

  async beginViewerControl(taskId: string, tabId: string, ownerScope: string): Promise<BrowserUserControlHandle> {
    if (!this.supportsLiveView() || !isDirectPlaywrightDriver(this.driver) ||
        this.activeTraceTasks.size || this.activeVideoTasks.size || this.credentialActiveTabs.size) {
      throw new AppError("TASK_SUSPENDED", "Stop diagnostic recording before manual authentication.");
    }
    const context = { ownerScope };
    const task = this.taskRegistry.assertTabAccess(tabId, context);
    if (task.taskId !== taskId) throw new AppError("TASK_NOT_FOUND", "Manual control is unavailable.");
    const tab = this.tabsRegistry.assertMcpOwned(tabId);
    if (this.sitePolicies.classify(normalizeUrl(tab.lockedUrl ?? tab.url ?? "about:blank")).kind !== "public") {
      throw new AppError("ACTION_BLOCKED_BY_POLICY", "Manual control is not available for restricted private sites.");
    }
    const binding = this.bindings.get(tabId);
    if (!binding) throw new AppError("STALE_TAB_ID", "Manual control is unavailable.");
    const lease = this.taskRegistry.acquireForTask(taskId, context);
    try {
      this.interactionContext.clearReferences();
      this.confirmations.discardTabs(this.tabsRegistry.list().map((item) => item.tabId));
      const handle = this.driver.beginViewerControl(binding.remoteTabId, () => this.retireBrowserOnlyFrame());
      const renew = () => this.taskRegistry.acquireForTask(taskId, context).release();
      return {
        renew,
        input: async (event) => {
          renew();
          await handle.input(event);
        },
        release: async () => {
          await handle.release();
          this.interactionContext.clearReferences();
          this.confirmations.discardTabs(this.tabsRegistry.list().map((item) => item.tabId));
          lease.release();
        },
      };
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  async liveFrame(
    taskId: string,
    tabId: string,
    afterSeq: number,
    ownerScope?: string,
  ): Promise<BrowserLiveFrame | null> {
    const task = this.taskRegistry.taskForTab(tabId);
    if (!task || task.taskId !== taskId ||
        !["active", "suspended"].includes(task.state) ||
        task.expiresAt <= new Date().toISOString() ||
        (ownerScope !== undefined && task.ownerScopeHash !== hashOwnerScope(ownerScope))) {
      throw new AppError("TASK_NOT_FOUND", "The browser live view is unavailable.");
    }
    this.tabsRegistry.assertMcpOwned(tabId);
    const binding = this.bindings.get(tabId);
    if (!binding || !isDirectPlaywrightDriver(this.driver)) {
      throw new AppError("STALE_TAB_ID", "The browser live view is unavailable.");
    }
    return this.driver.liveFrame(binding.remoteTabId, afterSeq);
  }

  private async withActionState(
    tabId: string,
    knownRevision: number | undefined,
    actionMs: number,
    context: OperationContext = {},
  ): Promise<BrowserActionResult> {
    if (!isDirectPlaywrightDriver(this.driver)) {
      return { tabId, completed: true };
    }
    const snapshot = await this.captureDirectSnapshotSelected(
      tabId,
      knownRevision,
      false,
      actionMs,
      context,
    );
    return {
      tabId,
      completed: true,
      state: snapshot.state!,
      timing: snapshot.timing!,
    };
  }

  private async withTabState(
    result: BrowserTabResult,
    knownRevision: number | undefined,
    actionMs: number,
    context: OperationContext = {},
  ): Promise<BrowserTabResult> {
    if (!isDirectPlaywrightDriver(this.driver)) return result;
    const snapshot = await this.captureDirectSnapshotSelected(
      result.tab.tabId,
      knownRevision,
      false,
      actionMs,
      context,
    );
    return {
      ...result,
      tab: this.tabsRegistry.assertMcpOwned(result.tab.tabId),
      state: snapshot.state,
      timing: snapshot.timing,
    };
  }

  private async captureSnapshotSelected(tabId: string): Promise<BrowserSnapshotResult> {
    const snapshot = await this.pageRead.captureSnapshot(tabId);
    return {
      tabId,
      url: snapshot.tab.url ?? "about:blank",
      ...(snapshot.tab.title === undefined ? {} : { title: snapshot.tab.title }),
      content: snapshot.content,
      refs: snapshot.refs,
    };
  }

  private async waitSelected(
    tabId: string,
    input: Pick<BrowserWaitInput, "timeoutMs" | "text" | "ref">,
  ): Promise<void> {
    return this.pageRead.wait(tabId, input);
  }

  private async extractSelected(
    tabId: string,
    input: Pick<BrowserExtractInput, "ref" | "selector" | "format" | "completion">,
    context: OperationContext = {},
  ): Promise<BrowserCompletedExtraction> {
    const format = input.format ?? "text";
    const targeted = input.ref !== undefined || input.selector !== undefined;
    if (targeted || !isDirectPlaywrightDriver(this.driver)) {
      await this.stabilizeSelectedPage(context);
      const value = await this.pageRead.extract(input);
      return {
        value,
        completeness: {
          status: targeted ? "complete" : "partial",
          reason: targeted ? "targeted" : "visible-only",
          mode: "visible",
          pages: 1,
          scrolls: 0,
          bytes: extractionValueBytes(value),
        },
      };
    }

    const directDriver = this.driver;
    const service = new BrowserExtractionCompletenessService({
      probe: (currentFormat) => directDriver.probeExtraction(currentFormat),
      advanceScroll: () => directDriver.advanceExtractionScroll(),
      stabilize: () => this.stabilizeSelectedPage(context),
      read: (currentFormat) => this.pageRead.extract({ format: currentFormat }),
      navigateNext: (url) => this.navigateExtractionNext(tabId, url, context),
    });
    const result = await service.extract({
      format,
      mode: input.completion ?? "document",
      maxScrolls: this.config.extractionMaxScrolls ?? 24,
      maxPages: this.config.extractionMaxPages ?? 5,
      maxBytes: this.config.extractionMaxBytes ?? 8 * 1024 * 1024,
      timeoutMs: this.extractionTimeoutMs(context),
      noProgressLimit: this.config.extractionNoProgressLimit ?? 2,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    });
    this.recordExtractionCompleteness(result.completeness, "page");
    return result;
  }

  private async extractFrameSelected(
    input: BrowserFrameExtractInput,
    context: OperationContext = {},
  ): Promise<BrowserCompletedExtraction> {
    const format = input.format ?? "text";
    if (input.selector !== undefined || !isDirectPlaywrightDriver(this.driver)) {
      await this.stabilizeSelectedPage(context, input.frame);
      const extracted = await this.frameOperations.extract(input);
      return {
        value: extracted.value,
        completeness: {
          status: input.selector === undefined ? "partial" : "complete",
          reason: input.selector === undefined ? "visible-only" : "targeted",
          mode: "visible",
          pages: 1,
          scrolls: 0,
          bytes: extractionValueBytes(extracted.value),
        },
      };
    }

    const directDriver = this.driver;
    const service = new BrowserExtractionCompletenessService({
      probe: (currentFormat) => directDriver.probeExtraction(currentFormat, input.frame),
      advanceScroll: () => directDriver.advanceExtractionScroll(input.frame),
      stabilize: () => this.stabilizeSelectedPage(context, input.frame),
      read: async (currentFormat) => (
        await this.frameOperations.extract({
          ...input,
          format: currentFormat,
        })
      ).value,
    });
    const result = await service.extract({
      format,
      mode: input.completion ?? "document",
      maxScrolls: this.config.extractionMaxScrolls ?? 24,
      maxPages: 1,
      maxBytes: this.config.extractionMaxBytes ?? 8 * 1024 * 1024,
      timeoutMs: this.extractionTimeoutMs(context),
      noProgressLimit: this.config.extractionNoProgressLimit ?? 2,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    });
    this.recordExtractionCompleteness(result.completeness, "frame");
    return result;
  }

  private async navigateExtractionNext(
    tabId: string,
    nextUrl: string,
    context: OperationContext,
  ): Promise<boolean> {
    const current = this.tabsRegistry.assertMcpOwned(tabId);
    if (!current.url) return false;
    let currentUrl: URL;
    let targetUrl: URL;
    try {
      currentUrl = new URL(current.url);
      targetUrl = new URL(nextUrl, current.url);
    } catch {
      return false;
    }
    if (
      !["http:", "https:"].includes(targetUrl.protocol) ||
      targetUrl.origin !== currentUrl.origin ||
      targetUrl.username !== "" ||
      targetUrl.password !== ""
    ) {
      return false;
    }
    try {
      this.tabsRegistry.assertNavigable(tabId, targetUrl.href);
    } catch {
      return false;
    }
    await this.navigate(
      {
        tabId,
        url: targetUrl.href,
        waitUntil: "domcontentloaded",
      },
      context,
    );
    return true;
  }

  private extractionTimeoutMs(context: OperationContext): number {
    const configured = this.config.extractionTimeoutMs ?? 20_000;
    if (context.deadline === undefined) return configured;
    return Math.max(
      1,
      Math.min(configured, remainingOperationTimeMs(context.deadline)),
    );
  }

  private recordExtractionCompleteness(
    completeness: BrowserCompletedExtraction["completeness"],
    scope: "page" | "frame",
  ): void {
    this.telemetry?.record({
      event: "browser_extraction_completeness",
      status: completeness.status,
      reason: completeness.reason,
      extractionScope: scope,
      extractionMode: completeness.mode,
      extractionPages: completeness.pages,
      extractionScrolls: completeness.scrolls,
      extractionBytes: completeness.bytes,
      paginationAvailable: completeness.paginationAvailable ?? false,
    });
  }

  private async stabilizeSelectedPage(
    context: OperationContext = {},
    frameName?: string,
  ): Promise<void> {
    if (!isDirectPlaywrightDriver(this.driver)) return;
    const startedAt = performance.now();
    const remainingMs = context.deadline === undefined
      ? PAGE_STABILIZATION_MAX_MS
      : remainingOperationTimeMs(context.deadline);
    const timeoutMs = Math.max(
      1,
      Math.min(PAGE_STABILIZATION_MAX_MS, remainingMs),
    );
    try {
      const result = frameName === undefined
        ? await this.driver.stabilizePage({
            timeoutMs,
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          })
        : await this.driver.stabilizeFrame(frameName, {
            timeoutMs,
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          });
      this.telemetry?.record({
        event: "browser_page_stabilization",
        status: result.status,
        stabilizationScope: frameName === undefined ? "page" : "frame",
        durationMs: result.elapsedMs,
        stabilizationSamples: result.samples,
        pendingRelevantRequests: result.pendingRelevantRequests,
        unreadyFrames: result.unreadyFrames,
      });
    } catch (error) {
      this.telemetry?.record({
        event: "browser_page_stabilization",
        status: "error",
        stabilizationScope: frameName === undefined ? "page" : "frame",
        reason: error instanceof AppError ? error.code : "INTERNAL_ERROR",
        durationMs: elapsedMs(startedAt),
      });
      throw error;
    }
  }

  private async recordNavigation(tab: BrowserTab): Promise<void> {
    if (!this.navigationCache.record(tab)) return;
    await this.navigationCache.save().catch(() => undefined);
  }

  private async selectAdvancedTab(
    tabId: string,
    operation: BrowserAdvancedOperation,
    enforcePrivateGrant = true,
  ): Promise<BrowserTab> {
    const tab = this.tabsRegistry.assertMcpOwned(tabId);
    await this.ensureConnection();
    assertBrowserOperationAllowed(
      operation,
      this.session.mode,
      this.driver,
    );
    await this.selectBrowserTab(tab, undefined, enforcePrivateGrant);
    return tab;
  }

  private async ensureConnection(taskId?: string): Promise<void> {
    if (taskId) this.connectionTaskId = taskId;
    if (this.shutdownRequested) {
      throw new AppError("BROWSER_DISCONNECTED", "The Browser Worker runtime has been shut down.");
    }
    if (this.isReady()) return;

    if (this.connectPromise) {
      if (this.recoveryInProgress) {
        this.recoveryMetrics.recoveryContentionCount += 1;
      }
      return this.connectPromise;
    }

    const requiresRecovery =
      this.recoveryRequired || this.state === "connected";
    const operation = requiresRecovery
      ? this.recoverUsableContext()
      : this.connectInternal();
    this.connectPromise = operation.finally(() => {
      this.connectPromise = undefined;
    });
    return this.connectPromise;
  }

  private driverHasUsablePage(): boolean {
    return this.driver.hasUsablePage?.() ?? this.driver.isConnected();
  }

  private async recoverUsableContext(): Promise<void> {
    const startedAt = performance.now();
    const wasConnected = this.driver.isConnected();
    const bindingsBefore = new Map(
      [...this.bindings].map(([tabId, binding]) => [
        tabId,
        binding.remoteTabId,
      ]),
    );
    this.recoveryInProgress = true;
    this.recoveryMetrics.zeroPageDetections += 1;
    this.recoveryMetrics.contextRecoveriesAttempted += 1;
    this.recoveryMetrics.staleReferencesRemoved +=
      this.interactionContext.clearReferences();
    this.confirmations.clear();

    let contextRestarted = !wasConnected;
    let recoveryStatus: "allowed" | "error" = "error";
    let pagesRecreated = 0;
    this.telemetry?.record({
      event: "browser_context_recovery_started",
      status: "started",
      contextRestarted,
    });
    try {
      try {
        await this.connectInternal();
      } catch (firstError) {
        if (!wasConnected) throw firstError;
        contextRestarted = true;
        await this.driver.close().catch(() => undefined);
        this.state = "disconnected";
        this.sessionState.transition("disconnected");
        await this.connectInternal();
      }

      if (!this.isReady()) {
        throw new AppError(
          "BROWSER_CONTEXT_RECOVERY_FAILED",
          "The browser context recovery completed without a usable page.",
        );
      }

      const recoveredTabs = await this.driver.listTabs();
      pagesRecreated = recoveredTabs.filter((tab) => !tab.crashed).length;
      this.recoveryMetrics.pagesRecreated += pagesRecreated;
      if (contextRestarted) {
        this.recoveryMetrics.contextsRestarted += 1;
      }
      this.recoveryRequired = false;
      this.recoveryMetrics.contextRecoveriesSucceeded += 1;
      recoveryStatus = "allowed";
    } catch (error) {
      this.recoveryMetrics.contextRecoveriesFailed += 1;
      throw new AppError(
        "BROWSER_CONTEXT_RECOVERY_FAILED",
        "The Browser Worker could not restore a usable browser context.",
        { cause: error },
      );
    } finally {
      let staleBindingsRemoved = 0;
      for (const [tabId, remoteTabId] of bindingsBefore) {
        const current = this.bindings.get(tabId);
        if (!current || current.remoteTabId !== remoteTabId) {
          this.recoveryMetrics.staleBindingsRemoved += 1;
          staleBindingsRemoved += 1;
        }
      }
      const durationMs = elapsedMs(startedAt);
      this.recoveryMetrics.recoveryDurationMs += durationMs;
      this.recoveryInProgress = false;
      this.telemetry?.record({
        event: "browser_context_recovery_completed",
        status: recoveryStatus,
        ...(recoveryStatus === "error" ? { reason: "BROWSER_CONTEXT_RECOVERY_FAILED" } : {}),
        durationMs,
        contextRestarted,
        pagesRecreated,
        staleBindingsRemoved,
      });
    }
  }

  private async connectInternal(): Promise<void> {
    this.state = "connecting";
    this.sessionState.transition("starting");
    await this.checkpoint();
    try {
      this.syncPrivateOriginActivation();
      await this.connectionBootstrap.connect();
      for (const tab of this.tabsRegistry.list()) {
        if (tab.taskId) this.taskRegistry.attachExistingTab(tab.taskId, tab.tabId);
      }
      this.state = "connected";
      this.disconnectedReady = true;
      this.sessionState.transition("connected");
      await this.checkpoint();
    } catch (error) {
      this.disconnectedReady = false;
      this.state = "disconnected";
      this.sessionState.transition("failed");
      await Promise.allSettled([this.driver.close()]);
      await this.checkpoint();
      throw error;
    }
  }


  private startTaskReaper(): void {
    const intervalMs = this.config.taskReaperIntervalMs ?? 30_000;
    this.taskReaperTimer = setInterval(() => {
      this.syncPrivateOriginActivation();
      void this.reapExpiredTasks().catch(() => undefined);
    }, intervalMs);
    this.taskReaperTimer.unref?.();
  }

  private async reapExpiredTasks(): Promise<void> {
    if (this.shutdownRequested) return;
    const candidates = this.taskRegistry.expiredCandidates();
    if (candidates.length === 0) return;
    await this.withLifecycleLock(async () => {
      let changed = false;
      for (const candidate of candidates) {
        if (
          this.confirmations.hasPendingTabs(candidate.tabIds) ||
          this.hasLongLivedTaskActivity(candidate.taskId)
        ) {
          continue;
        }
        const task = this.taskRegistry.beginExpiration(candidate.taskId);
        if (!task) continue;
        const tabs = task.tabIds
          .map((tabId) => this.tabsRegistry.list().find((tab) => tab.tabId === tabId))
          .filter((tab): tab is BrowserTab => tab !== undefined);
        try {
          for (const tab of tabs) {
            if (this.driver.isConnected()) {
              try {
                const selected = await this.selectBrowserTab(tab, undefined, false);
                await this.driver.closeTab(selected.index);
              } catch (error) {
                if (!(error instanceof AppError) || !["TAB_NOT_FOUND", "TAB_NOT_OWNED", "BROWSER_DISCONNECTED"].includes(error.code)) {
                  throw error;
                }
              }
            }
            this.sessionState.discardTaskTab(tab.tabId);
          }
          this.confirmations.discardTabs(task.tabIds);
          this.revokeTaskSiteGrants(task.taskId);
          this.taskRegistry.markExpired(task.taskId);
          this.telemetry?.record({
            event: "browser_task_expired",
            status: "allowed",
            taskRef: this.telemetry.reference("task", task.taskId),
            taskState: "expired",
            closedTabs: tabs.length,
          });
          changed = true;
        } catch (error) {
          this.taskRegistry.restoreAfterFailedFinalization(task.taskId);
          throw error;
        }
      }
      if (!changed) return;
      await this.checkpoint();
      this.scheduleContextIdleShutdown();
    });
  }

  private observeTabSelection(
    taskId: string,
    tab: BrowserTab,
    selection: "exact" | "recycled" | "created",
    cache: "hit" | "miss" | "not_applicable",
    navigated: boolean,
  ): void {
    if (!this.telemetry) return;
    this.telemetry.record({
      event: "browser_tab_selection",
      selection,
      cache,
      navigated,
      taskRef: this.telemetry.reference("task", taskId),
      tabRef: this.telemetry.reference("tab", tab.tabId),
      tabLifecycle: tab.lifecycle ?? "unknown",
      reusable: tab.reusable,
      protected: tab.protected,
      sticky: tab.sticky,
    });
  }

  private hasLongLivedTaskActivity(taskId: string): boolean {
    return this.activeTraceTasks.has(taskId) || this.activeVideoTasks.has(taskId);
  }

  private scheduleContextIdleShutdown(): void {
    if (this.contextIdleTimer || this.shutdownRequested) return;
    const hasActiveTask = this.taskRegistry.snapshot().some((task) =>
      (task.state === "active" || task.state === "suspended") && task.tabIds.length > 0,
    );
    if (hasActiveTask) return;
    const delayMs = this.config.contextIdleShutdownMs ?? 60_000;
    this.contextIdleTimer = setTimeout(() => {
      this.contextIdleTimer = undefined;
      void this.withLifecycleLock(async () => {
        const closed = await this.closeIdleBrowserContext();
        if (!closed) return;
        this.telemetry?.record({
          event: "browser_context_idle_closed",
          status: "allowed",
        });
      }).catch(() => undefined);
    }, delayMs);
    this.contextIdleTimer.unref?.();
  }

  private async closeIdleBrowserContext(): Promise<boolean> {
    const hasActiveTaskTabs = this.taskRegistry.snapshot().some((task) =>
      (task.state === "active" || task.state === "suspended") && task.tabIds.length > 0,
    );
    if (hasActiveTaskTabs || this.tabsRegistry.list().length > 0 || !this.driver.isConnected()) {
      return false;
    }

    let remoteTabs: Awaited<ReturnType<BrowserDriver["listTabs"]>>;
    try {
      remoteTabs = await this.driver.listTabs();
    } catch {
      return false;
    }
    const onlyDisposableBlankTabs = remoteTabs.every((tab) =>
      !tab.crashed && normalizeUrl(tab.url) === "about:blank",
    );
    if (!onlyDisposableBlankTabs) return false;

    await this.driver.close();
    this.disconnectedReady = true;
    this.state = "disconnected";
    this.sessionState.transition("disconnected");
    await this.checkpoint();
    return true;
  }

  private cancelContextIdleShutdown(): void {
    if (!this.contextIdleTimer) return;
    clearTimeout(this.contextIdleTimer);
    this.contextIdleTimer = undefined;
  }

  private resolvePersistentRestoreTarget(
    tab: BrowserTab,
    targetUrl: string,
  ): {
    url: string;
    allowedOrigins?: string[];
    expiresAt?: string;
  } {
    const classified = this.sitePolicies.classify(targetUrl);
    if (classified.kind === "public") return { url: targetUrl };
    if (classified.kind === "denied" || !classified.policy || !tab.taskId) {
      return { url: "about:blank" };
    }
    const grant = this.siteGrants.grantForTaskSite(
      tab.taskId,
      classified.policy.siteId,
    );
    return grant
      ? {
          url: targetUrl,
          allowedOrigins: grant.allowedOrigins,
          expiresAt: grant.expiresAt,
        }
      : { url: "about:blank" };
  }

  private isBusinessReadOnlyTab(tab: BrowserTab): boolean {
    const classified = this.sitePolicies.classify(
      normalizeUrl(tab.lockedUrl ?? tab.url ?? "about:blank"),
    );
    return classified.kind === "private" &&
      classified.policy?.accessMode === "business-read-only";
  }

  private assertBusinessReadOnlyReference(
    tab: BrowserTab,
    ref: string,
    action: string,
  ): void {
    if (!this.isBusinessReadOnlyTab(tab)) return;
    this.interactionContext.assertBusinessReadOnlyReference(
      tab.tabId,
      ref,
      action,
    );
  }

  private assertBusinessReadOnlyTarget(
    tab: BrowserTab,
    target: string,
    action: string,
    role?: string,
  ): void {
    if (!this.isBusinessReadOnlyTab(tab)) return;
    this.interactionContext.assertBusinessReadOnlyTarget(
      target,
      action,
      role,
    );
  }

  private assertBusinessReadOnlyKey(
    tab: BrowserTab,
    key: string,
    action: string,
  ): void {
    if (!this.isBusinessReadOnlyTab(tab)) return;
    if (!containsBrowserEnterKey(key)) {
      return;
    }
    throw new AppError(
      "ACTION_BLOCKED_BY_POLICY",
      "Business read-only policy blocks " + action + " with Enter.",
    );
  }

  private assertBusinessReadOnlySequence(
    tab: BrowserTab,
    input: BrowserSequenceInput,
  ): void {
    if (!this.isBusinessReadOnlyTab(tab)) return;
    for (const step of input.steps) {
      if (step.action === "click") {
        this.interactionContext.assertBusinessReadOnlyReference(
          tab.tabId,
          step.ref,
          "sequence-click",
        );
      }
      if (step.action === "press") {
        this.assertBusinessReadOnlyKey(tab, step.key, "sequence-press");
      }
    }
  }

  private assertBusinessReadOnlyFrameSequence(
    tab: BrowserTab,
    input: BrowserFrameSequenceInput,
  ): void {
    if (!this.isBusinessReadOnlyTab(tab)) return;
    for (const step of input.steps) {
      if (step.action === "click") {
        this.interactionContext.assertBusinessReadOnlyTarget(
          describeLegacyLocator(step.locator),
          "legacy-sequence-click",
          "legacy-element",
        );
      }
      if (step.action === "press") {
        this.assertBusinessReadOnlyKey(
          tab,
          step.key,
          "legacy-sequence-press",
        );
      }
    }
  }

  private async authenticateAuthorizedSite(
    policy: ReturnType<BrowserSitePolicyRegistry["require"]>,
    taskId: string,
    tabId: string,
    context: OperationContext,
  ): Promise<BrowserSiteAuthenticationOutcome | { status: "interaction-required"; reason: "diagnostic-active" }> {
    if (policy.loginStrategy === "none") return { status: "not-required" };
    if (this.activeTraceTasks.size > 0 || this.activeVideoTasks.size > 0) {
      return { status: "interaction-required", reason: "diagnostic-active" };
    }
    this.retireBrowserOnlyFrame();
    this.credentialActiveTabs.add(tabId);
    this.interactionContext.discardReferences(tabId);
    try {
      return await this.siteAuthentication.authenticate(policy, context.signal);
    } finally {
      this.interactionContext.discardReferences(tabId);
      this.credentialActiveTabs.delete(tabId);
    }
  }

  private assertNoCredentialAuthentication(operation: string): void {
    if (this.credentialActiveTabs.size === 0) return;
    throw new AppError(
      "TASK_SUSPENDED",
      "Cannot start " + operation + " while credential authentication is active.",
    );
  }

  private diagnosticActivityId(tabId: string): string {
    return this.taskRegistry.taskIdForTab(tabId) ?? "tab:" + tabId;
  }

  private requireTargetGrant(
    task: BrowserTask,
    targetUrl: string,
  ): BrowserSiteGrant | undefined {
    const classified = this.sitePolicies.classify(targetUrl);
    if (classified.kind === "denied") {
      throw new AppError(
        "SITE_PRODUCTION_BLOCKED",
        "The requested site origin is permanently blocked by browser policy.",
      );
    }
    if (classified.kind === "public" || !classified.policy) return undefined;
    try {
      return this.siteGrants.requireGrant(task, classified.policy);
    } catch (error) {
      this.syncPrivateOriginActivation();
      throw error;
    }
  }

  private requireTabSiteGrant(task: BrowserTask, tabId: string): void {
    const tab = this.tabsRegistry.list().find((candidate) => candidate.tabId === tabId);
    if (!tab) return;
    this.requireTargetGrant(
      task,
      normalizeUrl(tab.lockedUrl ?? tab.url ?? "about:blank"),
    );
  }

  private applyActivePageGrant(grant: BrowserSiteGrant | undefined): void {
    this.driver.setActivePageAllowedOrigins?.(
      grant?.allowedOrigins ?? [],
      grant?.expiresAt,
    );
    const policy = grant && this.authenticatedSiteKeys.has(
      authenticatedSiteKey(grant.taskId, grant.siteId),
    )
      ? this.sitePolicies.require(grant.siteId)
      : undefined;
    this.driver.setActivePageRequestPolicy?.(policy);
  }

  private async newAuthorizedTab(
    targetUrl: string,
    grant: BrowserSiteGrant,
  ): Promise<BrowserDriverTab[]> {
    if (!this.driver.newTabWithAllowedOrigins) {
      throw new AppError(
        "BROWSER_CAPABILITY_UNSUPPORTED",
        "The active browser driver cannot enforce private-site page authorization.",
      );
    }
    const authenticated = this.authenticatedSiteKeys.has(
      authenticatedSiteKey(grant.taskId, grant.siteId),
    );
    const tabs = await this.driver.newTabWithAllowedOrigins(
      authenticated ? "about:blank" : targetUrl,
      grant.allowedOrigins,
      grant.expiresAt,
    );
    this.applyActivePageGrant(grant);
    if (!authenticated || targetUrl === "about:blank") return tabs;
    await this.driver.navigate({ url: targetUrl });
    return this.driver.listTabs();
  }

  private syncPrivateOriginActivation(): void {
    const expiryByOrigin = new Map<string, number>();
    for (const grant of this.siteGrants.activeGrants()) {
      const expiresAt = Date.parse(grant.expiresAt);
      for (const origin of grant.allowedOrigins) {
        expiryByOrigin.set(
          origin,
          Math.max(expiryByOrigin.get(origin) ?? 0, expiresAt),
        );
      }
    }
    for (const origin of this.sitePolicies.privateOriginValues()) {
      const expiresAt = expiryByOrigin.get(origin);
      if (expiresAt === undefined) {
        this.driver.disablePrivateOrigin?.(origin);
      } else {
        this.driver.enablePrivateOrigin?.(
          origin,
          new Date(expiresAt).toISOString(),
        );
      }
    }
  }

  private revokeTaskSiteGrants(taskId: string): void {
    for (const key of this.authenticatedSiteKeys) {
      if (key.startsWith(taskId + "\u0000")) this.authenticatedSiteKeys.delete(key);
    }
    this.siteGrants.revokeTask(taskId);
    this.siteAuthentication.clearTaskState();
    this.syncPrivateOriginActivation();
  }

  private acquireSemanticRequestPermit(
    tab: BrowserTab,
    descriptors: readonly AuthorizedSiteSemanticActionDescriptor[],
  ): () => void {
    if (descriptors.length === 0) return () => undefined;
    const policy = this.authenticatedPolicyForTab(tab);
    if (!policy?.requestPolicy) return () => undefined;
    if (!descriptors.every((descriptor) =>
      isAuthorizedSiteSemanticActionAllowed(policy, descriptor)
    )) {
      return () => undefined;
    }
    return this.driver.acquireActivePageSemanticRequestPermit?.() ?? (() => undefined);
  }

  private authenticatedPolicyForTab(tab: BrowserTab): AuthorizedSitePolicy | undefined {
    const target = normalizeUrl(tab.lockedUrl ?? tab.url ?? "about:blank");
    const classified = this.sitePolicies.classify(target);
    if (classified.kind !== "private" || !classified.policy) return undefined;
    const taskId = tab.taskId ?? this.taskRegistry.taskIdForTab(tab.tabId);
    if (!taskId) return undefined;
    return this.authenticatedSiteKeys.has(
      authenticatedSiteKey(taskId, classified.policy.siteId),
    )
      ? classified.policy
      : undefined;
  }

  private async withTaskLease<T>(
    taskId: string,
    context: OperationContext,
    operation: () => Promise<T>,
  ): Promise<T> {
    const lease = this.taskRegistry.acquireForTask(taskId, context);
    try {
      return await operation();
    } finally {
      lease.release();
    }
  }

  private requireConnectionTaskId(): string {
    if (this.connectionTaskId) return this.connectionTaskId;
    const task = this.taskRegistry.resolveForOpen(undefined, {});
    this.connectionTaskId = task.taskId;
    return task.taskId;
  }

  private async waitForTaskLeases(
    taskId: string,
    context: OperationContext,
  ): Promise<void> {
    const deadline = context.deadline ? Date.parse(context.deadline.deadlineAt) : Date.now() + 5_000;
    while (this.taskRegistry.leaseCount(taskId) > 0) {
      if (context.signal?.aborted) {
        throw abortSignalError(context.signal, "Browser task finalization was cancelled.");
      }
      if (Date.now() >= deadline) {
        throw new AppError(
          "TASK_SUSPENDED",
          "The browser task still has active operations and cannot be finalized yet.",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  private async withLifecycleLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.lifecycleTail;
    let release!: () => void;
    this.lifecycleTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async reconcileBindings(
    pruneOrphans = false,
    knownRemoteTabs?: readonly BrowserDriverTab[],
  ): Promise<readonly BrowserDriverTab[]> {
    return this.tabSelection.reconcileBindings(
      pruneOrphans,
      knownRemoteTabs,
    );
  }
  private async selectBrowserTab(
    tab: BrowserTab,
    knownRemoteTabs?: readonly BrowserDriverTab[],
    enforcePrivateGrant = true,
  ): Promise<BrowserDriverTab> {
    if (this.credentialActiveTabs.has(tab.tabId)) {
      throw new AppError(
        "TASK_SUSPENDED",
        "The browser tab is temporarily locked for credential authentication.",
      );
    }
    if (enforcePrivateGrant) {
      const task = this.taskRegistry.taskForTab(tab.tabId);
      if (task) {
        const grant = this.requireTargetGrant(
          task,
          normalizeUrl(tab.lockedUrl ?? tab.url ?? "about:blank"),
        );
        this.applyActivePageGrant(grant);
      }
    }
    return this.tabSelection.selectTab(tab, knownRemoteTabs);
  }

  private async beginNavigation(
    tabId: string,
    operation: BrowserNavigationTransition["operation"],
    expectedUrl?: string,
    persist = true,
  ): Promise<void> {
    this.navigationState.begin(tabId, operation, expectedUrl);
    if (persist) await this.checkpoint();
  }

  private updateSelectedTab(
    tabId: string,
    response: BrowserDriverResponse,
    fallbackUrl?: string,
  ): BrowserTab {
    return this.navigationState.updateSelectedTab(tabId, response, fallbackUrl);
  }

  private updateRequestedUrl(
    tabId: string,
    requestedUrl?: string,
  ): BrowserTab {
    const current = this.tabsRegistry.assertMcpOwned(tabId);
    const normalized = normalizeUrl(
      requestedUrl ?? current.url ?? "about:blank",
    );
    const updated = this.tabsRegistry.reconfigureMcp(tabId, {
      requestedUrl: normalized,
    });
    this.tabBindings.syncUnifiedTab(tabId);
    return updated;
  }

  private authorizeAction(
    confirmationId: string | undefined,
    binding: BrowserConfirmationBinding,
  ): void {
    if (confirmationId) {
      this.confirmations.consume(confirmationId, binding);
      return;
    }
    const confirmation = this.confirmations.create(binding);
    throw new AppError(
      "ACTION_REQUIRES_CONFIRMATION",
      `Confirmation required: ${JSON.stringify({ ...confirmation, category: binding.category, action: binding.action, target: binding.target })}`,
    );
  }
}

function findRuntimeSession(
  sessions: readonly BrowserSession[],
  driver: BrowserDriver["kind"],
  profileType: BrowserSession["profileType"],
): BrowserSession | undefined {
  return [...sessions]
    .filter(
      (session) =>
        session.driver === driver &&
        session.profileType === profileType,
    )
    .sort((left, right) => right.lastUsedAt.localeCompare(left.lastUsedAt))[0];
}

function selectRuntimeSession(
  sessions: readonly BrowserSession[],
  driver: BrowserDriver["kind"],
  mode: BrowserOperationMode,
  decision: BrowserEngineSelection,
  config: BrowserWorkerConfig,
): BrowserSession {
  const routing = {
    mode,
    routingReason: decision.reason,
    routingPolicyReason: decision.policyReason,
  };
  const profileType = profileTypeFor(config, driver);
  const existing = findRuntimeSession(sessions, driver, profileType);
  return existing
    ? applyBrowserSessionRouting(
        touchBrowserSession(existing, "disconnected"),
        routing,
      )
    : {
        ...createBrowserSession(driver, new Date().toISOString(), routing),
        profileType,
      };
}

function profileTypeFor(
  _config: BrowserWorkerConfig,
  _driver: BrowserDriver["kind"],
): BrowserSession["profileType"] {
  return "persistent";
}

function requireCurrentTab(tabs: readonly BrowserDriverTab[]): BrowserDriverTab {
  const current = tabs.find((tab) => tab.current);
  if (!current) throw new AppError("TAB_NOT_FOUND", "Playwright did not report a current browser tab.");
  if (current.crashed) throw new AppError("TAB_NOT_FOUND", "The current browser tab has crashed.");
  return current;
}


function cacheResult(
  tab: BrowserTab,
  cached: NavigationCacheLookup | undefined,
): BrowserTabResult {
  return {
    tab,
    ...(cached === undefined
      ? {}
      : { restoredFromCache: true, cacheAgeMs: cached.ageMs }),
  };
}

interface LegacyPolicyBlock {
  kind: "step" | "path";
  index?: number | undefined;
  level?: number | undefined;
  risk: "submit" | "destructive";
  target: string;
}

function parseLegacyPolicyBlock(error: unknown): LegacyPolicyBlock | undefined {
  if (!(error instanceof AppError) || error.code !== "ACTION_BLOCKED_BY_POLICY") {
    return undefined;
  }
  const marker = "Legacy action requires explicit confirmation: ";
  const offset = error.message.indexOf(marker);
  if (offset < 0) return undefined;
  try {
    const parsed = JSON.parse(error.message.slice(offset + marker.length)) as Record<string, unknown>;
    if (
      (parsed.kind !== "step" && parsed.kind !== "path") ||
      (parsed.risk !== "submit" && parsed.risk !== "destructive") ||
      typeof parsed.target !== "string"
    ) {
      return undefined;
    }
    return {
      kind: parsed.kind,
      ...(typeof parsed.index === "number" ? { index: parsed.index } : {}),
      ...(typeof parsed.level === "number" ? { level: parsed.level } : {}),
      risk: parsed.risk,
      target: parsed.target.slice(0, 200),
    };
  } catch {
    return undefined;
  }
}

function describeLegacyLocator(locator: {
  ref?: string | undefined;
  id?: string | undefined;
  name?: string | undefined;
  selector?: string | undefined;
  href?: string | undefined;
  target?: string | undefined;
  text?: string | undefined;
}): string {
  return locator.text ?? locator.id ?? locator.name ?? locator.href ??
    locator.target ?? locator.selector ?? locator.ref ?? "legacy-element";
}

function authenticatedSiteKey(taskId: string, siteId: string): string {
  return taskId + "\u0000" + siteId;
}


function operationRequiresPrivateGrant(operation: BrowserOperation): boolean {
  return ![
    "navigate",
    "closeTab",
    "finishTask",
    "traceStop",
    "videoStop",
  ].includes(operation);
}

function extractionValueBytes(value: unknown): number {
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return 0;
  }
}
function elapsedMs(startedAt: number): number {
  return Math.max(
    0,
    Math.round((performance.now() - startedAt) * 1_000) / 1_000,
  );
}
