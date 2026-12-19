import { expect, it, jest } from "@jest/globals";

import { BrowserOnlyViewerConsentAuthority, type BrowserOnlyViewerSelection } from "../src/control-plane/browser-only-viewer-consent.js";
import { EdgeOwnerOAuth } from "../src/control-plane/owner-oauth.js";
import { EdgeAccountStore } from "../src/control-plane/account-store.js";

const origin = "https://viewer.example.test";
const browserEpoch = "22222222-2222-4222-8222-222222222222";
const runtimeId = "rt_11111111-1111-4111-8111-111111111111";
const taskId = "task-b", tabId = "tab-b";
const path = "/viewer/runtime/" + runtimeId + "/" + browserEpoch + "/task-b/tab-b";
const password = "synthetic viewer proof password";

function storage() {
  const rows = new Map<string, unknown>();
  const tx = {
    async get<T>(key: string) { return rows.get(key) as T | undefined; },
    async put<T>(key: string, value: T) { rows.set(key, structuredClone(value)); },
    async delete(key: string) { return rows.delete(key); },
    async list<T>() { return new Map<string, T>(); },
  };
  const store = { ...tx, async transaction<T>(work: (t: typeof tx) => Promise<T>) { return work(tx); } };
  return { tx, store, rows };
}

function post(cookie?: string, source = origin) {
  return new Request(origin + path, { method: "POST", headers: {
    origin: source, "sec-fetch-site": "same-origin", ...(cookie ? { cookie } : {}),
  } });
}

function frame(cookie: string, target = path) {
  return new Request(origin + target + "/frame?afterSeq=0", { headers: { cookie, "sec-fetch-site": "same-origin" } });
}

it("issues the exact B consent, claims it once and revokes only the identified grant", async () => {
  const s = storage();
  const accounts = new EdgeAccountStore(s.store);
  const account = await accounts.createSingleUserIdentity("Synthetic B consent owner");
  const oauth = new EdgeOwnerOAuth(s.store, {
    publicBaseUrl: new URL(origin), mcpPath: "/mcp",
    scopes: ["workspaces:read"], accessTokenTtlSeconds: 60, refreshTokenTtlSeconds: 600, resourceName: "B fixture",
  });
  await oauth.rotateOwnerPassword(password);
  await oauth.activateSingleUser(account.id);
  const owner = await oauth.authenticateViewer(password);
  if (!owner) throw new Error("Expected a properly established owner");
  const selection = Object.freeze({
    slotId: "auxiliary" as const, ownerUserId: owner.userId, registrationId: "fixture-registration",
    runtimeId, browserEpoch, taskId, tabId, slotRevision: 1, selectionRevision: 1, connectionGeneration: 2,
    attemptId: "fixture-attempt", leaseExpiresAtMs: 60_000,
  });
  const selectionRecord = "fixture:trusted-worker-selection";
  await s.store.put(selectionRecord, selection);
  let beforeIssue: (() => Promise<void>) | undefined;
  let afterIssue: (() => void) | undefined;
  let time = 1_000;
  const mutation = jest.fn(async (work: () => Promise<unknown>) => {
    const before = beforeIssue;
    beforeIssue = undefined;
    await before?.();
    const result = await work();
    const after = afterIssue;
    afterIssue = undefined;
    after?.();
    return result;
  });
  const authority = new BrowserOnlyViewerConsentAuthority({
    origin, storage: s.store, ownerOAuth: oauth,
    readCurrentSelection: async tx => await tx.get<BrowserOnlyViewerSelection>(selectionRecord) ?? null,
    runAuthorityMutation: work => mutation(work) as ReturnType<typeof work>,
    now: () => time,
  });
  const prepared = await authority.prepare(owner);
  if (!prepared) throw new Error("Expected prepared consent");
  expect(prepared.scope).toMatchObject({ runtimeId, browserEpoch, taskId, tabId });
  expect(await authority.confirm(post(undefined, "https://other.example.test"), prepared.operationId,
    prepared.confirmationDigest, password)).toBeNull();
  await s.store.put(selectionRecord, { ...selection, connectionGeneration: 3 });
  expect(await authority.confirm(post(), prepared.operationId, prepared.confirmationDigest, password)).toBeNull();
  await s.store.put(selectionRecord, selection);

  expect(await authority.confirm(post(), prepared.operationId, prepared.confirmationDigest, password)).toBeNull();
  const raced = await authority.prepare(owner);
  if (!raced) throw new Error("Expected a same-lease draft");
  // Change only the B selection revision after the preliminary check but
  // before entering the issuance transaction. No cookie may be issued.
  beforeIssue = () => s.store.put(selectionRecord, { ...selection, selectionRevision: 2 });
  expect(await authority.confirm(post(), raced.operationId, raced.confirmationDigest, password)).toBeNull();
  await s.store.put(selectionRecord, selection);
  const fresh = await authority.prepare(owner);
  if (!fresh) throw new Error("Expected a fresh prepared consent");
  const issue = await authority.confirm(post(), fresh.operationId, fresh.confirmationDigest, password);
  if (!issue) throw new Error("Expected dedicated Viewer cookie");
  expect(issue.setCookie).toMatch(/^__Secure-mcpv3-browser-only-viewer=[\w-]{43}; Path=\/viewer\/runtime\//u);
  expect(issue.setCookie).toContain("; HttpOnly; Secure; SameSite=Strict");
  const cookie = issue.setCookie.split(";")[0]!;
  const bareToken = cookie.split("=")[1]!;
  expect(JSON.stringify([...s.rows])).not.toContain(bareToken);
  expect(await authority.confirm(post(), prepared.operationId, prepared.confirmationDigest, password)).toBeNull();
  expect(await authority.forViewer(frame("admin=fixture"), selection).authenticate()).toBeNull();
  expect(await authority.forViewer(frame(cookie, path.replace("tab-b", "other")), selection).authenticate()).toBeNull();

  const access = authority.forViewer(frame(cookie), selection);
  const first = await access.authenticate();
  if (!first) throw new Error("Expected authentic B grant");
  expect(first).toMatchObject({ grantId: issue.grantId, registrationId: selection.registrationId,
    taskId, tabId, runtimeId, browserEpoch });
  expect(await access.claimGrant(s.tx, first)).toBe(true);
  expect(await access.claimGrant(s.tx, first)).toBe(false);
  expect(await access.checkGrant(s.tx, first)).toBe(true);

  const nextPrepared = await authority.prepare(owner);
  if (!nextPrepared) throw new Error("Expected fresh prepared consent");
  const next = await authority.confirm(post(cookie), nextPrepared.operationId, nextPrepared.confirmationDigest, password);
  if (!next) throw new Error("Expected successor grant");
  expect(next.grantId).not.toBe(issue.grantId);
  const nextAccess = authority.forViewer(frame(next.setCookie.split(";")[0]!), selection);
  const successor = await nextAccess.authenticate();
  if (!successor) throw new Error("Expected fresh B grant");
  expect(successor.sessionRef).toBe(first.sessionRef);
  expect(await authority.revoke(post(), first.grantId, password)).toBe(false);
  expect(await nextAccess.claimGrant(s.tx, successor)).toBe(true);
  expect(await authority.revoke(post(), successor.grantId, password)).toBe(true);
  expect(await nextAccess.checkGrant(s.tx, successor)).toBe(false);
  expect(await access.authenticate()).toBeNull();
  expect(await nextAccess.authenticate()).toBeNull();
  expect(mutation).toHaveBeenCalled();

  // The draft deadline crosses after commit; the newly minted grant still
  // has time left, but the unreturned random cookie must never be delivered.
  await s.store.put(selectionRecord, { ...selection, leaseExpiresAtMs: 200_000 });
  const late = await authority.prepare(owner);
  if (!late) throw new Error("Expected a draft for the ACK boundary");
  time = 120_999;
  afterIssue = () => { time = 121_000; };
  expect(await authority.confirm(post(), late.operationId, late.confirmationDigest, password)).toBeNull();
  expect(await authority.confirm(post(), late.operationId, late.confirmationDigest, password)).toBeNull();
});
