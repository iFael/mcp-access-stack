import type { Page } from "playwright";
import { dispatchBrowserOnlyDesktopPageInput } from "./services/browser-only-desktop-page-input.js";
import { bindBrowserOnlyDesktopIpc, matchBrowserOnlyDesktopBinding, type BrowserOnlyDesktopWireRequest,
  bindBrowserOnlySiteOpenReceiver, createBrowserOnlyAuthorityReceiver, createBrowserOnlyOpenedSiteReader,
  createBrowserOnlyPassiveTabsReceiver, createBrowserOnlyPhaseReceiver, projectBrowserOnlyPassiveTabsBinding,
  bindBrowserOnlyPageRetirement, type BrowserOnlyOpenCommand, type BrowserOnlyOpenedSitePorts } from "@vs-code-gpt/shared";
import { loadBrowserWorkerConfig, type BrowserWorkerConfig } from "./config/browser-worker-config.js";
import { B_FRAME_HTTP_TYPE, BrowserWorkerApplication } from "./controllers/browser-worker-application.js";
import { DirectPlaywrightDriver } from "./drivers/direct/direct-playwright-driver.js";
import { createBrowserWorkerHttpServer } from "./infrastructure/browser-worker-http-server.js";
import { BrowserOperationTelemetry } from "./infrastructure/browser-operation-telemetry.js";
import { prepareInstalledVm2SnapSupervisor, type InstalledVm2SnapSupervisor } from "./services/vm2-snap-supervisor-client.js";
import { BrowserRuntime, type BrowserOnlyNativeGroup, type BrowserOnlyPassiveTabBinding } from "./services/browser-runtime.js";

type RuntimeSiteOpener = Parameters<BrowserRuntime["openBrowserOnlyConfiguredSite"]>[2];

export type BrowserOnlyOpenedSiteComposition = (
  config: BrowserWorkerConfig, scope: BrowserOnlyPassiveTabBinding, signal: AbortSignal,
) => Promise<Readonly<{
  driver: DirectPlaywrightDriver;
  group: BrowserOnlyNativeGroup;
  // Opaque identity from the dedicated, protected local profile composition only.
  viewProfileId?: string;
  isCurrent(command: BrowserOnlyOpenCommand): boolean;
  readOwnedPageForDesktop?(remoteId: string, signal: AbortSignal, stillAuthorized: () => boolean): Page | null;
  open: (...input: [...Parameters<RuntimeSiteOpener>, leaseExpiresAtMs: number]) => ReturnType<RuntimeSiteOpener>;
}> | null>;

type BrowserOnlyLocalSite = NonNullable<Awaited<ReturnType<BrowserOnlyOpenedSiteComposition>>>;

/** Assemble the existing inherited IPC and private HTTP data endpoint.
 * Only a trusted process-local composition can add site opening. */
export function createBrowserOnlyInheritedWorkerData(
  config: BrowserWorkerConfig, bound: BrowserRuntime, browserOnlyPassiveTabs: BrowserOnlyPassiveTabBinding,
  lifetime: AbortSignal, local?: BrowserOnlyLocalSite | null, telemetry?: BrowserOperationTelemetry,
  nativeRetirement?: Readonly<{ begin(): void; finish(): void }>,
) {
  let stopSite: (() => void) | undefined;
  let stopTabs: (() => void) | null = null;
  let stopPhase: (() => void) | null = null;
  let stopDesktop: (() => void) | null = null;
  let stopRetirement: (() => void) | undefined;
  // No caller-visible configuration activates site authority. An ordinary
  // installed child can be ready for IPC while all frame offers fail closed.
  let opened: Readonly<{
    admission: NonNullable<ReturnType<BrowserOnlyOpenedSitePorts["resolveAuthorizedOpen"]>>;
    receipt: NonNullable<ReturnType<BrowserOnlyOpenedSitePorts["readOpenedSite"]>>;
    command: BrowserOnlyOpenCommand;
    confirmRetirement?(): Promise<boolean>;
  }> | undefined;
  const selected = createBrowserOnlyOpenedSiteReader(browserOnlyPassiveTabs, lifetime, local ? {
    readOpenedSite: () => opened?.receipt ?? null,
    resolveAuthorizedOpen: id => opened && opened.command.operationId === id && local.isCurrent(opened.command)
      ? opened.admission : null,
    readLocalSelection: () => bound.readBrowserOnlyOpenedSitePage(),
  } : undefined);
  if (local) {
    const pinned = (candidate: BrowserOnlyOpenCommand) => candidate.ownerUserId === browserOnlyPassiveTabs.ownerScope &&
      candidate.sessionId === browserOnlyPassiveTabs.sessionId && candidate.taskId === browserOnlyPassiveTabs.taskId &&
      !lifetime.aborted && Date.now() < candidate.leaseExpiresAtMs && local.isCurrent(candidate);
    stopSite = bindBrowserOnlySiteOpenReceiver(process, lifetime, pinned, async (command, live) => {
      const openedTab = await bound.openBrowserOnlyConfiguredSite(command, live, (policy, signal, stillAuthorized) =>
        local.open(policy, signal, () => pinned(command) && stillAuthorized(), command.leaseExpiresAtMs));
      if (!openedTab || !pinned(command) || live.aborted) return null;
      const { selection } = openedTab;
      const issued = { operationId: command.operationId, siteId: command.siteId,
        ownerScope: selection.ownerScope, taskId: selection.taskId, sessionId: selection.sessionId };
      opened = Object.freeze({ command,
        admission: Object.freeze({ ...issued, expiresAtMs: command.leaseExpiresAtMs, ended: live }),
        receipt: Object.freeze({ ...issued, tabId: selection.tabId, selectionRevision: selection.selectionRevision, ended: selection.ended }),
        ...(openedTab.confirmRetirement ? { confirmRetirement: openedTab.confirmRetirement } : {}),
      });
      if (!selected()) return null;
      return { tabId: openedTab.result.tab.tabId, selectionRevision: selection.selectionRevision, tab: openedTab.result.tab };
    });
    if (nativeRetirement) stopRetirement = bindBrowserOnlyPageRetirement(process, lifetime, candidate => {
      const current = opened;
      if (!current?.confirmRetirement || !current.command.originSha256 || !pinned(current.command) ||
          current.admission.ended.aborted || current.receipt.ended.aborted || !selected()) return null;
      const { expiresAtMs: _openDeadline, originSha256, ...binding } = current.command;
      const { tabId, selectionRevision } = current.receipt;
      if (!matchBrowserOnlyDesktopBinding(candidate.binding, { ...binding, originSha256, tabId, selectionRevision })) return null;
      nativeRetirement.begin();
      opened = undefined;
      stopDesktop?.();
      stopPhase?.();
      stopTabs?.();
      return current.confirmRetirement;
    }, nativeRetirement.finish);
    if (local.viewProfileId) stopPhase = createBrowserOnlyPhaseReceiver(process,
      AbortSignal.any([lifetime, local.group.ended]), local.viewProfileId, requested => {
        const current = opened;
        if (!current || JSON.stringify(projectBrowserOnlyPassiveTabsBinding(current.command)) !== JSON.stringify(requested.binding) ||
            current.receipt.tabId !== requested.tabId || current.receipt.selectionRevision !== requested.selectionRevision) return null;
        const allowed = () => opened === current && !current.admission.ended.aborted &&
          !current.receipt.ended.aborted && !local.group.ended.aborted && pinned(current.command);
        if (!allowed()) return null;
        const document = selected();
        return document && allowed() && selected() === document ? document : null;
      });
    const resolveDesktopPage = local.readOwnedPageForDesktop;
    if (resolveDesktopPage) {
      const currentDesktopInput = (request: BrowserOnlyDesktopWireRequest): boolean => {
        const current = opened;
        if (!current || !current.command.originSha256 || current.admission.ended.aborted ||
            current.receipt.ended.aborted || local.group.ended.aborted || !pinned(current.command) || !selected()) return false;
        const { ownerUserId, registrationId, runtimeId, browserEpoch, operationId, attemptId, sessionId, taskId,
          slotRevision, connectionGeneration, policyRevision, originSha256, siteId, leaseExpiresAtMs } = current.command;
        const { tabId, selectionRevision } = current.receipt;
        return matchBrowserOnlyDesktopBinding(request.binding, {
          ownerUserId, registrationId, runtimeId, browserEpoch, operationId, attemptId, sessionId, taskId,
          slotRevision, connectionGeneration, policyRevision, originSha256: originSha256!,
          siteId, tabId, selectionRevision, leaseExpiresAtMs,
        }) && bound.readBrowserOnlyDesktopRemoteId(tabId, selectionRevision) !== null;
      };
      stopDesktop = bindBrowserOnlyDesktopIpc(process, AbortSignal.any([lifetime, local.group.ended]), {
        current: currentDesktopInput,
        apply(request, signal, allowed) {
          const { tabId, selectionRevision } = request.binding;
          const remote = bound.readBrowserOnlyDesktopRemoteId(tabId, selectionRevision);
          if (!remote || !allowed()) return Promise.resolve("refused");
          return dispatchBrowserOnlyDesktopPageInput({
            event: request.event, signal, expiresAtMs: request.expiresAtMs, stillAuthorized: allowed,
            readPage: () => allowed() && bound.readBrowserOnlyDesktopRemoteId(tabId, selectionRevision) === remote
              ? resolveDesktopPage(remote, signal, allowed) : null,
          });
        },
      });
    }
    const snapshot = bound.createBrowserOnlyPassiveTabReader(browserOnlyPassiveTabs, local.group.ended);
    if (snapshot) stopTabs = createBrowserOnlyPassiveTabsReceiver(process, AbortSignal.any([lifetime, local.group.ended]),
      (requested, signal) => {
        const current = opened;
        if (!current || JSON.stringify(projectBrowserOnlyPassiveTabsBinding(current.command)) !== JSON.stringify(requested)) return null;
        const allowed = () => !signal.aborted && current === opened && !current.admission.ended.aborted &&
          !current.receipt.ended.aborted && !local.group.ended.aborted && pinned(current.command);
        if (!allowed()) return null;
        const refs = snapshot(signal);
        // An opened receipt whose native member disappeared is not an empty
        // successful listing. Never touch the frame/viewer authority here.
        return refs?.includes(current.receipt.tabId) && allowed() ? refs : null;
      });
  }
  const authority = createBrowserOnlyAuthorityReceiver(process, selected);
  if (!authority) { stopRetirement?.(); stopDesktop?.(); stopPhase?.(); stopTabs?.(); stopSite?.(); throw new Error("Dedicated Linux Worker authority is unavailable"); }
  const application = new BrowserWorkerApplication(config, bound, telemetry, undefined, undefined, authority.current);
  const listener = createBrowserWorkerHttpServer({
    async handle(request, response) {
      if (lifetime.aborted || request.method !== "POST" || request.url !== "/operations" ||
          request.headers["content-type"] !== B_FRAME_HTTP_TYPE) {
        response.statusCode = 404;
        response.setHeader("cache-control", "no-store");
        response.end();
        return;
      }
      await application.handle(request, response);
    },
  });

  return Object.freeze({ listener, close() { stopRetirement?.(); stopDesktop?.(); stopPhase?.(); stopTabs?.(); stopSite?.(); authority.close(); } });
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const OWNER = /^[A-Za-z0-9:_-]+(?![\s\S])/u;

function bindingOf(value: unknown): BrowserOnlyPassiveTabBinding | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 4 ||
      !("type" in value) || value.type !== "mcp:browser-only-worker:bind" ||
      !("ownerScope" in value) || typeof value.ownerScope !== "string" || value.ownerScope.length > 256 ||
      !OWNER.test(value.ownerScope) || value.ownerScope === "legacy-local" ||
      !("sessionId" in value) || typeof value.sessionId !== "string" || value.sessionId.length !== 36 ||
      !UUID_V4.test(value.sessionId) || !("taskId" in value) || typeof value.taskId !== "string" ||
      value.taskId.length !== 41 || !value.taskId.startsWith("task-") || !UUID_V4.test(value.taskId.slice(5))) return null;
  return Object.freeze({ ownerScope: value.ownerScope, sessionId: value.sessionId, taskId: value.taskId });
}

function readPreparation<T>(
  signal: AbortSignal, ready: string, parse: (message: unknown) => T | null,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const expired = setTimeout(onAbort, 5_000);
    function finish(binding: T | null) {
      clearTimeout(expired);
      signal.removeEventListener("abort", onAbort);
      process.off("message", onMessage);
      if (!binding || signal.aborted || process.connected !== true) reject(new Error("B Worker binding unavailable"));
      else resolve(binding);
    }
    function onMessage(message: unknown) { finish(parse(message)); }
    function onAbort() { finish(null); }
    if (signal.aborted || process.connected !== true || !process.send) { onAbort(); return; }
    process.once("message", onMessage);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (!process.send({ type: ready }, error => {
        if (error) onAbort();
      })) onAbort();
    } catch { onAbort(); }
  });
}

function supervisedOwner(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2 ||
      !("type" in value) || value.type !== "mcp:browser-only-worker:supervise" ||
      !("ownerScope" in value) || typeof value.ownerScope !== "string" || !value.ownerScope.startsWith("usr_") ||
      !UUID_V4.test(value.ownerScope.slice(4))) return null;
  return value.ownerScope;
}

/** Dedicated Linux parent only. The legacy inert branch accepts its existing
 * session selector; an installed child independently creates its exact
 * owner/task/session only after local Snap and native-group proof. */
export async function startBrowserOnlyInheritedWorker(
  composition?: BrowserOnlyOpenedSiteComposition,
  supervised = false,
): Promise<void> {
  if (process.platform !== "linux" || process.connected !== true || !process.send) {
    throw new Error("Dedicated Linux Worker IPC is required");
  }
  const lifetime = new AbortController();
  let runtime: BrowserRuntime | undefined;
  let supervisor: InstalledVm2SnapSupervisor | undefined;
  let preparedDriver: DirectPlaywrightDriver | undefined;
  let server: ReturnType<typeof createBrowserWorkerHttpServer> | undefined;
  let data: ReturnType<typeof createBrowserOnlyInheritedWorkerData> | undefined;
  let shutdown: Promise<void> | undefined;
  function stop(): Promise<void> {
    if (shutdown) return shutdown;
    // Publish the pending shutdown before aborting the supervisor or group;
    // their synchronous terminal events must not reenter this teardown.
    shutdown = Promise.resolve().then(async () => {
      lifetime.abort();
      data?.close();
      server?.closeAllConnections();
      const listener = server;
      const results = await Promise.allSettled([
        runtime?.shutdown() ?? preparedDriver?.close(),
        supervisor?.close().then(reaped => {
          if (!reaped) throw new Error("Dedicated browser reaping unconfirmed");
        }),
        new Promise<void>(resolve => listener ? listener.close(() => resolve()) : resolve()),
      ]);
      if (results.some(result => result.status === "rejected")) process.exitCode = 1;
    });
    return shutdown;
  }
  const onStop = () => {
    void stop().finally(() => { if (supervised && process.connected === true) process.disconnect?.(); });
  };
  let retiringExactPage = false;
  const onNativeEnd = () => { if (!retiringExactPage) onStop(); };
  process.once("disconnect", onStop);
  process.once("SIGINT", onStop);
  process.once("SIGTERM", onStop);
  try {
    const owner = supervised ? await readPreparation(lifetime.signal, "mcp:browser-only-worker:awaiting-supervision", supervisedOwner) : null;
    let browserOnlyPassiveTabs = supervised ? null :
      await readPreparation(lifetime.signal, "mcp:browser-only-worker:awaiting-binding", bindingOf);
    let config = loadBrowserWorkerConfig();
    if (config.host !== "127.0.0.1" || config.headless !== true || config.mode !== "interactive" ||
        config.profileMode !== "persistent" || config.credentialsPath || config.credentialBrokerPath ||
        lifetime.signal.aborted || process.connected !== true) {
      throw new Error("Dedicated loopback browser configuration is required");
    }
    let local: BrowserOnlyLocalSite | null | undefined;
    let qualification: ReturnType<DirectPlaywrightDriver["readVm2SnapQualification"]> = null;
    if (supervised && owner) {
      if (composition) throw new Error("Installed browser must not use an embedded composition");
      supervisor = await prepareInstalledVm2SnapSupervisor(owner, lifetime.signal) ?? undefined;
      if (!supervisor || lifetime.signal.aborted) throw new Error("Installed browser supervisor unavailable");
      supervisor.ended.addEventListener("abort", onStop, { once: true });
      config = { ...config, privateDirectory: supervisor.privateDirectory, userDataDirectory: supervisor.userDataDirectory };
      const { prepareBrowserOnlyLocalSite } = await import("./services/vm2-native-site-opener.js");
      const installed = await prepareBrowserOnlyLocalSite(config, supervisor.provider, supervisor.releaseRoot, lifetime.signal);
      preparedDriver = installed?.driver;
      qualification = preparedDriver?.readVm2SnapQualification() ?? null;
      if (!installed || !qualification || qualification.ownerScope !== owner || !qualification.isCurrent() ||
          installed.group.ended.aborted || lifetime.signal.aborted) throw new Error("Installed Chromium or native group unavailable");
      const qualified = qualification;
      installed.group.ended.addEventListener("abort", onNativeEnd, { once: true });
      qualified.ended.addEventListener("abort", onNativeEnd, { once: true });
      local = Object.freeze({ ...installed, isCurrent: () => !lifetime.signal.aborted &&
        !installed.group.ended.aborted && qualified.isCurrent() });
    } else if (composition && browserOnlyPassiveTabs) {
      local = await composition(config, browserOnlyPassiveTabs, lifetime.signal);
      if (!local) throw new Error("Authorized B site composition unavailable");
    }
    const telemetry = new BrowserOperationTelemetry(config.runtimeDirectory);
    const bound = await BrowserRuntime.create(config, current => local?.driver ?? new DirectPlaywrightDriver(current, "browser-only"), {
      telemetry,
      ...(qualification ? { browserOnlyQualification: qualification }
        : browserOnlyPassiveTabs ? { browserOnlyPassiveTabs } : {}),
      ...(local ? { browserOnlyNativeGroup: local.group } : {}),
    });
    runtime = bound;
    if (supervised) browserOnlyPassiveTabs = bound.readBrowserOnlyPreparedScope();
    if (!browserOnlyPassiveTabs || lifetime.signal.aborted || process.connected !== true) {
      throw new Error("Dedicated Linux Worker authority ended during startup");
    }
    data = createBrowserOnlyInheritedWorkerData(config, bound, browserOnlyPassiveTabs, lifetime.signal, local, telemetry,
      supervised ? {
        begin: () => { retiringExactPage = true; },
        finish: () => { retiringExactPage = false; onStop(); },
      } : undefined);
    const { listener } = data;
    server = listener;
    await new Promise<void>((resolve, reject) => {
      function cancel() { done(new Error("Dedicated Linux Worker authority ended")); }
      function done(error?: Error) {
        lifetime.signal.removeEventListener("abort", cancel);
        listener.off("error", done);
        if (error) reject(error);
        else resolve();
      }
      lifetime.signal.addEventListener("abort", cancel, { once: true });
      listener.once("error", done);
      listener.listen(config.port, config.host, () => done());
    });
    const ready = supervised
      ? { type: "mcp:browser-only-worker:scoped-ready", ...browserOnlyPassiveTabs }
      : { type: "mcp:browser-only-worker:ready" };
    if (lifetime.signal.aborted || process.connected !== true ||
        (supervised && bound.readBrowserOnlyPreparedScope() !== browserOnlyPassiveTabs) ||
        !process.send(ready, error => { if (error) onStop(); })) {
      throw new Error("Dedicated Linux Worker acknowledgement unavailable");
    }
  } catch (error) {
    await stop();
    if (process.connected === true) process.disconnect?.();
    throw error;
  }
}
