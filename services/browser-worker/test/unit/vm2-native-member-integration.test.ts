import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { test } from "@jest/globals";
import type { BrowserContext, Page } from "playwright";
import { observeBrowserOnlyNativeGroup } from "../../drivers/direct/browser-only-native-group.js";
import { compileBrowserOnlyNativeAllows, type BrowserOnlyNativeAllowRule } from "../../services/vm2-native-site-policy.js";
import type { AuthorizedSitePolicy } from "../../domain/authorized-site-policy.js";

const extensionOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const approved = {
  siteId: "owned-site", entryUrl: "https://owned.invalid/start",
  allowedOrigins: ["https://owned.invalid"], deniedOrigins: [], loginStrategy: "none",
  accessMode: "business-read-only",
  requestPolicy: { semanticActions: [], rules: [{ pathname: "/start", methods: ["GET"], queryKeys: [], navigation: true,
    resourceTypes: ["document"] }] },
} as unknown as AuthorizedSitePolicy;

test("commits two exact native members in one group and removes only the first member's rules", async () => {
  let rules: readonly BrowserOnlyNativeAllowRule[] = [];
  let lastDelta: { removeRuleIds: number[]; addRules: readonly BrowserOnlyNativeAllowRule[] } | undefined;
  const rowById = new Map<number, { id: number; windowId: number; groupId: number }>();
  const events = { addListener: () => {} };
  const context = Object.assign(new EventEmitter(), { async newPage(){ return fakePage(100); } });
  const fakePage = (id: number) => {
    let url = "about:blank";
    let closed = false;
    const entry = { id, windowId: 1, groupId: -1 };
    rowById.set(id, entry);
    const pageEvents = new EventEmitter();
    return Object.assign(pageEvents, {
      context: () => context, url: () => url, isClosed: () => closed,
      async goto(target: string) { url = target; }, async exposeBinding() {},
      async close() { closed = true; rowById.delete(id); pageEvents.emit("close"); },
      async evaluate<T>(f: (arg: unknown) => T | Promise<T>, arg?: unknown) {
        const chrome = {
          runtime: { id: extensionOrigin.slice("chrome-extension://".length) },
          tabs: { getCurrent: async () => entry, get: async (id: number) => rowById.get(id),
            group: async (request: { tabIds: number; groupId?: number }) => {
              const tab = rowById.get(request.tabIds);
              if (!tab) throw new Error("missing test tab");
              return tab.groupId = request.groupId ?? 23;
            },
            onUpdated: events, onRemoved: events, onDetached: events },
          tabGroups: { onRemoved: events },
          declarativeNetRequest: {
            async getEnabledRulesets(){ return ["deny_unless_owned"]; }, async isRegexSupported(){ return { isSupported:true }; },
            // Match Playwright value rehydration without importing Node host prototypes into Jest.
            async getSessionRules(){ return JSON.parse(JSON.stringify(rules)) as BrowserOnlyNativeAllowRule[]; },
            async updateSessionRules(delta: NonNullable<typeof lastDelta>){
              lastDelta = delta;
              rules = [...rules.filter(r => !delta.removeRuleIds.includes(r.id)), ...delta.addRules];
            },
          },
        };
        const global = globalThis as Record<string, unknown>;
        const original = global.chrome;
        global.chrome = chrome;
        try { return await f(arg); } finally { global.chrome = original; }
      },
    });
  };
  const lifetime = new AbortController();
  try {
    const group = await observeBrowserOnlyNativeGroup(context as unknown as BrowserContext,
      extensionOrigin, lifetime.signal, compileBrowserOnlyNativeAllows);
    assert.ok(group?.authorizeNetwork && group.networkCurrent);
    const a = fakePage(101), b = fakePage(102);
    const pa = a as unknown as Page, pb = b as unknown as Page;
    await a.goto(group.bindUrl);
    await b.goto(group.bindUrl);
    assert.equal((await group.bind(pa))?.groupId, 23);
    const closeA = await group.authorizeNetwork(pa, approved, () => true);
    assert.ok(closeA);
    assert.equal((await group.bind(pb))?.groupId, 23);
    const closeB = await group.authorizeNetwork(pb, approved, () => true);
    assert.ok(closeB, "second authorized member must receive rules");
    assert.equal(group.networkCurrent(pa), true);
    assert.equal(group.networkCurrent(pb), true);
    const aRule = rules.find(rule => rule.condition.tabIds[0] === 101);
    const bRule = rules.find(rule => rule.condition.tabIds[0] === 102);
    assert.ok(aRule && bRule && aRule.id !== bRule.id);
    await closeA(true);
    await a.close();
    assert.deepEqual(lastDelta, { removeRuleIds: [aRule.id], addRules: [] });
    assert.deepEqual(rules, [bRule]);
    assert.equal(group.networkCurrent(pa), false);
    assert.equal(group.networkCurrent(pb), true);
    assert.equal(group.ended.aborted, false);
    assert.ok(group.confirmNetworkMember);
    assert.equal(await group.confirmNetworkMember(pb), true);
    const survivor = rowById.get(102);
    assert.ok(survivor);
    survivor.groupId = 24; // Chrome changed; do not send the queued observer event.
    assert.equal(group.networkCurrent(pb), true, "cached membership is still positive");
    assert.equal(await group.confirmNetworkMember(pb), false, "fresh proof rejects the changed group");
    survivor.groupId = 23;
    await closeB(true);
    assert.deepEqual(rules, []);
  } finally { lifetime.abort(); }
});
