import { describe, expect, it, jest } from "@jest/globals";
import { EdgeAccountStore } from "../src/control-plane/account-store.js";
import { EdgeOwnerOAuth } from "../src/control-plane/owner-oauth.js";
import * as edgeRuntime from "../src/control-plane/runtime.js";
import { DeviceAdminDashboard, type BrowserOnlyConsentIntent } from "../src/control-plane/device-admin-dashboard.js";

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
type ReceiptAPI = {
  describeBrowserOnlyEnrollmentApproval?: (
    request: Request, policy: ReceiptPolicy | null, intent: BrowserOnlyConsentIntent,
  ) => Promise<{ confirmationDigest: string } | null>;
  recordBrowserOnlyEnrollmentApproval?: (
    request: Request, policy: ReceiptPolicy | null, intent: BrowserOnlyConsentIntent, digest: string, password: string,
  ) => Promise<boolean>;
};

const approvalKey = "device-admin-browser-approval:v1:auxiliary";
const slotAuthorityKey = "account:browser-only-slot-authority:v1:auxiliary";
const ownerPassword = "fixture owner passphrase for dashboard";
const replacementPassword = "fixture owner passphrase after rotation";
const ownerPinKey = "owner:user-id:v1";

class ReceiptMemoryStorage {
  readonly values = new Map<string, unknown>();
  private tail = Promise.resolve<unknown>(undefined);
  transactionsStarted = 0;
  beforeTransaction: ((sequence: number) => void | Promise<void>) | undefined;
  beforeReceiptCommit: (() => void) | undefined;
  async get<T>(key: string): Promise<T | undefined> { return structuredClone(this.values.get(key)) as T | undefined; }
  async put<T>(key: string, value: T): Promise<void> { this.values.set(key, structuredClone(value)); }
  async delete(key: string): Promise<boolean> { return this.values.delete(key); }
  transaction<T>(action: (tx: ReceiptMemoryStorage) => Promise<T>): Promise<T> {
    const pending = this.tail.then(async () => {
      await this.beforeTransaction?.(++this.transactionsStarted);
      const staged = new ReceiptMemoryStorage();
      for (const [key, value] of this.values) staged.values.set(key, structuredClone(value));
      const result = await action(staged);
      if (JSON.stringify(staged.values.get(approvalKey)) !== JSON.stringify(this.values.get(approvalKey))) {
        this.beforeReceiptCommit?.();
      }
      this.values.clear();
      for (const [key, value] of staged.values) this.values.set(key, value);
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
    beforeFinalTransaction: (action: () => void | Promise<void>) => {
      const finalStart = storage.transactionsStarted + 2;
      storage.beforeTransaction = sequence => { if (sequence === finalStart) return action(); };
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

function ownerView(cookie: string) {
  return new Request(url, { headers: { cookie } });
}
function ownerPost(cookie: string, origin = ownerOrigin, site = "same-origin", target = url) {
  return new Request(target, { method: "POST", headers: { cookie, origin, "sec-fetch-site": site } });
}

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
