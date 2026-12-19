import { createBrowserOnlyAuthorityReceiver, createBrowserOnlyOpenedSiteReader,
  type BrowserOnlyOpenedSitePorts } from "@vs-code-gpt/shared";
import { loadBrowserWorkerConfig } from "./config/browser-worker-config.js";
import { B_FRAME_HTTP_TYPE, BrowserWorkerApplication } from "./controllers/browser-worker-application.js";
import { DirectPlaywrightDriver } from "./drivers/direct/direct-playwright-driver.js";
import { createBrowserWorkerHttpServer } from "./infrastructure/browser-worker-http-server.js";
import { BrowserOperationTelemetry } from "./infrastructure/browser-operation-telemetry.js";
import { BrowserRuntime, type BrowserOnlyNativeGroup, type BrowserOnlyPassiveTabBinding } from "./services/browser-runtime.js";

type BrowserOnlyOpenedSiteComposition = Readonly<{
  nativeGroup: BrowserOnlyNativeGroup;
  sitePorts(runtime: BrowserRuntime, signal: AbortSignal): Omit<BrowserOnlyOpenedSitePorts, "readLocalSelection"> | null;
}>;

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
  let authority: ReturnType<typeof createBrowserOnlyAuthorityReceiver> = null;
  let shutdown: Promise<void> | undefined;
  function stop(): Promise<void> {
    if (shutdown) return shutdown;
    lifetime.abort();
    authority?.close();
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
    const bound = await BrowserRuntime.create(config, current => new DirectPlaywrightDriver(current, "browser-only"), {
      telemetry, browserOnlyPassiveTabs,
      ...(composition ? { browserOnlyNativeGroup: composition.nativeGroup } : {}),
    });
    if (lifetime.signal.aborted || process.connected !== true) {
      await bound.shutdown();
      throw new Error("Dedicated Linux Worker IPC ended during startup");
    }
    runtime = bound;
    // No caller-visible configuration activates site authority. An ordinary
    // installed child can be ready for IPC while all frame offers fail closed.
    const site = composition?.sitePorts(bound, lifetime.signal);
    const selected = createBrowserOnlyOpenedSiteReader(browserOnlyPassiveTabs, lifetime.signal, site ? {
      readOpenedSite: () => site.readOpenedSite(), resolveAuthorizedOpen: id => site.resolveAuthorizedOpen(id),
      readLocalSelection: () => bound.readBrowserOnlyOpenedSitePage(),
    } : undefined);
    authority = createBrowserOnlyAuthorityReceiver(process, selected);
    if (!authority) throw new Error("Dedicated Linux Worker authority is unavailable");
    const application = new BrowserWorkerApplication(config, bound, telemetry, undefined, undefined, authority.current);
    const listener = createBrowserWorkerHttpServer({
      async handle(request, response) {
        if (lifetime.signal.aborted || request.method !== "POST" || request.url !== "/operations" ||
            request.headers["content-type"] !== B_FRAME_HTTP_TYPE) {
          response.statusCode = 404;
          response.setHeader("cache-control", "no-store");
          response.end();
          return;
        }
        await application.handle(request, response);
      },
    });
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
