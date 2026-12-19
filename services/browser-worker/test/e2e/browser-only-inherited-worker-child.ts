// Test-only entry point: the actual Worker process, canonical Page and HTTP listener.
import { once } from "node:events";
import { join } from "node:path";
import { createBrowserOnlyAuthorityReceiver } from "../../../../packages/mcp-core/src/browser-only-inherited-authority.js";
import { BrowserWorkerApplication } from "../../controllers/browser-worker-application.js";
import { createBrowserSession } from "../../domain/browser-session-model.js";
import { hashOwnerScope } from "../../domain/browser-task-registry.js";
import { BrowserSessionRegistry } from "../../domain/session-registry.js";
import { DirectPlaywrightDriver } from "../../drivers/direct/direct-playwright-driver.js";
import { createBrowserWorkerHttpServer } from "../../infrastructure/browser-worker-http-server.js";
import { BrowserRuntime } from "../../services/browser-runtime.js";
import type { BrowserWorkerConfig } from "../../config/browser-worker-config.js";

type FixtureStartup = { directory: string; ownerScope: string; taskId: string; tabId: string; transport: string };
if (process.platform !== "linux" || process.connected !== true || !process.send) throw new Error("Expected isolated Linux B worker");
const startup = once(process, "message");
process.send({ type: "fixture:awaiting-start" });
const [start] = await startup as [FixtureStartup];
const { directory, ownerScope, taskId, tabId, transport } = start;
const config: BrowserWorkerConfig = {
  host: "127.0.0.1", port: 3350, token: transport, mode: "interactive", profileMode: "persistent", headless: true,
  runtimeDirectory: directory, privateDirectory: join(directory, "private"), taskIdleTtlMs: 120_000,
  maxPayloadBytes: 1024 * 1024, connectTimeoutMs: 5_000, operationTimeoutMs: 5_000, actionTimeoutMs: 1_000,
  navigationTimeoutMs: 5_000, outputMaxBytes: 1024 * 1024, diagnosticTimeoutMs: 5_000, diagnosticRetentionMs: 60_000,
  diagnosticMaxArtifacts: 10, diagnosticMaxEntries: 10,
};
const driver = new DirectPlaywrightDriver(config);
let runtime: BrowserRuntime | undefined;
let server: ReturnType<typeof createBrowserWorkerHttpServer> | undefined;
const stopped = new AbortController();
async function shutdown() {
  if (stopped.signal.aborted) return;
  stopped.abort();
  server?.closeAllConnections();
  await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
  if (runtime) await runtime.shutdown();
  else await driver.close();
}
process.once("disconnect", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });

try {
  await driver.connect();
  const page = driver.currentPage();
  await page.setViewportSize({ width: 16, height: 16 });
  await page.setContent('<style>html,body{margin:0;background:#ef1510}</style>');
  const observed = (await driver.listTabs()).find(tab => tab.current);
  if (!observed?.id) throw new Error("Expected an existing Chromium Page");
  const now = new Date().toISOString();
  const session = createBrowserSession("direct", now);
  const stored = {
    tabId, taskId, lifecycle: "persistent" as const, sessionId: session.sessionId, driver: "direct" as const,
    remoteTabId: observed.id, remoteIndex: observed.index, ownership: "mcp" as const, purpose: "fixture",
    reusable: false, protected: true, sticky: true, createdAt: now, lastUsedAt: now, url: page.url(), title: "fixture B",
  };
  await new BrowserSessionRegistry(directory).save([session], [stored], [{
    tabId, sessionId: session.sessionId, driver: "direct", remoteTabId: observed.id, remoteIndex: observed.index,
    url: page.url(), title: "fixture B",
  }], [{ taskId, ownerScopeHash: hashOwnerScope(ownerScope), state: "active", tabIds: [tabId], lifecycleVersion: 2,
    createdAt: now, lastActivityAt: now, expiresAt: new Date(Date.now() + 120_000).toISOString() }]);
  runtime = await BrowserRuntime.create(config, () => driver, { browserOnlyPassiveTabs: { ownerScope, sessionId: session.sessionId, taskId } });
  await runtime.tabs({ taskId }, { ownerScope });
  const projection = runtime.createBrowserOnlyLocalSelection(stopped.signal);
  const exact = projection?.current();
  if (!projection || !exact || exact.tabId !== tabId) throw new Error("Expected canonical B Page selection");
  const authority = createBrowserOnlyAuthorityReceiver(process, projection.current);
  if (!authority) throw new Error("Expected the dedicated inherited Worker authority");
  const app = new BrowserWorkerApplication(config, runtime, undefined, undefined, undefined, authority.current);
  server = createBrowserWorkerHttpServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected the loopback listener");
  process.send?.({ type: "fixture:ready", pid: process.pid, port: address.port,
    selection: { ownerScope: exact.ownerScope, taskId: exact.taskId, tabId: exact.tabId, selectionRevision: exact.selectionRevision } });
} catch (failure) {
  await shutdown();
  throw failure;
}
