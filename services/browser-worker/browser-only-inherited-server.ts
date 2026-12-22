import type { Page } from "playwright";
import { dispatchBrowserOnlyDesktopPageInput } from "./services/browser-only-desktop-page-input.js";
import { bindBrowserOnlyDesktopIpc, matchBrowserOnlyDesktopBinding, type BrowserOnlyDesktopWireRequest,
  bindBrowserOnlySiteOpenReceiver, bindBrowserOnlyMemberOpenReceiver, createBrowserOnlyAuthorityReceiver,
  bindBrowserOnlyOpenedSiteSelection,
  createBrowserOnlyPassiveTabsReceiver, createBrowserOnlyPhaseReceiver, projectBrowserOnlyPassiveTabsBinding,
  bindBrowserOnlyPageRetirement, bindBrowserOnlyMemberRetirement, type BrowserOnlyOpenCommand,
  type BrowserOnlyOpenedSitePorts } from "@vs-code-gpt/shared";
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
  // A v2 ready bit only comes from the installed native multi-member port,
  // running on the qualified Page driver with both inherited IPC legs.
  const members = !!local && !!nativeRetirement && local.group.memberLifecycleVersion === 2 &&
    !!local.driver.readVm2NativeSiteContext();
  type Opened = Readonly<{
    admission: NonNullable<ReturnType<BrowserOnlyOpenedSitePorts["resolveAuthorizedOpen"]>>;
    receipt: NonNullable<ReturnType<BrowserOnlyOpenedSitePorts["readOpenedSite"]>>;
    command: BrowserOnlyOpenCommand;
    selection: NonNullable<ReturnType<typeof bindBrowserOnlyOpenedSiteSelection>>;
    confirmRetirement?(): Promise<boolean>;
    confirmMemberRetirement?(remaining: 0 | 1): Promise<boolean>;
  }>;
  const opened = new Map<string, Opened>();
  let retiringMember = false;
  let v2Ready = false;
  const pinned = (candidate: BrowserOnlyOpenCommand) => !!local &&
    candidate.ownerUserId === browserOnlyPassiveTabs.ownerScope &&
    candidate.sessionId === browserOnlyPassiveTabs.sessionId && candidate.taskId === browserOnlyPassiveTabs.taskId &&
    !lifetime.aborted && !local.group.ended.aborted && Date.now() < candidate.leaseExpiresAtMs && local.isCurrent(candidate);
  const live = (member: Opened) => opened.get(member.command.operationId) === member &&
    !member.admission.ended.aborted && !member.receipt.ended.aborted && pinned(member.command);
  const byPage = (tabId: string, revision: number) => [...opened.values()].find(member =>
    member.receipt.tabId === tabId && member.receipt.selectionRevision === revision);
  const selected = (tabId: string, revision: number) => {
    const member = byPage(tabId, revision);
    return member && live(member) ? member.selection.current() : null;
  };
  if (local) {
    const open: Parameters<typeof bindBrowserOnlySiteOpenReceiver>[3] = async (command, signal) => {
      if (retiringMember || opened.size >= (members ? 2 : 1)) return null;
      const result = await bound.openBrowserOnlyConfiguredSite(command, signal, (policy, signal, stillAuthorized) =>
        local.open(policy, signal, () => pinned(command) && stillAuthorized(), command.leaseExpiresAtMs));
      if (!result || !pinned(command) || signal.aborted || members && !result.confirmMemberRetirement) return null;
      const { selection } = result;
      const issued = { operationId: command.operationId, siteId: command.siteId,
        ownerScope: selection.ownerScope, taskId: selection.taskId, sessionId: selection.sessionId };
      const admission = Object.freeze({ ...issued, expiresAtMs: command.leaseExpiresAtMs, ended: signal });
      const receipt = Object.freeze({ ...issued, tabId: selection.tabId, selectionRevision: selection.selectionRevision, ended: selection.ended });
      let mounting = true;
      const owner = bindBrowserOnlyOpenedSiteSelection({ ...receipt, current: () => bound.readBrowserOnlyOpenedSitePage(receipt.tabId) },
        id => id === command.operationId && (mounting || opened.get(id)?.admission === admission) && pinned(command)
          ? admission : null, lifetime);
      mounting = false;
      if (!owner) return null;
      const member = Object.freeze({ command, admission, receipt, selection: owner,
        ...(result.confirmRetirement ? { confirmRetirement: result.confirmRetirement } : {}),
        ...(result.confirmMemberRetirement ? { confirmMemberRetirement: result.confirmMemberRetirement } : {}),
      });
      opened.set(command.operationId, member);
      if (members) selection.ended.addEventListener("abort", () => {
        // An unexpected local disappearance makes the Edge topology
        // uncertain; only an explicitly reserved close can retain a peer.
        if (opened.get(command.operationId) === member) nativeRetirement?.finish();
      }, { once: true });
      if (!selected(selection.tabId, selection.selectionRevision)) return null;
      return { tabId: result.result.tab.tabId, selectionRevision: selection.selectionRevision, tab: result.result.tab };
    };
    if (members && nativeRetirement) {
      const openReceiver = bindBrowserOnlyMemberOpenReceiver(process, lifetime, pinned, open, nativeRetirement.finish);
      stopSite = openReceiver?.stop;
      if (openReceiver) stopRetirement = bindBrowserOnlyMemberRetirement(process, lifetime, command => {
        const current = opened.get(command.binding.operationId);
        const remaining = command.expectedRetirement === "member-retired" ? 1 : 0;
        if (!current?.confirmMemberRetirement || retiringMember || opened.size !== remaining + 1 ||
            !current.command.originSha256 || !live(current) || !current.selection.current() ||
            [...opened.values()].some(member => !live(member) || !member.selection.current())) return null;
        const { expiresAtMs: _openDeadline, originSha256, ...binding } = current.command;
        const { tabId, selectionRevision } = current.receipt;
        if (!matchBrowserOnlyDesktopBinding(command.binding, { ...binding, originSha256, tabId, selectionRevision })) return null;
        if (remaining === 0) nativeRetirement.begin();
        retiringMember = true;
        opened.delete(command.binding.operationId);
        current.selection.close();
        return async () => {
          const closed = await current.confirmMemberRetirement!(remaining);
          if (!closed || !openReceiver.memberRetired(command.binding.operationId) || opened.size !== remaining ||
              [...opened.values()].some(member => !live(member) || !member.selection.current())) return false;
          retiringMember = false;
          return true;
        };
      }, nativeRetirement.finish) ?? undefined;
      v2Ready = !!stopSite && !!stopRetirement;
      if (!v2Ready) {
        stopSite?.();
        throw new Error("Dedicated native member IPC is unavailable");
      }
    } else {
      stopSite = bindBrowserOnlySiteOpenReceiver(process, lifetime, pinned, open);
      if (nativeRetirement) stopRetirement = bindBrowserOnlyPageRetirement(process, lifetime, candidate => {
        const current = opened.get(candidate.binding.operationId);
        if (!current?.confirmRetirement || !current.command.originSha256 || !live(current) || !current.selection.current()) return null;
        const { expiresAtMs: _openDeadline, originSha256, ...binding } = current.command;
        const { tabId, selectionRevision } = current.receipt;
        if (!matchBrowserOnlyDesktopBinding(candidate.binding, { ...binding, originSha256, tabId, selectionRevision })) return null;
        nativeRetirement.begin();
        opened.delete(candidate.binding.operationId);
        current.selection.close();
        stopDesktop?.();
        stopPhase?.();
        stopTabs?.();
        return current.confirmRetirement;
      }, nativeRetirement.finish);
    }
    if (local.viewProfileId) stopPhase = createBrowserOnlyPhaseReceiver(process,
      AbortSignal.any([lifetime, local.group.ended]), local.viewProfileId, requested => {
        const current = byPage(requested.tabId, requested.selectionRevision);
        if (!current || !live(current) ||
            JSON.stringify(projectBrowserOnlyPassiveTabsBinding(current.command)) !== JSON.stringify(requested.binding)) return null;
        const selection = current.selection.current();
        return selection && live(current) && current.selection.current() === selection ? selection : null;
      });
    const resolveDesktopPage = local.readOwnedPageForDesktop;
    if (resolveDesktopPage) {
      const currentDesktopInput = (request: BrowserOnlyDesktopWireRequest): boolean => {
        const current = opened.get(request.binding.operationId);
        if (!current || !current.command.originSha256 || !live(current) || !current.selection.current()) return false;
        const { expiresAtMs: _openDeadline, originSha256, ...binding } = current.command;
        const { tabId, selectionRevision } = current.receipt;
        return matchBrowserOnlyDesktopBinding(request.binding, { ...binding, originSha256, tabId, selectionRevision }) &&
          bound.readBrowserOnlyDesktopRemoteId(tabId, selectionRevision) !== null;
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
        const anchor = opened.get(requested.operationId);
        if (!anchor || JSON.stringify(projectBrowserOnlyPassiveTabsBinding(anchor.command)) !== JSON.stringify(requested)) return null;
        const allowed = () => !signal.aborted && live(anchor);
        if (!allowed()) return null;
        const refs = snapshot(signal);
        if (!refs?.includes(anchor.receipt.tabId) || !allowed()) return null;
        const current = [...opened.values()];
        return current.every(member => refs.includes(member.receipt.tabId) && live(member))
          ? current.map(member => member.receipt.tabId) : null;
      });
  }
  const authority = createBrowserOnlyAuthorityReceiver(process, grant => selected(grant.tabId, grant.selectionRevision));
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

  return Object.freeze({ listener, ...(v2Ready ? { siteLifecycleVersion: 2 as const } : {}),
    close() { stopRetirement?.(); stopDesktop?.(); stopPhase?.(); stopTabs?.(); stopSite?.(); authority.close(); } });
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
      ? { type: "mcp:browser-only-worker:scoped-ready", ...browserOnlyPassiveTabs,
          ...(data.siteLifecycleVersion === 2 ? { siteLifecycleVersion: 2 as const } : {}) }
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
