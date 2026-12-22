import { isDeepStrictEqual } from "node:util";
import type { AuthorizedSitePolicy } from "../domain/authorized-site-policy.js";
import { compileBrowserOnlyNativeAllows, type BrowserOnlyNativeAllowRule } from "./vm2-native-site-policy.ts";

type NativeGroup = Readonly<{ windowId: number; groupId: number }>;
type NativeBinding = NativeGroup & Readonly<{ tabId: number }>;
type OwnedRules = Readonly<{ binding: NativeBinding; band: number; rules: readonly BrowserOnlyNativeAllowRule[] }>;
type RulePlan = Readonly<{
  kind: "reserve" | "retire";
  binding: NativeBinding;
  // True for removal of the last committed member, not proof of slot OFF.
  last: boolean;
  expectedBefore: readonly BrowserOnlyNativeAllowRule[];
  removeRuleIds: readonly number[];
  addRules: readonly BrowserOnlyNativeAllowRule[];
  expectedAfter: readonly BrowserOnlyNativeAllowRule[];
}>;

const bandStart = 1000;
const bandSize = 100; // Matches the existing compiled policy rule bound.
const memberLimit = 2;

function numericRef(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
function canonicalRules(rules: readonly BrowserOnlyNativeAllowRule[]) {
  return rules.map(rule => ({ ...rule,
    condition: { ...rule.condition,
      resourceTypes: [...rule.condition.resourceTypes].sort(),
      requestMethods: [...rule.condition.requestMethods].sort(),
    },
  })).sort((a, b) => a.id - b.id);
}
function sameRules(observed: unknown, expected: readonly BrowserOnlyNativeAllowRule[]): boolean {
  if (!Array.isArray(observed) || observed.length !== expected.length) return false;
  try { return isDeepStrictEqual(canonicalRules(observed), canonicalRules(expected)); }
  catch { return false; }
}

function scopedRules(
  source: readonly BrowserOnlyNativeAllowRule[], tabId: number, band: number,
): readonly BrowserOnlyNativeAllowRule[] {
  return Object.freeze(source.map((rule, i): BrowserOnlyNativeAllowRule => Object.freeze({
    id: bandStart + bandSize * band + i, priority: rule.priority, action: Object.freeze({ ...rule.action }),
    condition: Object.freeze({ ...rule.condition,
      tabIds: Object.freeze([tabId] as const),
      requestMethods: Object.freeze([...rule.condition.requestMethods]),
      resourceTypes: Object.freeze([...rule.condition.resourceTypes]),
    }),
  })));
}
function rulesOf(owners: readonly OwnedRules[]): readonly BrowserOnlyNativeAllowRule[] {
  return Object.freeze(owners.flatMap(owner => owner.rules).sort((a, b) => a.id - b.id));
}

/** Trusted in-process bookkeeping for ONE existing native group/window and ONE
 * separately authorized site policy. This does not discover tabs, admit a
 * request, change Chromium, publish frames, or permit a second live tab.
 *
 * Future native binding must supply exact private Page membership; the caller
 * must fence the chosen Page before applying a retirement, verify the whole
 * expectedBefore state natively, apply just this delta atomically, and pass
 * the independently observed expectedAfter state back under the same group
 * lifetime. Any uncertainty requires retiring the group, not retrying a plan.
 */
export function createVm2NativeRuleBook(group: NativeGroup, policy: AuthorizedSitePolicy) {
  const { windowId, groupId } = group;
  const entryUrl = policy.entryUrl;
  const siteId = policy.siteId;
  const initial = compileBrowserOnlyNativeAllows(policy, 0);
  const template = initial ? scopedRules(initial, 0, 0) : null;
  let owners: readonly OwnedRules[] = [];
  let pending: Readonly<{ plan: RulePlan; after: readonly OwnedRules[] }> | undefined;
  let terminal = !numericRef(windowId) || !numericRef(groupId) || !template;

  function end(): void {
    terminal = true;
    pending = undefined;
    owners = [];
  }

  function stage(
    binding: NativeBinding, kind: RulePlan["kind"], after: readonly OwnedRules[],
    remove: readonly number[], add: readonly BrowserOnlyNativeAllowRule[],
  ): RulePlan {
    const plan = Object.freeze({ kind, binding, last: kind === "retire" && after.length === 0,
      expectedBefore: rulesOf(owners), removeRuleIds: Object.freeze([...remove]), addRules: add,
      expectedAfter: rulesOf(after),
    });
    pending = Object.freeze({ plan, after });
    return plan;
  }

  return Object.freeze({
    reserve(observed: NativeBinding, candidatePolicy: AuthorizedSitePolicy): RulePlan | null {
      const { tabId, groupId: observedGroup, windowId: observedWindow } = observed;
      if (terminal || pending || !template || owners.length >= memberLimit || candidatePolicy !== policy ||
          candidatePolicy.siteId !== siteId || candidatePolicy.entryUrl !== entryUrl ||
          observedGroup !== groupId || observedWindow !== windowId || !numericRef(tabId) ||
          owners.some(item => item.binding.tabId === tabId)) return null;
      const compiled = compileBrowserOnlyNativeAllows(candidatePolicy, tabId);
      if (!compiled || compiled.length < 1 || compiled.length > bandSize ||
          !sameRules(scopedRules(compiled, 0, 0), template)) return null;
      const band = owners.some(owner => owner.band === 0) ? 1 : 0;
      // Use a fresh, unforgeable-by-value handle even if Chromium recycles a
      // native tab number or we reuse a positively retired rule band.
      const binding = Object.freeze({ tabId, windowId, groupId });
      const rules = scopedRules(compiled, binding.tabId, band);
      return stage(binding, "reserve", [...owners, Object.freeze({ binding, band, rules })], [], rules);
    },

    retire(binding: NativeBinding): RulePlan | null {
      if (terminal || pending) return null;
      const owner = owners.find(item => item.binding === binding);
      if (!owner) return null;
      // The book stops treating this member as current before the native
      // command. The other committed member retains its exact rules unchanged.
      return stage(binding, "retire", owners.filter(item => item !== owner), owner.rules.map(rule => rule.id), Object.freeze([]));
    },

    current(binding: NativeBinding): boolean {
      return !terminal && owners.some(item => item.binding === binding) &&
        !(pending?.plan.kind === "retire" && pending.plan.binding === binding);
    },

    confirm(plan: RulePlan, observedAfter: unknown): boolean {
      const reserved = pending;
      if (terminal || !reserved || reserved.plan !== plan) return false;
      if (!sameRules(observedAfter, plan.expectedAfter)) {
        end();
        return false;
      }
      owners = reserved.after;
      pending = undefined;
      if (plan.last) terminal = true;
      return true;
    },

    abort(plan: RulePlan): boolean {
      if (terminal || pending?.plan !== plan) return false;
      end();
      return true;
    },

    /** Read-only witness, valid only while the exact committed ruleset does
     * not change. No pending reservation/retirement counts as observed. */
    captureReadback(binding: NativeBinding): ((observed: unknown) => boolean) | null {
      if (terminal || pending || !owners.some(entry => entry.binding === binding)) return null;
      const exactOwners = owners;
      const rules = rulesOf(exactOwners);
      return observed => !terminal && !pending && owners === exactOwners && sameRules(observed, rules);
    },

    // Call on native group loss or parent authority revocation, even when
    // no write is pending. Invalidation is not proof of physical teardown.
    end,
  });
}
