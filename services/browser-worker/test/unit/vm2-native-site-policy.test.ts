import { describe, expect, it } from "@jest/globals";
import { compileBrowserOnlyNativeAllows } from "../../services/vm2-native-site-policy.js";
import type { AuthorizedSitePolicy } from "../../domain/authorized-site-policy.js";

const site: AuthorizedSitePolicy = {
  siteId: "fixture", entryUrl: "https://navigation.fixture.test/start",
  allowedOrigins: ["https://navigation.fixture.test"],
  deniedOrigins: [], accessMode: "business-read-only", loginStrategy: "none",
  requestPolicy: { rules: [
    { pathname: "/start", methods: ["GET"], queryKeys: [], resourceTypes: ["document"], navigation: true, requiresSemanticPermit: false },
    { pathname: "/next", methods: ["GET"], queryKeys: ["id"], resourceTypes: ["document"], navigation: true, requiresSemanticPermit: false },
    { pathname: "/asset", methods: ["GET", "HEAD"], queryKeys: [], resourceTypes: ["image"], navigation: false, requiresSemanticPermit: false },
  ], semanticActions: [] },
};
function allows(rules: NonNullable<ReturnType<typeof compileBrowserOnlyNativeAllows>>,
  tabId: number, url: string, method: string, type: string) {
  return rules.some(({ condition }) => condition.tabIds.includes(tabId) &&
    (condition.requestMethods as readonly string[]).includes(method) &&
    (condition.resourceTypes as readonly string[]).includes(type) &&
    new RegExp(condition.regexFilter, "u").test(url));
}

describe("VM2 protected native HTTP request authority", () => {
  it("projects only the selected tab and canonical site, path, method, resource type and query allowance", () => {
    const rules = compileBrowserOnlyNativeAllows(site, 37);
    expect(rules).not.toBeNull();
    if (!rules) throw new Error("Expected native allow rules");
    expect(allows(rules, 37, site.entryUrl, "get", "main_frame")).toBe(true);
    expect(allows(rules, 37, "https://navigation.fixture.test/next?id=1&id=2", "get", "main_frame")).toBe(true);
    expect(allows(rules, 37, "https://navigation.fixture.test/asset", "head", "image")).toBe(true);
    for (const [tab, url, method, resourceType] of [
      [38, site.entryUrl, "get", "main_frame"],
      [37, "https://alternate.fixture.test/start", "get", "main_frame"],
      [37, "https://navigation.fixture.test:444/start", "get", "main_frame"],
      [37, "https://navigation.fixture.test/other", "get", "main_frame"],
      [37, "https://navigation.fixture.test/START", "get", "main_frame"],
      [37, "https://navigation.fixture.test/start?unexpected=yes", "get", "main_frame"],
      [37, "https://navigation.fixture.test/next?id=1&other=2", "get", "main_frame"],
      [37, site.entryUrl, "post", "main_frame"],
      [37, "https://navigation.fixture.test/asset", "get", "main_frame"],
    ] as const) expect(allows(rules, tab, url, method, resourceType)).toBe(false);
  });

  it("does not issue native authority for unsupported mandatory local restrictions", () => {
    const rule = site.requestPolicy?.rules[0];
    if (!rule) throw new Error("Expected the initial request rule in the VM2 policy fixture");
    expect(compileBrowserOnlyNativeAllows({ ...site, loginStrategy: "credential-broker" }, 37)).toBeNull();
    expect(compileBrowserOnlyNativeAllows({ ...site, allowedOrigins: [...site.allowedOrigins, "https://alternate.fixture.test"] }, 37)).toBeNull();
    expect(compileBrowserOnlyNativeAllows({ ...site, deniedOrigins: site.allowedOrigins }, 37)).toBeNull();
    expect(compileBrowserOnlyNativeAllows({ ...site, requestPolicy: { rules: [{ ...rule, requiresSemanticPermit: true }], semanticActions: [] } }, 37)).toBeNull();
    expect(compileBrowserOnlyNativeAllows({ ...site, requestPolicy: { rules: [{ ...rule, frames: ["isolated"] }], semanticActions: [] } }, 37)).toBeNull();
    expect(compileBrowserOnlyNativeAllows({ ...site, requestPolicy: { rules: [rule, { ...rule, resourceTypes: ["fetch"] }], semanticActions: [] } }, 37)).toBeNull();
    expect(compileBrowserOnlyNativeAllows(site, -1)).toBeNull();
  });
});
