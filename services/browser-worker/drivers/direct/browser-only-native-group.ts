import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BrowserContext, Page } from "playwright";
import type { AuthorizedSitePolicy } from "../../domain/authorized-site-policy.js";
import type { BrowserOnlyNativeAllowRule } from "../../services/vm2-native-site-policy.js";
// The OFF packager also imports this module directly in Node before running
// the installed Worker. The Worker build rewrites this source path to .js.
import { createVm2NativeRuleBook } from "../../services/vm2-native-tab-rules.ts";

const BROWSER_ONLY_DNR_SCOPE_RULESET = "deny_unless_owned";

type NativeTab = { id?: number; windowId: number; groupId: number };
type GroupChrome = typeof globalThis & {
  chrome: {
    runtime: { id?: string };
    declarativeNetRequest?: {
      getEnabledRulesets(): Promise<string[]>;
      getSessionRules(): Promise<BrowserOnlyNativeAllowRule[]>;
      isRegexSupported(specification: { regex: string; isCaseSensitive: true }): Promise<{ isSupported: boolean }>;
      updateSessionRules(update: { removeRuleIds: number[]; addRules: readonly BrowserOnlyNativeAllowRule[] }): Promise<void>;
    };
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
export function browserOnlyNativeGroupManifest(publicKey?: string) {
  // The keyed harness retains its previous manifest shape. Only verified,
  // keyless VM2 deployment bytes enable the native deny/allow ruleset.
  if (publicKey !== undefined) return {
    manifest_version: 3, name: "MCP browser-only native group", version: "1.0.0",
    key: publicKey, permissions: ["tabGroups"],
  } as const;
  return {
    manifest_version: 3, name: "MCP browser-only native group", version: "1.1.0",
    permissions: ["tabGroups", "declarativeNetRequest"],
    declarative_net_request: { rule_resources: [
      { id: BROWSER_ONLY_DNR_SCOPE_RULESET, enabled: true, path: "default-deny.json" },
    ] },
  } as const;
}

const PACKAGED_NATIVE_GROUP_DIGESTS = Object.freeze({
  "bind.html": "266f24be05a9e941a26cebe9542177b75fd46378c3e69a33f5cd2f2194aaa6be",
  "default-deny.json": "92aa63f8a1062bb791901d9c5da8787b6d7557450df5f19f0a25abc259ae1da6",
  "manifest.json": "3efc11beeea08965663545a24ca4ed65b0902c79734ccea7b9aeb4b5c17938a0",
  "observe.html": "4425d0554865d89a19ff39ea88dc83498a3ad41cf9fed1bb8d1c46f544772822",
});
type GroupFile = keyof typeof PACKAGED_NATIVE_GROUP_DIGESTS;
export const browserOnlyNativeGroupArtifactFiles = Object.freeze(Object.keys(PACKAGED_NATIVE_GROUP_DIGESTS) as GroupFile[]);

function exactGroupFiles(names: string[]): boolean {
  return names.length === browserOnlyNativeGroupArtifactFiles.length &&
    names.sort().every((name, index) => name === browserOnlyNativeGroupArtifactFiles[index]);
}

function rootOwned(info: Stats): boolean {
  return info.uid === 0 && (info.mode & 0o022) === 0;
}

async function readPinnedGroupFile(directory: string, name: GroupFile, requireRootOwner: boolean): Promise<Buffer> {
  const path = join(directory, name);
  const named = await lstat(path);
  if (!named.isFile() || named.nlink !== 1 || await realpath(path) !== path ||
      named.size <= 0 || named.size > 1_024 || requireRootOwner && !rootOwned(named)) throw new Error("Invalid bundled group file");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const start = await handle.stat();
    if (start.ino !== named.ino || start.dev !== named.dev || start.size !== named.size || !start.isFile() ||
        start.nlink !== 1 || requireRootOwner && !rootOwned(start)) {
      throw new Error("Bundled group file changed");
    }
    const bytes = Buffer.alloc(start.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const item = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!item.bytesRead) break;
      offset += item.bytesRead;
    }
    const contents = bytes.subarray(0, offset);
    const end = await lstat(path);
    if (!end.isFile() || end.ino !== start.ino || end.dev !== start.dev || end.mtimeMs !== start.mtimeMs ||
        end.size !== start.size || end.nlink !== 1 || requireRootOwner && !rootOwned(end) || offset !== start.size ||
        createHash("sha256").update(contents).digest("hex") !== PACKAGED_NATIVE_GROUP_DIGESTS[name]) {
      throw new Error("Unpinned bundled group bytes");
    }
    return contents;
  } finally { await handle.close(); }
}

/** Byte receipt only: a staging directory is never a Chromium identity. */
export function readBrowserOnlyNativeGroupArtifact(directory: string) {
  return readGroupArtifact(directory, false);
}

async function readGroupArtifact(directory: string, requireRootOwner: boolean) {
  try {
    if (!isAbsolute(directory) || await realpath(directory) !== directory) return null;
    const initial = await lstat(directory);
    if (!initial.isDirectory() || requireRootOwner && !rootOwned(initial) || !exactGroupFiles(await readdir(directory))) return null;
    for (const file of browserOnlyNativeGroupArtifactFiles) {
      if (file !== "manifest.json") await readPinnedGroupFile(directory, file, requireRootOwner);
    }
    const manifestText = (await readPinnedGroupFile(directory, "manifest.json", requireRootOwner)).toString("utf8");
    const expected = browserOnlyNativeGroupManifest();
    if (manifestText !== JSON.stringify(expected) + "\n") return null;
    const final = await lstat(directory);
    if (!final.isDirectory() || initial.ino !== final.ino || initial.dev !== final.dev ||
        requireRootOwner && !rootOwned(final) || !exactGroupFiles(await readdir(directory))) return null;
    return Object.freeze({
      mode: "verified-bytes-off" as const, version: expected.version,
      identityMode: "canonical-installed-path" as const, files: PACKAGED_NATIVE_GROUP_DIGESTS,
    });
  } catch { return null; }
}

async function readProtectedGroupAncestry(directory: string): Promise<string[] | null> {
  const dependencies: string[] = [];
  for (let path = directory; ; path = dirname(path)) {
    const current = await lstat(path);
    if (!current.isDirectory() || !rootOwned(current) || await realpath(path) !== path) return null;
    dependencies.push(path + ":" + current.dev + ":" + current.ino);
    if (dirname(path) === path) return dependencies;
  }
}

/** Intended for a trusted Linux deployment with an exact installed path.
 * A user-supplied selector must never populate expectedDeploymentDirectory.
 * Even this receipt is not proof that Snap loaded these bytes: the authorized
 * launcher must still own the same context and check the actual observer ID. */
export async function readInstalledBrowserOnlyNativeGroupArtifact(
  observedDirectory: string, expectedDeploymentDirectory: string,
) {
  if (process.platform !== "linux" || observedDirectory !== expectedDeploymentDirectory ||
      !/^\/[A-Za-z0-9._/-]+$/u.test(expectedDeploymentDirectory)) return null;
  try {
    const initial = await readProtectedGroupAncestry(expectedDeploymentDirectory);
    if (!initial) return null;
    const artifact = await readGroupArtifact(expectedDeploymentDirectory, true);
    const observed = await readProtectedGroupAncestry(expectedDeploymentDirectory);
    if (!artifact || !observed || JSON.stringify(initial) !== JSON.stringify(observed)) return null;
    // Chromium's Linux unpacked ID hashes its real paths, then maps the first
    // sixteen bytes of SHA-256 to a-p. Path changes intentionally change ID.
    const nibbleHex = createHash("sha256").update(expectedDeploymentDirectory, "utf8").digest("hex").slice(0, 32);
    const expectedExtensionId = Array.from(nibbleHex, hex => String.fromCharCode(97 + Number.parseInt(hex, 16))).join("");
    return Object.freeze({ ...artifact, expectedExtensionId, expectedExtensionOrigin: "chrome-extension://" + expectedExtensionId });
  } catch { return null; }
}

export type LocalNativeGroup = Readonly<{
  bindUrl: string;
  ended: AbortSignal;
  member(page: Page): AbortSignal | null;
  bind(page: Page): Promise<Readonly<{ tabId: number; windowId: number; groupId: number }> | null>;
  networkCurrent?(page: Page): boolean;
  confirmNetworkMember?(page: Page): Promise<boolean>;
  authorizeNetwork?(page: Page, policy: AuthorizedSitePolicy, isCurrent: () => boolean):
    Promise<((requireReadback?: true) => Promise<void>) | null>;
}>;

type NativeRuleBook = ReturnType<typeof createVm2NativeRuleBook>;
type NativeRulePlan = NonNullable<ReturnType<NativeRuleBook["reserve"]>>;

function nativeRuleReadbackMatches(
  actual: readonly BrowserOnlyNativeAllowRule[] | null, expected: readonly BrowserOnlyNativeAllowRule[],
): boolean {
  if (!actual || actual.length !== expected.length) return false;
  // Chromium is free to sort enum arrays. All rules, selectors and fields
  // must still correspond exactly; no extra property is accepted.
  function canonical(rule: BrowserOnlyNativeAllowRule) {
    return { ...rule, condition: { ...rule.condition,
      resourceTypes: [...rule.condition.resourceTypes].sort(),
      requestMethods: [...rule.condition.requestMethods].sort(),
    } };
  }
  try { return isDeepStrictEqual(actual.map(canonical), expected.map(canonical)); }
  catch { return false; }
}

/** Explicit trusted composition only. The launcher must own this context and
 * extension origin; the caller must independently own each Page it binds.
 * Binding happens on the Page's private bootstrap document, not on site
 * content, and never implicitly adopts restored or focused pages. */
export async function observeBrowserOnlyNativeGroup(
  context: BrowserContext, extensionOrigin: string, lifetime: AbortSignal,
  compileNetworkPolicy?: (policy: AuthorizedSitePolicy, tabId: number) =>
    readonly BrowserOnlyNativeAllowRule[] | null,
): Promise<LocalNativeGroup | null> {
  if (!/^chrome-extension:\/\/[a-p]{32}$/u.test(extensionOrigin) || lifetime.aborted) return null;
  const ended = new AbortController();
  const stop = () => ended.abort();
  lifetime.addEventListener("abort", stop, { once: true });
  context.once("close", stop);
  const observerUrl = extensionOrigin + "/observe.html";
  const bindUrl = extensionOrigin + "/bind.html";
  const observer = await context.newPage().catch(() => null);
  if (!observer) {
    lifetime.removeEventListener("abort", stop);
    context.off("close", stop);
    stop();
    return null;
  }
  const byPage = new WeakMap<Page, AbortSignal>();
  const byNativePage = new WeakMap<Page, number>();
  let ruleBook: NativeRuleBook | undefined;
  const networkOwners = new Map<Page, NativeRulePlan["binding"]>();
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
    ruleBook?.end();
    networkOwners.clear();
    for (const item of byTab.values()) item.abort.abort();
    byTab.clear();
    void observer.close().catch(() => {});
  };
  if (ended.signal.aborted) { cleanup(); return null; }
  ended.signal.addEventListener("abort", cleanup, { once: true });
  const live = () => !lifetime.aborted && !ended.signal.aborted && !observer.isClosed() && observer.url() === observerUrl;
  observer.once("close", stop);
  observer.once("crash", stop);
  const retire = (tabId: number, expected?: AbortController) => {
    const item = byTab.get(tabId);
    if (!item || (expected !== undefined && item.abort !== expected)) return;
    byTab.delete(tabId);
    item.abort.abort();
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
    await observer.evaluate(expectedId => {
      const window = globalThis as GroupChrome & { mcpGroupObservation(value: number[]): Promise<void> };
      if (window.chrome.runtime?.id !== expectedId) throw new Error("Native observer identity mismatch");
      const { tabs, tabGroups } = window.chrome;
      const send = (values: number[]) => { void window.mcpGroupObservation(values).catch(() => {}); };
      tabs.onUpdated.addListener((id, change, tab) => {
        if (typeof change.groupId === "number") send([id, change.groupId, tab.windowId]);
      });
      tabs.onRemoved.addListener(id => send([id, -1, -1]));
      tabs.onDetached.addListener(id => send([id, -1, -1]));
      tabGroups.onRemoved.addListener(group => send([-1, group.id, group.windowId]));
    }, extensionOrigin.slice("chrome-extension://".length));
    if (compileNetworkPolicy) {
      const guardReady = await observer.evaluate(async ({ id, ruleset }) => {
        const chrome = (globalThis as GroupChrome).chrome;
        const dnr = chrome.declarativeNetRequest;
        if (chrome.runtime.id !== id || !dnr || typeof dnr.isRegexSupported !== "function") return false;
        const enabled = await dnr.getEnabledRulesets();
        return enabled.length === 1 && enabled[0] === ruleset && (await dnr.getSessionRules()).length === 0;
      }, { id: extensionOrigin.slice("chrome-extension://".length), ruleset: BROWSER_ONLY_DNR_SCOPE_RULESET });
      if (!guardReady) { stop(); return null; }
    }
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

  const writeNativeRules = async (plan: NativeRulePlan, book: NativeRuleBook) => {
    const actual = await observer.evaluate(async ({ before, add, remove, ruleset, id }) => {
      const chrome = (globalThis as GroupChrome).chrome;
      const dnr = chrome.declarativeNetRequest;
      if (chrome.runtime.id !== id || !dnr) return null;
      const enabled = await dnr.getEnabledRulesets();
      if (enabled.length !== 1 || enabled[0] !== ruleset) return null;
      const normalize = (value: unknown, key = ""): unknown => {
        if (Array.isArray(value)) return key === "resourceTypes" || key === "requestMethods"
          ? [...value].sort() : value.map(item => normalize(item));
        if (value && typeof value === "object") {
          return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
            .map(([field, item]) => [field, normalize(item, field)]));
        }
        return value;
      };
      for (const { condition } of add) {
        const check = await dnr.isRegexSupported({ regex: condition.regexFilter, isCaseSensitive: true });
        if (!check.isSupported) return null;
      }
      const current = (await dnr.getSessionRules()).sort((a, b) => a.id - b.id);
      if (JSON.stringify(normalize(current)) !== JSON.stringify(normalize(before))) return null;
      await dnr.updateSessionRules({ removeRuleIds: [...remove], addRules: add });
      return await dnr.getSessionRules();
    }, { before: plan.expectedBefore, add: plan.addRules, remove: plan.removeRuleIds,
      ruleset: BROWSER_ONLY_DNR_SCOPE_RULESET, id: extensionOrigin.slice("chrome-extension://".length) });
    if (!live() || ruleBook !== book || !book.confirm(plan, actual)) {
      book.abort(plan);
      stop();
      throw new Error("Native request policy not observed");
    }
  };

  return Object.freeze({
    bindUrl,
    ended: ended.signal,
    ...(compileNetworkPolicy ? {
      networkCurrent(page: Page) {
        const membership = byPage.get(page);
        const owner = networkOwners.get(page);
        return live() && !!owner && ruleBook?.current(owner) === true &&
          page.context() === context && !page.isClosed() && membership !== undefined && !membership.aborted;
      },
      async confirmNetworkMember(page: Page): Promise<boolean> {
        const owner = networkOwners.get(page);
        const book = ruleBook;
        if (!owner || !book) return false;
        const membership = byTab.get(owner.tabId);
        const liveWitness = () => live() && ruleBook === book && networkOwners.get(page) === owner &&
          byNativePage.get(page) === owner.tabId && byTab.get(owner.tabId) === membership &&
          !!membership && byPage.get(page) === membership.abort.signal && !membership.abort.signal.aborted &&
          page.context() === context && !page.isClosed() &&
          group?.id === owner.groupId && group?.windowId === owner.windowId &&
          membership.groupId === owner.groupId && membership.windowId === owner.windowId &&
          book.current(owner);
        const verify = book.captureReadback(owner);
        if (!verify || !liveWitness()) return false;
        try {
          const actual = await observer.evaluate(async ({ tabId, id, ruleset }) => {
            const chrome = (globalThis as GroupChrome).chrome;
            const dnr = chrome.declarativeNetRequest;
            if (chrome.runtime.id !== id || !dnr) return null;
            const enabled = await dnr.getEnabledRulesets();
            if (enabled.length !== 1 || enabled[0] !== ruleset) return null;
            const rules = await dnr.getSessionRules();
            // Poll/queued observer events are not a current group witness.
            const tab = await chrome.tabs.get(tabId);
            return { tabId: tab.id, groupId: tab.groupId, windowId: tab.windowId, rules };
          }, { tabId: owner.tabId, id: extensionOrigin.slice("chrome-extension://".length),
            ruleset: BROWSER_ONLY_DNR_SCOPE_RULESET });
          return !!actual && liveWitness() && actual.tabId === owner.tabId && actual.groupId === owner.groupId &&
            actual.windowId === owner.windowId && verify(actual.rules);
        } catch { return false; }
      },
      async authorizeNetwork(page: Page, policy: AuthorizedSitePolicy, isCurrent: () => boolean) {
        const tabId = byNativePage.get(page);
        const observed = tabId === undefined ? undefined : byTab.get(tabId);
        const membership = byPage.get(page);
        if (!live() || networkOwners.has(page) || tabId === undefined || !observed || observed.abort.signal !== membership ||
            !membership || membership.aborted || page.isClosed() || page.context() !== context ||
            page.url() !== bindUrl || !isCurrent()) return null;
        const book = ruleBook ??= createVm2NativeRuleBook(observed, policy);
        const plan = book.reserve({ tabId, groupId: observed.groupId, windowId: observed.windowId }, policy);
        if (!plan) return null;
        try {
          const compiled = compileNetworkPolicy(policy, tabId);
          if (!compiled || !nativeRuleReadbackMatches(compiled, plan.addRules.map((rule, index) =>
            ({ ...rule, id: compiled[index]?.id ?? -1 })))) {
            book.abort(plan); stop(); return null;
          }
          await writeNativeRules(plan, book);
          networkOwners.set(page, plan.binding);
          let release: Promise<void> | undefined;
          const retireNetwork = (requireReadback?: true) => {
            if (requireReadback && release) return Promise.reject(new Error("Native rule retirement already attempted"));
            return release ??= (async () => {
              if (!live()) {
                if (requireReadback) throw new Error("Native rule retirement readback unavailable");
                return;
              }
              const removal = book.retire(plan.binding);
              if (!removal || networkOwners.get(page) !== plan.binding ||
                  (requireReadback && (page.isClosed() || membership.aborted))) {
                stop();
                throw new Error("Native rule retirement is not exact");
              }
              try { await writeNativeRules(removal, book); }
              catch (error) { stop(); throw error; }
              finally { networkOwners.delete(page); }
            })();
          };
          if (!isCurrent() || page.isClosed() || membership.aborted) {
            await retireNetwork();
            return null;
          }
          return retireNetwork;
        } catch { book.abort(plan); stop(); return null; }
      },
    } : {}),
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
        byNativePage.set(page, tabId);
        const close = () => retire(tabId, abort);
        page.once("close", close);
        page.once("crash", close);
        const confirmed = await observer.evaluate(id => (globalThis as GroupChrome).chrome.tabs.get(id), tabId);
        if (!live() || abort.signal.aborted || page.url() !== bindUrl ||
            confirmed.windowId !== tab.windowId || confirmed.groupId !== groupId) {
          retire(tabId, abort); return null;
        }
        group ??= { id: groupId, windowId: tab.windowId };
        return Object.freeze({ tabId, windowId: tab.windowId, groupId });
      } catch { stop(); return null; }
      finally { binding = false; }
    },
  });
}
