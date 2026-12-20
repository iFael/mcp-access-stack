import { expect, it } from "@jest/globals";
import { EdgeAccountStore, type AccountStorage } from "../src/control-plane/account-store.js";
import { EdgeOwnerOAuth } from "../src/control-plane/owner-oauth.js";
import { BrowserOnlyViewerSessions, browserOnlyViewerPath } from "../src/control-plane/browser-only-viewer-sessions.js";

async function fixture() {
  const rows = new Map<string, unknown>();
  const storage = {
    get: async <T>(key: string) => structuredClone(rows.get(key)) as T | undefined,
    put: async <T>(key: string, value: T) => { rows.set(key, structuredClone(value)); },
    delete: async (key: string) => rows.delete(key),
    transaction: <T>(work: (tx: AccountStorage) => Promise<T>) => work(storage),
  };
  const origin = "https://viewer.fixture.invalid";
  const oauth = new EdgeOwnerOAuth(storage, {
    publicBaseUrl: new URL(origin), mcpPath: "/mcp", scopes: ["workspaces:read"],
    accessTokenTtlSeconds: 60, refreshTokenTtlSeconds: 600, resourceName: "Synthetic viewer session fixture",
  });
  const owner = await new EdgeAccountStore(storage).createSingleUserIdentity("VM2 test owner");
  const password = "synthetic vm2 view password";
  await oauth.rotateOwnerPassword(password);
  await oauth.activateSingleUser(owner.id);
  const receipt = {
    ownerUserId: owner.id, runtimeId: "rt_10000000-0000-4000-8000-000000000002",
    browserEpoch: "10000000-0000-4000-8000-000000000004",
    registrationId: "brg_10000000-0000-4000-8000-000000000001", slotRevision: 3,
    taskId: "task-10000000-0000-4000-8000-000000000003",
    tabId: "10000000-0000-4000-8000-000000000005", keyFingerprint: "a".repeat(64),
    viewerProfileId: "fixture-profile", policyRevision: 4,
  };
  const sessions = new BrowserOnlyViewerSessions({
    origin, storage, readBoundReceipt: async () => receipt, mutate: work => work(),
  });
  const path = browserOnlyViewerPath(receipt);
  const post = (payload: Record<string,string>, originHeader = origin, cookie = "") => new Request(origin + path, {
    method: "POST", headers: { origin: originHeader, "sec-fetch-site": "same-origin", cookie },
    body: new URLSearchParams(payload),
  });
  const login = () => sessions.signIn(post({ action: "watch", owner_password: password }), receipt);
  const read = (cookie: string, suffix = "", ua = "") => sessions.current(storage, new Request(origin + path + suffix, {
    headers: { cookie, "user-agent": ua, "sec-fetch-site": "same-origin" },
  }), receipt);
  return { oauth, sessions, receipt, path, password, post, login, read };
}

it("keeps two view-only sessions on the same exact link and grants neither control", async () => {
  const f = await fixture();
  const phone = await f.login();
  const desktop = await f.login();
  expect([phone.status, desktop.status]).toEqual([303, 303]);
  expect(phone.headers.get("location")).toBe(f.path);
  expect(desktop.headers.get("location")).toBe(f.path);
  expect(f.path).not.toContain("?");
  const one = phone.headers.get("set-cookie")!.split(";")[0]!;
  const two = desktop.headers.get("set-cookie")!.split(";")[0]!;
  expect(one).not.toBe(two);
  expect(await f.read(one, "", "iPhone")).toMatchObject({ mode: "view-only" });
  expect(await f.read(two, "/frame?afterSeq=0", "desktop")).toMatchObject({ mode: "view-only" });
  expect(await f.read(one, "/control", "desktop")).toBeNull();
  expect(await f.read(two, "/control", "iPhone")).toBeNull();
  expect((await f.login()).status).toBe(404);
  expect(await f.read(one)).not.toBeNull();
  await f.oauth.rotateOwnerPassword("synthetic owner changed password");
  expect(await f.read(one)).toBeNull();
  expect(await f.read(two)).toBeNull();
});

it("refuses cross-origin login and a POST that did not explicitly choose watching", async () => {
  const f = await fixture();
  expect((await f.sessions.signIn(f.post({ action: "watch", owner_password: f.password }, "https://other.fixture.invalid"),
    f.receipt)).status).toBe(404);
  expect((await f.sessions.signIn(f.post({ action: "control", owner_password: f.password }), f.receipt)).status).toBe(404);
  expect(await f.read("__Host-mcp-vm2-watch=external")).toBeNull();
});
