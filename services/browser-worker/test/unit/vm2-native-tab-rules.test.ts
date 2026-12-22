import assert from "node:assert/strict";
import { it } from "@jest/globals";
import type { AuthorizedSitePolicy } from "../../domain/authorized-site-policy.js";
import { createVm2NativeRuleBook } from "../../services/vm2-native-tab-rules.js";

const group = { windowId: 71, groupId: 19 };
const first = Object.freeze({ ...group, tabId: 11 });
const second = Object.freeze({ ...group, tabId: 12 });
const third = Object.freeze({ ...group, tabId: 13 });
const policy = {
  siteId: "fixture-site", entryUrl: "https://fixture.invalid/", loginStrategy: "none",
  accessMode: "business-read-only", allowedOrigins: ["https://fixture.invalid"], deniedOrigins: [],
  requestPolicy: { semanticActions: [], rules: [{ pathname: "/", methods: ["GET"], queryKeys: [], navigation: true }] },
} as unknown as AuthorizedSitePolicy;

function twoTabs() {
  const book = createVm2NativeRuleBook(group, policy);
  const a = book.reserve(first, policy);
  assert.ok(a);
  assert.equal(book.current(a.binding), false);
  assert.equal(book.confirm(a, a.expectedAfter), true);
  const b = book.reserve(second, policy);
  assert.ok(b);
  assert.equal(book.current(a.binding), true);
  assert.equal(book.current(b.binding), false);
  assert.equal(book.confirm(b, b.expectedAfter), true);
  return { book, a, b };
}

it("opens two exact Chrome members under one policy using disjoint DNR rule blocks, and withdraws only the chosen member", () => {
  const { book, a, b } = twoTabs();
  assert.deepEqual(a.addRules.map(x => [x.id, x.condition.tabIds]), [[1000, [11]]]);
  assert.deepEqual(b.addRules.map(x => [x.id, x.condition.tabIds]), [[1100, [12]]]);
  assert.deepEqual(b.removeRuleIds, []);
  assert.deepEqual(b.expectedBefore, a.expectedAfter);
  const retire = book.retire(a.binding);
  assert.ok(retire);
  assert.equal(book.current(a.binding), false);
  assert.equal(book.current(b.binding), true);
  assert.equal(retire.last, false);
  assert.deepEqual(retire.removeRuleIds, [1000]);
  assert.deepEqual(retire.addRules, []);
  assert.deepEqual(retire.expectedAfter, b.addRules);
  assert.equal(book.confirm(retire, b.addRules), true);
  assert.equal(book.current(b.binding), true);
});

it("rejects a foreign member, a changed policy, a third simultaneous tab, and stale handles", () => {
  const { book, a, b } = twoTabs();
  assert.equal(book.reserve({ ...first, tabId: 99, groupId: group.groupId + 1 }, policy), null);
  assert.equal(book.reserve({ ...first, tabId: 99, windowId: group.windowId + 1 }, policy), null);
  assert.equal(book.reserve(third, { ...policy }), null);
  assert.equal(book.reserve(third, policy), null);
  assert.equal(book.retire({ ...a.binding }), null);
  const removal = book.retire(a.binding);
  assert.ok(removal);
  assert.equal(book.reserve(third, policy), null);
  assert.equal(book.confirm(removal, removal.expectedAfter), true);
  assert.equal(book.reserve(third, { ...policy }), null);
  assert.equal(book.retire(a.binding), null);
  const replacement = book.reserve(third, policy);
  assert.ok(replacement);
  assert.deepEqual(replacement.addRules.map(x => [x.id, x.condition.tabIds]), [[1000, [13]]]);
  assert.equal(book.confirm(replacement, replacement.expectedAfter), true);
  assert.equal(book.current(b.binding), true);
  assert.equal(book.current(a.binding), false);
});

it("fails closed on incomplete or substituted Chromium readback, even with the expected rule ID", () => {
  const { book, a, b } = twoTabs();
  const removal = book.retire(a.binding);
  assert.ok(removal);
  const foreign = { ...b.addRules[0]!,
    condition: { ...b.addRules[0]!.condition, tabIds: [first.tabId] as const } };
  assert.equal(book.confirm(removal, [foreign]), false);
  assert.equal(book.current(a.binding), false);
  assert.equal(book.current(b.binding), false);
  assert.equal(book.retire(b.binding), null);
  assert.equal(book.reserve(third, policy), null);
  assert.equal(book.confirm(removal, removal.expectedAfter), false);
});

it("finishes a group only after the last exact tab rule is removed; an old group cannot reopen", () => {
  const { book, a, b } = twoTabs();
  const x = book.retire(a.binding);
  assert.ok(x && !x.last);
  assert.equal(book.confirm(x, x.expectedAfter), true);
  const y = book.retire(b.binding);
  assert.ok(y && y.last);
  assert.deepEqual(y.expectedAfter, []);
  assert.equal(book.confirm(y, []), true);
  assert.equal(book.current(b.binding), false);
  assert.equal(book.reserve(first, policy), null);
  assert.equal(book.confirm(y, []), false);
});

it("invalidates the group after an observed write was uncertain rather than replaying a removal", () => {
  const { book, a, b } = twoTabs();
  const removal = book.retire(a.binding);
  assert.ok(removal);
  assert.equal(book.abort(removal), true);
  assert.equal(book.confirm(removal, removal.expectedAfter), false);
  assert.equal(book.current(b.binding), false);
  assert.equal(book.retire(a.binding), null);
});

it("does not widen a mutable policy or keep an active tab after group revocation", () => {
  const drifting = { ...policy, requestPolicy: { ...policy.requestPolicy!,
    rules: [...policy.requestPolicy!.rules] } } as AuthorizedSitePolicy;
  const book = createVm2NativeRuleBook(group, drifting);
  const firstPlan = book.reserve(first, drifting);
  assert.ok(firstPlan && book.confirm(firstPlan, firstPlan.expectedAfter));
  Object.assign(drifting, { requestPolicy: { ...drifting.requestPolicy!,
    rules: [...drifting.requestPolicy!.rules, { ...drifting.requestPolicy!.rules[0]!, pathname: "/new-scope" }] } });
  assert.equal(book.reserve(second, drifting), null);
  book.end();
  assert.equal(book.current(firstPlan.binding), false);
  assert.equal(book.retire(firstPlan.binding), null);
});
