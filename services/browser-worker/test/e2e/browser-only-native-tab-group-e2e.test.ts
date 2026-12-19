import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "@jest/globals";
import { chromium, type BrowserContext } from "playwright";

type NativeTab = { id?: number; windowId: number; groupId: number };
type ExtensionContext = typeof globalThis & {
  chrome: {
    tabs: {
      getCurrent(): Promise<NativeTab | undefined>;
      get(tabId: number): Promise<NativeTab>;
      group(options: { tabIds: number; groupId?: number; createProperties?: { windowId: number } }): Promise<number>;
      ungroup(tabId: number): Promise<void>;
    };
    tabGroups: { query(options: { windowId: number }): Promise<Array<{ id: number }>>; TAB_GROUP_ID_NONE: number };
  };
  groupChanges: Record<number, number>;
};

// The dedicated Linux CI step opts in and requires a nominal PASS. Do not
// duplicate this sandbox-specific proof in the generic Worker test suite.
const sandboxedChromiumTest = process.env.MCP_REQUIRE_SANDBOXED_NATIVE_TAB_GROUP === "1" ? it : it.skip;
sandboxedChromiumTest("creates and reuses one real Chromium tab group and observes a tab leaving it", async () => {
  // This checks Chromium navigation and native membership on the same Page; not MCP authorization.
  const directory = await mkdtemp(join(tmpdir(), "mcp-native-tab-group-"));
  const extension = join(directory, "extension");
  let context: BrowserContext | undefined;
  try {
    await mkdir(extension);
    await Promise.all([
      writeFile(join(extension, "manifest.json"), JSON.stringify({
        manifest_version: 3, name: "MCP native tab group fixture", version: "1.0.0",
        permissions: ["tabGroups"],
        background: { service_worker: "observe.js" },
      })),
      writeFile(join(extension, "observe.js"), `
globalThis.groupChanges = Object.create(null);
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (typeof changeInfo.groupId === "number") globalThis.groupChanges[tabId] = changeInfo.groupId;
});
`),
      writeFile(join(extension, "bind.html"), "<!doctype html><title>Native tab identity</title>"),
    ]);
    const browser = await chromium.launchPersistentContext(join(directory, "profile"), {
      channel: "chromium", headless: true, chromiumSandbox: true,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    context = browser;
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
    const observer = browser.serviceWorkers()[0] ?? await browser.waitForEvent("serviceworker", { timeout: 7_000 });
    const extensionOrigin = new URL(observer.url());
    expect(extensionOrigin.protocol).toBe("chrome-extension:");
    const bindPage = async () => {
      const page = await browser.newPage();
      await page.goto(`chrome-extension://${extensionOrigin.host}/bind.html`);
      const binding = await page.evaluate(async () => {
        const tab = await (globalThis as ExtensionContext).chrome.tabs.getCurrent();
        return tab?.id === undefined ? null : { tabId: tab.id, windowId: tab.windowId };
      });
      if (!binding) throw new Error("Chromium did not bind this exact Page to a native tab");
      // Both Pages deliberately have identical visible content; the native identity
      // came from the same Page while it was at the fixture's own extension document.
      await page.goto("data:text/html,%3Cp%3ESynthetic%20MCP%20tab%3C%2Fp%3E");
      expect(page.context()).toBe(browser);
      expect(browser.pages()).toContain(page);
      expect(page.isClosed()).toBe(false);
      return { page, binding };
    };
    const { page: groupedPage, binding: first } = await bindPage();
    const { page: neighborPage, binding: second } = await bindPage();
    expect(first.tabId).not.toBe(second.tabId);
    expect(first.windowId).toBe(second.windowId);
    const groups = () => observer.evaluate(async windowId =>
      (await (globalThis as ExtensionContext).chrome.tabGroups.query({ windowId })).map(group => group.id), first.windowId);
    expect(await groups()).toEqual([]);
    const created = await observer.evaluate(({ tabId, windowId }) =>
      (globalThis as ExtensionContext).chrome.tabs.group({ tabIds: tabId, createProperties: { windowId } }), first);
    const reused = await observer.evaluate(({ tabId, groupId }) =>
      (globalThis as ExtensionContext).chrome.tabs.group({ tabIds: tabId, groupId }), { tabId: second.tabId, groupId: created });
    expect(reused).toBe(created);
    const membership = () => observer.evaluate(async ({ one, two }) => {
      const { tabs, tabGroups } = (globalThis as ExtensionContext).chrome;
      return { one: (await tabs.get(one)).groupId, two: (await tabs.get(two)).groupId, none: tabGroups.TAB_GROUP_ID_NONE };
    }, { one: first.tabId, two: second.tabId });
    expect(await membership()).toMatchObject({ one: created, two: created });
    expect(await groups()).toEqual([created]);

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
    await groupedPage.getByRole("link", { name: "Open details" }).click();
    await groupedPage.waitForURL(detailUrl);
    expect(await groupedPage.title()).toBe("Detail");
    const detailDocument = await mainDocument();
    expect(detailDocument.frameId).toBe(startDocument.frameId);
    expect(detailDocument.loaderId).not.toBe(startDocument.loaderId);
    expect(await groupedPage.evaluate(() => scrollY)).toBe(0);
    await groupedPage.mouse.move(50, 200);
    await groupedPage.mouse.wheel(0, 1200);
    await groupedPage.waitForFunction(() => scrollY > 600);
    await groupedPage.goBack();
    await groupedPage.waitForURL(startUrl);
    expect(await groupedPage.title()).toBe("Start");
    expect((await mainDocument()).frameId).toBe(startDocument.frameId);
    await pageSession.detach();
    expect(openedDocuments).toEqual([startUrl, detailUrl, startUrl]);
    expect(neighborPage.url()).toBe("data:text/html,%3Cp%3ESynthetic%20MCP%20tab%3C%2Fp%3E");
    expect(await membership()).toMatchObject({ one: created, two: created });

    // The native identity was read from this exact Page before its first
    // navigation; remove that tab, not the neighboring Page with the same group.
    await observer.evaluate(tabId => (globalThis as ExtensionContext).chrome.tabs.ungroup(tabId), first.tabId);
    const after = await membership();
    expect(after).toMatchObject({ one: after.none, two: created });
    expect(await groups()).toEqual([created]);
    let observed: number | null = null;
    const deadline = Date.now() + 5_000;
    do {
      observed = await observer.evaluate(tabId => (globalThis as ExtensionContext).groupChanges[tabId] ?? null, first.tabId);
      if (observed === after.none) break;
      await delay(25);
    } while (Date.now() < deadline);
    expect(observed).toBe(after.none);
    expect(groupedPage.url()).toBe(startUrl);
    expect(groupedPage.isClosed()).toBe(false);
  } finally {
    try { await context?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
});
