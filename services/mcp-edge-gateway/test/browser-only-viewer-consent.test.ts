import { expect, it, jest } from "@jest/globals";

import { BrowserOnlyViewerConsentAuthority, type BrowserOnlyViewerSelection } from "../src/control-plane/browser-only-viewer-consent.js";
import { EdgeOwnerOAuth } from "../src/control-plane/owner-oauth.js";
import { EdgeAccountStore } from "../src/control-plane/account-store.js";
import { DeviceAdminDashboard } from "../src/control-plane/device-admin-dashboard.js";
import { BrowserLiveViewer } from "../src/control-plane/browser-live-viewer.js";
import { BROWSER_ONLY_VIEWER_WIRE_MEDIA, BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER } from "../src/control-plane/browser-only-viewer-wire-protocol.js";

const origin = "https://viewer.example.test";
const browserEpoch = "22222222-2222-4222-8222-222222222222";
const runtimeId = "rt_11111111-1111-4111-8111-111111111111";
const taskId = "task-b", tabId = "tab-b";
const path = "/viewer/runtime/" + runtimeId + "/" + browserEpoch + "/task-b/tab-b";
const password = "synthetic viewer proof password";

function storage() {
  const rows = new Map<string, unknown>();
  let afterStagedPut: (() => void) | undefined;
  function access(target: Map<string, unknown>, staged = false) {
    return {
      async get<T>(key: string) { return target.get(key) as T | undefined; },
      async put<T>(key: string, value: T) {
        target.set(key, structuredClone(value));
        if (staged) afterStagedPut?.();
      },
      async delete(key: string) { return target.delete(key); },
      async list<T>() { return new Map<string, T>(); },
    };
  }
  const tx = access(rows);
  const store = { ...tx, async transaction<T>(work: (t: typeof tx) => Promise<T>) {
    const staged = structuredClone(rows);
    const result = await work(access(staged, true));
    // A rejected callback cannot publish either staged row.
    rows.clear();
    for (const [key, value] of staged) rows.set(key, value);
    return result;
  } };
  return { tx, store, rows, afterStagedPut(hook?: () => void) { afterStagedPut = hook; } };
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

it("renews automatic B viewing after reconnect without replay or a second owner confirmation", async () => {
  const s = storage();
  const account = await new EdgeAccountStore(s.store).createSingleUserIdentity("Synthetic automatic B owner");
  const oauth = new EdgeOwnerOAuth(s.store, {
    publicBaseUrl: new URL(origin), mcpPath: "/mcp", scopes: ["workspaces:read"],
    accessTokenTtlSeconds: 60, refreshTokenTtlSeconds: 600, resourceName: "Automatic B fixture",
  });
  await oauth.rotateOwnerPassword(password);
  await oauth.activateSingleUser(account.id);
  const owner = await oauth.authenticateViewer(password);
  if (!owner) throw new Error("Expected the owner");
  const selection = {
    slotId: "auxiliary" as const, ownerUserId: owner.userId, registrationId: "registered-b",
    runtimeId, browserEpoch, taskId, tabId, slotRevision: 1, selectionRevision: 1,
    connectionGeneration: 1, attemptId: "initial-attempt", leaseExpiresAtMs: 10_000,
  };
  const identity = { profileId: "profile-b", keyVersion: 1, keyFingerprint: "1".repeat(64) };
  const selected = { ...identity, selection, phase: "view-only-safe" as const };
  const ownerSession = { ...owner, sessionRef: "dedicated-viewer-b", expiresAtMs: 15_000 };
  const switchRequest = (signal?: AbortSignal) => new Request(origin + "/admin/devices", { method: "POST",
    headers: { origin, "sec-fetch-site": "same-origin" }, ...(signal ? { signal } : {}) });
  const view = (scope = selection, cookie = "fixture-b-session=authenticated") => frame(cookie,
    "/viewer/runtime/" + [scope.runtimeId, scope.browserEpoch, scope.taskId, scope.tabId].join("/"));
  const observationKey = "fixture:b-observation";
  const viewerKey = "fixture:b-viewer";
  await s.store.put(observationKey, selected);
  await s.store.put(viewerKey, ownerSession);
  const capture = new AbortController();
  let recheck: (() => Promise<boolean>) | undefined;
  let cancelSelectionRead: AbortController | undefined;
  let time = 1_000;
  const authority = new BrowserOnlyViewerConsentAuthority({
    origin, storage: s.store, ownerOAuth: oauth, now: () => time,
    readCurrentSelection: async tx => (await tx.get<typeof selected>(observationKey))?.selection ?? null,
    automatic: {
      readAuthorizedSelection: async tx => {
        const observed = await tx.get<typeof selected>(observationKey) ?? null;
        cancelSelectionRead?.abort();
        cancelSelectionRead = undefined;
        return observed;
      },
      readOwnerViewerSession: async (tx, request) => request.headers.get("cookie") === "fixture-b-session=authenticated"
        ? await tx.get<typeof ownerSession>(viewerKey) ?? null : null,
    },
    runAuthorityMutation: async work => {
      const result = await work();
      if (recheck && !await recheck()) capture.abort();
      return result;
    },
  });
  const authenticateOwner = oauth.authenticateViewer.bind(oauth);
  const confirmOwner = jest.spyOn(oauth, "authenticateViewer");
  const open = (scope = selection, cookie?: string) => authority.openAutomatic(view(scope, cookie), scope);
  expect(await open()).toBeNull();
  const alreadyCanceled = AbortSignal.abort();
  expect(await authority.configureAutomatic(switchRequest(alreadyCanceled), password, null, selected)).toBeNull();
  expect(confirmOwner).not.toHaveBeenCalled();
  const duringAuth = new AbortController();
  confirmOwner.mockImplementationOnce(async candidate => {
    const identity = await authenticateOwner(candidate);
    duringAuth.abort();
    return identity;
  });
  expect(await authority.configureAutomatic(switchRequest(duringAuth.signal), password, null, selected)).toBeNull();
  const duringSelection = new AbortController();
  cancelSelectionRead = duringSelection;
  expect(await authority.configureAutomatic(switchRequest(duringSelection.signal), password, null, selected)).toBeNull();
  expect(duringSelection.signal.aborted).toBe(true);
  expect(await open()).toBeNull();
  confirmOwner.mockClear();
  const enabled = await authority.configureAutomatic(switchRequest(), password, null, selected);
  if (!enabled) throw new Error("Expected one explicit owner enable");
  expect(await open(selection, "administrator=fixture")).toBeNull();
  const first = await open();
  if (!first) throw new Error("Expected automatic frame authority");
  const initial = await first.authenticate();
  if (!initial) throw new Error("Expected first grant");
  expect(await first.claimGrant(s.tx, initial)).toBe(true);
  const fenceDelay = jest.fn();
  expect(await authority.openAutomatic(view(selection, "administrator=fixture"), selection, fenceDelay)).toBeNull();
  expect(fenceDelay).not.toHaveBeenCalled();
  await s.store.put(observationKey, { ...selected, phase: "login" });
  expect(await authority.openAutomatic(view(), selection, fenceDelay)).toBeNull();
  expect(fenceDelay).not.toHaveBeenCalled();
  await s.store.put(observationKey, selected);
  expect(await authority.openAutomatic(view(), selection, fenceDelay)).toBeNull();
  expect(fenceDelay).toHaveBeenCalledTimes(1);
  expect(fenceDelay).toHaveBeenCalledWith(initial.expiresAtMs - time);
  time = initial.expiresAtMs;
  expect(await first.checkGrant(s.tx, initial)).toBe(false);
  const renewed = await open();
  const current = await renewed?.authenticate();
  if (!renewed || !current) throw new Error("Expected a bounded renewal on the same lease");
  expect(current.grantId).not.toBe(initial.grantId);
  expect(current.expiresAtMs).toBe(selection.leaseExpiresAtMs);
  expect(await renewed.claimGrant(s.tx, current)).toBe(true);

  const next = { ...selection, browserEpoch: "22222222-2222-4222-8222-222222222223", selectionRevision: 2,
    connectionGeneration: 2, attemptId: "next-attempt", leaseExpiresAtMs: 11_000 };
  await s.store.put(observationKey, { ...selected, selection: next });
  expect(await renewed.checkGrant(s.tx, current)).toBe(false);
  expect(await open()).toBeNull();
  await s.store.put(observationKey, { ...selected, selection: next, keyVersion: 2 });
  expect(await open(next)).toBeNull();
  await s.store.put(observationKey, { ...selected, selection: { ...next, tabId: "not-allowed" } });
  expect(await open({ ...next, tabId: "not-allowed" })).toBeNull();
  await s.store.put(observationKey, { ...selected, selection: next, phase: "login" });
  expect(await open(next)).toBeNull();
  await s.store.put(observationKey, { ...selected, selection: next });
  await s.store.put(viewerKey, { ...ownerSession, credentialVersion: "not-current" });
  expect(await open(next)).toBeNull();
  await s.store.put(viewerKey, ownerSession);
  const second = await open(next);
  if (!second) throw new Error("Expected fresh grant after reconnect");
  const successor = await second.authenticate();
  if (!successor) throw new Error("Expected successor grant");
  expect(successor.grantId).not.toBe(initial.grantId);
  expect(successor.connectionGeneration).toBe(2);
  expect(confirmOwner).toHaveBeenCalledTimes(1);
  expect(await second.claimGrant(s.tx, successor)).toBe(true);
  expect(await second.checkGrant(s.tx, successor)).toBe(true);
  recheck = () => second.checkGrant(s.tx, successor);
  expect(capture.signal.aborted).toBe(false);
  const canceledWhileStaging = new AbortController();
  let stagedWrites = 0;
  s.afterStagedPut(() => {
    if (++stagedWrites === 1) canceledWhileStaging.abort();
  });
  try {
    expect(await authority.configureAutomatic(switchRequest(canceledWhileStaging.signal), password,
      enabled.revision, { ...selected, selection: next })).toBeNull();
    expect(stagedWrites).toBeGreaterThan(0);
  } finally { s.afterStagedPut(); }
  expect(await second.checkGrant(s.tx, successor)).toBe(true);
  expect(capture.signal.aborted).toBe(false);
  expect(await authority.configureAutomatic(switchRequest(alreadyCanceled), password, enabled.revision, null)).not.toBeNull();
  expect(capture.signal.aborted).toBe(true);
  expect(await second.authenticate()).toBeNull();
  expect(await open(next)).toBeNull();
});

it("routes the owner through the B dashboard and dedicated Viewer without another prompt on reconnection", async () => {
  const s = storage();
  const account = await new EdgeAccountStore(s.store).createSingleUserIdentity("Synthetic owner");
  const oauth = new EdgeOwnerOAuth(s.store, {
    publicBaseUrl: new URL(origin), mcpPath: "/mcp", scopes: ["workspaces:read"],
    accessTokenTtlSeconds: 60, refreshTokenTtlSeconds: 600, resourceName: "B dashboard fixture",
  });
  await oauth.rotateOwnerPassword(password);
  await oauth.activateSingleUser(account.id);
  const selection = {
    slotId: "auxiliary" as const, ownerUserId: account.id, registrationId: "registered-b", runtimeId, browserEpoch,
    taskId, tabId, slotRevision: 1, selectionRevision: 1, connectionGeneration: 1,
    attemptId: "first-attempt", leaseExpiresAtMs: Date.now() + 60_000,
  };
  const observed = { selection, profileId: "profile-b", keyVersion: 1, keyFingerprint: "2".repeat(64),
    phase: "view-only-safe" as const };
  const key = "fixture:canonical-b";
  await s.store.put(key, observed);
  let active: { check(): Promise<boolean>; terminal: AbortController } | undefined;
  const authority = new BrowserOnlyViewerConsentAuthority({
    origin, storage: s.store, ownerOAuth: oauth,
    readCurrentSelection: async tx => (await tx.get<typeof observed>(key))?.selection ?? null,
    automatic: { readAuthorizedSelection: async tx => await tx.get<typeof observed>(key) ?? null },
    runAuthorityMutation: async work => {
      const result = await work();
      const stream = active;
      if (stream && !await stream.check()) stream.terminal.abort();
      return result;
    },
  });
  const panel = new DeviceAdminDashboard(s.store, {
    authenticate: candidate => oauth.authenticateViewer(candidate), credentialVersion: () => oauth.viewerCredentialVersion(),
    devices: async () => [], automaticViewer: { origin, authority },
  });
  const postForm = (target: string, fields: Record<string, string>, cookie?: string, source = origin) =>
    new Request(origin + target, { method: "POST", headers: { origin: source, "sec-fetch-site": "same-origin",
      ...(cookie ? { cookie } : {}), "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields) });
  const panelPath = "/admin/devices";
  const login = await panel.handle(postForm(panelPath, { owner_password: password }));
  const adminCookie = login.headers.get("set-cookie")?.split(";")[0];
  if (!adminCookie) throw new Error("Expected an admin session");
  const panelState = async () => await (await panel.handle(new Request(origin + panelPath, {
    headers: { cookie: adminCookie },
  }))).text();
  const field = (html: string, name: string) => {
    const value = new RegExp('name="' + name + '" value="([^"]*)"').exec(html)?.[1];
    if (value === undefined) throw new Error("Missing form field " + name);
    return value;
  };
  const initial = await panelState();
  expect(initial).toContain("Visualização automática da VM2");
  const on = { action: "browser_viewer_on", revision: field(initial, "revision"),
    selection_digest: field(initial, "selection_digest"), owner_password: password };
  expect((await panel.handle(postForm(panelPath, on))).status).toBe(404);
  expect((await panel.handle(postForm(panelPath, on, adminCookie, "https://other.example.test"))).status).not.toBe(303);
  expect((await panel.handle(postForm(panelPath, on, adminCookie))).status).toBe(303);
  expect((await panel.handle(postForm(panelPath, on, adminCookie))).status).not.toBe(303);

  let fallback = 0;
  let id = "";
  const viewer = new BrowserLiveViewer(s.store, {
    authenticate: async () => null, credentialVersion: async () => "", registerViewerDevice: async () => "",
    viewerDeviceAuthorized: async () => false, blockLegacyRuntime: async () => true, authorizeSource: async () => false,
    frame: async () => { fallback++; return new Response(null, { status: 404 }); },
    browserOnlyPage: (request, scope) => authority.handleAutomaticPage(request, scope,
      approved => new Response(approved.browserEpoch)),
    browserOnlyWireFrame: async (request, scope) => {
      const access = await authority.openAutomatic(request, scope);
      const grant = await access?.authenticate();
      if (!access || !grant || !await s.store.transaction(tx => access.claimGrant(tx, grant))) {
        return new Response(null, { status: 404 });
      }
      id = grant.grantId;
      const view = { check: () => access.checkGrant(s.tx, grant), terminal: new AbortController() };
      active = view;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.of(1));
          view.terminal.signal.addEventListener("abort", () => controller.close(), { once: true });
        },
        cancel() { if (active === view) active = undefined; },
      });
      return new Response(stream, { headers: { "content-type": BROWSER_ONLY_VIEWER_WIRE_MEDIA,
        [BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER]: "5000" } });
    },
  });
  const frameAt = (page: string, cookie: string) => viewer.handle(new Request(origin + page + "/frame?afterSeq=0", {
    headers: { cookie, accept: BROWSER_ONLY_VIEWER_WIRE_MEDIA, "sec-fetch-site": "same-origin" },
  }));
  expect((await frameAt(path, adminCookie)).status).toBe(404);
  expect((await frameAt(path, "__Secure-mcpv3-viewer=legacy")).status).toBe(404);
  const viewerForm = await viewer.handle(new Request(origin + path));
  expect(viewerForm.headers.get("referrer-policy")).toBe("same-origin");
  expect(viewerForm.headers.get("content-security-policy")).toContain("form-action 'self'");
  expect((await viewer.handle(postForm(path, { owner_password: password }, undefined, "null"))).status).toBe(404);
  const viewerLogin = await viewer.handle(postForm(path, { owner_password: password }));
  expect(viewerLogin.status).toBe(303);
  expect(viewerLogin.headers.get("referrer-policy")).toBe("no-referrer");
  const oldCookie = viewerLogin.headers.get("set-cookie")?.split(";")[0];
  if (!oldCookie) throw new Error("Expected a separate Viewer B session");
  const former = (await frameAt(path, oldCookie)).body?.getReader();
  if (!former) throw new Error("Expected an active session before replacement");
  expect((await former.read()).done).toBe(false);
  const replacement = await viewer.handle(postForm(path, { owner_password: password }));
  expect((await former.read()).done).toBe(true);
  expect(await panelState()).toContain("Ligada para a aba aprovada.");
  const bCookie = replacement.headers.get("set-cookie")?.split(";")[0];
  if (!bCookie) throw new Error("Expected the current Viewer B session");
  expect(bCookie).not.toBe(adminCookie);
  expect(bCookie).not.toBe(oldCookie);
  expect((await frameAt(path, oldCookie)).status).toBe(404);
  const first = await frameAt(path, bCookie);
  expect(first.status).toBe(200);
  const oldGrant = id;
  await first.body?.cancel();

  const next = { ...selection, browserEpoch: "22222222-2222-4222-8222-222222222223", selectionRevision: 2,
    connectionGeneration: 2, attemptId: "second-attempt" };
  const nextPath = path.replace(browserEpoch, next.browserEpoch);
  await s.store.put(key, { ...observed, selection: { ...next, tabId: "other-tab" } });
  expect((await frameAt(nextPath.replace(tabId, "other-tab"), bCookie)).status).toBe(404);
  await s.store.put(key, { ...observed, selection: next, keyVersion: 2 });
  expect(await panelState()).toContain("Ligada, imagem pausada.");
  expect((await frameAt(nextPath, bCookie)).status).toBe(404);
  await s.store.put(key, { ...observed, selection: next });
  const redirect = await viewer.handle(new Request(origin + path, { headers: { cookie: bCookie } }));
  expect(redirect.status).toBe(303);
  expect(redirect.headers.get("location")).toBe(nextPath);
  expect((await frameAt(path, bCookie)).status).toBe(404);
  const second = await frameAt(nextPath, bCookie);
  expect(second.status).toBe(200);
  expect(id).not.toBe(oldGrant);
  const reader = second.body?.getReader();
  if (!reader) throw new Error("Expected an active B viewer");
  expect((await reader.read()).done).toBe(false);
  const enabled = await panelState();
  expect((await panel.handle(postForm(panelPath, { action: "browser_viewer_off", revision: field(enabled, "revision"),
    selection_digest: "", owner_password: password }, adminCookie))).status).toBe(303);
  expect((await reader.read()).done).toBe(true);
  expect((await frameAt(nextPath, bCookie)).status).toBe(404);
  expect(fallback).toBe(0);
});
