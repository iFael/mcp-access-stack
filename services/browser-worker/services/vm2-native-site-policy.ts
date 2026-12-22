import type { AuthorizedSitePolicy } from "../domain/authorized-site-policy.js";

export const BROWSER_ONLY_DNR_SCOPE_RULESET = "deny_unless_owned";
export const BROWSER_ONLY_DNR_RESOURCE_TYPES = [
  "main_frame", "sub_frame", "stylesheet", "script", "image", "font", "object",
  "xmlhttprequest", "ping", "csp_report", "media", "websocket", "webtransport",
  "webbundle", "other",
] as const;
type NativeResource = typeof BROWSER_ONLY_DNR_RESOURCE_TYPES[number];
type NativeMethod = "get" | "head" | "post";

export type BrowserOnlyNativeAllowRule = Readonly<{
  id: number;
  priority: 2;
  action: Readonly<{ type: "allow" }>;
  condition: Readonly<{
    tabIds: readonly [number];
    regexFilter: string;
    isUrlFilterCaseSensitive: true;
    requestMethods: readonly NativeMethod[];
    resourceTypes: readonly NativeResource[];
  }>;
}>;

const SIMPLE_NATIVE_TYPES = {
  stylesheet: "stylesheet", script: "script", image: "image", font: "font",
  object: "object", media: "media", other: "other",
} as const;
const NETWORK_HTTP_TYPES: readonly NativeResource[] = BROWSER_ONLY_DNR_RESOURCE_TYPES
  .filter(type => type !== "websocket" && type !== "webtransport" && type !== "webbundle");

function literal(input: string): string {
  return input.replace(/[.*+?^$()|[\]\\{}]/gu, "\\$&");
}

function typesFor(input: readonly string[] | undefined, navigation: boolean | undefined): NativeResource[] | null {
  let result: NativeResource[];
  if (input === undefined) result = [...NETWORK_HTTP_TYPES];
  else {
    result = [];
    for (const value of input) {
      if (value === "document") result.push("main_frame", "sub_frame");
      else if (value === "xhr" || value === "fetch") {
        // DNR cannot tell the Playwright fetch and xhr classifications apart.
        if (!input.includes("xhr") || !input.includes("fetch")) return null;
        result.push("xmlhttprequest");
      } else if (Object.hasOwn(SIMPLE_NATIVE_TYPES, value)) {
        result.push(SIMPLE_NATIVE_TYPES[value as keyof typeof SIMPLE_NATIVE_TYPES]);
      } else return null;
    }
  }
  result = [...new Set(result)].filter(type => {
    const document = type === "main_frame" || type === "sub_frame";
    return navigation === undefined || navigation === document;
  });
  return result.length ? result : null;
}

/** Only a literal owner-approved policy becomes a native allow rule. In
 * particular, DNR cannot represent a DOM-dependent permit or named frame
 * authority; do not approximate either with a wider browser rule. */
export function compileBrowserOnlyNativeAllows(
  policy: AuthorizedSitePolicy,
  tabId: number,
): readonly BrowserOnlyNativeAllowRule[] | null {
  if (!Number.isSafeInteger(tabId) || tabId < 0 || policy.loginStrategy !== "none" ||
      policy.accessMode !== "business-read-only" || policy.allowedOrigins.length !== 1 ||
      !policy.requestPolicy || policy.requestPolicy.semanticActions.length !== 0 ||
      policy.requestPolicy.rules.length < 1 || policy.requestPolicy.rules.length > 100) return null;
  try {
    const entry = new URL(policy.entryUrl);
    const origin = policy.allowedOrigins[0];
    if (entry.protocol !== "https:" || entry.origin !== origin || entry.username || entry.password ||
        entry.hash || policy.deniedOrigins.includes(origin)) return null;
    const rules: BrowserOnlyNativeAllowRule[] = [];
    for (const [index, rule] of policy.requestPolicy.rules.entries()) {
      if (rule.requiresSemanticPermit || rule.frames !== undefined || !rule.pathname.startsWith("/") ||
          !/^[\x21-\x7e]{1,1200}$/u.test(rule.pathname) || /[?#\\]/u.test(rule.pathname)) return null;
      const onOrigin: URL = new URL(origin + rule.pathname);
      if (onOrigin.origin !== origin || onOrigin.pathname !== rule.pathname) return null;
      const types = typesFor(rule.resourceTypes, rule.navigation);
      if (!types) return null;
      const methods = rule.methods.map(value => value.toLowerCase());
      if (!methods.length || !methods.every((value): value is NativeMethod =>
        value === "get" || value === "head" || value === "post")) return null;
      // The existing policy allows subsets of these literal keys, including
      // repetitions. No wide wildcard can cover a disallowed key or origin.
      if (rule.queryKeys.length > 30 || rule.queryKeys.some(key => !/^[A-Za-z0-9_.~-]{1,64}$/u.test(key))) return null;
      const keyPattern = rule.queryKeys.map(literal).join("|");
      const pair = "(?:" + keyPattern + ")(?:=[^&#]*)?";
      const query = keyPattern ? "(?:[?]" + pair + "(?:&" + pair + ")*)?" : "";
      const regexFilter = "^" + literal(origin + rule.pathname) + query + "$";
      if (regexFilter.length > 1800) return null;
      rules.push({
        id: 1000 + index, priority: 2, action: { type: "allow" },
        condition: { tabIds: [tabId], regexFilter, isUrlFilterCaseSensitive: true,
          requestMethods: methods, resourceTypes: types },
      });
    }
    // The configured entry URL itself must match; no bootstrap exception.
    if (!rules.some(rule => rule.condition.requestMethods.includes("get") &&
        rule.condition.resourceTypes.includes("main_frame") &&
        new RegExp(rule.condition.regexFilter, "u").test(entry.href))) return null;
    return rules;
  } catch { return null; }
}
