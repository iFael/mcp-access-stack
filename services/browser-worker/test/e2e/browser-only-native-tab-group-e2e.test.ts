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
  // This checks only Chromium membership and Page identity; not MCP authorization.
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
    await browser.route(/^https?:\/\//u, route => route.abort());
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
      return binding;
    };
    const first = await bindPage();
    const second = await bindPage();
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

    await observer.evaluate(tabId => (globalThis as ExtensionContext).chrome.tabs.ungroup(tabId), second.tabId);
    const after = await membership();
    expect(after).toMatchObject({ one: created, two: after.none });
    expect(await groups()).toEqual([created]);
    let observed: number | null = null;
    const deadline = Date.now() + 5_000;
    do {
      observed = await observer.evaluate(tabId => (globalThis as ExtensionContext).groupChanges[tabId] ?? null, second.tabId);
      if (observed === after.none) break;
      await delay(25);
    } while (Date.now() < deadline);
    expect(observed).toBe(after.none);
  } finally {
    try { await context?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
});
