import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, jest } from "@jest/globals";
import { chromium, type Page } from "playwright";
import type { BrowserWorkerConfig } from "../../config/browser-worker-config.js";
import { BrowserWorkerApplication } from "../../controllers/browser-worker-application.js";
import { createBrowserSession, remoteTabIdFor } from "../../domain/browser-session-model.js";
import { hashOwnerScope } from "../../domain/browser-task-registry.js";
import { BrowserSessionRegistry } from "../../domain/session-registry.js";
import { browserOnlyNativeGroupManifest, observeBrowserOnlyNativeGroup } from "../../drivers/direct/browser-only-native-group.js";
import { DirectPlaywrightDriver } from "../../drivers/direct/direct-playwright-driver.js";
import { BrowserRuntime } from "../../services/browser-runtime.js";

type ExtensionContext = typeof globalThis & { chrome: {
  tabs: { get(id: number): Promise<{ groupId: number }>; ungroup(id: number): Promise<void> };
  tabGroups: { query(query: { windowId: number }): Promise<Array<{ id: number }>>; TAB_GROUP_ID_NONE: number };
} };

const sandboxedChromiumTest = process.env.MCP_REQUIRE_SANDBOXED_NATIVE_TAB_GROUP === "1" ? it : it.skip;
sandboxedChromiumTest("creates and reuses one real Chromium tab group and observes a tab leaving it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mcp-native-tab-group-"));
  const extension = join(directory, "extension");
  const lifetime = new AbortController();
  const config: BrowserWorkerConfig = {
    host: "127.0.0.1", port: 3350, token: "synthetic-native-group-runtime", mode: "interactive",
    profileMode: "persistent", headless: true, runtimeDirectory: directory, privateDirectory: join(directory, "private"),
    taskIdleTtlMs: 120_000, maxPayloadBytes: 1024 * 1024, connectTimeoutMs: 5_000, operationTimeoutMs: 5_000,
    actionTimeoutMs: 2_000, navigationTimeoutMs: 5_000, outputMaxBytes: 1024 * 1024,
    diagnosticTimeoutMs: 5_000, diagnosticRetentionMs: 60_000, diagnosticMaxArtifacts: 10, diagnosticMaxEntries: 10,
  };
  const driver = new DirectPlaywrightDriver(config);
  let runtime: BrowserRuntime | undefined;
  try {
    await mkdir(extension);
    // Chromium derives the unpacked extension ID from this ephemeral public
    // manifest key, not from content, URL/title matching or a service worker.
    const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" });
    const extensionId = createHash("sha256").update(key).digest("hex").slice(0, 32)
      .replace(/./gu, digit => String.fromCharCode(97 + Number.parseInt(digit, 16)));
    const extensionOrigin = "chrome-extension://" + extensionId;
    await Promise.all([
      writeFile(join(extension, "manifest.json"), JSON.stringify(browserOnlyNativeGroupManifest(key.toString("base64")))),
      writeFile(join(extension, "bind.html"), "<!doctype html><title>Native tab identity</title>"),
      writeFile(join(extension, "observe.html"), "<!doctype html><title>Native group observer</title>"),
    ]);
    const launch = chromium.launchPersistentContext.bind(chromium);
    const requested = jest.spyOn(chromium, "launchPersistentContext").mockImplementationOnce((profile, options) => {
      expect(options?.serviceWorkers).toBe("block");
      return launch(profile, { ...options, channel: "chromium", headless: true, chromiumSandbox: true,
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
    });
    try { await driver.connect(); }
    finally { requested.mockRestore(); }
    const browser = driver.currentPage().context();
    const startUrl = "https://navigation.fixture.test/start";
    const detailUrl = "https://navigation.fixture.test/detail";
    const documents = new Map([
      [startUrl, '<!doctype html><title>Start</title><h1>Start</h1><a href="/detail">Open details</a>'],
      [detailUrl, '<!doctype html><title>Detail</title><h1>Detail</h1><div style="height: 3200px"></div>'],
    ]);
    await browser.route(/^https?:\/\//u, route => {
      const body = documents.get(route.request().url());
      return body === undefined ? route.abort() : route.fulfill({ contentType: "text/html", body });
    });
    const group = await observeBrowserOnlyNativeGroup(browser, extensionOrigin, lifetime.signal);
    if (!group) throw new Error("Expected the private extension document with site service workers blocked");
    const pages = new Map<string, Page>();
    const openOwnedPage = async (inside: boolean) => {
      const entry = (await driver.newTab(group.bindUrl)).find(tab => tab.current);
      const page = driver.currentPage();
      if (!entry?.id) throw new Error("Expected a direct-driver Page identity");
      const remoteTabId = remoteTabIdFor("direct", entry);
      if (pages.has(remoteTabId)) throw new Error("Expected distinct direct-driver Page identity");
      const native = inside ? await group.bind(page) : null;
      if (inside && !native) throw new Error("Expected native binding of the exact Page");
      pages.set(remoteTabId, page);
      await page.goto("data:text/html,%3Cp%3ESynthetic%20MCP%20tab%3C%2Fp%3E");
      return { page, remoteTabId, tabId: randomUUID(), native };
    };
    const first = await openOwnedPage(true), neighbor = await openOwnedPage(true), outside = await openOwnedPage(false);
    if (!first.native || !neighbor.native) throw new Error("Expected the two native bindings");
    expect(first.native.tabId).not.toBe(neighbor.native.tabId);
    expect(neighbor.native.groupId).toBe(first.native.groupId);
    const control = await browser.newPage();
    await control.goto(group.bindUrl);
    const groups = () => control.evaluate(async windowId =>
      (await (globalThis as ExtensionContext).chrome.tabGroups.query({ windowId })).map(group => group.id), first.native!.windowId);
    expect(await groups()).toEqual([first.native.groupId]);
    const ownerScope = "native-group-fixture-owner", taskId = "task-" + randomUUID();
    const now = new Date().toISOString(), session = createBrowserSession("direct", now);
    // Grouping and opening the control document can shift indexes. Resolve
    // the final registry entries from exact driver IDs, not URL or focus.
    const currentTabs = new Map((await driver.listTabs()).map(tab => [remoteTabIdFor("direct", tab), tab]));
    const tabs = [first, neighbor, outside].map(({ tabId, remoteTabId }) => {
      const remote = currentTabs.get(remoteTabId);
      if (!remote) throw new Error("Expected the original Page in the final driver inventory");
      return { tabId, remoteTabId, remoteIndex: remote.index, taskId, sessionId: session.sessionId, driver: "direct" as const,
        lifecycle: "persistent" as const, ownership: "mcp" as const, purpose: "fixture-page",
        reusable: false, protected: true, sticky: true, createdAt: now, lastUsedAt: now, url: remote.url, title: remote.title };
    });
    const store = new BrowserSessionRegistry(directory);
    await store.save([session], tabs, tabs.map(({ tabId, sessionId, driver, remoteTabId, remoteIndex, url, title }) =>
      ({ tabId, sessionId, driver, remoteTabId, remoteIndex, url, title })), [{
      taskId, ownerScopeHash: hashOwnerScope(ownerScope), state: "active", tabIds: tabs.map(tab => tab.tabId),
      lifecycleVersion: 2, createdAt: now, lastActivityAt: now, expiresAt: new Date(Date.now() + 120_000).toISOString(),
    }]);
    const binding = { ownerScope, taskId, sessionId: session.sessionId };
    runtime = await BrowserRuntime.create(config, () => driver, { browserOnlyPassiveTabs: binding,
      browserOnlyNativeGroup: { ended: group.ended, viewTabId: first.tabId,
        member: remote => { const page = pages.get(remote); return page ? group.member(page) : null; } } });
    await runtime.tabs({ taskId }, { ownerScope });
    const reconciledIds = new Map((await store.load()).bindings.map(tab => [tab.tabId, tab.remoteTabId]));
    for (const tab of tabs) expect(reconciledIds.get(tab.tabId)).toBe(tab.remoteTabId);
    const identity = Object.freeze({});
    const app = new BrowserWorkerApplication(config, runtime, undefined, {
      binding, clientIdentity: identity, revocationSignal: lifetime.signal,
    });
    const refs = () => app.readBrowserOnlyLocalTabRefs(identity, lifetime.signal);
    expect(refs()).toEqual([first.tabId, neighbor.tabId]);
    expect(refs()).not.toContain(outside.tabId);

    const groupedPage = first.page;
    const openedDocuments: string[] = [];
    groupedPage.on("framenavigated", frame => {
      if (frame === groupedPage.mainFrame()) openedDocuments.push(frame.url());
    });
    const pageSession = await browser.newCDPSession(groupedPage);
    const mainDocument = async () => {
      const { frameTree } = await pageSession.send("Page.getFrameTree");
      return { frameId: frameTree.frame.id, loaderId: frameTree.frame.loaderId };
    };
    await groupedPage.bringToFront();
    await groupedPage.goto(startUrl);
    expect(await groupedPage.title()).toBe("Start");
    const startDocument = await mainDocument();
    const prior = runtime.createBrowserOnlyLocalSelection(lifetime.signal)?.current();
    expect(prior?.tabId).toBe(first.tabId);
    await groupedPage.getByRole("link", { name: "Open details" }).click();
    await groupedPage.waitForURL(detailUrl);
    expect(await groupedPage.title()).toBe("Detail");
    const detailDocument = await mainDocument();
    expect(detailDocument.frameId).toBe(startDocument.frameId);
    expect(detailDocument.loaderId).not.toBe(startDocument.loaderId);
    expect(prior?.ended.aborted).toBe(true);
    expect(await groupedPage.evaluate(() => (globalThis as typeof globalThis & { scrollY: number }).scrollY)).toBe(0);
    await groupedPage.mouse.move(50, 200);
    await groupedPage.mouse.wheel(0, 1200);
    await groupedPage.waitForFunction(() => (globalThis as typeof globalThis & { scrollY: number }).scrollY > 600);
    await groupedPage.goBack();
    await groupedPage.waitForURL(startUrl);
    expect(await groupedPage.title()).toBe("Start");
    expect((await mainDocument()).frameId).toBe(startDocument.frameId);
    await pageSession.detach();
    expect(openedDocuments).toEqual([startUrl, detailUrl, startUrl]);
    expect(neighbor.page.url()).toBe("data:text/html,%3Cp%3ESynthetic%20MCP%20tab%3C%2Fp%3E");

    const projection = runtime.createBrowserOnlyLocalSelection(lifetime.signal);
    const selected = projection?.current();
    if (!selected || selected.tabId !== first.tabId) throw new Error("Expected the exact selected native B tab");
    expect(selected.selectionRevision).toBeGreaterThan(prior!.selectionRevision);
    const frameBinding = { ...binding, purpose: "view-frame" as const, slotId: "auxiliary" as const,
      grantId: randomUUID(), viewerSessionRef: randomUUID(), runtimeId: "rt_" + randomUUID(),
      browserEpoch: randomUUID(), attemptId: "bca_" + randomUUID(), slotRevision: 1,
      connectionGeneration: 1, expiresAtMs: Date.now() + 15_000, tabId: first.tabId };
    const reader = runtime.createBrowserOnlyFrameReader({ binding: frameBinding, revoked: lifetime.signal,
      observe: () => projection?.current() ? { binding: frameBinding, phase: "view-only-safe" } : null });
    if (!reader) throw new Error("Expected a separately granted frame reader for the selected Page");
    const firstFrame = await reader(lifetime.signal);
    expect(firstFrame?.(jpeg => {
      expect(jpeg.height).toBeGreaterThan(0);
      expect(jpeg.width).toBeGreaterThan(0);
      expect(jpeg.data.length).toBeGreaterThan(0);
      return true;
    })).toBe(true);
    const retained = await reader(lifetime.signal);
    if (!retained) throw new Error("Expected a prepared native JPEG before group exit");
    const neverEmit = jest.fn((): true => true);
    const expired = AbortSignal.timeout(5_000);
    const ended = new Promise<boolean>(resolve => {
      const stop = () => { expired.removeEventListener("abort", timeout); resolve(true); };
      const timeout = () => { selected.ended.removeEventListener("abort", stop); resolve(false); };
      expired.addEventListener("abort", timeout, { once: true });
      selected.ended.addEventListener("abort", stop, { once: true });
    });
    await control.evaluate(tabId => (globalThis as ExtensionContext).chrome.tabs.ungroup(tabId), first.native.tabId);
    await expect(ended).resolves.toBe(true);
    expect(retained(neverEmit)).toBe(false);
    expect(neverEmit).not.toHaveBeenCalled();
    expect(refs()).toEqual([neighbor.tabId]);
    expect(projection?.current()).toBeNull();
    expect(runtime.createBrowserOnlyLocalSelection(lifetime.signal)).toBeNull();
    expect(await reader(lifetime.signal)).toBeNull();
    expect(await groups()).toEqual([first.native.groupId]);
    expect(groupedPage.isClosed()).toBe(false);

    const observerPage = browser.pages().find(page => page.url() === extensionOrigin + "/observe.html");
    if (!observerPage) throw new Error("Expected the owned observer document");
    await observerPage.close();
    expect(group.ended.aborted).toBe(true);
    expect(refs()).toBeNull();
  } finally {
    lifetime.abort();
    try { if (runtime) await runtime.shutdown(); else await driver.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}, 30_000);
