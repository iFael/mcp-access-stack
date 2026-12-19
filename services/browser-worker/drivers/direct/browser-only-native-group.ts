import type { BrowserContext, Page } from "playwright";

type NativeTab = { id?: number; windowId: number; groupId: number };
type GroupChrome = typeof globalThis & {
  chrome: {
    tabs: {
      getCurrent(): Promise<NativeTab | undefined>;
      get(tabId: number): Promise<NativeTab>;
      group(input: { tabIds: number; groupId?: number; createProperties?: { windowId: number } }): Promise<number>;
      onUpdated: { addListener(listener: (id: number, change: { groupId?: number }, tab: NativeTab) => void): void };
      onRemoved: { addListener(listener: (id: number) => void): void };
      onDetached: { addListener(listener: (id: number) => void): void };
    };
    tabGroups: {
      onRemoved: { addListener(listener: (group: { id: number; windowId: number }) => void): void };
    };
  };
};

// Fixed private document with no background worker, site permissions,
// externally_connectable, network listener or change to site SW policy.
export function browserOnlyNativeGroupManifest(publicKey: string) {
  return { manifest_version: 3, name: "MCP browser-only native group", version: "1.0.0",
    key: publicKey, permissions: ["tabGroups"] } as const;
}

type LocalNativeGroup = Readonly<{
  bindUrl: string;
  ended: AbortSignal;
  member(page: Page): AbortSignal | null;
  bind(page: Page): Promise<Readonly<{ tabId: number; windowId: number; groupId: number }> | null>;
}>;

/** Explicit trusted composition only. The launcher must own this context and
 * extension origin; the caller must independently own each Page it binds.
 * Binding happens on the Page's private bootstrap document, not on site
 * content, and never implicitly adopts restored or focused pages. */
export async function observeBrowserOnlyNativeGroup(
  context: BrowserContext, extensionOrigin: string, lifetime: AbortSignal,
): Promise<LocalNativeGroup | null> {
  if (!/^chrome-extension:\/\/[a-p]{32}$/u.test(extensionOrigin) || lifetime.aborted) return null;
  const ended = new AbortController();
  const stop = () => ended.abort();
  lifetime.addEventListener("abort", stop, { once: true });
  context.once("close", stop);
  const observerUrl = extensionOrigin + "/observe.html";
  const bindUrl = extensionOrigin + "/bind.html";
  const observer = await context.newPage().catch(() => null);
  if (!observer) { stop(); return null; }
  const byPage = new WeakMap<Page, AbortSignal>();
  const byTab = new Map<number, { abort: AbortController; groupId: number; windowId: number }>();
  let group: { id: number; windowId: number } | undefined;
  let binding = false;
  let checkTimer: NodeJS.Timeout | undefined;
  let checkDeadline: NodeJS.Timeout | undefined;
  const cleanup = () => {
    clearTimeout(checkTimer);
    clearTimeout(checkDeadline);
    lifetime.removeEventListener("abort", stop);
    context.off("close", stop);
    for (const item of byTab.values()) item.abort.abort();
    byTab.clear();
    void observer.close().catch(() => {});
  };
  if (ended.signal.aborted) { cleanup(); return null; }
  ended.signal.addEventListener("abort", cleanup, { once: true });
  const live = () => !lifetime.aborted && !ended.signal.aborted && !observer.isClosed() && observer.url() === observerUrl;
  observer.once("close", stop);
  observer.once("crash", stop);
  const retire = (tabId: number) => {
    const item = byTab.get(tabId);
    item?.abort.abort();
    byTab.delete(tabId);
  };
  try {
    await observer.goto(observerUrl);
    observer.on("framenavigated", frame => { if (frame === observer.mainFrame()) stop(); });
    await observer.exposeBinding("mcpGroupObservation", ({ page, frame }, value: unknown) => {
      if (!live() || page !== observer || frame !== observer.mainFrame() || frame.url() !== observerUrl) return;
      if (!Array.isArray(value) || value.length !== 3 || !value.every(Number.isSafeInteger)) { stop(); return; }
      const [tabId, groupId, windowId] = value as [number, number, number];
      if (tabId === -1) {
        if (group?.id === groupId && group.windowId === windowId) stop();
        return;
      }
      const item = byTab.get(tabId);
      if (item && (item.groupId !== groupId || item.windowId !== windowId)) retire(tabId);
    });
    await observer.evaluate(() => {
      const window = globalThis as GroupChrome & { mcpGroupObservation(value: number[]): Promise<void> };
      const { tabs, tabGroups } = window.chrome;
      const send = (values: number[]) => { void window.mcpGroupObservation(values).catch(() => {}); };
      tabs.onUpdated.addListener((id, change, tab) => {
        if (typeof change.groupId === "number") send([id, change.groupId, tab.windowId]);
      });
      tabs.onRemoved.addListener(id => send([id, -1, -1]));
      tabs.onDetached.addListener(id => send([id, -1, -1]));
      tabGroups.onRemoved.addListener(group => send([-1, group.id, group.windowId]));
    });
    if (!live()) { stop(); return null; }
  } catch { stop(); return null; }
  // Native events retire immediately on observation; an unresponsive
  // private document must also retire instead of leaving a stale positive.
  const check = async () => {
    if (!live()) { stop(); return; }
    const known = [...byTab];
    checkDeadline = setTimeout(stop, 1_200);
    checkDeadline.unref();
    try {
      const actual = await observer.evaluate(async ids => {
        const tabs = (globalThis as GroupChrome).chrome.tabs;
        return await Promise.all(ids.map(async id => {
          try {
            const { groupId, windowId } = await tabs.get(id);
            return { groupId, windowId };
          } catch { return null; }
        }));
      }, known.map(([id]) => id));
      if (!live()) return;
      known.forEach(([id, item], index) => {
        if (byTab.get(id) !== item) return;
        const observed = actual[index];
        if (observed?.groupId !== item.groupId || observed.windowId !== item.windowId) retire(id);
      });
    } catch { stop(); }
    finally {
      clearTimeout(checkDeadline);
      if (live()) {
        checkTimer = setTimeout(() => { void check(); }, 300);
        checkTimer.unref();
      }
    }
  };
  void check();

  return Object.freeze({
    bindUrl,
    ended: ended.signal,
    member(page: Page) {
      const value = byPage.get(page);
      return live() && page.context() === context && !page.isClosed() && value && !value.aborted ? value : null;
    },
    async bind(page: Page) {
      if (!live() || binding || byPage.has(page) || page === observer || page.context() !== context ||
          page.isClosed() || page.url() !== bindUrl || byTab.size >= 100) return null;
      binding = true;
      try {
        const tab = await page.evaluate(() => (globalThis as GroupChrome).chrome.tabs.getCurrent());
        if (!live() || page.url() !== bindUrl || !tab || tab.id === undefined || !Number.isSafeInteger(tab.id) ||
            tab.id < 0 || !Number.isSafeInteger(tab.windowId) || tab.windowId < 0 ||
            group && tab.windowId !== group.windowId || byTab.has(tab.id)) return null;
        const tabId = tab.id;
        const groupId = await observer.evaluate(async ({ tabId, windowId, expected }) => {
          const chrome = (globalThis as GroupChrome).chrome;
          const initial = await chrome.tabs.get(tabId);
          if (initial.windowId !== windowId || initial.groupId !== -1 && initial.groupId !== expected) return null;
          return initial.groupId === expected ? expected : chrome.tabs.group(expected === undefined
            ? { tabIds: tabId, createProperties: { windowId } } : { tabIds: tabId, groupId: expected });
        }, { tabId, windowId: tab.windowId, expected: group?.id });
        if (!live() || page.url() !== bindUrl || groupId == null || !Number.isSafeInteger(groupId) ||
            groupId < 0 || group && group.id !== groupId) return null;
        const abort = new AbortController();
        byTab.set(tabId, { abort, groupId, windowId: tab.windowId });
        byPage.set(page, abort.signal);
        const close = () => retire(tabId);
        page.once("close", close);
        page.once("crash", close);
        const confirmed = await observer.evaluate(id => (globalThis as GroupChrome).chrome.tabs.get(id), tabId);
        if (!live() || abort.signal.aborted || page.url() !== bindUrl ||
            confirmed.windowId !== tab.windowId || confirmed.groupId !== groupId) {
          retire(tabId); return null;
        }
        group ??= { id: groupId, windowId: tab.windowId };
        return Object.freeze({ tabId, windowId: tab.windowId, groupId });
      } catch { stop(); return null; }
      finally { binding = false; }
    },
  });
}
