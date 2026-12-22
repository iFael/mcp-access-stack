import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { isDeepStrictEqual, promisify } from "node:util";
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
const siteMode = process.argv[2] === "--fixture-site-open";
let startup;
if (siteMode) {
  assert.equal(process.connected, true);
  startup = once(process, "message");
  process.once("disconnect", () => lifetime.abort());
  process.once("SIGTERM", () => lifetime.abort());
  process.send({ type: "fixture:awaiting-start" });
}
let driver;
let runtime;
let finishOwnedBrowser;
let disposeOwnedBrowser;
let browserShutdownStep = "browser-shutdown";
let dnrUpstream;
const dnrSockets = new Set();
const mark = phase => process.stderr.write("DNR fixture: " + phase + "\n");
class FixtureDeadlineError extends Error {}
function reportCleanup(step, error) {
  if (!siteMode) return;
  const code = error instanceof FixtureDeadlineError ? "deadline"
    : error?.code === "ERR_ASSERTION" ? "assertion" : "failed";
  process.stderr.write("[vm2-native-child-cleanup] " + JSON.stringify({ step, code }) + "\n");
}
function publishRuntimeRetirement(step) {
  if (!process.connected) return;
  const type = "fixture:product-exact-page-retired";
  const message = step ? { type, outcome: "failed", step } : { type, outcome: "closed" };
  try { process.send(message, () => {}); } catch { /* The parent requires an ACK. */ }
}
async function within(phase, operation) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new FixtureDeadlineError("Fixture deadline: " + phase)), 5_000);
    })]);
  } finally { clearTimeout(timer); }
}
async function stopFixtureHttps() {
  if (!dnrUpstream?.listening) return;
  const closed = new Promise((resolve, reject) => {
    dnrUpstream.close(error => error ? reject(error) : resolve());
  });
  // Only this ephemeral fixture's connections, never proxy/auth state.
  for (const socket of dnrSockets) socket.destroy();
  await within("HTTPS fixture close", closed);
}
mark("starting");
let fixtureFailed;
try {
  const [start] = startup ? await within("IPC startup", startup) : [];
  if (siteMode) {
    assert.ok(start && /^[A-Za-z0-9:_-]{1,128}$/u.test(start.ownerScope) && start.ownerScope !== "legacy-local");
    assert.ok(/^[A-Za-z0-9_-]{43}$/u.test(start.transport));
  }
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
    { BrowserWorkerApplication }, { createBrowserSession, remoteTabIdFor }, { BrowserTaskRegistry, hashOwnerScope },
    { BrowserSessionRegistry }, { browserOnlyNativeGroupManifest, observeBrowserOnlyNativeGroup },
    { DirectPlaywrightDriver }, { BrowserRuntime }, { createBrowserOnlyOpenedSiteReader },
    { BrowserSitePolicyRegistry, isAuthorizedSiteRequestAllowed }, { BrowserSiteGrantRegistry },
    { createBrowserOnlyInheritedWorkerData },
  ] = await Promise.all([
    load("controllers/browser-worker-application.js"), load("domain/browser-session-model.js"),
    load("domain/browser-task-registry.js"), load("domain/session-registry.js"),
    load("drivers/direct/browser-only-native-group.js"), load("drivers/direct/direct-playwright-driver.js"),
    load("services/browser-runtime.js"),
    load("browser-only-opened-site-selection.js", join(release, "packages/mcp-core/dist")),
    load("domain/authorized-site-policy.js"), load("domain/browser-site-grant-registry.js"),
    load("browser-only-inherited-server.js"),
  ]);
  const fromRelease = createRequire(pathToFileURL(join(dist, "server.js")));
  const { chromium } = fromRelease("playwright");
  const fullChromium = await realpath(chromium.executablePath());
  assert.match(fullChromium, /\/playwright-core\/\.local-browsers\/chromium-\d+\//u);
  assert.equal(basename(fullChromium), "chrome");
  // Separate real HTTPS case, before the unrelated synthetic HTML routes.
  const fixtureKey = join(directory, "dnr-fixture-key.pem"), fixtureCert = join(directory, "dnr-fixture-cert.pem");
  await promisify(execFile)("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", fixtureKey, "-out", fixtureCert,
  ], { timeout: 12_000 });
  const [tlsKey, tlsCert] = await Promise.all([readFile(fixtureKey), readFile(fixtureCert)]);
  const pin = createHash("sha256")
    .update(new X509Certificate(tlsCert).publicKey.export({ type: "spki", format: "der" })).digest("base64");
  const counted = { entry: 0, allowed: 0, excluded: 0, blockedHop: 0 };
  dnrUpstream = createServer({ key: tlsKey, cert: tlsCert }, (request, reply) => {
    reply.setHeader("cache-control", "no-store");
    if (request.url === "/entry") {
      counted.entry++;
      reply.writeHead(302, { location: "/allowed" }).end();
    } else if (request.url === "/blocked-hop") {
      counted.blockedHop++;
      reply.writeHead(302, { location: "/excluded" }).end();
    } else if (request.url === "/allowed") {
      counted.allowed++;
      reply.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>DNR fixture</title>" +
        (siteMode ? "<style>html,body{margin:0;background:#ef1510}</style>" : "") +
        (siteMode && start?.desktopProbe === true ? `<div id="pc-proof" style="position:fixed;top:16px;left:16px;width:32px;height:32px;background:#e01e1e"></div>
<input id="pc-input" type="text" aria-label="Synthetic input" style="position:fixed;top:64px;left:32px;width:240px;height:36px">
<script>
const box = document.getElementById("pc-input");
const mark = document.getElementById("pc-proof");
box.addEventListener("focus", () => { mark.style.background = "#1e1ee0"; });
box.addEventListener("input", () => { if (box.value === "x") mark.style.background = "#1ee01e"; });
</script>` : ""));
    } else if (request.url === "/excluded") {
      counted.excluded++;
      reply.writeHead(204).end();
    } else reply.writeHead(404).end();
  });
  dnrUpstream.on("connection", socket => {
    dnrSockets.add(socket);
    socket.once("close", () => { dnrSockets.delete(socket); });
  });
  dnrUpstream.listen(0, "127.0.0.1");
  await within("HTTPS fixture listen", once(dnrUpstream, "listening"));
  mark("HTTPS ready");
  const address = dnrUpstream.address();
  assert.ok(address && typeof address === "object");
  const dnrOrigin = "https://127.0.0.1:" + address.port;
  const paths = ["/entry", "/allowed", "/blocked-hop"];
  // The ordinary policy deliberately recognizes the excluded *fixture* path.
  // Its zero upstream hits must be evidence of the added DNR boundary.
  const dnrSite = new BrowserSitePolicyRegistry([{
    siteId: "synthetic-dnr-document", entryUrl: dnrOrigin + "/entry", allowedOrigins: [dnrOrigin],
    deniedOrigins: [], accessMode: "business-read-only", loginStrategy: "none",
    requestPolicy: { rules: [...paths, "/excluded"].map(pathname => ({
      methods: ["GET"], pathname, navigation: true, resourceTypes: ["document"], frames: ["top"],
    })) },
  }]).require("synthetic-dnr-document");
  assert.equal(isAuthorizedSiteRequestAllowed(dnrSite, {
    origin: dnrOrigin, pathname: "/excluded", method: "GET", queryKeys: [], resourceType: "document",
    frame: "top", navigation: true, semanticPermit: false,
  }), true);
  const config = {
    privateSitePolicies: [dnrSite],
    host: "127.0.0.1", port: 3350, token: siteMode ? start.transport : "synthetic-native-group-runtime", mode: "interactive",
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
  const manifest = { ...browserOnlyNativeGroupManifest(key.toString("base64")),
    permissions: ["tabGroups", "declarativeNetRequest"] };
  assert.deepEqual(Object.keys(manifest).sort(), ["key", "manifest_version", "name", "permissions", "version"]);
  await Promise.all([
    writeFile(join(extension, "manifest.json"), JSON.stringify(manifest)),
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
        "--ignore-certificate-errors-spki-list=" + pin] });
  };
  try { await driver.connect(); }
  catch (error) {
    // Playwright launch errors can contain the entire command line. Keep the
    // classification, not the original browser path, flags or proxy origin.
    const detail = typeof error?.cause?.message === "string" ? error.cause.message : "";
    const reason = detail.includes("error while loading shared libraries") ? "native-dependency-unavailable"
      : /No usable sandbox|Failed to move to new namespace/iu.test(detail) ? "sandbox-unavailable" : "browser-unavailable";
    throw new Error("Fixture Chromium startup failed: " + reason);
  } finally { chromium.launchPersistentContext = launch; }
  assert.equal(launched, 1);
  mark("Chromium connected");
  const browser = driver.currentPage().context();
  const startUrl = "https://navigation.fixture.test/start";
  const detailUrl = "https://navigation.fixture.test/detail";
  const documents = new Map([
    [startUrl, '<!doctype html><title>Start</title><h1>Start</h1><a href="/detail">Open details</a>'],
    [detailUrl, '<!doctype html><title>Detail</title><h1>Detail</h1><div style="height: 3200px"></div>'],
  ]);
  const contextPagesBeforeObserver = siteMode ? new Set(browser.pages()) : null;
  const group = await observeBrowserOnlyNativeGroup(browser, extensionOrigin, lifetime.signal);
  if (!group) throw new Error("Expected the private extension document with site service workers blocked");
  if (contextPagesBeforeObserver) {
    const observers = browser.pages().filter(page => !contextPagesBeforeObserver.has(page) &&
      page.context() === browser && page.url() === extensionOrigin + "/observe.html");
    assert.equal(observers.length, 1, "Expected one new owned native observer");
    const [observer] = observers;
    let signalObserverClose;
    const observerClosed = new Promise(resolve => { signalObserverClose = resolve; });
    if (observer.isClosed()) signalObserverClose();
    else observer.once("close", signalObserverClose);

    let closeAttempts = 0;
    let closeSettled = false;
    let closeFulfilled = false;
    let closeWasEarly = false;
    let closeObservedInFlight = false;
    let signalContextClose;
    const contextClosed = new Promise(resolve => { signalContextClose = resolve; });
    const onContextClose = () => {
      closeWasEarly = closeAttempts === 0;
      closeObservedInFlight = closeAttempts === 1 && !closeSettled;
      signalContextClose();
    };
    browser.once("close", onContextClose);
    const closeContext = browser.close;
    const originalCloseDescriptor = Object.getOwnPropertyDescriptor(browser, "close");
    // Observe the same driver-owned persistent close without changing its return
    // value, consuming its rejection, or sending a second close.
    const watchClose = function (...args) {
      const watching = this === browser && ++closeAttempts === 1;
      if (watching) browserShutdownStep = "browser-context-close";
      const closing = closeContext.apply(this, args);
      if (watching) {
        void closing.then(
          () => {
            closeSettled = true;
            closeFulfilled = true;
            browserShutdownStep = "browser-driver-finalize";
          },
          () => { closeSettled = true; },
        );
      }
      return closing;
    };
    browser.close = watchClose;
    disposeOwnedBrowser = () => {
      observer.off("close", signalObserverClose);
      browser.off("close", onContextClose);
      if (browser.close === watchClose) {
        if (originalCloseDescriptor) Object.defineProperty(browser, "close", originalCloseDescriptor);
        else delete browser.close;
      }
    };
    finishOwnedBrowser = async shutdown => {
      // Lifetime abort already asked to close this exact observer. Join its
      // existing close before requesting the whole-context shutdown.
      browserShutdownStep = "browser-observer-close";
      await observerClosed;
      assert.equal(observer.isClosed(), true);
      mark("owned observer closed before browser shutdown");
      browserShutdownStep = "browser-driver-close";
      await shutdown();
      assert.ok(closeAttempts === 1 && closeFulfilled && !closeWasEarly, "Expected one fulfilled owned persistent Chromium close");
      browserShutdownStep = "browser-context-close-event";
      await contextClosed;
      assert.ok(closeObservedInFlight, "Expected the owned persistent context close event during its close");
    };
  }
  const pages = new Map();
  // Independent extension control document, never the target renderer. In
  // this fixture Chromium may stop acknowledging a Playwright Page.close
  // on a denied document. Keep DNR active until exact closure is observed.
  const closeNative = (control, page, expected, stage = () => {}) => within("close exact native Page", (async () => {
    if (page.isClosed()) return false;
    const closed = once(page, "close");
    stage("native-tab-remove");
    const removed = await control.evaluate(async target => {
      const tab = await globalThis.chrome.tabs.get(target.tabId).catch(() => null);
      if (!tab || tab.id !== target.tabId || tab.windowId !== target.windowId ||
          tab.groupId !== target.groupId) return false;
      await globalThis.chrome.tabs.remove(tab.id);
      return true;
    }, expected);
    assert.equal(removed, true);
    mark("exact native tab remove acknowledged");
    stage("playwright-page-close");
    await closed;
    assert.equal(page.isClosed(), true);
    mark("exact Playwright Page close observed");
    stage("native-tab-absence");
    const absent = await control.evaluate(async target => {
      const own = await globalThis.chrome.tabs.getCurrent();
      const windowTabs = await globalThis.chrome.tabs.query({ windowId: target.windowId });
      return !!own && own.windowId === target.windowId && windowTabs.some(tab => tab.id === own.id) &&
        !windowTabs.some(tab => tab.id === target.tabId);
    }, expected);
    assert.equal(absent, true);
    assert.equal(group.member(page), null);
    return true;
  })());
  if (siteMode) {
    const context = { ownerScope: start.ownerScope, signal: lifetime.signal };
    const active = new BrowserTaskRegistry([], 120_000).create(context);
    const session = createBrowserSession("direct", active.createdAt);
    const scope = Object.freeze({ ownerScope: context.ownerScope, taskId: active.taskId, sessionId: session.sessionId });
    const store = new BrowserSessionRegistry(data);
    await store.save([session], [], [], [active]);
    const localGroup = { ended: group.ended,
      member(remoteId) { const page = pages.get(remoteId); return page ? group.member(page) : null; } };
    runtime = await BrowserRuntime.create(config, () => driver, { browserOnlyPassiveTabs: scope,
      browserOnlyNativeGroup: localGroup });
    await runtime.tabs({ taskId: scope.taskId }, context);
    const control = await browser.newPage();
    await control.goto(group.bindUrl);
    const update = async (removeRuleIds, addRules, expected) => {
      const actual = await control.evaluate(async value => {
        await globalThis.chrome.declarativeNetRequest.updateSessionRules(value);
        return (await globalThis.chrome.declarativeNetRequest.getSessionRules()).sort((a, b) => a.id - b.id);
      }, { removeRuleIds, addRules });
      assert.ok(isDeepStrictEqual(actual, expected), "Expected exact native tab DNR authority");
    };
    let lease;
    let drainOpenedPage;
    let drainOpenedPageStep;
    let desktopTarget;
    let pinnedOperationId;
    const observedRetirement = new Set();
    const traceRetirement = step => {
      if (start.desktopProbe !== true || lifetime.signal.aborted || observedRetirement.has(step)) return;
      observedRetirement.add(step);
      try {
        process.stderr.write("[vm2-native-child-retirement] " + JSON.stringify({ step }) + "\n", () => {});
      } catch { /* Diagnostics cannot interfere with the real operation. */ }
    };
    const observeCancellation = message => {
      // Observe the existing correlated IPC packet only after normal receiver
      // dispatch. Never drive the cancellation or use this as authority.
      if (pinnedOperationId && message?.type === "mcp:browser-only-site-open:cancel" &&
          Object.keys(message).length === 2 && message.operationId === pinnedOperationId) {
        traceRetirement("child-cancel-received");
      }
    };
    const inherited = createBrowserOnlyInheritedWorkerData(config, runtime, scope, lifetime.signal, {
      driver, group: localGroup, viewProfileId: "fixture-linux-b",
      ...(start.desktopProbe === true ? {
        readOwnedPageForDesktop(remoteId, signal, stillCurrent) {
          const target = desktopTarget;
          if (!target || !lease || lifetime.signal.aborted || signal.aborted || !stillCurrent() ||
              Date.now() >= lease.leaseExpiresAtMs || target.remoteId !== remoteId || pages.get(remoteId) !== target.page ||
              target.page.isClosed() || target.page.url() !== dnrOrigin + "/allowed" ||
              group.member(target.page) !== target.membership) return null;
          return target.page;
        },
      } : {}),
      isCurrent(c) {
        const current = !!lease && c.siteId === dnrSite.siteId && c.policyRevision === 1 && c.ownerUserId === scope.ownerScope &&
          c.sessionId === scope.sessionId && c.taskId === scope.taskId && c.registrationId === lease.registrationId &&
          c.runtimeId === lease.runtimeId && c.browserEpoch === lease.browserEpoch && c.attemptId === lease.attemptId &&
          c.slotRevision === lease.slotRevision && c.connectionGeneration === lease.connectionGeneration &&
          c.leaseExpiresAtMs === lease.leaseExpiresAtMs && !lifetime.signal.aborted;
        // The existing decision is unchanged. Retain only its first exact
        // operation privately to correlate observational receive evidence.
        if (start.desktopProbe === true && current) pinnedOperationId ??= c.operationId;
        return current;
      },
      async open(policy, signal, current) {
        assert.equal(policy.siteId, dnrSite.siteId);
        if (!current() || signal.aborted) return null;
        const before = new Set(browser.pages());
        const created = (await driver.newTab(group.bindUrl)).find(tab => tab.current);
        const page = driver.currentPage();
        if (!created?.id || before.has(page)) throw new Error("Expected a newly owned Page, never a focused old tab");
        const remoteId = remoteTabIdFor("direct", created);
        let native;
        let block;
        let installed = false;
        let cleanup;
        let cleanupStep = "retirement-proof";
        let failedStep;
        let nativeClosed = false;
        let rulesCleared = false;
        let runtimeCloseObserved = false;
        const enterNativeStep = step => {
          cleanupStep = step;
          if (runtimeCloseObserved) traceRetirement(step);
        };
        const done = () => cleanup ??= (async () => {
          if (desktopTarget?.page === page) desktopTarget = undefined;
          driver.disablePrivateOrigin(dnrOrigin);
          const cleanupErrors = [];
          const record = error => {
            failedStep ??= cleanupStep;
            reportCleanup(cleanupStep, error);
            cleanupErrors.push(error);
          };
          try {
            cleanupStep = "deny-readback";
            if (installed && !page.isClosed()) {
              enterNativeStep("deny-readback");
              await update([2, 3, 4], [], [block]);
            }
          } catch (error) { record(error); }
          try {
            cleanupStep = "playwright-page-close";
            if (!page.isClosed()) {
              if (native) {
                nativeClosed = await closeNative(control, page, native, enterNativeStep);
              } else {
                enterNativeStep("playwright-page-close");
                await within("close unbound new Page", page.close());
              }
            }
            pages.delete(remoteId);
            cleanupStep = "dnr-clear-readback";
            if (installed && page.isClosed()) {
              enterNativeStep("dnr-clear-readback");
              await update([1, 2, 3, 4], [], []);
              rulesCleared = true;
            }
          } catch (error) { record(error); }
          if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Exact opened Page cleanup failed");
        })();
        // Only the product's returned close callback can acknowledge retirement.
        // Opening cancellation, manual close and process cleanup share done()
        // but may not originate this evidence.
        const closeByRuntime = () => {
          if (runtimeCloseObserved) return done();
          runtimeCloseObserved = true;
          traceRetirement("runtime-close-entered");
          const startedHere = !cleanup && installed && !!native && !page.isClosed() &&
            !lifetime.signal.aborted && process.connected;
          const retirement = done();
          if (!startedHere) publishRuntimeRetirement("already-closing");
          else void retirement.then(
            () => publishRuntimeRetirement(nativeClosed && rulesCleared && page.isClosed() && !pages.has(remoteId)
              ? undefined : "retirement-proof"),
            () => publishRuntimeRetirement(failedStep ?? "retirement-proof"),
          );
          return retirement;
        };
        drainOpenedPage = done;
        drainOpenedPageStep = () => failedStep ?? cleanupStep;
        const cancelNavigation = () => { void done().catch(() => {}); };
        let complete = false;
        let failed;
        try {
          native = await group.bind(page);
          if (!native || !current() || signal.aborted) return null;
          pages.set(remoteId, page);
          const membership = group.member(page);
          if (!membership) return null;
          block = { id: 1, priority: 1, action: { type: "block" },
            condition: { tabIds: [native.tabId], resourceTypes: ["main_frame"] } };
          const allows = paths.map((pathname, index) => ({
            id: 2 + index, priority: 2, action: { type: "allow" }, condition: {
              tabIds: [native.tabId], resourceTypes: ["main_frame"], requestMethods: ["get"],
              urlFilter: "|" + dnrOrigin + pathname + "|", isUrlFilterCaseSensitive: true,
            },
          }));
          await update([], [block, ...allows], [block, ...allows]);
          installed = true;
          await page.setViewportSize(start.desktopProbe === true ? { width: 800, height: 600 } : { width: 16, height: 16 });
          const expires = new Date(lease.leaseExpiresAtMs).toISOString();
          driver.enablePrivateOrigin(dnrOrigin, expires);
          await driver.selectTabByRemoteId(remoteId);
          assert.equal(driver.currentPage(), page);
          driver.setActivePageAllowedOrigins(policy.allowedOrigins, expires);
          driver.setActivePageRequestPolicy(policy);
          // Chromium may have sent an already-started request. Cancellation
          // fences subsequent navigation and retires this exact owned Page.
          signal.addEventListener("abort", cancelNavigation, { once: true });
          if (!current() || signal.aborted || group.member(page) !== membership) return null;
          assert.deepEqual(counted, { entry: 0, allowed: 0, excluded: 0, blockedHop: 0 });
          await driver.navigate({ url: policy.entryUrl }, { signal });
          const remote = (await driver.listTabs()).find(tab => tab.id === created.id);
          assert.equal(driver.currentPage(), page);
          assert.equal(page.url(), dnrOrigin + "/allowed");
          assert.equal(group.member(page), membership);
          assert.deepEqual(counted, { entry: 1, allowed: 1, excluded: 0, blockedHop: 0 });
          assert.ok([...before].every(tab => !tab.isClosed()));
          if (!remote || !current() || signal.aborted) return null;
          // Passive listing and viewer must stay pinned to the group even
          // with the independent extension control document now in focus.
          await within("focus neighboring native Page", control.bringToFront());
          if (!current() || signal.aborted) return null;
          if (start.desktopProbe === true) desktopTarget = Object.freeze({ remoteId, page, membership });
          complete = true;
          return { remote, close: start.desktopProbe === true ? closeByRuntime : done };
        } catch (error) {
          failed = error;
          throw error;
        } finally {
          signal.removeEventListener("abort", cancelNavigation);
          if (!complete) {
            try { await done(); }
            catch (error) { throw new AggregateError(failed ? [failed, error] : [error], "B opening failed during cleanup"); }
          }
        }
      },
    });
    const { listener } = inherited;
    let siteFailure;
    let closeRequested = false;
    const closeFixtureTab = message => {
      if (message?.type !== "fixture:close-exact-phase-tab" || Object.keys(message).length !== 1 ||
          closeRequested || !drainOpenedPage) return;
      closeRequested = true;
      // Only the fixture-owned Page, using its existing exact native cleanup.
      void drainOpenedPage().then(
        () => process.send({ type: "fixture:exact-phase-tab-closed", ok: true }),
        () => process.send({ type: "fixture:exact-phase-tab-closed", ok: false }),
      );
    };
    try {
      listener.listen(0, "127.0.0.1");
      await within("Worker HTTPS fixture bridge", once(listener, "listening"));
      const address = listener.address();
      assert.ok(address && typeof address === "object");
      const observed = once(process, "message");
      process.send({ type: "fixture:ready", pid: process.pid, port: address.port, browserScope: scope, siteOrigin: dnrOrigin });
      const [message] = await within("Pinned B lease", observed);
      assert.equal(message.type, "fixture:site-open:lease");
      assert.equal(message.lease.ownerUserId, scope.ownerScope);
      assert.equal(message.lease.slotId, "auxiliary");
      assert.ok(Date.now() < message.lease.leaseExpiresAtMs);
      lease = Object.freeze(message.lease);
      process.on("message", closeFixtureTab);
      if (start.desktopProbe === true) process.on("message", observeCancellation);
      process.send({ type: "fixture:site-open:bound" });
      if (!lifetime.signal.aborted) await once(lifetime.signal, "abort");
    } catch (error) {
      siteFailure = error;
      throw error;
    } finally {
      process.off("message", observeCancellation);
      process.off("message", closeFixtureTab);
      const errors = [];
      try {
        if (drainOpenedPage) await within("drain exact opened Page", drainOpenedPage());
      } catch (error) { reportCleanup(drainOpenedPageStep?.() ?? "drain-exact-page", error); errors.push(error); }
      try {
        inherited.close();
        listener.closeAllConnections();
        if (listener.listening) await within("Worker operations close", new Promise(resolve => listener.close(resolve)));
      } catch (error) { reportCleanup("worker-listener", error); errors.push(error); }
      if (errors.length) throw new AggregateError(siteFailure ? [siteFailure, ...errors] : errors, "Site-mode cleanup failed");
    }
  } else {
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

  // Exercise the real Chrome request path. The fixed extension document can
  // write session rules for just the native ID returned by this Page's bind.
  const protectedPage = await openOwnedPage(true);
  const native = protectedPage.native;
  const page = protectedPage.page;
  assert.ok(native && native.groupId === first.native.groupId && native.tabId !== neighbor.native.tabId);
  const membership = group.member(page), neighborMembership = group.member(neighbor.page);
  const neighborUrl = neighbor.page.url();
  assert.ok(membership && neighborMembership);
  const dnrTask = { taskId: "task-" + randomUUID(), ownerScopeHash: hashOwnerScope("synthetic-dnr-owner"),
    state: "active", tabIds: [protectedPage.tabId], lifecycleVersion: 2, createdAt: new Date().toISOString(),
    lastActivityAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const dnrGrants = new BrowserSiteGrantRegistry();
  const dnrPending = dnrGrants.createConfirmation(dnrTask, dnrSite, "dnr-fixture");
  const dnrGrant = dnrGrants.confirm(dnrPending.confirmationId, dnrTask, dnrSite, "dnr-fixture");
  // DNR omits main_frame by default if neither resource-type field is supplied.
  const block = { id: 1, priority: 1, action: { type: "block" },
    condition: { tabIds: [native.tabId], resourceTypes: ["main_frame"] } };
  const allows = paths.map((pathname, index) => ({
    id: 2 + index, priority: 2, action: { type: "allow" },
    condition: { tabIds: [native.tabId], resourceTypes: ["main_frame"], requestMethods: ["get"],
      urlFilter: "|" + dnrOrigin + pathname + "|", isUrlFilterCaseSensitive: true },
  }));
  const setRules = async (phase, removeRuleIds, addRules, expected) => {
    mark(phase);
    const actual = await within(phase, control.evaluate(async update => {
      const dnr = globalThis.chrome.declarativeNetRequest;
      await dnr.updateSessionRules(update);
      return (await dnr.getSessionRules()).sort((a, b) => a.id - b.id);
    }, { removeRuleIds, addRules }));
    assert.ok(isDeepStrictEqual(actual, expected), "DNR session rule readback did not match exact scoped intent");
  };
  let navigationBlocked = 0;
  page.on("requestfailed", request => {
    if (request.isNavigationRequest() && request.failure()?.errorText === "net::ERR_BLOCKED_BY_CLIENT") navigationBlocked++;
  });
  const denied = async url => {
    const before = navigationBlocked;
    const completed = await driver.navigate({ url }).then(() => true, () => false);
    assert.equal(completed, false);
    assert.equal(navigationBlocked, before + 1);
  };
  driver.enablePrivateOrigin(dnrOrigin, dnrGrant.expiresAt);
  let dnrFailed;
  try {
    mark("native Page bound");
    await within("select exact Page", driver.selectTabByRemoteId(protectedPage.remoteTabId));
    assert.equal(driver.currentPage(), page);
    assert.equal(group.member(page), membership);
    await setRules("install and read back", [], [block, ...allows], [block, ...allows]);
    mark("allowed navigation");
    assert.equal(group.member(page), membership);
    driver.setActivePageAllowedOrigins(dnrSite.allowedOrigins, dnrGrant.expiresAt);
    driver.setActivePageRequestPolicy(dnrSite);
    assert.equal(await driver.navigate({ url: dnrSite.entryUrl }).then(() => true, () => false), true,
      "Allowed DNR fixture navigation must work through the original authenticated proxy");
    assert.equal(page.url() === dnrOrigin + "/allowed", true);
    assert.deepEqual(counted, { entry: 1, allowed: 1, excluded: 0, blockedHop: 0 });
    mark("excluded redirect");
    await denied(dnrOrigin + "/blocked-hop");
    assert.deepEqual(counted, { entry: 1, allowed: 1, excluded: 0, blockedHop: 1 });

    // Revocation removes only allows. Keep the blocking rule in place until
    // the exact Page is closed, without changing the neighbor's authority.
    await setRules("revoke and read back", allows.map(rule => rule.id), [], [block]);
    await denied(dnrOrigin + "/allowed");
    assert.deepEqual(counted, { entry: 1, allowed: 1, excluded: 0, blockedHop: 1 });
    assert.equal(neighbor.page.url() === neighborUrl, true);
    assert.equal(group.member(neighbor.page), neighborMembership);
    mark("network assertions passed");
  } catch (error) {
    dnrFailed = error;
    throw error;
  } finally {
    driver.disablePrivateOrigin(dnrOrigin);
    const cleanupErrors = [];
    try {
      // End only the fixture's HTTPS connections before asking Chromium to
      // close the blocked Page. The block stays installed until close is proven.
      await stopFixtureHttps();
      mark("fixture HTTPS stopped");
    } catch (error) { cleanupErrors.push(error); }
    try {
      mark("close exact Page");
      if (!dnrFailed) assert.equal(page.isClosed(), false, "The DNR Page must be open before the native close");
      await closeNative(control, page, native);
      assert.equal(page.isClosed(), true);
      await setRules("remove closed Page rules", [block.id, ...allows.map(rule => rule.id)], [], []);
    } catch (error) { cleanupErrors.push(error); }
    if (cleanupErrors.length) {
      throw new AggregateError(dnrFailed ? [dnrFailed, ...cleanupErrors] : cleanupErrors, "DNR fixture cleanup failed");
    }
  }
  assert.equal(group.member(neighbor.page), neighborMembership);
  pages.delete(protectedPage.remoteTabId);
  mark("document boundary complete");

  await browser.route(/^https?:\/\//u, route => {
    const body = documents.get(route.request().url());
    return body === undefined ? route.abort() : route.fulfill({ contentType: "text/html", body });
  });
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
  }
} catch (error) {
  fixtureFailed = error;
  throw error;
} finally {
  lifetime.abort();
  const cleanupErrors = [];
  mark("final cleanup");
  try { await stopFixtureHttps(); }
  catch (error) { reportCleanup("fixture-https", error); cleanupErrors.push(error); }
  let shutdown;
  const beginShutdown = () => shutdown ??= (runtime ? runtime.shutdown() : driver?.close() ?? Promise.resolve());
  try {
    await within("browser shutdown", finishOwnedBrowser ? finishOwnedBrowser(beginShutdown) : beginShutdown());
  } catch (error) {
    // A failed/timed-out observer join still leaves normal cleanup responsible
    // for the browser; initiate it once without extending the failed deadline.
    const failedStep = browserShutdownStep;
    void beginShutdown().catch(() => {});
    reportCleanup(failedStep, error);
    cleanupErrors.push(error);
  } finally {
    try { disposeOwnedBrowser?.(); }
    catch (error) { reportCleanup("browser-shutdown", error); cleanupErrors.push(error); }
  }
  try { await rm(directory, { recursive: true, force: true }); }
  catch (error) { reportCleanup("fixture-files", error); cleanupErrors.push(error); }
  if (cleanupErrors.length) {
    throw new AggregateError(fixtureFailed ? [fixtureFailed, ...cleanupErrors] : cleanupErrors, "Fixture cleanup failed");
  }
  mark("finished");
}
if (!siteMode) console.log("Staged Browser Worker dist: sandboxed native group, navigation, revocation, and DNR document boundary PASS");
