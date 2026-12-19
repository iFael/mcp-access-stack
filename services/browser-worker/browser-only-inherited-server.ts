import { bindBrowserOnlySiteOpenReceiver, createBrowserOnlyAuthorityReceiver, createBrowserOnlyOpenedSiteReader,
  createBrowserOnlyPassiveTabsReceiver, createBrowserOnlyPhaseReceiver, projectBrowserOnlyPassiveTabsBinding,
  type BrowserOnlyOpenCommand, type BrowserOnlyOpenedSitePorts } from "@vs-code-gpt/shared";
import { loadBrowserWorkerConfig, type BrowserWorkerConfig } from "./config/browser-worker-config.js";
import { B_FRAME_HTTP_TYPE, BrowserWorkerApplication } from "./controllers/browser-worker-application.js";
import { DirectPlaywrightDriver } from "./drivers/direct/direct-playwright-driver.js";
import { createBrowserWorkerHttpServer } from "./infrastructure/browser-worker-http-server.js";
import { BrowserOperationTelemetry } from "./infrastructure/browser-operation-telemetry.js";
import { BrowserRuntime, type BrowserOnlyNativeGroup, type BrowserOnlyPassiveTabBinding } from "./services/browser-runtime.js";

export type BrowserOnlyOpenedSiteComposition = (
  config: BrowserWorkerConfig, scope: BrowserOnlyPassiveTabBinding, signal: AbortSignal,
) => Promise<Readonly<{
  driver: DirectPlaywrightDriver;
  group: BrowserOnlyNativeGroup;
  // Opaque identity from the dedicated, protected local profile composition only.
  viewProfileId?: string;
  isCurrent(command: BrowserOnlyOpenCommand): boolean;
  open: Parameters<BrowserRuntime["openBrowserOnlyConfiguredSite"]>[2];
}> | null>;

type BrowserOnlyLocalSite = NonNullable<Awaited<ReturnType<BrowserOnlyOpenedSiteComposition>>>;

/** Assemble the existing inherited IPC and private HTTP data endpoint.
 * Only a trusted process-local composition can add site opening. */
export function createBrowserOnlyInheritedWorkerData(
  config: BrowserWorkerConfig, bound: BrowserRuntime, browserOnlyPassiveTabs: BrowserOnlyPassiveTabBinding,
  lifetime: AbortSignal, local?: BrowserOnlyLocalSite | null, telemetry?: BrowserOperationTelemetry,
) {
  let stopSite: (() => void) | undefined;
  let stopTabs: (() => void) | null = null;
  let stopPhase: (() => void) | null = null;
  // No caller-visible configuration activates site authority. An ordinary
  // installed child can be ready for IPC while all frame offers fail closed.
  let opened: Readonly<{
    admission: NonNullable<ReturnType<BrowserOnlyOpenedSitePorts["resolveAuthorizedOpen"]>>;
    receipt: NonNullable<ReturnType<BrowserOnlyOpenedSitePorts["readOpenedSite"]>>;
    command: BrowserOnlyOpenCommand;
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
        local.open(policy, signal, () => pinned(command) && stillAuthorized()));
      if (!openedTab || !pinned(command) || live.aborted) return null;
      const { selection } = openedTab;
      const issued = { operationId: command.operationId, siteId: command.siteId,
        ownerScope: selection.ownerScope, taskId: selection.taskId, sessionId: selection.sessionId };
      opened = Object.freeze({ command,
        admission: Object.freeze({ ...issued, expiresAtMs: command.leaseExpiresAtMs, ended: live }),
        receipt: Object.freeze({ ...issued, tabId: selection.tabId, selectionRevision: selection.selectionRevision, ended: selection.ended }),
      });
      if (!selected()) return null;
      return { tabId: openedTab.result.tab.tabId, selectionRevision: selection.selectionRevision, tab: openedTab.result.tab };
    });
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
  if (!authority) { stopPhase?.(); stopTabs?.(); stopSite?.(); throw new Error("Dedicated Linux Worker authority is unavailable"); }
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

  return Object.freeze({ listener, close() { stopPhase?.(); stopTabs?.(); stopSite?.(); authority.close(); } });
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

function readBinding(signal: AbortSignal): Promise<BrowserOnlyPassiveTabBinding> {
  return new Promise((resolve, reject) => {
    const expired = setTimeout(onAbort, 5_000);
    function finish(binding: BrowserOnlyPassiveTabBinding | null) {
      clearTimeout(expired);
      signal.removeEventListener("abort", onAbort);
      process.off("message", onMessage);
      if (!binding || signal.aborted || process.connected !== true) reject(new Error("B Worker binding unavailable"));
      else resolve(binding);
    }
    function onMessage(message: unknown) { finish(bindingOf(message)); }
    function onAbort() { finish(null); }
    if (signal.aborted || process.connected !== true || !process.send) { onAbort(); return; }
    process.once("message", onMessage);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (!process.send({ type: "mcp:browser-only-worker:awaiting-binding" }, error => {
        if (error) onAbort();
      })) onAbort();
    } catch { onAbort(); }
  });
}

/** Selected by the dedicated Linux parent only. The inherited selector
 * identifies an existing local runtime/task, never a Page or a viewer grant.
 * The HTTP server exposes the single existing private data operation only. */
export async function startBrowserOnlyInheritedWorker(composition?: BrowserOnlyOpenedSiteComposition): Promise<void> {
  if (process.platform !== "linux" || process.connected !== true || !process.send) {
    throw new Error("Dedicated Linux Worker IPC is required");
  }
  const lifetime = new AbortController();
  let runtime: BrowserRuntime | undefined;
  let server: ReturnType<typeof createBrowserWorkerHttpServer> | undefined;
  let data: ReturnType<typeof createBrowserOnlyInheritedWorkerData> | undefined;
  let shutdown: Promise<void> | undefined;
  function stop(): Promise<void> {
    if (shutdown) return shutdown;
    lifetime.abort();
    data?.close();
    server?.closeAllConnections();
    const listener = server;
    shutdown = Promise.allSettled([
      runtime?.shutdown(),
      new Promise<void>(resolve => listener ? listener.close(() => resolve()) : resolve()),
    ]).then(results => {
      if (results.some(result => result.status === "rejected")) process.exitCode = 1;
    });
    return shutdown;
  }
  const onStop = () => { void stop(); };
  process.once("disconnect", onStop);
  process.once("SIGINT", onStop);
  process.once("SIGTERM", onStop);
  try {
    const browserOnlyPassiveTabs = await readBinding(lifetime.signal);
    const config = loadBrowserWorkerConfig();
    if (config.host !== "127.0.0.1" || config.headless !== true || config.mode !== "interactive" ||
        config.profileMode !== "persistent" || config.credentialsPath || config.credentialBrokerPath ||
        lifetime.signal.aborted || process.connected !== true) {
      throw new Error("Dedicated loopback browser configuration is required");
    }
    const telemetry = new BrowserOperationTelemetry(config.runtimeDirectory);
    const local = await composition?.(config, browserOnlyPassiveTabs, lifetime.signal);
    if (composition && !local) throw new Error("Authorized B site composition unavailable");
    const bound = await BrowserRuntime.create(config, current => local?.driver ?? new DirectPlaywrightDriver(current, "browser-only"), {
      telemetry, browserOnlyPassiveTabs,
      ...(local ? { browserOnlyNativeGroup: local.group } : {}),
    });
    if (lifetime.signal.aborted || process.connected !== true) {
      await bound.shutdown();
      throw new Error("Dedicated Linux Worker IPC ended during startup");
    }
    runtime = bound;
    data = createBrowserOnlyInheritedWorkerData(config, bound, browserOnlyPassiveTabs, lifetime.signal, local, telemetry);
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
    if (lifetime.signal.aborted || process.connected !== true ||
        !process.send({ type: "mcp:browser-only-worker:ready" }, error => { if (error) onStop(); })) {
      throw new Error("Dedicated Linux Worker acknowledgement unavailable");
    }
  } catch (error) {
    await stop();
    if (process.connected === true) process.disconnect?.();
    throw error;
  }
}
