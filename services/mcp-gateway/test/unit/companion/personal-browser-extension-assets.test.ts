import nodeVm, { type Context as VmContext } from "node:vm";
import { browserActionResultSchema } from "@vs-code-gpt/shared";
import { describe, expect, it } from "@jest/globals";
import { buildPersonalBrowserExtensionAssets, sanitizePersonalDiagnosticText, PERSONAL_BROWSER_MUTATING_OPERATIONS } from "../../../src/companion/personal-browser-extension-assets.js";
import { summarizeCdpAccessibility } from "../../../src/companion/personal-browser-accessibility.js";

// These isolated VM fixtures load selected pieces of the ordinary local worker.
const localWorkerMode = extractConst(buildPersonalBrowserExtensionAssets("x".repeat(43), 3361).serviceWorker, "CLOUD_MODE");
const vm = {
  ...nodeVm,
  createContext(bindings: Record<string, unknown>) {
    const context = nodeVm.createContext(bindings);
    nodeVm.runInContext(localWorkerMode, context);
    return context;
  },
};

type FakeElement = ReturnType<typeof fakeElement>;

describe("personal browser extension assets", () => {
  it("reloads a newer unpacked extension only after active calls settle, preserving user tabs", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const calls: string[] = [];
    const pending = new Map<string, unknown>([["active", true]]);
    const held = new Map<string, unknown>([["7", true]]);
    const context = vm.createContext({
      EXTENSION_VERSION: "1.17.6", PERSONAL_HANDOFF_PREFIX: "mcpV3PersonalHandoff:",
      inFlightRequests: pending, mutationQueues: new Map(),
      personalRecordings: new Map(), personalNetworkCaptures: new Map(),
      personalDialogArms: new Map(), personalViewportSessions: new Map(),
      personalDebuggerTransitions: new Map(), personalTaskDebuggers: held,
      pendingPersonalOneUseConfirmations: new Map(),
      releasePersonalTaskDebugger: async (id: number) => { calls.push("detach:" + id); held.delete(String(id)); },
      endAllPersonalRecordings: () => { calls.push("stop-recordings"); },
      send: (message: { state?: string }) => { calls.push("status:" + message.state); },
      chrome: {
        storage: { session: { get: async () => ({}) } },
        runtime: { reload: () => { calls.push("reload"); } },
      },
      Date, Object, Promise,
      setTimeout: (callback: () => void) => { pending.clear(); callback(); },
    });
    vm.runInContext("let personalExtensionReloadPending = false;", context);
    const reload = vm.runInContext(
      `(${extractFunction(serviceWorker, "reloadPersonalExtensionWhenIdle")})`, context) as
      (version: string) => Promise<void>;
    await reload("1.17.7");
    expect(calls).toEqual(["detach:7", "stop-recordings", "status:reloading", "reload"]);
    await reload("1.17.6");
    expect(calls).toHaveLength(4);
    expect(serviceWorker).toContain("chrome.runtime.reload()");
  });

  it("defers automatic reload for a live user handoff or capture instead of interrupting it", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    let time = 0;
    const events: string[] = [];
    const context = vm.createContext({
      EXTENSION_VERSION: "1.17.6", PERSONAL_HANDOFF_PREFIX: "mcpV3PersonalHandoff:",
      inFlightRequests: new Map(), mutationQueues: new Map(),
      personalRecordings: new Map(), personalNetworkCaptures: new Map([["7", true]]),
      personalDialogArms: new Map(), personalViewportSessions: new Map(),
      personalDebuggerTransitions: new Map(), personalTaskDebuggers: new Map(),
      pendingPersonalOneUseConfirmations: new Map(),
      releasePersonalTaskDebugger: async () => { events.push("detached"); },
      endAllPersonalRecordings: () => { events.push("recordings-ended"); },
      send: (message: { state?: string }) => { events.push(message.state ?? "unknown"); },
      chrome: {
        storage: { session: { get: async () => ({
          "mcpV3PersonalHandoff:7": { reason: "login", done: false },
        }) } },
        runtime: { reload: () => { events.push("reload"); } },
      },
      Date: { now: () => { time += 10_000; return time; } },
      Object, Promise,
      setTimeout: (callback: () => void) => { callback(); },
    });
    vm.runInContext("let personalExtensionReloadPending = false;", context);
    const reload = vm.runInContext(
      `(${extractFunction(serviceWorker, "reloadPersonalExtensionWhenIdle")})`, context) as
      (version: string) => Promise<void>;
    await reload("1.17.7");
    expect(events).toEqual(["deferred"]);
    expect(events).not.toContain("reload");
    expect(events).not.toContain("detached");
  });

  it("has no toolbar popup and preserves the secure options page and native controls", () => {
    const assets = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const manifest = JSON.parse(assets.manifest) as {
      action: { default_popup?: string; default_title: string };
      options_page: string; version: string; permissions: string[];
    };
    expect(manifest.version).toBe("1.17.29");
    expect(manifest.action).not.toHaveProperty("default_popup");
    expect(manifest.action.default_title).toContain("compartilhar");
    expect(manifest.permissions).toContain("contextMenus");
    expect(manifest.options_page).toBe("secret-provision.html");
    expect(assets).not.toHaveProperty("popupHtml");
    expect(assets).not.toHaveProperty("tabSharingScript");
    expect(assets.serviceWorker).toContain("chrome.action?.onClicked");
    expect(assets.serviceWorker).toContain("chrome.contextMenus?.onClicked");
    expect(assets.secureChannelHtml).toContain('id="generate"');
    expect(assets.secureChannelHtml).toContain("secret-provision.js");
    expect(assets.secureChannelScript).toContain("mcp-secret-fill");
  });

  it("restores the toolbar badge after navigation only for currently authorized shared tabs", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const badges: Array<[number, string]> = [];
    const localUrl = "file:///C:/preview.html";
    let owned: Record<string, unknown> = { "7": { ownership: "user", mcpGroupId: 40,
      localHtmlGrant: { url: localUrl, documentId: "doc-1" } } };
    let tab = { id: 7, url: localUrl, groupId: 40, status: "complete" };
    let handoff: { done?: boolean } | undefined;
    let permission = true;
    const context = vm.createContext({
      URL, Number, String, Object, Promise,
      withOwnershipLock: async (fn: () => Promise<unknown>) => fn(),
      readOwnedTabs: async () => owned,
      readPersonalHandoff: async () => handoff,
      readPendingPersonalShare: async () => undefined,
      personalShareTarget: (url: string) => {
        if (!url.startsWith("https://")) throw Error("blocked");
        return url;
      },
      readLocalHtmlGrant: async () => {
        if (!permission) throw Error("denied");
        return { url: tab.url, documentId: "doc-2" };
      },
      chrome: {
        tabs: { get: async () => tab },
        action: {
          setBadgeBackgroundColor: async () => undefined,
          setBadgeText: async ({ tabId, text }: { tabId: number; text: string }) => { badges.push([tabId, text]); },
        },
      },
    });
    for (const fn of ["setPersonalSharedBadge", "refreshPersonalToolbarBadge"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    const refresh = vm.runInContext("refreshPersonalToolbarBadge", context) as (id: number) => Promise<void>;
    await refresh(7);
    expect(badges.at(-1)).toEqual([7, "MCP"]);
    permission = false;
    await refresh(7);
    expect(badges.at(-1)).toEqual([7, ""]);
    permission = true;
    tab.url = "file:///C:/other.html";
    await refresh(7);
    expect(badges.at(-1)).toEqual([7, ""]);
    tab.url = localUrl;
    tab.groupId = 41;
    await refresh(7);
    expect(badges.at(-1)).toEqual([7, ""]);
    tab.groupId = 40;
    handoff = {};
    await refresh(7);
    expect(badges.at(-1)).toEqual([7, "VOCÊ"]);
    handoff = { done: true };
    await refresh(7);
    expect(badges.at(-1)).toEqual([7, "MCP"]);
    owned = {};
    const before = badges.length;
    await refresh(7);
    expect(badges).toHaveLength(before);
    expect(serviceWorker).toContain('changeInfo?.status === "complete"');
    expect(serviceWorker).toContain("refreshPersonalToolbarBadge(tabId)");
  });

  it("toggles sharing only the clicked tab and never closes it", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const owned: Record<string, { ownership: string; mcpGroupId?: number }> = {
      "7": { ownership: "mcp", mcpGroupId: 23 },
      "8": { ownership: "user", mcpGroupId: 23 },
    };
    const events: Array<Record<string, unknown>> = [];
    const context = vm.createContext({
      URL, Number, Object, String, PERSONAL_REVOKE_MENU_ID: "mcp-revoke-site",
      enqueueMutation: async (_key: string, job: () => Promise<unknown>) => job(),
      readOwnedTabs: async () => owned,
      releasePersonalGroupTab: async (id: number) => {
        events.push({ action: "release", id }); delete owned[String(id)];
      },
      setPersonalSharedBadge: async (id: number, value: boolean) => { events.push({ action: "badge", id, value }); },
      personalTabSharingDispatch: async (input: { type: string; tabId: number }) => {
        events.push(input);
        if (input.type === "mcp-tab-share") owned[String(input.tabId)] = { ownership: "user", mcpGroupId: 23 };
        if (input.type === "mcp-tab-unshare") delete owned[String(input.tabId)];
      },
      assertPersonalNavigationTarget: (url: string) => {
        if (!url.startsWith("https://")) throw new Error("private");
        return url;
      },
      chrome: {
        tabs: {
          get: async (id: number) => ({ id, groupId: 23 }),
          ungroup: async (id: number) => { events.push({ action: "ungroup", id }); },
        },
      },
    });
    const toggle = vm.runInContext(`(${extractFunction(serviceWorker, "personalBrowserToolbarClick")})`, context) as
      (tab: { id?: number | string }) => Promise<boolean>;
    const revoke = vm.runInContext(`(${extractFunction(serviceWorker, "personalBrowserRevokeMenuClick")})`, context) as
      (info: { menuItemId: string }, tab: { id: number; url: string }) => Promise<boolean>;
    await expect(toggle({ id: 7 })).resolves.toBe(true);
    await expect(toggle({ id: 8 })).resolves.toBe(true);
    await expect(toggle({ id: 9 })).resolves.toBe(true);
    await expect(toggle({ id: 9 })).resolves.toBe(true);
    await expect(toggle({ id: "9" })).resolves.toBe(false);
    await expect(revoke({ menuItemId: "mcp-revoke-site" }, { id: 7, url: "https://example.com/a" }))
      .resolves.toBe(true);
    expect(events.filter((x) => x.action === "release")).toEqual([{ action: "release", id: 7 }]);
    expect(events.filter((x) => x.type === "mcp-tab-share")).toEqual([{ type: "mcp-tab-share", tabId: 9 }]);
    expect(events.filter((x) => x.type === "mcp-tab-unshare")).toEqual([
      { type: "mcp-tab-unshare", tabId: 8 }, { type: "mcp-tab-unshare", tabId: 9 },
    ]);
    expect(events).not.toContainEqual(expect.objectContaining({ action: "close" }));
    owned["8"] = { ownership: "user", mcpGroupId: 23 };
    await expect(revoke({ menuItemId: "mcp-revoke-site" }, { id: 8, url: "https://example.com/a" })).resolves.toBe(true);
    expect(owned["8"]).toBeUndefined();
    expect(events.at(-1)).toEqual({ type: "mcp-tab-unshare", tabId: 8 });
    expect(serviceWorker).toContain('contexts: ["action"]');
  });

  it("registers native toolbar and context-menu actions without a popup", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const start = serviceWorker.indexOf("chrome.action?.onClicked?.addListener");
    const end = serviceWorker.indexOf("// Remove plan approvals and navigation restrictions", start);
    const events: string[] = [];
    let toolbar: ((tab: { id: number; url?: string }) => void) | undefined;
    let contextMenu: ((info: { menuItemId: string }, tab: { id: number }) => void) | undefined;
    let installed: (() => void) | undefined;
    let created: Record<string, unknown> | undefined;
    const ctx = vm.createContext({
      localHtmlUrl: (url: string) => url.endsWith(".html") ? url : undefined,
      personalBrowserToolbarClick: async (_tab: unknown, localPermission?: Promise<boolean>) => {
        events.push(localPermission ? "local:" + String(await localPermission) : "stop");
      },
      personalBrowserRevokeMenuClick: async () => { events.push("revoke"); },
      connect: () => { events.push("connect"); },
      PERSONAL_REVOKE_MENU_ID: "mcp-revoke-site",
      chrome: {
        action: { onClicked: { addListener: (f: typeof toolbar) => { toolbar = f; } } },
        permissions: { request: async () => { events.push("permission"); return true; } },
        contextMenus: {
          onClicked: { addListener: (f: typeof contextMenu) => { contextMenu = f; } },
          removeAll: (callback: () => void) => callback(),
          create: (value: Record<string, unknown>, callback: () => void) => { created = value; callback(); },
        },
        runtime: {
          lastError: undefined,
          onStartup: { addListener: () => undefined },
          onInstalled: { addListener: (f: typeof installed) => { installed = f; } },
        },
      },
    });
    vm.runInContext(serviceWorker.slice(start, end), ctx);
    expect(toolbar).toBeDefined();
    expect(contextMenu).toBeDefined();
    installed!();
    expect(created).toMatchObject({
      id: "mcp-revoke-site", title: "Revogar permissões do MCP neste site", contexts: ["action"],
    });
    toolbar!({ id: 7 });
    contextMenu!({ menuItemId: "mcp-revoke-site" }, { id: 7 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual(["connect", "stop", "revoke"]);
    toolbar!({ id: 8, url: "file:///C:/preview.html" });
    expect(events.at(-1)).toBe("permission"); // before any awaited work
    await new Promise(resolve => setImmediate(resolve));
    expect(events.at(-1)).toBe("local:true");
    toolbar!({ id: 9, url: "file:///C:/passwords.txt" });
    await new Promise(resolve => setImmediate(resolve));
    expect(events.filter(event => event === "permission")).toHaveLength(1);
  });

  it("reads an owned top-level document to bounded completeness and fails closed on navigation", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const invoked: string[] = [];
    let stale = false;
    const context = vm.createContext({
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      assertPersonalNavigationTarget: (url: string) => url,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ url: "https://example.com/" }) },
        scripting: { executeScript: async ({ func, args }: {
          func: { name: string }; args: unknown[];
        }) => {
          invoked.push(func.name);
          expect(args[3]).toBe("https://example.com/");
          return [{ result: stale ? { stale: true } : {
            found: true, value: "Entire document",
            ...(func.name === "extractCompletePersonalFrame" ? {
              completeness: { status: "complete", reason: "end-of-document",
                mode: "document", pages: 1, scrolls: 2, bytes: 15 },
            } : {}),
          } }];
        } },
      },
    });
    for (const name of ["extractPage", "extractCompletePersonalFrame", "readPersonalExtraction", "extract"]) {
      vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    const extract = vm.runInContext("extract", context) as (input: unknown) => Promise<unknown>;
    await expect(extract({ tabId: "personal:7", completion: "document", format: "text" }))
      .resolves.toMatchObject({
        tabId: "personal:7", value: "Entire document",
        completeness: { status: "complete", mode: "document" },
      });
    await expect(extract({ tabId: "personal:7", completion: "visible" }))
      .resolves.toMatchObject({ value: "Entire document" });
    expect(invoked).toEqual(["extractCompletePersonalFrame", "extractPage"]);
    stale = true;
    await expect(extract({ tabId: "personal:7", completion: "document" }))
      .rejects.toMatchObject({ code: "FRAME_NOT_READY" });
  });

  it("follows only same-origin public rel=next pages within bounds and stops on cycles", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const site = (path: string) => `https://shop.example/${path}`;
    let pages: Record<string, { text: string; next?: string }> = {};
    let current = "";
    const updates: string[] = [];
    const listeners = new Set<(tabId: number, change: { status?: string }) => void>();
    const metadata: Record<string, unknown> = {};
    const context = vm.createContext({
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => metadata,
      updateMetadata: async () => undefined, throwIfAborted: () => undefined,
      axTargetsByTab: new Map(), cancellationError: () => new Error("cancelled"),
      preservePersonalConsole: async () => undefined,
      assertPersonalNavigationTarget: (url: string) => {
        if (new URL(url).hostname.endsWith(".internal")) {
          throw Object.assign(new Error("private"), { code: "NAVIGATION_BLOCKED" });
        }
        return url;
      },
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      URL, TextEncoder, Date, Math, Number, JSON, String, Promise, Set, setTimeout, clearTimeout,
      chrome: {
        tabs: {
          get: async () => ({ url: current }),
          update: async (_tabId: number, { url }: { url: string }) => {
            updates.push(url);
            setTimeout(() => {
              current = url;
              for (const listener of [...listeners]) listener(7, { status: "loading" });
              for (const listener of [...listeners]) listener(7, { status: "complete" });
            }, 0);
          },
          onUpdated: {
            addListener: (listener: (tabId: number, change: { status?: string }) => void) => listeners.add(listener),
            removeListener: (listener: (tabId: number, change: { status?: string }) => void) => listeners.delete(listener),
          },
        },
        scripting: { executeScript: async ({ func, args }: { func: { name: string }; args: unknown[] }) => {
          const page = pages[current];
          if (func.name === "readPersonalNextPageLink") {
            expect(args[0]).toBe(current);
            return [{ result: page?.next ?? null }];
          }
          return [{ result: { found: true, value: page!.text, completeness: {
            status: "complete", reason: "end-of-document", mode: "document", pages: 1, scrolls: 1, bytes: 1,
          } } }];
        } },
      },
    });
    for (const name of ["extractPage", "extractCompletePersonalFrame", "readPersonalExtraction",
      "extractWithSafePagination", "withoutPersonalHash", "personalTextSignature", "boundPersonalText",
      "probePersonalNextPage", "readPersonalNextPageLink", "loadPersonalTabUrl", "extract"]) {
      vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    vm.runInContext("const PERSONAL_PAGINATION_MAX_PAGES = 5; const PERSONAL_PAGINATION_MAX_BYTES = 480000;" +
      " const PERSONAL_PAGINATION_BUDGET_MS = 50000;", context);
    const extract = vm.runInContext("extract", context) as (input: unknown) => Promise<{
      value: unknown; completeness: Record<string, unknown>;
    }>;
    const run = async (start: string, input: Record<string, unknown> = {}) => {
      current = start;
      updates.length = 0;
      return extract({ tabId: "personal:7", completion: "document-and-safe-pagination", ...input });
    };

    pages = {
      [site("list?page=1")]: { text: "Pedido 1", next: "list?page=2" },
      [site("list?page=2")]: { text: "Pedido 2", next: site("list?page=3#topo") },
      [site("list?page=3#topo")]: { text: "Pedido 3" },
    };
    for (const [url, page] of Object.entries(pages)) {
      if (page.next && !page.next.startsWith("https:")) page.next = new URL(page.next, url).href;
    }
    await expect(run(site("list?page=1"))).resolves.toMatchObject({
      value: "Pedido 1\n\nPedido 2\n\nPedido 3",
      completeness: { status: "complete", reason: "pagination-end", mode: "document-and-safe-pagination",
        pages: 3, scrolls: 3 },
    });
    expect(updates).toEqual([site("list?page=2"), site("list?page=3#topo")]);
    expect(metadata.requestedUrl).toBe(site("list?page=3#topo"));

    pages = {
      [site("a")]: { text: "A", next: "https://other.example/b" },
    };
    await expect(run(site("a"))).resolves.toMatchObject({ value: "A",
      completeness: { status: "partial", reason: "unsafe-pagination", pages: 1, paginationAvailable: true } });
    pages = { [site("a")]: { text: "A", next: "https://shop.internal/b" } };
    await expect(run(site("a"))).resolves.toMatchObject({
      completeness: { reason: "unsafe-pagination", paginationAvailable: true } });
    expect(updates).toEqual([]);

    pages = {
      [site("a")]: { text: "A", next: site("b") },
      [site("b")]: { text: "B", next: site("a#again") },
    };
    await expect(run(site("a"))).resolves.toMatchObject({ value: "A\n\nB",
      completeness: { status: "partial", reason: "cycle", pages: 2 } });
    pages = {
      [site("a")]: { text: "Same", next: site("b") },
      [site("b")]: { text: "Same", next: site("c") },
    };
    await expect(run(site("a"))).resolves.toMatchObject({ value: "Same",
      completeness: { reason: "cycle", pages: 1 } });

    pages = Object.fromEntries(Array.from({ length: 7 }, (_, index) =>
      [site(`p${index}`), { text: `P${index}`, next: site(`p${index + 1}`) }]));
    await expect(run(site("p0"))).resolves.toMatchObject({
      completeness: { status: "partial", reason: "page-limit", pages: 5, paginationAvailable: true } });
    expect(updates).toHaveLength(4);

    pages = { [site("a")]: { text: "A", next: site("b") } };
    await expect(run(site("a"), { format: "html" })).resolves.toMatchObject({
      completeness: { reason: "unsafe-pagination", paginationAvailable: true } });
    await expect(run(site("a"), { ref: "p-1" })).resolves.toMatchObject({
      completeness: { reason: "unsafe-pagination" } });
    metadata.sticky = true;
    await expect(run(site("a"))).resolves.toMatchObject({ completeness: { reason: "unsafe-pagination" } });
    expect(updates).toEqual([]);

    const queue = vm.createContext({ MUTATING_OPERATIONS: new Set(PERSONAL_BROWSER_MUTATING_OPERATIONS) });
    vm.runInContext(extractFunction(serviceWorker, "mutationQueueKey"), queue);
    const queueKey = vm.runInContext("mutationQueueKey", queue) as (operation: string, input: unknown) => unknown;
    expect(queueKey("extract", { tabId: "personal:7", completion: "document-and-safe-pagination" }))
      .toBe("tab:personal:7");
    expect(queueKey("extract", { tabId: "personal:7", completion: "document" })).toBeNull();
  });

  it("collects a previously observed element ref in document mode without leaking unrelated DOM", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const scroll = { scrollTop: 3, scrollHeight: 100, clientHeight: 100 };
    const child = Object.assign(scroll, {
      tagName: "DIV", isConnected: true, innerText: "Bound element text",
    });
    const context = vm.createContext({
      document: { body: { tagName: "BODY", innerText: "Sensitive unrelated text" },
        scrollingElement: { scrollTop: 0, clientHeight: 500, scrollHeight: 500 } },
      location: { href: "https://example.com/" },
      TextEncoder, Date, setTimeout: (fn: () => void) => { fn(); return 0; },
    });
    vm.runInContext(extractFunction(serviceWorker, "extractCompletePersonalFrame"), context);
    vm.runInContext("globalThis.__mcpV3OwnedRefElements = new Map([['p-1', globalThis.testChild]])",
      Object.assign(context, { testChild: child }));
    const collect = vm.runInContext("extractCompletePersonalFrame", context) as
      (...args: unknown[]) => Promise<Record<string, unknown>>;
    const response = await collect("p-1", null, "text", "https://example.com/");
    expect(response).toMatchObject({ found: true, value: "Bound element text",
      completeness: { mode: "document", status: "complete" } });
    expect(JSON.stringify(response)).not.toContain("Sensitive unrelated text");
    expect(child.scrollTop).toBe(3);
    child.isConnected = false;
    await expect(collect("p-1", null, "text", "https://example.com/"))
      .resolves.toMatchObject({ found: false });
  });

  it("runs multi-frame read-only legacy sequences with indexed refs, assertions and bounded waits", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const calls: string[] = [];
    let waits = 0;
    const frame = { frameId: 15, documentId: "doc1", status: "ready",
      path: ["menu"], url: "https://child.example/" };
    const context = vm.createContext({
      performance: { now: () => 20 }, Date,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      inspectPersonalFrameGraph: async () => ({ byId: new Map([[15, frame]]) }),
      personalLegacyRefsByTab: new Map([[7, new Map([["lref_12345678", { documentId: "doc1", frameId: 15, frameUrl: "https://child.example/", framePath: ["menu"], selector: "#save", elementToken: 1 }]])]]),
      domIndex: async (input: { framePath: string[] }) => {
        calls.push("index");
        return { items: [{ ref: "lref_12345678", selector: "#save",
          tag: "button", text: "Save" }], truncated: false, totalCount: 1, ...input };
      },
      delay: async () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: { scripting: { executeScript: async ({ target, func, args }: {
        target: { frameIds: number[] }; func: { name: string }; args: unknown[];
      }) => {
        calls.push("probe");
        expect(func.name).toBe("probePersonalLegacyReadStep");
        expect(target.frameIds).toEqual([15]);
        expect(args[0]).toBe("https://child.example/");
        const step = args[1] as { action: string };
        const value = step.action === "waitFor"
          ? { satisfied: ++waits >= 2 }
          : step.action === "assert" ? { asserted: true }
            : { found: true, value: "Sanitized content" };
        return [{ frameId: 15, documentId: "doc1", result: value }];
      } } },
    });
    vm.runInContext(extractFunction(serviceWorker, "probePersonalLegacyReadStep"), context);
    vm.runInContext(extractFunction(serviceWorker, "frameSequence"), context);
    const sequence = vm.runInContext("frameSequence", context) as
      (value: unknown) => Promise<Record<string, unknown>>;
    const input = {
      tabId: "personal:7", steps: [
        { action: "index", framePath: ["menu"], limit: 5 },
        { action: "extract", framePath: ["menu"],
          locator: { ref: "lref_12345678" } },
        { action: "assert", framePath: ["menu"],
          locator: { selector: "#save" }, condition: "exists" },
        { action: "waitFor", framePath: ["menu"],
          locator: { selector: "#save" }, state: "visible", timeoutMs: 1000 },
      ],
    };
    const result = await sequence(input);
    expect(result).toMatchObject({ tabId: "personal:7", completed: true,
      steps: [{ action: "index", completed: true },
        { action: "extract", value: "Sanitized content" },
        { action: "assert", completed: true }, { action: "waitFor", completed: true }],
      telemetry: { strategy: "chrome-frame-readonly" } });
    expect(calls.filter(c => c === "index")).toHaveLength(1);
    expect(waits).toBe(2);
  });

  it("rejects unguarded legacy mutations before executing any read, and rejects stale indexed refs", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    let injected = 0;
    const context = vm.createContext({
      performance: { now: () => 1 }, Date,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      inspectPersonalFrameGraph: async () => ({ byId: new Map([
        [15, { frameId: 15, path: ["menu"], url: "https://child.example/", status: "ready",
          documentId: "doc1" }],
      ]) }),
      personalLegacyRefsByTab: new Map(),
      domIndex: async () => ({ items: [], truncated: false, totalCount: 0 }),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: { scripting: { executeScript: async () => {
        injected += 1;
        return [{ frameId: 15, documentId: "doc1", result: { asserted: false } }];
      } } },
    });
    vm.runInContext(extractFunction(serviceWorker, "probePersonalLegacyReadStep"), context);
    vm.runInContext(extractFunction(serviceWorker, "frameSequence"), context);
    const sequence = vm.runInContext("frameSequence", context) as
      (input: unknown) => Promise<unknown>;
    await expect(sequence({ tabId: "personal:7", steps: [
      { action: "assert", condition: "frameReady" },
      { action: "click", framePath: ["menu"], locator: { selector: "#danger" } },
    ] })).rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    expect(injected).toBe(0);
    await expect(sequence({ tabId: "personal:7", steps: [
      { action: "extract", framePath: ["menu"], locator: { ref: "lref_deadbeef" } },
    ] })).rejects.toMatchObject({ code: "LOCATOR_NOT_FOUND" });
    expect(injected).toBe(0);
    await expect(sequence({ tabId: "personal:7", steps: [
      { action: "assert", framePath: ["menu"], condition: "frameReady" },
    ] })).rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
    expect(injected).toBe(1);
  });

  it("describes legacy mutation targets without field values and resolves select options exactly", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const option = (value: string, text: string, disabled = false) =>
      ({ value, textContent: text, disabled });
    const options = [option("", "Escolha"), option("sp", "São Paulo"), option("rj", "Rio", true), option("mg", "Minas")];
    const select = {
      tagName: "SELECT", disabled: false, multiple: false, options, value: "SECRET_SELECTED", isContentEditable: false,
      getAttribute: (name: string) => (name === "name" ? "uf" : null),
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 100, height: 20 }),
      scrollIntoView: () => undefined, innerText: "", textContent: "",
    };
    const button = {
      tagName: "INPUT", disabled: false, value: "Salvar", isContentEditable: false, form: { getAttribute: (name: string) => name === "method" ? "post" : null },
      getAttribute: (name: string) => ({ type: "submit" })[name as "type"] ?? null,
      getBoundingClientRect: () => ({ left: 10, top: 40, width: 80, height: 20 }),
      scrollIntoView: () => undefined, innerText: "", textContent: "",
      contains: () => true,
    };
    let current: unknown = select;
    const ctx = vm.createContext({
      location: { href: "https://child.example/" }, innerWidth: 800, innerHeight: 600,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      globalThis: {} as Record<string, unknown>,
      document: { readyState: "complete", body: { innerText: "" },
        querySelectorAll: () => [current], elementFromPoint: () => current },
    });
    vm.runInContext(extractFunction(serviceWorker, "probePersonalLegacyReadStep"), ctx);
    const probe = vm.runInContext("probePersonalLegacyReadStep", ctx) as
      (...args: unknown[]) => Record<string, unknown>;
    const url = "https://child.example/";
    const chosen = probe(url, { action: "select", locator: { name: "uf" }, value: "Minas" }, undefined);
    expect(chosen).toMatchObject({ found: true, point: { x: 60, y: 20 },
      option: { value: "mg", moves: 2 } });
    expect(JSON.stringify(chosen)).not.toContain("SECRET_SELECTED");
    expect(probe(url, { action: "select", locator: { name: "uf" }, value: "Rio" }, undefined))
      .toMatchObject({ missingOption: true });
    expect(probe(url, { action: "select", locator: { name: "uf" }, value: "nope" }, undefined))
      .toMatchObject({ missingOption: true });
    current = button;
    const locator = { selector: "#salvar" };
    expect(probe(url, { action: "click", locator, describeOnly: true }, undefined))
      .toEqual({ found: true, target: { label: "Salvar", role: "input:submit", submitLike: true, formMethod: "post",
        frameUrl: "https://child.example/", frameTitle: "" } });
    expect(probe(url, { action: "fill", locator, value: "v" }, undefined))
      .toMatchObject({ notEditable: true });
    button.contains = () => false;
    (ctx as unknown as { document: { elementFromPoint: () => unknown } }).document.elementFromPoint = () => ({});
    expect(probe(url, { action: "click", locator }, undefined)).toMatchObject({ obscured: true });
    expect(probe("https://other.example/", { action: "click", locator }, undefined))
      .toMatchObject({ stale: true });
  });

  it("resolves an indexed Monaco input to its visible editor surface for a guarded click only", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const url = "https://example.test/";
    const input = fakeElement({ tagName: "TEXTAREA", attributes: { "aria-label": "Expression" } });
    const editor = fakeElement({ tagName: "DIV" });
    const visual = fakeElement({ tagName: "SPAN" });
    const button = fakeElement({ tagName: "BUTTON" });
    const overlay = fakeElement({ tagName: "DIV" });
    Object.assign(input, { isConnected: true, contains: () => false,
      closest: (selector: string) => selector.includes(".monaco-editor") ? editor : null,
      getBoundingClientRect: () => ({ left: 701, top: 1, width: 1, height: 1 }) });
    Object.assign(editor, { isConnected: true,
      contains: (node: unknown) => [input, visual, button].includes(node as typeof input),
      getBoundingClientRect: () => ({ left: 700, top: 0, width: 400, height: 30 }) });
    Object.assign(visual, { closest: (selector: string) => selector.includes(".monaco-editor") ? editor : null });
    Object.assign(button, { closest: (selector: string) => selector.includes("button") ? button : editor });
    let hit: unknown = visual;
    const tokens = new WeakMap([[input, 1]]);
    const ctx = vm.createContext({ location: { href: url }, innerWidth: 800, innerHeight: 600,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      __mcpV3LegacyIndexElements: tokens,
      document: { body: {}, querySelectorAll: () => [input], elementFromPoint: () => hit } });
    vm.runInContext(extractFunction(serviceWorker, "probePersonalLegacyReadStep"), ctx);
    const probe = vm.runInContext("probePersonalLegacyReadStep", ctx) as (...args: unknown[]) => unknown;
    const step = { action: "click", locator: { ref: "lref_12345678" }, expectedElementToken: 1 };
    expect(probe(url, step, "#editor-input")).toMatchObject({ found: true, point: { x: 750, y: 15 } });
    expect(probe(url, { ...step, expectedElementToken: 2 }, "#editor-input")).toMatchObject({ found: false });
    expect(probe(url, { ...step, action: "fill", value: "new" }, "#editor-input")).toMatchObject({ obscured: true });
    hit = button;
    expect(probe(url, step, "#editor-input")).toMatchObject({ obscured: true });
    hit = overlay;
    expect(probe(url, step, "#editor-input")).toMatchObject({ obscured: true });
  });

  it("recognizes only native consultation submits and binds the form action without exposing routing parameters", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const url = "https://legacy.example/MisterT.asp?CTRL=opaque";
    let action = "/MisterT.asp?CTRL=opaque&R=42";
    let password = false;
    let handler = "ISP_Submit_OnClick(this);";
    let label = "Pesquisar";
    const form = {
      getAttribute: (name: string) => name === "method" ? "post" : name === "action" ? action : null,
      querySelector: () => password ? {} : null,
    };
    const button = {
      tagName: "INPUT", form, disabled: false,
      get value() { return label; },
      getAttribute: (name: string) => name === "type" ? "submit" : name === "onclick" ? handler : null,
      getBoundingClientRect: () => ({ width: 100, height: 20 }),
    };
    const ctx = vm.createContext({ URL, location: { href: url }, document: {
      title: "Itens do Estoque", querySelectorAll: () => [button], body: {},
    }, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) });
    vm.runInContext(extractFunction(serviceWorker, "probePersonalLegacyReadStep"), ctx);
    const probe = vm.runInContext("probePersonalLegacyReadStep", ctx) as
      (url: string, step: unknown) => { target: Record<string, unknown> };
    const read = () => probe(url, { action: "click", locator: { selector: "#query" }, describeOnly: true }).target;
    const first = read();
    expect(first).toMatchObject({ consultationLabel: true, consultationToken: 1, frameUrl: "https://legacy.example/MisterT.asp" });
    expect(JSON.stringify(first)).not.toContain("opaque");
    expect(read()).toEqual(first);
    action = "/MisterT.asp?CTRL=opaque&R=43";
    expect(read().consultationToken).toBe(2);
    label = "Salvar";
    expect(read()).not.toHaveProperty("consultationLabel");
    label = "Pesquisar";
    password = true;
    expect(read()).not.toHaveProperty("consultationLabel");
    password = false;
    handler = "otherHandler()";
    expect(read()).not.toHaveProperty("consultationLabel");
    handler = "ISP_Submit_OnClick(this);";
    action = "https://other.example/MisterT.asp?CTRL=opaque&R=43";
    expect(read()).not.toHaveProperty("consultationLabel");
  });

  it("maps a nested frame point through each verified parent host and rejects transformed hosts", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const host = (overrides: Record<string, unknown> = {}) => ({
      src: "https://child.example/", clientLeft: 1, clientTop: 1, clientWidth: 200, clientHeight: 100,
      offsetWidth: 202, offsetHeight: 102,
      getAttribute: (name: string) => (name === "name" ? "inner" : null),
      getBoundingClientRect: () => ({ left: 50, top: 60, width: 202, height: 102 }),
      scrollIntoView: () => undefined, ...overrides,
    });
    let hosts = [host()];
    let transform = "none";
    const ctx = vm.createContext({
      location: { href: "https://parent.example/" }, innerWidth: 800, innerHeight: 600, Math, parseFloat,
      getComputedStyle: () => ({ transform, paddingLeft: "0px", paddingTop: "0px",
        paddingRight: "0px", paddingBottom: "0px" }),
      document: { querySelectorAll: () => hosts, elementFromPoint: () => hosts[0] },
    });
    vm.runInContext(extractFunction(serviceWorker, "probePersonalChildFramePoint"), ctx);
    const map = vm.runInContext("probePersonalChildFramePoint", ctx) as
      (...args: unknown[]) => Record<string, unknown>;
    const child = { name: "inner", url: "https://child.example/", width: 200, height: 100 };
    expect(map("https://parent.example/", child, { x: 20, y: 30 }))
      .toMatchObject({ x: 71, y: 91, viewport: { width: 800, height: 600 } });
    expect(map("https://parent.example/", { ...child, width: 150 }, { x: 20, y: 30 }))
      .toMatchObject({ missing: true, sizes: ["200x100"] });
    hosts = [host(), host()];
    expect(map("https://parent.example/", child, { x: 20, y: 30 })).toMatchObject({ ambiguous: true });
    hosts = [host()];
    transform = "scale(2)";
    expect(map("https://parent.example/", child, { x: 20, y: 30 })).toMatchObject({ unsupported: true });
    expect(map("https://elsewhere.example/", child, { x: 1, y: 1 })).toMatchObject({ stale: true });
    // Out-of-view hosts are only scrolled on the first, scroll-allowed pass.
    transform = "none";
    let top = 900;
    let scrolled = 0;
    hosts = [host({ getBoundingClientRect: () => ({ left: 50, top, width: 202, height: 102 }),
      scrollIntoView: () => { scrolled += 1; top = 100; } })];
    expect(map("https://parent.example/", child, { x: 20, y: 30 }, false))
      .toMatchObject({ outside: true, at: "71,931", size: "800x600" });
    expect(scrolled).toBe(0);
    expect(map("https://parent.example/", child, { x: 20, y: 30 }, true)).toMatchObject({ x: 71, y: 131 });
    expect(scrolled).toBe(1);
    (ctx as unknown as { document: { elementFromPoint: () => unknown } }).document.elementFromPoint = () => ({ tagName: "DIV" });
    expect(map("https://parent.example/", child, { x: 20, y: 30 })).toMatchObject({ obscured: true, by: "div" });
    // A frame Chrome has not sized yet is neither measured nor scrolled.
    vm.runInContext(extractFunction(serviceWorker, "revealPersonalChildFrame"), ctx);
    const reveal = vm.runInContext("revealPersonalChildFrame", ctx) as (...args: unknown[]) => boolean;
    top = 900;
    scrolled = 0;
    (ctx as unknown as { innerWidth: number }).innerWidth = 0;
    expect(map("https://parent.example/", child, { x: 20, y: 30 }, true)).toEqual({ unsized: true });
    expect(reveal("https://parent.example/", { name: "inner", url: child.url })).toBe(false);
    expect(scrolled).toBe(0);
    (ctx as unknown as { innerWidth: number }).innerWidth = 800;
    expect(reveal("https://parent.example/", { name: "inner", url: child.url })).toBe(true);
    expect(scrolled).toBe(1);
  });

  it("waits for Chrome to size a nested frame and scrolls ancestors to an outside host before refusing", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const top = { frameId: 0, parentFrameId: -1, url: "https://parent.example/", status: "ready", documentId: "d0", data: {} };
    const mid = { frameId: 4, parentFrameId: 0, url: "https://mid.example/", status: "ready", documentId: "d4", data: { name: "a" } };
    const leaf = { frameId: 9, parentFrameId: 4, url: "https://leaf.example/", status: "ready", documentId: "d9", data: { name: "b" } };
    const graph = { byId: new Map([[0, top], [4, mid], [9, leaf]]) };
    const calls: string[] = [];
    let unsized = 2;
    let outside = 0;
    const context = vm.createContext({
      Math, delay: async () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: { scripting: { executeScript: async ({ target, func, args }: {
        target: { frameIds: number[] }; func: { name: string }; args: unknown[];
      }) => {
        const [frameId] = target.frameIds;
        const child = args[1] as { name: string };
        if (func.name === "revealPersonalChildFrame") {
          calls.push("reveal " + frameId + ">" + child.name);
          return [{ frameId, result: true }];
        }
        calls.push("map " + frameId);
        // Chrome gives the mid frame its size only after a few polls.
        let result: Record<string, unknown> = { x: frameId === 0 ? 300 : 110, y: frameId === 0 ? 200 : 50,
          viewport: { width: 800, height: 600 } };
        if (frameId === 4 && unsized > 0) {
          unsized -= 1;
          result = { unsized: true };
        } else if (frameId === 4 && outside > 0) {
          outside -= 1;
          result = { outside: true, at: "110,650", size: "800x600" };
        }
        return [{ frameId, documentId: frameId === 0 ? "d0" : "d4", result }];
      } } },
    });
    for (const fn of ["resolvePersonalFramePoint", "revealPersonalFrameChain", "revealPersonalChildFrame",
      "probePersonalChildFramePoint", "mapPersonalFramePoint"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    const resolve = vm.runInContext("resolvePersonalFramePoint", context) as
      (...args: unknown[]) => Promise<{ x: number; y: number }>;
    await expect(resolve(7, graph, leaf, { x: 5, y: 6 }, { width: 400, height: 300 })).resolves.toEqual({ x: 300, y: 200 });
    expect(calls.slice(0, 7)).toEqual(["map 4", "reveal 0>a", "reveal 4>b", "map 4", "reveal 0>a", "reveal 4>b", "map 4"]);

    // A frame that stays unsized is waited for much longer than a host that stays outside.
    unsized = 1000;
    calls.length = 0;
    await expect(resolve(7, graph, leaf, { x: 5, y: 6 }, { width: 400, height: 300 })).rejects.toMatchObject({
      code: "FRAME_NOT_READY",
      message: "Chrome has not given a frame on the way to the target a size yet (its viewport is 0x0), " +
        "so the action point cannot be verified.",
    });
    expect(calls.filter((call) => call === "map 4")).toHaveLength(101);
    unsized = 0;
    outside = 1000;
    calls.length = 0;
    await expect(resolve(7, graph, leaf, { x: 5, y: 6 }, { width: 400, height: 300 })).rejects.toMatchObject({
      code: "BROWSER_CAPABILITY_UNSUPPORTED",
      message: "The frame host is outside the viewport even after scrolling (point 110,650, viewport 800x600).",
    });
    expect(calls.filter((call) => call === "map 4")).toHaveLength(11);
  });

  it("runs guarded native fill, select, click and Enter inside a nested frame and waits for its navigation", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const commands: Array<{ method: string; params: Record<string, unknown> }> = [];
    const listeners = { begin: new Set<(d: unknown) => void>(), end: new Set<(d: unknown) => void>() };
    const parent = { frameId: 0, parentFrameId: -1, url: "https://parent.example/", status: "ready",
      documentId: "d0", path: [], data: { name: "" } };
    const mid = { frameId: 4, parentFrameId: 0, url: "https://mid.example/", status: "ready",
      documentId: "d4", path: ["a"], data: { name: "a" } };
    const leaf = { frameId: 9, parentFrameId: 4, url: "https://leaf.example/", status: "ready",
      documentId: "d9", path: ["a", "b"], data: { name: "b" } };
    const graph = { byId: new Map([[0, parent], [4, mid], [9, leaf]]) };
    const labels: Record<string, { label: string; role: string; submitLike: boolean }> = {
      "#nome": { label: "Nome", role: "input:text", submitLike: false },
      "#uf": { label: "UF", role: "select", submitLike: false },
      "#salvar": { label: "Salvar", role: "input:submit", submitLike: true },
    };
    const probed: string[] = [];
    const order: string[] = [];
    let changedLabel = false;
    let selected = false;
    const context = vm.createContext({
      performance: { now: () => 5 }, Date, JSON, Math, setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      delay: (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
      inspectPersonalFrameGraph: async () => graph,
      domIndex: async () => ({ items: [] }),
      attachGuardedDebugger: async () => true, detachGuardedDebugger: async () => undefined,
      // Geometry is measured only after the fresh attach's infobar settles.
      settlePersonalViewport: async () => { order.push("settle"); },
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      parseChromeKey: (key: string) => ({ key, code: key, keyCode: 13, modifiers: 0 }),
      chrome: {
        tabs: { get: async () => ({ url: "https://parent.example/" }) },
        webNavigation: {
          onBeforeNavigate: { addListener: (fn: (d: unknown) => void) => listeners.begin.add(fn),
            removeListener: (fn: (d: unknown) => void) => listeners.begin.delete(fn) },
          onCompleted: { addListener: (fn: (d: unknown) => void) => listeners.end.add(fn),
            removeListener: (fn: (d: unknown) => void) => listeners.end.delete(fn) },
          onErrorOccurred: { addListener: () => undefined, removeListener: () => undefined },
        },
        debugger: { attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_t: unknown, method: string, params: Record<string, unknown>) => {
          commands.push({ method, params });
          if (params.key === "Enter" && params.type === "keyDown") selected = true;
          if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" &&
              probed.at(-1) === "#salvar") {
            for (const fn of listeners.begin) fn({ tabId: 7, frameId: 9 });
            setTimeout(() => { for (const fn of listeners.end) fn({ tabId: 7, frameId: 9 }); }, 5);
          }
        } },
        scripting: { executeScript: async ({ target, func, args }: {
          target: { frameIds: number[] }; func: { name: string }; args: unknown[];
        }) => {
          const [frameId] = target.frameIds;
          if (func.name === "probePersonalChildFramePoint") {
            order.push("map");
            const childInfo = args[1] as { name: string };
            return [{ frameId, documentId: frameId === 0 ? "d0" : "d4",
              result: { x: frameId === 0 ? 300 : 100 + (childInfo.name === "b" ? 10 : 0),
                y: frameId === 0 ? 200 : 50, viewport: { width: 800, height: 600 } } }];
          }
          if (func.name === "verifyPersonalLegacyActionTarget") {
            return [{ frameId, documentId: "d9", result: args[1] === "value" ? selected : true }];
          }
          const step = args[1] as { action: string; locator: { selector: string }; describeOnly?: boolean; value?: string };
          const selector = step.locator?.selector;
          probed.push(selector);
          const target2 = { ...labels[selector]!, ...(changedLabel && selector === "#salvar" ? { label: "Excluir" } : {}) };
          if (step.describeOnly) return [{ frameId, documentId: "d9", result: { found: true, target: target2 } }];
          return [{ frameId, documentId: "d9", result: { found: true, target: target2,
            point: { x: 5, y: 6 }, viewport: { width: 400, height: 300 }, editable: selector === "#nome",
            ...(step.action === "select" ? { option: { value: "mg", moves: 2 } } : {}) } }];
        } },
      },
    });
    for (const fn of ["probePersonalLegacyReadStep", "probePersonalChildFramePoint", "resolvePersonalFramePoint",
      "mapPersonalFramePoint",
      "verifyPersonalLegacyActionTarget", "personalLegacyEnter",
      "watchPersonalFrameNavigations", "probePersonalLegacyTarget", "preflightPersonalLegacyTargets",
      "runPersonalLegacyMutation", "frameSequence"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    const sequence = vm.runInContext("frameSequence", context) as
      (input: unknown) => Promise<{ steps: Array<Record<string, unknown>>; telemetry: Record<string, unknown> }>;
    const steps = [
      { action: "fill", framePath: ["a", "b"], locator: { selector: "#nome" }, value: "Maria" },
      { action: "select", framePath: ["a", "b"], locator: { selector: "#uf" }, value: "Minas" },
      { action: "click", framePath: ["a", "b"], locator: { selector: "#salvar" } },
      { action: "press", framePath: ["a", "b"], key: "Enter" },
    ];
    const guard = { url: "https://parent.example/" };
    const base = { tabId: "personal:7", steps, guard };
    const described = await sequence({ ...base, phase: "preflight" });
    const keyboard = { label: "keyboard:Enter", role: "keyboard", submitLike: true };
    expect(described.steps).toEqual([
      { index: 2, action: "click", completed: true, value: labels["#salvar"], strategy: "chrome-frame-preflight" },
      { index: 3, action: "press", completed: true, value: keyboard, strategy: "chrome-frame-preflight" },
    ]);
    expect(commands).toHaveLength(0);
    const expectedTargets = [{ index: 2, ...labels["#salvar"] }, { index: 3, ...keyboard }];
    await expect(sequence({ ...base, phase: "execute", expectedTargets: [] }))
      .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    changedLabel = true;
    await expect(sequence({ ...base, phase: "execute", expectedTargets }))
      .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    expect(commands).toHaveLength(0);
    changedLabel = false;
    const done = await sequence({ ...base, phase: "execute", expectedTargets });
    expect(done.steps.map((step) => step.action)).toEqual(["fill", "select", "click", "press"]);
    expect(done.telemetry.strategy).toBe("chrome-frame-native-input");
    expect(commands.filter((c) => c.method === "Input.insertText").map((c) => c.params.text)).toEqual(["Maria"]);
    // Nested point: leaf (5,6) -> mid host (110,50) -> top host (300,200).
    const pressed = commands.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed");
    expect(pressed.map((c) => [c.params.x, c.params.y])).toEqual([[300, 200], [300, 200], [300, 200]]);
    expect(commands.filter((c) => c.params.key === "ArrowDown")).toHaveLength(4);
    expect(commands.filter((c) => c.params.key === "Enter")).toHaveLength(4);
    expect(listeners.begin.size + listeners.end.size).toBe(0);
    expect(order.filter((entry, index) => entry === "settle" && order[index + 1] === "map")).toHaveLength(3);
    expect(order[0]).toBe("settle");
  });

  it("walks legacy menu paths with trusted clicks, keeps expanded levels and refuses unconfirmed submits", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const reads: Array<Record<string, unknown>> = [];
    const clicks: string[] = [];
    const visible = new Set(["Cadastros"]);
    let submitLabel = "";
    const context = vm.createContext({
      performance: { now: () => 1 }, Date, Math, JSON,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}), throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: { tabs: { get: async () => ({ url: "https://legacy.example/" }) } },
      frameSequence: async (input: { steps: Array<Record<string, unknown>> }) => {
        const step = input.steps[0]!;
        reads.push(step);
        const label = (step.locator as { text?: string } | undefined)?.text;
        if (step.action === "assert" && (!label || !visible.has(label))) {
          throw Object.assign(new Error("not visible"), { code: "STATE_NOT_REACHED" });
        }
        return { steps: [{ index: 0, action: step.action, completed: true,
          ...(step.action === "extract" ? { value: "Clientes" } : {}) }] };
      },
      probePersonalLegacyTarget: async (_input: unknown, _tab: number, step: { locator: { text: string } }) => ({
        observed: { target: { label: step.locator.text, role: step.locator.text === submitLabel ? "input:submit" : "a",
          submitLike: step.locator.text === submitLabel } } }),
      runPersonalLegacyMutation: async (_input: unknown, _tab: number, _level: number,
        step: { locator: { text: string } }) => {
        clicks.push(step.locator.text);
        if (step.locator.text === "Cadastros") visible.add("Clientes");
        return { completed: true };
      },
    });
    for (const fn of ["personalLegacySignature", "navigatePath"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    const navigatePath = vm.runInContext("navigatePath", context) as
      (input: unknown) => Promise<Record<string, unknown>>;
    const route = { tabId: "personal:7", guard: { url: "https://legacy.example/" },
      path: ["Cadastros", "Clientes"], sourceFramePath: ["menu"], targetFramePath: ["main"],
      checkpoint: { action: "extract", framePath: ["main"], locator: { id: "title" } } };
    await expect(navigatePath({ ...route, guard: undefined }))
      .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    const first = await navigatePath(route);
    expect(clicks).toEqual(["Cadastros", "Clientes"]);
    expect(first).toMatchObject({ completed: true, destinationReady: true,
      resolved: [{ level: 0, label: "Cadastros", strategy: "chrome-frame-native-input", framePath: ["menu"] },
        { level: 1, label: "Clientes" }],
      checkpoint: { step: { action: "extract", value: "Clientes" } } });
    expect(reads).toContainEqual(expect.objectContaining({ action: "waitFor", framePath: ["main"], state: "ready" }));
    clicks.length = 0;
    const second = await navigatePath(route) as { resolved: Array<{ strategy: string }> };
    expect(clicks).toEqual(["Clientes"]);
    expect(second.resolved[0]!.strategy).toBe("already-expanded");
    clicks.length = 0;
    submitLabel = "Clientes";
    await expect(navigatePath(route)).rejects.toMatchObject({ code: "ACTION_BLOCKED_BY_POLICY" });
    expect(clicks).toEqual([]);
    await expect(navigatePath({ ...route, authorized: true })).resolves.toMatchObject({ completed: true });
    expect(clicks).toEqual(["Clientes"]);
  });

  it("probes read-only legacy elements without exposing sensitive form field values", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const node = {
      tagName: "INPUT", disabled: false, value: "PRIVATE_FORM_VALUE",
      getAttribute: (name: string) => ({ "aria-label": "Search", placeholder: "Search", type: "text" })[name as "type"] ?? null,
      getBoundingClientRect: () => ({ width: 100, height: 20 }),
    };
    const ctx = vm.createContext({
      location: { href: "https://child.example/" },
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      document: {
        readyState: "complete",
        body: { innerText: "Safe visible content" },
        querySelectorAll: () => [node],
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "probePersonalLegacyReadStep"), ctx);
    const probe = vm.runInContext("probePersonalLegacyReadStep", ctx) as
      (...args: unknown[]) => Record<string, unknown>;
    const extracted = probe("https://child.example/", {
      action: "extract", format: "text", locator: { selector: "input" },
    }, undefined);
    expect(JSON.stringify(extracted)).not.toContain("PRIVATE_FORM_VALUE");
    expect(probe("https://child.example/", {
      action: "assert", condition: "exists", locator: { selector: "input" },
    }, undefined)).toMatchObject({ asserted: true });
    expect(probe("https://other.example/", {
      action: "assert", condition: "exists", locator: { selector: "input" },
    }, undefined)).toMatchObject({ stale: true });
  });

  it("dispatches confirmed pixel clicks through native Chrome CDP on the unchanged owned tab", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    let pageUrl = "https://example.com/";
    const context = vm.createContext({
      setTimeout, clearTimeout,
      revalidatePersonalClickAfterAttach: async (_tab: unknown, _target: unknown, _input: unknown,
        point: unknown) => point,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ url: pageUrl }) },
        scripting: { executeScript: async ({ func, args }: {
          func: { name: string }; args?: unknown[];
        }) => func.name === "probePersonalPixelTarget"
          ? [{ result: { x: args?.[0], y: args?.[1] } }] : [] },
        debugger: {
          attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) =>
            { events.push({ method, params }); },
        },
      },
    });
    for (const fn of ["probePersonalPixelTarget", "click"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    const click = vm.runInContext("click", context) as (input: unknown) => Promise<unknown>;
    await expect(click({ tabId: "personal:7", x: 220, y: 170,
      button: "right", guard: { url: pageUrl, pixel: true, x: 220, y: 170 } }))
      .resolves.toMatchObject({ completed: true });
    expect(events.map(e => e.method)).toEqual([
      "Input.dispatchMouseEvent", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent",
    ]);
    expect(events[1]?.params).toMatchObject({ type: "mousePressed",
      x: 220, y: 170, button: "right", buttons: 2 });
    events.length = 0;
    await expect(click({ tabId: "personal:7", x: 220, y: 170,
      guard: { url: pageUrl, pixel: true, x: 219, y: 170 } }))
      .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    pageUrl = "https://changed.example/";
    await expect(click({ tabId: "personal:7", x: 220, y: 170,
      guard: { url: "https://example.com/", pixel: true, x: 220, y: 170 } }))
      .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    expect(events).toHaveLength(0);
  });

  it("rejects stale, empty and out-of-viewport pixel probes", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const location = { href: "https://example.com/" };
    const doc = { elementFromPoint: (x: number, y: number) =>
      (x >= 10 && y >= 10 ? { tagName: "CANVAS" } : null) };
    const context = vm.createContext({ location, document: doc,
      Number, innerWidth: 800, innerHeight: 600 });
    vm.runInContext(extractFunction(serviceWorker, "probePersonalPixelTarget"), context);
    const probe = vm.runInContext("probePersonalPixelTarget", context) as
      (...args: unknown[]) => Record<string, unknown>;
    expect(probe(20, 30, location.href)).toMatchObject({ x: 20, y: 30, width: 800, height: 600 });
    expect(probe(1, 1, location.href)).toMatchObject({ empty: true });
    expect(probe(900, 30, location.href)).toMatchObject({ outside: true });
    expect(probe(20, 30, "https://older.example/")).toMatchObject({ stale: true });
  });

  it("profiles exact Chrome webNavigation frame ancestry and indexes one owned frame without exposing private values", async () => {
    const { serviceWorker, manifest } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    expect((JSON.parse(manifest) as { permissions: string[] }).permissions).toContain("webNavigation");
    const host = {
      url: "https://host.example/", name: "", title: "Portal", readyState: "complete",
      childElementCount: 12, embedded: [
        { id: "menu", name: "menu", src: "https://child.example/path?private=secret" },
      ],
      signals: { layoutTables: 1, inlineHandlers: 2, hashLinks: 1,
        targetedNavigation: 0, postForms: 1 },
    };
    const child = {
      url: "https://child.example/path?private=secret", name: "menu", title: "Menu",
      readyState: "complete", childElementCount: 7, embedded: [],
      signals: { layoutTables: 0, inlineHandlers: 0, hashLinks: 0,
        targetedNavigation: 0, postForms: 0 },
    };
    const routes: string[] = [];
    const navigation = [
      { frameId: 0, parentFrameId: -1, url: host.url },
      { frameId: 15, parentFrameId: 0, url: child.url },
      { frameId: 16, parentFrameId: 0, url: "http://127.0.0.1/admin" },
    ];
    const context = vm.createContext({
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined, performance: { now: () => 50 },
      assertPersonalNavigationTarget: (url: string) => {
        if (url.startsWith("http://127.0.0.1/")) throw new Error("blocked");
        return url;
      },
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ url: "https://host.example/" }) },
        webNavigation: { getAllFrames: async () => navigation },
        scripting: { executeScript: async ({ target, func }: {
          target: { allFrames?: boolean; frameIds?: number[] }; func: { name: string };
        }) => {
          routes.push(func.name);
          if (target.allFrames) return [
            { frameId: 0, documentId: "root", result: host },
            { frameId: 15, documentId: "child-1", result: child },
          ];
          return [{ frameId: 15, documentId: "child-1", result: { items: [
            { id: "save", tag: "button", text: "Save", visible: true,
              enabled: true, selector: "#save", ancestors: [], elementToken: 1 },
          ], truncated: false, totalCount: 1 } }];
        } },
      },
    });
    vm.runInContext("const personalLegacyRefsByTab = new Map();", context);
    for (const name of ["inspectPersonalLegacyDocument", "personalLegacySignature",
      "inspectPersonalFrameGraph", "profilePage", "collectPersonalLegacyIndex", "domIndex"]) {
      vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    const profilePage = vm.runInContext("profilePage", context) as
      (input: unknown) => Promise<Record<string, unknown>>;
    const domIndex = vm.runInContext("domIndex", context) as
      (input: unknown) => Promise<Record<string, unknown>>;
    const profile = await profilePage({ tabId: "personal:7", maxDepth: 8 });
    expect(profile).toMatchObject({
      tabId: "personal:7", profile: "hybrid", signals: {
        frames: 2, nestedFrames: 0, layoutTables: 1, postForms: 1,
      },
    });
    expect((profile.frames as Array<Record<string, unknown>>)[0]).toMatchObject({
      path: ["menu"], status: "ready", index: 0,
    });
    expect((profile.frames as Array<Record<string, unknown>>)[1]).toMatchObject({
      path: ["1"], status: "inaccessible", index: 1,
    });
    const indexed = await domIndex({ tabId: "personal:7", framePath: ["menu"], limit: 10 });
    expect(indexed).toMatchObject({
      framePath: ["menu"], totalCount: 1, truncated: false,
      items: [{ tag: "button", id: "save", ref: expect.stringMatching(/^lref_[a-f0-9]{8}$/),
        framePath: ["menu"] }],
    });
    expect(routes).toContain("collectPersonalLegacyIndex");
    expect(JSON.stringify(indexed)).not.toContain("private=secret");
    expect(JSON.stringify(profile)).not.toContain("127.0.0.1");
    await expect(domIndex({ tabId: "personal:7", framePath: ["missing"] }))
      .rejects.toMatchObject({ code: "FRAME_NOT_FOUND" });
    await expect(domIndex({ tabId: "personal:7", framePath: ["1"] }))
      .rejects.toMatchObject({ code: "FRAME_NOT_READY" });
    navigation[1]!.parentFrameId = 16;
    navigation[2]!.parentFrameId = 15;
    await expect(profilePage({ tabId: "personal:7" }))
      .rejects.toMatchObject({ code: "FRAME_NOT_READY" });
  });

  it("indexes Trello-style div buttons and href-less navigation, and resolves normalized frame text", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const url = "https://child.example/automation";
    const element = (tagName: string, className: string, innerText: string) => ({
      tagName, className, innerText, textContent: innerText, nodeType: 1,
      id: "", disabled: false, parentElement: null, isContentEditable: false,
      getAttribute(name: string) {
        if (name === "class") return className;
        if (name === "tabindex") return tagName === "A" ? "0" : null;
        return null;
      },
      getBoundingClientRect: () => ({ left: 25, top: 30, width: 150, height: 40 }),
      scrollIntoView: () => undefined,
      contains(other: unknown) { return other === this; },
    });
    const trigger = element("DIV", "ui fluid blue button add-triggers", "+ Add " + String.fromCharCode(10) + " Trigger");
    const navigation = element("A", "item tab-rules", "Card Changes");
    const candidates = [trigger, navigation];
    const matches = (selector: string, node: typeof trigger) => {
      const parts = selector.split(",").map((part) => part.trim());
      return parts.some((part) => {
        if (part === "a") return node.tagName === "A";
        if (part === "button") return node.tagName === "BUTTON";
        if (part === "a:not([href])") return node.tagName === "A";
        if (part === "[class~='button']") return node.className.split(" ").includes("button");
        if (part === "[tabindex]:not([tabindex='-1'])") return node.getAttribute("tabindex") !== null;
        if (part === "div:nth-of-type(1)") return node === trigger;
        if (part === "a:nth-of-type(1)") return node === navigation;
        return false;
      });
    };
    let covering: unknown = trigger;
    const doc = {
      querySelectorAll: (selector: string) => candidates.filter((node) => matches(selector, node)),
      elementFromPoint: () => covering,
      body: { innerText: "+ Add Trigger" },
      readyState: "complete",
    };
    const ctx = vm.createContext({
      document: doc, location: { href: url }, innerWidth: 800, innerHeight: 600,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      URL, CSS: { escape: (value: string) => value },
      globalThis: {},
    });
    for (const name of ["collectPersonalLegacyIndex", "probePersonalLegacyReadStep"]) {
      vm.runInContext(extractFunction(serviceWorker, name), ctx);
    }
    const index = vm.runInContext("collectPersonalLegacyIndex", ctx) as
      (url: string, opts: unknown) => Record<string, unknown>;
    const probe = vm.runInContext("probePersonalLegacyReadStep", ctx) as
      (url: string, step: unknown, selector?: string) => Record<string, unknown>;
    expect(index(url, { visibleOnly: true, query: "Add Trigger" }))
      .toMatchObject({ totalCount: 1, items: [{ tag: "div", text: "+ Add Trigger", visible: true }] });
    const navIndex = index(url, { visibleOnly: true, query: "Card Changes" }) as { items: unknown[] };
    expect(navIndex).toMatchObject({ totalCount: 1, items: [{ tag: "a", text: "Card Changes" }] });
    expect(navIndex.items[0]).not.toHaveProperty("href");
    expect(probe(url, { action: "click", locator: { text: "+ Add Trigger" }, describeOnly: true }))
      .toMatchObject({ found: true, target: { label: "+ Add Trigger", role: "div", submitLike: false } });
    expect(probe(url, { action: "click", locator: { text: "+ Add Trigger" } }))
      .toMatchObject({ found: true, point: { x: 100, y: 50 } });
    expect(probe(url, { action: "assert", condition: "visible", locator: { text: "+ Add Trigger" } }))
      .toMatchObject({ asserted: true });
    covering = {};
    expect(probe(url, { action: "click", locator: { text: "+ Add Trigger" } }))
      .toMatchObject({ obscured: true });
    covering = trigger;
    candidates.push(element("DIV", "ui button add-triggers", "+ Add Trigger"));
    expect(probe(url, { action: "click", locator: { text: "+ Add Trigger" }, describeOnly: true }))
      .toMatchObject({ ambiguous: true });
  });

  it("resolves a visible late menu item in a 5,000-control legacy menu and rejects replaced lref elements", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const url = "https://legacy.example/menu";
    const element = (id: string, text: string, visible: boolean) => ({
      id, tagName: "A", nodeType: 1, innerText: text, textContent: text,
      disabled: false, parentElement: null,
      getAttribute: (name: string) => name === "id" ? id : null,
      getBoundingClientRect: () => ({ left: 10, top: 10, width: visible ? 100 : 0, height: visible ? 20 : 0 }),
      scrollIntoView: () => undefined,
      contains: () => false,
    });
    const hidden = Array.from({ length: 5100 }, (_, index) => element("hidden-" + index,
      index < 3 ? "Itens" : "Rotina " + index, false));
    let visible = element("stock-items", "Itens", true);
    const candidates = [...hidden, visible];
    const doc = {
      querySelectorAll: (selector: string) => selector.startsWith("#")
        ? candidates.filter((node) => node.id === selector.slice(1)) : candidates,
      elementFromPoint: () => visible, body: { innerText: "Itens" }, readyState: "complete",
    };
    const ctx = vm.createContext({
      document: doc, location: { href: url }, innerWidth: 800, innerHeight: 600,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      CSS: { escape: (value: string) => value }, URL,
    });
    for (const name of ["collectPersonalLegacyIndex", "probePersonalLegacyReadStep", "probeDirectFrameControl"]) {
      vm.runInContext(extractFunction(serviceWorker, name), ctx);
    }
    const index = vm.runInContext("collectPersonalLegacyIndex", ctx) as
      (url: string, opts: unknown) => { items: Array<{ selector: string; elementToken: number }>; totalCount: number };
    const probe = vm.runInContext("probePersonalLegacyReadStep", ctx) as
      (...args: unknown[]) => Record<string, unknown>;
    const direct = vm.runInContext("probeDirectFrameControl", ctx) as
      (...args: unknown[]) => Record<string, unknown>;
    expect(probe(url, { action: "click", locator: { text: "Itens" }, describeOnly: true }))
      .toMatchObject({ found: true, target: { label: "Itens" } });
    expect(direct(url, null, "Itens", "exact", null, false)).toMatchObject({ x: 60, y: 20 });
    const result = index(url, { visibleOnly: true, limit: 1, query: "Itens" });
    expect(result.totalCount).toBe(1);
    expect(result.items[0]).toMatchObject({ selector: "#stock-items" });
    const token = result.items[0]!.elementToken;
    expect(index(url, { visibleOnly: false, limit: 1 }).items[0]).toMatchObject({ selector: "#stock-items" });
    const step = { action: "click", locator: { ref: "lref_test" }, describeOnly: true, expectedElementToken: token };
    expect(probe(url, step, "#stock-items")).toMatchObject({ found: true });
    visible = element("stock-items", "Itens", true);
    candidates[candidates.length - 1] = visible;
    expect(probe(url, step, "#stock-items")).toMatchObject({ found: false });
  });

  it("hit-tests the actual same-origin frame and binds the pixel descriptor to element identity", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const url = "http://legacy.example/";
    let token = 0;
    const anchor = () => ({
      tagName: "A", isConnected: true, disabled: false, innerText: "Itens",
      getAttribute: () => null, closest: (selector: string): unknown => selector === "form" ? null : control,
    });
    let control = anchor();
    const child = {
      readyState: "complete", title: "Menu", defaultView: { innerWidth: 200, innerHeight: 300 },
      location: { origin: "http://legacy.example", pathname: "/menu" },
      elementFromPoint: (x: number, y: number) => {
        expect([x, y]).toEqual([40, 30]);
        return control;
      },
    };
    let rect = { left: 10, top: 20, width: 200, height: 300 };
    let transform = "none";
    let padding = "0px";
    const frame = {
      tagName: "FRAME", contentDocument: child, clientWidth: 200, clientHeight: 300, clientLeft: 0, clientTop: 0,
      offsetWidth: 200, offsetHeight: 300,
      getBoundingClientRect: () => rect,
      getAttribute: (name: string) => name === "name" ? "Menu" : null,
    };
    const ctx = vm.createContext({
      location: { href: url }, innerWidth: 800, innerHeight: 600,
      document: { elementFromPoint: () => frame, defaultView: { getComputedStyle: () => ({ transform, paddingLeft: padding, paddingTop: padding }) } },
      // Insecure HTTP pages expose getRandomValues, but not randomUUID.
      crypto: { getRandomValues: (bytes: Uint8Array) => { bytes.fill(++token); return bytes; } },
    });
    vm.runInContext(extractFunction(serviceWorker, "inspectPersonalPixelSemanticTarget"), ctx);
    const hit = vm.runInContext("inspectPersonalPixelSemanticTarget", ctx) as
      (url: string, x: number, y: number) => Record<string, unknown>;
    const first = hit(url, 50, 50);
    expect(first).toMatchObject({ frame: "Menu", role: "link", name: "Itens", frameUrl: "http://legacy.example/menu" });
    expect(hit(url, 50, 50)).toEqual(first);
    // Reproduce the fractional frame dimensions measured in real Chrome.
    rect = { ...rect, width: 199.59375, height: 299.600036 };
    expect(hit(url, 50, 50)).toEqual(first);
    rect = { ...rect, width: 200.4, height: 300.4 };
    expect(hit(url, 50, 50)).toEqual(first);
    rect = { ...rect, width: 180 };
    expect(hit(url, 50, 50)).toEqual({ unknown: true });
    rect = { ...rect, width: 220 };
    expect(hit(url, 50, 50)).toEqual({ unknown: true });
    rect = { ...rect, width: 200, height: 300 };
    transform = "scale(1.1)";
    expect(hit(url, 50, 50)).toEqual({ unknown: true });
    transform = "none";
    expect(hit(url, 5, 5)).toEqual({ unknown: true });
    expect(hit(url, 211, 321)).toEqual({ unknown: true });
    padding = "7px";
    Object.assign(frame, { clientLeft: 3, clientTop: 3, offsetWidth: 220, offsetHeight: 320 });
    rect = { ...rect, width: 220, height: 320 };
    expect(hit(url, 60, 60)).toEqual(first);
    expect(hit(url, 15, 25)).toEqual({ unknown: true });
    padding = "0px";
    Object.assign(frame, { clientLeft: 0, clientTop: 0, offsetWidth: 200, offsetHeight: 300 });
    rect = { ...rect, width: 200, height: 300 };
    const parsed = browserActionResultSchema.parse({ tabId: "personal:7", completed: true, inspected: first }).inspected;
    expect(JSON.stringify(first)).not.toBe(JSON.stringify(parsed));
    vm.runInContext(extractFunction(serviceWorker, "samePersonalPixelSemanticTarget"), ctx);
    const same = vm.runInContext("samePersonalPixelSemanticTarget", ctx) as
      (actual: unknown, expected: unknown) => boolean;
    expect(same(first, parsed)).toBe(true);
    expect(same({ ...first, name: "Excluir" }, parsed)).toBe(false);
    expect(same({ ...first, unexpected: true }, parsed)).toBe(false);
    expect(same(undefined, parsed)).toBe(false);
    control = anchor();
    const replaced = hit(url, 50, 50);
    expect(replaced.elementToken).not.toBe(first.elementToken);
    expect(same(replaced, parsed)).toBe(false);
    Object.assign(frame, { contentDocument: null });
    expect(hit(url, 50, 50)).toEqual({ unknown: true });
  });

  it("reports unexpected JavaScript alerts after handling them and leaves confirm dialogs open", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    type Listener = (source: { tabId: number }, method: string, params: unknown) => void;
    let listener: Listener | undefined;
    let resolveRelease: (() => void) | undefined;
    let dialogType = "alert";
    const handled: boolean[] = [];
    const held = new Map<string, unknown>();
    const ctx = vm.createContext({
      personalTaskDebuggers: held, personalDialogArms: new Map(), inFlightRequests: new Map(),
      __mcpV3PersonalTaskDebuggers: held, PERSONAL_DEBUGGER_IDLE_MS: 600000,
      setTimeout: () => 1, clearTimeout: () => undefined,
      releasePersonalTaskDebugger: async () => undefined,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined, attachGuardedDebugger: async () => false,
      detachGuardedDebugger: async () => undefined,
      probeGuardedElement: () => ({ x: 10, y: 10 }),
      revalidatePersonalClickAfterAttach: async (_tab: unknown, _target: unknown, _input: unknown, point: unknown) => point,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        scripting: { executeScript: async () => [{ result: { x: 10, y: 10 } }] },
        debugger: {
          onEvent: { addListener: (fn: Listener) => { listener = fn; } },
          sendCommand: async (_target: unknown, method: string, args: Record<string, unknown>) => {
            if (method === "Input.dispatchMouseEvent" && args.type === "mouseReleased") {
              return new Promise<void>((resolve) => {
                resolveRelease = resolve;
                listener?.({ tabId: 7 }, "Page.javascriptDialogOpening", {
                  type: dialogType, message: "Aviso legado", url: "https://example.com/",
                });
              });
            }
            if (method === "Page.handleJavaScriptDialog") {
              handled.push(args.accept === true);
              resolveRelease?.();
            }
          },
        },
      },
    });
    for (const name of ["holdPersonalTaskDebugger", "click"]) {
      vm.runInContext(extractFunction(serviceWorker, name), ctx);
    }
    vm.runInContext("holdPersonalTaskDebugger(7)", ctx);
    const click = vm.runInContext("click", ctx) as (input: unknown) => Promise<unknown>;
    const input = { tabId: "personal:7", ref: "button", guard: { url: "https://example.com/", ref: "button" } };
    const start = Date.now();
    await expect(click(input)).resolves.toMatchObject({
      completed: true, dialog: { state: "handled", dialogType: "alert", message: "Aviso legado" },
    });
    expect(Date.now() - start).toBeLessThan(2000);
    expect(handled).toEqual([true]);
    dialogType = "confirm";
    await expect(click(input)).resolves.toMatchObject({
      completed: true, unverified: true,
      dialog: { state: "open", dialogType: "confirm", message: "Aviso legado" },
    });
    expect(handled).toEqual([true]);
    resolveRelease?.();
  });

  it("builds legacy selectors without reading personal input or password values", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const input = {
      tagName: "INPUT", nodeType: 1, id: "password", disabled: false,
      value: "DO_NOT_EXPOSE_PRIVATE_VALUE", parentElement: null,
      getAttribute: (name: string) => ({
        id: "password", name: "password", type: "password", placeholder: "Password",
      })[name as "id"] ?? null,
      getBoundingClientRect: () => ({ width: 100, height: 20 }),
    };
    const document = { querySelectorAll: (selector: string) =>
      selector === "#password" ? [input] : [input] };
    const ctx = vm.createContext({ document, location: { href: "https://host.example/" },
      CSS: { escape: (str: string) => str }, URL,
      getComputedStyle: () => ({ display: "block", visibility: "visible" }) });
    vm.runInContext(extractFunction(serviceWorker, "collectPersonalLegacyIndex"), ctx);
    const index = vm.runInContext("collectPersonalLegacyIndex", ctx) as
      (...args: unknown[]) => Record<string, unknown>;
    const result = index("https://host.example/", { visibleOnly: true });
    expect(result).toMatchObject({ totalCount: 1,
      items: [{ id: "password", tag: "input", selector: "#password" }] });
    expect(JSON.stringify(result)).not.toContain("DO_NOT_EXPOSE_PRIVATE_VALUE");
    expect(result).not.toHaveProperty("private");
    expect(index("https://changed.example/", { visibleOnly: false })).toMatchObject({ stale: true });
  });

  it("extracts an exact named cross-origin child frame in the owned Chrome tab without a second browser", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const targets: Array<{ tabId: number; allFrames?: boolean; frameIds?: number[] }> = [];
    const context = vm.createContext({
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      assertPersonalNavigationTarget: (url: string) => {
        if (url.startsWith("http://127.0.0.1")) throw Object.assign(new Error("private"), { code: "NAVIGATION_BLOCKED" });
        return url;
      },
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: { scripting: { executeScript: async ({ target }: { target: { tabId: number; allFrames?: boolean; frameIds?: number[] } }) => {
        targets.push(target);
        if (target.allFrames) return [
          { frameId: 0, result: { url: "https://host.example/", name: "", title: "Host" } },
          { frameId: 17, documentId: "child-1", result: { url: "https://frame.example/", name: "content", title: "Details" } },
          { frameId: 18, documentId: "child-2", result: { url: "https://other.example/", name: "other", title: "Other" } },
        ];
        return [{ frameId: 17, documentId: "child-1", result: { found: true, value: "Cross-origin detail" } }];
      } } },
    });
    for (const name of ["describePersonalFrame", "extractPage", "extractCompletePersonalFrame", "frameExtract"]) vm.runInContext(extractFunction(serviceWorker, name), context);
    const extract = vm.runInContext("frameExtract", context) as (input: unknown) => Promise<unknown>;
    await expect(extract({ tabId: "personal:7", frame: "content", format: "text" }))
      .resolves.toEqual({ tabId: "personal:7", frame: "content", format: "text", value: "Cross-origin detail" });
    expect(targets).toEqual([{ tabId: 7, allFrames: true }, { tabId: 7, frameIds: [17] }]);
    await expect(extract({ tabId: "personal:7", frame: "missing" }))
      .rejects.toMatchObject({ code: "FRAME_NOT_FOUND" });
    expect(targets).toHaveLength(3);
    await expect(extract({ tabId: "personal:7", frame: "content", completion: "document" }))
      .resolves.toMatchObject({ tabId: "personal:7", frame: "content", value: "Cross-origin detail" });
    expect(targets).toHaveLength(5);
  });

  it("collects bounded named-frame document text with explicit completeness and restores scroll", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const scroll = { scrollTop: 0, scrollHeight: 260, clientHeight: 100 };
    const body = { tagName: "BODY", get innerText() {
      return scroll.scrollTop < 80 ? "First" : scroll.scrollTop < 160 ? "First Second" : "First Second Third";
    } };
    const context = vm.createContext({ document: { body, scrollingElement: scroll },
      location: { href: "https://child.example/" }, Date, TextEncoder,
      setTimeout: (callback: () => void) => { callback(); return 0; } });
    vm.runInContext(extractFunction(serviceWorker, "extractCompletePersonalFrame"), context);
    const collect = vm.runInContext("extractCompletePersonalFrame", context) as
      (...args: unknown[]) => Promise<Record<string, unknown>>;
    const result = await collect(null, null, "text", "https://child.example/");
    expect(result).toMatchObject({
      found: true, value: "First Second Third",
      completeness: { status: "complete", reason: "end-of-document",
        mode: "document", pages: 1 },
    });
    expect(scroll.scrollTop).toBe(0);
    await expect(collect(null, null, "text", "https://wrong.example/"))
      .resolves.toMatchObject({ found: false, stale: true });
  });

  it("reports partial frame data instead of claiming document completeness when scroll budget is exhausted", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const scroll = { scrollTop: 10, scrollHeight: 100_000, clientHeight: 100 };
    const context = vm.createContext({ document: { body: { tagName: "BODY",
      get innerText() { return "Section " + scroll.scrollTop; } },
    scrollingElement: scroll }, location: { href: "https://child.example/" },
    Date, TextEncoder, setTimeout: (cb: () => void) => { cb(); return 0; } });
    vm.runInContext(extractFunction(serviceWorker, "extractCompletePersonalFrame"), context);
    const collect = vm.runInContext("extractCompletePersonalFrame", context) as
      (...args: unknown[]) => Promise<Record<string, unknown>>;
    const result = await collect(null, null, "text", "https://child.example/");
    expect(result).toMatchObject({
      found: true,
      completeness: { status: "partial", reason: "scroll-limit", scrolls: 12 },
    });
    expect(scroll.scrollTop).toBe(10);
  });

  it("resolves the iframe title attribute across origins only when its URL identifies one child", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const targets: number[][] = [];
    const context = vm.createContext({
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined, assertPersonalNavigationTarget: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: { scripting: { executeScript: async ({ target }: { target: { allFrames?: boolean; frameIds?: number[] } }) => {
        if (target.allFrames) return [
          { frameId: 0, result: { url: "https://portal.example/", name: "", title: "Portal",
            embedded: [{ id: "", name: "", title: "Corpo do conteúdo", src: "https://content.example/view" }] } },
          { frameId: 42, documentId: "same-document", result: {
            url: "https://content.example/view", name: "", title: "Unrelated document title" } },
        ];
        targets.push(target.frameIds!);
        return [{ frameId: 42, documentId: "same-document", result: { found: true, value: "Panel content" } }];
      } } },
    });
    for (const name of ["describePersonalFrame", "extractPage", "frameExtract"]) vm.runInContext(extractFunction(serviceWorker, name), context);
    const extract = vm.runInContext("frameExtract", context) as (input: unknown) => Promise<unknown>;
    await expect(extract({ tabId: "personal:7", frame: "Corpo do conteúdo" }))
      .resolves.toEqual({ tabId: "personal:7", frame: "Corpo do conteúdo", format: "text", value: "Panel content" });
    expect(targets).toEqual([[42]]);
  });

  it("rejects ambiguous, private and navigated frames before exposing their contents", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    let mode: "ambiguous" | "private" | "navigated" = "ambiguous";
    let reads = 0;
    const context = vm.createContext({
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      assertPersonalNavigationTarget: (url: string) => {
        if (url.includes("127.0.0.1")) throw Object.assign(new Error("private"), { code: "NAVIGATION_BLOCKED" });
      },
      chrome: { scripting: { executeScript: async ({ target }: { target: { allFrames?: boolean } }) => {
        if (target.allFrames) {
          const url = mode === "private" ? "http://127.0.0.1/admin" : "https://frame.example/";
          return [
            { frameId: 0, result: { url: "https://host.example/", title: "Host" } },
            { frameId: 17, documentId: "before", result: { url, name: "content" } },
            ...(mode === "ambiguous" ? [{ frameId: 18, result: { url, name: "content" } }] : []),
          ];
        }
        reads += 1;
        return [{ frameId: 17, documentId: "after", result: { found: true, value: "not safe" } }];
      } } },
    });
    for (const name of ["describePersonalFrame", "extractPage", "frameExtract"]) vm.runInContext(extractFunction(serviceWorker, name), context);
    const extract = vm.runInContext("frameExtract", context) as (input: unknown) => Promise<unknown>;
    await expect(extract({ tabId: "personal:7", frame: "content" }))
      .rejects.toMatchObject({ code: "LOCATOR_AMBIGUOUS" });
    mode = "private";
    await expect(extract({ tabId: "personal:7", frame: "content" }))
      .rejects.toMatchObject({ code: "NAVIGATION_BLOCKED" });
    expect(reads).toBe(0);
    mode = "navigated";
    await expect(extract({ tabId: "personal:7", frame: "content" }))
      .rejects.toMatchObject({ code: "FRAME_NOT_READY" });
    expect(reads).toBe(1);
  });

  it.each([
    ["direct", "click", "mousePressed", false], ["direct", "click", "mouseReleased", false],
    ["direct", "fill", "insertText", false], ["direct", "fill", "textKeyDown", false],
    ["legacy", "click", "mouseReleased", false], ["legacy", "fill", "insertText", false],
    ["legacy", "fill", "textKeyDown", false], ["legacy", "select", "ArrowDown", false],
    ["legacy", "press", "Enter", false],
    ["direct", "click", "mouseReleased", true], ["legacy", "fill", "insertText", true],
  ] as const)("recovers interrupted %s frame %s at %s without replay or later steps", async (mode, action, lost, shared) => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const pending = deferred<unknown>();
    const dispatched = deferred<void>();
    const controller = new AbortController();
    const events: string[] = [];
    const fences = new Map();
    const viewport = { borrowers: 0 };
    const guard = { url: "https://host.example/" };
    const frame = { frameId: 17, documentId: "child-1", url: "https://child.example/" };
    const observed = { target: { label: "Next", role: "button", submitLike: false },
      point: { x: 25, y: 30 }, viewport: { width: 300, height: 200 },
      editable: true, keyEvents: lost === "textKeyDown", option: { value: "mg", moves: 2 } };
    const step = { action, framePath: ["content"], locator: { selector: "#field" }, value: "Hi", key: "Enter" };
    const expectedTargets = action === "click" || action === "press" ? [{ index: 1, ...observed.target }] : [];
    const ctx = vm.createContext({
      setTimeout, clearTimeout, performance,
      chromeTabIdFrom: (id: string) => Number(id.split(":")[1]), requireOwnedMetadata: async () => ({}),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      throwIfAborted: (signal?: AbortSignal) => {
        if (signal?.aborted) throw Object.assign(new Error("aborted"), { code: "EXECUTION_OUTCOME_UNKNOWN" });
      },
      assertPersonalNavigationTarget: () => undefined, takeFreshPersonalDebugger: () => false,
      settlePersonalViewport: async () => undefined, delay: async () => undefined,
      probePersonalLegacyTarget: async () => ({ frame, observed, graph: {} }),
      resolvePersonalFramePoint: async () => ({ x: 225, y: 130 }),
      preflightPersonalLegacyTargets: async () => expectedTargets,
      domIndex: async () => { events.push("index"); return { items: [], totalCount: 0, truncated: false }; },
      personalLegacyEnter: (key: string) => key === "Enter",
      parseChromeKey: (key: string) => ({ key, code: key, keyCode: 13, modifiers: 0 }),
      watchPersonalFrameNavigations: () => ({
        settle: async () => { events.push("settle"); },
        dispose: () => { events.push("dispose"); },
      }),
      __mcpV3PersonalPendingInput: fences,
      __mcpV3PersonalViewportSessions: new Map(shared ? [["7", viewport]] : []),
      refuseDuringPersonalHandoff: async () => undefined, refusePausedPersonalTab: async () => undefined,
      readOwnedTabs: async () => ({}),
      cancellationError: () => Object.assign(new Error("generic cancellation"), { code: "EXECUTION_OUTCOME_UNKNOWN" }),
      chrome: {
        tabs: { get: async () => ({ url: guard.url }) },
        debugger: { attach: async () => undefined, detach: async () => { events.push("detach"); },
          sendCommand: async (_: unknown, method: string, params: Record<string, unknown>) => {
            const name = method === "Input.insertText" ? "insertText" : params.text === "H" && params.type === "keyDown"
              ? "textKeyDown" : params.type === "keyDown" ? String(params.key) : String(params.type);
            events.push(name);
            if (name === lost) { dispatched.resolve(); return pending.promise; }
            return {};
          } },
        scripting: { executeScript: async ({ target, func }: { target: { allFrames?: boolean }; func: { name: string } }) => {
          if (target.allFrames) return [{ frameId: 17, documentId: "child-1", result: { url: frame.url, name: "content" } }];
          if (func.name === "probeDirectFrameControl") return [{ ...frame, result: { x: 25, y: 30 } }];
          if (func.name === "probeDirectFrameElement") return [{ frameId: 0, result: { x: 225, y: 130 } }];
          if (func.name === "confirmDirectFrameFocus") return [{ ...frame, result: true }];
          if (func.name === "personalFocusedFieldNeedsKeys") return [{ ...frame, result: lost === "textKeyDown" }];
          if (func.name === "verifyPersonalLegacyActionTarget") return [{ ...frame, result: action !== "select" }];
          throw new Error("Unexpected probe: " + func.name);
        } },
      },
    });
    for (const name of ["describePersonalFrame", "probeDirectFrameControl", "probeDirectFrameElement",
      "confirmDirectFrameFocus", "personalFocusedFieldNeedsKeys", "verifyPersonalLegacyActionTarget",
      "physicalTypingKey", "insertPersonalTextWithKeys", "directFrameAction", "runPersonalLegacyMutation", "frameSequence", "runRequest", "enqueueMutation", "mutationQueueKey"])
      vm.runInContext(extractFunction(serviceWorker, name), ctx);
    const direct = vm.runInContext("directFrameAction", ctx) as (input: unknown, signal: AbortSignal, filling: boolean) => Promise<unknown>;
    const sequence = vm.runInContext("frameSequence", ctx) as (input: unknown, signal: AbortSignal) => Promise<unknown>;
    const input = { tabId: "personal:7", guard };
    vm.runInContext('const mutationQueues = new Map(); const MUTATING_OPERATIONS = new Set(["frameClick", "frameFill", "frameSequence", "snapshot"]); ', ctx);
    ctx.perform = (operation: string, request: unknown, signal: AbortSignal) => operation === "snapshot" ? Promise.resolve("ready") :
      operation === "frameSequence" ? sequence(request, signal) : direct(request, signal, operation === "frameFill");
    const request = vm.runInContext("runRequest", ctx) as (operation: string, input: unknown, signal: AbortSignal) => Promise<unknown>;
    const result = (mode === "direct" ? request(action === "fill" ? "frameFill" : "frameClick",
      { ...input, frame: "content", selector: "#field", value: "Hi" }, controller.signal) :
      request("frameSequence", { ...input, phase: "execute", expectedTargets,
        steps: [{ action: "index" }, step, { action: "index" }] }, controller.signal))
      .then(() => ({ code: "completed", message: "" }), (error: { code: string; message: string }) => error);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(Promise.race([dispatched.promise.then(() => "dispatched"), result.then(error => error.code)]))
        .resolves.toBe("dispatched");
      const beforeAbort = [...events];
      controller.abort("deadline");
      await expect(Promise.race([result, new Promise(resolve => { timer = setTimeout(() => resolve({ code: "stuck" }), 500); })]))
        .resolves.toMatchObject({ code: "EXECUTION_OUTCOME_UNKNOWN" });
      const expected = [...beforeAbort, ...(shared ? [] : ["detach"]), ...(mode === "legacy" ? ["dispose"] : [])];
      expect(events).toEqual(expected);
      expect(fences.size).toBe(shared ? 1 : 0);
      expect(viewport.borrowers).toBe(0);
      const cleanSignal = new AbortController().signal;
      if (shared) await expect(request("snapshot", input, cleanSignal)).rejects.toMatchObject({ code: "EXECUTION_STATE_INVALID" });
      await expect(request("snapshot", { tabId: "personal:8" }, cleanSignal)).resolves.toBe("ready");
      if (mode === "legacy") expect((await result).message).toContain("Completed step indexes: [0].");
      pending.resolve({});
      // The async sendCommand mock adopts pending.promise before its own acknowledgement settles.
      await new Promise<void>(resolve => setImmediate(resolve));
      if (shared && action === "click") {
        expect(fences.has("7")).toBe(true);
        fences.get("7").detached();
      }
      expect(fences.size).toBe(0);
      await expect(request("snapshot", input, cleanSignal)).resolves.toBe("ready");
      expect(events).toEqual(expected);
    } finally {
      if (timer) clearTimeout(timer);
      pending.resolve({});
      await result;
    }
  });

  it("uses real CDP events for a uniquely identified direct cross-origin frame and verifies focus before filling", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    let changed = false;
    let focused = true;
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      assertPersonalNavigationTarget: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      attachGuardedDebugger: async () => true,
      detachGuardedDebugger: async () => undefined,
      chrome: {
        tabs: { get: async () => ({ url: changed ? "https://changed.example/" : "https://host.example/" }) },
        debugger: { attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
          events.push({ method, params });
        } },
        scripting: { executeScript: async ({ target, func }: {
          target: { allFrames?: boolean; frameIds?: number[] }; func: { name: string };
        }) => {
          if (target.allFrames) return [
            { frameId: 0, result: { url: "https://host.example/", embedded: [
              { id: "inner", name: "content", title: "", src: "https://child.example/" },
            ] } },
            { frameId: 17, documentId: "child-1", result: {
              url: "https://child.example/", name: "content", title: "Details",
            } },
          ];
          if (func.name === "probeDirectFrameControl") return [
            { frameId: 17, documentId: "child-1", result: { x: 25, y: 30 } },
          ];
          if (func.name === "probeDirectFrameElement") return [
            { frameId: 0, result: { x: 225, y: 130 } },
          ];
          if (func.name === "confirmDirectFrameFocus") return [
            { frameId: 17, documentId: "child-1", result: focused },
          ];
          if (func.name === "personalFocusedFieldNeedsKeys") return [
            { frameId: 17, documentId: "child-1", result: false },
          ];
          throw new Error("Unexpected Chrome script " + func.name);
        } },
      },
    });
    for (const fn of ["describePersonalFrame", "probeDirectFrameControl",
      "probeDirectFrameElement", "confirmDirectFrameFocus", "personalFocusedFieldNeedsKeys",
      "directFrameAction", "frameClick", "frameFill"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    const frameClick = vm.runInContext("frameClick", context) as (input: unknown) => Promise<unknown>;
    const frameFill = vm.runInContext("frameFill", context) as (input: unknown) => Promise<unknown>;
    const guard = { url: "https://host.example/" };
    await expect(frameClick({ tabId: "personal:7", frame: "content", selector: "#submit", guard }))
      .resolves.toMatchObject({ completed: true });
    expect(events.map(x => x.method)).toEqual([
      "Input.dispatchMouseEvent", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent",
    ]);
    expect(events[1]?.params).toMatchObject({
      x: 225, y: 130, type: "mousePressed", button: "left",
    });
    events.length = 0;
    await expect(frameFill({ tabId: "personal:7", frame: "content",
      selector: "#message", value: "hello", guard })).resolves.toMatchObject({ completed: true });
    expect(events.map(x => x.method)).toEqual([
      "Input.dispatchMouseEvent", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent",
      "Input.dispatchKeyEvent", "Input.dispatchKeyEvent", "Input.insertText",
    ]);
    expect(events[5]?.params).toEqual({ text: "hello" });
    events.length = 0;
    focused = false;
    await expect(frameFill({ tabId: "personal:7", frame: "content",
      selector: "#message", value: "secret", guard })).rejects.toMatchObject({ code: "FRAME_NOT_READY" });
    expect(events.map(x => x.method)).not.toContain("Input.insertText");
    changed = true;
    await expect(frameClick({ tabId: "personal:7", frame: "content", selector: "#submit", guard }))
      .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
  });

  it("preserves rich frame tokens and read-only fields before and after native focus", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const url = "https://editor.example/";
    let protectedTokens = false;
    let readOnly = false;
    const element = {
      id: "rich", tagName: "DIV", isConnected: true, isContentEditable: true,
      innerText: "original", disabled: false, readOnly: false,
      getAttribute: (name: string) => name === "role" ? "textbox" :
        name === "aria-readonly" && readOnly ? "true" : null,
      querySelector: (selector: string) => selector === '[contenteditable="false"]' && protectedTokens ? {} : null,
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 100, height: 40 }),
      scrollIntoView: () => undefined,
    };
    const ctx = vm.createContext({
      document: { querySelectorAll: () => [element], querySelector: () => element,
        activeElement: element, elementFromPoint: () => element },
      location: { href: url }, innerWidth: 800, innerHeight: 600,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    });
    for (const name of ["probeDirectFrameControl", "confirmDirectFrameFocus",
      "probePersonalLegacyReadStep", "verifyPersonalLegacyActionTarget"]) {
      vm.runInContext(extractFunction(serviceWorker, name), ctx);
    }
    const direct = vm.runInContext("probeDirectFrameControl", ctx) as (...args: unknown[]) => unknown;
    const focus = vm.runInContext("confirmDirectFrameFocus", ctx) as (...args: unknown[]) => unknown;
    const legacy = vm.runInContext("probePersonalLegacyReadStep", ctx) as (...args: unknown[]) => unknown;
    const verify = vm.runInContext("verifyPersonalLegacyActionTarget", ctx) as (...args: unknown[]) => unknown;
    const step = { action: "fill", locator: { id: "rich" }, value: "replacement" };
    expect(direct(url, "#rich", null, "exact", null, true)).toMatchObject({ x: 60, y: 30 });
    expect(legacy(url, step)).toMatchObject({ found: true });
    expect(focus(url, "#rich")).toBe(true);
    expect(verify(url, "fillFocus")).toBe(true);
    protectedTokens = true;
    expect(direct(url, "#rich", null, "exact", null, true)).toEqual({ protectedTokens: true });
    expect(legacy(url, step)).toEqual({ protectedTokens: true });
    expect(focus(url, "#rich")).toBe("protectedTokens");
    expect(verify(url, "fillFocus")).toBe("protectedTokens");
    // Clicking the insertion point is still permitted; only replacement is refused.
    expect(direct(url, "#rich", null, "exact", null, false)).toMatchObject({ x: 60, y: 30 });
    expect(legacy(url, { ...step, action: "click" })).toMatchObject({ found: true });
    protectedTokens = false;
    readOnly = true;
    expect(direct(url, "#rich", null, "exact", null, true)).toEqual({ notEditable: true });
    expect(legacy(url, step)).toEqual({ notEditable: true });
    expect(focus(url, "#rich")).toBe("notEditable");
    expect(verify(url, "fillFocus")).toBe("notEditable");
  });

  it("refuses obscured direct frames and transformed or ambiguous iframe geometry", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const iframe = { src: "https://child.example/", offsetWidth: 220, offsetHeight: 150,
      clientLeft: 1, clientTop: 1,
      getBoundingClientRect: () => ({ left: 100, top: 80, width: 220, height: 150 }) };
    const document = { querySelectorAll: () => [iframe], elementFromPoint: () => null };
    const context = vm.createContext({ document, location: { href: "https://host.example/" },
      innerWidth: 800, innerHeight: 600, getComputedStyle: () => ({ transform: "none" }), Math });
    vm.runInContext(extractFunction(serviceWorker, "probeDirectFrameElement"), context);
    const probe = vm.runInContext("probeDirectFrameElement", context) as
      (...args: unknown[]) => Record<string, unknown>;
    const args = ["https://host.example/", "https://child.example/", { x: 20, y: 20 }];
    expect(probe(...args)).toMatchObject({ obscured: true });
    document.elementFromPoint = () => iframe as never;
    expect(probe(...args)).toEqual({ x: 121, y: 101 });
    document.querySelectorAll = () => [iframe, iframe];
    expect(probe(...args)).toMatchObject({ ambiguous: true });
    document.querySelectorAll = () => [iframe];
    expect(probe("https://changed.example/", ...args.slice(1))).toMatchObject({ stale: true });
  });

  it("returns a stale-frame guard if navigation occurred before document extraction", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const context = vm.createContext({ location: { href: "https://new.example/" }, document: { body: { innerText: "private" } } });
    vm.runInContext(extractFunction(serviceWorker, "extractPage"), context);
    const read = vm.runInContext("extractPage", context) as (...args: unknown[]) => unknown;
    expect(read(null, null, "text", "https://old.example/")).toEqual({ found: false, stale: true });
  });

  it("returns isolated bounded timing on concurrent and sequential requests without putting page data in telemetry", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const sent: Array<Record<string, unknown>> = [];
    let clock = 0;
    const context = nodeVm.createContext({ URL, AbortController, TextEncoder, performance: { now: () => clock },
      setTimeout, clearTimeout, setInterval: () => 0,
      WebSocket: class { static OPEN = 1; static CONNECTING = 0; readyState = 1; send(raw: string) { sent.push(JSON.parse(raw) as Record<string, unknown>); } },
      chrome: { tabs: { onRemoved: { addListener() {} } }, runtime: { onStartup: { addListener() {} }, onInstalled: { addListener() {} } },
        storage: { session: { get: async () => ({}) }, local: { get: async () => ({}) }, onChanged: { addListener() {} } } },
      collect: (m: Record<string, unknown>) => sent.push(m), tick: () => { clock += 10; } });
    vm.runInContext(serviceWorker, context);
    vm.runInContext('perform = async (operation, input) => { tick(); await Promise.resolve(); return { tabId: input.tabId, completed: true, content: "secret-page" }; };', context);
    const handle = vm.runInContext("handleMessage", context) as (raw: string) => Promise<void>;
    const make = (id: string, tabId: string) => JSON.stringify({ type: "request", id, operation: "fill", input: { tabId, value: "secret-fill" }, measureTiming: true });
    await Promise.all([handle(make("one", "personal:1")), handle(make("two", "personal:2"))]);
    await handle(make("three", "personal:1"));
    expect(sent.map(m => m.id)).toEqual(["one", "two", "three"]);
    const times = sent.map(m => m.timing as Record<string, number>);
    for (const t of times) {
      expect(t).toBeDefined();
      expect(t.totalMs).toBeGreaterThanOrEqual(t.queueMs! + t.actionMs! + t.snapshotMs! + t.serializationMs!);
      expect(t.queueMs).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(t)).not.toMatch(/secret|personal|value|content/);
      expect(JSON.stringify(t).length).toBeLessThan(256);
    }
    expect(times[2]?.actionMs).toBe(10);
    expect(times[2]?.snapshotMs).toBe(0);
    expect(vm.runInContext("inFlightRequests.size", context)).toBe(0);
  });

  it("dispatches advanced guarded sequence steps and returns bounded action summary", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    let now = 0;
    const dispatched: string[] = [];
    const stub = (action: string) => async () => {
      dispatched.push(action);
      now += 7;
      return { completed: true };
    };
    const context = vm.createContext({
      performance: { now: () => now },
      throwIfAborted: () => undefined,
      hover: stub("hover"), scroll: stub("scroll"), drag: stub("drag"),
      formInput: stub("formInput"), typeText: stub("type"),
    });
    vm.runInContext(extractFunction(serviceWorker, "sequence"), context);
    const sequence = vm.runInContext("sequence", context) as (input: unknown) => Promise<Record<string, unknown>>;
    const result = await sequence({ tabId: "personal:7", steps: [
      { action: "hover", ref: "p-1", guard: { url: "https://example.test/" } },
      { action: "scroll", direction: "down", amount: 300, guard: { url: "https://example.test/" } },
      { action: "drag", from: { ref: "p-1" }, to: { ref: "p-2" }, steps: 10 },
      { action: "formInput", ref: "p-3", value: true, guard: { url: "https://example.test/" } },
      { action: "type", text: "hello", guard: { url: "https://example.test/" } },
    ] });
    expect(dispatched).toEqual(["hover", "scroll", "drag", "formInput", "type"]);
    expect(result).toMatchObject({ tabId: "personal:7", completed: true });
    expect(result.steps).toEqual([
      { index: 0, action: "hover", completed: true, durationMs: 7 },
      { index: 1, action: "scroll", completed: true, durationMs: 7 },
      { index: 2, action: "drag", completed: true, durationMs: 7 },
      { index: 3, action: "formInput", completed: true, durationMs: 7 },
      { index: 4, action: "type", completed: true, durationMs: 7 },
    ]);
    expect(result.actionSummary).toHaveLength(5);
    expect(JSON.stringify(result.actionSummary)).not.toMatch(/https|hello|private/);
  });

  it("preserves uncertain action outcomes in a sequence without repeating them", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const calls: string[] = [];
    const context = vm.createContext({ performance: { now: () => 0 }, throwIfAborted() {},
      click: async () => { calls.push("click"); return { completed: true, unverified: true }; },
      fill: async () => { calls.push("fill"); return { completed: true }; } });
    vm.runInContext(extractFunction(serviceWorker, "sequence"), context);
    const sequence = vm.runInContext("sequence", context) as (input: unknown) => Promise<unknown>;
    await expect(sequence({ tabId: "personal:1", steps: [
      { action: "click", ref: "target" }, { action: "fill", ref: "editor" },
    ] })).resolves.toMatchObject({ completed: true, unverified: true, steps: [
      { action: "click", unverified: true }, { action: "fill", completed: true },
    ] });
    expect(calls).toEqual(["click", "fill"]);
  });

  it("measures final snapshot separately from action in the actual sequence", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    let clock = 0;
    const context = vm.createContext({ performance: { now: () => clock },
      throwIfAborted() {}, settlePersonalDom: async () => true, fill: async () => { clock += 4; return { completed: true }; },
      snapshot: async () => { clock += 7; return { content: "secret-dom", refs: [] }; } });
    vm.runInContext(extractFunction(serviceWorker, "sequence"), context);
    const sequence = vm.runInContext("sequence", context) as (input: unknown, signal: unknown, timing: Record<string, number>) => Promise<unknown>;
    const timing = { snapshotMs: 0 };
    await sequence({ tabId: "personal:1", steps: [{ action: "fill", value: "secret-fill" }], finalSnapshot: true }, undefined, timing);
    expect(timing.snapshotMs).toBe(7);
  });

  it.each(["inactive", "switched", "navigated"])("refuses scroll before native dispatch when tab is %s", async (scenario) => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const url = "https://example.test/";
    const events: string[] = [];
    let active = scenario !== "inactive";
    let currentUrl = url;
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: {
          get: async () => ({ url: currentUrl, active }),
          update: async () => { events.push("activate"); },
        },
        scripting: { executeScript: async () => {
          events.push("geometry"); return [{ result: { x: 20, y: 25 } }];
        } },
        debugger: {
          attach: async () => {
            events.push("attach");
            if (scenario === "switched") active = false;
            if (scenario === "navigated") currentUrl = "https://example.test/other";
          },
          detach: async () => { events.push("detach"); },
          sendCommand: async () => { events.push("wheel"); },
        },
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "scroll"), context);
    const scroll = vm.runInContext("scroll", context) as (input: unknown) => Promise<unknown>;
    await expect(scroll({ tabId: "personal:7", guard: { url }, direction: "down", amount: 300 }))
      .rejects.toMatchObject({ code: scenario === "navigated" ? "BROWSER_CONFIRMATION_INVALID" : "STATE_NOT_REACHED" });
    expect(events).toEqual(scenario === "inactive" ? [] : ["geometry", "attach", "detach"]);
  });

  it.each([
    ["https://example.test/runs?v3=false", undefined, true],
    ["https://example.test/runs", undefined, false],
    ["https://example.test/runs?v3=true", undefined, false],
    ["https://example.test/runs?v3=false&record=other", undefined, false],
    ["https://other.test/runs?v3=false", undefined, false],
    ["https://example.test/other?v3=false", undefined, false],
    ["https://example.test/runs?v3=false#other", undefined, false],
    ["https://example.test/runs?v3=false", "https://example.test/other", null],
  ] as const)("checks exact committed URL %s (pending %s)", async (url, pendingUrl, expected) => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chrome: {
        tabs: { get: async () => ({ url, pendingUrl }) },
        scripting: { executeScript: async () => { throw new Error("URL-only must not inject"); } },
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "readPersonalWaitState"), context);
    const read = vm.runInContext("readPersonalWaitState", context) as
      (tabId: number, input: unknown, observeMs: number, timeoutMs: number) => Promise<unknown>;
    await expect(read(7, { url: "https://example.test/runs?v3=false" }, 20, 100)).resolves.toBe(expected);
  });

  it("serializes optional scroll coordinates and preserves explicit zero coordinates", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const commands: Array<Record<string, unknown>> = [];
    const context = vm.createContext({
      setTimeout, clearTimeout,
      innerWidth: 800, innerHeight: 600, location: { href: "https://example.com/" },
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ active: true, url: "https://example.com/" }) },
        scripting: { executeScript: async ({ func, args }: {
          func: (...args: unknown[]) => unknown; args: unknown[];
        }) => {
          if (args.some((arg) => arg === undefined)) throw new Error("Value is unserializable.");
          return [{ result: func(...args) }];
        } },
        debugger: {
          attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, _method: string, params: Record<string, unknown>) => {
            commands.push(params);
          },
        },
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "scroll"), context);
    const scroll = vm.runInContext("scroll", context) as (input: unknown) => Promise<unknown>;
    const input = { tabId: "personal:7", guard: { url: "https://example.com/" }, direction: "right", amount: 300 };
    await expect(scroll(input)).resolves.toMatchObject({ completed: true });
    await expect(scroll({ ...input, x: 0 })).resolves.toMatchObject({ completed: true });
    await expect(scroll({ ...input, direction: "up", x: 0, y: 0 })).resolves.toMatchObject({ completed: true });
    await expect(scroll({ ...input, x: 800, y: 0 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(scroll({ ...input, guard: { url: "https://other.example/" } })).rejects.toMatchObject({
      code: "BROWSER_CONFIRMATION_INVALID",
    });
    expect(commands).toEqual([
      { type: "mouseWheel", x: 400, y: 300, deltaX: 300, deltaY: 0 },
      { type: "mouseWheel", x: 0, y: 300, deltaX: 300, deltaY: 0 },
      { type: "mouseWheel", x: 0, y: 0, deltaX: 0, deltaY: -300 },
    ]);
  });

  it("waits for a newly opened tab to have a nonempty viewport without dispatching duplicate scrolls", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const commands: unknown[] = [];
    let attempts = 0;
    let readyAfter = 2;
    let url = "https://example.com/";
    const context = vm.createContext({
      setTimeout, clearTimeout,
      innerWidth: 0, innerHeight: 0, location: { href: url },
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined, delay: async () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ active: true, url }) },
        scripting: { executeScript: async ({ func, args }: {
          func: (...args: unknown[]) => unknown; args: unknown[];
        }) => {
          attempts++;
          context.innerWidth = attempts > readyAfter ? 800 : 0;
          context.innerHeight = attempts > readyAfter ? 600 : 0;
          return [{ result: func(...args) }];
        } },
        debugger: {
          attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, _method: string, params: unknown) => { commands.push(params); },
        },
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "scroll"), context);
    const scroll = vm.runInContext("scroll", context) as (input: unknown) => Promise<unknown>;
    const input = { tabId: "personal:7", guard: { url }, direction: "right", amount: 300 };
    await expect(scroll(input)).resolves.toMatchObject({ completed: true });
    expect(attempts).toBe(3);
    expect(commands).toEqual([{ type: "mouseWheel", x: 400, y: 300, deltaX: 300, deltaY: 0 }]);
    attempts = 0;
    readyAfter = 1000;
    await expect(scroll(input)).rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
    expect(attempts).toBeLessThanOrEqual(21);
    expect(commands).toHaveLength(1);
    attempts = 0;
    readyAfter = 0;
    await expect(scroll({ ...input, x: 800 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(attempts).toBe(1);
    context.location.href = "https://other.example/";
    await expect(scroll(input)).rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    expect(commands).toHaveLength(1);
  });

  it.each(["mousePressed", "mouseReleased"])("bounds an unacknowledged click %s without replaying it", async (stalledType) => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const dispatched = deferred<void>();
    const ack = deferred<unknown>();
    const events: string[] = [];
    const held = new Map([["7", { arm: () => undefined }]]);
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      probeGuardedElement: () => ({ x: 20, y: 25 }),
      revalidatePersonalClickAfterAttach: async (_tab: unknown, _target: unknown,
        _input: unknown, point: unknown) => point,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      __mcpV3PersonalTaskDebuggers: held,
      __mcpV3PersonalPendingInput: new Map(),
      releasePersonalTaskDebugger: async () => { events.push("retire"); held.clear(); return true; },
      chrome: {
        scripting: { executeScript: async () => [{ result: { x: 20, y: 25 } }] },
        debugger: {
          sendCommand: async (_target: unknown, _method: string, params: { type: string }) => {
            events.push(params.type);
            if (params.type === stalledType) { dispatched.resolve(); return ack.promise; }
            return {};
          },
        },
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "click"), context);
    const click = vm.runInContext("click", context) as (input: unknown, signal: AbortSignal) => Promise<unknown>;
    const signal = new AbortController();
    const first = click({ tabId: "personal:7", ref: "target", guard: {
      url: "https://example.com/", ref: "target",
    } }, signal.signal);
    const result = first.then(() => "completed", (error: { code: string }) => error.code);
    await dispatched.promise;
    signal.abort("deadline");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(Promise.race([result, new Promise(resolve => { timer = setTimeout(() => resolve("stuck"), 500); })]))
        .resolves.toBe("EXECUTION_OUTCOME_UNKNOWN");
      const expected = stalledType === "mousePressed"
        ? ["mouseMoved", "mousePressed", "retire"]
        : ["mouseMoved", "mousePressed", "mouseReleased", "retire"];
      expect(events).toEqual(expected);
      expect(context.__mcpV3PersonalPendingInput.size).toBe(0);
    } finally {
      clearTimeout(timer);
      ack.resolve({});
      await result;
    }
  });

  it("bounds a stalled wheel, retires only the task-owned debugger and releases the tab queue", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const wheelStarted = deferred<void>();
    const wheel = deferred<unknown>();
    const events: string[] = [];
    const held = new Map([["7", { arm: () => undefined }]]);
    const context = vm.createContext({
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      setTimeout, clearTimeout,
      __mcpV3PersonalTaskDebuggers: held,
      __mcpV3PersonalPendingInput: new Map(),
      releasePersonalTaskDebugger: async () => { events.push("retire"); held.clear(); return true; },
      chrome: {
        tabs: { get: async () => ({ active: true, url: "https://example.com/" }) },
        scripting: { executeScript: async () => [{ result: { x: 20, y: 25 } }] },
        debugger: {
          sendCommand: async (_target: unknown, _method: string, params: { type: string }) => {
            events.push(params.type);
            wheelStarted.resolve();
            return wheel.promise;
          },
        },
      },
    });
    vm.runInContext("const mutationQueues = new Map();", context);
    for (const name of ["scroll", "enqueueMutation"]) vm.runInContext(extractFunction(serviceWorker, name), context);
    const scroll = vm.runInContext("scroll", context) as (input: unknown, signal: AbortSignal) => Promise<unknown>;
    const enqueue = vm.runInContext("enqueueMutation", context) as <T>(key: string, work: () => Promise<T>) => Promise<T>;
    const signal = new AbortController();
    const first = enqueue("tab:personal:7", () => scroll({ tabId: "personal:7",
      guard: { url: "https://example.com/" }, direction: "down", amount: 700 }, signal.signal));
    const result = first.catch((error: { code: string }) => error.code);
    await wheelStarted.promise;
    const second = enqueue("tab:personal:7", async () => { events.push("next"); return "ready"; });
    signal.abort("deadline");
    let safetyTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(Promise.race([result, new Promise(resolve => { safetyTimer = setTimeout(() => resolve("stuck"), 500); })]))
        .resolves.toBe("EXECUTION_OUTCOME_UNKNOWN");
      await expect(second).resolves.toBe("ready");
      expect(events).toEqual(["mouseWheel", "retire", "next"]);
      expect(context.__mcpV3PersonalPendingInput.size).toBe(0);
    } finally {
      if (safetyTimer) clearTimeout(safetyTimer);
      wheel.resolve({});
      await first.catch(() => undefined);
      await second;
    }
  });

  it("keeps an unresolved wheel fenced when a shared debugger must not be detached", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const wheel = deferred<unknown>();
    const held = { arm: () => undefined };
    const viewport = { borrowers: 1 };
    const fences = new Map();
    const events: string[] = [];
    const context = vm.createContext({
      setTimeout, clearTimeout, performance,
      __mcpV3PersonalPendingInput: fences,
      __mcpV3PersonalTaskDebuggers: new Map([["7", held]]),
      __mcpV3PersonalViewportSessions: new Map([["7", viewport]]),
      releasePersonalTaskDebugger: async () => { events.push("retire"); return true; },
      chromeTabIdFrom: (id: string) => Number(id.split(":")[1]),
      refuseDuringPersonalHandoff: async () => undefined,
      refusePausedPersonalTab: async () => undefined,
      readOwnedTabs: async () => ({}),
      throwIfAborted: () => undefined,
      mutationQueueKey: (_operation: string, input: { tabId: string }) => "tab:" + input.tabId,
      perform: async () => { events.push("perform"); return "ready"; },
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
    });
    vm.runInContext("const mutationQueues = new Map();", context);
    for (const name of ["recoverInterruptedPersonalInput", "runRequest", "enqueueMutation"]) {
      vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    const recover = vm.runInContext("recoverInterruptedPersonalInput", context) as
      (target: unknown, attached: boolean, held: unknown, pending: Promise<unknown>) => Promise<void>;
    const request = vm.runInContext("runRequest", context) as
      (operation: string, input: unknown, signal: AbortSignal) => Promise<unknown>;
    await recover({ tabId: 7 }, false, held, wheel.promise);
    expect(viewport.borrowers).toBe(0);
    expect(fences.has("7")).toBe(true);
    const signal = new AbortController().signal;
    await expect(request("click", { tabId: "personal:7" }, signal))
      .rejects.toMatchObject({ code: "EXECUTION_STATE_INVALID" });
    await expect(request("snapshot", { tabId: "personal:8" }, signal)).resolves.toBe("ready");
    expect(events).toEqual(["perform"]);
    wheel.resolve({});
    await wheel.promise;
    expect(fences.has("7")).toBe(false);
    await expect(request("snapshot", { tabId: "personal:7" }, signal)).resolves.toBe("ready");
    expect(events).toEqual(["perform", "perform"]);
  });

  it("keeps the recovery fence until an interrupted editor observation is cleaned up", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const pending = deferred<unknown>();
    const cleanup = deferred<void>();
    const cleanupStarted = deferred<void>();
    const held = { arm: () => undefined };
    const fences = new Map();
    const timers = new Map<number, () => void>();
    let timerId = 0;
    const context = vm.createContext({
      setTimeout: (fn: () => void) => { timers.set(++timerId, fn); return timerId; },
      clearTimeout: (id: number) => timers.delete(id),
      __mcpV3PersonalPendingInput: fences,
      __mcpV3PersonalTaskDebuggers: new Map([["7", held]]),
      releasePersonalTaskDebugger: async () => true,
    });
    vm.runInContext(extractFunction(serviceWorker, "recoverInterruptedPersonalInput"), context);
    const recover = vm.runInContext("recoverInterruptedPersonalInput", context) as
      (target: unknown, attached: boolean, held: unknown, pending: Promise<unknown>, cleanup: () => Promise<void>) => Promise<void>;
    const recovering = recover({ tabId: 7 }, false, held, pending.promise, async () => {
      cleanupStarted.resolve(); await cleanup.promise;
    });
    await cleanupStarted.promise;
    for (const callback of [...timers.values()]) callback();
    await recovering;
    expect(fences.has("7")).toBe(true);
    cleanup.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(fences.has("7")).toBe(false);
    pending.resolve({});
    expect(timers.size).toBe(0);
  });

  it("does not release the recovery fence until a stalled detach is acknowledged", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const wheel = deferred<unknown>();
    const detach = deferred<boolean>();
    const detachStarted = deferred<void>();
    const held = { arm: () => undefined };
    const fences = new Map();
    const timers = new Map<number, () => void>();
    let timerId = 0;
    const context = vm.createContext({
      setTimeout: (callback: () => void) => { timers.set(++timerId, callback); return timerId; },
      clearTimeout: (id: number) => timers.delete(id),
      __mcpV3PersonalPendingInput: fences,
      __mcpV3PersonalTaskDebuggers: new Map([["7", held]]),
      releasePersonalTaskDebugger: async () => { detachStarted.resolve(); return detach.promise; },
    });
    vm.runInContext(extractFunction(serviceWorker, "recoverInterruptedPersonalInput"), context);
    const recover = vm.runInContext("recoverInterruptedPersonalInput", context) as
      (target: unknown, attached: boolean, held: unknown, pending: Promise<unknown>) => Promise<void>;
    const recovering = recover({ tabId: 7 }, false, held, wheel.promise);
    await detachStarted.promise;
    for (const callback of [...timers.values()]) callback();
    await recovering;
    expect(fences.has("7")).toBe(true);
    detach.resolve(true);
    await detach.promise;
    // The mocked async detach and the recovery continuation run in separate microtasks.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(fences.has("7")).toBe(false);
    wheel.resolve({});
    expect(timers.size).toBe(0);
  });

  it("does not dispatch a scroll after its deadline expires during debugger attachment", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const controller = new AbortController();
    const commands: string[] = [];
    const phases: string[] = [];
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: (signal?: AbortSignal) => { if (signal?.aborted) throw Object.assign(new Error("deadline"), { code: "OPERATION_CANCELLED" }); },
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ active: true, url: "https://example.com/" }) },
        scripting: { executeScript: async () => [{ result: { x: 20, y: 25 } }] },
        debugger: {
          attach: async () => { controller.abort(); },
          detach: async () => { commands.push("detach"); },
          sendCommand: async (_target: unknown, name: string) => { commands.push(name); },
        },
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "scroll"), context);
    const scroll = vm.runInContext("scroll", context) as
      (input: unknown, signal: AbortSignal, phase: (value: string) => void) => Promise<unknown>;
    await expect(scroll({ tabId: "personal:7", guard: { url: "https://example.com/" },
      direction: "right", amount: 300 }, controller.signal, value => phases.push(value)))
      .rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
    expect(commands).toEqual(["detach"]);
    expect(phases).toEqual(["scroll-preflight", "debugger-attach", "debugger-detach"]);
  });

  it("ignores obsolete socket callbacks and aborts requests on connection replacement or loss", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const connections: FakeSocket[] = [];
    class FakeSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 0;
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (event: { data: string }) => void;
      constructor() { connections.push(this); }
    }
    const pending = new Map<string, AbortController>();
    const context = vm.createContext({ WebSocket: FakeSocket, BRIDGE_URL: "ws://localhost/",
      inFlightRequests: pending, endAllPersonalRecordings: () => undefined,
      clearTimeout: () => undefined, setTimeout: () => 1 });
    vm.runInContext("let socket; let reconnectTimer; let reconnectFailures = 0;", context);
    vm.runInContext(extractFunction(serviceWorker, "connect"), context);
    const connect = vm.runInContext("connect", context) as () => void;
    connect();
    const first = connections[0]!;
    first.readyState = 2;
    const oldRequest = new AbortController();
    pending.set("old", oldRequest);
    connect();
    const second = connections[1]!;
    expect(oldRequest.signal.aborted).toBe(true);
    second.readyState = 1;
    const newRequest = new AbortController();
    pending.set("new", newRequest);
    first.onclose?.();
    expect(vm.runInContext("socket", context)).toBe(second);
    expect(newRequest.signal.aborted).toBe(false);
    second.onclose?.();
    expect(newRequest.signal.aborted).toBe(true);
    expect(vm.runInContext("socket", context)).toBeUndefined();
  });

  it("backs off repeated short connections and never bypasses a pending reconnect timer", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const connections: FakeSocket[] = [];
    class FakeSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 0;
      onopen?: () => void;
      onclose?: (event: { code: number }) => void;
      constructor() { connections.push(this); }
    }
    let clock = 0;
    const scheduled: Array<{ callback: () => void; ms: number }> = [];
    const context = vm.createContext({
      WebSocket: FakeSocket, BRIDGE_URL: "ws://localhost/",
      inFlightRequests: new Map(), endAllPersonalRecordings: () => undefined,
      performance: { now: () => clock }, Math: Object.assign(Object.create(Math), { random: () => 0 }),
      send: () => undefined, PROTOCOL_VERSION: 1, EXTENSION_VERSION: "test", CAPABILITIES: [],
      pushPersonalSiteApprovals: () => undefined, pushPersonalTaskMessages: () => undefined,
      pushPersonalWakeSettings: () => undefined,
      clearTimeout: () => undefined,
      setTimeout: (callback: () => void, ms: number) => scheduled.push({ callback, ms }),
    });
    vm.runInContext("let socket; let reconnectTimer; let reconnectFailures = 0;", context);
    vm.runInContext(extractFunction(serviceWorker, "connect"), context);
    const connect = vm.runInContext("connect", context) as () => void;
    connect();
    for (const expected of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      const connection = connections.at(-1)!;
      connection.readyState = FakeSocket.OPEN;
      connection.onopen?.();
      connection.onclose?.({ code: 4000 });
      expect(scheduled).toHaveLength(1);
      const timer = scheduled.shift()!;
      expect(timer.ms).toBe(expected);
      const count = connections.length;
      connect(); // Heartbeat, startup and installation share the same gate.
      expect(connections).toHaveLength(count);
      clock += timer.ms;
      timer.callback();
      expect(connections).toHaveLength(count + 1);
    }
    const stable = connections.at(-1)!;
    stable.readyState = FakeSocket.OPEN;
    stable.onopen?.();
    clock += 60_000;
    stable.onclose?.({ code: 1006 });
    expect(scheduled[0]?.ms).toBe(1000);
  });

  it("generates the extension mutation queue from the shared mutation contract", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    expect(serviceWorker).toContain(
      `const MUTATING_OPERATIONS = new Set(${JSON.stringify(PERSONAL_BROWSER_MUTATING_OPERATIONS)});`,
    );
  });

  it.each(["keyDown", "keyUp"])("bounds lost %s acknowledgement without dispatching subsequent keys", async (lost) => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const pending = deferred<unknown>();
    const started = deferred<void>();
    const events: string[] = [];
    const held = new Map([["7", { arm: () => undefined }]]);
    const fences = new Map();
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      __mcpV3PersonalTaskDebuggers: held, __mcpV3PersonalPendingInput: fences,
      releasePersonalTaskDebugger: async () => { events.push("retire"); held.clear(); return true; },
      chrome: {
        tabs: { get: async () => ({ url: "https://example.com/" }) },
        debugger: { sendCommand: async (_: unknown, _method: string, params: { type: string; key: string }) => {
          events.push(params.type + ":" + params.key);
          if (params.type === lost) { started.resolve(); return pending.promise; }
          return {};
        } },
      },
    });
    for (const name of ["parseChromeKey", "press"]) vm.runInContext(extractFunction(serviceWorker, name), context);
    const press = vm.runInContext("press", context) as (input: unknown, signal: AbortSignal) => Promise<unknown>;
    const controller = new AbortController();
    const result = press({ tabId: "personal:7", key: "a b", guard: { url: "https://example.com/" } },
      controller.signal).catch((error: { code: string }) => error.code);
    await started.promise;
    controller.abort("deadline");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(Promise.race([result, new Promise(resolve => { timer = setTimeout(() => resolve("stuck"), 300); })]))
        .resolves.toBe("EXECUTION_OUTCOME_UNKNOWN");
      expect(events).toEqual(lost === "keyDown" ? ["keyDown:a", "retire"] : ["keyDown:a", "keyUp:a", "retire"]);
      expect(fences.size).toBe(0);
    } finally {
      if (timer) clearTimeout(timer);
      pending.resolve({});
      await result;
    }
  });

  it.each([false, true])("dispatches guarded native click, fill and keyboard (local HTML: %s)", async local => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const url = local ? "file:///C:/preview.html" : "https://example.com/";
    const grant = { url, documentId: "doc-local" };
    const metadata = local ? { ownership: "user", mcpGroupId: 10, localHtmlGrant: grant } : {};
    const commands: Array<{ method: string; params: Record<string, unknown> }> = [];
    let attachCount = 0;
    let detachCount = 0;
    let targetChangedOnHover = false;
    const context = vm.createContext({
      Number, String, RegExp, Object, Array, setTimeout, clearTimeout,
      delay: async () => undefined,
      chromeTabIdFrom: () => 7,
      probeGuardedElement: () => ({ x: 30, y: 40 }),
      revalidatePersonalClickAfterAttach: async (_tab: unknown, _target: unknown,
        _input: unknown, point: unknown) => point,
      requireOwnedMetadata: async () => metadata,
      readOwnedTabs: async () => ({ "7": metadata }),
      URL,
      __mcpV3LocalHtmlScopes: new Map(local ? [["7", { grant, count: 1 }]] : []),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ id: 7, url, groupId: 10 }) },
        extension: { isAllowedFileSchemeAccess: async () => local },
        permissions: { contains: async () => local },
        webNavigation: { getFrame: async () => ({ url, documentId: grant.documentId, documentLifecycle: "active" }) },
        scripting: { executeScript: async (input: { func: { name: string }; target: { documentIds?: string[] } }) => {
          if (local) expect(input.target.documentIds).toEqual([grant.documentId]);
          return [{ documentId: grant.documentId, result:
          input.func.name === "observePersonalEditableMutation"
            ? { ready: true, changed: true } : targetChangedOnHover && commands.at(-1)?.params.type === "mouseMoved"
              ? { error: "target_changed" } : { x: 30, y: 40 } }];
        } },
        debugger: {
          attach: async () => { attachCount += 1; },
          detach: async () => { detachCount += 1; },
          sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
            commands.push({ method, params });
          },
        },
      },
    });
    for (const fn of ["localHtmlUrl", "readLocalHtmlGrant", "assertLocalHtmlGrant", "parseChromeKey", "observePersonalEditableMutation", "click", "fill", "press"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    const guardedClick = vm.runInContext("click", context) as (arg: unknown) => Promise<unknown>;
    const guardedFill = vm.runInContext("fill", context) as (arg: unknown) => Promise<unknown>;
    const guardedPress = vm.runInContext("press", context) as (arg: unknown) => Promise<unknown>;
    await expect(guardedClick({ tabId: "personal:7", ref: "target", guard: { url, ref: "target" } })).resolves.toMatchObject({ completed: true, unverified: true });
    await expect(guardedFill({ tabId: "personal:7", ref: "target", value: "secret", guard: { url, ref: "target" } })).resolves.toMatchObject({ completed: true, unverified: true });
    await guardedPress({ tabId: "personal:7", key: "Ctrl+A", guard: { url } });
    expect(commands.map((entry) => entry.method)).toEqual([
      "Input.dispatchMouseEvent", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent",
      "Input.dispatchKeyEvent", "Input.dispatchKeyEvent", "Input.dispatchKeyEvent", "Input.dispatchKeyEvent",
      "Input.insertText", "Input.dispatchKeyEvent", "Input.dispatchKeyEvent",
    ]);
    expect(commands[1]).toMatchObject({ params: { type: "mousePressed", button: "left", x: 30, y: 40 } });
    expect(commands[7]).toMatchObject({ params: { text: "secret" } });
    expect(commands[8]).toMatchObject({ params: { key: "a", modifiers: 2 } });
    expect(attachCount).toBe(3);
    expect(detachCount).toBe(3);
    await expect(guardedClick({ tabId: "personal:7", ref: "target" })).rejects.toMatchObject({
      code: "BROWSER_CONFIRMATION_INVALID",
    });
    expect(attachCount).toBe(3);
    targetChangedOnHover = true;
    const countBeforeHover = commands.length;
    await expect(guardedClick({ tabId: "personal:7", ref: "target", guard: { url, ref: "target" } })).rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    expect(commands.slice(countBeforeHover).map((event) => event.params.type)).toEqual(["mouseMoved"]);
    targetChangedOnHover = false;
    const parseChromeKey = vm.runInContext("parseChromeKey", context) as (key: string) => unknown;
    expect(parseChromeKey("Shift+End")).toEqual({ key: "End", code: "End", keyCode: 35, modifiers: 8 });
    expect(parseChromeKey("pagedown")).toMatchObject({ key: "PageDown", keyCode: 34 });

    // Exercise the generated worker, not only parseChromeKey: template literal
    // escaping must preserve whitespace splitting for keys containing "s".
    await guardedPress({ tabId: "personal:7", key: "Backspace Delete",
      guard: { url } });
    expect(commands.slice(-4)).toEqual([
      { method: "Input.dispatchKeyEvent", params: expect.objectContaining({
        type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8,
      }) },
      { method: "Input.dispatchKeyEvent", params: expect.objectContaining({
        type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8,
      }) },
      { method: "Input.dispatchKeyEvent", params: expect.objectContaining({
        type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46,
      }) },
      { method: "Input.dispatchKeyEvent", params: expect.objectContaining({
        type: "keyUp", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46,
      }) },
    ]);
  });

  it("verifies a committed URL across document replacement without renderer injection", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    let reads = 0;
    let injections = 0;
    const context = vm.createContext({
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined, setTimeout, clearTimeout,
      delay: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      waitProbe: () => false,
      chrome: {
        tabs: { get: async () => ++reads === 1
          ? { url: "https://example.test/old", pendingUrl: "https://example.test/new" }
          : { url: "https://example.test/new" } },
        scripting: { executeScript: async () => { injections++; throw new Error("document replaced"); } },
      },
    });
    for (const name of ["readPersonalWaitState", "wait"]) {
      if (serviceWorker.includes("function " + name + "(")) vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    const wait = vm.runInContext("wait", context) as (input: unknown) => Promise<unknown>;
    await expect(wait({ tabId: "personal:7", url: "https://example.test/new", timeoutMs: 500 }))
      .resolves.toMatchObject({ completed: true });
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(injections).toBe(0);
  });

  it("bounds a stalled read-only postcondition observation outside the renderer", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const context = vm.createContext({
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined, setTimeout, clearTimeout,
      delay: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      waitProbe: () => false,
      chrome: { scripting: { executeScript: () => new Promise(() => undefined) } },
    });
    for (const name of ["readPersonalWaitState", "wait"]) {
      if (serviceWorker.includes("function " + name + "(")) vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    const wait = vm.runInContext("wait", context) as (input: unknown) => Promise<unknown>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        wait({ tabId: "personal:7", text: "Saved", timeoutMs: 30 })
          .then(() => "verified", (error: { code?: string }) => error.code),
        new Promise(resolve => { timer = setTimeout(() => resolve("stuck"), 300); }),
      ]);
      expect(outcome).toBe("STATE_NOT_REACHED");
    } finally { clearTimeout(timer); }
  });

  it("acquires a native editable focus when programmatic focus fails, without typing into another field", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const events: string[] = [];
    let focused = false;
    let moved = false;
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined, delay: async () => undefined,
      probeGuardedElement: () => ({ x: 40, y: 30 }),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        scripting: { executeScript: async ({ func, args }: { func: { name: string }; args: unknown[] }) => [{
          documentId: "doc-1", result: func.name === "observePersonalEditableMutation"
            ? { ready: focused, matches: focused } : moved && events.at(-1) === "mouseMoved"
              ? { error: "target_changed" } : { x: 40, y: 30 },
        }] },
        debugger: {
          attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, method: string, params: { type?: string }) => {
            events.push(params.type ?? method);
            if (params.type === "mouseReleased") focused = true;
          },
        },
      },
    });
    for (const name of ["observePersonalEditableMutation", "fill"]) vm.runInContext(extractFunction(serviceWorker, name), context);
    const fill = vm.runInContext("fill", context) as (input: unknown) => Promise<unknown>;
    const input = { tabId: "personal:7", ref: "target", value: "replacement",
      guard: { ref: "target", url: "https://example.test/", role: "textbox", name: "Field" } };
    await expect(fill(input)).resolves.toMatchObject({ completed: true });
    expect(events.slice(0, 3)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    expect(events.filter(event => event === "Input.insertText")).toHaveLength(1);
    events.length = 0; focused = false; moved = true;
    await expect(fill(input)).rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    expect(events).toEqual(["mouseMoved"]);
  });

  it("confirms only an expected transition and never redispatches after verification fails", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const events: string[] = [];
    let alreadyReached = false;
    let failWait = false;
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      probeGuardedElement: () => ({ x: 30, y: 40 }),
      waitProbe: () => alreadyReached,
      wait: async () => { if (failWait) throw new Error("not reached"); },
      revalidatePersonalClickAfterAttach: async (_tab: unknown, _target: unknown,
        _input: unknown, point: unknown) => point,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ url: "https://example.com/" }) },
        scripting: { executeScript: async ({ func }: { func: { name: string } }) =>
          [{ result: func.name === "waitProbe" ? alreadyReached : { x: 30, y: 40 } }] },
        debugger: {
          attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, _method: string, params: { type: string }) =>
            { events.push(params.type); },
        },
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "readPersonalWaitState"), context);
    vm.runInContext(extractFunction(serviceWorker, "click"), context);
    const click = vm.runInContext("click", context) as (input: unknown) => Promise<unknown>;
    const input = { tabId: "personal:7", ref: "target", guard: { ref: "target", url: "https://example.com/" },
      expect: { text: "Saved", timeoutMs: 500 } };
    await expect(click(input)).resolves.toMatchObject({ completed: true, unverified: false });
    expect(events).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    events.length = 0;
    failWait = true;
    await expect(click(input)).resolves.toMatchObject({ completed: true, unverified: true });
    expect(events).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    events.length = 0;
    alreadyReached = true;
    await expect(click(input)).rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
    expect(events).not.toContain("mousePressed");
  });

  it("keeps the same guarded editor ref when only its editable content changes", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const editor = fakeElement({
      tagName: "DIV", text: "previous formula",
      attributes: { contenteditable: "true" },
    });
    Object.assign(editor, {
      isConnected: true, isContentEditable: true, parentElement: null,
      getRootNode: () => ({}),
      contains: () => false,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }),
    });
    const dom = createDom([editor]);
    Object.assign(dom.context, { innerWidth: 800, innerHeight: 600 });
    const page = vm.runInContext("document", dom.context) as { elementFromPoint: () => unknown };
    page.elementFromPoint = () => editor;
    const snapshot = vm.runInContext(`(${extractFunction(serviceWorker, "snapshotPage")})`, dom.context) as (generation: string) => { refs: Array<{ ref: string; role: string; name: string }> };
    const probe = vm.runInContext(`(${extractFunction(serviceWorker, "probeGuardedElement")})`, dom.context) as (ref: string, guard: unknown, focus: boolean) => { x?: number; y?: number; error?: string };
    const ref = snapshot("editor-regression").refs[0]!;
    expect(ref).toMatchObject({ role: "textbox", name: "" });
    editor.innerText = "new formula";
    editor.textContent = "new formula";
    expect(probe(ref.ref, { ...ref, url: "https://example.test/" }, false))
      .toMatchObject({ x: 50, y: 50 });
    expect(probe(ref.ref, { ...ref, name: "different control", url: "https://example.test/" }, false))
      .toMatchObject({ error: "target_changed" });
    Object.assign(dom.context, { innerWidth: 0, innerHeight: 0 });
    expect(probe(ref.ref, { ...ref, url: "https://example.test/" }, false))
      .toMatchObject({ error: "viewport_not_ready" });
  });

  it("does not hide changing action names on contenteditable buttons", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const button = fakeElement({
      tagName: "DIV", text: "Delete record",
      attributes: { role: "button", contenteditable: "true" },
    });
    Object.assign(button, {
      isConnected: true, isContentEditable: true, parentElement: null,
      getRootNode: () => ({}), contains: () => false,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }),
    });
    const dom = createDom([button]);
    Object.assign(dom.context, { innerWidth: 800, innerHeight: 600 });
    const page = vm.runInContext("document", dom.context) as { elementFromPoint: () => unknown };
    page.elementFromPoint = () => button;
    const snapshot = vm.runInContext(`(${extractFunction(serviceWorker, "snapshotPage")})`, dom.context) as
      (generation: string) => { refs: Array<{ ref: string; role: string; name: string }> };
    const probe = vm.runInContext(`(${extractFunction(serviceWorker, "probeGuardedElement")})`, dom.context) as
      (ref: string, guard: unknown, focus: boolean) => { error?: string };
    const ref = snapshot("action-name-regression").refs[0]!;
    expect(ref).toMatchObject({ role: "button", name: "Delete record" });
    button.innerText = "Pay now";
    button.textContent = "Pay now";
    expect(probe(ref.ref, { ...ref, url: "https://example.test/" }, false))
      .toMatchObject({ error: "target_changed" });
  });

  it("preserves link and checkbox roles when pointer styles also mark generic leaves", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const link = fakeElement({ tagName: "A", text: "Sair do plano", attributes: { href: "/next" } });
    const checkbox = fakeElement({ tagName: "INPUT", attributes: {
      type: "checkbox", "aria-label": "Ativar Butler",
    } });
    const pointer = fakeElement({ tagName: "SPAN", text: "json(token)" });
    const elements = [link, checkbox, pointer];
    for (const element of elements) Object.assign(element, {
      isConnected: true, childElementCount: 0, parentElement: null,
      getRootNode: () => ({}), contains: () => false,
      getBoundingClientRect: () => ({
        left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100,
      }),
    });
    const dom = createDom(elements);
    Object.assign(dom.context, {
      innerWidth: 800, innerHeight: 600,
      getComputedStyle: () => ({ display: "block", visibility: "visible", cursor: "pointer" }),
    });
    const document = vm.runInContext("document", dom.context) as { elementFromPoint: () => unknown };
    const snapshot = vm.runInContext(`(${extractFunction(serviceWorker, "snapshotPage")})`, dom.context) as
      (generation: string) => { refs: Array<{ ref: string; role: string; name: string }> };
    const probe = vm.runInContext(`(${extractFunction(serviceWorker, "probeGuardedElement")})`, dom.context) as
      (ref: string, guard: unknown, focus: boolean) => { x?: number; y?: number; error?: string };
    const refs = snapshot("native-role-regression").refs;
    expect(refs.map(({ role, name }) => ({ role, name }))).toEqual([
      { role: "link", name: "Sair do plano" },
      { role: "checkbox", name: "Ativar Butler" },
      { role: "button", name: "json(token)" },
    ]);
    for (const [index, element] of elements.entries()) {
      document.elementFromPoint = () => element;
      expect(probe(refs[index]!.ref, { ...refs[index], url: "https://example.test/" }, false))
        .toMatchObject({ x: 50, y: 50 });
    }
  });

  it("allows a checkbox's exact associated label but rejects unrelated overlays", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const checkbox = fakeElement({
      tagName: "INPUT", attributes: { type: "checkbox", "aria-label": "Disable experimental rule" },
    });
    const label = { tagName: "LABEL", innerText: "Disable experimental rule", control: checkbox, contains: () => false };
    checkbox.labels = [label];
    Object.assign(checkbox, {
      isConnected: true, parentElement: null, getRootNode: () => ({}),
      contains: () => false,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }),
    });
    const dom = createDom([checkbox]);
    Object.assign(dom.context, { innerWidth: 800, innerHeight: 600 });
    const page = vm.runInContext("document", dom.context) as { elementFromPoint: () => unknown };
    page.elementFromPoint = () => label;
    const snapshot = vm.runInContext(`(${extractFunction(serviceWorker, "snapshotPage")})`, dom.context) as (generation: string) => { refs: Array<{ ref: string; role: string; name: string }> };
    const probe = vm.runInContext(`(${extractFunction(serviceWorker, "probeGuardedElement")})`, dom.context) as (ref: string, guard: unknown, focus: boolean) => { x?: number; y?: number; error?: string };
    const ref = snapshot("checkbox-regression").refs[0]!;
    const guard = { ...ref, url: "https://example.test/" };
    expect(probe(ref.ref, guard, false)).toMatchObject({ x: 50, y: 50 });
    page.elementFromPoint = () => ({ tagName: "BUTTON", closest: () => null });
    expect(probe(ref.ref, guard, false)).toMatchObject({ error: "obscured" });
    const nestedLink = { tagName: "A", closest: () => nestedLink };
    label.contains = () => true;
    page.elementFromPoint = () => nestedLink;
    expect(probe(ref.ref, guard, false)).toMatchObject({ error: "obscured" });
  });

  it("returns a snapshot without a semantic point target for safe pixel confirmation", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const context = vm.createContext({
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      crypto: { randomUUID: () => "11111111-1111-4111-8111-111111111111" },
      axTargetsByTab: new Map(),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: { scripting: { executeScript: async ({ func }: { func: { name: string } }) =>
        [{ result: func.name === "snapshotPage"
          ? { url: "https://example.test/", pageInstanceId: "page1", content: "Canvas", refs: [] }
          : null }] } },
    });
    vm.runInContext("function snapshotPage(){} function inspectPointInDocument(){}", context);
    vm.runInContext(extractFunction(serviceWorker, "snapshot"), context);
    const run = vm.runInContext("snapshot", context) as (input: unknown) => Promise<unknown>;
    await expect(run({ tabId: "personal:7", point: { x: 10, y: 10 } }))
      .resolves.toMatchObject({ tabId: "personal:7", refs: [] });
  });

  it("settles personal DOM before each automatic compact action snapshot", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const order: string[] = [];
    const context = vm.createContext({
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      settlePersonalDom: async () => { order.push("settle"); },
      crypto: { randomUUID: () => "11111111-1111-4111-8111-111111111111" },
      axTargetsByTab: new Map(),
      chrome: { scripting: { executeScript: async () => {
        order.push("snapshot");
        return [{ result: { url: "https://example.test/", pageInstanceId: "page1",
          content: '- button "Opened dialog" [ref=p-7]',
          refs: [{ ref: "p-7", role: "button", name: "Opened dialog" }] } }];
      } } },
    });
    vm.runInContext("function snapshotPage(){}", context);
    vm.runInContext(extractFunction(serviceWorker, "snapshot"), context);
    const snapshot = vm.runInContext("snapshot", context) as (input: unknown) => Promise<unknown>;
    await expect(snapshot({ tabId: "personal:7", compact: true })).resolves.toMatchObject({
      content: expect.stringContaining("Opened dialog"), refs: [{ ref: "p-7" }],
    });
    expect(order).toEqual(["settle", "snapshot"]);
    order.length = 0;
    await snapshot({ tabId: "personal:7" });
    expect(order).toEqual(["snapshot"]);
  });

  it("retains authoritative refs in compact snapshots without unrelated page text", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const dom = createDom([fakeElement({ tagName: "BUTTON", text: "Open" })]);
    const snapshot = vm.runInContext(`(${extractFunction(serviceWorker, "snapshotPage")})`, dom.context) as
      (generation: string, compact?: boolean) => { content: string; refs: unknown[] };
    expect(snapshot("full").content).toContain("Login page");
    const concise = snapshot("compact", true);
    expect(concise.content).not.toContain("Login page");
    expect(concise.content).toContain("button");
    expect(concise.refs).toHaveLength(1);
  });

  it("puts an expanded panel ahead of page chrome and limits full page text", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const ordinary = fakeElement({ tagName: "BUTTON", text: "Global menu" });
    const expanded = fakeElement({ tagName: "BUTTON", text: "Panel action", attributes: { "aria-expanded": "true" } });
    const withoutRole = fakeElement({ tagName: "DIV", text: "json(...)", attributes: { tabindex: "0" } });
    const dom = createDom([ordinary, expanded, withoutRole]);
    const capture = vm.runInContext(`(${extractFunction(serviceWorker, "snapshotPage")})`, dom.context) as
      (generation: string, compact?: boolean) => { content: string; truncated?: boolean;
        refs: Array<{ role: string; name: string }> };
    const compact = capture("priority", true);
    expect(compact.content.indexOf("Panel action")).toBeLessThan(compact.content.indexOf("Global menu"));
    expect(compact.refs).toContainEqual(expect.objectContaining({ name: "json(...)", role: "button" }));
    const document = vm.runInContext("document", dom.context) as { body: { innerText: string } };
    document.body.innerText = "X".repeat(30000);
    const full = capture("priority");
    expect(full.truncated).toBe(true);
    expect(full.content).toContain("X".repeat(20000));
    expect(full.content).not.toContain("X".repeat(20001));
  });

  it("observes a relevant DOM condition without waiting for the entire page to be quiet", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const document = { body: { innerText: "Loading" }, readyState: "complete" };
    let callback: (() => void) | undefined;
    let disconnected = false;
    const context = vm.createContext({
      document, setTimeout, clearTimeout, setInterval, clearInterval,
      MutationObserver: class {
        constructor(check: () => void) { callback = check; }
        observe() {}
        disconnect() { disconnected = true; }
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "waitProbe"), context);
    const probe = vm.runInContext("waitProbe", context) as
      (...args: unknown[]) => boolean | Promise<boolean>;
    const pending = probe("Saved", null, null, null, 250);
    document.body.innerText = "Saved";
    callback?.();
    await expect(pending).resolves.toBe(true);
    expect(disconnected).toBe(true);
    document.readyState = "loading";
    expect(probe(null, null, null, "Deleting")).toBeNull();
  });

  it("resolves editor pixels to an empty-name textbox rather than a generic submit control", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const dom = createDom([]);
    const editor = fakeElement({ tagName: "DIV", text: "expression", attributes: { role: "textbox" } });
    Object.assign(editor, { isConnected: true, matches: () => true, closest: () => null });
    const token = fakeElement({ tagName: "SPAN", text: "json(...)" });
    Object.assign(token, { closest: (selector: string) => selector.includes('[role="textbox"]') ? editor : null, parentElement: null });
    const document = vm.runInContext("document", dom.context) as { elementFromPoint: () => unknown };
    document.elementFromPoint = () => token;
    Object.assign(dom.context, { innerWidth: 800, innerHeight: 600,
      __mcpV3OwnedRefElements: new Map(), __mcpV3OwnedRefMetadata: new Map(),
      __mcpV3PageInstanceId: "test",
    });
    const point = vm.runInContext(`(${extractFunction(serviceWorker, "inspectPointInDocument")})`, dom.context) as
      (x: number, y: number) => { ref: string; role: string; name: string } | null;
    expect(point(25, 25)).toMatchObject({ ref: expect.stringMatching(/^p-editor-/u), role: "textbox", name: "" });
  });

  it("resolves Monaco visual layers to a guarded editor without accepting buttons or overlays", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const textarea = fakeElement({ tagName: "TEXTAREA",
      attributes: { "aria-label": "Editor content;Press Alt+F1 for Accessibility Options." } });
    const editor = fakeElement({ tagName: "DIV" });
    const visual = fakeElement({ tagName: "SPAN", text: "json(...)" });
    let rect = { left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30 };
    Object.assign(editor, {
      isConnected: true, matches: (selector: string) => selector.includes(".monaco-editor"),
      querySelector: () => textarea,
      contains: (element: unknown) => element === visual || element === textarea || element === button,
      getBoundingClientRect: () => rect,
    });
    Object.assign(textarea, {
      isConnected: true, parentElement: editor, getRootNode: () => ({}),
      closest: (selector: string) => selector.includes(".monaco-editor") ? editor : null,
      contains: () => false,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 1, bottom: 1, width: 1, height: 1 }),
    });
    Object.assign(visual, {
      isConnected: true, parentElement: editor,
      closest: (selector: string) => selector.includes(".monaco-editor") ? editor : null,
    });
    const button = fakeElement({ tagName: "BUTTON", text: "Submit" });
    Object.assign(button, {
      parentElement: editor,
      closest: (selector: string) => selector.includes("button") ? button :
        selector.includes(".monaco-editor") ? editor : null,
    });
    const dom = createDom([textarea]);
    Object.assign(dom.context, { innerWidth: 800, innerHeight: 600,
      __mcpV3OwnedRefElements: new Map(), __mcpV3OwnedRefMetadata: new Map(),
      __mcpV3PageInstanceId: "monaco",
    });
    const document = vm.runInContext("document", dom.context) as { elementFromPoint: () => unknown };
    document.elementFromPoint = () => visual;
    const snapshot = vm.runInContext(`(${extractFunction(serviceWorker, "snapshotPage")})`, dom.context) as
      (generation: string) => { refs: Array<{ ref: string; role: string; name: string }> };
    const probe = vm.runInContext(`(${extractFunction(serviceWorker, "probeGuardedElement")})`, dom.context) as
      (ref: string, guard: unknown, focus: boolean, x?: number, y?: number) => { x?: number; y?: number; error?: string };
    const inspect = vm.runInContext(`(${extractFunction(serviceWorker, "inspectPointInDocument")})`, dom.context) as
      (x: number, y: number) => { ref: string; role: string; name: string } | null;
    const ref = snapshot("monaco-visual-layer").refs.find((item) => item.name.startsWith("Editor content"))!;
    expect(ref.role).toBe("textbox");
    expect(probe(ref.ref, { ...ref, url: "https://example.test/" }, false))
      .toMatchObject({ x: 50, y: 15 });
    rect = { left: 700, top: 0, right: 1100, bottom: 30, width: 400, height: 30 };
    expect(probe(ref.ref, { ...ref, url: "https://example.test/" }, false))
      .toMatchObject({ x: 750, y: 15 });
    expect(probe(ref.ref, { ...ref, url: "https://example.test/" }, false, 900, 15))
      .toMatchObject({ error: "point_outside_target" });
    rect = { left: 810, top: 0, right: 910, bottom: 30, width: 100, height: 30 };
    expect(probe(ref.ref, { ...ref, url: "https://example.test/" }, false))
      .toMatchObject({ error: "point_outside_target" });
    rect = { left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30 };
    const point = inspect(50, 15);
    expect(point).toMatchObject({ ref: expect.stringMatching(/^p-editor-/u), role: "textbox", name: "" });
    expect(probe(point!.ref, { ...point, url: "https://example.test/" }, false, 50, 15))
      .toMatchObject({ x: 50, y: 15 });
    document.elementFromPoint = () => button;
    expect(probe(ref.ref, { ...ref, url: "https://example.test/" }, false))
      .toMatchObject({ error: "obscured" });
    expect(inspect(50, 15)).toBeNull();
    document.elementFromPoint = (x?: number) => x === 50 ? button : visual;
    expect(probe(ref.ref, { ...ref, url: "https://example.test/" }, false)).toMatchObject({ x: 25, y: 15 });
    expect(probe(ref.ref, { ...ref, url: "https://example.test/" }, false, 50, 15)).toMatchObject({ error: "obscured" });
    document.elementFromPoint = () => ({ tagName: "DIV", parentElement: null, closest: () => null });
    expect(probe(ref.ref, { ...ref, url: "https://example.test/" }, false))
      .toMatchObject({ error: "obscured" });
    expect(inspect(50, 15)).toBeNull();
  });

  it("waits for DOM quiescence before a requested final sequence snapshot", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const order: string[] = [];
    const context = vm.createContext({
      performance: { now: () => 0 },
      throwIfAborted: () => undefined,
      click: async () => { order.push("click"); return { completed: true }; },
      settlePersonalDom: async () => { order.push("settle"); },
      snapshot: async () => { order.push("snapshot"); return { content: "", refs: [] }; },
    });
    vm.runInContext(extractFunction(serviceWorker, "sequence"), context);
    const sequence = vm.runInContext("sequence", context) as (input: unknown) => Promise<unknown>;
    await sequence({ tabId: "personal:7", steps: [
      { action: "click", ref: "p-7", guard: { ref: "p-7" } },
    ], finalSnapshot: true });
    expect(order).toEqual(["click", "settle", "snapshot"]);
  });

  it("hit-tests viewport coordinates against authoritative isolated-world refs", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const button = {
      tagName: "BUTTON", isConnected: true, innerText: "Help", textContent: "Help",
      parentElement: null, getRootNode: () => ({}), labels: [],
      getAttribute: (_key: string) => null,
      scrollIntoView: () => undefined,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }),
      contains: (_other: unknown) => false,
    };
    const context = vm.createContext({
      button, innerWidth: 800, innerHeight: 600,
      location: { href: "https://example.test/" },
      document: { elementFromPoint: () => button },
    });
    vm.runInContext(`globalThis.__mcpV3OwnedRefElements = new Map([["p-7",button]]);
      globalThis.__mcpV3OwnedRefMetadata = new Map([["p-7",{ref:"p-7",role:"button",name:"Help"}]]);`, context);
    for (const name of ["inspectPointInDocument", "probeGuardedElement"]) {
      vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    const inspect = vm.runInContext("inspectPointInDocument", context) as (x: number, y: number) => unknown;
    expect(inspect(21, 40)).toEqual({ ref: "p-7", role: "button", name: "Help" });
    expect(inspect(900, 40)).toBeNull();
    const probe = vm.runInContext("probeGuardedElement", context) as
      (ref: string, guard: unknown, focus: boolean, x: number, y: number) => { x?: number; y?: number; error?: string };
    const guard = { ref: "p-7", role: "button", name: "Help", url: "https://example.test/" };
    expect(probe("p-7", guard, false, 21, 40)).toMatchObject({ x: 21, y: 40 });
    expect(probe("p-7", guard, false, 150, 40)).toMatchObject({ error: "point_outside_target" });
    const originalRect = button.getBoundingClientRect;
    button.getBoundingClientRect = () => ({ left: 750, top: 0, right: 1050, bottom: 100, width: 300, height: 100 });
    expect(probe("p-7", guard, false, undefined as unknown as number, undefined as unknown as number))
      .toMatchObject({ x: 775, y: 50 });
    expect(probe("p-7", guard, false, 900, 40)).toMatchObject({ error: "point_outside_target" });
    button.getBoundingClientRect = originalRect;
    expect(probe("p-7", { ...guard, name: "Wrong" }, false, 21, 40))
      .toMatchObject({ error: "target_changed" });
    vm.runInContext('location.href = "https://example.test/#section"', context);
    expect(probe("p-7", guard, false, 21, 40)).toMatchObject({ x: 21, y: 40 });
    vm.runInContext('location.href = "https://example.test/other#section"', context);
    expect(probe("p-7", guard, false, 21, 40)).toMatchObject({ error: "stale_page" });
    vm.runInContext('location.href = "https://example.test/"', context);
    button.tagName = "CANVAS";
    vm.runInContext('globalThis.__mcpV3OwnedRefMetadata.set("p-7", {ref:"p-7",role:"canvas",name:"Help"})', context);
    expect(inspect(21, 40)).toEqual({ ref: "p-7", role: "canvas", name: "Help" });
    expect(probe("p-7", { ...guard, role: "canvas" }, false, 21, 40))
      .toMatchObject({ x: 21, y: 40 });
  });

  it.each([
    ["intercept", false], ["mousePressed", false], ["drop", false],
    ["mouseReleased", false], ["disable", false], ["drop", true],
  ] as const)("bounds a lost drag %s acknowledgement (shared=%s) without replay or a compensating drop", async (lost, shared) => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const pending = deferred<unknown>();
    const started = deferred<void>();
    const events: string[] = [];
    const held = new Map([["7", { arm: () => undefined }]]);
    const fences = new Map();
    const viewport = { borrowers: 0 };
    const listeners = new Set<(source: { tabId: number }, method: string, params: unknown) => void>();
    const data = { items: [{ mimeType: "text/plain", data: "card" }], dragOperationsMask: -1 };
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      probeGuardedElement: () => undefined,
      throwIfAborted: () => undefined, delay: async () => undefined,
      settlePersonalViewport: async () => undefined, takeFreshPersonalDebugger: () => false,
      cancellationError: () => Object.assign(new Error("cancelled"), { code: "EXECUTION_OUTCOME_UNKNOWN" }),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      __mcpV3PersonalTaskDebuggers: held, __mcpV3PersonalPendingInput: fences,
      __mcpV3PersonalViewportSessions: new Map(shared ? [["7", viewport]] : []),
      releasePersonalTaskDebugger: async () => { events.push("retire"); held.clear(); return true; },
      chrome: {
        scripting: { executeScript: async ({ args }: { args: unknown[] }) => [{
          result: { x: args[0] === "source" ? 20 : 80, y: 40 },
        }] },
        debugger: {
          onEvent: { addListener: (fn: typeof listeners extends Set<infer T> ? T : never) => listeners.add(fn),
            removeListener: (fn: typeof listeners extends Set<infer T> ? T : never) => listeners.delete(fn) },
          sendCommand: async (_: unknown, method: string, params: { type?: string; enabled?: boolean; buttons?: number }) => {
            const event = method === "Input.setInterceptDrags" ? params.enabled ? "intercept" : "disable" : params.type ?? method;
            events.push(event);
            if (event === lost) { started.resolve(); return pending.promise; }
            if (params.type === "mouseMoved" && params.buttons === 1) {
              for (const listener of listeners) listener({ tabId: 7 }, "Input.dragIntercepted", { data });
            }
            return {};
          },
        },
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "drag"), context);
    const drag = vm.runInContext("drag", context) as (input: unknown, signal: AbortSignal) => Promise<unknown>;
    const controller = new AbortController();
    const input = { tabId: "personal:7", from: { ref: "source" }, to: { ref: "destination" }, steps: 3,
      fromGuard: { ref: "source", url: "https://example.com/" },
      toGuard: { ref: "destination", url: "https://example.com/" } };
    const result = drag(input, controller.signal).catch((error: { code: string }) => error.code);
    await expect(Promise.race([started.promise.then(() => "dispatched"), result])).resolves.toBe("dispatched");
    controller.abort("deadline");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(Promise.race([result, new Promise(resolve => { timer = setTimeout(() => resolve("stuck"), 500); })]))
        .resolves.toBe("EXECUTION_OUTCOME_UNKNOWN");
      const expected = ["intercept", "mouseMoved", "mousePressed", "mouseMoved", "dragEnter", "dragOver", "drop", "mouseReleased", "disable"];
      expect(events).toEqual([...expected.slice(0, expected.indexOf(lost) + 1), ...(shared ? [] : ["retire"])]);
      expect(listeners.size).toBe(0);
      if (shared) {
        expect(viewport.borrowers).toBe(0);
        expect(fences.has("7")).toBe(true);
        pending.resolve({});
        await pending.promise;
        // A late acknowledgement alone cannot clear a partial drag.
        expect(fences.has("7")).toBe(true);
        fences.get("7").detached();
      }
      expect(fences.size).toBe(0);
    } finally {
      if (timer) clearTimeout(timer);
      pending.resolve({});
      await result;
    }
  });

  it("drags across canvas pixels with native CDP and refuses unmatched screenshot guards", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const commands: Array<{ method: string; params: Record<string, unknown> }> = [];
    const ctx = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined, delay: async () => undefined,
      settlePersonalViewport: async () => false,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ url: "https://example.com/" }) },
        scripting: { executeScript: async (request: { args: unknown[] }) => [{
          result: { x: request.args[0], y: request.args[1] },
        }] },
        debugger: { attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
            commands.push({ method, params });
          } },
      },
    });
    for (const fn of ["probePersonalPixelTarget", "drag"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), ctx);
    }
    const drag = vm.runInContext("drag", ctx) as (input: unknown) => Promise<unknown>;
    const input = { tabId: "personal:7", from: { x: 40, y: 60 },
      to: { x: 210, y: 160 }, steps: 4,
      fromGuard: { url: "https://example.com/", pixel: true, x: 40, y: 60 },
      toGuard: { url: "https://example.com/", pixel: true, x: 210, y: 160 } };
    await expect(drag(input)).resolves.toMatchObject({ completed: true });
    expect(commands.find(e => e.params.type === "mousePressed")?.params)
      .toMatchObject({ x: 40, y: 60, buttons: 1 });
    expect(commands.find(e => e.params.type === "mouseReleased")?.params)
      .toMatchObject({ x: 210, y: 160, buttons: 0 });
    commands.length = 0;
    await expect(drag({ ...input, fromGuard: { ...input.fromGuard, x: 41 } }))
      .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    expect(commands).toHaveLength(0);
  });

  it("drags with trusted CDP events and refuses an unbound source", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const commands: Array<{ method: string; params: Record<string, unknown> }> = [];
    let aborted = false;
    const ctx = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      probeGuardedElement: () => undefined,
      delay: async () => undefined,
      settlePersonalViewport: async () => false,
      throwIfAborted: () => { if (aborted) throw Object.assign(new Error("abort"), { code: "OPERATION_CANCELLED" }); },
      chrome: {
        scripting: { executeScript: async (request: { args: unknown[] }) => [{
          result: { x: request.args[0] === "source" ? 20 : 80, y: 40 },
        }] },
        debugger: {
          attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
            commands.push({ method, params });
          },
        },
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "drag"), ctx);
    const drag = vm.runInContext("drag", ctx) as (input: unknown) => Promise<unknown>;
    const input = {
      tabId: "personal:7", from: { ref: "source" }, to: { ref: "destination" }, steps: 3,
      fromGuard: { ref: "source", url: "https://example.com/", role: "link", name: "Source" },
      toGuard: { ref: "destination", url: "https://example.com/", role: "link", name: "Destination" },
    };
    await drag(input);
    expect(commands.filter((event) => event.method === "Input.dispatchMouseEvent")
      .map((event) => event.params.type)).toEqual([
        "mouseMoved", "mousePressed", "mouseMoved", "mouseMoved", "mouseMoved", "mouseReleased",
      ]);
    expect(commands.find((event) => event.params.type === "mouseReleased")?.params).toMatchObject({ x: 80, y: 40 });
    commands.length = 0;
    await expect(drag({ ...input, fromGuard: undefined })).rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    expect(commands).toHaveLength(0);
  });

  it("intercepts native HTML5 drags and re-resolves endpoints after the debugging infobar resizes the page", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const commands: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const listeners = new Set<(source: { tabId: number }, method: string, params: unknown) => void>();
    let shift = 0;
    let metricsReads = 0;
    const data = { items: [{ mimeType: "text/plain", data: "card" }], dragOperationsMask: -1 };
    const ctx = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      probeGuardedElement: () => undefined,
      throwIfAborted: () => undefined,
      delay: async () => undefined,
      chrome: {
        scripting: { executeScript: async (request: { args: unknown[] }) => [{
          result: { x: request.args[0] === "card" ? 60 : 120, y: (request.args[0] === "card" ? 30 : 230) - shift },
        }] },
        debugger: {
          attach: async () => undefined,
          detach: async () => undefined,
          onEvent: {
            addListener: (fn: (source: { tabId: number }, method: string, params: unknown) => void) => { listeners.add(fn); },
            removeListener: (fn: (source: { tabId: number }, method: string, params: unknown) => void) => { listeners.delete(fn); },
          },
          sendCommand: async (_target: unknown, method: string, params?: Record<string, unknown>) => {
            if (method === "Page.getLayoutMetrics") {
              // The infobar appears just after attach and shifts the layout.
              metricsReads += 1;
              if (metricsReads > 1) shift = 20;
              return { cssLayoutViewport: { clientWidth: 1000, clientHeight: metricsReads > 1 ? 660 : 700 } };
            }
            commands.push({ method, ...(params ? { params } : {}) });
            if (method === "Input.dispatchMouseEvent" && params?.type === "mouseMoved" && params.buttons === 1) {
              for (const listener of listeners) listener({ tabId: 7 }, "Input.dragIntercepted", { data });
            }
            return {};
          },
        },
      },
    });
    for (const fn of ["settlePersonalViewport", "drag"]) vm.runInContext(extractFunction(serviceWorker, fn), ctx);
    const drag = vm.runInContext("drag", ctx) as (input: unknown) => Promise<unknown>;
    await expect(drag({
      tabId: "personal:7", from: { ref: "card" }, to: { ref: "column" }, steps: 5,
      fromGuard: { ref: "card", url: "https://example.com/", role: "button", name: "Card" },
      toGuard: { ref: "column", url: "https://example.com/", role: "button", name: "Column" },
    })).resolves.toMatchObject({ completed: true });
    expect(commands.find((command) => command.params?.type === "mousePressed")?.params).toMatchObject({ x: 60, y: 10 });
    const drags = commands.filter((command) => command.method === "Input.dispatchDragEvent");
    expect(drags.map((command) => command.params?.type)).toEqual(["dragEnter", "dragOver", "drop"]);
    expect(drags[2]?.params).toMatchObject({ x: 120, y: 210, data });
    expect(commands.filter((command) => command.params?.type === "mouseMoved" && command.params.buttons === 1)).toHaveLength(1);
    expect(commands.filter((command) => command.method === "Input.setInterceptDrags").map((command) => command.params?.enabled))
      .toEqual([true, false]);
    expect(commands.at(-1)).toMatchObject({ method: "Input.setInterceptDrags", params: { enabled: false } });
    expect(listeners.size).toBe(0);
    expect(metricsReads).toBeGreaterThanOrEqual(4);
  });

  it("operates native form controls with trusted CDP and rejects mismatched values", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    let kind: Record<string, unknown> = { kind: "checkbox", checked: false };
    const commands: Array<{ method: string; params: Record<string, unknown> }> = [];
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      probeGuardedElement: () => undefined,
      inspectGuardedForm: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        scripting: { executeScript: async (request: { func: { name: string } }) => [{
          result: request.func.name === "inspectGuardedForm" ? kind : { x: 45, y: 55 },
        }] },
        debugger: {
          attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
            commands.push({ method, params });
            return {};
          },
        },
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "formInput"), context);
    const update = vm.runInContext("formInput", context) as (input: unknown) => Promise<unknown>;
    const common = { tabId: "personal:7", ref: "target",
      guard: { ref: "target", role: "checkbox", name: "Subscribe", url: "https://example.com/" } };
    await update({ ...common, value: true });
    expect(commands.filter((event) => event.method === "Input.dispatchMouseEvent").map((event) => event.params.type))
      .toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    commands.length = 0;
    kind = { kind: "checkbox", checked: true };
    await update({ ...common, value: true });
    expect(commands).toEqual([]);
    kind = { kind: "text" };
    await expect(update({ ...common, value: true })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    commands.length = 0;
    kind = { kind: "select", multiple: false, options: [
      { index: 0, value: "BR", label: "Brazil", selected: true, disabled: false },
      { index: 1, value: "US", label: "United States", selected: false, disabled: false },
    ] };
    await update({ ...common, value: ["US"] });
    expect(commands.filter((event) => event.method === "Input.dispatchKeyEvent" && event.params.type === "keyDown")
      .map((event) => event.params.key)).toEqual(["Home", "ArrowDown", "Enter"]);
    commands.length = 0;
    kind = { kind: "text" };
    await update({ ...common, value: "Updated" });
    expect(commands).toContainEqual({ method: "Input.insertText", params: { text: "Updated" } });
  });

  it("evaluates confirmed JavaScript via native CDP", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ url: "https://example.com/" }) },
        debugger: { attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
            calls.push({ method, params });
            return { result: { type: "object", value: { title: "Hello" } } };
          },
        },
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "evaluatePage"), context);
    const evaluate = vm.runInContext("evaluatePage", context) as (input: unknown) => Promise<unknown>;
    await expect(evaluate({ tabId: "personal:7", function: "() => 1" }))
      .rejects.toMatchObject({ code: "BROWSER_CAPABILITY_UNSUPPORTED" });
    await expect(evaluate({
      tabId: "personal:7", function: "() => document.title",
      guard: { url: "https://example.com/" },
    })).resolves.toMatchObject({ tabId: "personal:7", value: { title: "Hello" } });
    expect(calls.map((entry) => entry.method)).toEqual(["Runtime.evaluate"]);
    expect(calls[0]?.params).toMatchObject({
      expression: expect.stringContaining('location.href !== "https://example.com/"'), returnByValue: true, awaitPromise: true,
    });
  });

  it("types through Chrome trusted input and submits only under a page guard", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const events: Array<{ method: string; params: unknown }> = [];
    const context = vm.createContext({
      setTimeout: (callback: () => void, ms: number) => ms === 15 ? (callback(), 0) : setTimeout(callback, ms),
      clearTimeout,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      chrome: {
        tabs: { get: async () => ({ url: "https://example.com/" }) },
        debugger: {
          attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, method: string, params: unknown) => {
            events.push({ method, params });
          },
        },
      },
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
    });
    for (const name of ["physicalTypingKey", "imeComposedCharacter", "typeText"]) {
      vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    const typeText = vm.runInContext("typeText", context) as (input: unknown) => Promise<unknown>;
    await expect(typeText({ tabId: "personal:7", text: "hello" }))
      .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    await typeText({ tabId: "personal:7", text: "hello", submit: true, guard: { url: "https://example.com/" } });
    expect(events.map((e) => e.method)).toEqual([
      "Input.insertText", "Input.dispatchKeyEvent", "Input.dispatchKeyEvent",
    ]);
    expect(events[0]?.params).toEqual({ text: "hello" });
    expect(events[1]?.params).toMatchObject({ key: "Enter", type: "keyDown" });
    events.length = 0;
    await typeText({ tabId: "personal:7", text: "Ab7!\t", slowly: true,
      guard: { url: "https://example.com/" } });
    expect(events.map(event => event.method)).toEqual([
      "Input.dispatchKeyEvent", "Input.dispatchKeyEvent",
      "Input.dispatchKeyEvent", "Input.dispatchKeyEvent",
      "Input.dispatchKeyEvent", "Input.dispatchKeyEvent",
      "Input.dispatchKeyEvent", "Input.dispatchKeyEvent", "Input.insertText",
    ]);
    expect(events[0]?.params).toMatchObject({ type: "keyDown", key: "A", code: "KeyA", modifiers: 8, text: "A" });
    expect(events[1]?.params).toMatchObject({ type: "keyUp", key: "A" });
    expect(events[2]?.params).toMatchObject({ type: "keyDown", key: "b", code: "KeyB", modifiers: 0, text: "b" });
    expect(events[6]?.params).toMatchObject({ type: "keyDown", key: "!", code: "Digit1", modifiers: 8, text: "!" });
    expect(events[8]?.params).toEqual({ text: "\t" });
  });

  it("verifies editable input changes without exposing the editor text", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const editor = {
      tagName: "DIV", textContent: "original secret", isConnected: true,
      isContentEditable: true, disabled: false, readOnly: false,
      getAttribute: () => null,
    };
    const context = vm.createContext({
      document: { activeElement: editor },
      __mcpV3OwnedRefElements: new Map([["editor", editor]]),
    });
    vm.runInContext(extractFunction(serviceWorker, "observePersonalEditableMutation"), context);
    const check = vm.runInContext("observePersonalEditableMutation", context) as
      (stage: string, ref: string | null, expected: string | null) => Record<string, unknown>;
    (context as unknown as { document: { activeElement: unknown } }).document.activeElement = {};
    expect(check("before", "editor", "new secret")).toEqual({ ready: false });
    (context as unknown as { document: { activeElement: unknown } }).document.activeElement = editor;
    expect(check("before", "editor", "new secret")).toEqual({ ready: true, alreadyEqual: false });
    expect(check("after", "editor", "new secret")).toEqual({ ready: true, changed: false, matches: false, plain: false });
    editor.textContent = "new secret";
    expect(check("after", "editor", "new secret")).toEqual({ ready: true, changed: true, matches: true, plain: false });
    const hidden = { ...editor, tagName: "INPUT", isContentEditable: false, getAttribute: () => "hidden" };
    (context as unknown as { document: { activeElement: unknown } }).document.activeElement = hidden;
    expect(check("before", null, "private")).toEqual({ ready: false });
  });

  it("observes EditContext Monaco mutations on the editor ancestor, not the zero-width input", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const host = { textContent: "json(old)", querySelector: () => null };
    const editor = {
      tagName: "DIV", textContent: "", isConnected: true, isContentEditable: false,
      editContext: { text: "json(old)" }, disabled: false, readOnly: false,
      getAttribute: (name: string) => name === "role" ? "textbox" : null,
      closest: () => host,
    };
    let mutation: (() => void) | undefined;
    const context = vm.createContext({
      document: { activeElement: editor },
      MutationObserver: class {
        constructor(callback: () => void) { mutation = callback; }
        observe() {}
        disconnect() {}
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "observePersonalEditableMutation"), context);
    const observe = vm.runInContext("observePersonalEditableMutation", context) as
      (stage: string, ref: null, expected: string | null) => Record<string, unknown>;
    expect(observe("before", null, "json(new)")).toMatchObject({ ready: true, alreadyEqual: false });
    mutation?.();
    expect(observe("after", null, "json(new)")).toMatchObject({ ready: true, changed: true, matches: false, plain: false });
    editor.editContext.text = "json(new)";
    expect(observe("after", null, "json(new)")).toMatchObject({ ready: true, changed: true, matches: true, plain: false });
  });

  it("verifies insertion against the original selection, not an unrelated DOM mutation", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const editor = {
      tagName: "INPUT", value: "private abc def", isConnected: true,
      selectionStart: 8, selectionEnd: 11,
      getAttribute: () => null,
    };
    const context = vm.createContext({ document: { activeElement: editor } });
    vm.runInContext(extractFunction(serviceWorker, "observePersonalEditableMutation"), context);
    const observe = vm.runInContext("observePersonalEditableMutation", context) as
      (stage: string, ref: null, expected: string, mode: string) => Record<string, unknown>;
    expect(observe("before", null, "XYZ", "insert")).toMatchObject({ ready: true });
    editor.value = "private WRONG def";
    expect(observe("after", null, "XYZ", "insert")).toMatchObject({ changed: true, matches: false });
    editor.value = "private XYZ def";
    const result = observe("after", null, "XYZ", "insert");
    expect(result).toMatchObject({ changed: true, matches: true });
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("detects protected rich-editor tokens before a destructive fill", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const editor = {
      tagName: "DIV", textContent: "json(token)", isConnected: true,
      isContentEditable: true, disabled: false, readOnly: false,
      getAttribute: () => null,
      querySelector: (selector: string) => selector === '[contenteditable="false"]' ? {} : null,
    };
    const context = vm.createContext({
      document: { activeElement: editor },
      __mcpV3OwnedRefElements: new Map([["editor", editor]]),
    });
    vm.runInContext(extractFunction(serviceWorker, "observePersonalEditableMutation"), context);
    const observe = vm.runInContext("observePersonalEditableMutation", context) as
      (stage: string, ref: string, expected: string) => Record<string, unknown>;
    expect(observe("before", "editor", "replacement"))
      .toMatchObject({ ready: true, protectedTokens: true });
  });

  it.each([
    ["fill", "Input.insertText", false, false],
    ["fill", "rawKeyDown", false, false],
    ["typeText", "Input.insertText", false, false],
    ["typeText", "Input.insertText", true, false],
    ["typeText", "Input.imeSetComposition", false, true],
  ] as const)("bounds interrupted %s %s (submit=%s, IME=%s)", async (operation, lost, submit, slowly) => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const pending = deferred<unknown>();
    const started = deferred<void>();
    const events: string[] = [];
    const held = new Map([["7", { arm: () => undefined }]]);
    const fences = new Map();
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      probeGuardedElement: () => undefined,
      throwIfAborted: () => undefined,
      cancellationError: () => Object.assign(new Error("cancelled"), { code: "EXECUTION_OUTCOME_UNKNOWN" }),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      __mcpV3PersonalTaskDebuggers: held, __mcpV3PersonalPendingInput: fences,
      releasePersonalTaskDebugger: async () => { events.push("retire"); held.clear(); return true; },
      chrome: {
        tabs: { get: async () => ({ url: "https://example.com/" }) },
        scripting: { executeScript: async ({ func, args }: { func: { name: string }; args: unknown[] }) => {
          if (func.name === "observePersonalEditableMutation") {
            events.push(String(args[0]));
            return [{ frameId: 0, documentId: "doc", result: { ready: true, matches: true } }];
          }
          return [{ result: { x: 20, y: 25 } }];
        } },
        debugger: { sendCommand: async (_: unknown, method: string, params: { type?: string }) => {
          events.push(params.type ?? method);
          if ((params.type ?? method) === lost) { started.resolve(); return pending.promise; }
          return {};
        } },
      },
    });
    for (const name of ["observePersonalEditableMutation", "physicalTypingKey", "imeComposedCharacter", operation]) vm.runInContext(extractFunction(serviceWorker, name), context);
    const execute = vm.runInContext(operation, context) as (input: unknown, signal: AbortSignal) => Promise<unknown>;
    const controller = new AbortController();
    const guard = { ref: "target", url: "https://example.com/" };
    const input = operation === "fill" ? { tabId: "personal:7", ref: "target", value: "replacement", guard }
      : { tabId: "personal:7", text: slowly ? "東京" : "replacement", submit, slowly, guard };
    const result = execute(input, controller.signal).catch((error: { code: string }) => error.code);
    await started.promise;
    controller.abort("deadline");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(Promise.race([result, new Promise(resolve => { timer = setTimeout(() => resolve("stuck"), 300); })]))
        .resolves.toBe("EXECUTION_OUTCOME_UNKNOWN");
      const nativeEvents = events.filter(event => !["before", "after", "cleanup", "retire"].includes(event));
      expect(nativeEvents).toEqual(operation === "fill"
        ? lost === "rawKeyDown" ? ["rawKeyDown"] : ["rawKeyDown", "keyUp", "rawKeyDown", "keyUp", "Input.insertText"]
        : slowly ? ["rawKeyDown", "Input.imeSetComposition"] : ["Input.insertText"]);
      expect(events.filter(event => event === "cleanup")).toHaveLength(submit ? 0 : 1);
      expect(events).not.toContain("after");
      expect(events).toContain("retire");
      expect(fences.size).toBe(0);
    } finally {
      if (timer) clearTimeout(timer);
      pending.resolve({});
      await result;
    }
  });

  it("refuses to report success when typing has no focused editor or visible text change", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const sent: string[] = [];
    let focused = false;
    let changed = false;
    let matches = false;
    const context = vm.createContext({
      setTimeout: (callback: () => void, ms: number) => ms === 15 ? (callback(), 0) : setTimeout(callback, ms),
      clearTimeout,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      delay: async () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ url: "https://example.com/" }) },
        scripting: { executeScript: async (input: { args: unknown[] }) => [{
          result: input.args[0] === "before" ? { ready: focused } : { ready: true, changed, matches },
        }] },
        debugger: {
          attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, method: string) => { sent.push(method); },
        },
      },
    });
    for (const name of ["observePersonalEditableMutation", "typeText"]) {
      vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    const typeText = vm.runInContext("typeText", context) as (input: unknown) => Promise<unknown>;
    const input = { tabId: "personal:7", text: "X", guard: { url: "https://example.com/" } };
    await expect(typeText(input)).rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
    expect(sent).toHaveLength(0);
    focused = true;
    await expect(typeText(input)).resolves.toMatchObject({ completed: true, unverified: true });
    expect(sent).toEqual(["Input.insertText"]);
    changed = true;
    await expect(typeText(input)).resolves.toMatchObject({ completed: true, unverified: true });
    matches = true;
    await expect(typeText(input)).resolves.toEqual({ tabId: "personal:7", completed: true });
  });

  it("types international text as native keystrokes and composes CJK runs through an IME", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    let cancelAfterComposition = false;
    const context = vm.createContext({
      setTimeout: (callback: () => void, ms: number) => ms === 15 ? (callback(), 0) : setTimeout(callback, ms),
      clearTimeout,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => {
        if (cancelAfterComposition && events.some(event =>
          event.method === "Input.imeSetComposition" && event.params.text === "東")) {
          throw Object.assign(new Error("cancelled"), { code: "CANCELLED" });
        }
      },
      chrome: {
        tabs: { get: async () => ({ url: "https://example.com/" }) },
        scripting: { executeScript: async () => [{ result: { ready: true, changed: true, matches: true } }] },
        debugger: {
          attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
            events.push({ method, params });
          },
        },
      },
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
    });
    for (const name of ["physicalTypingKey", "imeComposedCharacter", "observePersonalEditableMutation", "typeText"]) {
      vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    const typeText = vm.runInContext("typeText", context) as (input: unknown) => Promise<unknown>;
    const guard = { url: "https://example.com/" };
    await typeText({ tabId: "personal:7", text: "çÃß🙂", slowly: true, guard });
    const keyDowns = events.filter((event) => event.params.type === "keyDown").map((event) => event.params);
    expect(events.every((event) => event.method === "Input.dispatchKeyEvent")).toBe(true);
    expect(keyDowns).toEqual([
      expect.objectContaining({ key: "ç", code: "KeyC", windowsVirtualKeyCode: 67, modifiers: 0, text: "ç" }),
      expect.objectContaining({ key: "Ã", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 8, text: "Ã" }),
      expect.objectContaining({ key: "ß", code: "", windowsVirtualKeyCode: 0, modifiers: 0, text: "ß" }),
      expect.objectContaining({ key: "🙂", code: "", windowsVirtualKeyCode: 0, text: "🙂" }),
    ]);

    events.length = 0;
    await typeText({ tabId: "personal:7", text: "a東京b", slowly: true, guard });
    expect(events.map((event) => event.method === "Input.dispatchKeyEvent"
      ? event.method + ":" + String(event.params.type) + ":" + String(event.params.key)
      : event.method + ":" + String(event.params.text))).toEqual([
      "Input.dispatchKeyEvent:keyDown:a", "Input.dispatchKeyEvent:keyUp:a",
      "Input.dispatchKeyEvent:rawKeyDown:Process", "Input.imeSetComposition:東", "Input.dispatchKeyEvent:keyUp:Process",
      "Input.dispatchKeyEvent:rawKeyDown:Process", "Input.imeSetComposition:東京", "Input.dispatchKeyEvent:keyUp:Process",
      "Input.insertText:東京",
      "Input.dispatchKeyEvent:keyDown:b", "Input.dispatchKeyEvent:keyUp:b",
    ]);
    expect(events[3]?.params).toEqual({ text: "東", selectionStart: 1, selectionEnd: 1 });

    events.length = 0;
    // Interrupt an actual acknowledged composition, not an incidental count of guards.
    cancelAfterComposition = true;
    await expect(typeText({ tabId: "personal:7", text: "東京都", slowly: true, guard }))
      .rejects.toMatchObject({ code: "CANCELLED" });
    expect(events).toContainEqual({
      method: "Input.imeSetComposition", params: { text: "東", selectionStart: 1, selectionEnd: 1 },
    });
    expect(events.map((event) => event.method)).not.toContain("Input.insertText");
    expect(events.at(-1)).toEqual({
      method: "Input.imeSetComposition", params: { text: "", selectionStart: 0, selectionEnd: 0 },
    });
  });

  it("routes scroll through explicit CSS viewport coordinates with bounded Chrome wheel origin", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const origins: unknown[] = [];
    const emitted: Array<Record<string, unknown>> = [];
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ active: true, url: "https://example.com/" }) },
        scripting: { executeScript: async (payload: { args?: unknown[] }) => {
          origins.push(payload.args);
          const x = payload.args?.[0], y = payload.args?.[1];
          return [{ result: typeof x === "number" && x < 800 && typeof y === "number" && y < 600 ? { x, y } : null }];
        } },
        debugger: {
          attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, _name: string, event: Record<string, unknown>) => { emitted.push(event); },
        },
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "scroll"), context);
    const scroll = vm.runInContext("scroll", context) as (input: unknown) => Promise<unknown>;
    await expect(scroll({ tabId: "personal:7", x: 160, y: 250,
      direction: "down", amount: 300, guard: { url: "https://example.com/" },
    })).resolves.toMatchObject({ completed: true });
    expect(origins).toEqual([[160, 250, "https://example.com/"]]);
    expect(emitted).toEqual([{ type: "mouseWheel", x: 160, y: 250, deltaX: 0, deltaY: 300 }]);
    await expect(scroll({ tabId: "personal:7", x: 850, y: 250,
      direction: "up", amount: 50, guard: { url: "https://example.com/" },
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(emitted).toHaveLength(1);
  });

  it("uses guarded CDP movement and wheel events for hover and scroll", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const methods: Array<{ method: string; params: Record<string, unknown> }> = [];
    const context = vm.createContext({
      Number, Math, setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7,
      probeGuardedElement: () => ({ x: 20, y: 25 }),
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ active: true, url: "https://example.com/" }) },
        scripting: { executeScript: async () => [{ result: { x: 20, y: 25 } }] },
        debugger: {
          attach: async () => undefined,
          detach: async () => undefined,
          sendCommand: async (_: unknown, method: string, params: Record<string, unknown>) => { methods.push({ method, params }); },
        },
      },
    });
    for (const fn of ["hover", "scroll"]) vm.runInContext(extractFunction(serviceWorker, fn), context);
    const hover = vm.runInContext("hover", context) as (input: unknown) => Promise<unknown>;
    const scroll = vm.runInContext("scroll", context) as (input: unknown) => Promise<unknown>;
    await hover({ tabId: "personal:7", ref: "target", guard: { url: "https://example.com/", ref: "target" } });
    await scroll({ tabId: "personal:7", direction: "up", amount: 350, guard: { url: "https://example.com/" } });
    expect(methods.map((entry) => entry.method)).toEqual(["Input.dispatchMouseEvent", "Input.dispatchMouseEvent"]);
    expect(methods[0]).toMatchObject({ params: { type: "mouseMoved", x: 20, y: 25 } });
    expect(methods[1]).toMatchObject({ params: { type: "mouseWheel", deltaX: 0, deltaY: -350 } });
    await expect(hover({ tabId: "personal:7", ref: "target" })).rejects.toMatchObject({
      code: "BROWSER_CONFIRMATION_INVALID",
    });
  });

  it("returns sanitized CDP AX for an MCP-owned tab only when explicitly requested", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const commands: string[] = [];
    let attaches = 0;
    let detaches = 0;
    let actualUrl = "https://example.com/";
    let failTree = false;
    const context = vm.createContext({
      setTimeout, clearTimeout,
      crypto: { randomUUID: () => "document-uuid" },
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      snapshotPage: () => undefined,
      summarizeCdpAccessibility,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ url: actualUrl }) },
        scripting: { executeScript: async () => [{ result: {
          url: "https://example.com/", title: "Example", pageInstanceId: "document-uuid",
          content: "Visible UI", refs: [{ ref: "p-1", role: "button", name: "Save" }],
        } }] },
        debugger: {
          attach: async () => { attaches += 1; },
          detach: async () => { detaches += 1; },
          sendCommand: async (_target: unknown, method: string) => {
            commands.push(method);
            if (method === "Accessibility.getFullAXTree") {
              if (failTree) throw new Error("DevTools unavailable");
              return { nodes: [
                { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2"] },
                { nodeId: "2", role: { value: "textbox" }, name: { value: "Password" }, value: { value: "user-private-value" } },
              ] };
            }
            if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
            return {};
          },
        },
      },
    });
    vm.runInContext("const axTargetsByTab = new Map();", context);
    for (const fn of ["readNativeAccessibility", "snapshot"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    const snapshot = vm.runInContext("snapshot", context) as (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
    const ordinary = await snapshot({ tabId: "personal:7" });
    expect(ordinary).toMatchObject({ pageInstanceId: "document-uuid" });
    expect(ordinary.accessibility).toBeUndefined();
    expect(attaches).toBe(0);
    const native = await snapshot({ tabId: "personal:7", includeAccessibility: true });
    expect(native.accessibility).toMatchObject({
      source: "cdp", coverage: "main-frame-only", frameCount: 1,
      nodes: [expect.objectContaining({ role: "RootWebArea" }), expect.objectContaining({ role: "textbox", name: "Password" })],
    });
    expect(JSON.stringify(native)).not.toContain("user-private-value");
    expect(commands).toEqual(["Accessibility.enable", "Accessibility.getFullAXTree", "Page.getFrameTree"]);
    expect(attaches).toBe(1);
    expect(detaches).toBe(1);
    failTree = true;
    await expect(snapshot({ tabId: "personal:7", includeAccessibility: true })).rejects.toMatchObject({
      code: "BROWSER_CAPABILITY_UNSUPPORTED",
    });
    expect(detaches).toBe(2);
    failTree = false;
    actualUrl = "https://other.example.com/";
    await expect(snapshot({ tabId: "personal:7", includeAccessibility: true })).rejects.toMatchObject({
      code: "BROWSER_DISCONNECTED",
    });
    expect(detaches).toBe(3);
  });

  it("turns native AX nodes into guarded actionable refs and rejects stale targets", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const inputs: Array<{ method: string; params: Record<string, unknown> }> = [];
    const context = vm.createContext({
      Map, Set, Number, Array, String, setTimeout, clearTimeout, crypto: { randomUUID: () => "uuidax" },
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      summarizeCdpAccessibility,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ url: "https://example.com/" }) },
        scripting: { executeScript: async () => [{ result: "document-7" }] },
        debugger: {
          attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
            inputs.push({ method, params });
            if (method === "Accessibility.getFullAXTree") return { nodes: [
              { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["button"] },
              { nodeId: "button", role: { value: "button" },
                name: { value: "Delete account" }, backendDOMNodeId: 42 },
            ] };
            if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
            if (method === "Accessibility.getPartialAXTree") return { nodes: [
              { backendDOMNodeId: 42, role: { value: "button" }, name: { value: "Delete account" } },
            ] };
            if (method === "DOM.getBoxModel") return { model: { content: [20,30,120,30,120,60,20,60] } };
            if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
            if (method === "DOM.getNodeForLocation") return { backendNodeId: 42 };
            return {};
          },
        },
      },
    });
    vm.runInContext("const axTargetsByTab = new Map();", context);
    for (const name of ["readNativeAccessibility", "resolveGuardedAxPoint", "click"]) {
      vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    const read = vm.runInContext("readNativeAccessibility", context) as
      (tab: number, url: string, doc: string) => Promise<{ refs: Array<{ ref: string; role: string; name: string }> }>;
    const native = await read(7, "https://example.com/", "document-7");
    expect(native.refs).toHaveLength(1);
    const ref = native.refs[0]!;
    expect(ref).toMatchObject({ role: "button", name: "Delete account" });
    expect(JSON.stringify(native)).not.toContain("backendDOMNodeId");
    const click = vm.runInContext("click", context) as (input: unknown) => Promise<unknown>;
    await click({
      tabId: "personal:7", ref: ref.ref,
      guard: { url: "https://example.com/", ...ref },
    });
    expect(inputs.filter((x) => x.method === "Input.dispatchMouseEvent").map((x) => x.params.type))
      .toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    await expect(click({
      tabId: "personal:7", ref: ref.ref,
      guard: { url: "https://example.com/", ...ref, name: "Wrong name" },
    })).rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
  });

  it("requires AX fill to acquire the intended editable focus before destructive keys", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const events: string[] = [];
    let focused = false;
    let matches = false;
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined, delay: async () => undefined,
      resolveGuardedAxPoint: async () => ({ x: 40, y: 30 }),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        scripting: { executeScript: async ({ args }: { args: unknown[] }) => [{
          documentId: "doc-1", result: args[0] === "before" ? { ready: focused } :
            args[0] === "after" ? { ready: focused, matches } : false,
        }] },
        debugger: {
          attach: async () => undefined, detach: async () => undefined,
          sendCommand: async (_target: unknown, method: string) => { events.push(method); },
        },
      },
    });
    for (const fn of ["observePersonalEditableMutation", "fill"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    const fill = vm.runInContext("fill", context) as (input: unknown) => Promise<unknown>;
    const input = { tabId: "personal:7", ref: "ax-1", value: "replacement",
      guard: { ref: "ax-1", url: "https://example.test/", role: "textbox", name: "Field" } };
    await expect(fill(input)).rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
    expect(events.every((method) => method === "Input.dispatchMouseEvent")).toBe(true);
    events.length = 0;
    focused = true;
    await expect(fill(input)).resolves.toMatchObject({ unverified: true });
    expect(events.filter((method) => method === "Input.insertText")).toHaveLength(1);
    matches = true;
    await expect(fill(input)).resolves.toEqual({ tabId: "personal:7", completed: true });
  });

  it("records full request and response detail across subsequent browser operations in one Chrome CDP session", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const listeners = new Set<(target: { tabId: number }, method: string, params: unknown) => void>();
    const commands: string[] = [];
    const context = vm.createContext({
      URL, Date, Map, Object, String, Promise, Number, Uint8Array, TextDecoder, atob,
      setTimeout: (fn: () => void, ms: number) => ms === 8000 ? setTimeout(fn, ms) : (fn(), 1), clearTimeout,
      crypto: { randomUUID: () => "uuid" },
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      sanitizePersonalDiagnosticText,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: { debugger: {
        onEvent: {
          addListener(listener: (target: { tabId: number }, method: string, params: unknown) => void) { listeners.add(listener); },
          removeListener(listener: (target: { tabId: number }, method: string, params: unknown) => void) { listeners.delete(listener); },
        },
        attach: async () => { commands.push("attach"); },
        detach: async () => { commands.push("detach"); },
        sendCommand: async (_target: unknown, method: string) => {
          commands.push(method);
          if (method === "Network.getResponseBody") {
            return { body: '{"token":"secret-token","message":"ok"}', base64Encoded: false };
          }
          return {};
        },
      } },
    });
    vm.runInContext("const personalNetworkEntries = new Map(); const personalNetworkCaptures = new Map();", context);
    vm.runInContext(extractFunction(serviceWorker, "readPersonalNetwork"), context);
    vm.runInContext(extractFunction(serviceWorker, "inspectPersonalNetwork"), context);
    for (const fn of ["borrowPersonalDebugger", "attachGuardedDebugger", "detachGuardedDebugger"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    const read = vm.runInContext("readPersonalNetwork", context) as (input: unknown) => Promise<Record<string, unknown>>;
    const inspect = vm.runInContext("inspectPersonalNetwork", context) as (input: unknown) => Promise<Record<string, unknown>>;
    await read({ tabId: "personal:7", capture: "start", captureHeaders: true, captureBodies: true });
    expect(commands).toEqual(["attach", "Network.enable"]);
    for (const listener of listeners) {
      listener({ tabId: 7 }, "Network.requestWillBeSent", {
        requestId: "req-1", type: "Fetch",
        request: { url: "https://secure.test/login?password=private",
          method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer private-bearer", Cookie: "session=private-cookie" },
          postData: '{"api_key":"secret-request","payload":"hello"}' },
      });
      listener({ tabId: 7 }, "Network.responseReceived", { requestId: "req-1",
        response: { status: 202, mimeType: "application/json", headers: { "Content-Type": "application/json", "Set-Cookie": "secret-cookie", "X-Test": "safe" } },
      });
      listener({ tabId: 7 }, "Network.loadingFinished", { requestId: "req-1" });
    }
    await Promise.resolve();
    await Promise.resolve();
    const list = await read({ tabId: "personal:7", capture: "read" });
    expect(list.text).toContain("POST https://secure.test/login 202");
    expect(JSON.stringify(list)).not.toMatch(/private|secret-token|secret-request|bearer/);
    const reqHeaders = await inspect({ tabId: "personal:7", index: 1, detail: "request-headers" });
    expect(reqHeaders.text).toContain("redacted");
    expect(reqHeaders.text).toContain("Content-Type");
    expect(reqHeaders.text).not.toMatch(/private-bearer|private-cookie/);
    const resHeaders = await inspect({ tabId: "personal:7", index: 1, detail: "response-headers" });
    expect(resHeaders.text).toContain('"X-Test":"safe"');
    expect(resHeaders.text).not.toContain("secret-cookie");
    const reqBody = await inspect({ tabId: "personal:7", index: 1, detail: "request-body" });
    expect(reqBody.text).toContain("[redacted]");
    expect(reqBody.text).not.toContain("secret-request");
    const resBody = await inspect({ tabId: "personal:7", index: 1, detail: "response-body" });
    expect(resBody.text).toContain('"message":"ok"');
    expect(resBody.text).not.toContain("secret-token");
    // Borrowing while recording must not attach a second Chrome debugger.
    const borrow = vm.runInContext("attachGuardedDebugger", context) as (target: unknown) => Promise<boolean>;
    const release = vm.runInContext("detachGuardedDebugger", context) as (target: unknown, owns: boolean) => Promise<void>;
    expect(await borrow({ tabId: 7 })).toBe(false);
    expect(commands.filter((name) => name === "attach")).toHaveLength(1);
    await expect(read({ tabId: "personal:7", capture: "stop" })).rejects.toMatchObject({ code: "EXECUTION_STATE_INVALID" });
    await release({ tabId: 7 }, false);
    await read({ tabId: "personal:7", capture: "stop" });
    expect(commands.filter((name) => name === "detach")).toHaveLength(1);
    expect(listeners.size).toBe(0);
    expect((await inspect({ tabId: "personal:7", index: 1, detail: "response-body" })).text).toContain("ok");
    await read({ tabId: "personal:7", clear: true });
    expect(vm.runInContext("personalNetworkEntries.size", context)).toBe(0);
  });

  it("lists and inspects bounded Chrome-owned network metadata without retaining credentials", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const listeners = new Set<(source: { tabId: number }, method: string, params: unknown) => void>();
    const commands: string[] = [];
    const context = vm.createContext({
      URL, Date, Map, String,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      setTimeout: (fn: () => void, ms: number) => ms === 8000 ? setTimeout(fn, ms) : (fn(), 1), clearTimeout,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      sanitizePersonalDiagnosticText,
      chrome: { debugger: {
        onEvent: {
          addListener(fn: (source: { tabId: number }, method: string, params: unknown) => void) { listeners.add(fn); },
          removeListener(fn: (source: { tabId: number }, method: string, params: unknown) => void) { listeners.delete(fn); },
        },
        attach: async () => { commands.push("attach"); },
        detach: async () => { commands.push("detach"); },
        sendCommand: async (_target: unknown, method: string) => {
          commands.push(method);
          if (method === "Network.enable") {
            for (const listener of listeners) {
              listener({ tabId: 99 }, "Network.requestWillBeSent", { requestId: "wrong-tab", request: { method: "GET", url: "https://secret.test/admin" } });
              listener({ tabId: 7 }, "Network.requestWillBeSent", { requestId: "id-1", type: "Fetch",
                request: { method: "POST", url: "https://api.test/submit?token=mySecret&session=private#fragment", headers: { authorization: "Bearer forbidden" }, postData: "private body" } });
              listener({ tabId: 7 }, "Network.responseReceived", { requestId: "id-1",
                response: { status: 201, headers: { cookie: "private-cookie" } } });
              listener({ tabId: 7 }, "Network.requestWillBeSent", { requestId: "id-2", type: "Image",
                request: { method: "GET", url: "https://cdn.test/image.png?apikey=private" } });
            }
          }
          return {};
        },
      } },
    });
    vm.runInContext("const personalNetworkEntries = new Map(); const personalNetworkCaptures = new Map();", context);
    for (const fn of ["readPersonalNetwork", "inspectPersonalNetwork"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    const list = vm.runInContext("readPersonalNetwork", context) as (input: unknown) => Promise<Record<string, unknown>>;
    const inspect = vm.runInContext("inspectPersonalNetwork", context) as (input: unknown) => Promise<Record<string, unknown>>;
    const result = await list({ tabId: "personal:7", filter: "api[.]test", includeStatic: false });
    expect(result).toMatchObject({ tabId: "personal:7", truncated: false });
    expect(result.text).toContain("1. POST https://api.test/submit 201");
    expect(JSON.stringify(result)).not.toMatch(/mySecret|private|forbidden|cookie|secret\.test|apikey|cdn\.test/);
    expect(commands).toEqual(["attach", "Network.enable", "detach"]);
    expect(listeners.size).toBe(0);
    await expect(inspect({ tabId: "personal:7", index: 1 })).resolves.toMatchObject({
      text: expect.stringContaining('"status":"201"'),
    });
    await expect(inspect({ tabId: "personal:7", index: 1, detail: "response-body" }))
      .rejects.toMatchObject({ code: "BROWSER_CAPABILITY_UNSUPPORTED" });
    await expect(inspect({ tabId: "personal:7", index: 99 }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await list({ tabId: "personal:7", clear: true });
    expect(vm.runInContext("personalNetworkEntries.size", context)).toBe(0);
  });

  it("downloads only from an owned tab into an isolated Chrome staging subdirectory", async () => {
    const { serviceWorker, manifest } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const permissions = (JSON.parse(manifest) as { permissions: string[] }).permissions;
    expect(permissions).toContain("downloads");
    const runId = "00000000-0000-4000-8000-000000000007";
    let requestedFilename = "";
    const ctx = vm.createContext({
      URL, Date, setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      assertPersonalNavigationTarget: (url: string) => url,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ url: "https://example.test/" }) },
        downloads: {
          download: async (input: { url: string; filename: string }) => {
            requestedFilename = input.filename;
            expect(input.url).toBe("https://example.test/report.pdf?token=private");
            return 17;
          },
          search: async () => [{
            id: 17, state: "complete",
            filename: "C:\\Users\\Tester\\Downloads\\" + requestedFilename.replaceAll("/", "\\"),
            fileSize: 123,
          }],
          cancel: async () => undefined,
          onCreated: { addListener: () => undefined, removeListener: () => undefined },
          onDeterminingFilename: { addListener: () => undefined, removeListener: () => undefined },
        },
      },
    });
    for (const fn of ["safeChromeDownloadName", "detachGuardedDebugger", "downloadPersonalFile"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), ctx);
    }
    const download = vm.runInContext("downloadPersonalFile", ctx) as
      (input: unknown) => Promise<Record<string, unknown>>;
    const result = await download({
      tabId: "personal:7", url: "https://example.test/report.pdf?token=private", runId,
      guard: { url: "https://example.test/" },
    });
    expect(requestedFilename).toBe("MCP-V3-Staging/" + runId + "/report.pdf");
    expect(result).toMatchObject({ tabId: "personal:7", suggestedFilename: "report.pdf", sizeBytes: 123 });
    expect(String(result.path)).toContain(runId);
    await expect(download({
      tabId: "personal:7", url: "https://example.test/report.pdf", runId,
      guard: { url: "https://different.example/" },
    })).rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
  });

  it("attributes a click download via tab-scoped CDP without relying on nonexistent DownloadItem.tabId", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const runId = "00000000-0000-4000-8000-000000000008";
    const created = new Set<(item: unknown) => void>();
    const determining = new Set<(item: unknown, suggest: (data?: unknown) => void) => void>();
    const cdpListeners = new Set<(target: { tabId: number }, method: string, params: unknown) => void>();
    let filename = "";
    let unrelatedTouched = false;
    const commands: string[] = [];
    const ctx = vm.createContext({
      URL, Date, setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      probeGuardedElement: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ url: "https://example.test/" }) },
        scripting: { executeScript: async () => [{ result: { x: 25, y: 30 } }] },
        debugger: {
          attach: async () => undefined, detach: async () => undefined,
          onEvent: {
            addListener: (fn: (target: { tabId: number }, method: string, params: unknown) => void) => { cdpListeners.add(fn); },
            removeListener: (fn: (target: { tabId: number }, method: string, params: unknown) => void) => { cdpListeners.delete(fn); },
          },
          sendCommand: async (_target: unknown, method: string, params?: { type?: string }) => {
            commands.push(method);
            if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") {
              // DownloadItem has url/id but no tabId in the real Chrome downloads API.
              for (const listener of created) listener({ id: 100, url: "https://unrelated.test/secret" });
              for (const listener of created) listener({ id: 18, url: "https://example.test/export.csv" });
              for (const listener of cdpListeners) {
                listener({ tabId: 99 }, "Page.downloadWillBegin", { url: "https://unrelated.test/secret" });
                listener({ tabId: 7 }, "Page.downloadWillBegin", { url: "https://example.test/export.csv" });
              }
              for (const listener of determining) {
                listener({ id: 55, url: "https://unrelated.test/secret", filename: "other.txt" }, (data?: unknown) => {
                  if (data !== undefined) unrelatedTouched = true;
                });
                listener({ id: 18, url: "https://example.test/export.csv", filename: "export.csv" }, (data?: unknown) => {
                  filename = (data as { filename: string }).filename;
                });
              }
            }
          },
        },
        downloads: {
          search: async () => [{ id: 18, state: "complete",
            filename: "C:\\Users\\Tester\\Downloads\\" + filename.replaceAll("/", "\\"), fileSize: 5, danger: "safe" }],
          cancel: async () => undefined,
          onCreated: {
            addListener: (fn: (item: unknown) => void) => { created.add(fn); },
            removeListener: (fn: (item: unknown) => void) => { created.delete(fn); },
          },
          onDeterminingFilename: {
            addListener: (fn: (item: unknown, suggest: (data?: unknown) => void) => void) => { determining.add(fn); },
            removeListener: (fn: (item: unknown, suggest: (data?: unknown) => void) => void) => { determining.delete(fn); },
          },
        },
      },
    });
    for (const fn of ["safeChromeDownloadName", "borrowPersonalDebugger",
      "attachGuardedDebugger", "detachGuardedDebugger", "downloadPersonalFile"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), ctx);
    }
    const download = vm.runInContext("downloadPersonalFile", ctx) as
      (input: unknown) => Promise<Record<string, unknown>>;
    const result = await download({ tabId: "personal:7", ref: "p-1", runId,
      guard: { url: "https://example.test/", ref: "p-1", role: "link", name: "Export" } });
    expect(filename).toBe("MCP-V3-Staging/" + runId + "/export.csv");
    expect(result).toMatchObject({ sizeBytes: 5, suggestedFilename: "export.csv" });
    expect(unrelatedTouched).toBe(false);
    expect(commands).toContain("Page.enable");
    expect(commands).toContain("Input.dispatchMouseEvent");
    expect(created.size).toBe(0);
    expect(determining.size).toBe(0);
    expect(cdpListeners.size).toBe(0);
  });

  it("intercepts a trusted upload trigger and selects the underlying Chrome file input natively", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const listeners = new Set<(target: { tabId: number }, method: string, params: unknown) => void>();
    const commands: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const context = vm.createContext({
      setTimeout, clearTimeout, Date,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      probeGuardedElement: () => undefined,
      chrome: {
        tabs: { get: async () => ({ url: "https://upload.example/" }) },
        scripting: { executeScript: async () => [{ result: { x: 10, y: 20 } }] },
        debugger: {
          attach: async () => undefined,
          detach: async () => undefined,
          onEvent: {
            addListener: (fn: (target: { tabId: number }, method: string, params: unknown) => void) => { listeners.add(fn); },
            removeListener: (fn: (target: { tabId: number }, method: string, params: unknown) => void) => { listeners.delete(fn); },
          },
          sendCommand: async (_target: unknown, method: string, params?: Record<string, unknown>) => {
            commands.push({ method, ...(params ? { params } : {}) });
            if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") {
              for (const listener of listeners) {
                listener({ tabId: 7 }, "Page.fileChooserOpened", { backendNodeId: 99 });
              }
            }
            if (method === "DOM.describeNode") {
              return { node: { nodeName: "INPUT", attributes: ["type", "file"] } };
            }
            return {};
          },
        },
      },
    });
    for (const fn of ["borrowPersonalDebugger", "attachGuardedDebugger", "detachGuardedDebugger",
      "uploadPersonalFiles"]) vm.runInContext(extractFunction(serviceWorker, fn), context);
    const upload = vm.runInContext("uploadPersonalFiles", context) as (input: unknown) => Promise<Record<string, unknown>>;
    await expect(upload({
      tabId: "personal:7", triggerRef: "p-1",
      guard: { url: "https://upload.example/", ref: "p-1", role: "button", name: "Attach" },
      files: [{ name: "report.pdf", path: "C:\\Private\\report.pdf" }], totalBytes: 12,
    })).resolves.toMatchObject({ completed: true, fileCount: 1, totalBytes: 12 });
    expect(commands.find((command) => command.method === "Page.setInterceptFileChooserDialog" &&
      command.params?.enabled === true)).toBeTruthy();
    expect(commands.find((command) => command.method === "DOM.setFileInputFiles")?.params)
      .toMatchObject({ backendNodeId: 99, files: ["C:\\Private\\report.pdf"] });
    expect(commands.at(-1)).toMatchObject({ method: "Page.setInterceptFileChooserDialog", params: { enabled: false } });
    expect(listeners.size).toBe(0);
  });

  it("selects a native file input in the owned Chrome tab through CDP and rejects changed targets", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const commands: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ url: "https://upload.example/" }) },
        debugger: {
          attach: async () => { commands.push({ method: "attach" }); },
          detach: async () => { commands.push({ method: "detach" }); },
          sendCommand: async (_target: unknown, method: string, params?: Record<string, unknown>) => {
            commands.push({ method, ...(params ? { params } : {}) });
            if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
            if (method === "DOM.querySelectorAll") return { nodeIds: [42] };
            if (method === "DOM.describeNode") return { node: {
              nodeName: "INPUT", attributes: ["type", "file", "name", "document"],
            } };
            return {};
          },
        },
      },
    });
    for (const name of ["borrowPersonalDebugger", "attachGuardedDebugger", "detachGuardedDebugger",
      "uploadPersonalFiles"]) {
      vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    const upload = vm.runInContext("uploadPersonalFiles", context) as
      (input: unknown) => Promise<Record<string, unknown>>;
    const input = {
      tabId: "personal:7", guard: { url: "https://upload.example/" },
      files: [{ name: "test.pdf", path: "C:\\MCP-private\\staged-1\\test.pdf" }],
      totalBytes: 300, selector: "input[type=file]",
    };
    await expect(upload(input)).resolves.toMatchObject({
      tabId: "personal:7", completed: true, fileCount: 1, totalBytes: 300,
    });
    const setFiles = commands.find((command) => command.method === "DOM.setFileInputFiles");
    expect(setFiles?.params).toMatchObject({ nodeId: 42,
      files: ["C:\\MCP-private\\staged-1\\test.pdf"] });
    expect(commands.filter((c) => c.method === "attach")).toHaveLength(1);
    expect(commands.filter((c) => c.method === "detach")).toHaveLength(1);
    await expect(upload({ ...input, guard: { url: "https://other.example/" } }))
      .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    expect(commands.filter((c) => c.method === "DOM.setFileInputFiles")).toHaveLength(1);
  });

  it("drops staged files on a confirmed drop zone with trusted CDP drag events", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const commands: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let probe: Record<string, unknown> = { x: 40, y: 60 };
    const context = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      probeGuardedElement: () => undefined,
      chrome: {
        tabs: { get: async () => ({ url: "https://upload.example/" }) },
        scripting: { executeScript: async ({ args }: { args: unknown[] }) => {
          expect(args).toEqual(["p-9", expect.objectContaining({ ref: "p-9" }), false, null, null]);
          return [{ result: probe }];
        } },
        debugger: {
          attach: async () => undefined,
          detach: async () => undefined,
          sendCommand: async (_target: unknown, method: string, params?: Record<string, unknown>) => {
            commands.push({ method, ...(params ? { params } : {}) });
            return {};
          },
        },
      },
    });
    for (const name of ["borrowPersonalDebugger", "attachGuardedDebugger", "detachGuardedDebugger",
      "uploadPersonalFiles"]) {
      vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    const upload = vm.runInContext("uploadPersonalFiles", context) as
      (input: unknown) => Promise<Record<string, unknown>>;
    const input = {
      tabId: "personal:7", dropRef: "p-9",
      guard: { url: "https://upload.example/", ref: "p-9", role: "button", name: "Soltar arquivos" },
      files: [{ name: "a.txt", path: "/private/staged-1/a.txt" }, { name: "b.txt", path: "/private/staged-1/b.txt" }],
      totalBytes: 10,
    };
    await expect(upload(input)).resolves.toEqual({ tabId: "personal:7", completed: true, fileCount: 2, totalBytes: 10 });
    const drags = commands.filter((command) => command.method === "Input.dispatchDragEvent");
    expect(drags.map((command) => command.params?.type)).toEqual(["dragEnter", "dragOver", "drop"]);
    expect(drags[2]?.params).toMatchObject({ x: 40, y: 60,
      data: { items: [], files: ["/private/staged-1/a.txt", "/private/staged-1/b.txt"] } });
    expect(commands.some((command) => command.method === "DOM.setFileInputFiles")).toBe(false);

    commands.length = 0;
    probe = { error: "obscured" };
    await expect(upload(input)).rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    await expect(upload({ ...input, guard: { ...input.guard, ref: "p-1" } }))
      .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    await expect(upload({ ...input, selector: "input[type=file]" }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(commands.filter((command) => command.method === "Input.dispatchDragEvent")).toHaveLength(0);
  });

  it("prints the single MCP-owned Chrome tab to a bounded CDP PDF", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const calls: string[] = [];
    const ctx = vm.createContext({
      setTimeout, clearTimeout,
      chromeTabIdFrom: (id: string) => Number(id.slice("personal:".length)),
      requireOwnedMetadata: async (id: number) => {
        if (id !== 7) throw Object.assign(new Error("not owned"), { code: "TAB_NOT_FOUND" });
      },
      throwIfAborted: () => undefined,
      base64ByteLength: (data: string) => Buffer.from(data, "base64").length,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: { debugger: {
        attach: async () => { calls.push("attach"); },
        detach: async () => { calls.push("detach"); },
        sendCommand: async (_target: unknown, method: string) => {
          calls.push(method);
          return method === "Page.printToPDF" ? { data: "JVBERi0xLjQK" } : {};
        },
      } },
    });
    vm.runInContext(extractFunction(serviceWorker, "printPersonalPdf"), ctx);
    const print = vm.runInContext("printPersonalPdf", ctx) as (input: unknown) => Promise<Record<string, unknown>>;
    const result = await print({ tabId: "personal:7" });
    expect(result).toMatchObject({
      tabId: "personal:7", kind: "pdf", contentBase64: "JVBERi0xLjQK", sizeBytes: 9,
    });
    expect(calls).toEqual(["attach", "Page.enable", "Page.printToPDF", "detach"]);
    await expect(print({ tabId: "personal:8" })).rejects.toMatchObject({ code: "TAB_NOT_FOUND" });
    expect(calls).toHaveLength(4);
  });

  it("keeps the task's Chrome debugger attached across actions and lets it go when idle or released", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const calls: string[] = [];
    const timers: Array<() => void> = [];
    const ctx = vm.createContext({
      Map, String, Buffer,
      setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; },
      clearTimeout: () => undefined,
      chromeTabIdFrom: (id: string) => Number(id.slice("personal:".length)),
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      base64ByteLength: (data: string) => Buffer.from(data, "base64").length,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: { debugger: {
        attach: async () => { calls.push("attach"); },
        detach: async () => { calls.push("detach"); },
        sendCommand: async (_target: unknown, method: string) => {
          calls.push(method);
          return method === "Page.printToPDF" ? { data: "JVBERi0xLjQK" } : {};
        },
      } },
    });
    vm.runInContext(`const inFlightRequests = new Map(); const personalTaskDebuggers = new Map();
const personalViewportSessions = new Map(); const personalDialogArms = new Map();
const personalNetworkCaptures = new Map(); const personalRecordings = new Map();
globalThis.__mcpV3PersonalTaskDebuggers = personalTaskDebuggers;
globalThis.__mcpV3PersonalViewportSessions = personalViewportSessions;
${extractConst(serviceWorker, "PERSONAL_DEBUGGER_IDLE_MS")}`, ctx);
    for (const name of ["borrowPersonalDebugger", "attachGuardedDebugger", "detachGuardedDebugger",
      "holdPersonalTaskDebugger", "takeFreshPersonalDebugger", "releasePersonalTaskDebugger", "printPersonalPdf"]) {
      vm.runInContext(extractFunction(serviceWorker, name), ctx);
    }
    const print = vm.runInContext("printPersonalPdf", ctx) as (input: unknown) => Promise<unknown>;
    const fresh = vm.runInContext("takeFreshPersonalDebugger", ctx) as (target: unknown) => boolean;
    const release = vm.runInContext("releasePersonalTaskDebugger", ctx) as (tabId: number) => Promise<void>;
    await print({ tabId: "personal:7" });
    await print({ tabId: "personal:7" });
    expect(calls.filter((call) => call === "attach")).toHaveLength(1);
    expect(calls).not.toContain("detach");
    expect(fresh({ tabId: 7 })).toBe(true);
    expect(fresh({ tabId: 7 })).toBe(false);

    // An idle hold waits for calls still running, then detaches.
    vm.runInContext('inFlightRequests.set("r1", {})', ctx);
    timers.at(-1)!();
    expect(calls).not.toContain("detach");
    vm.runInContext("inFlightRequests.clear()", ctx);
    timers.at(-1)!();
    await Promise.resolve();
    expect(calls.filter((call) => call === "detach")).toHaveLength(1);
    expect(vm.runInContext("personalTaskDebuggers.size", ctx)).toBe(0);

    // Released while a viewport emulation uses it, the viewport takes it over.
    await print({ tabId: "personal:7" });
    expect(calls.filter((call) => call === "attach")).toHaveLength(2);
    vm.runInContext('personalViewportSessions.set("7", { attached: false, borrowers: 0 })', ctx);
    await release(7);
    expect(calls.filter((call) => call === "detach")).toHaveLength(1);
    expect(vm.runInContext('personalViewportSessions.get("7").attached', ctx)).toBe(true);
    vm.runInContext('personalViewportSessions.clear()', ctx);
    await print({ tabId: "personal:7" });
    await release(7);
    expect(calls.filter((call) => call === "detach")).toHaveLength(2);
  });

  it.each([false, true])("bounds a stalled debugger detach (task-owned=%s) and retains the exact transition", async (taskOwned) => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const pending = deferred<void>();
    const timers = new Map<number, () => void>();
    let timerId = 0;
    const calls: string[] = [];
    const transitions = new Map();
    const held = new Map(taskOwned ? [["7", { ready: true, arm: () => undefined }]] : []);
    const ctx = vm.createContext({
      setTimeout: (fn: () => void) => { timers.set(++timerId, fn); return timerId; },
      clearTimeout: (id: number) => timers.delete(id),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      __mcpV3PersonalDebuggerTransitions: transitions, __mcpV3PersonalTaskDebuggers: held,
      personalTaskDebuggers: held, personalViewportSessions: new Map(), personalDialogArms: new Map(),
      personalNetworkCaptures: new Map(), personalRecordings: new Map(),
      holdPersonalTaskDebugger: () => held.set("7", { ready: true, arm: () => undefined }),
      chrome: { debugger: {
        attach: async () => { calls.push("attach"); },
        detach: () => { calls.push("detach"); return pending.promise; },
      } },
    });
    for (const name of ["borrowPersonalDebugger", "attachGuardedDebugger", "detachGuardedDebugger", "releasePersonalTaskDebugger"])
      vm.runInContext(extractFunction(serviceWorker, name), ctx);
    const attach = vm.runInContext("attachGuardedDebugger", ctx) as (target: { tabId: number }) => Promise<boolean>;
    const detach = vm.runInContext("detachGuardedDebugger", ctx) as (target: { tabId: number }, attached: boolean) => Promise<void>;
    const release = vm.runInContext("releasePersonalTaskDebugger", ctx) as (tabId: number) => Promise<boolean>;
    const target = { tabId: 7 };
    const first = (taskOwned ? release(7) : detach(target, true)).catch((error: { code: string }) => error.code);
    const second = attach(target).catch((error: { code: string }) => error.code);
    expect(calls).toEqual(["detach"]);
    for (const callback of [...timers.values()]) callback();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(Promise.race([Promise.all([first, second]), new Promise(resolve => { timer = setTimeout(() => resolve("stuck"), 500); })]))
        .resolves.toEqual([taskOwned ? false : "BROWSER_WORKER_TIMEOUT", "BROWSER_WORKER_TIMEOUT"]);
      expect(transitions.has("7")).toBe(true);
      if (taskOwned) expect(held.get("7")?.ready).toBe(false);
      pending.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(transitions.size).toBe(0);
      expect(held.size).toBe(0);
      await expect(attach(target)).resolves.toBe(false);
      expect(calls).toEqual(["detach", "attach"]);
    } finally {
      if (timer) clearTimeout(timer);
      pending.resolve();
      await Promise.all([first, second]);
    }
  });

  it("waits for a pending Chrome debugger detach before attaching again", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const calls: string[] = [];
    let attached = false;
    let finishDetach: (() => void) | undefined;
    const ctx = vm.createContext({
      Map, Promise,
      setTimeout: () => 1, clearTimeout: () => undefined,
      chrome: { debugger: {
        attach: async () => {
          calls.push("attach");
          if (attached) throw new Error("Chrome debugger still occupied");
          attached = true;
        },
        detach: () => new Promise<void>((resolve) => {
          calls.push("detach");
          finishDetach = () => { attached = false; resolve(); };
        }),
      } },
    });
    vm.runInContext(`const inFlightRequests = new Map(); const personalTaskDebuggers = new Map();
const personalViewportSessions = new Map(); const personalDialogArms = new Map();
const personalNetworkCaptures = new Map(); const personalRecordings = new Map();
const personalDebuggerTransitions = new Map();
globalThis.__mcpV3PersonalDebuggerTransitions = personalDebuggerTransitions;
globalThis.__mcpV3PersonalTaskDebuggers = personalTaskDebuggers;
globalThis.__mcpV3PersonalViewportSessions = personalViewportSessions;
const PERSONAL_DEBUGGER_IDLE_MS = 600000;`, ctx);
    for (const name of ["borrowPersonalDebugger", "attachGuardedDebugger",
      "detachGuardedDebugger", "holdPersonalTaskDebugger", "releasePersonalTaskDebugger"]) {
      vm.runInContext(extractFunction(serviceWorker, name), ctx);
    }
    const attach = vm.runInContext("attachGuardedDebugger", ctx) as (target: { tabId: number }) => Promise<boolean>;
    const release = vm.runInContext("releasePersonalTaskDebugger", ctx) as (tabId: number) => Promise<void>;
    await attach({ tabId: 7 });
    const releasing = release(7);
    const acquiring = attach({ tabId: 7 }).then(() => "acquired", (error: Error) => error.message);
    expect(calls).toEqual(["attach", "detach"]);
    finishDetach!();
    await releasing;
    expect(await acquiring).toBe("acquired");
    expect(calls).toEqual(["attach", "detach", "attach"]);
  });

  it("bounds a stalled debugger attach, rejects competing attaches and retires a late session", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const pending = deferred<void>();
    const detached = deferred<void>();
    const timers = new Map<number, () => void>();
    let timerId = 0;
    const calls: string[] = [];
    const transitions = new Map();
    const held = new Map();
    const ctx = vm.createContext({
      setTimeout: (fn: () => void) => { timers.set(++timerId, fn); return timerId; },
      clearTimeout: (id: number) => timers.delete(id),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      __mcpV3PersonalDebuggerTransitions: transitions, __mcpV3PersonalTaskDebuggers: held,
      holdPersonalTaskDebugger: () => { calls.push("hold"); held.set("7", { arm: () => undefined }); },
      chrome: { debugger: {
        attach: () => { calls.push("attach"); return pending.promise; },
        detach: async () => { calls.push("detach"); detached.resolve(); },
      } },
    });
    for (const name of ["borrowPersonalDebugger", "attachGuardedDebugger"]) vm.runInContext(extractFunction(serviceWorker, name), ctx);
    const attach = vm.runInContext("attachGuardedDebugger", ctx) as (target: { tabId: number }) => Promise<boolean>;
    const first = attach({ tabId: 7 }).catch((error: { code: string }) => error.code);
    const second = attach({ tabId: 7 }).catch((error: { code: string }) => error.code);
    expect(calls).toEqual(["attach"]);
    for (const callback of [...timers.values()]) callback();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(Promise.race([Promise.all([first, second]), new Promise(resolve => { timer = setTimeout(() => resolve("stuck"), 500); })]))
        .resolves.toEqual(["BROWSER_WORKER_TIMEOUT", "BROWSER_WORKER_TIMEOUT"]);
      expect(transitions.has("7")).toBe(true);
      pending.resolve();
      await detached.promise;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(calls).toEqual(["attach", "detach"]);
      expect(transitions.size).toBe(0);
      expect(held.size).toBe(0);
    } finally {
      if (timer) clearTimeout(timer);
      pending.resolve();
      await Promise.all([first, second]);
    }
  });

  it("does not reuse a debugger while its Page.enable setup is pending", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const enabled = deferred<void>();
    const started = deferred<void>();
    const calls: string[] = [];
    const transitions = new Map();
    const held = new Map();
    const ctx = vm.createContext({
      setTimeout, clearTimeout,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      __mcpV3PersonalDebuggerTransitions: transitions, __mcpV3PersonalTaskDebuggers: held,
      holdPersonalTaskDebugger: () => { held.set("7", { arm: () => undefined }); },
      chrome: { debugger: {
        attach: async () => { calls.push("attach"); },
        onEvent: {},
        sendCommand: async (_: unknown, method: string) => { calls.push(method); started.resolve(); return enabled.promise; },
      } },
    });
    for (const name of ["borrowPersonalDebugger", "attachGuardedDebugger"]) vm.runInContext(extractFunction(serviceWorker, name), ctx);
    const attach = vm.runInContext("attachGuardedDebugger", ctx) as (target: { tabId: number }) => Promise<boolean>;
    const first = attach({ tabId: 7 });
    await started.promise;
    let reused = false;
    const second = attach({ tabId: 7 }).then(value => { reused = true; return value; });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(reused).toBe(false);
      expect(calls).toEqual(["attach", "Page.enable"]);
    } finally {
      enabled.resolve();
      await Promise.all([first, second]);
    }
    expect(reused).toBe(true);
    expect(transitions.size).toBe(0);
  });

  it.each([false, true])("retires its own debugger after failed Page.enable (detach fails=%s)", async (failDetach) => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const calls: string[] = [];
    const transitions = new Map();
    const held = new Map();
    let attached = false;
    let failSetup = true;
    const ctx = vm.createContext({
      setTimeout, clearTimeout,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      __mcpV3PersonalDebuggerTransitions: transitions, __mcpV3PersonalTaskDebuggers: held,
      holdPersonalTaskDebugger: () => { held.set("7", { arm: () => undefined }); },
      chrome: { debugger: {
        attach: async () => {
          calls.push("attach");
          if (attached) throw new Error("duplicate attach");
          attached = true;
        },
        detach: async () => { calls.push("detach"); if (failDetach) throw new Error("detach failed"); attached = false; },
        onEvent: {},
        sendCommand: async (_: unknown, method: string) => {
          calls.push(method);
          if (failSetup) throw new Error("setup failed");
        },
      } },
    });
    for (const name of ["borrowPersonalDebugger", "attachGuardedDebugger"]) vm.runInContext(extractFunction(serviceWorker, name), ctx);
    const attach = vm.runInContext("attachGuardedDebugger", ctx) as (target: { tabId: number }) => Promise<boolean>;
    await expect(attach({ tabId: 7 })).rejects.toMatchObject({ code: failDetach ? "EXECUTION_STATE_INVALID" : "BROWSER_CAPABILITY_UNSUPPORTED" });
    expect(calls).toEqual(["attach", "Page.enable", "detach"]);
    if (failDetach) {
      expect(held.get("7").ready).toBe(false);
      await expect(attach({ tabId: 7 })).rejects.toMatchObject({ code: "EXECUTION_STATE_INVALID" });
      expect(calls).toEqual(["attach", "Page.enable", "detach"]);
      return;
    }
    expect(held.size).toBe(0);
    expect(transitions.size).toBe(0);
    failSetup = false;
    await expect(attach({ tabId: 7 })).resolves.toBe(false);
    expect(calls).toEqual(["attach", "Page.enable", "detach", "attach", "Page.enable"]);
  });

  it("does not detach a debugger after Chrome rejects attach", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const calls: string[] = [];
    const held = new Map();
    const transitions = new Map();
    const ctx = vm.createContext({
      setTimeout, clearTimeout,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      __mcpV3PersonalDebuggerTransitions: transitions, __mcpV3PersonalTaskDebuggers: held,
      chrome: { debugger: {
        attach: async () => { calls.push("attach"); throw new Error("another debugger"); },
        detach: async () => { calls.push("detach"); },
      } },
    });
    for (const name of ["borrowPersonalDebugger", "attachGuardedDebugger"]) vm.runInContext(extractFunction(serviceWorker, name), ctx);
    const attach = vm.runInContext("attachGuardedDebugger", ctx) as (target: { tabId: number }) => Promise<boolean>;
    await expect(attach({ tabId: 7 })).rejects.toMatchObject({ code: "BROWSER_CAPABILITY_UNSUPPORTED" });
    expect(calls).toEqual(["attach"]);
    expect(held.size).toBe(0);
    expect(transitions.size).toBe(0);
  });

  it("retires a debugger whose Page.enable completes after the deadline", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const enabled = deferred<void>();
    const started = deferred<void>();
    const timers = new Map<number, () => void>();
    let timerId = 0;
    const calls: string[] = [];
    const transitions = new Map();
    const held = new Map();
    const ctx = vm.createContext({
      setTimeout: (fn: () => void) => { timers.set(++timerId, fn); return timerId; },
      clearTimeout: (id: number) => timers.delete(id),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      __mcpV3PersonalDebuggerTransitions: transitions, __mcpV3PersonalTaskDebuggers: held,
      holdPersonalTaskDebugger: () => { held.set("7", { arm: () => undefined }); },
      chrome: { debugger: {
        attach: async () => { calls.push("attach"); },
        detach: async () => { calls.push("detach"); },
        onEvent: {},
        sendCommand: async (_: unknown, method: string) => { calls.push(method); started.resolve(); return enabled.promise; },
      } },
    });
    for (const name of ["borrowPersonalDebugger", "attachGuardedDebugger"]) vm.runInContext(extractFunction(serviceWorker, name), ctx);
    const attach = vm.runInContext("attachGuardedDebugger", ctx) as (target: { tabId: number }) => Promise<boolean>;
    const first = attach({ tabId: 7 }).catch((error: { code: string }) => error.code);
    await started.promise;
    const transition = transitions.get("7");
    for (const callback of [...timers.values()]) callback();
    expect(await first).toBe("BROWSER_WORKER_TIMEOUT");
    expect(held.get("7").ready).toBe(false);
    expect(transitions.has("7")).toBe(true);
    enabled.resolve();
    await transition;
    expect(calls).toEqual(["attach", "Page.enable", "detach"]);
    expect(held.size).toBe(0);
    expect(transitions.size).toBe(0);
  });

  it("serializes concurrent debugger attachments on the same Chrome tab", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const calls: string[] = [];
    let finishAttach: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => { finishAttach = resolve; });
    const ctx = vm.createContext({
      Map, Promise, setTimeout: () => 1, clearTimeout: () => undefined,
      chrome: { debugger: {
        attach: () => {
          calls.push("attach");
          if (calls.length !== 1) throw new Error("duplicate Chrome debugger attach");
          return pending;
        },
        detach: async () => undefined,
      } },
    });
    vm.runInContext(`const inFlightRequests = new Map(); const personalTaskDebuggers = new Map();
const personalDebuggerTransitions = new Map();
const personalViewportSessions = new Map(); const personalDialogArms = new Map();
const personalNetworkCaptures = new Map(); const personalRecordings = new Map();
globalThis.__mcpV3PersonalDebuggerTransitions = personalDebuggerTransitions;
globalThis.__mcpV3PersonalTaskDebuggers = personalTaskDebuggers;
globalThis.__mcpV3PersonalViewportSessions = personalViewportSessions;
const PERSONAL_DEBUGGER_IDLE_MS = 600000;`, ctx);
    for (const name of ["borrowPersonalDebugger", "attachGuardedDebugger", "holdPersonalTaskDebugger"]) {
      vm.runInContext(extractFunction(serviceWorker, name), ctx);
    }
    const attach = vm.runInContext("attachGuardedDebugger", ctx) as (target: { tabId: number }) => Promise<boolean>;
    const first = attach({ tabId: 7 });
    const second = attach({ tabId: 7 });
    expect(calls).toEqual(["attach"]);
    finishAttach!();
    expect(await first).toBe(false);
    expect(await second).toBe(false);
    expect(calls).toEqual(["attach"]);
  });

  it("records fresh captures as WebP stills, skips unchanged pages and the user's turn, and ends with the page as it is", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const methods: Array<[string, Record<string, unknown> | undefined]> = [];
    const sent: Array<Record<string, unknown>> = [];
    const decoded: string[] = [];
    const draws: unknown[][] = [];
    const timers = new Map<number, () => void>();
    let nextTimer = 0;
    let attached = 0;
    let detached = 0;
    let handoff: unknown;
    let active = true;
    let page = "white";
    class FakeCanvas {
      constructor(readonly width: number, readonly height: number) {}
      getContext() {
        return { fillStyle: "", fillRect() {}, drawImage: (...args: unknown[]) => { draws.push(args.slice(1)); } };
      }
      async convertToBlob(options: { type: string }) {
        return new Blob([`${options.type} ${this.width}x${this.height} ${decoded.at(-1)}`]);
      }
    }
    const ctx = vm.createContext({
      Map, Promise, Math, Number, String, Uint8Array, Blob, atob, btoa,
      MAX_FULL_PAGE_PIXELS: 40_000_000,
      OffscreenCanvas: FakeCanvas,
      createImageBitmap: async (blob: Blob) => {
        decoded.push(await blob.text());
        return { width: 2000, height: 1125, close() {} };
      },
      setTimeout: (callback: () => void) => {
        nextTimer += 1;
        timers.set(nextTimer, callback);
        return nextTimer;
      },
      clearTimeout: (id: number) => { timers.delete(id); },
      delay: () => new Promise(() => undefined),
      chromeTabIdFrom: (id: string) => Number(id.slice("personal:".length)),
      requireOwnedMetadata: async () => ({}),
      readPersonalHandoff: async () => handoff,
      throwIfAborted: () => undefined,
      cancellationError: () => new Error("cancelled"),
      send: (value: Record<string, unknown>) => { sent.push(value); },
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ id: 7, active }) },
        debugger: {
          attach: async () => { attached += 1; },
          detach: async () => { detached += 1; },
          sendCommand: async (_target: unknown, method: string, params?: Record<string, unknown>) => {
            methods.push([method, params]);
            if (method === "Page.getLayoutMetrics") {
              return { cssVisualViewport: { clientWidth: 1600, clientHeight: 900, pageX: 0, pageY: 40 } };
            }
            return method === "Page.captureScreenshot" ? { data: Buffer.from(page).toString("base64") } : {};
          },
        },
      },
    });
    vm.runInContext("const personalViewportSessions = new Map(); globalThis.__mcpV3PersonalViewportSessions = personalViewportSessions; " +
      "const personalDialogArms = new Map(); globalThis.__mcpV3PersonalDialogArms = personalDialogArms; " +
      "const personalNetworkCaptures = new Map(); globalThis.__mcpV3PersonalNetworkCaptures = personalNetworkCaptures; " +
      "const PERSONAL_RECORDING_FRAME_MS = 200; const personalRecordings = new Map(); " +
      "globalThis.__mcpV3PersonalRecordings = personalRecordings;", ctx);
    for (const name of ["startPersonalRecording", "schedulePersonalRecordingFrame", "capturePersonalRecordingFrame",
      "sendPersonalRecordingFrame", "stopPersonalRecording", "endPersonalRecording", "releasePersonalRecordingDebugger",
      "endAllPersonalRecordings", "cancelPersonalRecording", "personalBase64Bytes", "personalBytesBase64"]) {
      vm.runInContext(extractFunction(serviceWorker, name), ctx);
    }
    const start = vm.runInContext("startPersonalRecording", ctx) as (input: unknown) => Promise<Record<string, unknown>>;
    const stop = vm.runInContext("stopPersonalRecording", ctx) as (input: unknown) => Promise<Record<string, unknown>>;
    const attachDebugger = vm.runInContext("attachGuardedDebugger", ctx) as (target: unknown) => Promise<boolean>;
    const detachDebugger = vm.runInContext("detachGuardedDebugger", ctx) as (target: unknown, attached: boolean) => Promise<void>;
    const tick = async () => {
      for (const [id, callback] of [...timers]) {
        timers.delete(id);
        callback();
      }
      await vm.runInContext("personalRecordings.get('7')?.flight", ctx);
    };
    const frames = () => sent.filter((message) => message.type === "recording-frame")
      .map((message) => Buffer.from(String(message.data), "base64").toString());
    const recordingId = "3f1c2b9a-1111-4222-8333-444455556666";

    await expect(start({ tabId: "personal:7", recordingId: "nope" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(start({ tabId: "personal:7", recordingId })).resolves.toEqual({ tabId: "personal:7", recordingId, active: true });
    await expect(start({ tabId: "personal:7", recordingId })).resolves.toMatchObject({ active: true });
    await expect(start({ tabId: "personal:7", recordingId: "3f1c2b9a-1111-4222-8333-000000000000" }))
      .rejects.toMatchObject({ code: "EXECUTION_STATE_INVALID" });
    expect(attached).toBe(1);
    // The visible page, scaled to fit 1280x720, opens the recording on an even canvas.
    expect(methods.find(([method]) => method === "Page.captureScreenshot")?.[1]).toEqual({
      format: "jpeg", quality: 80, optimizeForSpeed: true,
      fromSurface: true, captureBeyondViewport: false,
    });
    expect(frames()).toEqual(["image/webp 1600x900 white"]);
    expect(sent[0]).toMatchObject({ type: "recording-frame", recordingId });
    expect(draws[0]).toEqual([0, 0, 1600, 900]);

    // Unchanged pages, background tabs and the user's turn add nothing.
    await tick();
    active = false;
    page = "hidden";
    await tick();
    active = true;
    handoff = { reason: "login" };
    page = "password";
    await tick();
    expect(frames()).toEqual(["image/webp 1600x900 white"]);
    handoff = undefined;
    page = "green";
    await tick();
    expect(frames()).toEqual(["image/webp 1600x900 white", "image/webp 1600x900 green"]);

    // A borrowed debugger keeps the recording until its borrower ends.
    expect(await attachDebugger({ tabId: 7 })).toBe(false);
    await expect(stop({ tabId: "personal:7", recordingId })).rejects.toMatchObject({ code: "EXECUTION_STATE_INVALID" });
    await detachDebugger({ tabId: 7 }, false);
    page = "final";
    await expect(stop({ tabId: "personal:7", recordingId })).resolves.toEqual({ tabId: "personal:7", recordingId, active: false });
    expect(frames().at(-1)).toBe("image/webp 1600x900 final");
    expect([attached, detached]).toEqual([1, 1]);
    expect(timers.size).toBe(0);
    await expect(stop({ tabId: "personal:7", recordingId })).resolves.toMatchObject({ active: false });

    // Chrome ending the session tells the bridge; losing the bridge ends every recording.
    await start({ tabId: "personal:7", recordingId, width: 640, height: 360 });
    expect(methods.filter(([method]) => method === "Page.captureScreenshot").at(-1)?.[1])
      .not.toHaveProperty("clip");
    expect(frames().at(-1)).toBe("image/webp 640x360 final");
    vm.runInContext("endPersonalRecording(personalRecordings.get('7'), true)", ctx);
    expect(sent.at(-1)).toEqual({ type: "recording-ended", recordingId });
    await start({ tabId: "personal:7", recordingId });
    vm.runInContext("endAllPersonalRecordings()", ctx);
    await Promise.resolve();
    expect(vm.runInContext("personalRecordings.size", ctx)).toBe(0);
    expect(detached).toBe(2);
    // The bridge cancels only the recording it no longer wants.
    await start({ tabId: "personal:7", recordingId });
    vm.runInContext("cancelPersonalRecording('3f1c2b9a-1111-4222-8333-000000000000')", ctx);
    expect(vm.runInContext("personalRecordings.size", ctx)).toBe(1);
    vm.runInContext(`cancelPersonalRecording("${recordingId}")`, ctx);
    await Promise.resolve();
    expect(vm.runInContext("personalRecordings.size", ctx)).toBe(0);
    expect(detached).toBe(3);
  });

  it("persists mobile viewport, shares network CDP, and resets only the owned tab", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const methods: string[] = [];
    let visibility = "visible";
    let attached = 0;
    let detached = 0;
    const listeners = new Set<Function>();
    const ctx = vm.createContext({
      setTimeout, clearTimeout,
      Date, Map, Promise,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async (id: number) => {
          if (id !== 7) throw new Error("not owned");
          return { url: "https://example.com/", width: 1280, height: 720 };
        } },
        scripting: { executeScript: async () => [{ result: {
          visibility, width: 1536, height: 730, dpr: 1.25, colorScheme: "dark",
          userAgent: "Mozilla/5.0 Chrome/155.0.0.0 Safari/537.36",
        } }] },
        debugger: {
          attach: async () => { attached++; },
          detach: async () => { detached++; },
          onEvent: {
            addListener: (fn: Function) => { listeners.add(fn); },
            removeListener: (fn: Function) => { listeners.delete(fn); },
          },
          sendCommand: async (_target: unknown, method: string) => {
            methods.push(method);
            if (method === "Page.getLayoutMetrics") {
              return { cssVisualViewport: { clientWidth: 1280, clientHeight: 720 } };
            }
            if (method === "Runtime.evaluate") {
              return { result: { value: { dpr: 1.25, dark: true, ua: "Mozilla/5.0 Chrome/155.0.0.0 Safari/537.36", platform: "Win32" } } };
            }
            return {};
          },
        },
      },
    });
    vm.runInContext("const personalViewportSessions = new Map(); globalThis.__mcpV3PersonalViewportSessions = personalViewportSessions; const personalDialogArms = new Map(); globalThis.__mcpV3PersonalDialogArms = personalDialogArms; const personalNetworkCaptures = new Map(); const personalNetworkEntries = new Map(); globalThis.__mcpV3PersonalNetworkCaptures = personalNetworkCaptures;", ctx);
    for (const name of ["borrowPersonalDebugger", "attachGuardedDebugger", "detachGuardedDebugger",
      "resetPersonalViewport", "configurePersonalViewport", "startPersonalNetworkCapture",
      "stopPersonalNetworkCapture"]) {
      vm.runInContext(extractFunction(serviceWorker, name), ctx);
    }
    const setViewport = vm.runInContext("configurePersonalViewport", ctx) as
      (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
    const attachDebugger = vm.runInContext("attachGuardedDebugger", ctx) as
      (input: Record<string, unknown>) => Promise<boolean>;
    const detachDebugger = vm.runInContext("detachGuardedDebugger", ctx) as
      (input: Record<string, unknown>, attached: boolean) => Promise<void>;
    const startNetwork = vm.runInContext("startPersonalNetworkCapture", ctx) as
      (tabId: number, input: Record<string, unknown>) => Promise<void>;
    const stopNetwork = vm.runInContext("stopPersonalNetworkCapture", ctx) as
      (tabId: number) => Promise<void>;
    visibility = "hidden";
    await expect(setViewport({ tabId: "personal:7", preset: "mobile" }))
      .rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
    expect(attached).toBe(0);
    expect(methods).toHaveLength(0);
    visibility = "visible";
    await expect(setViewport({ tabId: "personal:7", preset: "mobile", colorScheme: "dark" }))
      .resolves.toMatchObject({ width: 375, height: 812, deviceScaleFactor: 3,
        touch: true, mobile: true, colorScheme: "dark", emulated: true });
    expect(attached).toBe(1);
    expect(await attachDebugger({ tabId: 7 })).toBe(false);
    await detachDebugger({ tabId: 7 }, false);
    await startNetwork(7, { captureHeaders: false, captureBodies: false });
    expect(attached).toBe(1);
    await stopNetwork(7);
    expect(detached).toBe(0);
    expect(methods).toContain("Emulation.setDeviceMetricsOverride");
    expect(methods).toContain("Network.enable");
    // The reset result must satisfy the strict viewport result contract.
    await expect(setViewport({ tabId: "personal:7", preset: "reset" }))
      .resolves.toEqual({ tabId: "personal:7", width: 1536, height: 730,
        deviceScaleFactor: 1.25, colorScheme: "dark", emulated: false, mobile: false, touch: false,
        userAgent: "Mozilla/5.0 Chrome/155.0.0.0 Safari/537.36" });
    expect(methods).toContain("Emulation.clearDeviceMetricsOverride");
    expect(detached).toBe(1);
    expect(listeners.size).toBe(0);
    expect(vm.runInContext("personalViewportSessions.size", ctx)).toBe(0);
  });

  it("reports the measured CSS viewport on reset and refuses an unsized page", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    let width = 0;
    const context = vm.createContext({
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ width: 1366, height: 768 }) },
        scripting: { executeScript: async () => [{ result: {
          width, height: width ? 730 : 0, dpr: 1.25, userAgent: "Chrome", colorScheme: "dark",
        } }] },
      },
    });
    vm.runInContext("const personalViewportSessions = new Map();", context);
    vm.runInContext(extractFunction(serviceWorker, "resetPersonalViewport"), context);
    const reset = vm.runInContext("resetPersonalViewport", context) as (id: number) => Promise<unknown>;
    await expect(reset(7)).rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
    width = 1536;
    await expect(reset(7)).resolves.toMatchObject({ width: 1536, height: 730, deviceScaleFactor: 1.25, emulated: false });
    width = 0;
    await expect((reset as (id: number, tabId?: string, measure?: boolean) => Promise<unknown>)(7, undefined, false)).resolves.toBeUndefined();
  });

  it("resizes a real window only after moving a shared owned tab into its own window", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const calls: Array<[string, unknown]> = [];
    let windowId = 1;
    let tabCount = 3;
    let pageWidth = 1280;
    let unsized = false;
    const resets: number[] = [];
    const regrouped: unknown[][] = [];
    const pendingMcpTabs = new Set<number>();
    const ctx = vm.createContext({
      Map, Promise,
      pendingMcpTabs,
      regroupMovedPersonalTab: async (...args: unknown[]) => {
        regrouped.push([...args, pendingMcpTabs.has(7)]);
      },
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      delay: async () => undefined,
      resetPersonalViewport: async (chromeTabId: number) => {
        resets.push(chromeTabId);
        vm.runInContext("personalViewportSessions.clear()", ctx);
      },
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ id: 7, windowId, groupId: windowId === 1 ? 40 : 41, url: "https://example.com/" }) },
        windows: {
          get: async (id: number, options: unknown) => {
            calls.push(["get", { id, options }]);
            return { id, type: "normal", tabs: Array.from({ length: tabCount }, (_, index) => ({ id: index })) };
          },
          create: async (options: Record<string, unknown>) => {
            calls.push(["create", options]);
            windowId = 2;
            tabCount = 1;
            return { id: 2 };
          },
          update: async (id: number, options: Record<string, unknown>) => {
            calls.push(["update", { id, ...options }]);
            pageWidth = Number(options.width) - 16;
            return { id, width: options.width, height: options.height };
          },
        },
        scripting: {
          executeScript: async () => [{ result: {
            visibility: "visible", width: unsized ? 0 : pageWidth, height: unsized ? 0 : 600, dpr: 1.5, userAgent: "Mozilla/5.0 Chrome/155.0.0.0",
            touch: false, colorScheme: "light",
          } }],
        },
      },
    });
    vm.runInContext("const personalViewportSessions = new Map([['7', { borrowers: 0 }]]);", ctx);
    for (const name of ["resizePersonalWindow", "configurePersonalViewport"]) {
      vm.runInContext(extractFunction(serviceWorker, name), ctx);
    }
    const setViewport = vm.runInContext("configurePersonalViewport", ctx) as
      (input: Record<string, unknown>) => Promise<Record<string, unknown>>;

    await expect(setViewport({ tabId: "personal:7", preset: "window", width: 900, height: 700 }))
      .resolves.toEqual({
        tabId: "personal:7", width: 884, height: 600, deviceScaleFactor: 1.5, mobile: false, touch: false,
        colorScheme: "light", userAgent: "Mozilla/5.0 Chrome/155.0.0.0", emulated: false,
        window: { width: 900, height: 700 },
      });
    expect(resets).toEqual([7]);
    expect(calls).toEqual([
      ["get", { id: 1, options: { populate: true } }],
      ["create", { tabId: 7, focused: false, state: "normal", width: 900, height: 700 }],
      ["update", { id: 2, state: "normal", width: 900, height: 700 }],
    ]);
    // The move is MCP's own: the tab is regrouped in its new window, not released.
    expect(regrouped).toEqual([[7, 40, 2, true]]);
    expect(pendingMcpTabs.size).toBe(0);

    calls.length = 0;
    await expect(setViewport({ tabId: "personal:7", preset: "window", width: 1024, height: 768 }))
      .resolves.toMatchObject({ width: 1008, window: { width: 1024, height: 768 } });
    expect(calls.map(([kind]) => kind)).toEqual(["get", "update"]);
    expect(resets).toEqual([7]);
    unsized = true;
    await expect(setViewport({ tabId: "personal:7", preset: "window", width: 1024, height: 768 }))
      .rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
  });

  it("observes, inspects and responds to Chrome JavaScript dialogs without blind acceptance", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const listeners = new Set<(source: { tabId: number }, method: string, params: Record<string, unknown>) => void>();
    const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let deadline: (() => void) | undefined;
    const ctx = vm.createContext({
      Date,
      setTimeout: (fn: () => void) => { deadline = fn; return 10; },
      clearTimeout: () => { deadline = undefined; },
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async () => ({ url: "https://example.com/" }) },
        debugger: {
          onEvent: {
            addListener: (fn: (source: { tabId: number }, method: string, params: Record<string, unknown>) => void) => { listeners.add(fn); },
            removeListener: (fn: (source: { tabId: number }, method: string, params: Record<string, unknown>) => void) => { listeners.delete(fn); },
          },
          attach: async () => { sent.push({ method: "attach" }); },
          detach: async () => { sent.push({ method: "detach" }); },
          sendCommand: async (_target: unknown, method: string, params?: Record<string, unknown>) => {
            sent.push({ method, ...(params ? { params } : {}) });
          },
        },
      },
    });
    vm.runInContext("const personalDialogArms = new Map(); const personalNetworkCaptures = new Map(); globalThis.__mcpV3PersonalDialogArms = personalDialogArms;", ctx);
    for (const fn of ["borrowPersonalDebugger", "attachGuardedDebugger", "detachGuardedDebugger",
      "finalizePersonalDialog", "observePersonalDialog"]) vm.runInContext(extractFunction(serviceWorker, fn), ctx);
    const dialog = vm.runInContext("observePersonalDialog", ctx) as
      (args: Record<string, unknown>) => Promise<{ state: string; message?: string; dialogType?: string }>;
    await expect(dialog({ tabId: "personal:7", action: "arm" })).resolves.toMatchObject({ state: "armed" });
    for (const emit of listeners) emit({ tabId: 7 }, "Page.javascriptDialogOpening", {
      type: "confirm", message: "Delete everything?",
    });
    expect(await dialog({ tabId: "personal:7", action: "inspect" }))
      .toMatchObject({ state: "open", dialogType: "confirm", message: "Delete everything?" });
    await expect(dialog({ tabId: "personal:7", action: "respond",
      response: "accept", expectedMessage: "Different dialog" }))
      .rejects.toMatchObject({ code: "BROWSER_CONFIRMATION_INVALID" });
    expect(sent.some((call) => call.method === "Page.handleJavaScriptDialog")).toBe(false);
    await expect(dialog({ tabId: "personal:7", action: "respond",
      response: "dismiss", expectedMessage: "Delete everything?" }))
      .resolves.toMatchObject({ state: "idle" });
    expect(sent.filter((call) => call.method === "Page.handleJavaScriptDialog")).toEqual([{
      method: "Page.handleJavaScriptDialog", params: { accept: false },
    }]);
    expect(sent.filter((call) => call.method === "detach")).toHaveLength(1);
    expect(listeners.size).toBe(0);

    await dialog({ tabId: "personal:7", action: "arm" });
    for (const emit of listeners) emit({ tabId: 7 }, "Page.javascriptDialogOpening", {
      type: "prompt", message: "Name?",
    });
    const expire = deadline!;
    expire();
    await Promise.resolve();
    await Promise.resolve();
    expect(sent.filter((call) => call.method === "Page.handleJavaScriptDialog")).toHaveLength(2);
    expect(sent.filter((call) => call.method === "Page.handleJavaScriptDialog").at(-1)?.params)
      .toEqual({ accept: false });
  });

  it("captures and sanitizes CDP console on the MCP-owned Chrome tab with filters and cleanup", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const listeners = new Set<(source: { tabId: number }, name: string, args: unknown) => void>();
    const commands: string[] = [];
    const session = new Map<string, unknown>();
    const context = vm.createContext({
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      cancellationError: () => new Error("cancelled"),
      setTimeout: (fn: () => void, ms: number) => ms === 8000 ? setTimeout(fn, ms) : (fn(), 1), clearTimeout,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      sanitizePersonalDiagnosticText,
      chrome: {
        storage: { session: {
          get: async (key: string) => (session.has(key) ? { [key]: session.get(key) } : {}),
          set: async (value: Record<string, unknown>) => {
            for (const [key, item] of Object.entries(value)) session.set(key, JSON.parse(JSON.stringify(item)));
          },
          remove: async (key: string) => { session.delete(key); },
        } },
        debugger: {
          onEvent: {
            addListener(fn: (source: { tabId: number }, name: string, args: unknown) => void) { listeners.add(fn); },
            removeListener(fn: (source: { tabId: number }, name: string, args: unknown) => void) { listeners.delete(fn); },
          },
          attach: async () => { commands.push("attach"); },
          detach: async () => { commands.push("detach"); },
          sendCommand: async (_target: unknown, method: string) => {
            commands.push(method);
            if (method === "Runtime.enable") {
              for (const listener of listeners) {
                listener({ tabId: 999 }, "Runtime.consoleAPICalled", { type: "error", timestamp: 1, args: [{ value: "wrong tab" }] });
                listener({ tabId: 7 }, "Runtime.consoleAPICalled", { type: "log", timestamp: 2, args: [{ value: "ordinary event" }] });
                listener({ tabId: 7 }, "Runtime.consoleAPICalled", { type: "error", timestamp: 3, args: [{ value: "Authorization: Bearer hidden-key" }] });
                listener({ tabId: 7 }, "Runtime.exceptionThrown", { timestamp: 4, exceptionDetails: { text: "TypeError: failed" } });
              }
            }
            return {};
          },
        },
      },
    });
    vm.runInContext("const personalConsoleEntries = new Map();" +
      " const PERSONAL_CONSOLE_STORAGE_PREFIX = 'mcpV3PersonalConsole:'; const PERSONAL_CONSOLE_MAX_ENTRIES = 500;", context);
    for (const name of ["loadPersonalConsoleHistory", "savePersonalConsoleHistory", "clearPersonalConsoleHistory",
      "collectPersonalConsole", "readPersonalConsole"]) {
      vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    const consoleRead = vm.runInContext("readPersonalConsole", context) as (input: unknown) => Promise<Record<string, unknown>>;
    const result = await consoleRead({ tabId: "personal:7", onlyErrors: true, pattern: "Authorization|TypeError", limit: 1, clear: true });
    expect(result).toMatchObject({ tabId: "personal:7", truncated: true });
    expect(result.text).toContain("Authorization: [redacted]");
    expect(JSON.stringify(result)).not.toContain("hidden-key");
    expect(JSON.stringify(result)).not.toContain("ordinary event");
    expect(commands).toEqual(["attach", "Runtime.enable", "Log.enable", "detach"]);
    expect(listeners.size).toBe(0);
    expect(vm.runInContext("personalConsoleEntries.size", context)).toBe(0);
    expect(session.size).toBe(0);
    await expect(consoleRead({ tabId: "personal:7", pattern: "[" }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("keeps a deduplicated console history across reads, worker restarts and MCP navigations", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const listeners = new Set<(source: { tabId: number }, name: string, args: unknown) => void>();
    const session = new Map<string, unknown>();
    let documentMessages: Array<{ type: string; timestamp: number; text: string }> = [
      { type: "error", timestamp: 10, text: "first page failed" },
      { type: "log", timestamp: 11, text: "first page ready" },
    ];
    const chrome = {
      storage: { session: {
        get: async (key: string) => (session.has(key) ? { [key]: session.get(key) } : {}),
        set: async (value: Record<string, unknown>) => {
          for (const [key, item] of Object.entries(value)) session.set(key, JSON.parse(JSON.stringify(item)));
        },
        remove: async (key: string) => { session.delete(key); },
      } },
      debugger: {
        onEvent: {
          addListener(fn: (source: { tabId: number }, name: string, args: unknown) => void) { listeners.add(fn); },
          removeListener(fn: (source: { tabId: number }, name: string, args: unknown) => void) { listeners.delete(fn); },
        },
        attach: async () => undefined,
        detach: async () => undefined,
        sendCommand: async (_target: unknown, method: string) => {
          if (method === "Runtime.enable") {
            for (const listener of listeners) {
              for (const message of documentMessages) {
                listener({ tabId: 7 }, "Runtime.consoleAPICalled",
                  { type: message.type, timestamp: message.timestamp, args: [{ value: message.text }] });
              }
            }
          }
          return {};
        },
      },
    };
    const worker = () => {
      const context = vm.createContext({
        chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}), throwIfAborted: () => undefined,
        cancellationError: () => new Error("cancelled"), setTimeout: (fn: () => void, ms: number) => ms === 8000 ? setTimeout(fn, ms) : (fn(), 1), clearTimeout,
        coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
        sanitizePersonalDiagnosticText, chrome,
      });
      vm.runInContext("const personalConsoleEntries = new Map();" +
        " const PERSONAL_CONSOLE_STORAGE_PREFIX = 'mcpV3PersonalConsole:'; const PERSONAL_CONSOLE_MAX_ENTRIES = 500;", context);
      for (const name of ["loadPersonalConsoleHistory", "savePersonalConsoleHistory", "clearPersonalConsoleHistory",
        "hasPersonalConsoleHistory", "collectPersonalConsole", "preservePersonalConsole", "readPersonalConsole"]) {
        vm.runInContext(extractFunction(serviceWorker, name), context);
      }
      return {
        read: vm.runInContext("readPersonalConsole", context) as (input: unknown) => Promise<{ text: string }>,
        preserve: vm.runInContext("preservePersonalConsole", context) as (tabId: number) => Promise<void>,
      };
    };

    const first = worker();
    await first.preserve(7);
    expect(session.size).toBe(0);
    expect((await first.read({ tabId: "personal:7" })).text).toBe("[error] first page failed\n[info] first page ready");
    expect((await first.read({ tabId: "personal:7" })).text).toBe("[error] first page failed\n[info] first page ready");
    documentMessages.push({ type: "warning", timestamp: 12, text: "late warning" });
    await first.preserve(7);
    documentMessages = [{ type: "error", timestamp: 20, text: "second page failed" }];

    const restarted = worker();
    expect((await restarted.read({ tabId: "personal:7", level: "warning" })).text)
      .toBe("[error] first page failed\n[warning] late warning\n[error] second page failed");
    await restarted.read({ tabId: "personal:7", clear: true });
    expect(session.size).toBe(0);
  });

  it.each(["success", "capture failure", "start rejection", "stop failure", "cancel", "local success", "local navigation"])(
    "scopes hidden screenshot compositor lifecycle: %s", async scenario => {
      const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
      const calls: string[] = [];
      const acknowledgements: number[] = [];
      const listeners = new Set<(source: {tabId: number; sessionId?: string}, method: string, params: {sessionId: number}) => void>();
      const held = new Map([["7", { arm: () => undefined }]]);
      const controller = new AbortController();
      const navigationListeners = new Set<(event: { tabId: number; frameId: number }) => void>();
      const localGrant = { url: "file:///C:/preview.html", documentId: "doc-1" };
      const context = vm.createContext({
        MAX_FULL_PAGE_PIXELS: 40_000_000, MAX_SCREENSHOT_BASE64_CHARS: 3_000_000,
        setTimeout, clearTimeout, chromeTabIdFrom: () => 7,
        requireOwnedMetadata: async () => scenario.startsWith("local") ? { localHtmlGrant: localGrant } : ({}),
        throwIfAborted: (signal?: AbortSignal) => { if (signal?.aborted) throw Object.assign(new Error("cancelled"), { code: "OPERATION_CANCELLED" }); },
        cancellationError: () => Object.assign(new Error("cancelled"), { code: "OPERATION_CANCELLED" }),
        coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
        crypto: { randomUUID: () => "example" }, base64ByteLength: () => 3,
        __mcpV3PersonalTaskDebuggers: held, __mcpV3PersonalPendingInput: new Map(),
        releasePersonalTaskDebugger: async () => { calls.push("retire"); held.clear(); return true; },
        chrome: { webNavigation: { onCommitted: {
          addListener: (fn: typeof navigationListeners extends Set<infer T> ? T : never) => navigationListeners.add(fn),
          removeListener: (fn: typeof navigationListeners extends Set<infer T> ? T : never) => navigationListeners.delete(fn),
        } }, debugger: {
          onEvent: { addListener: (fn: typeof listeners extends Set<infer T> ? T : never) => listeners.add(fn),
            removeListener: (fn: typeof listeners extends Set<infer T> ? T : never) => listeners.delete(fn) },
          sendCommand: async (_target: unknown, method: string, params?: {sessionId: number; expression?: string}) => {
            calls.push(method);
            if (method === "Runtime.evaluate") return { result: { value: params?.expression === "window.devicePixelRatio" ? 1 : "hidden" } };
            if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
            if (method === "Page.startScreencast") {
              if (scenario === "start rejection") throw new Error("already active");
              for (const listener of listeners) {
                listener({ tabId: 8 }, "Page.screencastFrame", { sessionId: 1 });
                listener({ tabId: 7, sessionId: "nested" }, "Page.screencastFrame", { sessionId: 2 });
                listener({ tabId: 7 }, "Page.screencastFrame", { sessionId: 3 });
              }
            }
            if (method === "Page.screencastFrameAck") acknowledgements.push(params!.sessionId);
            if (method === "Page.captureScreenshot") {
              if (scenario === "capture failure") throw new Error("capture failed");
              if (scenario === "cancel") controller.abort();
              if (scenario === "local navigation") for (const listener of navigationListeners) listener({ tabId: 7, frameId: 0 });
              return { data: "AQID" };
            }
            if (method === "Page.stopScreencast" && scenario === "stop failure") throw new Error("stop failed");
            return {};
          },
        } },
      });
      vm.runInContext(extractFunction(serviceWorker, "screenshot"), context);
      const screenshot = vm.runInContext("screenshot", context) as (input: unknown, signal: AbortSignal) => Promise<unknown>;
      const result = screenshot({ tabId: "personal:7" }, controller.signal);
      if (scenario === "success" || scenario === "local success") await expect(result).resolves.toMatchObject({ sizeBytes: 3 });
      else if (scenario === "local navigation") await expect(result).rejects.toMatchObject({ code: "ACTION_BLOCKED_BY_POLICY" });
      else if (scenario === "stop failure") await expect(result).rejects.toMatchObject({ code: "EXECUTION_STATE_INVALID" });
      else if (scenario === "cancel") await expect(result).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
      else await expect(result).rejects.toBeDefined();
      expect(acknowledgements).toEqual(scenario === "start rejection" ? [] : [3]);
      expect(listeners.size).toBe(0);
      expect(navigationListeners.size).toBe(0);
      expect(calls.filter(call => call === "Page.stopScreencast")).toHaveLength(scenario === "start rejection" ? 0 : 1);
      // Cancellation after dispatch follows the existing interrupted-command
      // recovery path, retiring the task debugger even after a confirmed stop.
      expect(calls.includes("retire")).toBe(scenario === "stop failure" || scenario === "cancel");
      if (scenario !== "start rejection") {
        expect(calls.indexOf("Page.screencastFrameAck")).toBeLessThan(calls.indexOf("Page.captureScreenshot"));
        expect(calls.indexOf("Page.captureScreenshot")).toBeLessThan(calls.indexOf("Page.stopScreencast"));
      }
    },
  );

  it("bounds screenshot recovery when the exact debugger detach also stalls", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const capture = deferred<unknown>();
    const captureStarted = deferred<void>();
    const detach = deferred<boolean>();
    const detachStarted = deferred<void>();
    const fences = new Map();
    const held = new Map([["7", { arm: () => undefined }]]);
    const timers = new Map<number, () => void>();
    let nextTimer = 0;
    const context = vm.createContext({
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      setTimeout: (fn: () => void) => { timers.set(++nextTimer, fn); return nextTimer; },
      clearTimeout: (id: number) => timers.delete(id),
      __mcpV3PersonalPendingInput: fences,
      __mcpV3PersonalTaskDebuggers: held,
      releasePersonalTaskDebugger: async () => { detachStarted.resolve(); return detach.promise; },
      chrome: { debugger: { sendCommand: async (_: unknown, method: string) => {
        if (method === "Page.captureScreenshot") { captureStarted.resolve(); return capture.promise; }
        if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
        if (method === "Runtime.evaluate") return { result: { value: 1 } };
        return {};
      } } },
    });
    vm.runInContext(extractConst(serviceWorker, "MAX_SCREENSHOT_BASE64_CHARS"), context);
    vm.runInContext(extractFunction(serviceWorker, "screenshot"), context);
    const screenshot = vm.runInContext("screenshot", context) as (input: unknown) => Promise<unknown>;
    const result = screenshot({ tabId: "personal:7" }).catch((error: { code: string }) => error.code);
    await Promise.race([captureStarted.promise, result.then(code => {
      throw new Error("Screenshot ended before starting capture: " + code);
    })]);
    for (const callback of [...timers.values()]) callback();
    await detachStarted.promise;
    for (const callback of [...timers.values()]) callback();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(Promise.race([result, new Promise(resolve => { timer = setTimeout(() => resolve("stuck"), 300); })]))
        .resolves.toBe("BROWSER_WORKER_TIMEOUT");
      expect(fences.has("7")).toBe(true);
      detach.resolve(true);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(fences.has("7")).toBe(false);
    } finally {
      if (timer) clearTimeout(timer);
      detach.resolve(true);
      capture.resolve({});
      await result;
    }
  });

  it("bounds a lost hover acknowledgement without replaying movement", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const move = deferred<unknown>();
    const started = deferred<void>();
    const events: string[] = [];
    const held = new Map([["7", { arm: () => undefined }]]);
    const fences = new Map();
    const context = vm.createContext({
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      probeGuardedElement: () => undefined,
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      setTimeout, clearTimeout,
      __mcpV3PersonalPendingInput: fences, __mcpV3PersonalTaskDebuggers: held,
      releasePersonalTaskDebugger: async () => { events.push("retire"); held.clear(); return true; },
      chrome: {
        scripting: { executeScript: async () => [{ result: { x: 20, y: 25 } }] },
        debugger: { sendCommand: async (_: unknown, _method: string, params: { type: string }) => {
          events.push(params.type); started.resolve(); return move.promise;
        } },
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "hover"), context);
    const hover = vm.runInContext("hover", context) as (input: unknown, signal: AbortSignal) => Promise<unknown>;
    const controller = new AbortController();
    const result = hover({ tabId: "personal:7", ref: "target",
      guard: { url: "https://example.com/", ref: "target" } }, controller.signal)
      .catch((error: { code: string }) => error.code);
    await started.promise;
    controller.abort("deadline");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(Promise.race([result, new Promise(resolve => { timer = setTimeout(() => resolve("stuck"), 300); })]))
        .resolves.toBe("EXECUTION_OUTCOME_UNKNOWN");
      expect(events).toEqual(["mouseMoved", "retire"]);
      expect(fences.size).toBe(0);
    } finally {
      if (timer) clearTimeout(timer);
      move.resolve({});
      await result;
    }
  });

  it("releases a stuck screenshot capture and permits the next queued operation", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const captureStarted = deferred<void>();
    const capture = deferred<unknown>();
    const events: string[] = [];
    const timers = new Map<number, () => void>();
    let nextTimer = 0;
    const held = new Map([["7", { arm: () => undefined }]]);
    const context = vm.createContext({
      chromeTabIdFrom: () => 7, requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      cancellationError: () => Object.assign(new Error("cancelled"), { code: "OPERATION_CANCELLED" }),
      setTimeout: (callback: () => void) => { timers.set(++nextTimer, callback); return nextTimer; },
      clearTimeout: (id: number) => timers.delete(id),
      __mcpV3PersonalTaskDebuggers: held,
      __mcpV3PersonalPendingInput: new Map(),
      releasePersonalTaskDebugger: async () => { events.push("release"); held.clear(); return true; },
      chrome: { debugger: {
        sendCommand: async (_target: unknown, method: string) => {
          if (method === "Page.captureScreenshot") {
            events.push("capture");
            captureStarted.resolve();
            return capture.promise;
          }
          if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
          if (method === "Runtime.evaluate") return { result: { value: 1 } };
          return {};
        },
      } },
    });
    vm.runInContext("const mutationQueues = new Map();", context);
    vm.runInContext(extractConst(serviceWorker, "MAX_SCREENSHOT_BASE64_CHARS"), context);
    vm.runInContext(extractFunction(serviceWorker, "screenshot"), context);
    vm.runInContext(extractFunction(serviceWorker, "enqueueMutation"), context);
    const screenshot = vm.runInContext("screenshot", context) as (input: unknown, signal: AbortSignal) => Promise<unknown>;
    const enqueue = vm.runInContext("enqueueMutation", context) as <T>(key: string, work: () => Promise<T>) => Promise<T>;
    const signal = new AbortController();
    const first = enqueue("tab:personal:7", () => screenshot({ tabId: "personal:7" }, signal.signal));
    const result = first.catch((error: { code: string }) => error.code);
    await Promise.race([captureStarted.promise, result.then(code => {
      throw new Error("Screenshot ended before starting capture: " + code);
    })]);
    const second = enqueue("tab:personal:7", async () => { events.push("next"); return "ready"; });
    for (const callback of [...timers.values()]) callback();
    // The CDP capture itself never settles until after the queue recovers.
    let safetyTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(Promise.race([result, new Promise(resolve => { safetyTimer = setTimeout(() => resolve("stuck"), 300); })]))
        .resolves.toBe("BROWSER_WORKER_TIMEOUT");
      await expect(second).resolves.toBe("ready");
      expect(events).toEqual(["capture", "release", "next"]);
      expect(timers.size).toBe(0);
    } finally {
      if (safetyTimer) clearTimeout(safetyTimer);
      capture.resolve({});
    }
  });

  it("captures bounded regions at the requested CSS or device resolution without double scaling DPR", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const commands: Array<{ name: string; params: Record<string, unknown> }> = [];
    let viewportWidth = 800;
    let pageX = 32;
    let pageY = 80;
    let contentHeight = 1800;
    let bitmapWidth = 1630; // the native surface includes a scrollbar
    const draws: unknown[][] = [];
    let bitmapsClosed = 0;
    class FakeCanvas {
      constructor(readonly width: number, readonly height: number) {}
      getContext() {
        return { drawImage: (_bitmap: unknown, ...coords: unknown[]) => { draws.push(coords); } };
      }
      async convertToBlob() { return new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }); }
    }
    const context = vm.createContext({
      Blob, Uint8Array, atob, btoa, OffscreenCanvas: FakeCanvas,
      createImageBitmap: async () => ({ width: bitmapWidth, height: 1200,
        close: () => { bitmapsClosed += 1; } }),
      MAX_FULL_PAGE_PIXELS: 40_000_000,
      MAX_SCREENSHOT_BASE64_CHARS: 3_000_000,
      setTimeout, clearTimeout,
      chromeTabIdFrom: () => 7,
      requireOwnedMetadata: async () => ({}),
      throwIfAborted: () => undefined,
      crypto: { randomUUID: () => "example" },
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      base64ByteLength: () => 3,
      chrome: { debugger: {
        attach: async () => undefined, detach: async () => undefined,
        sendCommand: async (_target: unknown, name: string, params: Record<string, unknown>) => {
          commands.push({ name, params });
          if (name === "Page.getLayoutMetrics") return {
            cssVisualViewport: { clientWidth: viewportWidth, clientHeight: 600, pageX, pageY },
            cssContentSize: { width: 800, height: contentHeight },
          };
          if (name === "Runtime.evaluate") return { result: { value: 2 } };
          if (name === "Page.captureScreenshot") return { data: "AQID" };
          return {};
        },
      } },
    });
    for (const fn of ["personalBase64Bytes", "personalBytesBase64", "rasterPersonalScreenshot", "screenshot"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    const screenshot = vm.runInContext("screenshot", context) as (args: unknown) => Promise<unknown>;
    await expect(screenshot({
      tabId: "personal:7",
      region: { x: 10, y: 20, width: 200, height: 100 },
      scale: "device",
    })).resolves.toMatchObject({ sizeBytes: 3, mimeType: "image/jpeg" });
    expect(commands.find((c) => c.name === "Page.captureScreenshot")?.params).not.toHaveProperty("clip");
    expect(draws.at(-1)).toEqual([20, 40, 400, 200, 0, 0, 400, 200]);
    commands.length = 0;
    await screenshot({ tabId: "personal:7", region: { x: 10, y: 20, width: 200, height: 100 }, scale: "css" });
    expect(commands.find((c) => c.name === "Page.captureScreenshot")?.params).not.toHaveProperty("clip");
    expect(draws.at(-1)).toEqual([20, 40, 400, 200, 0, 0, 200, 100]);
    commands.length = 0;
    await screenshot({ tabId: "personal:7", region: { x: 10, y: 20, width: 200, height: 100 }, zoom: 3 });
    expect(commands.find((c) => c.name === "Page.captureScreenshot")?.params).not.toHaveProperty("clip");
    expect(draws.at(-1)).toEqual([20, 40, 400, 200, 0, 0, 600, 300]);
    commands.length = 0;
    await expect(screenshot({
      tabId: "personal:7",
      region: { x: 780, y: 30, width: 50, height: 100 },
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(commands.some((c) => c.name === "Page.captureScreenshot")).toBe(false);

    // Zoom magnifies the captured bitmap, without changing the page's surface.
    await screenshot({ tabId: "personal:7", region: { x: 10, y: 20, width: 200, height: 100 }, scale: "device", zoom: 3 });
    expect(commands.find((c) => c.name === "Page.captureScreenshot")?.params).not.toHaveProperty("clip");
    expect(draws.at(-1)).toEqual([20, 40, 400, 200, 0, 0, 1200, 600]);
    commands.length = 0;
    await expect(screenshot({ tabId: "personal:7", region: { x: 0, y: 0, width: 800, height: 600 },
      scale: "device", zoom: 8 }))
      .rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    await expect(screenshot({ tabId: "personal:7", zoom: 2 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(commands.some((c) => c.name === "Page.captureScreenshot")).toBe(false);
    await screenshot({ tabId: "personal:7" });
    expect(commands.find((c) => c.name === "Page.captureScreenshot")?.params).not.toHaveProperty("clip");
    expect(draws.at(-1)).toEqual([0, 0, 1600, 1200, 0, 0, 800, 600]);
    commands.length = 0;
    const drawCount = draws.length;
    await screenshot({ tabId: "personal:7", scale: "device" });
    expect(commands.find((c) => c.name === "Page.captureScreenshot")?.params).not.toHaveProperty("clip");
    expect(draws).toHaveLength(drawCount);
    commands.length = 0;
    await screenshot({ tabId: "personal:7", fullPage: true });
    expect(commands.find((c) => c.name === "Page.captureScreenshot")?.params).toMatchObject({
      clip: { x: 0, y: 0, width: 800, height: 1800, scale: 0.5 },
    });
    commands.length = 0;
    await screenshot({ tabId: "personal:7", fullPage: true, scale: "device" });
    expect(commands.find((c) => c.name === "Page.captureScreenshot")?.params).toMatchObject({
      clip: { x: 0, y: 0, width: 800, height: 1800, scale: 1 },
    });
    commands.length = 0;
    pageX = 0; pageY = 0; contentHeight = 600;
    await screenshot({ tabId: "personal:7", fullPage: true });
    expect(commands.find(c => c.name === "Page.captureScreenshot")?.params)
      .toEqual({ format: "jpeg", quality: 80, fromSurface: true, captureBeyondViewport: false });
    expect(draws.at(-1)).toEqual([0, 0, 1600, 1200, 0, 0, 800, 600]);
    expect(bitmapsClosed).toBe(draws.length);
    bitmapWidth = 1500;
    await expect(screenshot({ tabId: "personal:7" })).rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
    expect(bitmapsClosed).toBe(draws.length + 1);
    bitmapWidth = 40_000;
    await expect(screenshot({ tabId: "personal:7" })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    expect(bitmapsClosed).toBe(draws.length + 2);
    viewportWidth = 40_000;
    commands.length = 0;
    await expect(screenshot({ tabId: "personal:7", region: { x: 0, y: 0, width: 100, height: 100 } }))
      .rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    expect(commands.some(c => c.name === "Page.captureScreenshot")).toBe(false);
    viewportWidth = 0;
    for (const options of [{}, { scale: "device" }, { fullPage: true }, { region: { x: 10, y: 20, width: 120, height: 80 } }]) {
      commands.length = 0;
      await expect(screenshot({ tabId: "personal:7", ...options })).rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
      expect(commands.some(c => c.name === "Page.captureScreenshot" || c.name === "Page.startScreencast")).toBe(false);
    }
  });

  it("activates only a verified MCP-owned tab and does not adopt another user's tab", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const updates: number[] = [];
    const context = vm.createContext({
      chromeTabIdFrom: (tabId: string) => Number(tabId.replace("personal:", "")),
      requireOwnedMetadata: async (tabId: number) => {
        if (tabId !== 7) throw Object.assign(new Error("not owned"), { code: "TAB_PROTECTED" });
        return { tabId: "personal:7", taskId: "t-1" };
      },
      throwIfAborted: () => undefined,
      toBrowserTab: (metadata: unknown, tab: unknown) => ({ ...metadata as object, ...tab as object }),
      chrome: {
        tabs: { update: async (tabId: number, options: { active: boolean }) => {
          expect(options).toEqual({ active: true });
          updates.push(tabId);
          return { id: tabId, url: "https://example.test/", active: true };
        } },
      },
    });
    vm.runInContext(extractFunction(serviceWorker, "selectOwnedTab"), context);
    const select = vm.runInContext("selectOwnedTab", context) as (input: unknown) => Promise<unknown>;
    await expect(select({ tabId: "personal:7" })).resolves.toMatchObject({
      tab: { tabId: "personal:7", active: true },
    });
    await expect(select({ tabId: "personal:8" })).rejects.toMatchObject({ code: "TAB_PROTECTED" });
    expect(updates).toEqual([7]);
  });

  it("announces a versioned capability handshake and allows local web targets without removing protected-origin guards", () => {
    const { manifest, serviceWorker } = buildPersonalBrowserExtensionAssets(
      "x".repeat(43),
      3361,
      ["https://private.example.test"],
    );
    const parsedManifest = JSON.parse(manifest) as { version: string; permissions: string[];
      content_security_policy: { extension_pages: string } };
    expect(parsedManifest.version).toBe("1.17.29");
    // Notification icons are data: URLs that Chrome fetches under this policy.
    expect(parsedManifest.content_security_policy.extension_pages)
      .toBe("script-src 'self'; object-src 'self'; connect-src 'self' data: ws://127.0.0.1:3361");
    expect(parsedManifest.permissions).toEqual(expect.arrayContaining(["debugger", "tabGroups", "webNavigation",
      "declarativeNetRequest"]));
    expect(serviceWorker).toContain("protocolVersion: PROTOCOL_VERSION");
    expect(serviceWorker).toContain("capabilities: CAPABILITIES");
    expect(serviceWorker).toContain('"screenshot"');
    expect(serviceWorker).toContain('"tabGroups"');
    expect(serviceWorker).toContain('"sharedScriptAccessV1"');
    expect(serviceWorker).toContain('chrome.tabs.group({ tabIds: chromeTabId');
    expect(serviceWorker).toContain('chrome.tabs.ungroup(groupedTabIds)');
    expect(serviceWorker).toContain('await requireOwnedMetadata(chromeTabId);');
    expect(serviceWorker).toContain('chrome.debugger.attach(target, "1.3")');
    expect(serviceWorker).toContain('"Page.captureScreenshot"');
    expect(serviceWorker).toContain('chrome.debugger.detach(target)');
    expect(serviceWorker).toContain('input.keepOpen === true');
    expect(serviceWorker).toContain('throw coded("TAB_PROTECTED"');

    const context = vm.createContext({ URL, Set, String, Number, Error });
    vm.runInContext(
      [
        'const BLOCKED_PRIVATE_ORIGINS = new Set(["https://private.example.test"]);',
        extractFunction(serviceWorker, "coded"),
        extractFunction(serviceWorker, "isPrivateIpv4"),
        extractFunction(serviceWorker, "isPrivateHost"),
        extractFunction(serviceWorker, "assertPersonalNavigationTarget"),
      ].join("\n"),
      context,
    );
    const assertTarget = vm.runInContext(
      "assertPersonalNavigationTarget",
      context,
    ) as (url: string) => string;

    expect(assertTarget("https://example.com/path")).toBe(
      "https://example.com/path",
    );
    for (const allowed of ["http://localhost:3000/", "http://127.0.0.1/",
      "http://192.168.1.10/", "http://[::1]:3000/"]) expect(assertTarget(allowed)).toBe(allowed);
    for (const blocked of [
      "https://private.example.test/app", "http://169.254.169.254/",
      "https://user:fixture@example.com/", "chrome://settings/",
      "file:///tmp/test",
    ]) {
      try {
        assertTarget(blocked);
        throw new Error(`Expected navigation to be blocked: ${blocked}`);
      } catch (error) {
        expect((error as { code?: string }).code).toBe("NAVIGATION_BLOCKED");
      }
    }
  });

  it("blocks page-driven redirects to private sites but still permits task cleanup", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361, ["https://internal.example.test"]);
    const context = vm.createContext({
      URL, String, Number, Object, Array, Set,
      chrome: {
        tabs: { get: async () => ({ id: 7, url: "https://internal.example.test/dashboard" }) },
      },
      readOwnedTabs: async () => ({ "7": { tabId: "personal:7" } }),
      writeOwnedTabs: async () => undefined,
      withOwnershipLock: async (fn: () => Promise<unknown>) => fn(),
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
    });
    vm.runInContext('const BLOCKED_PRIVATE_ORIGINS = new Set(["https://internal.example.test"]);', context);
    for (const fn of ["isPrivateIpv4", "isPrivateHost", "assertPersonalNavigationTarget", "requireOwnedMetadata"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    const requireOwnedMetadata = vm.runInContext("requireOwnedMetadata", context) as
      (tabId: number, forCleanup?: boolean) => Promise<Record<string, unknown>>;
    await expect(requireOwnedMetadata(7)).rejects.toMatchObject({ code: "NAVIGATION_BLOCKED" });
    await expect(requireOwnedMetadata(7, true)).resolves.toMatchObject({ tabId: "personal:7" });
  });

  it("shares only tabs the user picks in the popup, lists other tabs only on opt-in and never closes shared tabs", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const owned: Record<string, Record<string, unknown>> = {
      "3": { tabId: "personal:3", ownership: "mcp", taskId: "t1", purpose: "x" },
    };
    const session = new Map<string, unknown>();
    const badges: Array<[number, string]> = [];
    const removed: number[] = [];
    const sharedGroups: Array<[number, string]> = [];
    let filePermission = false;
    let documentId = "local-document-1";
    let inventoryFails = false;
    const visualGroups = new Map<number, string>();
    const openTabs = new Map<number, Record<string, unknown>>([
      [3, { id: 3, url: "https://mcp.example/", title: "MCP", active: false }],
      [5, { id: 5, url: "https://mail.example/inbox?token=abc#msg", title: "Inbox (3)", active: true }],
      [6, { id: 6, url: "http://intranet.local/", title: "Intranet", active: false }],
      [8, { id: 8, url: "chrome://settings/", title: "Settings", active: false }],
      [10, { id: 10, url: "chrome://newtab/", title: "Nova guia", active: false }],
    ]);
    const context = vm.createContext({
      URL, String, Number, Object, Array, Set, Map, Date, Promise,
      PERSONAL_NOTIFICATION_ICON: "data:,",
      chromeTabIdFrom: (id: string) => Number(id.split(":")[1]),
      throwIfAborted: () => undefined,
      waitForTabComplete: async () => undefined,
      __mcpV3LocalHtmlScopes: new Map(),
      enqueueMutation: async (_key: string, fn: () => Promise<unknown>) => fn(),
      crypto: { randomUUID: () => "uuid-1" },
      withOwnershipLock: async (fn: () => Promise<unknown>) => fn(),
      readOwnedTabs: async () => owned,
      writeOwnedTabs: async () => undefined,
      removeOwnedTab: async (id: number) => { delete owned[String(id)]; },
      releasePersonalTaskDebugger: async () => undefined,
      assignMcpTaskGroup: async (tabId: number, taskId: string) => {
        sharedGroups.push([tabId, taskId]);
        openTabs.get(tabId)!.groupId = 40;
        return 40;
      },
      finalizePersonalDialog: async () => undefined,
      resetPersonalViewport: async () => undefined,
      axTargetsByTab: new Map(),
      taskGroups: new Map(),
      clearPersonalPlans: async () => undefined,
      clearPersonalTaskApprovals: async () => undefined,
      clearPersonalTabApprovals: async () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        debugger: { sendCommand: async () => ({ sent: true }) },
        extension: { isAllowedFileSchemeAccess: async () => filePermission },
        permissions: { contains: async () => filePermission },
        webNavigation: {
          getFrame: async ({ tabId }: { tabId: number }) => ({
            url: openTabs.get(tabId)?.url, documentId, documentLifecycle: "active",
          }),
          getAllFrames: async ({ tabId }: { tabId: number }) => [
            { frameId: 0, url: openTabs.get(tabId)?.url, documentId },
            { frameId: 1, url: "file:///C:/other.html", documentId: "other-doc" },
          ],
        },
        tabGroups: {
          get: async (id: number) => ({ id, title: visualGroups.get(id) }),
          query: async () => [...visualGroups].map(([id, title]) => ({ id, title })),
        },
        scripting: { executeScript: async ({ target }: { target: { tabId: number; documentIds: string[] } }) => {
          expect(target.documentIds).toEqual([documentId]);
          return [{ documentId, result: { url: openTabs.get(target.tabId)?.url, title: "Local POC", text: "Rendered HTML" } }];
        } },
        tabs: {
          get: async (id: number) => {
            const tab = openTabs.get(id);
            if (!tab) throw new Error("No tab");
            return tab;
          },
          query: async (filter: { groupId?: number } = {}) => {
            if (inventoryFails) throw Error("Chrome inventory unavailable");
            return [...openTabs.values()].filter(tab => filter.groupId === undefined || tab.groupId === filter.groupId);
          },
          reload: async (id: number) => {
            expect(id).toBe(11);
            documentId = "local-document-reloaded";
          },
          remove: async (id: number) => { removed.push(id); openTabs.delete(id); },
          ungroup: async () => undefined,
        },
        storage: { session: {
          get: async (key: string) => ({ [key]: session.get(key) }),
          set: async (entries: Record<string, unknown>) => {
            for (const [key, value] of Object.entries(entries)) session.set(key, value);
          },
          remove: async (key: string) => { session.delete(key); },
        }, local: { get: async () => ({}) } },
        action: { setBadgeText: async ({ tabId, text }: { tabId: number; text: string }) => { badges.push([tabId, text]); } },
      },
    });
    vm.runInContext('const BLOCKED_PRIVATE_ORIGINS = new Set(); const PERSONAL_PREFIX = "personal:"; ' +
      'const PERSONAL_TAB_CONTEXT_KEY = "mcpV3PersonalTabContext";', context);
    vm.runInContext('const PERSONAL_HANDOFF_PREFIX = "mcpV3PersonalHandoff:"; ' +
      'const PERSONAL_NOTIFY_ON_FINISH_KEY = "mcpV3NotifyOnFinish"; const PERSONAL_REQUIRE_PLAN_KEY = "mcpV3RequirePlan"; ' + // gitleaks:allow -- fixed browser storage slot names, not credentials
      'const PERSONAL_SITE_GRANTS_KEY = "mcpV3SiteGrants"; const PERSONAL_AUTO_SITES_KEY = "mcpV3AutoApproveSites"; ' +
      'const PERSONAL_PERMANENT_SCRIPT_ORIGINS_KEY = "mcpV3RememberedJavaScriptOrigins"; ' + // gitleaks:allow -- fixed browser storage slot names, not credentials
      'const PERSONAL_APPROVAL_REQUEST_PREFIX = "mcpV3ApprovalRequest:";', context);
    for (const fn of ["isPrivateIpv4", "isPrivateHost", "assertPersonalNavigationTarget", "toBrowserTab",
      "personalTabContextEnabled", "listPersonalOpenTabs", "personalTabSharingDispatch",
      "personalApprovalStatus", "readPersonalApprovalRequest", "readPersonalSiteGrants", "readPersonalAutoSites",
      "readPersonalPermanentScriptOrigins", "clearPersonalApprovalRequest",
      "releasePersonalSharedTab", "setPersonalSharedBadge", "tabs", "finishTask", "requireOwnedMetadata",
      "readPersonalHandoff", "resumePersonalHandoff", "clearPersonalHandoff", "settlePersonalHandoffSignals",
      "notifyPersonalTaskFinished"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    loadGroupSupport(context, serviceWorker);
    const dispatch = vm.runInContext("personalTabSharingDispatch", context) as
      (message: Record<string, unknown>, expectedLocalHtmlUrl?: string) => Promise<Record<string, unknown>>;
    const listTabs = vm.runInContext("tabs", context) as
      (input: Record<string, unknown>) => Promise<{ tabs: Array<Record<string, unknown>>; openTabs?: unknown[] }>;
    const finish = vm.runInContext("finishTask", context) as
      (input: Record<string, unknown>) => Promise<Record<string, unknown>>;

    await expect(dispatch({ type: "mcp-tab-status", tabId: 5 })).resolves.toEqual({
      ok: true, shared: false, mcp: false, shareable: true, context: false, notify: false,
      confirmDrag: false, autoEligible: true, auto: false, autoSites: [], grants: [], permanentScript: false,
      inbox: expect.objectContaining({ recent: [] }),
      wake: { enabled: true, waiting: 0, recent: [] },
    });
    expect((await listTabs({})).openTabs).toBeUndefined();
    for (const tabId of [6, 8]) {
      await expect(dispatch({ type: "mcp-tab-share", tabId })).resolves.toMatchObject({ shared: true });
      await dispatch({ type: "mcp-tab-unshare", tabId });
      openTabs.get(tabId)!.groupId = -1;
    }
    sharedGroups.length = 0;
    badges.length = 0;
    await expect(dispatch({ type: "mcp-tab-share", tabId: 3 })).rejects.toThrow("already-owned");
    await expect(dispatch({ type: "mcp-tab-status", tabId: 3 })).resolves.toMatchObject({ mcp: true, shareable: false });
    await expect(dispatch({ type: "mcp-tab-share", tabId: 5 })).resolves.toMatchObject({ shared: true, shareable: false });
    // The shared tab starts an MCP group of its own.
    expect(sharedGroups).toEqual([[5, "shared-uuid-1"]]);
    // The group is no task: the tab keeps its approvals while it stays shared.
    expect(owned["5"]).toMatchObject({ ownership: "user", mcpGroupId: 40 });
    expect(owned["5"]).not.toHaveProperty("taskId");
    expect(owned["5"]).toMatchObject({ tabId: "personal:5", ownership: "user", lifecycle: "external",
      protected: true, requestedUrl: "https://mail.example/inbox?token=abc#msg" });
    expect(badges).toEqual([[5, "MCP"]]);

    await dispatch({ type: "mcp-tab-context", tabId: 5, enabled: true });
    const listed = await listTabs({});
    expect(listed.tabs.map((tab) => [tab.tabId, tab.ownership])).toEqual([["personal:3", "mcp"], ["personal:5", "user"]]);
    // Owned tabs, private hosts and Chrome pages stay out; query and fragment are dropped.
    expect(listed.openTabs).toEqual([]);
    openTabs.set(9, { id: 9, url: "https://docs.example/d/1/edit?usp=sharing", title: "Plano", active: false });
    expect((await listTabs({})).openTabs).toEqual([{ url: "https://docs.example/d/1/edit", active: false, title: "Plano" }]);
    await dispatch({ type: "mcp-tab-context", tabId: 5, enabled: false });
    expect((await listTabs({})).openTabs).toBeUndefined();

    // Finishing every task closes MCP tabs but only releases the shared one.
    await expect(finish({})).resolves.toEqual({
      completed: true, closedTabs: 1, closedTabIds: ["personal:3"],
      releasedTabs: 1, releasedTabIds: ["personal:5"], browserClosed: false,
    });
    expect(removed).toEqual([3]);
    expect(openTabs.has(5)).toBe(true);
    expect(owned).toEqual({});
    expect(badges.at(-1)).toEqual([5, ""]);

    await dispatch({ type: "mcp-tab-share", tabId: 5 });
    await expect(dispatch({ type: "mcp-tab-unshare", tabId: 9 })).rejects.toThrow("not-shared");
    await expect(dispatch({ type: "mcp-tab-unshare", tabId: 5 })).resolves.toMatchObject({ shared: false, shareable: true });
    expect(owned).toEqual({});

    // Chrome New Tab is shareable as a group only; no internal URL is exposed
    // or stored as a navigation grant. Other chrome:// pages stay blocked.
    await expect(dispatch({ type: "mcp-tab-share", tabId: 10 })).resolves.toMatchObject({ shared: true });
    expect(sharedGroups).toContainEqual([10, "shared-uuid-1"]);
    expect(owned["10"]).toMatchObject({ ownership: "user", mcpGroupId: 40 });
    expect(owned["10"]).not.toHaveProperty("requestedUrl");
    expect((await listTabs({})).tabs.find((tab) => tab.tabId === "personal:10")).not.toHaveProperty("url");
    await expect(dispatch({ type: "mcp-tab-unshare", tabId: 10 })).resolves.toMatchObject({ shared: false });
    expect(openTabs.has(10)).toBe(true);
    expect(owned).toEqual({});

    // Local HTML must come from the native toolbar's exact document grant.
    const localUrl = "file:///C:/Users/test/Downloads/preview.html";
    const parseLocal = vm.runInContext("localHtmlUrl", context) as (url: string) => string | undefined;
    expect(parseLocal(localUrl)).toBe(localUrl);
    expect(parseLocal("file:///C:/preview.txt")).toBe("file:///C:/preview.txt");
    for (const blocked of ["file:///C:/", "file://server/share/preview.html",
      "file:////server/share/preview.html", "file:///C:/preview.html?other=1", "file:///C:/preview.html#other",
      "file:///C:/dir%2Fpreview.html"]) expect(parseLocal(blocked)).toBeUndefined();
    openTabs.set(11, { id: 11, url: localUrl, title: "Local POC", active: true });
    await expect(dispatch({ type: "mcp-tab-share", tabId: 11 })).rejects.toMatchObject({ code: "NAVIGATION_BLOCKED" });
    await expect(dispatch({ type: "mcp-tab-share", tabId: 11 }, localUrl)).rejects.toMatchObject({ code: "LOCAL_FILE_ACCESS_REQUIRED" });
    expect(owned["11"]).toBeUndefined();
    filePermission = true;
    await expect(dispatch({ type: "mcp-tab-share", tabId: 11 }, "file:///C:/other.html")).rejects.toMatchObject({ code: "NAVIGATION_BLOCKED" });
    await expect(dispatch({ type: "mcp-tab-share", tabId: 11 }, localUrl)).resolves.toMatchObject({ shared: true });
    expect(owned["11"]).toMatchObject({ ownership: "user", protected: true, localHtmlGrant: { url: localUrl, documentId } });
    inventoryFails = true;
    await expect(listTabs({})).rejects.toMatchObject({ code: "BROWSER_DISCONNECTED" });
    expect(owned["11"]).toBeDefined();
    inventoryFails = false;
    const localTab = (await listTabs({})).tabs.find(tab => tab.tabId === "personal:11");
    expect(localTab).toMatchObject({ url: localUrl, localHtmlShared: true });
    expect(localTab).not.toHaveProperty("localHtmlGrant");
    expect(localTab).not.toHaveProperty("mcpGroupKey");
    const requireOwned = vm.runInContext("requireOwnedMetadata", context) as
      (id: number, cleanup?: boolean) => Promise<Record<string, unknown>>;
    await expect(requireOwned(11)).resolves.toMatchObject({ localHtmlGrant: { url: localUrl, documentId } });
    const guard = vm.runInContext("guardLocalHtmlOperation", context) as (op: string, input: unknown) => Promise<unknown>;
    for (const op of ["snapshot", "click", "fill", "formInput", "press", "type", "evaluate", "console", "screenshot"]) {
      await expect(guard(op, { tabId: "personal:11" })).resolves.toMatchObject({ tabId: 11 });
    }
    for (const op of ["frameExtract", "frameClick", "goBack", "goForward", "download", "upload"]) {
      await expect(guard(op, { tabId: "personal:11" })).rejects.toMatchObject({ code: "ACTION_BLOCKED_BY_POLICY" });
    }
    const inject = vm.runInContext("executeOwnedPersonalScript", context) as (details: unknown) => Promise<unknown>;
    await expect(inject({ target: { tabId: 11 }, func: () => null })).resolves.toMatchObject([{ result: { text: "Rendered HTML" } }]);
    await expect(inject({ target: { tabId: 11, allFrames: true }, func: () => null })).rejects.toMatchObject({ code: "ACTION_BLOCKED_BY_POLICY" });
    await expect(inject({ target: { tabId: 11, documentIds: ["other-doc"] }, func: () => null })).rejects.toMatchObject({ code: "ACTION_BLOCKED_BY_POLICY" });
    // File permission must not broaden the ordinary HTTP frame inspector.
    openTabs.set(15, { id: 15, url: "https://example.com/" });
    await expect(inject({ target: { tabId: 15, allFrames: true }, func: () => null })).resolves.toHaveLength(1);
    await expect(inject({ target: { tabId: 15, frameIds: [1] }, func: () => null })).rejects.toMatchObject({ code: "NAVIGATION_BLOCKED" });
    openTabs.set(16, { id: 16, url: "file:///C:/other.html" });
    await expect(inject({ target: { tabId: 16 }, func: () => null })).rejects.toMatchObject({ code: "NAVIGATION_BLOCKED" });
    openTabs.get(11)!.groupId = 40;
    const reload = vm.runInContext("reloadSharedLocalHtml", context) as (id: number, metadata: unknown, input: unknown) => Promise<unknown>;
    await expect(reload(11, owned["11"], { url: "file:///C:/other.html" })).rejects.toMatchObject({ code: "NAVIGATION_BLOCKED" });
    await expect(reload(11, owned["11"], { url: localUrl })).resolves.toMatchObject({ tab: { localHtmlShared: true, url: localUrl } });
    expect(owned["11"]).toMatchObject({ localHtmlGrant: { url: localUrl, documentId: "local-document-reloaded" } });
    const scoped = vm.runInContext("acquireLocalHtmlScope", context) as (local: unknown) => () => void;
    const send = vm.runInContext("sendScopedPersonalCommand", context) as (target: unknown, method: string, params?: unknown) => Promise<unknown>;
    const release = scoped(await guard("click", { tabId: "personal:11" }));
    await expect(send({ tabId: 11 }, "Input.dispatchMouseEvent", { type: "mousePressed" })).resolves.toEqual({ sent: true });
    filePermission = false;
    await expect(send({ tabId: 11 }, "Input.dispatchMouseEvent", { type: "mouseReleased" })).rejects.toMatchObject({ code: "LOCAL_FILE_ACCESS_REQUIRED" });
    await expect(requireOwned(11)).rejects.toMatchObject({ code: "LOCAL_FILE_ACCESS_REQUIRED" });
    release();
    filePermission = true;
    // A normal user reload keeps the exact file shared; the next operation pins the new document.
    documentId = "local-document-2";
    await expect(requireOwned(11)).resolves.toMatchObject({ localHtmlGrant: { url: localUrl, documentId } });
    expect((await listTabs({})).tabs).toEqual([expect.objectContaining({ tabId: "personal:11", localHtmlShared: true })]);
    const releaseReloaded = scoped(await guard("click", { tabId: "personal:11" }));
    documentId = "local-document-3";
    await expect(send({ tabId: 11 }, "Input.dispatchMouseEvent", { type: "mouseReleased" })).rejects.toMatchObject({ code: "ACTION_BLOCKED_BY_POLICY" });
    releaseReloaded();
    const follow = vm.runInContext("followPersonalTabGroup", context) as (id: number, groupId: number) => Promise<void>;
    openTabs.set(17, { id: 17, url: "https://example.com/new", groupId: 40 });
    await follow(17, 40);
    expect(owned["17"]).toMatchObject({ ownership: "user", mcpGroupId: 40 });
    expect((await listTabs({})).tabs.map(tab => tab.tabId)).toEqual(["personal:11", "personal:17"]);
    expect(await listTabs({})).toMatchObject({ sharing: { groups: [{ groupId: 40, taskId: "shared-uuid-1", tabCount: 2 }] } });
    openTabs.get(11)!.url = "file:///C:/other.html";
    await expect(requireOwned(11)).rejects.toMatchObject({ code: "ACTION_BLOCKED_BY_POLICY" });
    openTabs.get(11)!.url = localUrl;
    await expect(dispatch({ type: "mcp-tab-unshare", tabId: 11 })).resolves.toMatchObject({ shared: false });
    expect(openTabs.has(11)).toBe(true);
    expect((await listTabs({})).tabs.map(tab => tab.tabId)).toEqual(["personal:17"]);
    await dispatch({ type: "mcp-tab-unshare", tabId: 17 });

    // A group move is explicit consent for a non-HTML local file.
    await dispatch({ type: "mcp-tab-share", tabId: 5 });
    const file = "file:///C:/preview.txt";
    openTabs.set(18, { id: 18, url: file, groupId: 40 });
    await follow(18, 40);
    expect(owned["18"]).toMatchObject({ ownership: "user", localHtmlGrant: { url: file, documentId } });
    expect(await requireOwned(18)).toMatchObject({ localHtmlGrant: { url: file } });
    openTabs.get(18)!.groupId = -1;
    await follow(18, -1);
    expect(owned["18"]).toBeUndefined();
    await dispatch({ type: "mcp-tab-unshare", tabId: 5 });

    // Explicit sharing of ONE selected tab recovers an orphan visual group,
    // without adopting its other tabs or creating another group.
    visualGroups.set(77, "MCP · old conversation");
    openTabs.set(12, { id: 12, url: "https://example.com/selected", groupId: 77 });
    openTabs.set(13, { id: 13, url: "https://example.com/private", groupId: 77 });
    const beforeGroups = sharedGroups.length;
    await expect(dispatch({ type: "mcp-tab-share", tabId: 12 })).resolves.toMatchObject({ shared: true });
    expect(sharedGroups).toHaveLength(beforeGroups);
    expect(owned["12"]).toMatchObject({ ownership: "user", mcpGroupId: 77 });
    expect(owned["13"]).toBeUndefined();
    expect(await listTabs({})).toMatchObject({ sharing: { groups: [{ groupId: 77, tabCount: 1 }], unregisteredGroupCount: 0 } });
    await follow(13, 77); // stale event for a pre-existing unshared sibling
    expect(owned["13"]).toBeUndefined();
    // Upgrade/reconnect from an older recovered group with no exclusion snapshot.
    session.delete("mcpV3RecoveredGroupTabs");
    await listTabs({});
    await follow(13, 77);
    expect(owned["13"]).toBeUndefined();
    openTabs.set(18, { id: 18, url: "https://example.com/added", groupId: 77 });
    await follow(18, 77);
    expect(owned["18"]).toMatchObject({ ownership: "user", mcpGroupId: 77 });
    openTabs.get(13)!.groupId = -1;
    await follow(13, -1);
    openTabs.get(13)!.groupId = 77;
    await follow(13, 77);
    expect(owned["13"]).toMatchObject({ ownership: "user", mcpGroupId: 77 });
    await dispatch({ type: "mcp-tab-unshare", tabId: 13 });
    await dispatch({ type: "mcp-tab-unshare", tabId: 12 });
    expect(owned["18"]).toBeDefined();
    await dispatch({ type: "mcp-tab-unshare", tabId: 18 });

    // An MCP-owned tab dragged out while its group event was lost is never closed.
    openTabs.set(14, { id: 14, url: "https://example.com/detached", groupId: -1 });
    owned["14"] = { tabId: "personal:14", taskId: "old-task", ownership: "mcp", mcpGroupId: 77 };
    expect(await listTabs({})).toMatchObject({ tabs: [], sharing: { detachedTabCount: 1, unregisteredGroupCount: 1 } });
    await expect(finish({ taskId: "old-task" })).resolves.toMatchObject({ closedTabs: 0, releasedTabs: 1 });
    expect(openTabs.has(14)).toBe(true);
  });

  it("hands a tab to the user, refuses MCP work there until they hand it back, and notifies them", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const session = new Map<string, unknown>();
    const local = new Map<string, unknown>();
    const badges: string[] = [];
    const notifications: Array<[string, string, Record<string, unknown>?]> = [];
    const owned: Record<string, Record<string, unknown>> = { "7": { tabId: "personal:7", ownership: "mcp" } };
    let onTick: (() => Promise<void>) | undefined;
    // Each popup message pushed to the bridge, and whether the tab was still with the user then.
    const pushed: Array<{ texts: unknown[]; userHadTab: boolean }> = [];
    const wakes: unknown[] = [];
    const storageArea = (map: Map<string, unknown>) => ({
      get: async (key: string) => ({ [key]: map.get(key) }),
      set: async (entries: Record<string, unknown>) => { for (const [key, value] of Object.entries(entries)) map.set(key, value); },
      remove: async (key: string) => { map.delete(key); },
    });
    const context = vm.createContext({
      Date, Number, String, Math, Promise, Array, Object, Set,
      crypto: { randomUUID: () => "00000001-0000-4000-8000-000000000000" },
      send: (value: { type: string; messages?: Array<{ text: unknown }> }) => {
        if (value.type === "wake-event") {
          wakes.push(value);
          return;
        }
        const handoff = session.get("mcpV3PersonalHandoff:7") as { done?: boolean } | undefined;
        pushed.push({ texts: value.messages!.map((message) => message.text), userHadTab: Boolean(handoff && !handoff.done) });
      },
      chromeTabIdFrom: (id: string) => Number(/^personal:(\d+)$/u.exec(id)![1]),
      requireOwnedMetadata: async (id: number) => {
        if (!owned[String(id)]) throw Object.assign(new Error("not owned"), { code: "TAB_NOT_OWNED" });
        return owned[String(id)];
      },
      readOwnedTabs: async () => owned,
      releasePersonalTaskDebugger: async () => undefined,
      delay: async () => { await onTick?.(); },
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async (id: number) => ({ id, url: "https://login.example/" }) },
        storage: { session: storageArea(session), local: storageArea(local) },
        action: {
          setBadgeText: async ({ text }: { text: string }) => { badges.push(text); },
          setBadgeBackgroundColor: async () => undefined,
        },
        notifications: {
          create: async (id: string, options: Record<string, unknown>) => { notifications.push(["create", id, options]); },
          clear: async (id: string) => { notifications.push(["clear", id]); },
        },
      },
    });
    vm.runInContext('const PERSONAL_HANDOFF_PREFIX = "mcpV3PersonalHandoff:"; const PERSONAL_PREFIX = "personal:"; ' +
      'const PERSONAL_NOTIFY_ON_FINISH_KEY = "mcpV3NotifyOnFinish"; const PERSONAL_NOTIFICATION_ICON = "data:image/png;base64,AA=="; ' + // gitleaks:allow -- fixed browser storage slot names, not credentials
      'const PERSONAL_TAB_CONTEXT_KEY = "mcpV3PersonalTabContext"; const BLOCKED_PRIVATE_ORIGINS = new Set(); ' +
      'const PERSONAL_REQUIRE_PLAN_KEY = "mcpV3RequirePlan"; const PERSONAL_SITE_GRANTS_KEY = "mcpV3SiteGrants"; ' + // gitleaks:allow -- fixed browser storage slot names, not credentials
      'const PERSONAL_AUTO_SITES_KEY = "mcpV3AutoApproveSites"; const PERSONAL_APPROVAL_REQUEST_PREFIX = "mcpV3ApprovalRequest:";', context);
    for (const fn of ["readPersonalHandoff", "refuseDuringPersonalHandoff", "waitForUser", "resumePersonalHandoff",
      "clearPersonalHandoff", "settlePersonalHandoffSignals", "setPersonalSharedBadge", "notifyPersonalTaskFinished",
      "personalTabContextEnabled", "personalTabSharingDispatch",
      "personalApprovalStatus", "readPersonalApprovalRequest", "readPersonalSiteGrants", "readPersonalAutoSites",
      "isPrivateIpv4", "isPrivateHost", "assertPersonalNavigationTarget"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    loadGroupSupport(context, serviceWorker);
    const waitForUser = vm.runInContext("waitForUser", context) as (input: Record<string, unknown>) => Promise<unknown>;
    const refuse = vm.runInContext("refuseDuringPersonalHandoff", context) as
      (operation: string, input: Record<string, unknown>) => Promise<void>;
    const dispatch = vm.runInContext("personalTabSharingDispatch", context) as
      (message: Record<string, unknown>) => Promise<Record<string, unknown>>;
    const notifyFinished = vm.runInContext("notifyPersonalTaskFinished", context) as
      (taskId: string | undefined, closed: number, released: number) => Promise<void>;

    // Nobody answers: the call times out, the turn stays with the user and MCP is refused there.
    await expect(waitForUser({ tabId: "personal:7", forUser: "Faça login no banco", timeoutMs: 1 }))
      .rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
    expect(notifications).toEqual([]);
    expect(badges).toEqual(["VOCÊ"]);
    await expect(refuse("snapshot", { tabId: "personal:7" })).rejects.toMatchObject({ code: "EXECUTION_STATE_INVALID" });
    await expect(refuse("click", { tabId: "personal:8" })).resolves.toBeUndefined();
    await expect(refuse("wait", { tabId: "personal:7", forUser: "again" })).resolves.toBeUndefined();
    await expect(dispatch({ type: "mcp-tab-status", tabId: 7 })).resolves.toMatchObject({
      mcp: true, waiting: "Faça login no banco", notify: false,
    });

    // Waiting again neither re-notifies nor changes the reason; the user's click completes it.
    let ticks = 0;
    onTick = async () => {
      ticks += 1;
      if (ticks === 2) await dispatch({ type: "mcp-tab-resume", tabId: 7 });
    };
    await expect(waitForUser({ tabId: "personal:7", forUser: "outro motivo", timeoutMs: 60_000 }))
      .resolves.toEqual({ tabId: "personal:7", completed: true });
    expect(notifications.filter(([kind]) => kind === "create")).toHaveLength(0);
    expect(notifications.at(-1)).toEqual(["clear", "mcp-handoff:7"]);
    expect(badges.at(-1)).toBe("");
    // The companion may wake the conversation with the tab that came back.
    expect(wakes).toEqual([{ type: "wake-event", kind: "handback", tabId: "personal:7", reason: "Faça login no banco" }]);
    await expect(refuse("snapshot", { tabId: "personal:7" })).resolves.toBeUndefined();
    await expect(dispatch({ type: "mcp-tab-resume", tabId: 7 })).rejects.toThrow("not-waiting");

    // Handed back between two calls: the next call completes at once, and nothing lingers.
    onTick = undefined;
    await expect(waitForUser({ tabId: "personal:7", forUser: "Aprove no celular", timeoutMs: 1 }))
      .rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
    await expect(dispatch({ type: "mcp-tab-resume", tabId: 7 })).resolves.not.toHaveProperty("waiting");
    await expect(refuse("snapshot", { tabId: "personal:7" })).resolves.toBeUndefined();
    expect(session.size).toBe(0);
    await expect(waitForUser({ tabId: "personal:7", forUser: "Aprove no celular", timeoutMs: 1 }))
      .rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
    await dispatch({ type: "mcp-tab-resume", tabId: 7 });
    await expect(waitForUser({ tabId: "personal:7", forUser: "Aprove no celular", timeoutMs: 1 }))
      .resolves.toEqual({ tabId: "personal:7", completed: true });
    expect(session.size).toBe(0);

    // "Enviar e devolver" sends the note while the user still has the tab, then hands it back.
    await expect(dispatch({ type: "mcp-tab-message", tabId: 7, text: "Login feito", resume: true }))
      .rejects.toThrow("not-waiting");
    expect(pushed).toEqual([]);
    await expect(waitForUser({ tabId: "personal:7", forUser: "Faça login", timeoutMs: 1 }))
      .rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
    await expect(dispatch({ type: "mcp-tab-message", tabId: 7, text: "Login feito, 2FA pelo SMS", resume: true }))
      .resolves.not.toHaveProperty("waiting");
    expect(pushed).toEqual([{ texts: ["Login feito, 2FA pelo SMS"], userHadTab: true }]);
    await expect(waitForUser({ tabId: "personal:7", forUser: "Faça login", timeoutMs: 1 }))
      .resolves.toEqual({ tabId: "personal:7", completed: true });

    // A plain message leaves the tab with the user.
    await expect(waitForUser({ tabId: "personal:7", forUser: "Escolha o plano", timeoutMs: 1 }))
      .rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
    await expect(dispatch({ type: "mcp-tab-message", tabId: 7, text: "Vou escolher o anual" }))
      .resolves.toMatchObject({ waiting: "Escolha o plano" });
    await dispatch({ type: "mcp-tab-resume", tabId: 7 });
    await waitForUser({ tabId: "personal:7", forUser: "Escolha o plano", timeoutMs: 1 });

    // If the user stops sharing instead of handing the tab back, the wait reports it.
    onTick = async () => { delete owned["7"]; session.clear(); };
    owned["7"] = { tabId: "personal:7", ownership: "mcp" };
    await expect(waitForUser({ tabId: "personal:7", forUser: "Resolva o CAPTCHA", timeoutMs: 60_000 }))
      .rejects.toMatchObject({ code: "TAB_NOT_OWNED" });

    // Finished-task notifications are opt-in from the popup.
    owned["7"] = { tabId: "personal:7", ownership: "mcp" };
    notifications.length = 0;
    await notifyFinished("t1", 2, 1);
    expect(notifications).toEqual([]);
    await dispatch({ type: "mcp-tab-notify", tabId: 7, enabled: true });
    await notifyFinished("t1", 2, 1);
    await notifyFinished("t2", 0, 0);
    expect(notifications).toEqual([["create", expect.stringMatching(/^mcp-finished:/u), expect.objectContaining({
      title: "O MCP terminou uma tarefa", message: "Tarefa t1: 2 aba(s) fechada(s), 1 devolvida(s) a você.",
    })]]);
  });

  it("hands the turn back or grants a site approval only from a notification button and focuses the tab on a body click", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const start = serviceWorker.indexOf("chrome.notifications?.onButtonClicked");
    const end = serviceWorker.indexOf("\n});\n", serviceWorker.indexOf("chrome.notifications?.onClicked")) + 4;
    let onButton: ((id: string) => void) | undefined;
    let onBody: ((id: string) => void) | undefined;
    const resumed: number[] = [];
    const granted: number[] = [];
    const focused: unknown[] = [];
    const context = vm.createContext({
      Number,
      resumePersonalHandoff: async (id: number) => { resumed.push(id); },
      grantPersonalSiteApproval: async (id: number) => { granted.push(id); },
      personalWakeTargetTab: async () => ({ id: 44 }),
      chrome: {
        notifications: {
          onButtonClicked: { addListener: (fn: typeof onButton) => { onButton = fn; } },
          onClicked: { addListener: (fn: typeof onBody) => { onBody = fn; } },
        },
        tabs: { update: async (id: number) => { focused.push(["tab", id]); return { windowId: 4 }; } },
        windows: { update: async (id: number, options: unknown) => { focused.push(["window", id, options]); } },
      },
    });
    vm.runInContext(serviceWorker.slice(start, end), context);
    onButton!("mcp-finished:1");
    onButton!("mcp-handoff:7");
    onButton!("mcp-approval:12");
    onBody!("mcp-handoff:9");
    await new Promise((resolve) => setImmediate(resolve));
    onBody!("mcp-approval:12");
    await new Promise((resolve) => setImmediate(resolve));
    onBody!("mcp-question:44");
    await new Promise((resolve) => setImmediate(resolve));
    expect(resumed).toEqual([7]);
    expect(granted).toEqual([12]);
    expect(focused).toEqual([["tab", 9], ["window", 4, { focused: true }], ["tab", 12], ["window", 4, { focused: true }],
      ["tab", 44], ["window", 4, { focused: true }]]);
  });

  it("accepts legacy tab controls only from the extension options page", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const marker = 'message.type.startsWith("mcp-tab-")';
    const start = serviceWorker.lastIndexOf("\nif (!CLOUD_MODE && chrome.runtime.onMessage", serviceWorker.indexOf(marker));
    expect(start).toBeGreaterThan(-1);
    const listenerSource = serviceWorker.slice(start, serviceWorker.indexOf("\n});\n", start) + 4);
    let handler: ((message: unknown, sender: Record<string, unknown>, reply: (value: unknown) => void) => boolean) | undefined;
    const dispatched: unknown[] = [];
    const context = vm.createContext({
      personalTabSharingDispatch: async (message: unknown) => { dispatched.push(message); return { ok: true }; },
      chrome: {
        runtime: {
          id: "ext", getURL: (file: string) => "chrome-extension://ext/" + file,
          onMessage: { addListener: (fn: typeof handler) => { handler = fn; } },
        },
        storage: { session: {} },
      },
    });
    vm.runInContext(listenerSource, context);
    const optionsPage = { id: "ext", url: "chrome-extension://ext/secret-provision.html" };
    const replies: unknown[] = [];
    expect(handler!({ type: "mcp-secret-status" }, optionsPage, (value) => replies.push(value))).toBe(false);
    expect(handler!({ type: "mcp-tab-share", tabId: 5 },
      { ...optionsPage, url: "chrome-extension://ext/browser-status.html" }, () => undefined)).toBe(false);
    expect(handler!({ type: "mcp-tab-share", tabId: 5 }, { ...optionsPage, url: "https://evil.example/" }, () => undefined)).toBe(false);
    expect(handler!({ type: "mcp-tab-share", tabId: 5 }, { ...optionsPage, id: "other" }, () => undefined)).toBe(false);
    expect(handler!({ type: "mcp-tab-share", tabId: 5 }, optionsPage, (value) => replies.push(value))).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(dispatched).toEqual([{ type: "mcp-tab-share", tabId: 5 }]);
    expect(replies).toEqual([{ ok: true }]);
  });

  it("clears retired plan metadata and navigation rules without affecting other Chrome policies", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    expect(serviceWorker).not.toContain('type: "popup"');
    expect(serviceWorker).not.toContain('plan-review.html');
    expect(serviceWorker).not.toContain('mcp-plan-decide');
    expect(serviceWorker).not.toContain("enforcePersonalPlan");
    const removed: string[] = [];
    let rules = [{ id: 7000 }, { id: 7001 }, { id: 3 }];
    const context = vm.createContext({
      RETIRED_PLANS_KEY: "mcpV3PersonalPlans",
      RETIRED_REQUIRE_PLAN_KEY: "mcpV3RequirePlan",
      RETIRED_PLAN_RULE_BASE: 7000,
      RETIRED_PLAN_RULE_LIMIT: 1000,
      chrome: {
        storage: {
          session: { remove: async (key: string) => { removed.push(key); } },
          local: { remove: async (key: string) => { removed.push(key); } },
        },
        declarativeNetRequest: {
          getSessionRules: async () => rules,
          updateSessionRules: async ({ removeRuleIds }: { removeRuleIds: number[] }) => {
            rules = rules.filter((rule) => !removeRuleIds.includes(rule.id));
          },
        },
      },
    });
    const clear = vm.runInContext(
      `(${extractFunction(serviceWorker, "clearRetiredBrowserPlans")})`, context) as () => Promise<void>;
    await clear();
    expect(removed).toEqual(["mcpV3PersonalPlans", "mcpV3RequirePlan"]);
    expect(rules).toEqual([{ id: 3 }]);
  });

  it("offers site approvals only in Chrome, grants them only from the user's click and reports them to the bridge", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const start = serviceWorker.indexOf("const PERSONAL_SITE_GRANTS_KEY");
    const end = serviceWorker.indexOf("async function releasePersonalSharedTab");
    const session = new Map<string, unknown>();
    const local = new Map<string, unknown>();
    const storageArea = (map: Map<string, unknown>) => ({
      get: async (key: string) => ({ [key]: map.get(key) }),
      set: async (entries: Record<string, unknown>) => { for (const [key, value] of Object.entries(entries)) map.set(key, value); },
      remove: async (key: string) => { map.delete(key); },
    });
    const owned: Record<string, Record<string, unknown>> = {
      "7": { tabId: "personal:7", ownership: "mcp", taskId: "t1" },
      "8": { tabId: "personal:8", ownership: "user" },
    };
    const urls: Record<number, string> = { 7: "https://shop.example/cart", 8: "https://docs.example/d/1", 9: "http://intranet.local/" };
    const sent: Array<Record<string, unknown>> = [];
    const notifications: Array<[string, string, Record<string, unknown>?]> = [];
    const context = vm.createContext({
      URL, Date, Number, String, Math, Promise, Array, Object, Set,
      PERSONAL_NOTIFICATION_ICON: "data:image/png;base64,AA==",
      send: (message: Record<string, unknown>) => { sent.push(message); },
      readPersonalPlans: async () => ({}),
      chromeTabIdFrom: (id: string) => Number(/^personal:(\d+)$/u.exec(id)![1]),
      readOwnedTabs: async () => owned,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      chrome: {
        tabs: { get: async (id: number) => {
          if (!urls[id]) throw new Error("No tab");
          return { id, url: urls[id] };
        } },
        storage: { session: storageArea(session), local: storageArea(local) },
        notifications: {
          create: async (id: string, options: Record<string, unknown>) => { notifications.push(["create", id, options]); },
          clear: async (id: string) => { notifications.push(["clear", id]); },
        },
      },
    });
    vm.runInContext(serviceWorker.slice(start, end), context);
    vm.runInContext('const PERSONAL_PREFIX = "personal:"; const BLOCKED_PRIVATE_ORIGINS = new Set(); ' +
      'const PERSONAL_TAB_CONTEXT_KEY = "mcpV3PersonalTabContext"; const PERSONAL_HANDOFF_PREFIX = "mcpV3PersonalHandoff:"; ' +
      'const PERSONAL_NOTIFY_ON_FINISH_KEY = "mcpV3NotifyOnFinish"; const PERSONAL_REQUIRE_PLAN_KEY = "mcpV3RequirePlan";', context); // gitleaks:allow -- fixed browser storage slot names, not credentials
    for (const fn of ["isPrivateIpv4", "isPrivateHost", "assertPersonalNavigationTarget", "readPersonalHandoff",
      "personalTabContextEnabled", "personalApprovalStatus", "personalTabSharingDispatch"]) {
      vm.runInContext(extractFunction(serviceWorker, fn), context);
    }
    loadGroupSupport(context, serviceWorker);
    const record = vm.runInContext("recordPersonalApprovalRequest", context) as (message: Record<string, unknown>) => Promise<void>;
    const grant = vm.runInContext("grantPersonalSiteApproval", context) as
      (chromeTabId: number, rememberScript?: boolean) => Promise<boolean>;
    const grantSharedAccess = vm.runInContext("grantPersonalSharedAccess", context) as
      (tabId: number, origin: string) => Promise<boolean>;
    const clearTask = vm.runInContext("clearPersonalTaskApprovals", context) as
      (taskId: string | undefined, chromeTabIds: number[]) => Promise<void>;
    const clearTab = vm.runInContext("clearPersonalTabApprovals", context) as (chromeTabId: number) => Promise<void>;
    const dispatch = vm.runInContext("personalTabSharingDispatch", context) as
      (message: Record<string, unknown>) => Promise<Record<string, unknown>>;
    const ask = (tabId: string, origin: string, category = "upload-file") =>
      record({ type: "site-approval-request", tabId, origin, category });

    // Requests for tabs MCP does not hold, for another origin, or for categories that always ask are dropped.
    await ask("personal:9", "http://intranet.local");
    await ask("personal:7", "https://other.example");
    await ask("personal:7", "https://shop.example", "purchase-or-payment");
    expect(notifications).toEqual([]);
    await ask("personal:7", "https://shop.example");
    expect(notifications).toEqual([]);
    await expect(dispatch({ type: "mcp-tab-status", tabId: 7 })).resolves.toMatchObject({
      approval: "upload-file", grants: [], auto: false, autoEligible: true });

    // If the tab left the site before the click, nothing is granted.
    urls[7] = "https://other.example/";
    await expect(grant(7)).resolves.toBe(false);
    expect(sent).toEqual([]);
    urls[7] = "https://shop.example/cart";
    await ask("personal:7", "https://shop.example");
    await expect(grant(7)).resolves.toBe(true);
    const report = sent.at(-1) as { type: string; grants: Array<Record<string, unknown>>; autoSites: string[] };
    expect(report).toEqual({ type: "site-approvals", autoSites: [], permanentScriptOrigins: [],
      grants: [{ origin: "https://shop.example", category: "upload-file", taskId: "t1" }] });
    // No time limit: the grant is held until its task ends.
    expect(session.get("mcpV3SiteGrants")).toEqual([{ origin: "https://shop.example", category: "upload-file",
      tabId: "personal:7", taskId: "t1", grantedAt: expect.any(Number) }]);
    expect(notifications.at(-1)).toEqual(["clear", "mcp-approval:7"]);
    await expect(grant(7)).resolves.toBe(false);
    await expect(dispatch({ type: "mcp-tab-approve", tabId: 7 })).rejects.toThrow("not-requested");
    await expect(dispatch({ type: "mcp-tab-status", tabId: 7 })).resolves.toMatchObject({
      grants: [{ category: "upload-file", until: "task" }] });

    // A shared tab has no task: its grant is bound to that tab, granted from Chrome.
    await ask("personal:8", "https://docs.example", "execute-script");
    expect(notifications.some(([kind]) => kind === "create")).toBe(false);
    await expect(dispatch({ type: "mcp-tab-approve", tabId: 8 })).resolves.toMatchObject({
      grants: [{ category: "execute-script", until: "tab" }] });
    expect(session.has("mcpV3ApprovalRequest:8")).toBe(false);
    expect((sent.at(-1) as typeof report).grants).toEqual([
      { origin: "https://shop.example", category: "upload-file", taskId: "t1" },
      { origin: "https://docs.example", category: "execute-script", tabId: "personal:8" }]);

    // Finishing the task ends its grants and pending requests, but not those of a tab outside it.
    await ask("personal:7", "https://shop.example", "submit-form");
    await clearTask("t1", [7]);
    expect(session.has("mcpV3ApprovalRequest:7")).toBe(false);
    expect((sent.at(-1) as typeof report).grants).toEqual([
      { origin: "https://docs.example", category: "execute-script", tabId: "personal:8" }]);
    // Releasing or closing that tab ends its grant; the user can also revoke from Chrome.
    await clearTab(8);
    expect((sent.at(-1) as typeof report).grants).toEqual([]);
    await ask("personal:8", "https://docs.example", "execute-script");
    await grant(8);
    await dispatch({ type: "mcp-tab-revoke", tabId: 8 });
    expect((sent.at(-1) as typeof report).grants).toEqual([]);
    // A click that arrives after MCP let go of the tab grants nothing.
    await ask("personal:8", "https://docs.example", "execute-script");
    const shared = owned["8"]!;
    delete owned["8"];
    await expect(grant(8)).resolves.toBe(false);
    owned["8"] = shared;

    // A grant and clean-ups started together never bring a removed grant back.
    await ask("personal:7", "https://shop.example");
    await grant(7);
    await ask("personal:8", "https://docs.example", "execute-script");
    await Promise.all([grant(8), clearTask("t1", [7]), clearTab(8)]);
    expect(session.get("mcpV3SiteGrants")).toEqual([]);
    expect((sent.at(-1) as typeof report).grants).toEqual([]);

    // The removed popup's persistent auto-approval switch cannot silently
    // grant actions after the UI has been simplified.
    await expect(dispatch({ type: "mcp-tab-auto", tabId: 7, enabled: true })).rejects.toThrow("unsupported");
    expect(local.has("mcpV3AutoApproveSites")).toBe(false);
    expect((sent.at(-1) as typeof report).autoSites).toEqual([]);
    await expect(dispatch({ type: "mcp-tab-status", tabId: 9 })).resolves.toMatchObject({ autoEligible: true, auto: false });

    // Explicit toolbar sharing grants consultations and JavaScript, not other categories.
    await expect(grantSharedAccess(7, "https://shop.example")).resolves.toBe(false);
    await expect(grantSharedAccess(8, "https://other.example")).resolves.toBe(false);
    await expect(grantSharedAccess(8, "https://docs.example")).resolves.toBe(true);
    expect(sent.at(-1)).toMatchObject({ grants: [{ origin: "https://docs.example", category: "execute-script", tabId: "personal:8" }], consultationGrants: [{ origin: "https://docs.example", tabId: "personal:8" }] });
    await expect(grantSharedAccess(8, "https://docs.example")).resolves.toBe(true);
    expect((sent.at(-1) as typeof report).grants).toHaveLength(1);
    await clearTab(8);
    expect(sent.at(-1)).not.toHaveProperty("consultationGrants");
    expect((sent.at(-1) as typeof report).grants).toEqual([]);
    expect(local.has("mcpV3RememberedJavaScriptOrigins")).toBe(false);

    // Remembering JavaScript requires the explicit second button on a Chrome notification.
    await ask("personal:7", "https://shop.example", "execute-script");
    expect(notifications.some(([kind]) => kind === "create")).toBe(false);
    await expect(grant(7, true)).resolves.toBe(true);
    expect(local.get("mcpV3RememberedJavaScriptOrigins")).toEqual(["https://shop.example"]);
    await clearTask("t1", [7]);
    expect((sent.at(-1) as typeof report & { permanentScriptOrigins: string[] }).permanentScriptOrigins)
      .toEqual(["https://shop.example"]);
    await expect(dispatch({ type: "mcp-tab-status", tabId: 7 }))
      .resolves.toMatchObject({ permanentScript: true });
    await expect(dispatch({ type: "mcp-tab-revoke", tabId: 7, expectedOrigin: "https://other.example" }))
      .rejects.toThrow("site-changed");
    expect(local.get("mcpV3RememberedJavaScriptOrigins")).toEqual(["https://shop.example"]);
    await dispatch({ type: "mcp-tab-revoke", tabId: 7, expectedOrigin: "https://shop.example" });
    expect(local.get("mcpV3RememberedJavaScriptOrigins")).toEqual([]);
    expect((sent.at(-1) as typeof report & { permanentScriptOrigins: string[] }).permanentScriptOrigins)
      .toEqual([]);
  });

  it("does not register a plan window listener or publish plan assets", () => {
    const assets = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    expect(assets).not.toHaveProperty("planReviewHtml");
    expect(assets).not.toHaveProperty("planReviewScript");
    expect(assets).not.toHaveProperty("taskHomeHtml");
    expect(assets.serviceWorker).not.toContain('message.type.startsWith("mcp-plan-")');
  });

  it("keeps private ownership metadata out of public tab responses", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const context = vm.createContext({ String });
    const toBrowserTab = vm.runInContext(
      `(${extractFunction(serviceWorker, "toBrowserTab")})`,
      context,
    ) as (metadata: Record<string, unknown>, tab: Record<string, unknown>) => Record<string, unknown>;

    const result = toBrowserTab(
      {
        tabId: "personal:41",
        sticky: true,
        protected: true,
        mcpGroupId: 17,
        lockedUrl: "https://example.com/locked",
      },
      { url: "https://example.com/current", title: "Current" },
    );

    expect(result).toMatchObject({
      tabId: "personal:41",
      sticky: true,
      protected: true,
      url: "https://example.com/current",
      title: "Current",
    });
    expect(result).not.toHaveProperty("mcpGroupId");
    expect(result).not.toHaveProperty("lockedUrl");
  });

  it("never exposes a password input value as an accessible name", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const password = fakeElement({
      tagName: "INPUT",
      attributes: {
        type: "password",
      },
      labels: [{ innerText: "Password", textContent: "Password" }],
      value: "fictional-super-secret",
    });
    const dom = createDom([password]);
    const snapshotPage = vm.runInContext(
      `(${extractFunction(serviceWorker, "snapshotPage")})`,
      dom.context,
    ) as (generation: string) => {
      content: string;
      refs: Array<{ ref: string; role: string; name: string }>;
    };

    const result = snapshotPage("generation1");

    expect(result.refs).toHaveLength(1);
    expect(result.refs[0]).toMatchObject({
      role: "textbox",
      name: "Password",
    });
    expect(JSON.stringify(result)).not.toContain("fictional-super-secret");
  });

  it("exposes native HTML draggable elements as fresh refs without inventing a button role", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    expect(serviceWorker).toContain('"[draggable=\'true\']"');
    const item = fakeElement({ tagName: "DIV", text: "A", attributes: { draggable: "true" } });
    const dom = createDom([item]);
    const snapshotPage = vm.runInContext(
      `(${extractFunction(serviceWorker, "snapshotPage")})`, dom.context,
    ) as (generation: string) => { refs: Array<{ ref: string; role: string; name: string }> };
    expect(snapshotPage("drag-a").refs[0]).toMatchObject({ role: "generic", name: "A" });
  });

  it("exposes the actual zero-width Monaco EditContext only inside a visible editor", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const host = Object.assign(fakeElement({tagName:"DIV"}), {
      isConnected: true, getBoundingClientRect: () => ({width:420,height:200}),
    });
    const input = (name: string, withContext: boolean, parent: typeof host | null) =>
      Object.assign(fakeElement({tagName:"DIV",attributes:{role:"textbox","aria-label":name}}), {
        isConnected:true, editContext:withContext?{text:"private model"}:null,
        closest:(selector:string)=>selector===".monaco-editor"?parent:null,
        getBoundingClientRect:()=>({width:0,height:19}),
      });
    const valid = input("Fixture Monaco",true,host);
    const ordinary = input("Ordinary hidden input",false,host);
    const orphan = input("No editor host",true,null);
    const hiddenHost = Object.assign(fakeElement({tagName:"DIV"}), {
      isConnected:true,getBoundingClientRect:()=>({width:0,height:0}),
    });
    const hidden = input("Hidden editor",true,hiddenHost);
    const disconnected = input("Disconnected editor",true,host);
    disconnected.isConnected=false;
    const dom = createDom([valid,ordinary,orphan,hidden,disconnected]);
    const snapshot = vm.runInContext(`(${extractFunction(serviceWorker, "snapshotPage")})`,dom.context) as
      (generation:string)=>{refs:Array<{ref:string;role:string;name:string}>;content:string};
    const result = snapshot("native-edit-context");
    expect(result.refs).toHaveLength(1);
    expect(result.refs[0]).toMatchObject({role:"textbox",name:"Fixture Monaco"});
    expect(vm.runInContext("__mcpV3OwnedRefElements",dom.context).get(result.refs[0]!.ref)).toBe(valid);
    expect(result.content).not.toContain("private model");
  });

  it("emits richer safe DOM semantics without exposing input values", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const checkbox = fakeElement({
      tagName: "INPUT",
      attributes: { type: "checkbox", "aria-label": "Remember me" },
      checked: true,
      required: true,
      value: "must-not-leak",
    });
    const dom = createDom([checkbox]);
    const snapshotPage = vm.runInContext(
      `(${extractFunction(serviceWorker, "snapshotPage")})`,
      dom.context,
    ) as (generation: string) => {
      content: string;
      refs: Array<{ ref: string; role: string; name: string }>;
    };

    const result = snapshotPage("generation-semantic");

    expect(result.refs[0]).toMatchObject({ role: "checkbox", name: "Remember me" });
    expect(result.content).toContain('checkbox "Remember me" [required] [checked] [ref=p-generation-semantic-1]');
    expect(JSON.stringify(result)).not.toContain("must-not-leak");
  });

  it("keeps stable refs and page identity across observations without modifying DOM attributes", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const element = fakeElement({
      tagName: "BUTTON", text: "Submit",
      attributes: { "data-mcp-v3-ref": "site-owned-value" },
    });
    const dom = createDom([element]);
    const snapshotPage = vm.runInContext(
      `(${extractFunction(serviceWorker, "snapshotPage")})`,
      dom.context,
    ) as (generation: string) => {
      pageInstanceId: string;
      refs: Array<{ ref: string }>;
    };
    const first = snapshotPage("first-generation");
    const second = snapshotPage("second-generation");
    expect(second.pageInstanceId).toBe(first.pageInstanceId);
    expect(second.refs[0]!.ref).toBe(first.refs[0]!.ref);
    expect(element.getAttribute("data-mcp-v3-ref")).toBe("site-owned-value");
    expect(element.clickCount).toBe(0);
  });

  it("recovers a recreated uniquely identified navigation link but never a changed destination or ambiguous ID", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const link = (href: string) => Object.assign(fakeElement({
      tagName: "A", text: "Help", attributes: { id: "help-link", href },
    }), { href, isConnected: true });
    const first = link("https://example.test/help");
    const dom = createDom([first]);
    const document = dom.context.document;
    dom.context.URL = URL;
    const bind = (element: ReturnType<typeof link>) => Object.assign(element, { getRootNode: () => document });
    bind(first);
    const snapshot = vm.runInContext(
      `(${extractFunction(serviceWorker, "snapshotPage")})`, dom.context,
    ) as (generation: string) => { refs: Array<{ ref: string }> };
    const original = snapshot("old").refs[0]!.ref;
    first.isConnected = false;
    const replacement = bind(link(first.href));
    dom.setInteractiveElements([replacement]);
    expect(snapshot("new").refs[0]!.ref).toBe(original);
    replacement.isConnected = false;
    const changed = bind(link("https://example.test/another"));
    dom.setInteractiveElements([changed]);
    const changedRef = snapshot("changed").refs[0]!.ref;
    expect(changedRef).not.toBe(original);
    changed.isConnected = false;
    dom.setInteractiveElements([bind(link(changed.href)), bind(link(changed.href))]);
    expect(snapshot("ambiguous").refs.map((item) => item.ref)).not.toContain(changedRef);
  });

  it("includes controls inside open shadow roots without altering the host DOM", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const inside = fakeElement({ tagName: "BUTTON", text: "Inside shadow" });
    const host = fakeElement({ tagName: "DIV" });
    (host as FakeElement & { shadowRoot?: unknown }).shadowRoot = {
      querySelectorAll: (_selector: string) => [inside],
    };
    const dom = createDom([host]);
    const snapshotPage = vm.runInContext(
      `(${extractFunction(serviceWorker, "snapshotPage")})`,
      dom.context,
    ) as (generation: string) => {
      refs: Array<{ ref: string; role: string; name: string }>;
      content: string;
    };
    const result = snapshotPage("shadow-1");
    expect(result.refs).toContainEqual(expect.objectContaining({
      role: "button", name: "Inside shadow",
    }));
    expect(result.content).toContain("Inside shadow");
    expect(inside.getAttribute("data-mcp-v3-ref")).toBeNull();
    expect(host.getAttribute("data-mcp-v3-ref")).toBeNull();
  });

  it("invalidates refs from an older snapshot generation", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const snapshotPageSource = extractFunction(serviceWorker, "snapshotPage");
    // References live only in Chrome's isolated extension world, never as DOM attributes.

    const first = fakeElement({ tagName: "BUTTON", text: "First" });
    const second = fakeElement({ tagName: "BUTTON", text: "Second" });
    const dom = createDom([first, second]);
    const snapshotPage = vm.runInContext(
      `(${snapshotPageSource})`,
      dom.context,
    ) as (generation: string) => {
      refs: Array<{ ref: string; role: string; name: string }>;
    };
    const hasRef = vm.runInContext(
      `(ref) => globalThis.__mcpV3OwnedRefElements.has(ref)`,
      dom.context,
    ) as (ref: string) => boolean;

    const firstSnapshot = snapshotPage("generation1");
    const staleRef = firstSnapshot.refs[0]!.ref;

    dom.setInteractiveElements([second]);
    const secondSnapshot = snapshotPage("generation2");
    const currentRef = secondSnapshot.refs[0]!.ref;

    expect(staleRef).not.toBe(currentRef);
    expect(hasRef(staleRef)).toBe(false);
    expect(hasRef(currentRef)).toBe(true);
    expect(first.getAttribute("data-mcp-v3-ref")).toBeNull();
    expect(second.getAttribute("data-mcp-v3-ref")).toBeNull();
    expect(first.clickCount).toBe(0);
    expect(second.clickCount).toBe(0);
  });

  it("groups only explicit MCP-created tab ids for the same task", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const groupCalls: Array<Record<string, unknown>> = [];
    const updates: Array<{ groupId: number; value: Record<string, unknown> }> = [];
    const context = vm.createContext({
      Map,
      Number,
      chrome: {
        tabs: {
          group: async (input: Record<string, unknown>) => {
            groupCalls.push(input);
            return typeof input.groupId === "number" ? input.groupId : 17;
          },
        },
        tabGroups: {
          update: async (groupId: number, value: Record<string, unknown>) => {
            updates.push({ groupId, value });
          },
        },
      },
    });
    vm.runInContext("const taskGroups = new Map(); async function rememberMcpGroup() {}", context);
    vm.runInContext(`${extractConst(serviceWorker, "MCP_TASK_GROUP_COLORS")}
${extractConst(serviceWorker, "MAX_MCP_GROUP_LABEL_CHARS")}
${extractFunction(serviceWorker, "mcpTaskGroupStyle")}`, context);
    const assignMcpTaskGroup = vm.runInContext(
      `(${extractFunction(serviceWorker, "assignMcpTaskGroup")})`,
      context,
    ) as (tabId: number, taskId: string, owned: Record<string, unknown>) => Promise<number>;

    const owned: Record<string, unknown> = {};
    await expect(assignMcpTaskGroup(41, "task-a", owned)).resolves.toBe(17);
    owned["41"] = { taskId: "task-a", mcpGroupId: 17 };
    await expect(assignMcpTaskGroup(42, "task-a", { groupId: 17, windowId: 4 })).resolves.toBe(17);

    expect(groupCalls).toEqual([
      { tabIds: 41 },
      { tabIds: 42, groupId: 17 },
    ]);
    expect(updates).toEqual([{ groupId: 17, value: { title: "MCP", color: expect.any(String) } }]);
  });

  it("joins a verified existing task group after worker state loss", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const groupCalls: Array<Record<string, unknown>> = [];
    const context = vm.createContext({
      Map,
      Number,
      Object,
      chrome: {
        tabs: {
          group: async (input: Record<string, unknown>) => {
            groupCalls.push(input);
            return Number(input.groupId);
          },
        },
        tabGroups: { update: async () => undefined },
      },
    });
    vm.runInContext("const taskGroups = new Map(); async function rememberMcpGroup() {}", context);
    vm.runInContext(`${extractConst(serviceWorker, "MCP_TASK_GROUP_COLORS")}
${extractConst(serviceWorker, "MAX_MCP_GROUP_LABEL_CHARS")}
${extractFunction(serviceWorker, "mcpTaskGroupStyle")}`, context);
    const assignMcpTaskGroup = vm.runInContext(
      `(${extractFunction(serviceWorker, "assignMcpTaskGroup")})`,
      context,
    ) as (tabId: number, taskId: string, owned: Record<string, unknown>) => Promise<number>;

    await expect(assignMcpTaskGroup(52, "task-recovered", { groupId: 23, windowId: 4 })).resolves.toBe(23);

    expect(groupCalls).toEqual([{ tabIds: 52, groupId: 23 }]);
  });

  it("gives each task group its own label and color", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const context = vm.createContext({ URL });
    vm.runInContext(`${extractConst(serviceWorker, "MCP_TASK_GROUP_COLORS")}
${extractConst(serviceWorker, "MAX_MCP_GROUP_LABEL_CHARS")}`, context);
    const mcpTaskGroupStyle = vm.runInContext(
      `(${extractFunction(serviceWorker, "mcpTaskGroupStyle")})`,
      context,
    ) as (taskId: string, label?: string) => { title: string; color: string };

    expect(mcpTaskGroupStyle("task-a", "https://www.example.com/path?q=1").title).toBe("MCP · example.com");
    expect(mcpTaskGroupStyle("task-a", "Conferir pedidos da loja online de roupas").title)
      .toBe("MCP · Conferir pedidos da loj…");
    expect(mcpTaskGroupStyle("task-a", "  ").title).toBe("MCP");
    expect(mcpTaskGroupStyle("task-a").color).toBe(mcpTaskGroupStyle("task-a", "other").color);
    const colors = new Set(["t1", "t2", "t3", "t4", "t5", "t6"].map((taskId) => mcpTaskGroupStyle(taskId).color));
    expect(colors.size).toBeGreaterThan(1);
    expect(colors.has("grey")).toBe(false);
  });

  it("keeps anonymous opens isolated and reuses only the named task", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const groupCalls: Array<{ tabId: number; taskId: string }> = [];
    let owned: Record<string, Record<string, unknown>> = {};
    let nextTabId = 80;
    const context = vm.createContext({
      Object,
      crypto: { randomUUID: () => "uuid-" + nextTabId },
      chrome: {
        tabs: {
          create: async ({ url }: { url: string }) => ({ id: nextTabId++, url }),
          get: async (id: number) => ({ id, url: "https://example.com/", title: "Example" }),
          update: async () => undefined,
        },
      },
      assertPersonalNavigationTarget: (url: string) => url,
      throwIfAborted: () => undefined,
      waitForTabComplete: async () => undefined,
      withOwnershipLock: async <T>(work: () => Promise<T>) => work(),
      readOwnedTabs: async () => structuredClone(owned),
      writeOwnedTabs: async (next: typeof owned) => { owned = structuredClone(next); },
      assignMcpTaskGroup: async (tabId: number, taskId: string) => {
        groupCalls.push({ tabId, taskId });
        return 9;
      },
      pendingMcpTabs: new Set(),
      resumePersonalTask: async () => 0,
      takePersonalTaskHome: async () => undefined,
      enforcePersonalTaskTabLimit: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
    });
    vm.runInContext(`const PERSONAL_PREFIX = "personal:";
${extractFunction(serviceWorker, "findPersonalTaskPlacement")}
${extractFunction(serviceWorker, "toBrowserTab")}
${extractFunction(serviceWorker, "registerOpenedPersonalTab")}`, context);
    const open = vm.runInContext(`(${extractFunction(serviceWorker, "open")})`, context) as (
      input: Record<string, unknown>,
    ) => Promise<{ tab: Record<string, unknown>; restoredFromCache?: boolean }>;

    const first = await open({ url: "https://example.com/", reusable: true });
    const second = await open({ url: "https://example.com/" });
    const named = await open({ url: "https://example.com/", taskId: "task-named" });
    const restored = await open({ url: "https://example.com/", taskId: "task-named", reusable: true });
    const anonymous = await open({ url: "https://example.com/", reusable: true });

    expect(first.tab).toMatchObject({ taskId: "task-uuid-80", lifecycle: "task-scoped" });
    expect(first.tab).not.toHaveProperty("generatedTaskId");
    expect(second.tab.taskId).toBe("task-uuid-81");
    expect(named.tab.taskId).toBe("task-named");
    expect(restored).toMatchObject({ restoredFromCache: true, tab: { tabId: "personal:82" } });
    expect(anonymous.tab.taskId).toBe("task-uuid-83");
    expect(anonymous.restoredFromCache).toBeUndefined();
    expect(groupCalls).toEqual([
      { tabId: 80, taskId: "task-uuid-80" },
      { tabId: 81, taskId: "task-uuid-81" },
      { tabId: 82, taskId: "task-named" },
      { tabId: 83, taskId: "task-uuid-83" },
    ]);
  });

  it("opens explicit local files and ordinary Chrome pages while preserving native permission and group fences", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const owned: Record<string, Record<string, unknown>> = {};
    const live = new Map<number, { id: number; url: string; groupId: number; status: string }>();
    let allowFile = false;
    let next = 1;
    const context = vm.createContext({
      URL, Map, Set, Object, Date, Number, String, Array,
      crypto: { randomUUID: () => "task-fixture" },
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      throwIfAborted: () => undefined,
      waitForTabComplete: async () => undefined,
      withOwnershipLock: async (fn: () => Promise<unknown>) => fn(),
      readOwnedTabs: async () => owned, writeOwnedTabs: async () => undefined,
      findPersonalTaskPlacement: async () => undefined,
      enforcePersonalTaskTabLimit: () => undefined,
      resumePersonalTask: async () => undefined,
      assignMcpTaskGroup: async (id: number) => { live.get(id)!.groupId = 4; return 4; },
      pendingMcpTabs: new Set(), axTargetsByTab: new Map(),
      chromeTabIdFrom: (id: string) => Number(id.split(":")[1]),
      preservePersonalConsole: async () => undefined, settlePersonalDom: async () => undefined,
      chrome: {
        extension: { isAllowedFileSchemeAccess: async () => allowFile },
        permissions: { contains: async () => allowFile },
        webNavigation: { getFrame: async ({ tabId }: { tabId: number }) =>
          ({ url: live.get(tabId)?.url, documentId: "document-" + tabId, documentLifecycle: "active" }) },
        tabs: {
          create: async ({ url }: { url: string }) => {
            const tab = { id: next++, url, groupId: -1, status: "complete" };
            live.set(tab.id, tab); return tab;
          },
          get: async (id: number) => live.get(id),
          update: async (id: number, input: { url: string }) => { Object.assign(live.get(id)!, input); return live.get(id); },
          remove: async (id: number) => { live.delete(id); },
        },
      },
    });
    vm.runInContext('const PERSONAL_PREFIX = "personal:"; const BLOCKED_PRIVATE_ORIGINS = new Set();', context);
    for (const name of ["localHtmlUrl", "readLocalHtmlGrant", "refreshLocalHtmlGrant", "personalChromePageUrl",
      "assertPersonalNavigationTarget", "open", "registerOpenedPersonalTab", "toBrowserTab",
      "requireOwnedMetadata", "updateMetadata", "navigate"]) {
      vm.runInContext(extractFunction(serviceWorker, name), context);
    }
    const open = vm.runInContext("open", context) as (input: Record<string, unknown>) => Promise<{ tab: Record<string, unknown> }>;
    const requireOwned = vm.runInContext("requireOwnedMetadata", context) as (id: number) => Promise<unknown>;
    const navigate = vm.runInContext("navigate", context) as (input: Record<string, unknown>) => Promise<unknown>;
    const file = "file:///C:/preview.txt";
    await expect(open({ url: file })).rejects.toMatchObject({ code: "LOCAL_FILE_ACCESS_REQUIRED" });
    expect(live.size).toBe(0);
    allowFile = true;
    await expect(open({ url: file })).resolves.toMatchObject({ tab: { ownership: "mcp", url: file, localHtmlShared: true } });
    expect(owned["1"]).toMatchObject({ localHtmlGrant: { url: file, documentId: "document-1" }, mcpGroupId: 4 });
    await expect(requireOwned(1)).resolves.toMatchObject({ localHtmlGrant: { url: file } });
    live.get(1)!.groupId = -1;
    await expect(requireOwned(1)).rejects.toMatchObject({ code: "TAB_NOT_OWNED" });
    await expect(open({ url: "chrome://settings/" })).resolves.toMatchObject({ tab: { url: "chrome://settings/" } });
    await expect(requireOwned(2)).rejects.toMatchObject({ code: "NAVIGATION_BLOCKED" });
    await expect(navigate({ tabId: "personal:2", url: "chrome://extensions/" })).resolves.toMatchObject({ tab: { url: "chrome://extensions/" } });
    await expect(requireOwned(2)).rejects.toMatchObject({ code: "NAVIGATION_BLOCKED" });
    await expect(navigate({ tabId: "personal:2", url: "http://localhost:3000/" })).resolves.toMatchObject({ tab: { url: "http://localhost:3000/" } });
    await expect(requireOwned(2)).resolves.toMatchObject({ ownership: "mcp" });
    await expect(open({ url: "chrome://password-manager/" })).rejects.toMatchObject({ code: "NAVIGATION_BLOCKED" });
  });

  it("opens another tab in the live task group's window instead of the focused window", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    let owned: Record<string, Record<string, unknown>> = {
      "9": { taskId: "task-a", ownership: "mcp", mcpGroupId: 99 },
      "10": { mcpGroupKey: "task-a", ownership: "user", mcpGroupId: 17 },
      "11": { taskId: "task-b", ownership: "mcp", mcpGroupId: 18 },
    };
    const tabs = new Map([
      [9, { id: 9, windowId: 9, groupId: 98, url: "https://example.com/" }],
      [10, { id: 10, windowId: 4, groupId: 17, url: "https://example.com/" }],
      [11, { id: 11, windowId: 9, groupId: 18, url: "https://example.org/" }],
    ]);
    const creates: Array<Record<string, unknown>> = [];
    const groups: Array<Record<string, unknown>> = [];
    let rejectJoin = false;
    const context = vm.createContext({
      chrome: {
        tabs: {
          get: async (id: number) => {
            const tab = tabs.get(id);
            if (!tab) throw new Error("No tab");
            return tab;
          },
          create: async (input: Record<string, unknown>) => {
            creates.push(input);
            const tab = { id: 12 + creates.length, windowId: Number(input.windowId ?? 9),
              groupId: -1, url: String(input.url) };
            tabs.set(tab.id, tab);
            return tab;
          },
          group: async (input: Record<string, unknown>) => {
            groups.push(input);
            const tab = tabs.get(Number(input.tabIds))!;
            if (input.groupId === 17 && (tab.windowId !== 4 || rejectJoin)) throw new Error("Group unavailable");
            tab.groupId = Number(input.groupId ?? 19);
            return tab.groupId;
          },
          remove: async (id: number) => { tabs.delete(id); },
        },
        tabGroups: { update: async () => undefined },
      },
      assertPersonalNavigationTarget: (url: string) => url,
      throwIfAborted: () => undefined,
      waitForTabComplete: async () => undefined,
      withOwnershipLock: async <T>(work: () => Promise<T>) => work(),
      readOwnedTabs: async () => structuredClone(owned),
      writeOwnedTabs: async (next: typeof owned) => { owned = structuredClone(next); },
      pendingMcpTabs: new Set(),
      resumePersonalTask: async () => 0,
      enforcePersonalTaskTabLimit: () => undefined,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
      taskGroups: new Map(),
      rememberMcpGroup: async () => undefined,
    });
    vm.runInContext(`const PERSONAL_PREFIX = "personal:";
${extractConst(serviceWorker, "MCP_TASK_GROUP_COLORS")}
${extractConst(serviceWorker, "MAX_MCP_GROUP_LABEL_CHARS")}
${extractFunction(serviceWorker, "mcpTaskGroupStyle")}
${extractFunction(serviceWorker, "assignMcpTaskGroup")}
${extractFunction(serviceWorker, "findPersonalTaskPlacement")}
${extractFunction(serviceWorker, "toBrowserTab")}
${extractFunction(serviceWorker, "registerOpenedPersonalTab")}`, context);
    const open = vm.runInContext(`(${extractFunction(serviceWorker, "open")})`, context) as (
      input: Record<string, unknown>,
    ) => Promise<{ tab: Record<string, unknown> }>;
    await open({ url: "https://example.net/", taskId: "task-a" });
    expect(creates).toEqual([{ url: "https://example.net/", active: true, windowId: 4 }]);
    expect(groups).toEqual([{ tabIds: 13, groupId: 17 }]);
    expect(owned["13"]?.mcpGroupId).toBe(17);
    expect(tabs.get(11)?.groupId).toBe(18);
    rejectJoin = true;
    await expect(open({ url: "https://example.net/next", taskId: "task-a" }))
      .rejects.toMatchObject({ code: "STATE_NOT_REACHED" });
    expect(groups).toEqual([{ tabIds: 13, groupId: 17 }, { tabIds: 14, groupId: 17 }]);
    expect(tabs.has(14)).toBe(false);
    expect(owned["14"]).toBeUndefined();
    expect(tabs.get(10)?.groupId).toBe(17);
  });

  it("tolerates Chrome refusing first-time grouping or title", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    let groupFails = true;
    const context = vm.createContext({
      Map,
      Number,
      Object,
      chrome: {
        tabs: {
          group: async () => {
            if (groupFails) throw new Error("Tabs cannot be grouped in this window.");
            return 8;
          },
        },
        tabGroups: { update: async () => { throw new Error("Group title refused."); } },
      },
    });
    vm.runInContext("const taskGroups = new Map(); async function rememberMcpGroup() {}", context);
    vm.runInContext(`${extractConst(serviceWorker, "MCP_TASK_GROUP_COLORS")}
${extractConst(serviceWorker, "MAX_MCP_GROUP_LABEL_CHARS")}
${extractFunction(serviceWorker, "mcpTaskGroupStyle")}`, context);
    const assignMcpTaskGroup = vm.runInContext(
      `(${extractFunction(serviceWorker, "assignMcpTaskGroup")})`,
      context,
    ) as (tabId: number, taskId: string, owned: Record<string, unknown>) => Promise<number | undefined>;

    await expect(assignMcpTaskGroup(71, "task-b", {})).resolves.toBeUndefined();
    groupFails = false;
    await expect(assignMcpTaskGroup(72, "task-b", {})).resolves.toBe(8);
  });

  it("does not miss tab completion between the status check and listener registration", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    let checks = 0;
    const listeners = new Set<unknown>();
    const context = vm.createContext({
      setTimeout, clearTimeout,
      throwIfAborted: () => undefined,
      chrome: { tabs: {
        get: async () => ({ status: ++checks === 1 ? "loading" : "complete" }),
        onUpdated: {
          addListener: (listener: unknown) => listeners.add(listener),
          removeListener: (listener: unknown) => listeners.delete(listener),
        },
      } },
    });
    vm.runInContext(extractFunction(serviceWorker, "waitForTabComplete"), context);
    const wait = vm.runInContext("waitForTabComplete", context) as
      (tab: number, timeout: number) => Promise<void>;
    await expect(wait(7, 1000)).resolves.toBeUndefined();
    expect(checks).toBe(2);
    expect(listeners.size).toBe(0);
  });

  it("groups a newly opened tab before waiting for the page to load", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const openSource = extractFunction(serviceWorker, "open");
    expect(openSource.indexOf("registerOpenedPersonalTab(tab")).toBeGreaterThan(openSource.indexOf("chrome.tabs.create("));
    const registerSource = extractFunction(serviceWorker, "registerOpenedPersonalTab");
    const grouping = registerSource.indexOf("assignMcpTaskGroup(tab.id");
    expect(grouping).toBeGreaterThan(-1);
    expect(grouping).toBeLessThan(registerSource.indexOf("waitForTabComplete(tab.id"));
  });

  it("shares a tab dragged into a task group, releases a tab dragged out and keeps a page's new tabs in the task", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const harness = groupHarness(serviceWorker);
    const { chromeTabs, owned, notifications, follow } = harness;
    chromeTabs.set(1, { id: 1, url: "https://shop.example/a", groupId: 5, title: "Loja" });
    harness.setOwned({ "1": { tabId: "personal:1", taskId: "t1", ownership: "mcp", mcpGroupId: 5 } });
    harness.groups.set(5, { title: "MCP · t1" });
    await harness.remember(5, "t1");

    // The user drags their own tab into the task's group: shared with t1, and told how to stop.
    chromeTabs.set(2, { id: 2, url: "https://shop.example/b", groupId: 5, title: "Carrinho" });
    await follow(2, 5);
    expect(owned()["2"]).toMatchObject({ taskId: "t1", ownership: "user", mcpGroupId: 5, protected: true });
    expect(harness.badges).toContainEqual([2, "MCP"]);
    expect(notifications.at(-1)).toEqual(["mcp-share:2", {
      type: "basic", iconUrl: "data:,", title: "Aba compartilhada com MCP · t1",
      message: "Carrinho Para parar, tire a aba do grupo ou use o MCP V3.", priority: 1 }]);

    // A page of the task opens a tab in the group: it is the task's own.
    chromeTabs.set(3, { id: 3, url: "https://shop.example/c", groupId: 5, openerTabId: 1 });
    await follow(3, 5);
    expect(owned()["3"]).toMatchObject({ taskId: "t1", ownership: "mcp", mcpGroupId: 5 });

    // Common Chrome pages may join for navigation, not privileged script access.
    chromeTabs.set(4, { id: 4, url: "chrome://settings", groupId: 5 });
    await follow(4, 5);
    expect(owned()["4"]).toMatchObject({ ownership: "user", mcpGroupId: 5 });
    expect(harness.ungrouped).not.toContain(4);

    // Dragging tabs out gives them back, still open; an extension's own grouping is ignored.
    chromeTabs.get(2)!.groupId = -1;
    await follow(2, -1);
    chromeTabs.get(1)!.groupId = -1;
    await follow(1, -1);
    expect(owned()["2"]).toBeUndefined();
    expect(owned()["1"]).toBeUndefined();
    expect(harness.badges).toContainEqual([2, ""]);
    expect(harness.removed).toEqual([]);
    harness.pending.add(7);
    chromeTabs.set(7, { id: 7, url: "https://shop.example/d", groupId: 5 });
    await follow(7, 5);
    expect(owned()["7"]).toBeUndefined();

    // A retired "ask on drag" preference no longer hides approval inside
    // the removed popup: dragging into the task's group shares immediately.
    harness.local.set("mcpV3ConfirmDragShare", true);
    chromeTabs.set(8, { id: 8, url: "https://shop.example/e", groupId: 5, title: "Pedido" });
    await follow(8, 5);
    expect(owned()["8"]).toMatchObject({ taskId: "t1", ownership: "user" });
    expect(harness.badges).toContainEqual([8, "MCP"]);
    chromeTabs.set(9, { id: 9, url: "https://shop.example/f", groupId: 5 });
    await follow(9, 5);
    expect(owned()["9"]).toMatchObject({ taskId: "t1", ownership: "user" });
    chromeTabs.get(9)!.groupId = -1;
    await follow(9, -1);
    expect(owned()["9"]).toBeUndefined();
    expect(harness.ungrouped).not.toContain(9);
  });

  it("recovers registered task and popup group identities without adopting visually matching orphan groups", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const harness = groupHarness(serviceWorker);
    harness.chromeTabs.set(1, { id: 1, url: "https://example.com/", groupId: 5 });
    harness.chromeTabs.set(2, { id: 2, url: "https://example.com/shared", groupId: 6 });
    harness.chromeTabs.set(3, { id: 3, url: "https://example.com/unshared", groupId: 7 });
    harness.groups.set(5, { title: "MCP · task" });
    harness.groups.set(6, { title: "MCP · shared" });
    harness.groups.set(7, { title: "MCP · orphan" });
    harness.setOwned({
      "1": { tabId: "personal:1", ownership: "mcp", taskId: "old-chat-task", mcpGroupId: 5 },
      "2": { tabId: "personal:2", ownership: "user", mcpGroupKey: "shared-previous", mcpGroupId: 6 },
    });
    // Both concurrent writes survive the same storage read-modify-write window.
    await Promise.all([harness.remember(5, "old-chat-task"), harness.remember(6, "shared-previous")]);
    expect(harness.session.get("mcpV3GroupTasks")).toEqual({ "5": "old-chat-task", "6": "shared-previous" });
    harness.session.delete("mcpV3GroupTasks");
    expect(await harness.recoverGroup(5)).toBe("old-chat-task");
    expect(await harness.recoverGroup(6)).toBe("shared-previous");
    expect(await harness.recoverGroup(7)).toBeUndefined();
    expect(harness.owned()["3"]).toBeUndefined();
    await harness.remember(7, "shared-recovered-previous");
    // A late group event must not silently adopt an orphan's existing sibling.
    await harness.follow(3, 7);
    expect(harness.owned()["3"]).toBeUndefined();
    expect(await harness.diagnostics(new Map([[5, { groupId: 5, tabCount: 1, taskId: "old-chat-task" }],
      [6, { groupId: 6, tabCount: 1 }]]), 0)).toMatchObject({ unregisteredGroupCount: 1, detachedTabCount: 0 });

    harness.chromeTabs.set(4, { id: 4, url: "file:///C:/private/preview.html", groupId: 5 });
    await harness.follow(4, 5);
    expect(harness.owned()["4"]).toBeUndefined();
    expect(harness.ungrouped).toContain(4);
    expect(await harness.diagnostics(new Map(), 0)).toMatchObject({ lastRefusal: { code: "LOCAL_FILE_ACCESS_REQUIRED" } });
    expect(JSON.stringify(await harness.diagnostics(new Map(), 0))).not.toContain("private/preview");
  });

  it("shares tabs dragged into a popup share's group without a task and gives them back when dragged out", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const harness = groupHarness(serviceWorker);
    const { chromeTabs, owned, follow } = harness;
    chromeTabs.set(5, { id: 5, url: "https://mail.example/inbox", groupId: 40 });
    harness.setOwned({ "5": { tabId: "personal:5", ownership: "user", protected: true, mcpGroupId: 40 } });
    harness.groups.set(40, { title: "MCP · mail.example" });
    await harness.remember(40, "shared-uuid-1");

    await follow(5, 40);
    chromeTabs.set(6, { id: 6, url: "https://mail.example/sent", groupId: 40, title: "Enviados" });
    await follow(6, 40);
    expect(owned()["6"]).toMatchObject({ ownership: "user", mcpGroupId: 40 });
    expect(owned()["6"]).not.toHaveProperty("taskId");
    expect(owned()["5"]).not.toHaveProperty("taskId");

    chromeTabs.get(5)!.groupId = -1;
    await follow(5, -1);
    expect(owned()["5"]).toBeUndefined();
    expect(owned()["6"]).toBeDefined();
    expect(harness.removed).toEqual([]);
  });

  it("keeps a tab MCP moved into a window of its own, even when Chrome reports the move late", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const harness = groupHarness(serviceWorker);
    const { chromeTabs, owned, follow } = harness;
    chromeTabs.set(1, { id: 1, url: "https://shop.example/a", groupId: 5 });
    harness.setOwned({ "1": { tabId: "personal:1", taskId: "t1", ownership: "mcp", mcpGroupId: 5 } });
    harness.groups.set(5, { title: "MCP · shop.example", color: "green" });
    await harness.remember(5, "t1");

    // The resize moved the tab out of its group: it gets a look-alike group in its window.
    chromeTabs.get(1)!.groupId = -1;
    await harness.regroup(1, 5, 2);
    const moved = owned()["1"]!;
    expect(moved).toMatchObject({ taskId: "t1", ownership: "mcp" });
    expect(moved.mcpGroupId).not.toBe(5);
    expect(harness.groups.get(moved.mcpGroupId as number)).toEqual({
      windowId: 2, title: "MCP · shop.example", color: "green" });

    // Chrome's events for the move arrive afterwards and do not release the tab.
    await follow(1, -1);
    await follow(1, moved.mcpGroupId as number);
    expect(owned()["1"]).toMatchObject({ taskId: "t1", mcpGroupId: moved.mcpGroupId });

    // The user dragging it out of the new group still gives it back.
    chromeTabs.get(1)!.groupId = -1;
    await follow(1, -1);
    expect(owned()["1"]).toBeUndefined();
    expect(harness.removed).toEqual([]);
  });

  it("pauses a task in its collapsed group, refuses work there and resumes it, closing it after a day", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const harness = groupHarness(serviceWorker);
    harness.chromeTabs.set(1, { id: 1, url: "https://shop.example/a", groupId: 5 });
    harness.chromeTabs.set(2, { id: 2, url: "https://shop.example/b", groupId: 5 });
    harness.setOwned({
      "1": { tabId: "personal:1", taskId: "t1", ownership: "mcp", mcpGroupId: 5 },
      "2": { tabId: "personal:2", taskId: "t1", ownership: "user", mcpGroupId: 5 },
    });
    harness.groups.set(5, { title: "MCP · Loja" });

    await expect(harness.pause("t1", [
      { chromeTabId: 1, tabId: "personal:1", shared: false }, { chromeTabId: 2, tabId: "personal:2", shared: true },
    ])).resolves.toEqual({ completed: true, taskId: "t1", closedTabs: 0, closedTabIds: [], pausedTabs: 2,
      pausedTabIds: ["personal:1", "personal:2"], browserClosed: false });
    expect(harness.groups.get(5)).toEqual({ title: "MCP · Loja (em espera)", collapsed: true });
    expect(harness.clearedPlans).toEqual([]);
    await expect(harness.refuse("click", { tabId: "personal:1" })).rejects.toMatchObject({
      code: "ACTION_BLOCKED_BY_POLICY", message: expect.stringContaining("Task t1 is paused") });
    await expect(harness.refuse("tabs", { tabId: "personal:1" })).resolves.toBeUndefined();

    await expect(harness.resume("t1")).resolves.toBe(2);
    expect(harness.groups.get(5)).toEqual({ title: "MCP · Loja", collapsed: false });
    await expect(harness.refuse("click", { tabId: "personal:1" })).resolves.toBeUndefined();

    // A pause nobody came back to ends like a finished task.
    await harness.pause("t1", [{ chromeTabId: 1, tabId: "personal:1", shared: false }]);
    await harness.sweep();
    expect(harness.finished).toEqual([]);
    harness.setOwned({ ...harness.owned(), "1": { ...harness.owned()["1"], pausedAt: "2026-10-01T00:00:00.000Z" } });
    await harness.sweep();
    expect(harness.finished).toEqual([{ taskId: "t1" }]);
  });

  it("enforces a per-task tab limit without requiring a plan", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const context = vm.createContext({ Object, Number,
      coded: (code: string, message: string) => Object.assign(new Error(message), { code }),
    });
    vm.runInContext('const MAX_PERSONAL_TASK_TABS = 20;', context);
    vm.runInContext(extractFunction(serviceWorker, "countPersonalTaskTabs"), context);
    const limit = vm.runInContext(
      `(${extractFunction(serviceWorker, "enforcePersonalTaskTabLimit")})`, context) as
      (owned: Record<string, unknown>, taskId: string) => void;
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [
      String(200 + index), { taskId: "t3" },
    ]));
    expect(() => limit(many, "t3")).toThrow("already has 20 tabs");
    expect(() => limit(many, "t4")).not.toThrow();
  });

  it("serializes mutations that share the same queue key", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const context = vm.createContext({ Map, Promise });
    vm.runInContext("const mutationQueues = new Map();", context);
    const enqueueMutation = vm.runInContext(
      `(${extractFunction(serviceWorker, "enqueueMutation")})`,
      context,
    ) as <T>(key: string, work: () => Promise<T>) => Promise<T>;

    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const events: string[] = [];

    const first = enqueueMutation("tab:personal:1", async () => {
      events.push("first:start");
      firstStarted.resolve();
      await releaseFirst.promise;
      events.push("first:end");
      return "first";
    });
    await firstStarted.promise;

    const second = enqueueMutation("tab:personal:1", async () => {
      events.push("second:start");
      return "second";
    });
    await Promise.resolve();

    expect(events).toEqual(["first:start"]);
    releaseFirst.resolve();

    await expect(Promise.all([first, second])).resolves.toEqual(["first", "second"]);
    expect(events).toEqual(["first:start", "first:end", "second:start"]);
  });

  it("serializes ownership read-modify-write sections", async () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const context = vm.createContext({ Promise });
    vm.runInContext("let ownershipTail = Promise.resolve();", context);
    const withOwnershipLock = vm.runInContext(
      `(${extractFunction(serviceWorker, "withOwnershipLock")})`,
      context,
    ) as <T>(work: () => Promise<T>) => Promise<T>;

    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const events: string[] = [];

    const first = withOwnershipLock(async () => {
      events.push("first:start");
      firstStarted.resolve();
      await releaseFirst.promise;
      events.push("first:end");
      return 1;
    });
    await firstStarted.promise;

    const second = withOwnershipLock(async () => {
      events.push("second:start");
      return 2;
    });
    await Promise.resolve();

    expect(events).toEqual(["first:start"]);
    releaseFirst.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
    expect(events).toEqual(["first:start", "first:end", "second:start"]);
  });

  it("materializes cooperative cancellation and owned-tab removal hooks", () => {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);

    expect(serviceWorker).toContain('message?.type === "cancel"');
    expect(serviceWorker).toContain('inFlightRequests.get(message.id)?.abort("cancelled")');
    expect(serviceWorker).toContain("chrome.tabs.onRemoved.addListener");
    expect(serviceWorker).toContain("void removeOwnedTab(tabId)");
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function extractFunction(source: string, name: string): string {
  const functionStart = source.indexOf(`function ${name}(`);
  if (functionStart < 0) throw new Error(`Function not found: ${name}`);
  const start = source.slice(Math.max(0, functionStart - 6), functionStart) === "async "
    ? functionStart - 6
    : functionStart;
  const brace = source.indexOf("{", functionStart);
  if (brace < 0) throw new Error(`Function body not found: ${name}`);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        const original = source.slice(start, index + 1);
        const dependencies = ["executeOwnedPersonalScript", "guardLocalHtmlOperation", "acquireLocalHtmlScope", "sendScopedPersonalCommand", "assertCloudDisplayedFrame"]
          .filter(helper => name !== helper && original.includes(helper + "("))
          .map(helper => extractFunction(source, helper));
        const body = [...dependencies, original].join("\n");
        if (["attachGuardedDebugger", "detachPersonalDebugger"].includes(name)) {
          return extractFunction(source, "waitPersonalDebuggerTransition") + "\n" + body;
        }
        if (["detachGuardedDebugger", "releasePersonalTaskDebugger"].includes(name)) {
          return extractFunction(source, "detachPersonalDebugger") + "\n" + body;
        }
        if (name === "readPersonalNetwork") {
          return ["safeNetworkUrl", "safeNetworkHeaders", "safeNetworkBody",
            "startPersonalNetworkCapture", "stopPersonalNetworkCapture"]
            .map((helper) => extractFunction(source, helper)).join("\n") + "\n" + body;
        }
        if (["click", "scroll", "hover", "screenshot", "press", "fill", "typeText", "drag"].includes(name) && body.includes("recoverInterruptedPersonalInput(")) {
          return ["recoverInterruptedPersonalInput", "waitPersonalInputAcknowledgement"]
            .map(helper => extractFunction(source, helper)).join("\n") + "\n" + body;
        }
        if (["directFrameAction", "runPersonalLegacyMutation"].includes(name)) {
          return ["borrowPersonalDebugger", "attachGuardedDebugger", "detachGuardedDebugger",
            "recoverInterruptedPersonalInput", "waitPersonalInputAcknowledgement"]
            .map(helper => extractFunction(source, helper)).join("\n") + "\n" + body;
        }
        if (name !== "attachGuardedDebugger" && name !== "detachGuardedDebugger" &&
            name !== "borrowPersonalDebugger" &&
            (body.includes("attachGuardedDebugger(") || body.includes("detachGuardedDebugger("))) {
          return ["borrowPersonalDebugger", "attachGuardedDebugger", "detachGuardedDebugger"]
            .map((helper) => extractFunction(source, helper)).join("\n") + "\n" + body;
        }
        return body;
      }
    }
  }
  throw new Error(`Function body is incomplete: ${name}`);
}

function createDom(initialElements: FakeElement[]) {
  let interactiveElements = initialElements;
  const allElements = new Set<FakeElement>(initialElements);
  const document = {
    body: { innerText: "Login page" },
    title: "Test",
    querySelectorAll(selector: string) {
      if (selector === "[data-mcp-v3-ref]") {
        return [...allElements].filter((element) =>
          element.getAttribute("data-mcp-v3-ref") !== null
        );
      }
      return interactiveElements;
    },
    querySelector(selector: string) {
      const match = /^\[data-mcp-v3-ref='(.+)'\]$/u.exec(selector);
      if (!match) return null;
      return [...allElements].find(
        (element) => element.getAttribute("data-mcp-v3-ref") === match[1],
      ) ?? null;
    },
    getElementById() {
      return null;
    },
  };
  const context = vm.createContext({
    document,
    location: { href: "https://example.test/" },
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    CSS: { escape: (value: string) => value },
    Array,
    String,
  });
  return {
    context,
    setInteractiveElements(elements: FakeElement[]) {
      interactiveElements = elements;
      for (const element of elements) allElements.add(element);
    },
  };
}

function fakeElement(options: {
  tagName: string;
  text?: string;
  value?: string;
  attributes?: Record<string, string>;
  labels?: Array<{ innerText?: string; textContent?: string }>;
  checked?: boolean;
  disabled?: boolean;
  required?: boolean;
  selected?: boolean;
  multiple?: boolean;
}) {
  const attributes = new Map(Object.entries(options.attributes ?? {}));
  let clickCount = 0;
  return {
    tagName: options.tagName,
    innerText: options.text ?? "",
    textContent: options.text ?? "",
    value: options.value ?? "",
    labels: options.labels ?? [],
    checked: options.checked,
    disabled: options.disabled,
    required: options.required,
    selected: options.selected,
    multiple: options.multiple,
    get clickCount() {
      return clickCount;
    },
    getAttribute(name: string) {
      return attributes.get(name) ?? null;
    },
    setAttribute(name: string, value: string) {
      attributes.set(name, value);
    },
    removeAttribute(name: string) {
      attributes.delete(name);
    },
    getBoundingClientRect() {
      return { width: 100, height: 30 };
    },
    scrollIntoView() {},
    focus() {},
    click() {
      clickCount += 1;
    },
  };
}

function extractConst(source: string, name: string): string {
  const line = source.split("\n").find((candidate) => candidate.startsWith(`const ${name} = `));
  if (!line) throw new Error(`Constant not found: ${name}`);
  return line;
}

const WAKE_CONSTANTS = ["PERSONAL_WAKE_KEY", "PERSONAL_WAKE_URLS", "PERSONAL_WAKE_HOSTS"];
const WAKE_FUNCTIONS = ["readPersonalWake", "isPersonalWakeUrl", "personalWakeTargetTab", "setPersonalWakeEnabled",
  "sendPersonalWakeSettings", "pushPersonalWakeSettings", "recordPersonalWakeStatus", "personalWakeInspect",
  "wakePersonalChatTab", "personalWakeStatus"];
const TASK_MESSAGE_CONSTANTS = ["PERSONAL_TASK_MESSAGES_KEY", "PERSONAL_TASK_QUESTIONS_KEY",
  "PERSONAL_TASK_MESSAGE_LIMIT", "PERSONAL_TASK_QUESTION_TTL_MS", "personalTaskMessageQueue", ...WAKE_CONSTANTS];
const TASK_MESSAGE_FUNCTIONS = ["withPersonalTaskMessages", "readPersonalTaskMessages", "writePersonalTaskMessages",
  "readPersonalTaskQuestions", "pushPersonalTaskMessages", "markPersonalTaskMessagesDelivered",
  "recordPersonalTaskQuestion", "clearPersonalTaskQuestion", "personalTaskMessageTarget", "sendPersonalTaskMessage",
  "recordPersonalExternalTaskMessage", "personalTaskInboxStatus", ...WAKE_FUNCTIONS];
const GROUP_SUPPORT_CONSTANTS = ["PERSONAL_GROUP_TASKS_KEY", "PERSONAL_PENDING_SHARES_KEY", "PERSONAL_RECOVERED_GROUP_TABS_KEY", "PERSONAL_SHARE_REFUSAL_KEY",
  "PERSONAL_CONFIRM_DRAG_KEY", "MAX_PERSONAL_TASK_TABS", "PERSONAL_PAUSE_LIMIT_MS", "PERSONAL_PAUSED_SUFFIX",
  "PERSONAL_POPUP_SHARE_PREFIX", "pendingMcpTabs", "personalSessionMapQueues", ...TASK_MESSAGE_CONSTANTS];
const GROUP_SUPPORT_FUNCTIONS = ["readSessionMap", "changeSessionMap", "rememberMcpGroup", "mcpGroupTask",
  "forgetMcpTaskGroups", "countPersonalTaskTabs", "enforcePersonalTaskTabLimit", "followPersonalTabGroup", "isPopupShareGroup",
  "attachSharedTabToTask", "releasePersonalGroupTab", "joinPersonalTaskGroup", "sharePersonalTabWithTask", "personalShareTarget", "personalChromePageUrl",
  "localHtmlUrl", "readLocalHtmlGrant", "assertLocalHtmlGrant", "refreshLocalHtmlGrant", "guardLocalHtmlOperation", "executeOwnedPersonalScript", "reloadSharedLocalHtml",
  "acquireLocalHtmlScope", "sendScopedPersonalCommand",
  "isMcpVisualGroup", "personalSharingDiagnostics", "recordPersonalShareRefusal",
  "readPendingPersonalShare", "answerPersonalShare", "refusePersonalGroupShare", "notifyPersonalShare", "personalDragShareNeedsConfirmation",
  "mcpGroupTitle",
  "pausePersonalTask", "resumePersonalTask", "stylePersonalTaskGroups",
  "refusePausedPersonalTab", "sweepPausedPersonalTasks", ...TASK_MESSAGE_FUNCTIONS];

// The task group helpers (sharing by group, the task's first tab, pausing) for a
// test that runs only part of the service worker.
function loadGroupSupport(context: VmContext, serviceWorker: string, skip: readonly string[] = []): void {
  for (const name of GROUP_SUPPORT_CONSTANTS) {
    if (!skip.includes(name)) vm.runInContext(extractConst(serviceWorker, name), context);
  }
  for (const name of GROUP_SUPPORT_FUNCTIONS) {
    if (!skip.includes(name)) vm.runInContext(extractFunction(serviceWorker, name), context);
  }
}

type FakeTab = { id: number; url?: string; groupId: number; title?: string; openerTabId?: number };

// A small Chrome for the task group helpers: tabs, groups, storage and notifications.
function groupHarness(serviceWorker: string) {
  const chromeTabs = new Map<number, FakeTab>();
  const groups = new Map<number, Record<string, unknown>>();
  const session = new Map<string, unknown>();
  const local = new Map<string, unknown>();
  const notifications: Array<[string, Record<string, unknown>]> = [];
  const badges: Array<[number, string]> = [];
  const ungrouped: number[] = [];
  const removed: number[] = [];
  const created: Array<Record<string, unknown>> = [];
  const grouped: Array<Record<string, unknown>> = [];
  const clearedPlans: Array<string | undefined> = [];
  const finished: Array<Record<string, unknown>> = [];
  const area = (store: Map<string, unknown>) => ({
    get: async (key: string) => ({ [key]: structuredClone(store.get(key)) }),
    set: async (entries: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(entries)) store.set(key, structuredClone(value));
    },
  });
  const context = vm.createContext({
    Map, Set, Object, Number, Date, Array, Promise, URL, String,
    chrome: {
      runtime: { getURL: (file: string) => "chrome-extension://ext/" + file },
      windows: { getLastFocused: async () => ({ id: 1 }) },
      tabs: {
        get: async (id: number) => {
          const tab = chromeTabs.get(id);
          if (!tab) throw new Error("No tab " + id);
          return { ...tab };
        },
        create: async (options: Record<string, unknown>) => {
          created.push(options);
          const tab = { id: 99 + created.length, url: String(options.url), groupId: -1 };
          chromeTabs.set(tab.id, tab);
          return { ...tab };
        },
        update: async (id: number, change: Record<string, unknown>) => {
          Object.assign(chromeTabs.get(id)!, change);
          return { ...chromeTabs.get(id)! };
        },
        ungroup: async (id: number) => { ungrouped.push(id); },
        group: async (options: { tabIds: number; createProperties?: Record<string, unknown> }) => {
          const groupId = 100 + groups.size;
          groups.set(groupId, { windowId: options.createProperties?.windowId });
          chromeTabs.get(options.tabIds)!.groupId = groupId;
          return groupId;
        },
        remove: async (id: number) => { removed.push(id); chromeTabs.delete(id); },
      },
      tabGroups: {
        get: async (id: number) => ({ ...groups.get(id) }),
        query: async () => [...groups].map(([id, group]) => ({ id, ...group })),
        update: async (id: number, change: Record<string, unknown>) => {
          groups.set(id, { ...groups.get(id), ...change });
        },
      },
      storage: { session: area(session), local: area(local) },
      notifications: {
        create: async (id: string, options: Record<string, unknown>) => { notifications.push([id, options]); },
        clear: async () => undefined,
      },
      action: {
        setBadgeBackgroundColor: async () => undefined,
        setBadgeText: async ({ tabId, text }: { tabId: number; text: string }) => { badges.push([tabId, text]); },
      },
    },
    assignMcpTaskGroup: async (tabId: number, taskId: string, _owned: unknown, label: string) => {
      grouped.push({ tabId, taskId, label });
      return 5;
    },
    finalizePersonalDialog: async () => undefined,
    resetPersonalViewport: async () => undefined,
    clearPersonalHandoff: async () => undefined,
    clearPersonalTabApprovals: async () => undefined,
    clearPersonalTaskApprovals: async () => undefined,
    clearPersonalConsoleHistory: async () => undefined,
    stopPersonalNetworkCapture: async () => undefined,
    releasePersonalTaskDebugger: async () => undefined,
    clearPersonalPlans: async (taskId?: string) => { clearedPlans.push(taskId); },
    readPersonalPlans: async () => ({}),
    finishTask: async (input: Record<string, unknown>) => { finished.push(input); },
  });
  vm.runInContext(`const OWNED_TABS_KEY = "mcpV3OwnedTabs"; const PERSONAL_PREFIX = "personal:"; // gitleaks:allow -- fixed browser ownership storage name, not a credential
const PERSONAL_NOTIFICATION_ICON = "data:,"; const BLOCKED_PRIVATE_ORIGINS = new Set();
const axTargetsByTab = new Map(); const personalLegacyRefsByTab = new Map(); const personalNetworkEntries = new Map(); const mutationQueues = new Map();
let ownershipTail = Promise.resolve();`, context);
  for (const name of ["withOwnershipLock", "enqueueMutation", "readOwnedTabs", "writeOwnedTabs", "removeOwnedTab",
    "coded", "chromeTabIdFrom", "isPrivateIpv4", "isPrivateHost", "assertPersonalNavigationTarget",
    "releasePersonalSharedTab", "setPersonalSharedBadge", "mcpTaskGroupStyle", "regroupMovedPersonalTab"]) {
    vm.runInContext(extractFunction(serviceWorker, name), context);
  }
  vm.runInContext(`${extractConst(serviceWorker, "MCP_TASK_GROUP_COLORS")}
${extractConst(serviceWorker, "MAX_MCP_GROUP_LABEL_CHARS")}`, context);
  loadGroupSupport(context, serviceWorker);
  const run = <T>(name: string) => vm.runInContext(name, context) as T;
  const owned = () => (local.get("mcpV3OwnedTabs") ?? {}) as Record<string, Record<string, unknown>>;
  return {
    chromeTabs, groups, local, session, notifications, badges, ungrouped, removed, created, grouped, clearedPlans, finished,
    owned,
    recoverGroup: run<(groupId: number) => Promise<string | undefined>>("mcpGroupTask"),
    diagnostics: run<(groups: Map<number, unknown>, detached: number, taskId?: string) => Promise<unknown>>("personalSharingDiagnostics"),
    setOwned: (value: Record<string, Record<string, unknown>>) => { local.set("mcpV3OwnedTabs", structuredClone(value)); },
    pending: run<Set<number>>("pendingMcpTabs"),
    remember: run<(groupId: number, taskId: string) => Promise<void>>("rememberMcpGroup"),
    follow: run<(tabId: number, groupId: number) => Promise<void>>("followPersonalTabGroup"),
    answer: run<(tabId: number, share: boolean) => Promise<void>>("answerPersonalShare"),
    pause: run<(taskId: string, targets: unknown[]) => Promise<unknown>>("pausePersonalTask"),
    resume: run<(taskId: string) => Promise<number>>("resumePersonalTask"),
    refuse: run<(operation: string, input: Record<string, unknown>) => Promise<void>>("refusePausedPersonalTab"),
    sweep: run<() => Promise<void>>("sweepPausedPersonalTasks"),
    limit: run<(owned: Record<string, unknown>, taskId: string) => void>("enforcePersonalTaskTabLimit"),
    regroup: run<(tabId: number, previousGroupId: number, windowId: number) => Promise<void>>("regroupMovedPersonalTab"),
  };
}

describe("popup messages to a running task", () => {
  function inboxHarness(owned: Record<string, Record<string, unknown>>) {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const session = new Map<string, unknown>();
    const local = new Map<string, unknown>([["mcpV3OwnedTabs", owned]]);
    const sent: Array<Record<string, unknown>> = [];
    const notifications: Array<[string, Record<string, unknown>]> = [];
    const badges: string[] = [];
    const area = (store: Map<string, unknown>) => ({
      get: async (key: string) => ({ [key]: structuredClone(store.get(key)) }),
      set: async (entries: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(entries)) store.set(key, structuredClone(value));
      },
    });
    let ids = 0;
    const context = vm.createContext({
      Object, Number, Date, Array, Promise, String, Set,
      crypto: { randomUUID: () => `0000000${++ids}-0000-4000-8000-000000000000` },
      chrome: {
        storage: { session: area(session), local: area(local) },
        notifications: { create: async (id: string, options: Record<string, unknown>) => { notifications.push([id, options]); } },
        action: {
          setBadgeBackgroundColor: async () => undefined,
          setBadgeText: async ({ text }: { text: string }) => { badges.push(text); },
        },
      },
      send: (value: Record<string, unknown>) => { sent.push(structuredClone(value)); },
    });
    vm.runInContext('const OWNED_TABS_KEY = "mcpV3OwnedTabs"; const PERSONAL_NOTIFICATION_ICON = "data:,";', context); // gitleaks:allow -- fixed browser ownership storage name, not a credential
    vm.runInContext(extractFunction(serviceWorker, "readOwnedTabs"), context);
    for (const name of TASK_MESSAGE_CONSTANTS) vm.runInContext(extractConst(serviceWorker, name), context);
    for (const name of TASK_MESSAGE_FUNCTIONS) vm.runInContext(extractFunction(serviceWorker, name), context);
    const run = <T>(name: string) => vm.runInContext(name, context) as T;
    return {
      sent, notifications, badges, local,
      send: run<(tabId: number, text: unknown) => Promise<void>>("sendPersonalTaskMessage"),
      status: run<(tabId: number) => Promise<Record<string, unknown>>>("personalTaskInboxStatus"),
      delivered: run<(ids: unknown) => Promise<void>>("markPersonalTaskMessagesDelivered"),
      ask: run<(message: Record<string, unknown>) => Promise<void>>("recordPersonalTaskQuestion"),
      push: run<() => Promise<void>>("pushPersonalTaskMessages"),
      fromChat: run<(message: unknown) => Promise<void>>("recordPersonalExternalTaskMessage"),
    };
  }
  const owned = {
    "7": { tabId: "personal:7", taskId: "task-1", ownership: "mcp", purpose: "Testar a barra", lastUsedAt: "2026-10-28T15:00:00.000Z" },
    "8": { tabId: "personal:8", taskId: "task-1", ownership: "user", lastUsedAt: "2026-10-28T15:00:00.000Z" },
    "9": { tabId: "personal:9", taskId: "task-2", ownership: "mcp", purpose: "Outra tarefa", lastUsedAt: "2026-10-28T14:00:00.000Z" },
  };

  it("sends a message for the current tab's task to the bridge and keeps it until it is delivered", async () => {
    const harness = inboxHarness(owned);
    await harness.send(9, "  Na outra aba deu erro 500.  ");
    expect(harness.sent).toEqual([{ type: "task-messages", messages: [{
      id: "msg_00000001-0000-4000-8000-000000000000", text: "Na outra aba deu erro 500.",
      sentAt: expect.any(String), taskId: "task-2", tabIds: ["personal:9"],
    }] }]);
    await expect(harness.status(9)).resolves.toEqual({ task: "Outra tarefa",
      recent: [{ text: "Na outra aba deu erro 500.", sentAt: expect.any(String), delivered: false }] });

    // Undelivered messages go out again (after a reconnect) until the bridge acknowledges them.
    await harness.push();
    expect(harness.sent).toHaveLength(2);
    await harness.delivered(["msg_00000001-0000-4000-8000-000000000000"]);
    await harness.push();
    expect(harness.sent).toHaveLength(2);
    await expect(harness.status(9)).resolves.toMatchObject({ recent: [{ delivered: true }] });
    await expect(harness.send(9, "   ")).rejects.toThrow("empty");
  });

  it("answers the latest question when the current tab has no task, and clears it", async () => {
    const harness = inboxHarness(owned);
    await harness.ask({ taskId: "task-1", question: "A barra piscou?" });
    expect(harness.notifications).toEqual([]);
    expect(harness.badges).toEqual(["?"]);
    await expect(harness.status(42)).resolves.toMatchObject({ task: "Testar a barra", question: "A barra piscou?" });

    await harness.send(42, "Não piscou.");
    expect(harness.sent.at(-1)).toMatchObject({ messages: [{ text: "Não piscou.", taskId: "task-1",
      tabIds: ["personal:7", "personal:8"] }] });
    await expect(harness.status(42)).resolves.not.toHaveProperty("question");
    expect(harness.badges).toEqual(["?", ""]);
  });

  it("shows a reply written in the ChatGPT card like its own, and it answers the open question", async () => {
    const harness = inboxHarness(owned);
    await harness.ask({ taskId: "task-1", question: "A barra piscou?" });
    expect(harness.notifications).toEqual([]);
    const reply = { id: "msg_0000000a-0000-4000-8000-000000000000", text: "Não piscou.", sentAt: "2026-10-28T15:00:00.000Z", taskId: "task-1" };
    await harness.fromChat(reply);
    await harness.fromChat(reply);
    await harness.fromChat({ id: "bad", text: "x", sentAt: "2026-10-28T15:00:00.000Z" });
    await expect(harness.status(7)).resolves.toEqual({ task: "Testar a barra",
      recent: [{ text: "Não piscou.", sentAt: "2026-10-28T15:00:00.000Z", delivered: false }] });
    expect(harness.badges).toEqual(["?", ""]);
    // The bridge already has it, so nothing goes out now; after a reconnect it is resent like any other.
    expect(harness.sent).toEqual([]);
    await harness.push();
    expect(harness.sent).toEqual([{ type: "task-messages", messages: [{ ...reply, tabIds: [] }] }]);
  });

  it("sends to the task MCP used last, or to no task when none is open", async () => {
    const harness = inboxHarness(owned);
    await harness.send(42, "Pode seguir.");
    expect(harness.sent.at(-1)).toMatchObject({ messages: [{ taskId: "task-1" }] });
    const empty = inboxHarness({});
    await empty.send(42, "Pode seguir.");
    expect(empty.sent.at(-1)).toEqual({ type: "task-messages", messages: [{
      id: expect.any(String), text: "Pode seguir.", sentAt: expect.any(String), tabIds: [],
    }] });
    await expect(empty.status(42)).resolves.not.toHaveProperty("task");
  });
});

describe("writing the wake notice in a ChatGPT tab", () => {
  function wakeHarness(inspect: (args: unknown[]) => { state: string }) {
    const { serviceWorker } = buildPersonalBrowserExtensionAssets("x".repeat(43), 3361);
    const local = new Map<string, unknown>([["mcpV3OwnedTabs", { "4": { tabId: "personal:4", ownership: "user" } }]]);
    const typed: unknown[][] = [];
    const sent: Array<Record<string, unknown>> = [];
    const area = (store: Map<string, unknown>) => ({
      get: async (key: string) => ({ [key]: structuredClone(store.get(key)) }),
      set: async (entries: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(entries)) store.set(key, structuredClone(value));
      },
    });
    const context = vm.createContext({
      Object, Number, Date, Array, Promise, String, Set, URL, Boolean, Math,
      send: (value: Record<string, unknown>) => { sent.push(structuredClone(value)); },
      chrome: {
        storage: { session: area(new Map()), local: area(local) },
        tabs: {
          // The user used tab 3 last; tab 4 is shared with MCP, tab 5 is another site.
          query: async ({ url }: { url: string[] }) => [
            { id: 2, url: "https://chatgpt.com/c/old", lastAccessed: 100 },
            { id: 3, url: "https://chatgpt.com/c/abc", lastAccessed: 300 },
            { id: 4, url: "https://chatgpt.com/c/shared", lastAccessed: 400 },
            { id: 5, url: "https://example.com/", lastAccessed: 500 },
          ].filter((tab) => url.some((pattern) => tab.url.startsWith(pattern.slice(0, -1)))),
        },
        scripting: {
          executeScript: async ({ target, args }: { target: { tabId: number }; args: unknown[] }) => {
            typed.push([target.tabId, ...args]);
            return [{ result: inspect(args) }];
          },
        },
      },
    });
    vm.runInContext('const OWNED_TABS_KEY = "mcpV3OwnedTabs";', context); // gitleaks:allow -- fixed browser ownership storage name, not a credential
    vm.runInContext(extractFunction(serviceWorker, "readOwnedTabs"), context);
    for (const name of WAKE_CONSTANTS) vm.runInContext(extractConst(serviceWorker, name), context);
    for (const name of WAKE_FUNCTIONS) vm.runInContext(extractFunction(serviceWorker, name), context);
    const run = <T>(name: string) => vm.runInContext(name, context) as T;
    return {
      typed, sent, local,
      wake: run<(text: unknown) => Promise<string>>("wakePersonalChatTab"),
      enable: run<(enabled: unknown) => Promise<void>>("setPersonalWakeEnabled"),
      pushSettings: run<() => Promise<void>>("pushPersonalWakeSettings"),
      record: run<(status: unknown) => Promise<void>>("recordPersonalWakeStatus"),
      status: run<() => Promise<Record<string, unknown>>>("personalWakeStatus"),
    };
  }

  it("writes the companion's notice in the ChatGPT tab used last, never in a tab shared with MCP", async () => {
    const harness = wakeHarness(() => ({ state: "sent" }));
    await expect(harness.wake("[MCP V3, aviso automático do companion]")).resolves.toBe("sent");
    expect(harness.typed).toEqual([[3, "[MCP V3, aviso automático do companion]"]]);
  });

  it("reports a busy conversation, a user typing and a page it cannot use", async () => {
    for (const [state, outcome] of [["busy", "busy"], ["typing", "typing"], ["no-composer", "failed"], ["no-send-button", "failed"]]) {
      await expect(wakeHarness(() => ({ state: state! })).wake("aviso")).resolves.toBe(outcome);
    }
    await expect(wakeHarness(() => ({ state: "sent" })).wake("")).resolves.toBe("failed");
  });

  it("keeps the switch here, tells the companion on every connect and shows what the companion did", async () => {
    const harness = wakeHarness(() => ({ state: "sent" }));
    await harness.pushSettings();
    await harness.enable(false);
    await harness.pushSettings();
    expect(harness.sent).toEqual([
      { type: "wake-settings", enabled: true },
      { type: "wake-settings", enabled: false },
      { type: "wake-settings", enabled: false },
    ]);
    await expect(harness.enable("yes")).rejects.toThrow("invalid");
    await harness.enable(true);
    await harness.record({ enabled: true, waiting: 1, lastError: "O ChatGPT não está aberto.",
      recent: [{ at: 1000, kinds: ["task"], target: "app" }] });
    await expect(harness.status()).resolves.toEqual({ enabled: true, waiting: 1, lastError: "O ChatGPT não está aberto.",
      recent: [{ at: 1000, kinds: ["task"], target: "app" }] });
  });
});
