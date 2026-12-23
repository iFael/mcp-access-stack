import { describe, expect, it, jest } from "@jest/globals";
import { EdgeAccountStore } from "../src/control-plane/account-store.js";
import { EdgeOwnerOAuth } from "../src/control-plane/owner-oauth.js";
import { readPinnedOwnerCredentialVersion } from "@mcp-access-stack/mcp-owner-auth";
import * as edgeRuntime from "../src/control-plane/runtime.js";
import { BrowserOnlyEnrollmentRoute, readBrowserOnlyEnrollmentRoutePolicy } from "../src/control-plane/browser-only-enrollment-route.js";
import { BrowserOnlySlotAdmin, DeviceAdminDashboard, type BrowserOnlyConsentIntent } from "../src/control-plane/device-admin-dashboard.js";
import { readCurrentBrowserOnlySiteConsent } from "../src/control-plane/browser-only-site-consent.js";

const url = "https://edge.example/admin/devices";

function fixture() {
  const values = new Map<string, unknown>();
  let credentialVersion = "v1";
  let checks = 0;
  let hook: (() => void) | undefined;
  const calls: string[] = [];
  const dashboard = new DeviceAdminDashboard({
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async <T>(key: string, value: T) => { values.set(key, value); },
    delete: async (key: string) => values.delete(key),
  }, {
    authenticate: async (password) => {
      checks++;
      if (password !== "correct-owner-password") return null;
      const identity = { userId: "owner-a", credentialVersion };
      hook?.();
      return identity;
    },
    credentialVersion: async () => credentialVersion,
    audit: async (userId) => {
      calls.push("audit:" + userId);
      return [{ deviceId: "dev_11111111-1111-4111-8111-111111111111",
        entry: { operation: "readFile", workspaceId: "computer", status: "allowed" },
        receivedAt: "2026-11-04T22:00:00.000Z", dropped: 0 }];
    },
    devices: async (userId) => {
      calls.push(userId);
      return [{
        id: "dev_11111111-1111-4111-8111-111111111111",
        displayName: "<img src=x onerror=alert(1)>",
        platform: "windows",
        status: "online" as const,
        createdAt: "2026-10-01T12:00:00Z",
      }];
    },
  });
  const login = (password = "correct-owner-password", origin = "https://edge.example") =>
    dashboard.handle(new Request(url, {
      method: "POST",
      headers: { origin, "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.42" },
      body: new URLSearchParams({ owner_password: password }),
    }));
  return {
    dashboard, login, calls, values, rotate: () => { credentialVersion = "v2"; },
    afterAuthenticate: (next: () => void) => { hook = next; }, passwordChecks: () => checks,
  };
}
function cookies(response: Response): string {
  return response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
}

describe("DeviceAdminDashboard", () => {
  it("requires the current owner's login before showing devices or device JSON", async () => {
    const { dashboard, calls } = fixture();
    const login = await dashboard.handle(new Request(url));
    expect(login.status).toBe(200);
    expect(await login.text()).toContain("Senha da conta");
    expect((await dashboard.handle(new Request(url + "/data"))).status).toBe(401);
    expect((await dashboard.handle(new Request(url + "/audit"))).status).toBe(401);
    expect(calls).toEqual([]);
    expect((await dashboard.handle(new Request(url + "/logout", { method: "GET" }))).status).toBe(405);
    expect((await dashboard.handle(new Request("https://edge.example/admin/unknown"))).status).toBe(404);
  });

  it("accepts a legitimate same-origin browser form even without Origin, without weakening CSRF", async () => {
    const request = (headers: Record<string, string>) => new Request(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams({ owner_password: "correct-owner-password" }),
    });
    const { dashboard } = fixture();
    // The browser's Sec-Fetch-Site header is protected from scripts.
    const valid = await dashboard.handle(request({
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "navigate",
    }));
    expect(valid.status).toBe(303);
    expect(valid.headers.get("set-cookie")).toContain("HttpOnly");

    const nullOrigin = await fixture().dashboard.handle(request({
      origin: "null",
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "navigate",
    }));
    expect(nullOrigin.status).toBe(303);

    const denied = [
      {},
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { origin: "https://attacker.example", "sec-fetch-site": "same-origin" },
      { origin: "https://edge.example", "sec-fetch-site": "cross-site" },
      { origin: "null", "sec-fetch-site": "cross-site" },
    ];
    for (const headers of denied) {
      const rejected = await fixture().dashboard.handle(request(headers));
      expect(rejected.status).toBe(403);
      expect(rejected.headers.get("content-type")).toContain("text/html");
      expect(await rejected.text()).toContain("Não foi possível validar esta tentativa");
    }
  });

  it("enforces same-origin POST and throttles invalid logins", async () => {
    const { dashboard, login, values } = fixture();
    expect((await login("correct-owner-password", "https://attacker.example")).status).toBe(403);
    expect((await dashboard.handle(new Request(url, {
      method: "POST",
      headers: { origin: "https://edge.example", "content-type": "application/json" },
      body: "{}",
    }))).status).toBe(403);
    for (let i = 0; i < 5; i++) expect((await login("wrong")).status).toBe(401);
    expect((await login()).status).toBe(429);
    expect([...values.keys()].some((key) => key.startsWith("device-admin-session:"))).toBe(false);
  });

  it("displays only the authenticated user's devices with a private session", async () => {
    const { dashboard, login, calls, values } = fixture();
    const response = await login();
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/admin/devices");
    const setCookie = response.headers.get("set-cookie")!;
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/");
    expect([...values.keys()].some((key) => key.startsWith("device-admin-session:v1:"))).toBe(true);

    const page = await dashboard.handle(new Request(url, { headers: { cookie: cookies(response) } }));
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("script-src");
    expect(page.headers.get("content-security-policy")).toContain("nonce-");
    expect(page.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    const html = await page.text();
    expect(html).toContain("Computadores conectados");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).not.toContain("correct-owner-password");

    const data = await dashboard.handle(new Request(url + "/data", { headers: { cookie: cookies(response) } }));
    expect(data.status).toBe(200);
    expect(data.headers.get("cache-control")).toBe("no-store");
    expect((await data.json() as { devices: Array<{ displayName: string }> }).devices[0]?.displayName)
      .toBe("<img src=x onerror=alert(1)>");
    const auditData = await dashboard.handle(new Request(url + "/audit", {
      headers: { cookie: cookies(response) },
    }));
    expect(auditData.status).toBe(200);
    expect((await auditData.json() as { events: Array<{ entry: { operation: string } }> }).events[0]?.entry.operation)
      .toBe("readFile");
    expect(calls).toEqual(["owner-a", "audit:owner-a"]);
  });

  it("redirects an already-authenticated same-origin form and supports safe logout", async () => {
    const { dashboard, login } = fixture();
    const first = await login();
    const sessionCookie = cookies(first);
    const repeat = await dashboard.handle(new Request(url, {
      method: "POST",
      headers: {
        origin: "https://edge.example",
        "content-type": "application/x-www-form-urlencoded",
        cookie: sessionCookie,
      },
      body: new URLSearchParams({ owner_password: "correct-owner-password" }),
    }));
    expect(repeat.status).toBe(303);
    expect(repeat.headers.get("location")).toBe("/admin/devices");

    const denied = await dashboard.handle(new Request(url + "/logout", {
      method: "POST", headers: {
        cookie: sessionCookie, "sec-fetch-site": "cross-site",
      },
    }));
    expect(denied.status).toBe(403);

    const logout = await dashboard.handle(new Request(url + "/logout", {
      method: "POST", headers: {
        cookie: sessionCookie, "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "navigate",
      },
    }));
    expect(logout.status).toBe(303);
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("invalidates sessions on credential rotation, expiry or logout", async () => {
    const { dashboard, login, values, rotate } = fixture();
    const first = await login();
    const auth = { cookie: cookies(first) };
    expect((await dashboard.handle(new Request(url + "/data", { headers: auth }))).status).toBe(200);
    rotate();
    expect((await dashboard.handle(new Request(url + "/data", { headers: auth }))).status).toBe(401);

    // A new session can expire or be explicitly ended, without exposing the token.
    const { dashboard: second, login: login2, values: records } = fixture();
    const signed = await login2();
    const sessionKey = [...records.keys()].find((key) => key.startsWith("device-admin-session:v1:"))!;
    const record = records.get(sessionKey) as { expiresAt: number };
    record.expiresAt = Date.now() - 1;
    expect((await second.handle(new Request(url + "/data", { headers: { cookie: cookies(signed) } }))).status).toBe(401);

    const newer = await login2();
    expect((await second.handle(new Request(url + "/logout", {
      method: "POST",
      headers: { cookie: cookies(newer), origin: "https://attacker.example" },
    }))).status).toBe(403);
    const logout = await second.handle(new Request(url + "/logout", {
      method: "POST",
      headers: { cookie: cookies(newer), origin: "https://edge.example" },
    }));
    expect(logout.status).toBe(303);
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await second.handle(new Request(url + "/data", { headers: { cookie: cookies(newer) } }))).status).toBe(401);
  });
});

const ownerOrigin = "https://edge.example";

type ReceiptPolicy = { readonly origin: string; readonly audience: string; readonly revision: number };
type SlotPreparationDisplay = { operationId: string; confirmationDigest: string; expiresAtMs: number };
type StructuralOutcome = "approved" | "revoked" | "denied" | "unconfirmed";
type ReceiptAPI = {
  readBrowserOnlySlotAuthorityDisposition?: (request: Request, origin: string, action: "approve" | "revoke",
    operationId: string) => Promise<unknown>;
  beginBrowserOnlySlotAuthorityRevocation?: (request: Request, origin: string) => Promise<SlotPreparationDisplay | null>;
  confirmBrowserOnlySlotAuthority?: (request: Request, policy: ReceiptPolicy | null,
    operationId: string, confirmationDigest: string, password: string) => Promise<StructuralOutcome>;
  confirmBrowserOnlySlotAuthorityRevocation?: (request: Request, origin: string,
    operationId: string, confirmationDigest: string, password: string) => Promise<StructuralOutcome>;
  beginBrowserOnlySlotAuthorityPreparation?: (request: Request, policy: ReceiptPolicy | null) => Promise<SlotPreparationDisplay | null>;
  confirmBrowserOnlySlotAuthorityPreparation?: (request: Request, policy: ReceiptPolicy | null,
    operationId: string, confirmationDigest: string, password: string) => Promise<boolean>;
  describeBrowserOnlyEnrollmentApproval?: (
    request: Request, policy: ReceiptPolicy | null, intent: BrowserOnlyConsentIntent,
  ) => Promise<{ confirmationDigest: string } | null>;
  recordBrowserOnlyEnrollmentApproval?: (
    request: Request, policy: ReceiptPolicy | null, intent: BrowserOnlyConsentIntent, digest: string, password: string,
  ) => Promise<boolean>;
};

const approvalKey = "device-admin-browser-approval:v1:auxiliary";
const slotAuthorityKey = "account:browser-only-slot-authority:v1:auxiliary";
const preparationKey = "device-admin-browser-slot-preparation:v1:auxiliary";
const ownerPassword = "fixture owner passphrase for dashboard";
const replacementPassword = "fixture owner passphrase after rotation";
const ownerPinKey = "owner:user-id:v1";

class ReceiptMemoryStorage {
  readonly values = new Map<string, unknown>();
  private tail = Promise.resolve<unknown>(undefined);
  transactionsStarted = 0;
  beforeTransaction: ((sequence: number) => void | Promise<void>) | undefined;
  beforeReceiptCommit: (() => void) | undefined;
  beforePreparationCommit: (() => void) | undefined;
  afterPreparationCommit: (() => void) | undefined;
  sealCommits = 0;
  beforeSealCommit: (() => void) | undefined;
  afterSealCommit: (() => void) | undefined;
  beforeAuthorityCommit: (() => void) | undefined;
  afterAuthorityCommit: (() => void) | undefined;
  afterStagedPut: ((key: string, value: unknown) => void) | undefined;
  async get<T>(key: string): Promise<T | undefined> { return structuredClone(this.values.get(key)) as T | undefined; }
  async put<T>(key: string, value: T): Promise<void> {
    const copy = structuredClone(value);
    this.values.set(key, copy);
    this.afterStagedPut?.(key, copy);
  }
  async delete(key: string): Promise<boolean> { return this.values.delete(key); }
  transaction<T>(action: (tx: ReceiptMemoryStorage) => Promise<T>): Promise<T> {
    const pending = this.tail.then(async () => {
      await this.beforeTransaction?.(++this.transactionsStarted);
      const staged = new ReceiptMemoryStorage();
      staged.afterStagedPut = this.afterStagedPut;
      for (const [key, value] of this.values) staged.values.set(key, structuredClone(value));
      const result = await action(staged);
      if (JSON.stringify(staged.values.get(approvalKey)) !== JSON.stringify(this.values.get(approvalKey))) {
        this.beforeReceiptCommit?.();
      }
      const next = staged.values.get(preparationKey) as { state?: string } | undefined;
      const newlyPrepared = next?.state === "prepared" &&
        JSON.stringify(next) !== JSON.stringify(this.values.get(preparationKey));
      const newlySealed = next?.state === "sealed" &&
        JSON.stringify(next) !== JSON.stringify(this.values.get(preparationKey));
      const authorityChanged = JSON.stringify(staged.values.get(slotAuthorityKey)) !==
        JSON.stringify(this.values.get(slotAuthorityKey));
      if (newlyPrepared) this.beforePreparationCommit?.();
      if (newlySealed) this.beforeSealCommit?.();
      if (authorityChanged) this.beforeAuthorityCommit?.();
      this.values.clear();
      for (const [key, value] of staged.values) this.values.set(key, value);
      if (newlyPrepared) this.afterPreparationCommit?.();
      if (newlySealed) {
        this.sealCommits++;
        this.afterSealCommit?.();
      }
      if (authorityChanged) this.afterAuthorityCommit?.();
      return result;
    });
    this.tail = pending.catch(() => undefined);
    return pending;
  }
}

async function durableApprovalFixture(versioned = true) {
  const storage = new ReceiptMemoryStorage();
  const accounts = new EdgeAccountStore(storage);
  const owner = await accounts.createSingleUserIdentity("Closure test owner");
  const auth = new EdgeOwnerOAuth(storage, {
    ownerSecret: ownerPassword, publicBaseUrl: new URL(ownerOrigin), mcpPath: "/mcp",
    scopes: ["workspaces:read"], accessTokenTtlSeconds: 60, refreshTokenTtlSeconds: 360, resourceName: "Test Edge",
  });
  if (versioned) await auth.activateSingleUser(owner.id);
  let checks = 0;
  const dashboard = new DeviceAdminDashboard(storage, {
    authenticate: async password => {
      checks++;
      return auth.authenticateViewer(password);
    },
    credentialVersion: () => auth.viewerCredentialVersion(),
    devices: async () => [],
  }) as DeviceAdminDashboard & ReceiptAPI;
  const response = await dashboard.handle(new Request(url, {
    method: "POST", headers: { origin: ownerOrigin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ owner_password: ownerPassword }),
  }));
  if (response.status !== 303) throw new Error("Actual dashboard owner sign-in is required");
  const cookie = cookies(response);
  const original = await browserConsentIntent();
  const intent = { ...original, proposal: { ...original.proposal, next: {
    ...original.proposal.next, ownerUserId: owner.id, auxiliaryInventoryId: "auxiliary",
  } } };
  const setting = {
    version: 1, revision: 7, ownerUserId: owner.id, registrationId: intent.proposal.next.registrationId,
    runtimeId: intent.proposal.next.runtimeId,
  };
  const env = { MCP_PUBLIC_BASE_URL: ownerOrigin + "/", MCP_BROWSER_ONLY_AUX_SLOT: JSON.stringify(setting) };
  const readPolicy = (edgeRuntime as unknown as {
    readBrowserOnlyEnrollmentSlotPolicy?: (config: Record<string, string>) => ReceiptPolicy | null;
  }).readBrowserOnlyEnrollmentSlotPolicy;
  const policy = readPolicy?.(env) ?? null;
  // Only this fixture establishes a durable record. Production never derives
  // enablement from the policy parser or from an owner's approval.
  const slotAuthority = { ...setting, state: "approved", slotId: "auxiliary", purpose: "browser-only",
    audience: ownerOrigin + "/connector" };
  await storage.put(slotAuthorityKey, slotAuthority);
  return {
    storage, auth, dashboard, cookie, intent, setting, env, policy, readPolicy, slotAuthority,
    count: () => checks,
    beginSlot: (request = ownerPost(cookie), binding = policy) =>
      dashboard.beginBrowserOnlySlotAuthorityPreparation?.(request, binding) ?? Promise.resolve(null),
    confirmSlot: (shown: SlotPreparationDisplay, supplied = shown, binding = policy) =>
      dashboard.confirmBrowserOnlySlotAuthorityPreparation?.(ownerPost(cookie), binding, supplied.operationId,
        supplied.confirmationDigest, ownerPassword) ?? Promise.resolve(false),
    beginRevocation: () => dashboard.beginBrowserOnlySlotAuthorityRevocation?.(ownerPost(cookie), ownerOrigin) ?? Promise.resolve(null),
    commitSlot: (shown: SlotPreparationDisplay, binding = policy) =>
      dashboard.confirmBrowserOnlySlotAuthority?.(ownerPost(cookie), binding, shown.operationId,
        shown.confirmationDigest, ownerPassword) ?? Promise.resolve("denied"),
    commitRevocation: (shown: SlotPreparationDisplay) =>
      dashboard.confirmBrowserOnlySlotAuthorityRevocation?.(ownerPost(cookie), ownerOrigin,
        shown.operationId, shown.confirmationDigest, ownerPassword) ?? Promise.resolve("denied"),
    disposition: (operationId: string, action: "approve" | "revoke" = "approve") =>
      dashboard.readBrowserOnlySlotAuthorityDisposition?.(new Request(url, {
        headers: { cookie, "sec-fetch-site": "same-origin" },
      }), ownerOrigin, action, operationId) ?? Promise.resolve(null),
    beforeStructuralTransaction: (action: () => void | Promise<void>) => {
      const finalStart = storage.transactionsStarted + 4;
      storage.beforeTransaction = sequence => { if (sequence === finalStart) return action(); };
    },
    beforeFinalTransaction: (action: () => void | Promise<void>) => {
      const finalStart = storage.transactionsStarted + 2;
      storage.beforeTransaction = sequence => { if (sequence === finalStart) return action(); };
    },
    beforeSealTransaction: (action: () => void | Promise<void>) => {
      const sealStart = storage.transactionsStarted + 3;
      storage.beforeTransaction = sequence => { if (sequence === sealStart) return action(); };
    },
    display: (binding = policy, input = intent) =>
      dashboard.describeBrowserOnlyEnrollmentApproval?.(ownerView(cookie), binding, input) ?? Promise.resolve(null),
    approve: (digest: string, password = ownerPassword, binding = policy, input = intent) =>
      dashboard.recordBrowserOnlyEnrollmentApproval?.(ownerPost(cookie), binding, input, digest, password) ?? Promise.resolve(false),
  };
}

describe("permanent browser-only consent receipt, no enrollment or route", () => {
  it("derives only one auxiliary policy from trusted configuration on the current origin", async () => {
    const f = await durableApprovalFixture();
    expect(f.policy).toMatchObject({ origin: ownerOrigin, audience: ownerOrigin + "/connector",
      slotId: "auxiliary", purpose: "browser-only", revision: 7 });
    expect(f.readPolicy?.({ MCP_PUBLIC_BASE_URL: ownerOrigin })).toBeNull();
    for (const entry of [
      { ...f.setting, slotId: "primary" }, { ...f.setting, audience: "https://other.example/connector" },
      { ...f.setting, runtimeId: "rt_invalid" }, { ...f.setting, revision: 0 },
    ]) {
      expect(f.readPolicy?.({ ...f.env, MCP_BROWSER_ONLY_AUX_SLOT: JSON.stringify(entry) })).toBeNull();
    }
    expect(f.readPolicy?.({ ...f.env, MCP_PUBLIC_BASE_URL: ownerOrigin + "/mcp" })).toBeNull();
  });

  it("persists exactly one approval for the authenticated versioned owner even under duplicate concurrent confirmation", async () => {
    const f = await durableApprovalFixture();
    const display = await f.display();
    expect(display?.confirmationDigest).toMatch(/^[a-f0-9]{64}$/u);
    const digest = display!.confirmationDigest;
    const answers = await Promise.all([f.approve(digest), f.approve(digest)]);
    expect(answers.filter(Boolean)).toHaveLength(1);
    const saved = await f.storage.get(approvalKey);
    expect(saved).toMatchObject({
      version: 1, slotId: "auxiliary", configurationRevision: 7, confirmationDigest: digest,
      scope: { ownerUserId: f.setting.ownerUserId, operationId: f.intent.operationId, expectedKeyVersion: 2, keyVersion: 3 },
      credentialVersion: await f.auth.viewerCredentialVersion(), expiresAtMs: f.intent.expiresAtMs,
    });
    expect(JSON.stringify(saved)).not.toContain(ownerPassword);
    expect(JSON.stringify(saved)).not.toContain(f.cookie.split("=")[1]!);
    expect([...f.storage.values.keys()].filter(key => key.startsWith("account:browser-only-"))).toEqual([slotAuthorityKey]);
    expect(await f.storage.get(slotAuthorityKey)).toEqual(f.slotAuthority);
    expect((await f.dashboard.handle(ownerPost(f.cookie, ownerOrigin, "same-origin", url + "/browser-only"))).status).toBe(404);
  });

  it("rejects an unversioned legacy owner without disabling its existing login", async () => {
    const f = await durableApprovalFixture(false);
    expect(await f.auth.viewerCredentialVersion()).toBe("initial");
    expect(await f.display()).toBeNull();
    expect(await f.approve("0".repeat(64))).toBe(false);
    expect(f.count()).toBe(1);
    expect(await f.storage.get(approvalKey)).toBeUndefined();
    expect((await f.dashboard.handle(new Request(url + "/data", { headers: { cookie: f.cookie } }))).status).toBe(200);
  });

  it("binds the config revision and rejects stale canonical owner at the transactional reselection", async () => {
    const f = await durableApprovalFixture();
    const display = await f.display();
    expect(display).not.toBeNull();
    const digest = display!.confirmationDigest;
    const changed = f.readPolicy?.({ ...f.env, MCP_BROWSER_ONLY_AUX_SLOT:
      JSON.stringify({ ...f.setting, revision: 8 }) }) ?? null;
    expect(await f.approve(digest, ownerPassword, changed)).toBe(false);
    expect(f.count()).toBe(1);
    f.beforeFinalTransaction(() => { f.storage.values.delete(ownerPinKey); });
    expect(await f.approve(digest)).toBe(false);
    expect(f.count()).toBe(1);
    expect(await f.storage.get(ownerPinKey)).toBeUndefined();
    expect(await f.storage.get(approvalKey)).toBeUndefined();
  });

  it("does not record an approval if the actual owner credential rotated before the commit decision", async () => {
    const f = await durableApprovalFixture();
    const display = await f.display();
    expect(display).not.toBeNull();
    f.beforeFinalTransaction(() => f.auth.rotateOwnerPassword(replacementPassword));
    expect(await f.approve(display!.confirmationDigest)).toBe(false);
    expect(await f.storage.get(approvalKey)).toBeUndefined();
    expect((await f.dashboard.handle(new Request(url + "/data", { headers: { cookie: f.cookie } }))).status).toBe(401);
  });


  it("does not treat configured policy alone, disagreement, disabled state, or unreadable slot as approval authority", async () => {
    const f = await durableApprovalFixture();
    const display = await f.display();
    expect(display).not.toBeNull();
    const digest = display!.confirmationDigest;
    const budgetKey = "device-admin-browser-approval-budget:v1:auxiliary:" + f.setting.ownerUserId;
    const afterSignIn = f.count();
    for (const value of [
      undefined, null, [], { ...f.slotAuthority, state: "disabled" },
      { ...f.slotAuthority, revision: f.setting.revision + 1 },
      { ...f.slotAuthority, ownerUserId: "usr_10000000-2000-4000-8000-100000000008" },
      { ...f.slotAuthority, registrationId: "brg_10000000-2000-4000-8000-100000000008" },
      { ...f.slotAuthority, runtimeId: "rt_10000000-2000-4000-8000-100000000008" },
      { ...f.slotAuthority, purpose: "primary" },
      { ...f.slotAuthority, audience: ownerOrigin + "/other-connector" },
      { ...f.slotAuthority, extra: true },
    ]) {
      if (value === undefined) await f.storage.delete(slotAuthorityKey);
      else await f.storage.put(slotAuthorityKey, value);
      expect(await f.display()).toBeNull();
      expect(await f.approve(digest)).toBe(false);
      expect(await f.storage.get(approvalKey)).toBeUndefined();
      expect(await f.storage.get(budgetKey)).toBeUndefined();
      expect(await f.storage.get(slotAuthorityKey)).toEqual(value);
    }

    const read = f.storage.get.bind(f.storage);
    f.storage.get = async <T>(key: string): Promise<T | undefined> => {
      if (key === slotAuthorityKey) throw new Error("Test slot read unavailable");
      return read<T>(key);
    };
    expect(await f.display()).toBeNull();
    expect(await f.approve(digest)).toBe(false);
    expect(await read(approvalKey)).toBeUndefined();
    expect(await read(budgetKey)).toBeUndefined();
    expect(f.count()).toBe(afterSignIn);
  });

  it("reselects the current authoritative slot inside the final approval transaction", async () => {
    const f = await durableApprovalFixture();
    const display = await f.display();
    expect(display).not.toBeNull();
    const replacement = { ...f.slotAuthority, revision: f.setting.revision + 1 };
    f.beforeFinalTransaction(() => f.storage.put(slotAuthorityKey, replacement));
    expect(await f.approve(display!.confirmationDigest)).toBe(false);
    expect(await f.storage.get(approvalKey)).toBeUndefined();
    expect(await f.storage.get(slotAuthorityKey)).toEqual(replacement);
    expect(await f.display()).toBeNull();
  });

  it("allows only five failed-attempt reservations under parallel submissions and records no approval", async () => {
    const f = await durableApprovalFixture();
    const display = await f.display();
    expect(display).not.toBeNull();
    const digest = display!.confirmationDigest;
    expect(await Promise.all(Array.from({ length: 7 }, () => f.approve(digest, "wrong fixture password"))))
      .toEqual(Array(7).fill(false));
    const budgetKey = "device-admin-browser-approval-budget:v1:auxiliary:" + f.setting.ownerUserId;
    const capped = await f.storage.get(budgetKey);
    expect(capped).toMatchObject({ attempts: 5, resetAt: expect.any(Number) });
    expect(await f.approve(digest)).toBe(false);
    expect(await f.storage.get(budgetKey)).toEqual(capped);
    expect(f.count()).toBe(1);
    expect(await f.storage.get(approvalKey)).toBeUndefined();
  });

  it("does not report approval if commit or reobservation outlives the short display", async () => {
    jest.useFakeTimers({ now: new Date("2030-01-01T00:00:00.000Z") });
    try {
      const f = await durableApprovalFixture();
      const display = await f.display();
      expect(display).not.toBeNull();
      f.storage.beforeReceiptCommit = () => jest.setSystemTime(f.intent.expiresAtMs);
      expect(await f.approve(display!.confirmationDigest)).toBe(false);
      expect(await f.storage.get(approvalKey)).toMatchObject({ expiresAtMs: f.intent.expiresAtMs });
      expect(await f.display()).toBeNull();
      expect([...f.storage.values.keys()].filter(key => key.startsWith("account:browser-only-"))).toEqual([slotAuthorityKey]);
      expect(await f.storage.get(slotAuthorityKey)).toEqual(f.slotAuthority);
    } finally {
      jest.useRealTimers();
    }
  });
});

const publicSpki = Uint8Array.from(atob("MCowBQYDK2VwAyEAJrQLj5P/89iXES9+vFgrIy29clF9CC/oPPsw3c5D0bs="),
  byte => byte.charCodeAt(0));

async function browserConsentIntent(): Promise<BrowserOnlyConsentIntent> {
  const issuedAtMs = Date.now();
  const fingerprint = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", publicSpki)),
    byte => byte.toString(16).padStart(2, "0")).join("");
  return {
    operationId: "10000000-2000-4000-8000-100000000001",
    issuedAtMs, expiresAtMs: issuedAtMs + 60_000,
    proposal: {
      expectedKeyVersion: 2,
      next: {
        version: 2, ownerUserId: "owner-a", purpose: "browser-only",
        registrationId: "brg_10000000-2000-4000-8000-100000000002",
        runtimeId: "rt_10000000-2000-4000-8000-100000000003",
        auxiliaryInventoryId: "inventory:fixture-aux", audience: "https://edge.example/connector",
        keyFingerprint: fingerprint, expiresAt: new Date(issuedAtMs + 600_000).toISOString(),
        keyVersion: 3, publicKeySpkiDer: publicSpki.slice(),
      },
    },
  };
}


describe("explicit structural slot preparation, no authority or grant writes", () => {
  it("prepares an unassigned slot once after exact owner confirmation without requiring enrollment approval", async () => {
    const f = await durableApprovalFixture();
    await f.storage.delete(slotAuthorityKey);
    expect(await f.display()).toBeNull(); // separate enrollment action still requires authority
    const consent = await f.beginSlot();
    expect(consent).toMatchObject({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      confirmationDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
      expiresAtMs: expect.any(Number),
      scope: { ownerUserId: f.setting.ownerUserId, slotId: "auxiliary", purpose: "browser-only", revision: 7 },
    });
    expect(await f.beginSlot()).toBeNull(); // cannot replace an unexpired intent
    expect(await f.confirmSlot(consent!, { ...consent!, confirmationDigest: "0".repeat(64) })).toBe(false);
    const [first, second] = await Promise.all([f.confirmSlot(consent!), f.confirmSlot(consent!)]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(await f.confirmSlot(consent!)).toBe(false);
    const sealed = await f.storage.get<{ state: string; preparedCommitObservedAtMs: number }>(preparationKey);
    expect(sealed).toMatchObject({ state: "sealed", operationId: consent!.operationId });
    expect(sealed!.preparedCommitObservedAtMs).toBeLessThan(consent!.expiresAtMs);
    expect(f.storage.sealCommits).toBe(1);
    expect(JSON.stringify(sealed)).not.toContain(ownerPassword);
    expect(JSON.stringify(sealed)).not.toContain(f.cookie.split("=")[1]!);
    expect(await f.storage.get(slotAuthorityKey)).toBeUndefined();
    expect(await f.storage.get(approvalKey)).toBeUndefined();
    expect([...f.storage.values.keys()].some(key => key.startsWith("account:browser-only-"))).toBe(false);
    expect((await f.dashboard.handle(ownerPost(f.cookie, ownerOrigin, "same-origin", url + "/browser-slot"))).status).toBe(404);
  });

  it("denies a different origin or unversioned session before creating any structural intent", async () => {
    const f = await durableApprovalFixture();
    await f.storage.delete(slotAuthorityKey);
    expect(await f.beginSlot(ownerPost(f.cookie, "https://other.example"))).toBeNull();
    expect(await f.storage.get(preparationKey)).toBeUndefined();
    const legacy = await durableApprovalFixture(false);
    await legacy.storage.delete(slotAuthorityKey);
    expect(await legacy.beginSlot()).toBeNull();
    expect(await legacy.storage.get(preparationKey)).toBeUndefined();
  });

  it("requires the exact displayed session and a fresh check of the actual owner password", async () => {
    const f = await durableApprovalFixture();
    await f.storage.delete(slotAuthorityKey);
    const consent = await f.beginSlot();
    expect(consent).not.toBeNull();
    const second = await f.dashboard.handle(new Request(url, {
      method: "POST", headers: { origin: ownerOrigin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ owner_password: ownerPassword }),
    }));
    expect(second.status).toBe(303);
    const otherCookie = cookies(second);
    expect(otherCookie).not.toBe(f.cookie);
    const confirm = (auth: string, password: string) =>
      f.dashboard.confirmBrowserOnlySlotAuthorityPreparation?.(ownerPost(auth), f.policy,
        consent!.operationId, consent!.confirmationDigest, password);
    expect(await confirm(otherCookie, ownerPassword)).toBe(false);
    expect(await confirm(f.cookie, "wrong fixture password")).toBe(false);
    expect(await f.storage.get(preparationKey)).toMatchObject({ state: "pending" });
    expect(await f.storage.get(slotAuthorityKey)).toBeUndefined();
    expect(await confirm(f.cookie, ownerPassword)).toBe(true);
    expect(await f.storage.get(preparationKey)).toMatchObject({ state: "sealed" });
    expect(await f.storage.get(slotAuthorityKey)).toBeUndefined();
  });

  it("requires raw grant/pin absence both when preparing the intent and inside the confirmation CAS", async () => {
    const f = await durableApprovalFixture();
    await f.storage.delete(slotAuthorityKey);
    const reg = f.setting.registrationId;
    const grantKey = "account:browser-only-registration:v1:" + reg;
    const pinKey = "account:browser-only-pin:v1:" + reg;
    await f.storage.put(grantKey, { legacy: "uncertain" });
    expect(await f.beginSlot()).toBeNull();
    expect(await f.storage.get(grantKey)).toEqual({ legacy: "uncertain" });
    await f.storage.delete(grantKey);
    const consent = await f.beginSlot();
    expect(consent).not.toBeNull();
    f.beforeFinalTransaction(() => f.storage.put(pinKey, { legacy: "uncertain" }));
    expect(await f.confirmSlot(consent!)).toBe(false);
    expect(await f.storage.get(pinKey)).toEqual({ legacy: "uncertain" });
    expect(await f.storage.get(preparationKey)).toMatchObject({ state: "pending" });
    expect(await f.storage.get(slotAuthorityKey)).toBeUndefined();
  });

  it("rejects old authority reapproval, a changed snapshot, or rotation of the confirmed owner credential", async () => {
    const f = await durableApprovalFixture();
    const tombstone = { ...f.slotAuthority, state: "revoked" };
    await f.storage.put(slotAuthorityKey, tombstone);
    expect(await f.beginSlot()).toBeNull();
    const nextPolicy = f.readPolicy?.({ ...f.env, MCP_BROWSER_ONLY_AUX_SLOT:
      JSON.stringify({ ...f.setting, revision: 8 }) }) ?? null;
    const consent = await f.beginSlot(ownerPost(f.cookie), nextPolicy);
    expect(consent).not.toBeNull();
    await f.auth.rotateOwnerPassword(replacementPassword);
    expect(await f.confirmSlot(consent!, undefined, nextPolicy)).toBe(false);
    expect(await f.storage.get(slotAuthorityKey)).toEqual(tombstone);
    expect(await f.storage.get(preparationKey)).toMatchObject({ state: "pending" });

    const concurrent = await durableApprovalFixture();
    await concurrent.storage.delete(slotAuthorityKey);
    const initial = await concurrent.beginSlot();
    expect(initial).not.toBeNull();
    const revokedWhileConfirming = { ...concurrent.slotAuthority, state: "revoked" };
    concurrent.beforeFinalTransaction(() => concurrent.storage.put(slotAuthorityKey, revokedWhileConfirming));
    expect(await concurrent.confirmSlot(initial!)).toBe(false);
    expect(await concurrent.storage.get(slotAuthorityKey)).toEqual(revokedWhileConfirming);
    expect(await concurrent.storage.get(preparationKey)).toMatchObject({ state: "pending" });
  });


  it("reselects the exact prior slot and owner after the prepared acknowledgement, before writing a seal", async () => {
    const changedSlot = await durableApprovalFixture();
    await changedSlot.storage.delete(slotAuthorityKey);
    const first = await changedSlot.beginSlot();
    expect(first).not.toBeNull();
    const revoked = { ...changedSlot.slotAuthority, state: "revoked", revision: 8 };
    changedSlot.beforeSealTransaction(() => changedSlot.storage.put(slotAuthorityKey, revoked));
    expect(await changedSlot.confirmSlot(first!)).toBe(false);
    expect(await changedSlot.storage.get(preparationKey)).toMatchObject({ state: "prepared" });
    expect(await changedSlot.storage.get(slotAuthorityKey)).toEqual(revoked);
    expect(changedSlot.storage.sealCommits).toBe(0);
    expect(await changedSlot.confirmSlot(first!)).toBe(false);

    const changedOwner = await durableApprovalFixture();
    await changedOwner.storage.delete(slotAuthorityKey);
    const second = await changedOwner.beginSlot();
    expect(second).not.toBeNull();
    changedOwner.beforeSealTransaction(() => changedOwner.auth.rotateOwnerPassword(replacementPassword));
    expect(await changedOwner.confirmSlot(second!)).toBe(false);
    expect(await changedOwner.storage.get(preparationKey)).toMatchObject({ state: "prepared" });
    expect(await changedOwner.storage.get(slotAuthorityKey)).toBeUndefined();
    expect(changedOwner.storage.sealCommits).toBe(0);
  });

  it("refuses to seal if the clock moves backwards after observing the prepared commit", async () => {
    const start = Date.parse("2030-01-01T00:00:00.000Z");
    jest.useFakeTimers({ now: start });
    try {
      const f = await durableApprovalFixture();
      await f.storage.delete(slotAuthorityKey);
      const consent = await f.beginSlot();
      expect(consent).not.toBeNull();
      f.storage.beforePreparationCommit = () => jest.setSystemTime(start + 1_000);
      f.beforeSealTransaction(() => jest.setSystemTime(start + 500));
      expect(await f.confirmSlot(consent!)).toBe(false);
      expect(await f.storage.get(preparationKey)).toMatchObject({ state: "prepared" });
      expect(f.storage.sealCommits).toBe(0);
      expect(await f.storage.get(slotAuthorityKey)).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not claim success or allow replay when the seal acknowledgement is late or lost", async () => {
    jest.useFakeTimers({ now: new Date("2030-01-01T00:00:00.000Z") });
    try {
      const late = await durableApprovalFixture();
      await late.storage.delete(slotAuthorityKey);
      const overdue = await late.beginSlot();
      expect(overdue).not.toBeNull();
      late.storage.beforeSealCommit = () => jest.setSystemTime(overdue!.expiresAtMs);
      expect(await late.confirmSlot(overdue!)).toBe(false);
      const recorded = await late.storage.get<{ state: string; preparedCommitObservedAtMs: number }>(preparationKey);
      expect(recorded?.state).toBe("sealed");
      expect(recorded!.preparedCommitObservedAtMs).toBeLessThan(overdue!.expiresAtMs);
      expect(await late.storage.get(slotAuthorityKey)).toBeUndefined();
      expect(await late.confirmSlot(overdue!)).toBe(false);
      expect(late.storage.sealCommits).toBe(1);

      const lost = await durableApprovalFixture();
      await lost.storage.delete(slotAuthorityKey);
      const unresolved = await lost.beginSlot();
      expect(unresolved).not.toBeNull();
      lost.storage.afterSealCommit = () => { throw new Error("fixture seal acknowledgement lost"); };
      expect(await lost.confirmSlot(unresolved!)).toBe(false);
      lost.storage.afterSealCommit = undefined;
      expect(await lost.confirmSlot(unresolved!)).toBe(false);
      expect(await lost.storage.get(preparationKey)).toMatchObject({
        state: "sealed", operationId: unresolved!.operationId, preparedCommitObservedAtMs: expect.any(Number),
      });
      expect(await lost.storage.get(slotAuthorityKey)).toBeUndefined();
      expect(lost.storage.sealCommits).toBe(1);
      expect(await lost.display()).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not confirm an intent whose commit is late or whose durable acknowledgement is lost", async () => {
    jest.useFakeTimers({ now: new Date("2030-01-01T00:00:00.000Z") });
    try {
      const late = await durableApprovalFixture();
      await late.storage.delete(slotAuthorityKey);
      const overdue = await late.beginSlot();
      expect(overdue).not.toBeNull();
      late.storage.beforePreparationCommit = () => jest.setSystemTime(overdue!.expiresAtMs);
      expect(await late.confirmSlot(overdue!)).toBe(false);
      expect(await late.storage.get(preparationKey)).toMatchObject({ state: "prepared", expiresAtMs: overdue!.expiresAtMs });
      expect(late.storage.sealCommits).toBe(0);
      expect(await late.storage.get(slotAuthorityKey)).toBeUndefined();

      const lost = await durableApprovalFixture();
      await lost.storage.delete(slotAuthorityKey);
      const unresolved = await lost.beginSlot();
      expect(unresolved).not.toBeNull();
      lost.storage.afterPreparationCommit = () => { throw new Error("fixture acknowledgement lost"); };
      expect(await lost.confirmSlot(unresolved!)).toBe(false);
      lost.storage.afterPreparationCommit = undefined;
      expect(await lost.confirmSlot(unresolved!)).toBe(false);
      expect(await lost.storage.get(preparationKey)).toMatchObject({ state: "prepared" });
      expect(lost.storage.sealCommits).toBe(0);
      expect(await lost.storage.get(slotAuthorityKey)).toBeUndefined();
      expect(await lost.display()).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("internal structural authority only, no grant, pin, lease or route", () => {
  it("writes only structural authority from the same live confirmation, not from a sealed readback", async () => {
    const f = await durableApprovalFixture();
    await f.storage.delete(slotAuthorityKey);
    const consent = await f.beginSlot();
    expect(consent).toMatchObject({ action: "approve" });
    expect(await f.commitSlot(consent!)).toBe("approved");
    expect(await f.storage.get(slotAuthorityKey)).toEqual(f.slotAuthority);
    expect(await f.storage.get(preparationKey)).toMatchObject({ state: "consumed" });
    expect(await f.commitSlot(consent!)).toBe("denied");
    expect([...f.storage.values.keys()].filter(key => key.startsWith("account:browser-only-")))
      .toEqual([slotAuthorityKey]);
    expect(await f.storage.get(approvalKey)).toBeUndefined();
    expect((await f.dashboard.handle(ownerPost(f.cookie, ownerOrigin, "same-origin", url + "/browser-slot"))).status).toBe(404);

    const readback = await durableApprovalFixture();
    await readback.storage.delete(slotAuthorityKey);
    const staged = await readback.beginSlot();
    expect(staged).not.toBeNull();
    expect(await readback.confirmSlot(staged!)).toBe(true);
    expect(await readback.storage.get(preparationKey)).toMatchObject({ state: "sealed" });
    expect(await readback.commitSlot(staged!)).toBe("denied");
    expect(await readback.storage.get(slotAuthorityKey)).toBeUndefined();
  });

  it("revokes without current slot policy or VM, preserves existing grant state, and fences a stale approval", async () => {
    const f = await durableApprovalFixture();
    const higher = f.readPolicy?.({ ...f.env, MCP_BROWSER_ONLY_AUX_SLOT:
      JSON.stringify({ ...f.setting, revision: 9 }) }) ?? null;
    const approval = await f.beginSlot(ownerPost(f.cookie), higher);
    expect(approval).toMatchObject({ action: "approve" });
    const grantKey = "account:browser-only-registration:v1:" + f.setting.registrationId;
    await f.storage.put(grantKey, { legacy: "intact" });
    const revocation = await f.beginRevocation(); // no slot policy or runtime input
    expect(revocation).toMatchObject({ action: "revoke", scope: { revision: 8 } });
    expect(await f.commitRevocation(approval!)).toBe("denied"); // distinct action/digest
    expect(await f.commitSlot(revocation!, higher)).toBe("denied");
    expect(await f.commitRevocation(revocation!)).toBe("revoked");
    const tombstone = { ...f.slotAuthority, revision: 8, state: "revoked" };
    expect(await f.storage.get(slotAuthorityKey)).toEqual(tombstone);
    expect(await f.storage.get(grantKey)).toEqual({ legacy: "intact" });
    await f.storage.delete(grantKey);
    expect(await f.commitSlot(approval!, higher)).toBe("denied");
    expect(await f.commitRevocation(revocation!)).toBe("denied");
    expect(await f.storage.get(slotAuthorityKey)).toEqual(tombstone);
    expect(await f.display()).toBeNull();
  });

  it("does not retarget a stale revocation when a separately authorized revision wins the race", async () => {
    const f = await durableApprovalFixture();
    const oldRevocation = await f.beginRevocation();
    expect(oldRevocation).toMatchObject({ action: "revoke", scope: { revision: 8 } });
    const higher = f.readPolicy?.({ ...f.env, MCP_BROWSER_ONLY_AUX_SLOT:
      JSON.stringify({ ...f.setting, revision: 9 }) }) ?? null;
    const replacement = await f.beginSlot(ownerPost(f.cookie), higher);
    expect(replacement).toMatchObject({ action: "approve", scope: { revision: 9 } });
    expect(await f.commitSlot(replacement!, higher)).toBe("approved");
    expect(await f.commitRevocation(oldRevocation!)).toBe("denied");
    expect(await f.disposition(oldRevocation!.operationId, "revoke")).toBeNull();
    expect(await f.storage.get(slotAuthorityKey)).toEqual({ ...f.slotAuthority, revision: 9 });
  });

  it("rechecks the exact structural snapshot inside the consuming transaction after the seal", async () => {
    const f = await durableApprovalFixture();
    await f.storage.delete(slotAuthorityKey);
    const consent = await f.beginSlot();
    expect(consent).not.toBeNull();
    const revoked = { ...f.slotAuthority, revision: 8, state: "revoked" };
    f.beforeStructuralTransaction(() => f.storage.put(slotAuthorityKey, revoked));
    expect(await f.commitSlot(consent!)).toBe("denied");
    expect(await f.storage.get(slotAuthorityKey)).toEqual(revoked);
    expect(await f.storage.get(preparationKey)).toMatchObject({ state: "sealed" });
    expect(await f.commitSlot(consent!)).toBe("denied");
  });

  it("rolls back the structural authority and disposition together when the deadline crosses inside the transaction", async () => {
    jest.useFakeTimers({ now: new Date("2030-01-01T00:00:00.000Z") });
    try {
      const f = await durableApprovalFixture();
      await f.storage.delete(slotAuthorityKey);
      const consent = await f.beginSlot();
      if (!consent) throw new Error("Expected approval intent");
      const stagedWrites: string[] = [];
      f.storage.afterStagedPut = (key, value) => {
        if (key === slotAuthorityKey) stagedWrites.push(key);
        if (key === preparationKey && (value as { state?: string }).state === "consumed") {
          stagedWrites.push(key);
          jest.setSystemTime(consent.expiresAtMs);
        }
      };

      expect(await f.commitSlot(consent)).toBe("unconfirmed");
      expect(stagedWrites).toEqual([slotAuthorityKey, preparationKey]);
      expect(await f.storage.get(slotAuthorityKey)).toBeUndefined();
      expect(await f.storage.get(preparationKey)).toMatchObject({ state: "sealed", operationId: consent.operationId });
      expect(await f.disposition(consent.operationId)).toBeNull();
      expect(await f.commitSlot(consent)).toBe("denied");
    } finally {
      jest.useRealTimers();
    }
  });

  it("declares the final acknowledgement uncertain without replay and never creates a grant or pin", async () => {
    jest.useFakeTimers({ now: new Date("2030-01-01T00:00:00.000Z") });
    try {
      const late = await durableApprovalFixture();
      await late.storage.delete(slotAuthorityKey);
      const expires = await late.beginSlot();
      expect(expires).not.toBeNull();
      late.storage.beforeAuthorityCommit = () => jest.setSystemTime(expires!.expiresAtMs);
      expect(await late.commitSlot(expires!)).toBe("unconfirmed");
      expect(await late.storage.get(slotAuthorityKey)).toEqual(late.slotAuthority);
      expect(await late.storage.get(preparationKey)).toMatchObject({ state: "consumed" });
      expect(await late.commitSlot(expires!)).toBe("denied");

      const lost = await durableApprovalFixture();
      await lost.storage.delete(slotAuthorityKey);
      const unknown = await lost.beginSlot();
      expect(unknown).not.toBeNull();
      lost.storage.afterAuthorityCommit = () => { throw new Error("fixture structural acknowledgement lost"); };
      expect(await lost.commitSlot(unknown!)).toBe("unconfirmed");
      lost.storage.afterAuthorityCommit = undefined;
      expect(await lost.storage.get(slotAuthorityKey)).toEqual(lost.slotAuthority);
      expect(await lost.commitSlot(unknown!)).toBe("denied");
      expect([...lost.storage.values.keys()].filter(key => key.startsWith("account:browser-only-")))
        .toEqual([slotAuthorityKey]);
      expect(await lost.disposition(unknown!.operationId)).toEqual({
        outcome: "approved", revision: 7, currentState: "approved", currentRevision: 7,
      });
      const revoked = await lost.beginRevocation();
      expect(revoked).not.toBeNull();
      expect(await lost.commitRevocation(revoked!)).toBe("revoked");
      expect(await lost.disposition(unknown!.operationId)).toEqual({
        outcome: "approved", revision: 7, currentState: "revoked", currentRevision: 8,
      });
      expect(await lost.disposition(unknown!.operationId, "revoke")).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it("denies structural expiry before decision and a backwards clock within the first durable await", async () => {
    const start = Date.parse("2030-01-01T00:00:00.000Z");
    jest.useFakeTimers({ now: start });
    try {
      const expired = await durableApprovalFixture();
      await expired.storage.delete(slotAuthorityKey);
      const consent = await expired.beginSlot();
      expect(consent).not.toBeNull();
      expired.beforeStructuralTransaction(() => jest.setSystemTime(consent!.expiresAtMs));
      expect(await expired.commitSlot(consent!)).toBe("denied");
      expect(await expired.storage.get(slotAuthorityKey)).toBeUndefined();

      jest.setSystemTime(start);
      const backwards = await durableApprovalFixture();
      await backwards.storage.delete(slotAuthorityKey);
      const intent = await backwards.beginSlot();
      expect(intent).not.toBeNull();
      backwards.beforeFinalTransaction(() => jest.setSystemTime(start + 1_000));
      backwards.storage.afterPreparationCommit = () => jest.setSystemTime(start + 500);
      expect(await backwards.commitSlot(intent!)).toBe("denied");
      expect(await backwards.storage.get(preparationKey)).toMatchObject({ state: "prepared" });
      expect(await backwards.storage.get(slotAuthorityKey)).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});

function ownerView(cookie: string) {
  return new Request(url, { headers: { cookie } });
}
function ownerPost(cookie: string, origin = ownerOrigin, site = "same-origin", target = url) {
  return new Request(target, { method: "POST", headers: { cookie, origin, "sec-fetch-site": site } });
}


jest.unstable_mockModule("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
  DurableObject: class { constructor(protected ctx: unknown) {} },
}), { virtual: true });

const slotPath = "/admin/devices/browser-slot";

async function slotPanelFixture(f: Awaited<ReturnType<typeof durableApprovalFixture>>, enabled = false, withPolicy = enabled) {
  const { default: worker, McpSession } = await import("../src/index.js");
  const { EXPECTED_MCP_CONTRACT_REVISION, MCP_CONTRACT_ROLLOUT_STORAGE_KEY } =
    await import("../src/contract-compatibility.js");
  await f.storage.put(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, {
    version: 1, activeContractRevision: EXPECTED_MCP_CONTRACT_REVISION,
  });
  const pending: Promise<void>[] = [];
  const ctx = {
    storage: f.storage,
    blockConcurrencyWhile(fn: () => Promise<void>) { pending.push(fn()); return pending.at(-1)!; },
  };
  const env = {
    MCP_EDGE_ENABLED: "true",
    MCP_PUBLIC_BASE_URL: ownerOrigin,
    MCP_OWNER_OAUTH_SCOPES: "workspaces:read",
    MCP_OWNER_ACCESS_TOKEN_TTL_SECONDS: "60",
    MCP_OWNER_REFRESH_TOKEN_TTL_SECONDS: "360",
    MCP_OWNER_RESOURCE_NAME: "Test Edge",
    ...(enabled ? { MCP_BROWSER_ONLY_SLOT_APPROVAL_ENABLED: "true" } : {}),
    ...(withPolicy ? { MCP_BROWSER_ONLY_AUX_SLOT: f.env.MCP_BROWSER_ONLY_AUX_SLOT } : {}),
    MCP_SESSION: { idFromName: () => "fixture", get: () => ({ fetch: (request: Request) => session.fetch(request) }) },
  };
  const session = new McpSession(ctx as never, env as never);
  await Promise.all(pending);
  const fetch = (request: Request) => worker.fetch(request, env as never);
  const get = (path = "/admin/devices", includeCookie = true) => fetch(new Request(ownerOrigin + path, {
    headers: { ...(includeCookie ? { cookie: f.cookie } : {}), "sec-fetch-site": "same-origin" },
  }));
  const post = (body: Record<string, string> | string, headers: Record<string, string> = {}, base = ownerOrigin) =>
    fetch(new Request(base + slotPath, {
      method: "POST",
      headers: { cookie: f.cookie, origin: ownerOrigin, "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded", ...headers },
      body: typeof body === "string" ? body : new URLSearchParams(body),
    }));
  return { get, post, fetch };
}

function displayedSlot(html: string) {
  const operation = /name="operation_id" value="([0-9a-f-]{36})"/u.exec(html)?.[1];
  const digest = /name="confirmation_digest" value="([0-9a-f]{64})"/u.exec(html)?.[1];
  if (!operation || !digest) throw new Error("Expected a bounded server-owned confirmation form");
  return { operation_id: operation, confirmation_digest: digest };
}

describe("structural slot authority through the existing owner panel", () => {
  it("reconciles service revocation via the old owner route without storing or repeating it twice", async () => {
    const f = await durableApprovalFixture();
    const session = [...f.storage.values.keys()].find(key => key.startsWith("device-admin-session:v1:"))!;
    const service = new BrowserOnlySlotAdmin(f.storage);
    const flow = { action: "revoke", origin: ownerOrigin } as const;
    const panel = await slotPanelFixture(f, false);
    const intent = await service.begin(session, flow);
    expect(intent).not.toBeNull();
    expect(await f.storage.get(slotAuthorityKey)).toEqual(f.slotAuthority);
    expect(await service.confirm(session, flow, intent!.operationId, intent!.confirmationDigest, "wrong fixture")).toBe("denied");
    expect(await service.confirm(session, flow, intent!.operationId, intent!.confirmationDigest, ownerPassword)).toBe("revoked");
    expect(await f.storage.get(slotAuthorityKey)).toEqual({ ...f.slotAuthority, revision: f.slotAuthority.revision + 1, state: "revoked" });
    const stored = structuredClone(f.storage.values);
    const returned = await panel.get(slotPath + "?action=revoke&operation_id=" + intent!.operationId);
    expect(returned.status).toBe(200);
    expect(await returned.text()).toContain("revogada");
    expect(await service.disposition("absent-session", "revoke", intent!.operationId)).toBeNull();
    expect(await service.confirm(session, flow, intent!.operationId, intent!.confirmationDigest, ownerPassword)).toBe("denied");
    expect(f.storage.values).toEqual(stored);
  });

  it("is invisible and inert by default with no linked slot, even for the signed-in owner", async () => {
    const f = await durableApprovalFixture();
    await f.storage.delete(slotAuthorityKey);
    const panel = await slotPanelFixture(f);
    const page = await panel.get();
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain(slotPath);
    expect((await panel.post({ action: "begin_approve" })).status).toBe(404);
    expect((await panel.post({ action: "begin_revoke" })).status).toBe(404);
    expect(await f.storage.get(preparationKey)).toBeUndefined();
    expect(await f.storage.get(slotAuthorityKey)).toBeUndefined();
  });

  it("shows exact structural scope, requires reauthentication, and reads the same ID without mutating twice", async () => {
    const f = await durableApprovalFixture();
    await f.storage.delete(slotAuthorityKey);
    const panel = await slotPanelFixture(f, true);
    const page = await panel.get();
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('value="begin_approve"');
    expect(await (await panel.get("/admin/devices", false)).text()).not.toContain(slotPath);
    const preview = await panel.post({ action: "begin_approve" });
    expect(preview.status).toBe(200);
    expect(preview.headers.get("cache-control")).toBe("no-store");
    const html = await preview.text();
    expect(html).toContain("Revisão 7");
    expect(html).toContain(f.setting.runtimeId);
    expect(html).toContain(ownerOrigin + "/connector");
    const fields = displayedSlot(html);
    expect(await f.storage.get(slotAuthorityKey)).toBeUndefined();

    const denied = await panel.post({ action: "approve", ...fields, owner_password: "wrong fixture" });
    expect(denied.status).toBe(403);
    expect(await f.storage.get(slotAuthorityKey)).toBeUndefined();

    // Configuration removed while an approval form is already displayed.
    const stopped = await slotPanelFixture(f, false, true);
    expect((await stopped.post({ action: "approve", ...fields, owner_password: ownerPassword })).status).toBe(404);
    expect(await f.storage.get(slotAuthorityKey)).toBeUndefined();

    const approved = await panel.post({ action: "approve", ...fields, owner_password: ownerPassword });
    expect(approved.status).toBe(303);
    const lookup = approved.headers.get("location")!;
    expect(lookup).toBe(slotPath + "?action=approve&operation_id=" + fields.operation_id);
    expect(approved.headers.get("cache-control")).toBe("no-store");
    expect(await f.storage.get(slotAuthorityKey)).toEqual(f.slotAuthority);
    expect((await stopped.get(lookup, false)).status).toBe(404);
    const snapshot = structuredClone(f.storage.values);
    const returned = await stopped.get(lookup);
    expect(returned.status).toBe(200);
    expect(returned.headers.get("referrer-policy")).toBe("no-referrer");
    const result = await returned.text();
    expect(result).toContain("Revisão 7");
    expect(result).not.toContain(fields.confirmation_digest);
    expect(result).not.toContain(ownerPassword);
    expect(f.storage.values).toEqual(snapshot);
    expect([...f.storage.values.keys()].filter(key => key.startsWith("account:browser-only-"))).toEqual([slotAuthorityKey]);
  });

  it("keeps owner revocation usable without flag, policy or online runtime, including readback after row loss", async () => {
    const f = await durableApprovalFixture();
    const panel = await slotPanelFixture(f);
    const html = await (await panel.get()).text();
    expect(html).toContain('value="begin_revoke"');
    expect(html).not.toContain('value="begin_approve"');
    const preview = await panel.post({ action: "begin_revoke" });
    expect(preview.status).toBe(200);
    const form = displayedSlot(await preview.text());
    f.storage.afterAuthorityCommit = () => { throw new Error("ack lost in fixture"); };
    const committed = await panel.post({ action: "revoke", ...form, owner_password: ownerPassword });
    expect(committed.status).toBe(303);
    const lookup = committed.headers.get("location")!;
    expect(lookup).toBe(slotPath + "?action=revoke&operation_id=" + form.operation_id);
    f.storage.afterAuthorityCommit = undefined;
    expect(await f.storage.get(slotAuthorityKey)).toEqual({ ...f.slotAuthority, state: "revoked", revision: 8 });
    expect((await panel.post({ action: "revoke", ...form, owner_password: ownerPassword })).status).not.toBe(303);
    await f.storage.delete(slotAuthorityKey);
    const reconciled = await panel.get(lookup);
    expect(reconciled.status).toBe(200);
    const result = await reconciled.text();
    expect(result).toContain("Revisão 8");
    expect(result).toContain("sem registro atual");
    await f.storage.put(slotAuthorityKey, { ...f.slotAuthority, audience: "invalid" });
    const uncertain = await panel.get(lookup);
    expect(uncertain.status).toBe(200);
    const uncertainHtml = await uncertain.text();
    expect(uncertainHtml).toContain("Revisão 8");
    expect(uncertainHtml).toContain("Estado do slot indisponível");
  });

  it("rejects mismatched request origins and duplicate, unexpected, or oversized form input before writing", async () => {
    const f = await durableApprovalFixture();
    await f.storage.delete(slotAuthorityKey);
    const panel = await slotPanelFixture(f, true);
    const initial = structuredClone(f.storage.values);
    expect((await panel.post({ action: "begin_approve" }, { origin: "https://outside.example" })).status).toBe(404);
    expect((await panel.post({ action: "begin_approve" }, { "sec-fetch-site": "cross-site" })).status).toBe(404);
    expect((await panel.post({ action: "begin_approve" }, {}, "https://mirror.example")).status).toBe(404);
    expect((await panel.fetch(new Request(ownerOrigin + slotPath, { method: "PUT" }))).status).toBe(404);
    expect((await panel.fetch(new Request(ownerOrigin + slotPath, {
      method: "PUT", headers: { cookie: f.cookie, "sec-fetch-site": "same-origin" },
    }))).status).toBe(405);
    expect((await panel.post("action=begin_approve&action=begin_revoke")).status).toBe(400);
    expect((await panel.post({ action: "begin_approve", revision: "1" })).status).toBe(400);
    expect((await panel.post("action=begin_approve&extra=" + "0".repeat(5000))).status).toBe(413);
    expect(f.storage.values).toEqual(initial);
  });

  it("rejects invalid percent encoding before reserving a password attempt", async () => {
    const f = await durableApprovalFixture();
    await f.storage.delete(slotAuthorityKey);
    const panel = await slotPanelFixture(f, true);
    const preview = await panel.post({ action: "begin_approve" });
    expect(preview.status).toBe(200);
    const fields = displayedSlot(await preview.text());
    const body = new URLSearchParams({ action: "approve", ...fields }).toString();
    const snapshot = structuredClone(f.storage.values);
    for (const malformed of ["invalid%", "%C3%28"]) {
      expect((await panel.post(body + "&owner_password=" + malformed)).status).toBe(400);
    }
    expect(f.storage.values).toEqual(snapshot);
    expect(await f.storage.get(slotAuthorityKey)).toBeUndefined();
  });

  it("distinguishes a corrupt slot from absence for the owner without offering either state-changing action", async () => {
    const f = await durableApprovalFixture();
    await f.storage.put(slotAuthorityKey, { ...f.slotAuthority, audience: "invalid" });
    const closed = await slotPanelFixture(f);
    const html = await (await closed.get()).text();
    expect(html).toContain("Estado do slot indisponível");
    expect(html).not.toContain('value="begin_revoke"');
    expect(html).not.toContain('value="begin_approve"');
    expect((await closed.post({ action: "begin_revoke" })).status).not.toBe(200);
  });
});


type InitialEnrollmentOutcome = "recorded" | "denied" | "unconfirmed";
type InitialEnrollmentDisplay = { operationId: string; confirmationDigest: string; expiresAtMs: number; scope: unknown };
type InitialEnrollmentAPI = {
  beginBrowserOnlyInitialEnrollment?: (
    request: Request, policy: unknown, publicKeySpkiDer: unknown, keyFingerprint: unknown,
  ) => Promise<InitialEnrollmentDisplay | null>;
  confirmBrowserOnlyInitialEnrollment?: (
    request: Request, policy: unknown, operationId: string, digest: string, password: string,
  ) => Promise<InitialEnrollmentOutcome>;
};

function initialEnrollmentFixture(f: Awaited<ReturnType<typeof durableApprovalFixture>>) {
  const candidate = f.intent.proposal.next;
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  const config = { ...f.env, MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT: expiresAt };
  const readPolicy = (edgeRuntime as unknown as {
    readBrowserOnlyInitialEnrollmentPolicy?: (values: Record<string, string>) => unknown;
  }).readBrowserOnlyInitialEnrollmentPolicy;
  const policy = readPolicy?.(config) ?? null;
  const enrollment = f.dashboard as unknown as InitialEnrollmentAPI;
  const enrollmentKey = "account:browser-only-enrollment:v2:" + f.setting.registrationId;
  const draftKey = "device-admin-browser-initial-enrollment:v1:auxiliary";
  return {
    config, readPolicy, policy, enrollmentKey, draftKey, candidate, expiresAt,
    begin: (binding = policy, request = ownerPost(f.cookie), fingerprint = candidate.keyFingerprint, spki: unknown = candidate.publicKeySpkiDer) =>
      enrollment.beginBrowserOnlyInitialEnrollment?.(request, binding, spki, fingerprint) ?? Promise.resolve(null),
    commit: (shown: InitialEnrollmentDisplay, binding = policy, request = ownerPost(f.cookie), password = ownerPassword) =>
      enrollment.confirmBrowserOnlyInitialEnrollment?.(request, binding, shown.operationId,
        shown.confirmationDigest, password) ?? Promise.resolve("denied"),
  };
}


describe("dedicated VM2 connection route, independent of the admin panel", () => {
  const connection = ownerOrigin + "/setup/vm2";
  async function setup() {
    const f = await durableApprovalFixture();
    const e = initialEnrollmentFixture(f);
    const env = {
      ...e.config,
      MCP_EDGE_ENABLED: "true",
      MCP_BROWSER_ONLY_ENROLLMENT_ROUTE_ENABLED: "true",
      MCP_BROWSER_ONLY_SLOT_APPROVAL_ENABLED: "true",
      MCP_BROWSER_ONLY_ENROLLMENT_PUBLIC_SPKI: Array.from(e.candidate.publicKeySpkiDer,
        byte => byte.toString(16).padStart(2, "0")).join(""),
    };
    let rotateBeforeIssuingSession = false;
    const route = new BrowserOnlyEnrollmentRoute(f.storage, {
      authenticate: async password => {
        const result = await f.auth.authenticateViewer(password);
        if (!result || !rotateBeforeIssuingSession) return result;
        await f.auth.rotateOwnerPassword(replacementPassword);
        return { ...result, credentialVersion: await f.auth.viewerCredentialVersion() };
      },
      credentialVersion: () => f.auth.viewerCredentialVersion(),
      runBrowserOnlyAuthorityMutation: work => work(),
    }, () => readBrowserOnlyEnrollmentRoutePolicy(env));
    const post = (body: Record<string, string>, cookie?: string) => route.handle(new Request(connection, {
      method: "POST",
      headers: { origin: ownerOrigin, "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) },
      body: new URLSearchParams(body),
    }));
    const get = (location = connection, cookie?: string) => route.handle(new Request(new URL(location, connection), {
      headers: { "sec-fetch-site": "same-origin", ...(cookie ? { cookie } : {}) },
    }));
    const signIn = async (value = ownerPassword) => {
      const login = await post({ action: "login", owner_password: value });
      expect(login.status).toBe(303);
      expect(login.headers.get("set-cookie")).toContain("HttpOnly; Secure; SameSite=Strict");
      const token = cookies(login);
      expect(token).toMatch(/^__Host-mcpv3-vm2-connection=/u);
      return token;
    };
    const readConfirmation = async (response: Response) => {
      expect(response.status).toBe(200);
      const html = await response.text();
      const operation_id = /name="operation_id" value="([a-f0-9-]+)"/u.exec(html)?.[1];
      const confirmation_digest = /name="confirmation_digest" value="([a-f0-9]+)"/u.exec(html)?.[1];
      if (!operation_id || !confirmation_digest) throw new Error("missing exact owner confirmation");
      return { operation_id, confirmation_digest };
    };
    return { f, e, env, post, get, signIn, readConfirmation,
      rotateBeforeLoginCommit: () => { rotateBeforeIssuingSession = true; } };
  }

  it("is OFF before auth and rejects admin and viewer sessions as setup authority", async () => {
    const t = await setup();
    t.env.MCP_BROWSER_ONLY_ENROLLMENT_ROUTE_ENABLED = "false";
    expect((await t.get()).status).toBe(404);
    expect((await t.post({ action: "login", owner_password: ownerPassword })).status).toBe(404);
    t.env.MCP_BROWSER_ONLY_ENROLLMENT_ROUTE_ENABLED = "true";
    const request = { action: "begin_pin", fingerprint: t.e.candidate.keyFingerprint };
    expect((await t.post(request, t.f.cookie)).status).toBe(404);
    expect((await t.post(request, "__Secure-mcpv3-browser-only-viewer=fixture")).status).toBe(404);
    expect(await t.f.storage.get(t.e.draftKey)).toBeUndefined();
    expect(await t.f.storage.get(t.e.enrollmentKey)).toBeUndefined();
  });

  it("does not issue a setup session across a change of the authenticated owner credential", async () => {
    const t = await setup();
    t.rotateBeforeLoginCommit();
    const login = await t.post({ action: "login", owner_password: ownerPassword });
    expect(login.status).toBe(403);
    expect(login.headers.has("set-cookie")).toBe(false);
    expect([...t.f.storage.values.keys()].some(key => key.startsWith("browser-only-connection-session:"))).toBe(false);
  });

  it("requires exact public fingerprint and an independently approved slot", async () => {
    const t = await setup();
    const cookie = await t.signIn();
    expect((await t.post({ action: "begin_pin", fingerprint: "0".repeat(64) }, cookie)).status).toBe(400);
    await t.f.storage.delete(slotAuthorityKey);
    t.env.MCP_BROWSER_ONLY_SLOT_APPROVAL_ENABLED = "false";
    expect((await t.post({ action: "begin_slot" }, cookie)).status).toBe(404);
    expect((await t.post({ action: "begin_pin", fingerprint: t.e.candidate.keyFingerprint }, cookie)).status).toBe(404);
    expect(await t.f.storage.get(t.e.draftKey)).toBeUndefined();
    expect(await t.f.storage.get(t.e.enrollmentKey)).toBeUndefined();
  });

  it("uses distinct exact confirmations, records once and does not admit a host", async () => {
    const t = await setup();
    await t.f.storage.delete(slotAuthorityKey);
    const cookie = await t.signIn();
    const slot = await t.readConfirmation(await t.post({ action: "begin_slot" }, cookie));
    const approved = await t.post({ action: "approve_slot", ...slot, owner_password: ownerPassword }, cookie);
    expect(approved.status).toBe(303);
    expect((await t.get(approved.headers.get("location")!, cookie)).status).toBe(200);
    expect(await t.f.storage.get(slotAuthorityKey)).toMatchObject({ state: "approved", revision: 7 });
    expect(await t.f.storage.get(t.e.enrollmentKey)).toBeUndefined();

    const pin = await t.readConfirmation(await t.post({ action: "begin_pin", fingerprint: t.e.candidate.keyFingerprint }, cookie));
    const input = { action: "confirm_pin", ...pin, owner_password: ownerPassword };
    expect((await t.post(input, t.f.cookie)).status).toBe(404);
    const enrolled = await t.post(input, cookie);
    expect(enrolled.status).toBe(303);
    const status = await t.get(enrolled.headers.get("location")!, cookie);
    expect(status.status).toBe(200);
    expect(await status.text()).toContain("Aguardando prova da VM2");
    expect(await t.f.storage.get(t.e.enrollmentKey)).toMatchObject({
      state: "pending-possession", operationId: pin.operation_id,
      pin: { keyFingerprint: t.e.candidate.keyFingerprint },
      commitObservation: { credentialVersion: await t.f.auth.viewerCredentialVersion() },
    });
    expect((await t.post(input, cookie)).status).toBe(403);
    expect(await new EdgeAccountStore(t.f.storage).resolveActiveBrowserOnlyRegistration({
      ownerScope: "owner", userId: t.f.setting.ownerUserId,
    }, t.f.setting.registrationId)).toBeNull();
    expect([...t.f.storage.values.keys()].filter(k => k.startsWith("account:browser-only-")).sort())
      .toEqual([slotAuthorityKey, t.e.enrollmentKey].sort());
    await t.f.auth.rotateOwnerPassword(replacementPassword);
    const currentCookie = await t.signIn(replacementPassword);
    expect((await t.get(enrolled.headers.get("location")!, currentCookie)).status).toBe(404);
  });
  it("reads only the current owner's exact observed native approval without performing another decision", async () => {
    const t = await setup();
    const { ownerUserId, registrationId, runtimeId, revision: slotRevision } = t.f.setting;
    const redirectUri = "https://chatgpt.com/connector/oauth/synthetic-native-consent";
    const registration = await t.f.auth.handle(new Request(ownerOrigin + "/register", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirectUri] }),
    }));
    expect(registration?.status).toBe(201);
    const { client_id: clientId } = await registration!.json() as { client_id: string };
    const native = { version: 2, scope: "personal-public-https-v1", revision: 3, clientId, redirectUri,
      profileId: "native-fixture", sourceCommit: "a".repeat(40), archiveSha256: "b".repeat(64),
      catalogContractRevision: "c".repeat(64) };
    const ingress = { version: 1, enabled: true, slotId: "auxiliary", purpose: "browser-only",
      ownerUserId, registrationId, runtimeId, slotRevision, audience: ownerOrigin + "/connector",
      enrollmentOperationId: crypto.randomUUID(), keyVersion: 1, keyFingerprint: t.e.candidate.keyFingerprint,
      ingressSha256: "d".repeat(64), expiresAt: t.e.expiresAt };
    Object.assign(t.env, { MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY: JSON.stringify(native),
      MCP_BROWSER_ONLY_PROTECTED_INGRESS: JSON.stringify(ingress) });
    const cookie = await t.signIn();
    const pin = await t.readConfirmation(await t.post({ action: "begin_pin", fingerprint: ingress.keyFingerprint }, cookie));
    expect((await t.post({ action: "confirm_pin", ...pin, owner_password: ownerPassword }, cookie)).status).toBe(303);
    const shown = await t.readConfirmation(await t.post({ action: "begin_native" }, cookie));
    const location = (operationId: string) => connection + "?action=native&operation_id=" + operationId;
    expect((await t.get(location(shown.operation_id), cookie)).status).toBe(404);

    const approved = await t.post({ action: "confirm_native", ...shown, owner_password: ownerPassword }, cookie);
    expect(approved.status).toBe(303);
    expect(approved.headers.get("location")).toBe("/setup/vm2?action=native&operation_id=" + shown.operation_id);
    const key = "account:browser-only-native-consent:v1:auxiliary";
    const row = await t.f.storage.get<{ observedAtMs: number }>(key);
    expect(row?.observedAtMs).toEqual(expect.any(Number));
    const stored = structuredClone(t.f.storage.values);
    const receipt = await t.get(location(shown.operation_id), cookie);
    expect(receipt.status).toBe(200);
    expect(receipt.headers.get("cache-control")).toBe("no-store");
    const body = await receipt.text();
    expect(body).toContain("Nenhum navegador foi ativado");
    expect(body).toContain("observedAtMs: <code>" + row!.observedAtMs + "</code>");
    for (const privateValue of [cookie, ownerPassword, ownerUserId, registrationId, runtimeId, ingress.ingressSha256]) {
      expect(body).not.toContain(privateValue);
    }
    expect((await t.get(location(shown.operation_id))).status).toBe(404);
    expect((await t.get(location(shown.operation_id), t.f.cookie)).status).toBe(404);
    expect((await t.get(location(crypto.randomUUID()), cookie)).status).toBe(404);
    expect(t.f.storage.values).toEqual(stored);

    Object.assign(t.env, { MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY: JSON.stringify({ ...native, revision: native.revision + 1 }) });
    expect((await t.get(location(shown.operation_id), cookie)).status).toBe(404);
    Object.assign(t.env, { MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY: JSON.stringify(native),
      MCP_BROWSER_ONLY_PROTECTED_INGRESS: JSON.stringify({ ...ingress, keyFingerprint: "8".repeat(64) }) });
    expect((await t.get(location(shown.operation_id), cookie)).status).toBe(404);
    Object.assign(t.env, { MCP_BROWSER_ONLY_PROTECTED_INGRESS: JSON.stringify(ingress) });
    await t.f.storage.put(key, { ...row, observedAtMs: null });
    expect((await t.get(location(shown.operation_id), cookie)).status).toBe(404);
    await t.f.storage.put(key, row);
    const revoked = await t.readConfirmation(await t.post({ action: "begin_native_revoke" }, cookie));
    const revocation = await t.post({ action: "confirm_native_revoke", ...revoked, owner_password: ownerPassword }, cookie);
    expect(revocation.status).toBe(200);
    expect(await revocation.text()).not.toContain("observedAtMs");
    expect((await t.get(location(shown.operation_id), cookie)).status).toBe(404);
    expect((await t.get(location(revoked.operation_id), cookie)).status).toBe(404);
  });
  it("uses the protected ingress enrollment and requires an independent sites decision without starting a connector", async () => {
    const t = await setup();
    const { ownerUserId, registrationId, runtimeId, revision: slotRevision } = t.f.setting;
    const enrollmentOperationId = "be6effed-d66c-43be-a007-655dadedb83b";
    const ingress = {
      version: 1, enabled: true, slotId: "auxiliary", purpose: "browser-only",
      ownerUserId, registrationId, runtimeId, slotRevision, audience: ownerOrigin + "/connector",
      enrollmentOperationId, keyVersion: 1, keyFingerprint: t.e.candidate.keyFingerprint,
      ingressSha256: "9".repeat(64), expiresAt: t.e.expiresAt,
    };
    const setIngress = (value: typeof ingress) => Object.assign(t.env, {
      MCP_BROWSER_ONLY_PROTECTED_INGRESS: JSON.stringify(value),
    });
    setIngress(ingress);
    const cookie = await t.signIn();
    const siteKey = "account:browser-only-site-authority:v1:auxiliary";
    const redirectUri = "https://chatgpt.com/connector/oauth/synthetic-vm2";
    const registration = await t.f.auth.handle(new Request(ownerOrigin + "/register", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirectUri] }),
    }));
    expect(registration?.status).toBe(201);
    const { client_id: clientId } = await registration!.json() as { client_id: string };
    const ceiling = { version: 1, revision: 1, clientId, redirectUri,
      sites: [{ siteId: "fixture-site", origin: "https://allowed.invalid" }] };
    const configure = (value: typeof ceiling) => Object.assign(t.env, {
      MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY: JSON.stringify(value),
    });
    expect((await t.post({ action: "begin_sites" }, cookie)).status).toBe(404);
    configure(ceiling);
    expect((await t.post({ action: "begin_sites" }, cookie)).status).toBe(404);
    const beginPin = () => t.post({ action: "begin_pin", fingerprint: t.e.candidate.keyFingerprint }, cookie);
    setIngress({ ...ingress, keyFingerprint: "8".repeat(64) });
    expect((await beginPin()).status).toBe(404);
    expect(await t.f.storage.get(t.e.draftKey)).toBeUndefined();
    setIngress(ingress);
    const pin = await t.readConfirmation(await beginPin());
    expect(pin.operation_id).toBe(enrollmentOperationId);
    const confirmPin = (operation_id = pin.operation_id) =>
      t.post({ action: "confirm_pin", ...pin, operation_id, owner_password: ownerPassword }, cookie);
    expect((await confirmPin("53b8c6ce-2f0c-4acf-b47b-b38563238f64")).status).toBe(403);
    setIngress({ ...ingress, ingressSha256: "7".repeat(64) });
    expect((await confirmPin()).status).toBe(403);
    expect(await t.f.storage.get(t.e.enrollmentKey)).toBeUndefined();
    setIngress(ingress);
    const confirmedPin = await confirmPin();
    expect(confirmedPin.status).toBe(303);
    const pinStatus = await t.get(confirmedPin.headers.get("location")!, cookie);
    expect(pinStatus.status).toBe(200);
    expect(await pinStatus.text()).toContain("Aguardando prova da VM2");
    expect((await confirmPin()).status).toBe(403);
    expect(await t.f.storage.get(siteKey)).toBeUndefined();
    configure({ ...ceiling, clientId: "mcp-" + crypto.randomUUID() });
    expect((await t.post({ action: "begin_sites" }, cookie)).status).toBe(404);
    configure({ ...ceiling, redirectUri: "https://chatgpt.com/connector/oauth/not-registered" });
    expect((await t.post({ action: "begin_sites" }, cookie)).status).toBe(404);
    configure(ceiling);
    expect((await t.post({ action: "begin_sites", origin: "https://disallowed.invalid" }, cookie)).status).toBe(400);
    const reviewed = await t.post({ action: "begin_sites" }, cookie);
    expect(await reviewed.clone().text()).toContain("https://allowed.invalid");
    const stale = await t.readConfirmation(reviewed);
    configure({ ...ceiling, revision: 2 });
    const confirm = (fields: { operation_id: string; confirmation_digest: string }, session = cookie, password = ownerPassword) =>
      t.post({ action: "confirm_sites", ...fields, owner_password: password }, session);
    expect((await confirm(stale)).status).toBe(403);

    const fresh = await t.readConfirmation(await t.post({ action: "begin_sites" }, cookie));
    const result = await confirm(fresh);
    expect(result.status).toBe(303);
    expect((await t.get(result.headers.get("location")!, cookie)).status).toBe(200);
    expect(await t.f.storage.get(siteKey)).toMatchObject({ version: 2, state: "approved", clientId,
      configRevision: 2, siteIds: ["fixture-site"] });
    const approvedPolicy = readBrowserOnlyEnrollmentRoutePolicy(t.env);
    if (!approvedPolicy?.siteCeiling) throw new Error("fixture site ceiling missing");
    const target = { policy: approvedPolicy.policy, fingerprint: t.e.candidate.keyFingerprint, ceiling: approvedPolicy.siteCeiling };
    expect(await readCurrentBrowserOnlySiteConsent(t.f.storage, target, "fixture-site"))
      .toMatchObject({ clientId, origin: "https://allowed.invalid" });
    const legacyConsent = await readCurrentBrowserOnlySiteConsent(t.f.storage, target, "fixture-site");
    expect(legacyConsent).not.toHaveProperty("mcpRead");
    expect(legacyConsent).not.toHaveProperty("mcpClose");
    expect(await readCurrentBrowserOnlySiteConsent(t.f.storage, target, "not-allowed")).toBeNull();
    expect((await confirm(fresh)).status).toBe(403);

    const proposedReadSite = { ...ceiling.sites[0]!, mcpRead: true, mcpClose: true };
    // Even if config reuses the revision, its new access must be re-confirmed
    // by the owner and acknowledged; the old site grant never gains access.
    configure({ ...ceiling, revision: 2, sites: [proposedReadSite] });
    const changed = readBrowserOnlyEnrollmentRoutePolicy(t.env);
    if (!changed?.siteCeiling) throw new Error("fixture MCP read ceiling missing");
    const readTarget = { ...target, ceiling: changed.siteCeiling };
    expect(await readCurrentBrowserOnlySiteConsent(t.f.storage, readTarget, "fixture-site")).toBeNull();
    const readReviewed = await t.post({ action: "begin_sites" }, cookie);
    const reviewedText = await readReviewed.clone().text();
    expect(reviewedText).toContain("enviar uma imagem da aba ao chat");
    expect(reviewedText).toContain("fechar a própria aba da VM2 pelo chat");
    const next = await t.readConfirmation(readReviewed);
    const readConfirmed = await confirm(next);
    expect(readConfirmed.status).toBe(303);
    expect((await t.get(readConfirmed.headers.get("location")!, cookie)).status).toBe(200);
    expect(await readCurrentBrowserOnlySiteConsent(t.f.storage, readTarget, "fixture-site"))
      .toMatchObject({ clientId, origin: "https://allowed.invalid", mcpRead: true, mcpClose: true });
    const revoke = await t.readConfirmation(await t.post({ action: "begin_sites_revoke" }, cookie));
    expect((await t.post({ action: "confirm_sites_revoke", ...revoke, owner_password: ownerPassword }, cookie)).status).toBe(303);
    expect(await t.f.storage.get(siteKey)).toMatchObject({ version: 2, state: "revoked", siteIds: [] });
    expect(await readCurrentBrowserOnlySiteConsent(t.f.storage, readTarget, "fixture-site")).toBeNull();
    expect((await confirm(fresh)).status).toBe(403);
    const beforeRotation = await t.readConfirmation(await t.post({ action: "begin_sites" }, cookie));
    await t.f.auth.rotateOwnerPassword(replacementPassword);
    expect((await confirm(beforeRotation)).status).toBe(404);
    expect((await confirm(beforeRotation, await t.signIn(replacementPassword), replacementPassword)).status).toBe(403);
    expect(await new EdgeAccountStore(t.f.storage).resolveActiveBrowserOnlyRegistration({
      ownerScope: "owner", userId: t.f.setting.ownerUserId,
    }, t.f.setting.registrationId)).toBeNull();
  });

  it("does not grant the browser-only epoch to a pre-rotation OAuth code redeemed later", async () => {
    const t = await setup();
    const redirectUri = "https://chatgpt.com/connector/oauth/synthetic-vm2";
    const resource = ownerOrigin + "/mcp";
    const register = await t.f.auth.handle(new Request(ownerOrigin + "/register", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirectUri] }),
    }));
    expect(register?.status).toBe(201);
    const { client_id: clientId } = await register!.json() as { client_id: string };
    const post = (path: string, values: Record<string, string>) => t.f.auth.handle(new Request(ownerOrigin + path, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(values),
    }));
    const codeFor = async (password: string) => {
      const verifier = crypto.randomUUID() + crypto.randomUUID();
      const challenge = Buffer.from(await crypto.subtle.digest("SHA-256",
        new TextEncoder().encode(verifier))).toString("base64url");
      const issued = await post("/authorize", { response_type: "code", resource, client_id: clientId,
        redirect_uri: redirectUri, code_challenge_method: "S256", code_challenge: challenge, owner_password: password });
      expect(issued?.status).toBe(302);
      const code = new URL(issued!.headers.get("location")!).searchParams.get("code");
      if (!code) throw new Error("fixture authorization code missing");
      return { code, verifier };
    };
    const redeem = async ({ code, verifier }: Awaited<ReturnType<typeof codeFor>>) => {
      const response = await post("/token", { grant_type: "authorization_code", resource, client_id: clientId,
        redirect_uri: redirectUri, code, code_verifier: verifier });
      expect(response?.status).toBe(200);
      return (await response!.json() as { access_token: string }).access_token;
    };
    const old = await codeFor(ownerPassword);
    await t.f.auth.rotateOwnerPassword(replacementPassword);
    const ownerUserId = t.f.setting.ownerUserId;
    const credentialVersion = await readPinnedOwnerCredentialVersion(t.f.storage, ownerUserId);
    if (!credentialVersion) throw new Error("fixture epoch missing");
    const expected = { ownerUserId, credentialVersion, clientId, redirectUri, notBeforeMs: Date.now() - 10_000 };
    const authenticate = (bearer: string, required = expected) => t.f.auth.authenticatePinnedBrowserOnlyClient(
      new Request(resource, { headers: { authorization: "Bearer " + bearer } }), t.f.storage, required);
    expect(await authenticate(await redeem(old))).toBeNull();
    const fresh = await redeem(await codeFor(replacementPassword));
    expect(await authenticate(fresh)).toMatchObject({ ownerUserId, clientId, subject: "user:" + ownerUserId });
    expect(await authenticate(fresh, { ...expected, clientId: "mcp-" + crypto.randomUUID() })).toBeNull();
    expect(await authenticate(fresh, { ...expected, notBeforeMs: Date.now() + 10_000 })).toBeNull();
    expect((await post("/revoke", { token: fresh })).status).toBe(200);
    expect(await authenticate(fresh)).toBeNull();
  });
});

describe("initial auxiliary enrollment, pending possession and no admission", () => {
  it("pairs an exact grant and public pin only after fresh confirmation of the correct existing owner", async () => {
    const f = await durableApprovalFixture();
    const e = initialEnrollmentFixture(f);
    expect(e.readPolicy?.(f.env)).toBeNull();
    expect(e.readPolicy?.({ ...e.config, MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT: "9999" })).toBeNull();
    expect(await e.begin(null)).toBeNull();
    expect(await e.begin(e.policy, ownerPost(f.cookie, "https://elsewhere.example"))).toBeNull();

    const candidate = e.candidate.publicKeySpkiDer.slice();
    const shown = await e.begin(e.policy, ownerPost(f.cookie), e.candidate.keyFingerprint, candidate);
    if (!shown) throw new Error("expected server-bound initial intent");
    candidate.fill(0);
    expect(shown.scope).toMatchObject({ ownerUserId: f.setting.ownerUserId, registrationId: f.setting.registrationId,
      runtimeId: f.setting.runtimeId, slotRevision: 7, keyVersion: 1, purpose: "browser-only",
      keyFingerprint: e.candidate.keyFingerprint, expiresAt: e.expiresAt });
    expect(await f.storage.get(e.enrollmentKey)).toBeUndefined();
    expect(await e.commit({ ...shown, confirmationDigest: "0".repeat(64) })).toBe("denied");
    expect(await e.commit(shown, e.policy, ownerPost(f.cookie), "incorrect fixture password")).toBe("denied");
    expect(await f.storage.get(e.enrollmentKey)).toBeUndefined();
    expect(await e.commit(shown)).toBe("recorded");
    expect(await f.storage.get(e.enrollmentKey)).toMatchObject({
      version: 2, state: "pending-possession", operationId: shown.operationId,
      binding: { ownerUserId: f.setting.ownerUserId, slotId: "auxiliary", slotRevision: 7,
        registrationId: f.setting.registrationId, runtimeId: f.setting.runtimeId,
        audience: ownerOrigin + "/connector", purpose: "browser-only" },
      grant: { routeClass: "browser-only", expiresAt: e.expiresAt },
      pin: { keyVersion: 1, keyFingerprint: e.candidate.keyFingerprint, publicKeySpkiDer: e.candidate.publicKeySpkiDer },
    });
    expect(await f.storage.get(e.draftKey)).toMatchObject({ state: "consumed" });
    expect(await f.storage.get(approvalKey)).toMatchObject({ consumedAtMs: expect.any(Number) });
    expect(await e.commit(shown)).toBe("denied");
    expect(await new EdgeAccountStore(f.storage).resolveActiveBrowserOnlyRegistration({
      ownerScope: "owner", userId: f.setting.ownerUserId,
    }, f.setting.registrationId)).toBeNull();
    expect((await f.dashboard.handle(ownerPost(f.cookie, ownerOrigin, "same-origin",
      url + "/browser-enrollment"))).status).toBe(404);
  });

  it("never overwrites bytes under an occupied, revoked, or malformed registration or slot", async () => {
    const f = await durableApprovalFixture();
    const e = initialEnrollmentFixture(f);
    const wrongSpki = e.candidate.publicKeySpkiDer.slice();
    wrongSpki[5] = (wrongSpki[5] ?? 0) ^ 1;
    expect(await e.begin(e.policy, ownerPost(f.cookie), e.candidate.keyFingerprint, wrongSpki)).toBeNull();
    expect(await e.begin(e.policy, ownerPost(f.cookie), "0".repeat(64))).toBeNull();
    for (const key of [
      "account:browser-only-registration:v1:" + f.setting.registrationId,
      "account:browser-only-pin:v1:" + f.setting.registrationId,
      e.enrollmentKey,
    ]) {
      await f.storage.put(key, null);
      expect(await e.begin()).toBeNull();
      expect(await f.storage.get(key)).toBeNull();
      await f.storage.delete(key);
    }
    await f.storage.put(slotAuthorityKey, { ...f.slotAuthority, state: "revoked", revision: 8 });
    expect(await e.begin()).toBeNull();
    expect(await f.storage.get(e.enrollmentKey)).toBeUndefined();
  });

  it("rechecks the current slot revision and raw absence after receipt persistence, and allows one concurrent winner", async () => {
    const revoked = await durableApprovalFixture();
    const r = initialEnrollmentFixture(revoked);
    const first = await r.begin();
    if (!first) throw new Error("expected bound enrollment draft");
    const final = revoked.storage.transactionsStarted + 3;
    revoked.storage.beforeTransaction = sequence => {
      if (sequence === final) return revoked.storage.put(slotAuthorityKey, { ...revoked.slotAuthority, revision: 8, state: "revoked" });
    };
    expect(await r.commit(first)).toBe("denied");
    expect(await revoked.storage.get(r.enrollmentKey)).toBeUndefined();
    expect(await revoked.storage.get(approvalKey)).toMatchObject({ configurationRevision: 7 });

    const f = await durableApprovalFixture();
    const e = initialEnrollmentFixture(f);
    const shown = await e.begin();
    if (!shown) throw new Error("expected bound enrollment draft");
    const [one, two] = await Promise.all([e.commit(shown), e.commit(shown)]);
    expect([one, two].sort()).toEqual(["denied", "recorded"]);
    expect(await f.storage.get(e.enrollmentKey)).toMatchObject({ state: "pending-possession" });
  });

  it("disallows reusing a receipt observed too late or minted outside the same invocation", async () => {
    jest.useFakeTimers({ now: new Date("2030-01-01T00:00:00.000Z") });
    try {
      const f = await durableApprovalFixture();
      const e = initialEnrollmentFixture(f);
      const shown = await e.begin();
      if (!shown) throw new Error("expected bound enrollment draft");
      f.storage.beforeReceiptCommit = () => jest.setSystemTime(shown.expiresAtMs);
      expect(await e.commit(shown)).toBe("denied");
      expect(await f.storage.get(approvalKey)).toMatchObject({ configurationRevision: 7 });
      expect(await f.storage.get(e.enrollmentKey)).toBeUndefined();
      expect(await e.commit(shown)).toBe("denied");
    } finally { jest.useRealTimers(); }
  });

  it("keeps a lost final acknowledgement unconfirmed and does not replay or activate the pair", async () => {
    const f = await durableApprovalFixture();
    const e = initialEnrollmentFixture(f);
    const shown = await e.begin();
    if (!shown) throw new Error("expected bound enrollment draft");
    const transact = f.storage.transaction.bind(f.storage);
    jest.spyOn(f.storage, "transaction").mockImplementation(async action => {
      const result = await transact(action);
      if (await f.storage.get(e.enrollmentKey)) throw new Error("fixture lost final acknowledgement");
      return result;
    });
    expect(await e.commit(shown)).toBe("unconfirmed");
    expect(await f.storage.get(e.enrollmentKey)).toMatchObject({ state: "pending-possession" });
    expect(await e.commit(shown)).toBe("denied");
    await expect(new EdgeAccountStore(f.storage).resolveActiveBrowserOnlyPin({
      ownerScope: "owner", userId: f.setting.ownerUserId,
    }, f.setting.registrationId)).resolves.toBeNull();
  });
});


type InitialProofChallenge = {
  attemptId: string; registrationId: string; runtimeId: string; browserEpoch: string;
  connectionGeneration: number; slotRevision: number; keyVersion: number; expiresAtMs: number;
};
type InitialProofPreparationAPI = {
  readBrowserOnlyInitialEnrollmentDisposition?: (request: Request, policy: unknown, op: string) => Promise<unknown>;
  issueBrowserOnlyInitialProofChallenge?: (request: Request, policy: unknown, op: string) => Promise<InitialProofChallenge | null>;
};

function initialProofFixture(f: Awaited<ReturnType<typeof durableApprovalFixture>>, e = initialEnrollmentFixture(f)) {
  const actions = f.dashboard as unknown as InitialProofPreparationAPI;
  const view = () => new Request(url, { headers: { cookie: f.cookie, "sec-fetch-site": "same-origin" } });
  return {
    ...e, challengeKey: "account:browser-only-initial-challenge:v2:" + f.setting.registrationId,
    readback: (operation: string, request = view()) =>
      actions.readBrowserOnlyInitialEnrollmentDisposition?.(request, f.policy, operation) ?? Promise.resolve(null),
    issue: (operation: string, policy = e.policy, request = ownerPost(f.cookie)) =>
      actions.issueBrowserOnlyInitialProofChallenge?.(request, policy, operation) ?? Promise.resolve(null),
  };
}

describe("witnessed initial enrollment and the v2 preflight challenge", () => {
  it("observes the original commit, reads back without mutation, and serializes one initial challenge", async () => {
    jest.useFakeTimers({ now: new Date("2032-01-01T00:00:00.000Z") });
    try {
      const f = await durableApprovalFixture();
      const p = initialProofFixture(f);
      const shown = await p.begin();
      if (!shown) throw new Error("expected live enrollment draft");
      expect(await p.commit(shown)).toBe("recorded");
      expect(await f.storage.get(p.enrollmentKey)).toMatchObject({
        state: "pending-possession", commitObservation: { observedAtMs: expect.any(Number) },
      });
      const beforeReadback = structuredClone(f.storage.values);
      expect(await p.readback(shown.operationId)).toEqual({ outcome: "observed", slotRevision: 7 });
      expect(f.storage.values).toEqual(beforeReadback);
      expect(await p.readback(shown.operationId, new Request(url))).toBeNull();
      expect(await p.issue(shown.operationId, p.policy, ownerPost(f.cookie, "https://other.example"))).toBeNull();
      expect(await p.issue(crypto.randomUUID())).toBeNull();
      const results = await Promise.all([p.issue(shown.operationId), p.issue(shown.operationId)]);
      expect(results.filter(Boolean)).toHaveLength(1);
      const first = results.find(value => value !== null)!;
      expect(first).toMatchObject({
        attemptId: expect.stringMatching(/^bca_[0-9a-f-]{36}$/u),
        registrationId: f.setting.registrationId, runtimeId: f.setting.runtimeId,
        connectionGeneration: 1, slotRevision: 7, keyVersion: 1, expiresAtMs: Date.now() + 60_000,
      });
      expect(await f.storage.get(p.challengeKey)).toMatchObject({ state: "pending-proof", attemptId: first.attemptId });
      expect(await p.issue(shown.operationId)).toBeNull();
      jest.setSystemTime(first.expiresAtMs);
      const second = await p.issue(shown.operationId);
      expect(second).toMatchObject({ connectionGeneration: 2, slotRevision: 7 });
      expect(second!.attemptId).not.toBe(first.attemptId);
      expect(second!.browserEpoch).not.toBe(first.browserEpoch);
      expect(await new EdgeAccountStore(f.storage).resolveActiveBrowserOnlyRegistration({
        ownerScope: "owner", userId: f.setting.ownerUserId,
      }, f.setting.registrationId)).toBeNull();
    } finally { jest.useRealTimers(); }
  });

  it("reports a lost enrollment ACK without retroactively witnessing or issuing from the raw row", async () => {
    const f = await durableApprovalFixture();
    const p = initialProofFixture(f);
    const shown = await p.begin();
    if (!shown) throw new Error("expected live enrollment draft");
    const transact = f.storage.transaction.bind(f.storage);
    const spy = jest.spyOn(f.storage, "transaction").mockImplementation(async action => {
      const result = await transact(action);
      if (await f.storage.get(p.enrollmentKey)) throw new Error("fixture lost original enrollment ACK");
      return result;
    });
    expect(await p.commit(shown)).toBe("unconfirmed");
    spy.mockRestore();
    const observed = await f.storage.get(p.enrollmentKey);
    expect(observed).toMatchObject({ state: "pending-possession" });
    expect(observed).not.toHaveProperty("commitObservation");
    expect(await p.readback(shown.operationId)).toEqual({ outcome: "unconfirmed", slotRevision: 7 });
    expect(await p.issue(shown.operationId)).toBeNull();
    expect(await f.storage.get(p.enrollmentKey)).toEqual(observed);
    expect(await f.storage.get(p.challengeKey)).toBeUndefined();
  });

  it("fences issuance on a changed slot and exposes no old pin or grant through readback", async () => {
    const f = await durableApprovalFixture();
    const p = initialProofFixture(f);
    const shown = await p.begin();
    if (!shown) throw new Error("expected live enrollment draft");
    expect(await p.commit(shown)).toBe("recorded");
    const next = f.storage.transactionsStarted + 1;
    f.storage.beforeTransaction = sequence => {
      if (sequence === next) return f.storage.put(slotAuthorityKey, { ...f.slotAuthority, revision: 8, state: "revoked" });
    };
    expect(await p.issue(shown.operationId)).toBeNull();
    expect(await p.readback(shown.operationId)).toEqual({ outcome: "stale", slotRevision: 7 });
    expect(await f.storage.get(p.challengeKey)).toBeUndefined();
  });


  it("separates attempt ID and fresh nonce, and checks stored authority before importing SPKI", async () => {
    const f = await durableApprovalFixture();
    const p = initialProofFixture(f);
    const shown = await p.begin();
    if (!shown) throw new Error("expected live enrollment draft");
    expect(await p.commit(shown)).toBe("recorded");
    const challenge = await p.issue(shown.operationId);
    if (!challenge) throw new Error("expected unconsumed challenge");
    expect(challenge).toMatchObject({ nonce: expect.stringMatching(/^bcn_[0-9a-f-]{36}$/u) });
    const domain = await import("../src/control-plane/browser-only-pending-enrollment.js") as unknown as {
      readCurrentBrowserOnlyInitialProofContext?: (storage: ReceiptMemoryStorage, policy: unknown, attemptId: string) =>
        Promise<{ challenge: Record<string, unknown> } | null>;
    };
    const read = () => domain.readCurrentBrowserOnlyInitialProofContext?.(f.storage, p.policy, challenge.attemptId)
      ?? Promise.resolve(null);
    expect((await read())?.challenge).toEqual(challenge);
    await f.storage.put(p.challengeKey, { ...challenge, nonce: challenge.attemptId });
    expect(await read()).toBeNull();
    await f.storage.put(p.challengeKey, challenge);
    const imports = jest.spyOn(crypto.subtle, "importKey");
    try {
      await f.storage.put(ownerPinKey, "other-owner");
      expect(await read()).toBeNull();
      expect(await p.issue(shown.operationId)).toBeNull();
      expect(imports).not.toHaveBeenCalled();
    } finally { imports.mockRestore(); }
  });


  it("proposes only an inert reservation at the shortest authorized deadline, without changing the pending row", async () => {
    const start = Date.parse("2032-01-01T00:00:00.000Z");
    jest.useFakeTimers({ now: start });
    try {
      const f = await durableApprovalFixture();
      const p = initialProofFixture(f);
      const cap = start + 20_000;
      const policy = p.readPolicy?.({ ...p.config, MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT: new Date(cap).toISOString() });
      const shown = await p.begin(policy);
      if (!shown) throw new Error("expected live enrollment draft");
      expect(await p.commit(shown, policy)).toBe("recorded");
      const challenge = await p.issue(shown.operationId, policy);
      if (!challenge) throw new Error("expected pending challenge");
      const domain = await import("../src/control-plane/browser-only-pending-enrollment.js");
      const current = await domain.readCurrentBrowserOnlyInitialProofContext(f.storage, policy as never, challenge.attemptId);
      if (!current) throw new Error("expected matched context");
      const plan = (domain as typeof domain & {
        planBrowserOnlyUnattachedReservation?: (context: typeof current, signedDeadline: number, floor: number, now: number) => unknown;
      }).planBrowserOnlyUnattachedReservation;
      expect(plan?.(current, start + 10_000, start + 100, start + 200)).toMatchObject({
        state: "reserved-unattached", attemptId: challenge.attemptId, reservationId: expect.stringMatching(/^blr_[0-9a-f-]{36}$/u),
        slotRevision: 7, consumedAtMs: start + 200, signedDeadlineMs: start + 10_000, reservedUntilMs: start + 10_000,
      });
      expect(plan?.(current, start + 40_000, start + 100, start + 200)).toMatchObject({ reservedUntilMs: cap });
      expect(plan?.(current, start + 10_000, start + 500, start + 499)).toBeNull();
      expect(plan?.(current, start + 10_000, start + 100, start + 10_000)).toBeNull();
      const bindingDomain = domain as typeof domain & {
        planBrowserOnlyInactiveBinding?: (current: unknown, expected: import("../src/control-plane/browser-only-pending-enrollment.js").BrowserOnlyInitialProofReservation,
          takenAtMs: number, now: number) => unknown;
      };
      const reservation = domain.planBrowserOnlyUnattachedReservation(current, start + 10_000, start + 100, start + 200);
      if (!reservation) throw new Error("expected matched reservation");
      const bind = bindingDomain.planBrowserOnlyInactiveBinding;
      const fresh = start + 300;
      expect(bind?.(structuredClone(reservation), reservation, fresh, fresh + 1)).toEqual({
        ...reservation, state: "bound-inactive", boundAtMs: fresh + 1,
      });
      for (const unusable of [undefined, { ...reservation, state: "bound-inactive" },
        { ...reservation, browserEpoch: crypto.randomUUID() }, { ...reservation, slotRevision: reservation.slotRevision + 1 },
        { ...reservation, connectionGeneration: reservation.connectionGeneration + 1 }, { ...reservation, extra: true }]) {
        expect(bind?.(unusable, reservation, fresh, fresh + 1)).toBeNull();
      }
      expect(bind?.(reservation, reservation, fresh, fresh - 1)).toBeNull();
      expect(bind?.(reservation, reservation, fresh, reservation.reservedUntilMs)).toBeNull();
      expect(reservation.state).toBe("reserved-unattached");
      expect(await f.storage.get(p.challengeKey)).toEqual(challenge);
    } finally { jest.useRealTimers(); }
  });

  it("bounds attempted authenticated issuance before loading an enrollment and never exposes an anonymous nonce", async () => {
    const start = Date.parse("2032-01-01T00:00:00.000Z");
    jest.useFakeTimers({ now: start });
    try {
      const f = await durableApprovalFixture();
      const p = initialProofFixture(f);
      const policy = p.readPolicy?.({ ...p.config, MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT:
        new Date(start + 120_000).toISOString() });
      if (!policy) throw new Error("expected trusted fixture policy");
      const { issueBrowserOnlyChallengeFromRequest } = await import("../src/control-plane/browser-only-challenge-request.js");
      const { browserOnlyAuthenticatedProofChallengeKey, browserOnlyChallengeRequestLedgerKey } =
        await import("../src/control-plane/browser-only-pending-enrollment.js");
      const registrationId = policy.slot.registrationId;
      const transact = jest.spyOn(f.storage, "transaction");
      try {
        await expect(issueBrowserOnlyChallengeFromRequest(f.storage, policy, "not a compact JWS"))
          .resolves.toEqual({ kind: "denied" });
        expect(transact).toHaveBeenCalledTimes(0);
        const compactShapeOnly = "eA.eA." + "a".repeat(86);
        for (let attempt = 0; attempt < 5; attempt += 1) {
          await expect(issueBrowserOnlyChallengeFromRequest(f.storage, policy, compactShapeOnly))
            .resolves.toEqual({ kind: "denied" });
        }
        expect(transact).toHaveBeenCalledTimes(10); // budget and lookup, no cryptography or challenge CAS
        await expect(issueBrowserOnlyChallengeFromRequest(f.storage, policy, compactShapeOnly))
          .resolves.toEqual({ kind: "denied" });
        expect(transact).toHaveBeenCalledTimes(11); // budget alone
        expect(await f.storage.get(browserOnlyAuthenticatedProofChallengeKey(registrationId))).toBeUndefined();
        expect(await f.storage.get(browserOnlyChallengeRequestLedgerKey(registrationId))).toBeUndefined();
      } finally { transact.mockRestore(); }
    } finally { jest.useRealTimers(); }
  });

  it("reuses only the generation of a strictly valid expired challenge when reconnecting", async () => {
    const start = Date.parse("2032-01-01T00:00:00.000Z");
    jest.useFakeTimers({ now: start });
    try {
      const f = await durableApprovalFixture();
      const p = initialProofFixture(f);
      const cap = start + 120_000;
      const policy = p.readPolicy?.({ ...p.config, MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT: new Date(cap).toISOString() });
      const shown = await p.begin(policy);
      if (!shown) throw new Error("expected live enrollment draft");
      expect(await p.commit(shown, policy)).toBe("recorded");
      const challenge = await p.issue(shown.operationId, policy);
      if (!challenge) throw new Error("expected pending challenge");
      const domain = await import("../src/control-plane/browser-only-pending-enrollment.js");
      const current = await domain.readCurrentBrowserOnlyInitialProofContext(f.storage, policy as never, challenge.attemptId);
      if (!current) throw new Error("expected current owner/pin context");
      const reserved = domain.planBrowserOnlyUnattachedReservation(current, start + 10_000, start, start + 100);
      if (!reserved) throw new Error("expected reserved proof");
      const bound = domain.planBrowserOnlyInactiveBinding(reserved, reserved, start + 200, start + 300);
      if (!bound) throw new Error("expected bound proof");
      const planner = (domain as typeof domain & {
        planBrowserOnlyAuthenticatedProofChallenge?: typeof domain.planBrowserOnlyInitialProofChallenge;
      }).planBrowserOnlyAuthenticatedProofChallenge;
      const expired = challenge.expiresAtMs;
      for (const previous of [challenge, reserved, bound]) {
        const newChallenge = planner?.(current.enrollment, previous, expired, cap);
        expect(newChallenge).toMatchObject({ state: "pending-proof", slotRevision: current.challenge.slotRevision,
          connectionGeneration: 2, issuedAtMs: expired, expiresAtMs: cap });
        expect(newChallenge?.attemptId).not.toBe(challenge.attemptId);
        expect(newChallenge?.nonce).not.toBe(challenge.nonce);
        expect(newChallenge?.browserEpoch).not.toBe(challenge.browserEpoch);
        expect(planner?.(current.enrollment, previous, expired - 1, cap)).toBeNull();
      }
      for (const corrupted of [{ ...bound, keyVersion: 2 }, { ...bound, reservationId: "invalid" },
        { ...bound, boundAtMs: expired }, { ...bound, reservedUntilMs: expired }, { ...bound, extra: true }]) {
        expect(planner?.(current.enrollment, corrupted, expired, cap)).toBeNull();
      }
      expect(domain.planBrowserOnlyInitialProofChallenge(current.enrollment, bound, expired, cap)).toBeNull();
    } finally { jest.useRealTimers(); }
  });

  it("caps the challenge at the explicit enrollment expiry, and never returns an ambiguously committed nonce", async () => {
    const start = Date.parse("2032-01-01T00:00:00.000Z");
    jest.useFakeTimers({ now: start });
    try {
      const f = await durableApprovalFixture();
      const p = initialProofFixture(f);
      const cap = start + 12_000;
      const policy = p.readPolicy?.({ ...p.config, MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT: new Date(cap).toISOString() });
      const shown = await p.begin(policy);
      if (!shown) throw new Error("expected short enrollment draft");
      expect(await p.commit(shown, policy)).toBe("recorded");
      const transact = f.storage.transaction.bind(f.storage);
      const spy = jest.spyOn(f.storage, "transaction").mockImplementation(async action => {
        const result = await transact(action);
        if (await f.storage.get(p.challengeKey)) throw new Error("fixture lost issuance ACK");
        return result;
      });
      expect(await p.issue(shown.operationId, policy)).toBeNull();
      spy.mockRestore();
      expect(await f.storage.get(p.challengeKey)).toMatchObject({ expiresAtMs: cap, state: "pending-proof" });
      expect(await p.issue(shown.operationId, policy)).toBeNull();
      jest.setSystemTime(cap);
      expect(await p.issue(shown.operationId, policy)).toBeNull();
    } finally { jest.useRealTimers(); }
  });
});

describe("internal browser-only owner step-up, without a live route", () => {
  it("shows the exact purpose and public pin scope, and checks the current password without writing a grant", async () => {
    const { dashboard, login, passwordChecks, values } = fixture();
    const cookie = cookies(await login());
    const intent = await browserConsentIntent();
    const stateBefore = [...values.entries()];
    const display = await dashboard.describeBrowserOnlyConsent(ownerView(cookie), ownerOrigin, intent);
    if (!display) throw new Error("Expected scope shown in the actual dashboard session");
    const { publicKeySpkiDer: _notShown, version: _schemaVersion, ...scope } = intent.proposal.next;
    expect(display).toEqual({
      scope: { ...scope, operationId: intent.operationId, expectedKeyVersion: intent.proposal.expectedKeyVersion },
      confirmationDigest: expect.stringMatching(/^[a-f0-9]{64}$/u), expiresAtMs: intent.expiresAtMs,
    });
    expect(JSON.stringify(display)).not.toContain(cookie);
    expect(passwordChecks()).toBe(1);
    await expect(dashboard.confirmBrowserOnlyConsent(ownerPost(cookie), ownerOrigin, intent,
      display.confirmationDigest, "incorrect")).resolves.toBe(false);
    await expect(dashboard.confirmBrowserOnlyConsent(ownerPost(cookie), ownerOrigin, intent,
      display.confirmationDigest, "correct-owner-password")).resolves.toBe(true);
    expect(passwordChecks()).toBe(3);
    expect([...values.entries()]).toEqual(stateBefore);
    expect((await dashboard.handle(ownerPost(cookie, ownerOrigin, "same-origin", url + "/browser-only"))).status).toBe(404);
  });

  it("does not step up from a cross-origin or ambiguous POST, wrong host, different session, bearer or missing cookie", async () => {
    const { dashboard, login, passwordChecks } = fixture();
    const cookie = cookies(await login());
    const secondCookie = cookies(await login());
    const intent = await browserConsentIntent();
    const display = await dashboard.describeBrowserOnlyConsent(ownerView(cookie), ownerOrigin, intent);
    if (!display) throw new Error("Expected consent display");
    const denied = [
      ownerPost(cookie, "https://other.example"), ownerPost(cookie, "null"), ownerPost(cookie, ownerOrigin, "same-site"),
      ownerPost(cookie, ownerOrigin, "cross-site"), ownerPost(cookie, ownerOrigin, "same-origin", "https://other.example/admin/devices"),
      ownerPost(secondCookie), ownerPost(""),
      new Request(url, { method: "POST", headers: { authorization: "Bearer fixture", origin: ownerOrigin, "sec-fetch-site": "same-origin" } }),
    ];
    for (const request of denied) {
      await expect(dashboard.confirmBrowserOnlyConsent(request, ownerOrigin, intent,
        display.confirmationDigest, "correct-owner-password")).resolves.toBe(false);
    }
    expect(passwordChecks()).toBe(2);
  });

  it("rejects a changed binding, deadline or key version before checking the password", async () => {
    const { dashboard, login, passwordChecks } = fixture();
    const cookie = cookies(await login());
    const intent = await browserConsentIntent();
    const display = await dashboard.describeBrowserOnlyConsent(ownerView(cookie), ownerOrigin, intent);
    if (!display) throw new Error("Expected consent display");
    const next = intent.proposal.next;
    for (const other of [
      { ...intent, operationId: "10000000-2000-4000-8000-100000000099" },
      { ...intent, expiresAtMs: intent.expiresAtMs + 1000 },
      { ...intent, proposal: { ...intent.proposal, next: { ...next, auxiliaryInventoryId: "inventory:other" } } },
      { ...intent, proposal: { ...intent.proposal, next: { ...next, runtimeId: "rt_10000000-2000-4000-8000-100000000098" } } },
      { ...intent, proposal: { expectedKeyVersion: 3, next: { ...next, keyVersion: 4 } } },
      { ...intent, proposal: { ...intent.proposal, next: { ...next, keyFingerprint: "0".repeat(64) } } },
    ]) {
      await expect(dashboard.confirmBrowserOnlyConsent(ownerPost(cookie), ownerOrigin, other,
        display.confirmationDigest, "correct-owner-password")).resolves.toBe(false);
    }
    expect(passwordChecks()).toBe(1);
  });

  it("fails closed when the short display expires or the current credential changes during reauthentication", async () => {
    jest.useFakeTimers({ now: new Date("2030-01-01T00:00:00.000Z") });
    try {
      const { dashboard, login, rotate, afterAuthenticate, passwordChecks, values } = fixture();
      const cookie = cookies(await login());
      const intent = await browserConsentIntent();
      const before = await dashboard.describeBrowserOnlyConsent(ownerView(cookie), ownerOrigin, intent);
      if (!before) throw new Error("Expected consent display");
      afterAuthenticate(() => jest.setSystemTime(intent.expiresAtMs));
      await expect(dashboard.confirmBrowserOnlyConsent(ownerPost(cookie), ownerOrigin, intent,
        before.confirmationDigest, "correct-owner-password")).resolves.toBe(false);
      expect(passwordChecks()).toBe(2);

      const fresh = await browserConsentIntent();
      const display = await dashboard.describeBrowserOnlyConsent(ownerView(cookie), ownerOrigin, fresh);
      if (!display) throw new Error("Expected fresh consent display");
      const stateBefore = [...values.entries()];
      afterAuthenticate(rotate);
      await expect(dashboard.confirmBrowserOnlyConsent(ownerPost(cookie), ownerOrigin, fresh,
        display.confirmationDigest, "correct-owner-password")).resolves.toBe(false);
      expect(passwordChecks()).toBe(3);
      await expect(dashboard.describeBrowserOnlyConsent(ownerView(cookie), ownerOrigin, fresh)).resolves.toBeNull();
      expect([...values.entries()]).toEqual(stateBefore);
    } finally {
      jest.useRealTimers();
    }
  });
});
