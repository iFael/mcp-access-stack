import { browserTabSchema } from "../../../../packages/mcp-core/src/browser-contracts.js";
import { readBrowserRuntimeAffinity, browserRuntimeAffinityKey, type BrowserRuntimeAffinity } from "./browser-routing.js";
import type { AccountStorage } from "./account-store.js";

const PREFIX = "native-vm2-tab:";
const PUBLIC = /^native-vm2-tab:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const PRIVATE = /^personal:\d{1,12}$/u;
export const isNativeBrowserTabRef = (value: string): boolean => value.startsWith(PREFIX);

type TabRef = BrowserRuntimeAffinity & Readonly<{ alias: string; nativeTabId: string; taskId: string }>;
const key = (owner: string, alias: string) => "browser:native-tab-ref:v1:" + owner + ":" + alias;
const reverse = (owner: string, binding: BrowserRuntimeAffinity, nativeTabId: string) =>
  "browser:native-tab-back:v1:" + owner + ":" + binding.runtimeId + ":" + binding.browserEpoch + ":" + nativeTabId;

// The provider never supplies a published Watch link. The authenticated Edge
// composer may attach the existing protected route after actual verified observation.
function withoutViewerUrl(tab: Record<string, unknown>, tabId: string) {
  const { viewerUrl: _ignored, ...safe } = tab;
  return { ...safe, tabId };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function same(a: BrowserRuntimeAffinity | null, b: BrowserRuntimeAffinity): boolean {
  return a?.runtimeId === b.runtimeId && a.browserEpoch === b.browserEpoch;
}
function parse(value: unknown): TabRef | null {
  if (!record(value) || Object.keys(value).length !== 6 || typeof value.alias !== "string" || !PUBLIC.test(value.alias) ||
      typeof value.nativeTabId !== "string" || !PRIVATE.test(value.nativeTabId) || typeof value.taskId !== "string" ||
      value.taskId.length < 1 || value.taskId.length > 128) return null;
  const bound = readBrowserRuntimeAffinity(value);
  return bound ? { ...bound, alias: value.alias, nativeTabId: value.nativeTabId, taskId: value.taskId } : null;
}

export async function readNativeBrowserTabRef(tx: Pick<AccountStorage, "get">,
  owner: string, alias: string): Promise<TabRef | null> {
  if (!PUBLIC.test(alias)) return null;
  const ref = parse(await tx.get<unknown>(key(owner, alias)));
  if (!ref || ref.alias !== alias || !same(readBrowserRuntimeAffinity(await tx.get<unknown>(
    browserRuntimeAffinityKey(owner, "tab", alias))), ref) ||
      !same(readBrowserRuntimeAffinity(await tx.get<unknown>(browserRuntimeAffinityKey(owner, "task", ref.taskId))), ref) ||
      await tx.get(reverse(owner, ref, ref.nativeTabId)) !== alias) return null;
  return ref;
}
async function readBack(tx: Pick<AccountStorage, "get">, owner: string, binding: BrowserRuntimeAffinity,
  nativeTabId: string): Promise<TabRef | null> {
  if (!PRIVATE.test(nativeTabId)) return null;
  const alias = await tx.get<unknown>(reverse(owner, binding, nativeTabId));
  if (typeof alias !== "string") return null;
  const ref = await readNativeBrowserTabRef(tx, owner, alias);
  return ref && ref.nativeTabId === nativeTabId && same(ref, binding) ? ref : null;
}

type ProjectionInput = Readonly<{
  owner: string; binding: BrowserRuntimeAffinity; operation: string; taskId?: string; selected?: TabRef;
  /** Synchronous snapshot of the same native socket/pending lease. */
  live(): boolean;
}>;
type ProjectTx = Pick<AccountStorage, "get" | "put" | "delete">;

async function writeOpen(tx: ProjectTx, input: ProjectionInput, raw: unknown): Promise<TabRef | null> {
  const tab = browserTabSchema.safeParse(raw);
  if (!tab.success || tab.data.ownership !== "mcp" || !input.taskId || tab.data.taskId !== input.taskId ||
      !PRIVATE.test(tab.data.tabId) || !input.live()) return null;
  const { owner, binding, taskId } = input, id = tab.data.tabId;
  const taskKey = browserRuntimeAffinityKey(owner, "task", taskId);
  const task = await tx.get<unknown>(taskKey);
  if (task !== undefined && !same(readBrowserRuntimeAffinity(task), binding)) return null;
  const existing = await readBack(tx, owner, binding, id);
  if (existing) return existing.taskId === input.taskId ? existing : null;
  if (await tx.get(reverse(owner, binding, id)) !== undefined || !input.live()) return null;
  const alias = PREFIX + crypto.randomUUID();
  const ref: TabRef = { ...binding, alias, nativeTabId: id, taskId };
  if (await tx.get(key(owner, alias)) !== undefined || await tx.get(browserRuntimeAffinityKey(owner, "tab", alias)) !== undefined) return null;
  await tx.put(key(owner, alias), ref);
  await tx.put(reverse(owner, binding, id), alias);
  await tx.put(browserRuntimeAffinityKey(owner, "tab", alias), binding);
  await tx.put(taskKey, binding);
  return ref;
}
async function retire(tx: ProjectTx, owner: string, ref: TabRef): Promise<void> {
  // Never remove another provider/member record because numeric tab IDs match.
  const current = await readNativeBrowserTabRef(tx, owner, ref.alias);
  if (!current || !same(current, ref) || current.nativeTabId !== ref.nativeTabId || current.taskId !== ref.taskId) return;
  await tx.delete(key(owner, ref.alias));
  await tx.delete(reverse(owner, ref, ref.nativeTabId));
  await tx.delete(browserRuntimeAffinityKey(owner, "tab", ref.alias));
}

/** Project approved native tab handles only at known protocol locations.
 * Content obtained from a webpage is never used to create/resolve handles. */
export async function projectNativeBrowserProviderResult(tx: ProjectTx, rpc: unknown, input: ProjectionInput):
  Promise<Record<string, unknown> | null> {
  if (!record(rpc) || !record(rpc.result) || !record(rpc.result.structuredContent) || !input.live()) return null;
  const result = rpc.result, source = result.structuredContent as Record<string, unknown>;
  const payload = { ...source };
  const { owner, binding, operation } = input;
  let sole: TabRef | undefined;
  if (operation === "browser_open") {
    const tab = await writeOpen(tx, input, source.tab);
    if (!tab || !record(source.tab)) return null;
    sole = tab;
    payload.tab = withoutViewerUrl(source.tab, tab.alias);
  } else if (operation === "browser_tabs") {
    if (!Array.isArray(source.tabs) || source.tabs.length > 100) return null;
    const tabs = [];
    for (const raw of source.tabs) {
      const tab = browserTabSchema.safeParse(raw);
      if (!tab.success || tab.data.ownership !== "mcp") continue;
      const ref = await readBack(tx, owner, binding, tab.data.tabId);
      if (ref && ref.taskId === tab.data.taskId && (!input.taskId || input.taskId === ref.taskId))
        tabs.push(withoutViewerUrl(tab.data, ref.alias));
    }
    payload.tabs = tabs;
    // Unmanaged/personal discovery does not confer access to unbound tabs.
    delete payload.openTabs;
  } else if (operation === "browser_finish_task") {
    if (!input.taskId || source.taskId !== input.taskId || source.completed !== true ||
        typeof source.closedTabs !== "number" || !Number.isSafeInteger(source.closedTabs) || source.closedTabs < 0 ||
        (source.closedTabIds === undefined ? source.closedTabs !== 0 :
          !Array.isArray(source.closedTabIds) || source.closedTabIds.length !== source.closedTabs ||
          source.closedTabIds.length > 100 || new Set(source.closedTabIds).size !== source.closedTabIds.length)) return null;
    const closed = [];
    if (Array.isArray(source.closedTabIds)) {
      for (const raw of source.closedTabIds) {
        const ref = typeof raw === "string" ? await readBack(tx, owner, binding, raw) : null;
        if (ref?.taskId === input.taskId) { closed.push(ref.alias); await retire(tx, owner, ref); }
      }
    }
    payload.closedTabIds = closed;
    delete payload.releasedTabIds;
    delete payload.pausedTabIds;
    const taskKey = browserRuntimeAffinityKey(owner, "task", input.taskId);
    if (same(readBrowserRuntimeAffinity(await tx.get<unknown>(taskKey)), binding)) await tx.delete(taskKey);
  } else if (input.selected) {
    const ref = await readNativeBrowserTabRef(tx, owner, input.selected.alias);
    if (!ref || !same(ref, binding) || ref.nativeTabId !== input.selected.nativeTabId ||
        ref.taskId !== input.selected.taskId) return null;
    sole = ref;
    if (Object.hasOwn(source, "tabId")) {
      if (source.tabId !== ref.nativeTabId) return null;
      payload.tabId = ref.alias;
    }
    if (Object.hasOwn(source, "tab")) {
      const tab = browserTabSchema.safeParse(source.tab);
      if (!tab.success || tab.data.tabId !== ref.nativeTabId || tab.data.taskId !== ref.taskId) return null;
      payload.tab = withoutViewerUrl(tab.data, ref.alias);
    }
    for (const field of ["snapshot", "finalSnapshot", "finalScreenshot"]) {
      const nested = source[field];
      if (record(nested) && Object.hasOwn(nested, "tabId")) {
        if (nested.tabId !== ref.nativeTabId) return null;
        payload[field] = { ...nested, tabId: ref.alias };
      }
    }
    if (operation === "browser_close_tab" && source.completed === true) await retire(tx, owner, ref);
  }
  if (!input.live()) throw Error("Native browser affinity was revoked before projection");
  // Core emits one generated text summary plus optional screenshots. Only
  // substitute the leading structured tab handle in that generated summary.
  const content = Array.isArray(result.content) ? result.content.map((item, index) => {
    if (index !== 0 || !record(item) || item.type !== "text" || typeof item.text !== "string") return item;
    if (operation === "browser_tabs" && Array.isArray(payload.tabs))
      return { ...item, text: item.text.replace(/^\d+ MCP browser tab\(s\)\./u, `${payload.tabs.length} MCP browser tab(s).`) };
    const from = sole && "tabId=" + sole.nativeTabId;
    return sole && from && (item.text === from || item.text.startsWith(from + ";"))
      ? { ...item, text: "tabId=" + sole.alias + item.text.slice(from.length) } : item;
  }) : result.content;
  return { ...rpc, result: { ...result, content, structuredContent: payload } };
}
