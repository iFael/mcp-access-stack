import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stageBrowserOnlyWorkerArtifact } from "../../../../deploy/linux/stage-browser-only-worker-artifact.mjs";

assert.equal(process.platform, "linux");
assert.notEqual(process.getuid(), 0);
assert.deepEqual(process.execArgv, []);
assert.ok(!Object.hasOwn(process.env, "NODE_OPTIONS") && !Object.hasOwn(process.env, "NODE_PATH"));
assert.equal(process.env.PLAYWRIGHT_BROWSERS_PATH, "0");

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "mcp-native-tab-group-"));
const release = join(directory, "release");
const extension = join(directory, "extension");
const data = join(directory, "state");
const lifetime = new AbortController();
let driver;
let runtime;
let upstream;
try {
  await stageBrowserOnlyWorkerArtifact(root, release);
  const dist = join(release, "services/browser-worker/dist");
  // This process has no Jest, TS loader, source imports or env search path.
  // A missing compiled file fails before Chromium is launched.
  const load = async (path, base = dist) => {
    const required = join(base, path);
    assert.equal(await realpath(required), required, "Expected a physical staged compiled module");
    return import(pathToFileURL(required));
  };
  const [
    { BrowserWorkerApplication }, { createBrowserSession, remoteTabIdFor }, { hashOwnerScope },
    { BrowserSessionRegistry }, { browserOnlyNativeGroupManifest, observeBrowserOnlyNativeGroup },
    { DirectPlaywrightDriver }, { BrowserRuntime }, { createBrowserOnlyOpenedSiteReader },
    { BrowserSitePolicyRegistry }, { BrowserSiteGrantRegistry },
  ] = await Promise.all([
    load("controllers/browser-worker-application.js"), load("domain/browser-session-model.js"),
    load("domain/browser-task-registry.js"), load("domain/session-registry.js"),
    load("drivers/direct/browser-only-native-group.js"), load("drivers/direct/direct-playwright-driver.js"),
    load("services/browser-runtime.js"),
    load("browser-only-opened-site-selection.js", join(release, "packages/mcp-core/dist")),
    load("domain/authorized-site-policy.js"), load("domain/browser-site-grant-registry.js"),
  ]);
  const fromRelease = createRequire(pathToFileURL(join(dist, "server.js")));
  const { chromium } = fromRelease("playwright");
  const fullChromium = await realpath(chromium.executablePath());
  assert.match(fullChromium, /\/playwright-core\/\.local-browsers\/chromium-\d+\//u);
  assert.equal(basename(fullChromium), "chrome");
  // Only this ephemeral loopback fixture key can match the launch pin.
  const keyPath = join(directory, "pre-request-fixture-key.pem");
  const certPath = join(directory, "pre-request-fixture-cert.pem");
  await promisify(execFile)("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath,
  ], { timeout: 12_000 });
  const [tlsKey, tlsCert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
  const fixturePin = createHash("sha256")
    .update(new X509Certificate(tlsCert).publicKey.export({ type: "spki", format: "der" })).digest("base64");

  let fixtureMode = "allowed";
  let stopBeforeReply = () => {};
  let entryRequests = 0, allowedRequests = 0, excludedRequests = 0;
  let acceptedTcp = 0, acceptedTls = 0, tlsFailures = 0;
  upstream = createServer({ key: tlsKey, cert: tlsCert }, (request, response) => {
    response.setHeader("cache-control", "no-store");
    if (request.url === "/entry") {
      entryRequests++;
      if (fixtureMode === "retired") stopBeforeReply();
      response.writeHead(302, { location: fixtureMode === "excluded" ? "/outside-policy" : "/allowed" }).end();
    } else if (request.url === "/allowed") {
      allowedRequests++;
      response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Allowed synthetic document</title>");
    } else if (request.url === "/outside-policy") {
      excludedRequests++;
      response.writeHead(204).end();
    } else response.writeHead(404).end();
  });
  upstream.on("connection", () => { acceptedTcp++; });
  upstream.on("secureConnection", () => { acceptedTls++; });
  upstream.on("tlsClientError", () => { tlsFailures++; });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  const fixtureOrigin = "https://127.0.0.1:" + address.port;
  const fixtureSiteId = "synthetic-pre-request";
  const fixturePolicy = new BrowserSitePolicyRegistry([{
    siteId: fixtureSiteId, entryUrl: fixtureOrigin + "/entry", allowedOrigins: [fixtureOrigin],
    deniedOrigins: [], accessMode: "business-read-only", loginStrategy: "none",
    requestPolicy: {
      rules: ["/entry", "/allowed"].map(pathname => ({
        methods: ["GET"], pathname, navigation: true, resourceTypes: ["document"], frames: ["top"],
      })),
    },
  }]).require(fixtureSiteId);
  const config = {
    privateSitePolicies: [fixturePolicy],
    host: "127.0.0.1", port: 3350, token: "synthetic-native-group-runtime", mode: "interactive",
    profileMode: "persistent", headless: true, runtimeDirectory: data, privateDirectory: join(directory, "private"),
    taskIdleTtlMs: 120_000, maxPayloadBytes: 1024 * 1024, connectTimeoutMs: 5_000, operationTimeoutMs: 5_000,
    actionTimeoutMs: 2_000, navigationTimeoutMs: 5_000, outputMaxBytes: 1024 * 1024,
    diagnosticTimeoutMs: 5_000, diagnosticRetentionMs: 60_000, diagnosticMaxArtifacts: 10, diagnosticMaxEntries: 10,
  };
  driver = new DirectPlaywrightDriver(config, "browser-only");
  await mkdir(extension);
  // Chromium derives the unpacked extension ID from this ephemeral public
  // manifest key, not from content, URL/title matching or a service worker.
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" });
  const extensionId = createHash("sha256").update(key).digest("hex").slice(0, 32)
    .replace(/./gu, digit => String.fromCharCode(97 + Number.parseInt(digit, 16)));
  const extensionOrigin = "chrome-extension://" + extensionId;
  await Promise.all([
    writeFile(join(extension, "manifest.json"), JSON.stringify(browserOnlyNativeGroupManifest(key.toString("base64")))),
    writeFile(join(extension, "bind.html"), "<!doctype html><title>Native tab identity</title>"),
    writeFile(join(extension, "observe.html"), "<!doctype html><title>Native group observer</title>"),
  ]);
  const launch = chromium.launchPersistentContext;
  let launched = 0;
  chromium.launchPersistentContext = function (profile, options) {
    assert.equal(++launched, 1);
    assert.equal(options?.serviceWorkers, "block");
    assert.equal(options?.channel, "chromium");
    assert.equal(options?.headless, true);
    assert.equal(options?.chromiumSandbox, true);
    return launch.call(this, profile, { ...options,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
        "--ignore-certificate-errors-spki-list=" + fixturePin] });
  };
  try { await driver.connect(); }
  finally { chromium.launchPersistentContext = launch; }
  assert.equal(launched, 1);
  const browser = driver.currentPage().context();
  // Use real HTTPS prior to installing the unrelated HTML fixture route.
  // Registry approval is synthetic and does not supply the CDP mechanism.
  const testOwner = "synthetic-pre-request-owner";
  const openingTime = Date.now();
  const testTask = { taskId: "task-" + randomUUID(), ownerScopeHash: hashOwnerScope(testOwner),
    state: "active", tabIds: [], lifecycleVersion: 2, createdAt: new Date(openingTime).toISOString(),
    lastActivityAt: new Date(openingTime).toISOString(), expiresAt: new Date(openingTime + 60_000).toISOString() };
  const siteRegistry = new BrowserSiteGrantRegistry();
  const guardPending = siteRegistry.createConfirmation(testTask, fixturePolicy, "network-policy-check");
  const guardGrant = siteRegistry.confirm(guardPending.confirmationId, testTask, fixturePolicy, "network-policy-check");
  driver.enablePrivateOrigin(fixtureOrigin, guardGrant.expiresAt);
  let guardedFlowPassed = false;
  try {
    assert.equal(await driver.createBrowserOnlyGuardedDocument(fixtureSiteId, () => null, lifetime.signal), null);
    assert.deepEqual([entryRequests, allowedRequests, excludedRequests], [0, 0, 0]);
    for (const mode of ["allowed", "excluded", "retired"]) {
      fixtureMode = mode;
      const authority = new AbortController();
      const admission = Object.freeze({ siteId: fixtureSiteId,
        expiresAtMs: Math.min(Date.parse(guardGrant.expiresAt), Date.now() + 8_000), ended: authority.signal });
      stopBeforeReply = () => authority.abort();
      const marks = { paused: 0, allow: 0, allowAck: 0, deny: 0, denyAck: 0, dispatchError: 0,
        response2xx: 0, response3xx: 0, response403: 0, response407: 0, responseOther: 0,
        requestTls: 0, requestBlocked: 0, requestAborted: 0, requestProxyAuth: 0, requestTunnel: 0,
        requestProxyConnection: 0, requestConnectionRefused: 0, requestOther: 0 };
      const initialTcp = acceptedTcp, initialTls = acceptedTls, initialTlsFailures = tlsFailures;
      const evidence = () => JSON.stringify({ mode, ...marks, entryRequests, allowedRequests,
        excludedRequests, fixtureTcp: acceptedTcp - initialTcp, fixtureTls: acceptedTls - initialTls,
        fixtureTlsFailures: tlsFailures - initialTlsFailures });
      // Observe only the real, ephemeral B Page/session already obtained by
      // the guard. Forward unchanged, capture no URL or protocol payload.
      const openSession = browser.newCDPSession;
      browser.newCDPSession = async function (page) {
        page.on("requestfailed", request => {
          if (!request.isNavigationRequest()) return;
          const failure = request.failure()?.errorText ?? "";
          if (/^net::ERR_(?:CERT_|SSL_|TLS_)/u.test(failure)) marks.requestTls++;
          else if (failure === "net::ERR_BLOCKED_BY_CLIENT") marks.requestBlocked++;
          else if (failure === "net::ERR_ABORTED") marks.requestAborted++;
          else if (failure === "net::ERR_PROXY_AUTH_REQUESTED" || failure === "net::ERR_INVALID_AUTH_CREDENTIALS") marks.requestProxyAuth++;
          else if (failure === "net::ERR_TUNNEL_CONNECTION_FAILED") marks.requestTunnel++;
          else if (failure === "net::ERR_PROXY_CONNECTION_FAILED") marks.requestProxyConnection++;
          else if (failure === "net::ERR_CONNECTION_REFUSED") marks.requestConnectionRefused++;
          else marks.requestOther++;
        });
        page.on("response", response => {
          if (!response.request().isNavigationRequest()) return;
          const status = response.status();
          if (status >= 200 && status < 300) marks.response2xx++;
          else if (status >= 300 && status < 400) marks.response3xx++;
          else if (status === 403) marks.response403++;
          else if (status === 407) marks.response407++;
          else marks.responseOther++;
        });
        const session = await openSession.call(this, page);
        session.on("Fetch.requestPaused", () => { marks.paused++; });
        const send = session.send;
        session.send = function (method, ...args) {
          const decision = method === "Fetch.continueRequest" ? "allow"
            : method === "Fetch.failRequest" ? "deny" : null;
          if (decision) marks[decision]++;
          const pending = send.call(this, method, ...args);
          if (decision) void pending.then(() => { marks[decision + "Ack"]++; }, () => { marks.dispatchError++; });
          return pending;
        };
        return session;
      };
      let candidate;
      try {
        candidate = await driver.createBrowserOnlyGuardedDocument(fixtureSiteId,
          () => authority.signal.aborted ? null : admission, lifetime.signal);
        assert.ok(candidate, "B pre-request guard did not start: " + evidence());
        assert.equal(await candidate.navigateEntry(), mode === "allowed", evidence());
        assert.equal(excludedRequests, 0, evidence());
        assert.equal(allowedRequests, 1, evidence());
        if (mode === "retired") assert.equal(candidate.ended.aborted, true, evidence());
      } finally {
        browser.newCDPSession = openSession;
        await candidate?.close();
      }
    }
    assert.deepEqual([entryRequests, allowedRequests, excludedRequests], [3, 1, 0]);
    guardedFlowPassed = true;
  } finally {
    // Compare after the experimental path, even on failure, so this
    // control never warms the proxy session before the guarded attempt.
    fixtureMode = "allowed";
    const beforeEntry = entryRequests, beforeAllowed = allowedRequests, beforeExcluded = excludedRequests;
    const beforeTcp = acceptedTcp, beforeTls = acceptedTls;
    let controlTab;
    let reachedAllowed = false;
    let closed = false;
    try {
      const deadline = Math.min(Date.parse(guardGrant.expiresAt), Date.now() + 8_000);
      if (deadline > Date.now() && !lifetime.signal.aborted) {
        controlTab = (await driver.newTab()).find(tab => tab.current);
        if (controlTab) {
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            driver.setActivePageAllowedOrigins(fixturePolicy.allowedOrigins, new Date(deadline).toISOString());
            driver.setActivePageRequestPolicy(fixturePolicy);
            await driver.navigate({ url: fixturePolicy.entryUrl },
              { timeoutMs: Math.min(remaining, config.navigationTimeoutMs), signal: lifetime.signal });
            reachedAllowed = driver.currentPage().url() === fixtureOrigin + "/allowed";
          }
        }
      }
    } catch { /* Compare counts without exposing the browser's raw failure. */ }
    finally {
      try {
        if (controlTab) {
          const current = (await driver.listTabs()).find(tab => tab.id === controlTab.id);
          if (current) {
            await driver.closeTab(current.index);
            closed = true;
          }
        }
      } catch { /* An unconfirmed close never counts as success. */ }
      driver.disablePrivateOrigin(fixtureOrigin);
    }
    const control = {
      reachedAllowed, closed, entryRequests: entryRequests - beforeEntry, allowedRequests: allowedRequests - beforeAllowed,
      excludedRequests: excludedRequests - beforeExcluded, fixtureTcp: acceptedTcp - beforeTcp, fixtureTls: acceptedTls - beforeTls,
    };
    const passed = reachedAllowed && closed && control.entryRequests === 1 &&
      control.allowedRequests === 1 && control.excludedRequests === 0;
    if (guardedFlowPassed) assert.ok(passed, "Existing-guards HTTPS control failed: " + JSON.stringify(control));
    else console.error("Existing-guards HTTPS control after primary failure: " + JSON.stringify(control));
  }
  const startUrl = "https://navigation.fixture.test/start";
  const detailUrl = "https://navigation.fixture.test/detail";
  const documents = new Map([
    [startUrl, '<!doctype html><title>Start</title><h1>Start</h1><a href="/detail">Open details</a>'],
    [detailUrl, '<!doctype html><title>Detail</title><h1>Detail</h1><div style="height: 3200px"></div>'],
  ]);
  await browser.route(/^https?:\/\//u, route => {
    const body = documents.get(route.request().url());
    return body === undefined ? route.abort() : route.fulfill({ contentType: "text/html", body });
  });
  const group = await observeBrowserOnlyNativeGroup(browser, extensionOrigin, lifetime.signal);
  if (!group) throw new Error("Expected the private extension document with site service workers blocked");
  const pages = new Map();
  const openOwnedPage = async (inside) => {
    const entry = (await driver.newTab(group.bindUrl)).find(tab => tab.current);
    const page = driver.currentPage();
    if (!entry?.id) throw new Error("Expected a direct-driver Page identity");
    const remoteTabId = remoteTabIdFor("direct", entry);
    if (pages.has(remoteTabId)) throw new Error("Expected distinct direct-driver Page identity");
    const native = inside ? await group.bind(page) : null;
    if (inside && !native) throw new Error("Expected native binding of the exact Page");
    pages.set(remoteTabId, page);
    await page.goto("data:text/html,%3Cp%3ESynthetic%20MCP%20tab%3C%2Fp%3E");
    return { page, remoteTabId, tabId: randomUUID(), native };
  };
  const first = await openOwnedPage(true), neighbor = await openOwnedPage(true), outside = await openOwnedPage(false);
  if (!first.native || !neighbor.native) throw new Error("Expected the two native bindings");
  assert.notEqual(first.native.tabId, neighbor.native.tabId);
  assert.equal(neighbor.native.groupId, first.native.groupId);
  const control = await browser.newPage();
  await control.goto(group.bindUrl);
  const groups = () => control.evaluate(async windowId =>
    (await globalThis.chrome.tabGroups.query({ windowId })).map(group => group.id), first.native.windowId);
  assert.deepEqual(await groups(), [first.native.groupId]);
  const ownerScope = "native-group-fixture-owner", taskId = "task-" + randomUUID();
  const now = new Date().toISOString(), session = createBrowserSession("direct", now);
  // Grouping and opening the control document can shift indexes. Resolve
  // the final registry entries from exact driver IDs, not URL or focus.
  const currentTabs = new Map((await driver.listTabs()).map(tab => [remoteTabIdFor("direct", tab), tab]));
  const tabs = [first, neighbor, outside].map(({ tabId, remoteTabId }) => {
    const remote = currentTabs.get(remoteTabId);
    if (!remote) throw new Error("Expected the original Page in the final driver inventory");
    return { tabId, remoteTabId, remoteIndex: remote.index, taskId, sessionId: session.sessionId, driver: "direct",
      lifecycle: "persistent", ownership: "mcp", purpose: "fixture-page",
      reusable: false, protected: true, sticky: true, createdAt: now, lastUsedAt: now, url: remote.url, title: remote.title };
  });
  const store = new BrowserSessionRegistry(data);
  const task = { taskId, ownerScopeHash: hashOwnerScope(ownerScope), state: "active", tabIds: tabs.map(tab => tab.tabId),
    lifecycleVersion: 2, createdAt: now, lastActivityAt: now, expiresAt: new Date(Date.now() + 120_000).toISOString() };
  await store.save([session], tabs, tabs.map(({ tabId, sessionId, driver, remoteTabId, remoteIndex, url, title }) =>
    ({ tabId, sessionId, driver, remoteTabId, remoteIndex, url, title })), [task]);
  const binding = { ownerScope, taskId, sessionId: session.sessionId };
  runtime = await BrowserRuntime.create(config, () => driver, { browserOnlyPassiveTabs: binding,
    browserOnlyNativeGroup: { ended: group.ended, viewTabId: first.tabId,
      member: remote => { const page = pages.get(remote); return page ? group.member(page) : null; } } });
  await runtime.tabs({ taskId }, { ownerScope });
  const reconciledIds = new Map((await store.load()).bindings.map(tab => [tab.tabId, tab.remoteTabId]));
  for (const tab of tabs) assert.equal(reconciledIds.get(tab.tabId), tab.remoteTabId);
  const identity = Object.freeze({});
  const app = new BrowserWorkerApplication(config, runtime, undefined, {
    binding, clientIdentity: identity, revocationSignal: lifetime.signal,
  });
  const refs = () => app.readBrowserOnlyLocalTabRefs(identity, lifetime.signal);
  assert.deepEqual(refs(), [first.tabId, neighbor.tabId]);
  assert.ok(!refs().includes(outside.tabId));

  const groupedPage = first.page;
  const openedDocuments = [];
  groupedPage.on("framenavigated", frame => {
    if (frame === groupedPage.mainFrame()) openedDocuments.push(frame.url());
  });
  const pageSession = await browser.newCDPSession(groupedPage);
  const mainDocument = async () => {
    const { frameTree } = await pageSession.send("Page.getFrameTree");
    return { frameId: frameTree.frame.id, loaderId: frameTree.frame.loaderId };
  };
  await groupedPage.bringToFront();
  await groupedPage.goto(startUrl);
  assert.equal(await groupedPage.title(), "Start");
  const startDocument = await mainDocument();
  const prior = runtime.createBrowserOnlyLocalSelection(lifetime.signal)?.current();
  assert.equal(prior?.tabId, first.tabId);
  await groupedPage.getByRole("link", { name: "Open details" }).click();
  await groupedPage.waitForURL(detailUrl);
  assert.equal(await groupedPage.title(), "Detail");
  const detailDocument = await mainDocument();
  assert.equal(detailDocument.frameId, startDocument.frameId);
  assert.notEqual(detailDocument.loaderId, startDocument.loaderId);
  assert.equal(prior?.ended.aborted, true);
  assert.equal(await groupedPage.evaluate(() => globalThis.scrollY), 0);
  await groupedPage.mouse.move(50, 200);
  await groupedPage.mouse.wheel(0, 1200);
  await groupedPage.waitForFunction(() => globalThis.scrollY > 600);
  await groupedPage.goBack();
  await groupedPage.waitForURL(startUrl);
  assert.equal(await groupedPage.title(), "Start");
  assert.equal((await mainDocument()).frameId, startDocument.frameId);
  await pageSession.detach();
  assert.deepEqual(openedDocuments, [startUrl, detailUrl, startUrl]);
  assert.equal(neighbor.page.url(), "data:text/html,%3Cp%3ESynthetic%20MCP%20tab%3C%2Fp%3E");

  const projection = runtime.createBrowserOnlyLocalSelection(lifetime.signal);
  const selected = projection?.current();
  if (!selected || selected.tabId !== first.tabId) throw new Error("Expected the exact selected native B tab");
  assert.ok(selected.selectionRevision > prior.selectionRevision);
  const operationId = randomUUID();
  const siteId = "synthetic-configured-site", purpose = "fixture-owner-approved-open";
  const receipt = Object.freeze({ ...selected, operationId, siteId });
  const siteLease = new AbortController();
  const policies = new BrowserSitePolicyRegistry([{ siteId, entryUrl: startUrl,
    allowedOrigins: [new URL(startUrl).origin], deniedOrigins: [], accessMode: "business-read-only", loginStrategy: "none" }]);
  const siteGrants = new BrowserSiteGrantRegistry();
  const policy = policies.require(siteId);
  assert.equal(createBrowserOnlyOpenedSiteReader(binding, lifetime.signal)(), null);
  const pending = siteGrants.createConfirmation(task, policy, purpose);
  const grant = siteGrants.confirm(pending.confirmationId, task, policy, purpose);
  const admittedSite = Object.freeze({ ...binding, operationId, siteId,
    expiresAtMs: Math.min(Date.parse(grant.expiresAt), Date.now() + 15_000), ended: siteLease.signal });
  const readOpenedSite = createBrowserOnlyOpenedSiteReader(binding, lifetime.signal, {
    readOpenedSite: () => receipt,
    readLocalSelection: () => runtime.readBrowserOnlyOpenedSitePage(),
    resolveAuthorizedOpen: id => {
      const current = siteGrants.grantForTaskSite(taskId, siteId);
      const observedPolicy = policies.classify(groupedPage.url());
      return id === operationId && current?.expiresAt === grant.expiresAt && current.ownerScopeHash === task.ownerScopeHash &&
        observedPolicy.kind === "private" && observedPolicy.policy?.siteId === siteId ? admittedSite : null;
    },
  });
  const siteSelection = readOpenedSite();
  if (!siteSelection) throw new Error("Expected the independently allowed synthetic site on this exact native Page");
  assert.equal(siteSelection.tabId, first.tabId);
  const frameBinding = { ...binding, purpose: "view-frame", slotId: "auxiliary",
    grantId: randomUUID(), viewerSessionRef: randomUUID(), runtimeId: "rt_" + randomUUID(),
    browserEpoch: randomUUID(), attemptId: "bca_" + randomUUID(), slotRevision: 1,
    connectionGeneration: 1, expiresAtMs: Date.now() + 15_000, tabId: first.tabId };
  const reader = runtime.createBrowserOnlyFrameReader({ binding: frameBinding, revoked: siteSelection.ended,
    observe: () => readOpenedSite() ? { binding: frameBinding, phase: "view-only-safe" } : null });
  if (!reader) throw new Error("Expected a separately granted frame reader for the selected Page");
  const firstFrame = await reader(lifetime.signal);
  assert.equal(firstFrame?.(jpeg => {
    assert.ok(jpeg.height > 0 && jpeg.width > 0 && jpeg.data.length > 0);
    return true;
  }), true);
  const retained = await reader(lifetime.signal);
  if (!retained) throw new Error("Expected a prepared native JPEG before group exit");
  let lateEmits = 0;
  const expired = AbortSignal.timeout(5_000);
  const ended = new Promise(resolve => {
    const stop = () => { expired.removeEventListener("abort", timeout); resolve(true); };
    const timeout = () => { siteSelection.ended.removeEventListener("abort", stop); resolve(false); };
    expired.addEventListener("abort", timeout, { once: true });
    siteSelection.ended.addEventListener("abort", stop, { once: true });
  });
  await control.evaluate(tabId => globalThis.chrome.tabs.ungroup(tabId), first.native.tabId);
  assert.equal(await ended, true);
  assert.equal(retained(() => { lateEmits++; return true; }), false);
  assert.equal(lateEmits, 0);
  assert.deepEqual(refs(), [neighbor.tabId]);
  assert.equal(projection?.current(), null);
  assert.equal(readOpenedSite(), null);
  assert.equal(siteLease.signal.aborted, false);
  assert.equal(runtime.createBrowserOnlyLocalSelection(lifetime.signal), null);
  assert.equal(await reader(lifetime.signal), null);
  assert.deepEqual(await groups(), [first.native.groupId]);
  assert.equal(groupedPage.isClosed(), false);

  const observerPage = browser.pages().find(page => page.url() === extensionOrigin + "/observe.html");
  if (!observerPage) throw new Error("Expected the owned observer document");
  await observerPage.close();
  assert.equal(group.ended.aborted, true);
  assert.equal(refs(), null);
} finally {
  lifetime.abort();
  try { if (runtime) await runtime.shutdown(); else await driver?.close(); }
  finally {
    try {
      if (upstream) {
        upstream.closeAllConnections();
        await new Promise(resolve => upstream.close(resolve));
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
}
console.log("Staged Browser Worker dist: HTTPS B pre-request, sandboxed native group, navigation, and revocation PASS");
