import { execFile, fork } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, it } from "@jest/globals";
import { chromium, type Browser } from "playwright";
import ts from "typescript";

import { openInheritedBWireFixture } from "./browser-only-inherited-b-wire-fixture.js";
import {
  ComposedDesktopProofError, composedDesktopUpgrade, createComposedDesktopWireEvidence,
  fixtureBoundaryCode, proveComposedDesktop,
} from "./browser-only-composed-desktop-fixture.js";
import { createBrowserOnlyDesktopComposition } from "../../../mcp-edge-gateway/src/control-plane/browser-only-desktop-composition.js";
import { BROWSER_ONLY_DESKTOP_SETUP_PATH } from "../../../mcp-edge-gateway/src/control-plane/browser-only-desktop-route.js";
import {
  readBrowserOnlyDesktopOrigin, readBrowserOnlyDesktopSetupSlot,
} from "../../../mcp-edge-gateway/src/control-plane/browser-only-desktop-setup-page.js";
import { DeviceAdminDashboard } from "../../../mcp-edge-gateway/src/control-plane/device-admin-dashboard.js";
import { createBrowserOnlyDesktopIpcSender } from "../../../../packages/mcp-core/src/browser-only-desktop-ipc.js";
import { readBrowserOnlyWorkerFrame } from "../../../mcp-gateway/src/browser/browser-only-worker-frame-client.js";
import { BrowserLiveViewer } from "../../../mcp-edge-gateway/src/control-plane/browser-live-viewer.js";
import { BrowserOnlyViewerConsentAuthority, type BrowserOnlyViewerConsentGrant } from "../../../mcp-edge-gateway/src/control-plane/browser-only-viewer-consent.js";
import { BROWSER_ONLY_VIEWER_WIRE_MEDIA, BROWSER_ONLY_VIEWER_WIRE_RETRY_HEADER } from "../../../mcp-edge-gateway/src/control-plane/browser-only-viewer-wire-protocol.js";
import { fixtureMcpBearer, fixtureMcpRedirectUri, prepareComposedBrowserOnlyConnection, prepareComposedViewerEdge,
  registerFixtureMcpClient } from "../../../mcp-edge-gateway/test/browser-only-composed-viewer-fixture.js";
import { createMcpControlPlane } from "../../../mcp-edge-gateway/src/control-plane/mcp-control-plane.js";
import { EDGE_BUILD_MCP_CATALOG } from "../../../mcp-edge-gateway/src/control-plane/runtime.js";
import { BrowserOnlyEnrollmentRoute, readBrowserOnlyEnrollmentRoutePolicy } from
  "../../../mcp-edge-gateway/src/control-plane/browser-only-enrollment-route.js";
import { BrowserOnlyReadOnlyViewer } from "../../../mcp-edge-gateway/src/control-plane/browser-only-read-only-viewer.js";
import { hasReservedBrowserOnlyNativeTab } from "../../../mcp-edge-gateway/src/control-plane/browser-only-connector.js";
import type { BrowserOnlyViewerSelection } from "../../../mcp-edge-gateway/src/control-plane/browser-only-viewer-consent.js";
import { browserTabResultSchema } from "../../../../packages/mcp-core/src/browser-contracts.js";
import { browserVm2TabRef } from "../../../../packages/mcp-core/src/browser-only-mcp-read-contract.js";
import { createBrowserOnlyPhaseSender } from "../../../../packages/mcp-core/src/browser-only-phase-ipc.js";
import { cancelBrowserOnlySiteOnChild, openBrowserOnlySiteOnChild, hashBrowserOnlySiteOrigin,
  type BrowserOnlyOpenAck, type BrowserOnlyOpenCommand } from "../../../../packages/mcp-core/src/browser-only-site-open.js";
import { createBrowserOnlyPassiveTabsSender, projectBrowserOnlyPassiveTabsBinding } from "../../../../packages/mcp-core/src/browser-only-tabs-ipc.js";
import { createBrowserOnlyInheritedWorkerFrameSource } from "../../../mcp-gateway/src/browser/browser-only-inherited-worker-frame-source.js";
import { BrowserWorkerApplication } from "../../controllers/browser-worker-application.js";
import { BrowserRuntime } from "../../services/browser-runtime.js";
import { DirectPlaywrightDriver } from "../../drivers/direct/direct-playwright-driver.js";
import { BrowserSessionRegistry } from "../../domain/session-registry.js";
import { createBrowserSession } from "../../domain/browser-session-model.js";
import { hashOwnerScope } from "../../domain/browser-task-registry.js";
import type { BrowserWorkerConfig } from "../../config/browser-worker-config.js";
import { jest } from "@jest/globals";

const requiresSiteOpen = process.platform === "linux" && process.env.MCP_TEST_NATIVE_SITE_OPEN === "1";
const taskId = "task-12000000-2000-4000-8000-000000000001";
const tabId = "12000000-2000-4000-8000-000000000021";
const password = "synthetic composed viewer password";
const edgeModules = new URL("../../../mcp-edge-gateway/src/control-plane/", import.meta.url);
const modules = [
  "browser-only-viewer-client", "browser-only-viewer-renderer", "browser-only-viewer-wire-protocol",
];
const pageHtml = (binding: { runtimeId: string; browserEpoch: string; taskId: string; tabId: string }, automaticRetry = false, firstFrameDiagnostics = false) => `<!doctype html><canvas width="2" height="2"></canvas>
<script type="module">
import { createBrowserOnlyViewerWireClient } from "/fixture-assets/browser-only-viewer-client.js";
const canvas = document.querySelector("canvas"), ctx = canvas.getContext("2d");
const lifecycle = new AbortController();
addEventListener("pagehide", () => lifecycle.abort(), { once: true });
const client = createBrowserOnlyViewerWireClient({
  binding: ${JSON.stringify(binding)}, expectedOrigin: location.origin, revoked: lifecycle.signal, continuous: true,
  automaticRetry: ${automaticRetry},
  fetchFrameResponse: ${firstFrameDiagnostics ? `(url, options) => {
    document.body.dataset.firstRequested = "yes";
    return fetch(url, options).then(response => {
      document.body.dataset.firstResponse = "yes";
      return response;
    });
  }` : "fetch.bind(globalThis)"},
  decodeJpeg: ${firstFrameDiagnostics ? `bytes => {
    document.body.dataset.firstDecode = "started";
    return createImageBitmap(new Blob([bytes], {type:"image/jpeg"})).then(frame => {
      document.body.dataset.firstDecode = "finished";
      return frame;
    });
  }` : 'bytes => createImageBitmap(new Blob([bytes], {type:"image/jpeg"}))'},
  paint: image => {
    ctx.drawImage(image, 0, 0);
    document.body.dataset.paintCount = String(Number(document.body.dataset.paintCount || "0") + 1);
    document.body.dataset.state = "painted";
    return true;
  },
  clear: () => { ctx.clearRect(0,0,2,2); document.body.dataset.state = "cleared"; },
});
${firstFrameDiagnostics ? `void client.paintFirstFrame().then(painted => {
  if (!painted) document.body.dataset.firstTerminal = "yes";
}, () => { document.body.dataset.firstTerminal = "yes"; });` : "void client.paintFirstFrame();"}
</script>`;

function toHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else if (value) headers.set(name, value.join(", "));
  }
  return headers;
}

async function send(reply: Response, res: ServerResponse, onBodyWrite?: () => void): Promise<void> {
  if (!reply.body) { res.writeHead(reply.status, Object.fromEntries(reply.headers)); res.end(); return; }
  const reader = reply.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  res.once("close", cancel);
  try {
    res.writeHead(reply.status, Object.fromEntries(reply.headers));
    res.flushHeaders();
    while (!res.destroyed) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const accepted = res.write(chunk.value);
      onBodyWrite?.();
      if (!accepted) await Promise.race([once(res, "drain"), once(res, "close")]);
    }
    res.end();
  } finally { res.removeListener("close", cancel); cancel(); reader.releaseLock(); }
}

async function testOpenSsl(): Promise<string> {
  if (process.platform !== "win32") return "openssl";
  const gitOpenSsl = join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "openssl.exe");
  try { await access(gitOpenSsl); return gitOpenSsl; } catch { return "openssl"; }
}

if (!requiresSiteOpen) it("paints two distinct B screenshots from one grant and drops a retained third after consent-only revoke", async () => {
  const directory = await mkdtemp(join(tmpdir(), "viewer-wire-e2e-"));
  const workerPhase = new AbortController();
  const second = Promise.withResolvers<void>();
  const thirdCaptured = Promise.withResolvers<void>();
  const releaseThird = Promise.withResolvers<void>();
  const thirdReturned = Promise.withResolvers<void>();
  // Test-only milestones: fixed labels/status only, never URLs, headers or bytes.
  const firstFrame = { requested: false, viewerEntered: false, grantAccepted: false,
    captureStarted: false, captureFinished: false, httpStatus: 0, wireResponse: false, bodyWritten: false };
  let browser: Browser | undefined;
  let stopServer = async () => {};
  let runtime: BrowserRuntime | undefined;
  try {
    const keyPath = join(directory, "fixture-key.pem"), certPath = join(directory, "fixture-cert.pem");
    await promisify(execFile)(await testOpenSsl(), [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath,
    ], { timeout: 15_000 });
    const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
    const pin = createHash("sha256").update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");
    const assets = new Map(await Promise.all(modules.map(async name => {
      const code = await readFile(new URL(name + ".ts", edgeModules), "utf8");
      return ["/fixture-assets/" + name + ".js", ts.transpileModule(code, {
        compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext },
      }).outputText] as const;
    })));
    // Trust only the ephemeral loopback certificate in a throwaway Chrome.
    browser = await chromium.launch({ headless: true, args: ["--ignore-certificate-errors-spki-list=" + pin] });
    const source = await browser.newPage({ viewport: { width: 2, height: 2 } });
    await source.setContent('<style>html{background:#ea1010}</style>');
    const page = await browser.newPage();
    let serve = (_req: IncomingMessage, res: ServerResponse) => { res.writeHead(503); res.end(); };
    const server = createServer({ key, cert }, (req, res) => serve(req, res));
    stopServer = async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); };
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected loopback");
    const origin = "https://127.0.0.1:" + addr.port;
    const config: BrowserWorkerConfig = {
      host: "127.0.0.1", port: 3350, token: "x".repeat(32), mode: "interactive", profileMode: "persistent",
      headless: true, taskIdleTtlMs: 120_000, maxPayloadBytes: 1024 * 1024, runtimeDirectory: directory,
      privateDirectory: join(directory, "private"), primaryPrivateSiteId: "fixture",
      primaryPrivateSiteUrl: new URL(origin), privateSitePolicies: [],
      connectTimeoutMs: 5_000, operationTimeoutMs: 5_000, actionTimeoutMs: 1_000, navigationTimeoutMs: 5_000,
      outputMaxBytes: 1024 * 1024, diagnosticTimeoutMs: 10_000, diagnosticRetentionMs: 60_000,
      diagnosticMaxArtifacts: 10, diagnosticMaxEntries: 10,
    };
    const driver = new DirectPlaywrightDriver(config);
    let concurrent = 0;
    let maxConcurrent = 0;
    let ordinal = 0;
    const times: number[] = [];
    const captures = jest.fn(async (signal: AbortSignal) => {
      if (signal.aborted) return null;
      times.push(performance.now());
      const frame = ++ordinal;
      if (frame === 1) firstFrame.captureStarted = true;
      maxConcurrent = Math.max(maxConcurrent, ++concurrent);
      try {
        if (frame === 2) await second.promise;
        if (frame > 1) await source.addStyleTag({
          content: "html{background:" + (frame === 2 ? "#1010ea" : "#10ea10") + "}",
        });
        const jpeg = { data: (await source.screenshot({ type: "jpeg" })).toString("base64"), width: 2, height: 2 };
        if (frame === 1) firstFrame.captureFinished = true;
        if (frame === 3) {
          thirdCaptured.resolve();
          // Deliberately ignore cancellation until after revocation: a stale
          // producer result must not escape the Worker/lane/client fences.
          await releaseThird.promise;
          thirdReturned.resolve();
        }
        return jpeg;
      } finally { concurrent--; }
    });
    jest.spyOn(driver, "connect").mockRejectedValue(new Error("No new browser"));
    jest.spyOn(driver, "newTab").mockRejectedValue(new Error("No new tab"));
    const exactReader = jest.spyOn(driver, "createBrowserOnlyJpegReader").mockImplementation(remote =>
      remote === "source-b" ? { isCurrent: () => !source.isClosed(), read: captures } : null);

    const edge = await prepareComposedViewerEdge(origin, password, taskId, tabId);
    const scope = edge.selection;
    const path = "/viewer/runtime/" + [scope.runtimeId, scope.browserEpoch, taskId, tabId].join("/");
    const now = new Date().toISOString();
    const session = createBrowserSession("direct", now);
    const ownerScope = scope.ownerUserId;
    const tab = {
      tabId, taskId, lifecycle: "persistent" as const, sessionId: session.sessionId, driver: "direct" as const,
      remoteTabId: "source-b", remoteIndex: 0, ownership: "mcp" as const, purpose: "synthetic",
      reusable: false, protected: true, sticky: true, createdAt: now, lastUsedAt: now, url: origin, title: "B",
    };
    await new BrowserSessionRegistry(directory).save([session], [tab], [{
      tabId, sessionId: session.sessionId, driver: tab.driver, remoteTabId: tab.remoteTabId,
      remoteIndex: 0, url: origin, title: "B",
    }], [{
      taskId, ownerScopeHash: hashOwnerScope(ownerScope), state: "active", tabIds: [tabId],
      createdAt: now, lastActivityAt: now, expiresAt: new Date(Date.now() + 120_000).toISOString(), lifecycleVersion: 2,
    }]);
    const passive = { ownerScope, sessionId: session.sessionId, taskId };
    runtime = await BrowserRuntime.create(config, () => driver, { browserOnlyPassiveTabs: passive });
    await runtime.tabs({ taskId }, { ownerScope });
    const workerRuntime = runtime;
    const selectionRecord = "fixture:composed-worker-selection";
    await edge.storage.put(selectionRecord, scope);
    const authority = new BrowserOnlyViewerConsentAuthority({
      origin, storage: edge.storage, ownerOAuth: edge.oauth,
      readCurrentSelection: async tx => !source.isClosed() && edge.lane.ownsSocket(edge.socket)
        ? (await tx.get<typeof scope>(selectionRecord) ?? null) : null,
      runAuthorityMutation: work => edge.lane.runAuthorityMutation(work),
    });
    const owner = await edge.oauth.authenticateViewer(password);
    if (!owner) throw new Error("Expected pinned owner");
    const draft = await authority.prepare(owner);
    if (!draft) throw new Error("Expected exact consent draft");
    const identity = Object.freeze({});
    let legacy = 0;
    let watchRequests = 0;
    const viewer = new BrowserLiveViewer(edge.storage, {
      authenticate: async () => null, credentialVersion: async () => "",
      registerViewerDevice: async () => "", viewerDeviceAuthorized: async () => false,
      blockLegacyRuntime: async () => true, authorizeSource: async () => false,
      frame: async () => { legacy++; return new Response(null, { status: 404 }); },
      browserOnlyWireFrame: async (request, requested) => {
        watchRequests++;
        firstFrame.viewerEntered = true;
        const access = authority.forViewer(request, requested);
        const grant = await access.authenticate();
        if (!grant) return new Response(null, { status: 404 });
        firstFrame.grantAccepted = true;
        const binding = { ...grant, ...passive, viewerSessionRef: grant.sessionRef };
        const worker = new BrowserWorkerApplication(config, workerRuntime, undefined, undefined, {
          clientIdentity: identity, binding, revoked: workerPhase.signal,
          observe: () => !source.isClosed() ? { phase: "view-only-safe" as const, binding } : null,
        });
        return edge.lane.requestBrowserOnlyViewerFrame(requested, access, async (socket, input, signal) => {
          if (socket !== edge.socket || input.tabId !== tabId || input.taskId !== taskId) return null;
          let jpeg: Uint8Array | undefined;
          const ok = await worker.readBrowserOnlyLocalJpeg(identity, signal, image => {
            jpeg = Uint8Array.from(Buffer.from(image.data, "base64")); return true;
          });
          return ok && jpeg ? { socket, requestId: input.requestId, jpeg } : null;
        }, request.signal, { claimGrant: access.claimGrant, phaseRevoked: workerPhase.signal, continuous: true });
      },
    });

    serve = (req, res) => {
      const target = req.url ?? "/";
      const asset = assets.get(target);
      if (asset) { res.writeHead(200, { "content-type": "text/javascript" }); res.end(asset); return; }
      if (target === "/" || (target === path && req.method === "GET")) {
        const route = { runtimeId: scope.runtimeId, browserEpoch: scope.browserEpoch, taskId, tabId };
        res.writeHead(200, { "content-type": "text/html" }); res.end(target === "/" ? "<p>Consent</p>" : pageHtml(route, false, true)); return;
      }
      const request = new Request(origin + target, { method: req.method ?? "GET", headers: toHeaders(req) });
      if (target === path && req.method === "POST") {
        void (async () => {
          let raw = "";
          for await (const chunk of req) {
            raw += chunk.toString();
            if (raw.length > 4096) { res.destroy(); return; }
          }
          const fields = new URLSearchParams(raw);
          if (fields.get("action") === "confirm") {
            const confirmed = await authority.confirm(request, fields.get("operationId") ?? "", fields.get("digest") ?? "", fields.get("password") ?? "");
            res.writeHead(confirmed ? 200 : 403, confirmed ? { "set-cookie": confirmed.setCookie, "content-type": "application/json" } : {});
            res.end(confirmed ? JSON.stringify({ grantId: confirmed.grantId }) : "");
          } else if (fields.get("action") === "revoke") {
            const ok = await authority.revoke(request, fields.get("grantId") ?? "", fields.get("password") ?? "");
            res.writeHead(ok ? 204 : 403); res.end();
          } else { res.writeHead(404); res.end(); }
        })().catch(() => res.destroy());
        return;
      }
      const firstRequest = request.method === "GET" && target === path + "/frame?afterSeq=0" && !firstFrame.requested;
      if (firstRequest) firstFrame.requested = true;
      void viewer.handle(request).then(reply => {
        if (!firstRequest) return send(reply, res);
        firstFrame.httpStatus = reply.status;
        firstFrame.wireResponse = reply.status === 200 && reply.headers.get("content-type") === BROWSER_ONLY_VIEWER_WIRE_MEDIA;
        return send(reply, res, () => { firstFrame.bodyWritten = true; });
      }).catch(() => res.destroy());
    };
    await page.goto(origin);
    type PostResult = { status: number; body: string };
    type PostInput = { path: string; fields: Record<string, string> };
    const post = async ({ path, fields }: PostInput): Promise<PostResult> => {
      const response = await fetch(path, { method: "POST", body: new URLSearchParams(fields) });
      return { status: response.status, body: await response.text() };
    };
    const auth = await page.evaluate<PostResult, PostInput>(post, {
      path, fields: { action: "confirm", operationId: draft.operationId, digest: draft.confirmationDigest, password },
    });
    expect(auth.status).toBe(200);
    const { grantId } = JSON.parse(auth.body) as { grantId: string };
    await page.goto(origin + path);
    const canvas = "document.querySelector('canvas').getContext('2d').getImageData(0,0,1,1).data";
    try {
      const first = await page.waitForFunction(
        `document.body.dataset.paintCount === "1" ? "painted" :
          document.body.dataset.firstTerminal === "yes" ? "terminal" : false`, null, { timeout: 4_000 });
      if (await first.jsonValue() !== "painted") throw new Error("Client stopped before the first B paint");
    } catch {
      const marks = await page.evaluate<{
        requested: boolean; response: boolean; decodeStarted: boolean; decodeFinished: boolean;
      }>(`(() => {
        const marks = document.body.dataset;
        return {
          requested: marks.firstRequested === "yes",
          response: marks.firstResponse === "yes",
          decodeStarted: ["started", "finished"].includes(marks.firstDecode ?? ""),
          decodeFinished: marks.firstDecode === "finished",
        };
      })()`).catch(() => null);
      const missing = !marks ? "browser diagnostics (page unavailable)" :
        !marks.requested ? "client frame request" : !firstFrame.requested ? "loopback frame request" :
        !firstFrame.viewerEntered ? "B viewer entry" : !firstFrame.grantAccepted ? "owner grant" :
        !firstFrame.captureStarted ? "first B capture start" : !firstFrame.captureFinished ? "first B capture completion" :
        !firstFrame.wireResponse ? "accepted wire response" : !firstFrame.bodyWritten ? "first wire bytes" :
        !marks.response ? "browser response" : !marks.decodeStarted ? "first JPEG record" :
        !marks.decodeFinished ? "first JPEG decode" : "first canvas paint";
      throw new Error("Missing " + missing + " (fixture HTTP status: " + (firstFrame.httpStatus || "none") + ")");
    }
    expect(await page.evaluate<number>(canvas + "[0]")).toBeGreaterThan(180);
    expect(await page.evaluate<number>(canvas + "[2]")).toBeLessThan(70);
    second.resolve();
    await page.waitForFunction("document.body.dataset.paintCount === '2'", null, { timeout: 4_000 });
    expect(await page.evaluate<number>(canvas + "[0]")).toBeLessThan(70);
    expect(await page.evaluate<number>(canvas + "[2]")).toBeGreaterThan(180);
    let thirdTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([thirdCaptured.promise, new Promise<never>((_resolve, reject) => {
        thirdTimeout = setTimeout(() => reject(new Error("Expected a retained third capture")), 4_000);
      })]);
    } finally { clearTimeout(thirdTimeout); }
    expect(exactReader).toHaveBeenCalledWith("source-b", expect.any(AbortSignal));
    expect(captures).toHaveBeenCalledTimes(3);
    expect(maxConcurrent).toBe(1);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(100);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(100);
    const revoked = await page.evaluate<PostResult, PostInput>(post, { path, fields: { action: "revoke", grantId, password } });
    expect(revoked.status).toBe(204);
    await page.waitForFunction("document.body.dataset.state === 'cleared'", null, { timeout: 4_000 });
    expect(await page.evaluate(canvas + "[3]")).toBe(0);
    releaseThird.resolve();
    await thirdReturned.promise;
    expect(await page.evaluate("document.body.dataset.paintCount")).toBe("2");
    expect(await page.evaluate(canvas + "[3]")).toBe(0);
    expect(watchRequests).toBe(1);
    expect(captures).toHaveBeenCalledTimes(3);
    expect(edge.lane.ownsSocket(edge.socket)).toBe(true);
    expect(workerPhase.signal.aborted).toBe(false);
    expect(legacy).toBe(0);
  } finally {
    second.resolve();
    releaseThird.resolve();
    workerPhase.abort();
    await runtime?.shutdown();
    await browser?.close();
    await stopServer();
    await rm(directory, { recursive: true, force: true });
  }
});

const linuxIt = process.platform === "linux" ? it : it.skip;

function waitForChildMessage(child: ReturnType<typeof fork>, detail: () => string, waitMs = 15_000,
  matches: (message: unknown) => boolean = () => true): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off("message", receive);
      child.off("exit", exited);
      child.off("error", exited);
    };
    const receive = (message: unknown) => {
      if (!matches(message)) return;
      cleanup();
      resolve(message);
    };
    const exited = () => {
      cleanup();
      reject(new Error("Fixture B worker failed: " + detail()));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Fixture B worker message timed out: " + detail()));
    }, waitMs);
    child.on("message", receive);
    child.once("exit", exited);
    child.once("error", exited);
    if (child.exitCode !== null || child.signalCode !== null) exited();
  });
}

const NATIVE_RETIREMENT_TYPE = "fixture:product-exact-page-retired";
const NATIVE_RETIREMENT_STEPS = new Set([
  "already-closing", "deny-readback", "native-tab-remove", "playwright-page-close",
  "native-tab-absence", "dnr-clear-readback", "retirement-proof",
]);
const NATIVE_CHILD_CLEANUP_STEPS = new Set([
  ...NATIVE_RETIREMENT_STEPS, "drain-exact-page", "worker-listener", "fixture-https", "browser-shutdown", "fixture-files",
  "browser-observer-close", "browser-driver-close", "browser-context-close",
  "browser-driver-finalize", "browser-context-close-event",
]);
const NATIVE_CHILD_CLEANUP_CODES = new Set(["deadline", "assertion", "failed"]);
const NATIVE_RETIREMENT_PROGRESS_PREFIX = "[vm2-native-child-retirement] ";
const NATIVE_RETIREMENT_PROGRESS_STEPS = ["deny-readback", "native-tab-remove", "playwright-page-close",
  "native-tab-absence", "dnr-clear-readback"] as const;

function observeNativeRetirementWire() {
  let operationId: string | undefined;
  let gatewayCancel = false;
  let ipcSend: "not-seen" | "send-entered" | "callback-ok" | "callback-error" = "not-seen";
  let childCancelReceived = false;
  let runtimeCloseEntered = false;
  let nativeStage = -1;
  return {
    arm(id: string | undefined) { operationId = id; },
    gatewayCancel(id: string) {
      if (!operationId || operationId !== id || gatewayCancel) return false;
      gatewayCancel = true;
      return true;
    },
    recordSend() { ipcSend = "send-entered"; },
    recordCallback(error: boolean) { ipcSend = error ? "callback-error" : "callback-ok"; },
    readChildLine(line: string) {
      if (!operationId || !line.startsWith(NATIVE_RETIREMENT_PROGRESS_PREFIX) || line.length > 120) return;
      try {
        const note: unknown = JSON.parse(line.slice(NATIVE_RETIREMENT_PROGRESS_PREFIX.length));
        if (!note || typeof note !== "object" || Array.isArray(note) || Object.keys(note).length !== 1) return;
        const { step } = note as Record<string, unknown>;
        if (step === "child-cancel-received") childCancelReceived = true;
        else if (step === "runtime-close-entered") runtimeCloseEntered = true;
        else nativeStage = Math.max(nativeStage, NATIVE_RETIREMENT_PROGRESS_STEPS.findIndex(name => name === step));
      } catch { /* Diagnostics never change control flow. */ }
    },
    snapshot() {
      return { armed: operationId !== undefined, gatewayCancel, ipcSend, childCancelReceived, runtimeCloseEntered,
        nativeStep: NATIVE_RETIREMENT_PROGRESS_STEPS[nativeStage] ?? "not-seen" };
    },
  };
}

class NativeProductRetirementError extends Error {
  constructor(readonly code: string) { super(code); }
}

// Observe, never request, retirement on the same IPC Child that opened B.
function observeNativeProductRetirement(child: ReturnType<typeof fork>) {
  let revokeStarted = false;
  let result: string | undefined;
  const reported = Promise.withResolvers<void>();
  const record = (outcome: string) => {
    result = outcome;
    reported.resolve();
  };
  const receive = (message: unknown) => {
    if (!message || typeof message !== "object" || Array.isArray(message)) return;
    const packet = message as Record<string, unknown>;
    if (packet.type !== NATIVE_RETIREMENT_TYPE) return;
    if (!revokeStarted) { record("retirement-ack-before-revoke"); return; }
    if (result !== undefined) {
      if (result === "closed") record("retirement-ack-duplicate");
      return;
    }
    const fields = Object.keys(packet).length;
    if (fields === 2 && packet.outcome === "closed") { record("closed"); return; }
    if (fields === 3 && packet.outcome === "failed" && typeof packet.step === "string" &&
        NATIVE_RETIREMENT_STEPS.has(packet.step)) {
      record(packet.step);
      return;
    }
    record("retirement-ack-invalid");
  };
  const exit = () => {
    if (result === undefined || result === "closed") record("retirement-child-exited");
  };
  child.on("message", receive);
  child.once("exit", exit);
  child.once("error", exit);
  child.once("disconnect", exit);
  if (!child.connected || child.exitCode !== null || child.signalCode !== null) exit();
  const requireClosed = () => {
    if (result !== "closed") throw new NativeProductRetirementError(result ?? "retirement-ack-deadline");
  };
  return {
    beginRevocation() { revokeStarted = true; },
    async waitForClosed(waitMs: number) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (result === undefined) try {
        await Promise.race([reported.promise, new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]);
      } finally { clearTimeout(timer); }
      requireClosed();
    },
    requireClosed,
    stop() {
      child.off("message", receive);
      child.off("exit", exit);
      child.off("error", exit);
      child.off("disconnect", exit);
    },
  };
}

function readNativeChildCleanupNote(line: string): Readonly<{ step: string; code: string }> | null {
  const prefix = "[vm2-native-child-cleanup] ";
  if (!line.startsWith(prefix) || line.length > 200) return null;
  try {
    const note: unknown = JSON.parse(line.slice(prefix.length));
    if (!note || typeof note !== "object" || Array.isArray(note) || Object.keys(note).length !== 2) return null;
    const { step, code } = note as Record<string, unknown>;
    return typeof step === "string" && NATIVE_CHILD_CLEANUP_STEPS.has(step) &&
      typeof code === "string" && NATIVE_CHILD_CLEANUP_CODES.has(code) ? { step, code } : null;
  } catch { return null; }
}

if (!requiresSiteOpen) linuxIt("carries the durable B claim into the same IPC child that captures and serves the native Page",
  () => exerciseNativeViewer(false));
if (!requiresSiteOpen) linuxIt("closes and reopens a real Chrome tab without renewing the owner sign-in",
  () => exerciseNativeViewer(true));

// The one official Jammy artifact supplies the source Chrome and the real
// native group. All other jobs keep their existing viewer proofs unchanged.
const NATIVE_COMPOSED_CASE_MS = 95_000;
if (requiresSiteOpen) it("opens the permitted B site from the authenticated MCP request and paints the same live tab",
  () => exerciseNativeViewer(false, true), NATIVE_COMPOSED_CASE_MS);

async function exerciseNativeViewer(automatic: boolean, openFromChat = false): Promise<void> {
  const nativeCaseDeadline = performance.now() + NATIVE_COMPOSED_CASE_MS;
  const directory = await mkdtemp(join(tmpdir(), "viewer-inherited-e2e-"));
  const keyPath = join(directory, "key.pem"), certPath = join(directory, "cert.pem");
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const nextHeld = Promise.withResolvers<void>();
  const nextRelease = Promise.withResolvers<void>();
  const heldDrained = Promise.withResolvers<void>();
  let chrome: Browser | undefined;
  let child: ReturnType<typeof fork> | undefined;
  let stopObservingRetirement: (() => void) | undefined;
  const retirementWire = observeNativeRetirementWire();
  const childCleanupNotes = new Map<string, Readonly<{ step: string; code: string }>>();
  let bridge: Awaited<ReturnType<typeof openInheritedBWireFixture>> | undefined;
  let stopServer = async () => {};
  const phaseLifetime = new AbortController();
  let proofStage = "fixture startup";
  class NativeFixtureWorkerExitError extends Error {
    constructor(readonly code: "child-exit-not-clean" | "child-cleanup-deadline-exceeded" | "child-exit-unconfirmed") {
      super(code);
    }
  }
  let primaryFailure: Error | undefined;
  const previewDirectory = openFromChat ? process.env.MCP_TEST_NATIVE_VIEWER_PREVIEW_DIR : undefined;
  let previewPng: string | null = null;
  try {
    await promisify(execFile)(await testOpenSsl(), [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath,
    ], { timeout: 15_000 });
    const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
    const pin = createHash("sha256").update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");
    let serve = (_req: IncomingMessage, res: ServerResponse) => { res.writeHead(503); res.end(); };
    const server = createServer({ key, cert }, (req, res) => serve(req, res));
    stopServer = async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); };
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected loopback listener");
    const origin = "https://127.0.0.1:" + addr.port;
    const assets = new Map(await Promise.all(modules.map(async name => {
      const code = await readFile(new URL(name + ".ts", edgeModules), "utf8");
      return ["/fixture-assets/" + name + ".js", ts.transpileModule(code, {
        compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext },
      }).outputText] as const;
    })));
    chrome = await chromium.launch({ headless: true, args: ["--ignore-certificate-errors-spki-list=" + pin],
      ...(openFromChat ? { chromiumSandbox: true, executablePath: chromium.executablePath() } : {}),
    });
    const context = await chrome.newContext();
    const page = await context.newPage();
    const transport = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    type Ready = { type: string; pid: number; port: number; selection?: {
      ownerScope: string; taskId: string; tabId: string; selectionRevision: number;
    }; browserScope?: { ownerScope: string; taskId: string; sessionId: string }; siteOrigin?: string };
    const running: { worker?: ReturnType<typeof fork>; observed?: Ready } = {};
    const wire = bridge = await openInheritedBWireFixture(server, origin, cert);
    const edge = await prepareComposedBrowserOnlyConnection(origin, password, async ownerScope => {
      const fixture = openFromChat ? "browser-only-native-tab-group-artifact.mjs" : "browser-only-inherited-worker-child.ts";
      const env: NodeJS.ProcessEnv = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: "0" };
      if (openFromChat) { delete env.NODE_OPTIONS; delete env.NODE_PATH; }
      const worker = fork(fileURLToPath(new URL(fixture, import.meta.url)), openFromChat ? ["--fixture-site-open"] : [], {
        execArgv: openFromChat ? [] : ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"],
        ...(openFromChat ? { env } : {}),
      });
      child = running.worker = worker;
      let detail = "";
      let cleanupNoteTail = "";
      worker.stderr?.on("data", data => {
        const chunk = String(data);
        detail = (detail + chunk).slice(-2_000);
        if (!openFromChat) return;
        const lines = (cleanupNoteTail + chunk).split("\n");
        const pending = lines.pop() ?? "";
        cleanupNoteTail = pending.length <= 200 ? pending : "oversize-cleanup-line";
        for (const line of lines) {
          retirementWire.readChildLine(line);
          const note = readNativeChildCleanupNote(line);
          if (note) childCleanupNotes.set(note.step + ":" + note.code, note);
        }
      });
      expect(await waitForChildMessage(worker, () => detail)).toEqual({ type: "fixture:awaiting-start" });
      const readiness = waitForChildMessage(worker, () => detail, openFromChat ? 45_000 : 15_000);
      worker.send(openFromChat ? { ownerScope, transport, desktopProbe: true } :
        { directory: join(directory, "worker"), ownerScope, taskId, tabId, transport });
      running.observed = await readiness as Ready;
    }, wire.edgeSocket, openFromChat);
    const { worker, observed: ready } = running;
    if (!worker || !ready) throw new Error("Expected the native Worker before acquiring the timed B lease");
    const approved = edge.lease;
    expect(ready.type).toBe("fixture:ready");
    expect(ready.pid).not.toBe(process.pid);
    const channel = {
      origin: "http://127.0.0.1:" + ready.port, transportBearer: transport, maxPayloadBytes: 384 * 1024,
    };
    expect(await readBrowserOnlyWorkerFrame(channel, {
      grantId: crypto.randomUUID(), requestId: crypto.randomUUID(), signal: new AbortController().signal, isCurrent: () => true,
    })).toBeNull(); // Worker with IPC open is still OFF without the exact claimed grant.
    if (openFromChat) {
      const physicalRetirement = observeNativeProductRetirement(worker);
      stopObservingRetirement = physicalRetirement.stop;
      proofStage = "protected B owner setup";
      const pinned = ready.browserScope;
      if (!pinned || pinned.ownerScope !== approved.ownerUserId || !ready.siteOrigin ||
          !/^https:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u.test(ready.siteOrigin)) {
        throw new Error("Expected exactly the isolated native child's owner, scope and HTTPS fixture");
      }
      const siteOrigin = new URL(ready.siteOrigin);
      if (siteOrigin.origin !== ready.siteOrigin) throw new Error("Expected canonical loopback origin");
      const pinReady = waitForChildMessage(worker, () => "B lease binding");
      worker.send({ type: "fixture:site-open:lease", lease: approved });
      expect(await pinReady).toEqual({ type: "fixture:site-open:bound" });
      const siteId = "synthetic-dnr-document", setupPath = "/setup/vm2";
      const clientId = await registerFixtureMcpClient(edge.oauth, origin);
      edge.config.MCP_BROWSER_ONLY_SITE_OPEN_ENABLED = "true";
      edge.config.MCP_BROWSER_ONLY_MCP_READ_ENABLED = "true";
      edge.config.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY = JSON.stringify({
        version: 1, revision: 1, clientId, redirectUri: fixtureMcpRedirectUri,
        sites: [{ siteId, origin: siteOrigin.origin, mcpRead: true }],
      });
      const setup = new BrowserOnlyEnrollmentRoute(edge.storage, {
        authenticate: value => edge.oauth.authenticateViewer(value),
        credentialVersion: () => edge.oauth.viewerCredentialVersion(),
        runBrowserOnlyAuthorityMutation: work => edge.lane.runAuthorityMutation(work),
      }, () => readBrowserOnlyEnrollmentRoutePolicy(edge.config));
      let setupCookie = "";
      const postSetup = (fields: Record<string, string>) => setup.handle(new Request(origin + setupPath, {
        method: "POST", headers: { origin, "sec-fetch-site": "same-origin", cookie: setupCookie },
        body: new URLSearchParams(fields),
      }));
      const login = await postSetup({ action: "login", owner_password: password });
      expect(login.status).toBe(303);
      setupCookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      if (!setupCookie) throw new Error("Expected the actual setup owner cookie");
      const confirmSite = async (revoke = false) => {
        const decision = await postSetup({ action: revoke ? "begin_sites_revoke" : "begin_sites" });
        expect(decision.status).toBe(200);
        const form = await decision.text();
        if (!revoke) {
          expect(form).toContain(siteId);
          expect(form).toContain(siteOrigin.origin);
        }
        const field = (name: string) => {
          const value = new RegExp('name="' + name + '" value="([^"]+)"', "u").exec(form)?.[1];
          if (!value) throw new Error("Expected setup decision field " + name);
          return value;
        };
        const operationId = field("operation_id");
        if (revoke) {
          retirementWire.arm(accepted?.command.operationId);
          physicalRetirement.beginRevocation();
        }
        const confirmation = await postSetup({
          action: revoke ? "confirm_sites_revoke" : "confirm_sites",
          operation_id: operationId, confirmation_digest: field("confirmation_digest"), owner_password: password,
        });
        expect(confirmation.status).toBe(303);
        const observed = confirmation.headers.get("location");
        const expected = setupPath + "?" + new URLSearchParams({ action: "sites", operation_id: operationId });
        if (observed !== expected) throw new Error("Expected exact site-decision readback");
        // Models the browser following a relative 303 from the same-origin setup form.
        const readback = await setup.handle(new Request(origin + observed, {
          headers: { "sec-fetch-site": "same-origin", cookie: setupCookie },
        }));
        expect(readback.status).toBe(200);
        expect(await readback.text()).toContain(revoke ? "Autorização de navegação revogada" : "Autorização de navegação registrada");
      };

      const originSha256 = await hashBrowserOnlySiteOrigin(siteOrigin.origin);
      const binding = { ownerUserId: pinned.ownerScope, sessionId: pinned.sessionId, taskId: pinned.taskId };
      let accepted: { command: BrowserOnlyOpenCommand; ack?: BrowserOnlyOpenAck } | undefined;
      let openings = 0;
      const matches = (command: BrowserOnlyOpenCommand) => worker.connected && !phaseLifetime.signal.aborted &&
        command.ownerUserId === binding.ownerUserId && command.sessionId === binding.sessionId &&
        command.taskId === binding.taskId && command.registrationId === approved.registrationId &&
        command.runtimeId === approved.runtimeId && command.browserEpoch === approved.browserEpoch &&
        command.slotRevision === approved.slotRevision && command.siteId === siteId && command.policyRevision === 1 &&
        command.connectionGeneration === approved.connectionGeneration && command.attemptId === approved.attemptId &&
        command.originSha256 === originSha256 && command.leaseExpiresAtMs === approved.leaseExpiresAtMs &&
        Date.now() < approved.leaseExpiresAtMs;
      const source = createBrowserOnlyInheritedWorkerFrameSource(worker, channel, grant => {
        const opened = accepted;
        return !!opened?.ack && matches(opened.command) && grant.tabId === opened.ack.tabId &&
          grant.selectionRevision === opened.ack.selectionRevision;
      });
      const phase = createBrowserOnlyPhaseSender(worker, phaseLifetime.signal, request => {
        const opened = accepted;
        return !!opened?.ack && matches(opened.command) &&
          JSON.stringify(request.binding) === JSON.stringify(projectBrowserOnlyPassiveTabsBinding(opened.command)) &&
          request.tabId === opened.ack.tabId && request.selectionRevision === opened.ack.selectionRevision;
      });
      const tabs = createBrowserOnlyPassiveTabsSender(worker, phaseLifetime.signal, requested => {
        const opened = accepted;
        return !!opened?.ack && matches(opened.command) &&
          JSON.stringify(requested) === JSON.stringify(projectBrowserOnlyPassiveTabsBinding(opened.command));
      });
      const desktopInputs = createBrowserOnlyDesktopIpcSender(worker, phaseLifetime.signal);
      if (!source || !phase || !tabs || !desktopInputs) throw new Error("Expected actual scoped B child IPC");
      phaseLifetime.signal.addEventListener("abort", () => source.close(), { once: true });
      let invalidateProofOnFrame = false;
      let liveReadProof = true;
      let sawCapturedFrame = false;
      await wire.mountProductPeer({
        lifetime: phaseLifetime.signal, binding,
        worker: { signal: phaseLifetime.signal,
          async read(...args) {
            const reply = await source.read(...args);
            if (invalidateProofOnFrame && reply) {
              invalidateProofOnFrame = false;
              sawCapturedFrame = true;
              liveReadProof = false;
            }
            return reply;
          },
          observePhase: (request, signal, check) => check() ? phase.observe(request, signal) : Promise.resolve(null),
          listTabs: (request, signal, check) => check() ? tabs.read(request, signal) : Promise.resolve(null),
          desktopInput: async (request, signal, current) => desktopInputs.send(request, signal, current) },
        authorizeTabs: opened => opened.command === accepted?.command && matches(opened.command),
        site: {
          authorizeOpen: matches,
          async open(command, signal) {
            openings++;
            const selected: NonNullable<typeof accepted> = { command };
            accepted = selected;
            const ack = await openBrowserOnlySiteOnChild(worker, command, signal);
            if (ack && accepted === selected) selected.ack = ack;
            return ack;
          },
          cancel(operationId) {
            if (accepted?.command.operationId === operationId) accepted = undefined;
            // Wrap only the first matching real cancellation. The shared
            // helper keeps the same IPC packet, callback, and return value.
            const link: Parameters<typeof cancelBrowserOnlySiteOnChild>[0] = retirementWire.gatewayCancel(operationId) ? {
              get connected() { return worker.connected; },
              on: (event, listener) => worker.on(event, listener),
              off: (event, listener) => worker.off(event, listener),
              send(message, callback) {
                retirementWire.recordSend();
                if (!callback) return worker.send(message);
                return worker.send(message, error => {
                  retirementWire.recordCallback(!!error);
                  callback(error);
                });
              },
            } : worker;
            cancelBrowserOnlySiteOnChild(link, operationId);
          },
          authorizeFrame: (_grant, opened) => opened.command === accepted?.command && matches(opened.command),
          authorizeDesktop: (_request, opened) => opened.command === accepted?.command && matches(opened.command),
        },
      }, message => edge.lane.receiveBrowserOnlyMessage(edge.socket, message), approved);

      const watcher = new BrowserOnlyReadOnlyViewer({ origin, storage: edge.storage, lane: edge.lane, readProfile: () => "fixture-linux-b" });
      let legacy = 0;
      const control = createMcpControlPlane({
        ...EDGE_BUILD_MCP_CATALOG, authenticator: edge.oauth,
        execution: { getGeneration: () => null, isReady: () => true,
          execute: async () => { legacy++; throw new Error("B must never use legacy execution"); } },
        blockLegacyBrowserTab: id => hasReservedBrowserOnlyNativeTab(edge.storage, id),
        browserOnlyOpen: async (input, principal, request) => {
          const opened = await edge.lane.requestBrowserOnlyOwnerOpen(input.operationId, input.siteId, request.signal,
            principal, (tx, expected) => edge.oauth.authenticatePinnedBrowserOnlyClient(request, tx, expected));
          if (!opened) return null;
          const viewerUrl = await watcher.link(opened.receipt);
          return { tab: viewerUrl ? { ...opened.tab, viewerUrl } : opened.tab };
        },
      });
      const input = { browserMode: "browser-only", siteId, operationId: crypto.randomUUID() };
      const rpc = (method: string, params?: unknown, auth?: string) => control.handle(new Request(origin + "/mcp", {
        method: "POST", headers: auth ? { authorization: "Bearer " + auth } : {},
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
      }));
      const call = (args: unknown, auth?: string) => rpc("tools/call", { name: "browser_open", arguments: args }, auth);

      const preConsent = await fixtureMcpBearer(edge.oauth, origin, password, clientId);
      const listed = await (await rpc("tools/list", undefined, preConsent)).json() as {
        result?: { tools?: Array<{ name: string; inputSchema?: { anyOf?: unknown[]; oneOf?: unknown[] } }> };
      };
      const schema = listed.result?.tools?.find(tool => tool.name === "browser_open")?.inputSchema;
      expect(schema?.anyOf ?? schema?.oneOf).toEqual(expect.arrayContaining([expect.objectContaining({
        additionalProperties: false, required: expect.arrayContaining(["browserMode", "siteId", "operationId"]),
        properties: expect.objectContaining({ browserMode: expect.objectContaining({ const: "browser-only" }) }),
      })]));
      expect((await call(input)).status).toBe(401);
      expect(await (await call(input, preConsent)).json()).toHaveProperty("error");
      expect(openings).toBe(0);
      expect(await edge.lane.readBrowserOnlyOpenedSite(edge.storage)).toBeNull();
      await confirmSite();
      // OAuth iat uses integer seconds; ensure the freshly issued credential
      // cannot predate the observed decision within the same second.
      await new Promise<void>(resolve => setTimeout(resolve, 1_001 - (Date.now() % 1_000)));
      const bearer = await fixtureMcpBearer(edge.oauth, origin, password, clientId);
      expect(await (await call({ ...input, siteId: "not-configured" }, bearer)).json()).toHaveProperty("error");
      expect(await (await call({ ...input, url: origin }, bearer)).json()).toHaveProperty("error");
      expect(openings).toBe(0);

      proofStage = "authenticated chat → Gateway → native Chromium";
      const response = await (await call(input, bearer)).json() as { result?: { structuredContent?: unknown } };
      const tab = browserTabResultSchema.parse(response.result?.structuredContent).tab;
      expect(tab).toMatchObject({ taskId: pinned.taskId, purpose: siteId, ownership: "mcp", title: "DNR fixture" });
      const receipt = await edge.lane.readBrowserOnlyOpenedSite(edge.storage);
      expect(tab.tabId).toBe(browserVm2TabRef(input.operationId));
      expect(receipt).toMatchObject({ operationId: input.operationId, leaseExpiresAtMs: approved.leaseExpiresAtMs });
      const mcpReadRequest = new Request(origin + "/mcp", { headers: { authorization: "Bearer " + bearer } });
      const mcpReadPrincipal = await edge.oauth.authenticate(mcpReadRequest);
      const verifyMcpReader = (tx: Parameters<typeof edge.oauth.authenticatePinnedBrowserOnlyClient>[1],
        expected: Parameters<typeof edge.oauth.authenticatePinnedBrowserOnlyClient>[2]) =>
        liveReadProof ? edge.oauth.authenticatePinnedBrowserOnlyClient(mcpReadRequest, tx, expected) : Promise.resolve(null);
      const readTabs = (selector = input.operationId) =>
        edge.lane.requestBrowserOnlyOwnerTabs(selector, mcpReadRequest.signal, mcpReadPrincipal, verifyMcpReader,
          stillLive => stillLive());
      expect(await readTabs(crypto.randomUUID())).toBe(false);
      const staleRequest = new Request(origin + "/mcp", { headers: { authorization: "Bearer " + preConsent } });
      const stalePrincipal = await edge.oauth.authenticate(staleRequest);
      expect(await edge.lane.requestBrowserOnlyOwnerTabs(input.operationId, staleRequest.signal, stalePrincipal,
        (tx, expected) => edge.oauth.authenticatePinnedBrowserOnlyClient(staleRequest, tx, expected),
        stillLive => stillLive())).toBe(false);
      expect(await readTabs()).toBe(true);
      const captureId = crypto.randomUUID();
      let emissionCount = 0;
      const capture = (id = captureId) => edge.lane.requestBrowserOnlyOwnerScreenshot(input.operationId, id, "fixture-linux-b",
        mcpReadRequest.signal, mcpReadPrincipal, verifyMcpReader, (jpeg, stillLive) => {
          if (!stillLive()) return false;
          expect(jpeg.subarray(0, 2)).toEqual(Uint8Array.of(255, 216));
          emissionCount++;
          return true;
        });
      expect(await capture()).toBe(true);
      expect(await capture()).toBe(false);
      expect(emissionCount).toBe(1);
      // Hold the last client proof invalid after the native worker has
      // produced a frame, before it can cross the release fence.
      const uncertainId = crypto.randomUUID();
      invalidateProofOnFrame = true;
      expect(await capture(uncertainId)).toBe(false);
      expect(sawCapturedFrame).toBe(true);
      expect(emissionCount).toBe(1);
      liveReadProof = true;
      expect(await capture(uncertainId)).toBe(false);
      expect(openings).toBe(1);
      expect(await (await call(input, bearer)).json()).toHaveProperty("error");
      expect(openings).toBe(1);
      const url = origin + "/viewer/runtime/" + [approved.runtimeId, approved.browserEpoch, pinned.taskId, tab.tabId]
        .map(encodeURIComponent).join("/");
      expect(tab.viewerUrl).toBe(url);
      expect(tab.viewerUrl).not.toContain(receipt!.tabId);

      proofStage = "canonical Viewer → phase/frames → two Chromium watch sessions";
      const desktopConfig = Object.assign(edge.config, {
        MCP_BROWSER_ONLY_DESKTOP_CONTROL_ENABLED: "true",
        MCP_BROWSER_ONLY_WATCH_ENABLED: "true",
      });
      const desktopEvidence = createComposedDesktopWireEvidence();
      const desktop = createBrowserOnlyDesktopComposition({
        origin, lane: edge.lane, store: edge.storage,
        enabled: () => readBrowserOnlyDesktopOrigin(desktopConfig) === origin,
        readProtectedSetupSlot: () => readBrowserOnlyDesktopSetupSlot(desktopConfig),
        setup: new DeviceAdminDashboard(edge.storage, {
          authenticate: value => edge.oauth.authenticateViewer(value),
          credentialVersion: () => edge.oauth.viewerCredentialVersion(),
          devices: async () => [],
        }, "vm2-connection"),
        readWatchEligibility: async (tx, request, scope) => {
          const eligible = await watcher.readDesktopWatchEligibility(tx, request, scope);
          desktopEvidence.watch = eligible ? "allowed" : "denied";
          return eligible;
        },
      });
      const desktopBridge = composedDesktopUpgrade(desktop, desktopEvidence);
      const upgradeDesktop: typeof desktopBridge.upgrade = (req, socket, head) =>
        desktopBridge.upgrade(req, socket, head);
      server.on("upgrade", upgradeDesktop);
      const stopHttps = stopServer;
      stopServer = async () => {
        server.off("upgrade", upgradeDesktop);
        try { await desktopBridge.close(); } finally { await stopHttps(); }
      };
      const viewer = new BrowserLiveViewer(edge.storage, {
        authenticate: async () => null, credentialVersion: async () => "", registerViewerDevice: async () => "",
        viewerDeviceAuthorized: async () => false, blockLegacyRuntime: async () => true, authorizeSource: async () => false,
        frame: async () => { legacy++; return new Response(null, { status: 404 }); },
        browserOnlyPage: (request, scope) => watcher.page(request, scope, desktop.enabled()),
        browserOnlyWireFrame: (request, scope) => watcher.frame(request, scope),
      });
      serve = (req, res) => {
        const requestLifetime = new AbortController();
        res.once("close", () => requestLifetime.abort());
        void (async () => {
          const method = req.method ?? "GET";
          let body = "";
          if (method === "POST") {
            req.setEncoding("utf8");
            for await (const chunk of req) {
              body += String(chunk);
              if (Buffer.byteLength(body) > 4096) throw new Error("Fixture request too large");
            }
          }
          const request = new Request(origin + (req.url ?? "/"), {
            method, headers: toHeaders(req), signal: requestLifetime.signal, ...(method === "POST" ? { body } : {}),
          });
          const reply = new URL(request.url).pathname === BROWSER_ONLY_DESKTOP_SETUP_PATH
            ? await desktop.setup(request) : await viewer.handle(request);
          if (!res.destroyed) await send(reply, res); else await reply.body?.cancel();
        })().catch(() => res.destroy());
      };
      const mobile = await chrome.newContext({ viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true });
      const mobilePage = await mobile.newPage();
      const viewers = [page, mobilePage];
      const readPixel = (watchPage: typeof page) => watchPage.locator("#vm2-image").evaluate(canvas => {
        const CanvasElement = canvas.ownerDocument.defaultView?.HTMLCanvasElement;
        if (!CanvasElement || !(canvas instanceof CanvasElement)) return null;
        const context = canvas.getContext("2d");
        return context ? Array.from(context.getImageData(0, 0, 1, 1).data) : null;
      });
      const signIn = async (watchPage: typeof page) => {
        await watchPage.goto(url);
        await watchPage.locator('input[name="owner_password"]').fill(password);
        const submitted = watchPage.waitForResponse(reply => reply.url() === url && reply.request().method() === "POST");
        await watchPage.getByRole("button", { name: "Acompanhar ao vivo" }).click();
        expect((await submitted).status()).toBe(303);
        expect(watchPage.url()).toBe(url);
        await watchPage.getByRole("status").filter({ hasText: /^Ao vivo · somente visualização$/u })
          .waitFor({ state: "visible", timeout: 8_000 });
        const pixel = await readPixel(watchPage);
        expect(pixel?.[0]).toBeGreaterThan(155);
        expect(pixel?.[2]).toBeLessThan(85);
      };
      // Avoid a racing second sign-in against the owner's persistent attempt
      // budget. Both independently authenticated surfaces remain open together.
      await signIn(page);
      await signIn(mobilePage);
      const mobileControlUrl = new URL(mobilePage.url());
      mobileControlUrl.pathname += "/desktop";
      expect(await mobilePage.evaluate(async endpoint => {
        const response = await fetch(endpoint, { method: "POST" });
        return response.status;
      }, mobileControlUrl.href)).toBe(404);
      if (previewDirectory) previewPng = await page.locator("#vm2-image").evaluate(image => {
        const CanvasElement = image.ownerDocument.defaultView?.HTMLCanvasElement;
        if (!CanvasElement || !(image instanceof CanvasElement)) return null;
        const preview = image.ownerDocument.createElement("canvas");
        preview.width = preview.height = 2;
        const context = preview.getContext("2d");
        if (!context) return null;
        context.drawImage(image, 0, 0, 2, 2);
        return preview.toDataURL("image/png");
      });
      proofStage = "owner-authorized PC click/type → actual B Child → same mobile canvas";
      await proveComposedDesktop(page, mobilePage, url, password, {
        wire: desktopEvidence,
        live: () => ({
          leaseCurrent: Date.now() < approved.leaseExpiresAtMs,
          connectorCurrent: edge.lane.ownsSocket(edge.socket),
          nativeIpcConnected: worker.connected === true,
        }),
      });
      proofStage = "revocation clears the same two authorized surfaces";
      await confirmSite(true);
      expect(await edge.lane.readBrowserOnlyOpenedSite(edge.storage)).toBeNull();
      expect(await readTabs()).toBe(false);
      expect(await capture(crypto.randomUUID())).toBe(false);
      expect(await watcher.link(receipt!)).toBeNull();
      for (const tabId of [tab.tabId, receipt!.tabId]) {
        expect(await (await rpc("tools/call", {
          name: "browser_screenshot", arguments: { tabId },
        }, bearer)).json()).toMatchObject({ error: { data: { code: "BROWSER_ONLY_OPERATION_UNAVAILABLE" } } });
      }
      const [surfacesCleared, exactNativePageRetired] = await Promise.allSettled([
        Promise.all(viewers.map(async watchPage => {
          await watchPage.getByRole("status").filter({ hasText: /^Visualização encerrada$/u })
            .waitFor({ state: "visible", timeout: 5_000 });
          expect((await readPixel(watchPage))?.[3]).toBe(0);
        })),
        physicalRetirement.waitForClosed(Math.max(1, Math.min(5_000,
          Math.floor(nativeCaseDeadline - performance.now()) - 1_000))),
      ]);
      if (surfacesCleared.status === "rejected") throw surfacesCleared.reason;
      if (exactNativePageRetired.status === "rejected") throw exactNativePageRetired.reason;
      physicalRetirement.requireClosed();
      expect(legacy).toBe(0);
    } else {
    const keySelection = "fixture:actual-child-selection";
    expect(ready.selection).toMatchObject({ ownerScope: approved.ownerUserId, taskId, tabId });
    if (!ready.selection) throw new Error("Expected the existing fixture selection");
    const scope: BrowserOnlyViewerSelection = { ...approved, taskId, tabId, selectionRevision: ready.selection.selectionRevision };
    await edge.storage.put(keySelection, scope);
    proofStage = "authorized viewer";
    const automaticSelection = { selection: scope, profileId: "fixture-linux-b", keyVersion: 1,
      keyFingerprint: edge.keyFingerprint, phase: "view-only-safe" as const };
    type SelectionReader = ConstructorParameters<typeof BrowserOnlyViewerConsentAuthority>[0]["readCurrentSelection"];
    const readCurrentSelection: SelectionReader = async tx => {
      if (!edge.lane.ownsSocket(edge.socket) || child?.connected !== true) return null;
      return await tx.get<typeof scope>(keySelection) ?? null;
    };
    const authority = new BrowserOnlyViewerConsentAuthority({
      origin, storage: edge.storage, ownerOAuth: edge.oauth, readCurrentSelection,
      runAuthorityMutation: work => edge.lane.runAuthorityMutation(work),
      ...(automatic ? { automatic: { async readAuthorizedSelection(tx: Parameters<SelectionReader>[0]) {
        const selection = await readCurrentSelection(tx);
        return selection ? { ...automaticSelection, selection } : null;
      } } } : {}),
    });
    const owner = await edge.oauth.authenticateViewer(password);
    if (!owner) throw new Error("Expected the fixture owner");
    const grantViewPath = "/viewer/runtime/" + [scope.runtimeId, scope.browserEpoch, scope.taskId, scope.tabId].join("/");
    let leaseSignal: AbortSignal | undefined;
    let captures = 0;
    let legacy = 0;
    let signIns = 0;
    const automaticGrants: BrowserOnlyViewerConsentGrant[] = [];
    wire.mount(worker, channel, candidate => candidate.ownerUserId === scope.ownerUserId &&
      candidate.registrationId === scope.registrationId && candidate.connectionGeneration === scope.connectionGeneration &&
      candidate.slotRevision === scope.slotRevision && candidate.selectionRevision === scope.selectionRevision &&
      candidate.runtimeId === scope.runtimeId && candidate.browserEpoch === scope.browserEpoch &&
      candidate.attemptId === scope.attemptId && candidate.taskId === scope.taskId && candidate.tabId === scope.tabId,
    async () => {
      if (++captures === 2) { held.resolve(); await release.promise; heldDrained.resolve(); }
      if (captures === 4) { nextHeld.resolve(); await nextRelease.promise; }
    });
    const viewer = new BrowserLiveViewer(edge.storage, {
      authenticate: async () => null, credentialVersion: async () => "", registerViewerDevice: async () => "",
      viewerDeviceAuthorized: async () => false, blockLegacyRuntime: async () => true, authorizeSource: async () => false,
      frame: async () => { legacy++; return new Response(null, { status: 404 }); },
      ...(automatic ? { browserOnlyPage: (
        request: Request, requested: Parameters<BrowserOnlyViewerConsentAuthority["handleAutomaticPage"]>[1],
      ) => {
        if (request.method === "POST") signIns++;
        return authority.handleAutomaticPage(request, requested, selection =>
          new Response(pageHtml(selection, true), { headers: { "content-type": "text/html" } }));
      } } : {}),
      browserOnlyWireFrame: async (request, requested) => {
        let waitMs: number | undefined;
        const access = automatic ? await authority.openAutomatic(request, requested, delay => { waitMs = delay; })
          : authority.forViewer(request, requested);
        if (waitMs !== undefined && !request.signal.aborted) {
          return new Response(null, { status: 409, headers: { [BROWSER_ONLY_VIEWER_WIRE_RETRY_HEADER]: String(waitMs) } });
        }
        const grant = await access?.authenticate();
        if (!access || !grant) return new Response(null, { status: 404 });
        if (automatic) automaticGrants.push(grant);
        const phase = new AbortController();
        return edge.lane.requestBrowserOnlyViewerFrame(requested, access, async (socket, input, signal) => {
          if (socket !== edge.socket || !edge.lane.ownsSocket(socket) || signal.aborted ||
              input.taskId !== grant.taskId || input.tabId !== grant.tabId) return null;
          // Only the admitted lane calls this source, after durable claim.
          // The Gateway receives the grant and cancellation on the real WSS
          // peer, never via a shared promise, signal or object.
          leaseSignal = signal;
          const jpeg = await wire.frame(grant, input.requestId, signal, () => phase.abort());
          return jpeg ? { socket, requestId: input.requestId, jpeg } : null;
        }, request.signal, { claimGrant: access.claimGrant, phaseRevoked: phase.signal, continuous: true });
      },
    });
    serve = (req, res) => {
      const target = req.url ?? "/";
      const asset = assets.get(target);
      if (asset) { res.writeHead(200, { "content-type": "text/javascript" }); res.end(asset); return; }
      if (!automatic && target === grantViewPath) {
        res.writeHead(200, { "content-type": "text/html" }); res.end(pageHtml(scope)); return;
      }
      if (!automatic) {
        void viewer.handle(new Request(origin + target, { headers: toHeaders(req) }))
          .then(reply => send(reply, res)).catch(() => res.destroy());
        return;
      }
      const requestLifetime = new AbortController();
      res.once("close", () => requestLifetime.abort());
      void (async () => {
        const method = req.method ?? "GET";
        let body = "";
        if (method === "POST") {
          req.setEncoding("utf8");
          for await (const chunk of req) {
            body += String(chunk);
            if (Buffer.byteLength(body) > 4096) throw new Error("Fixture request too large");
          }
        }
        const reply = await viewer.handle(new Request(origin + target, {
          method, headers: toHeaders(req), signal: requestLifetime.signal,
          ...(method === "POST" ? { body } : {}),
        }));
        if (!res.destroyed) await send(reply, res);
        else await reply.body?.cancel();
      })().catch(() => res.destroy());
    };
    const confirm = async () => {
      const draft = await authority.prepare(owner);
      if (!draft) throw new Error("Expected a consent draft for the observed Page");
      const confirmation = await authority.confirm(new Request(origin + grantViewPath, {
        method: "POST", headers: { origin, "sec-fetch-site": "same-origin" },
      }), draft.operationId, draft.confirmationDigest, password);
      if (!confirmation) throw new Error("Expected the actual owner confirmation");
      const [cookie] = confirmation.setCookie.split(";");
      const equal = cookie?.indexOf("=") ?? -1;
      if (!cookie || equal < 1) throw new Error("Expected a scoped cookie");
      await page.context().addCookies([{ name: cookie.slice(0, equal), value: cookie.slice(equal + 1),
        domain: "127.0.0.1", path: grantViewPath, secure: true, httpOnly: true, sameSite: "Strict" }]);
      return confirmation.grantId;
    };
    const pixel = "document.querySelector('canvas').getContext('2d').getImageData(0,0,1,1).data";
    async function expectPending(pending: Promise<void>) {
      let holdTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([pending, new Promise<never>((_resolve, reject) => {
          holdTimer = setTimeout(() => reject(new Error("Expected the pending native JPEG")), 3_500);
        })]);
      } finally { clearTimeout(holdTimer); }
    }
    if (automatic) {
      const policy = await authority.configureAutomatic(new Request(origin + "/admin/devices", {
        method: "POST", headers: { origin, "sec-fetch-site": "same-origin" },
      }), password, null, automaticSelection);
      if (!policy) throw new Error("Expected the synthetic owner to enable automatic viewing once");
      await page.goto(origin + grantViewPath);
      await page.locator('input[name="owner_password"]').fill(password);
      const signIn = page.waitForResponse(response => response.url() === origin + grantViewPath &&
        response.request().method() === "POST");
      await page.getByRole("button", { name: "Entrar" }).click();
      const signInResponse = await signIn;
      expect(await signInResponse.request().headerValue("origin")).toBe(origin);
      expect(signInResponse.status()).toBe(303);
      await page.waitForFunction("document.body.dataset.paintCount === '1'", null, { timeout: 4_000 });
      expect(await page.evaluate<number>(pixel + "[0]")).toBeGreaterThan(155);
      await expectPending(held.promise);
      const [closedGrant] = automaticGrants;
      if (!closedGrant) throw new Error("Expected the claimed automatic grant before closing Chrome");
      expect(captures).toBe(2);
      expect(leaseSignal?.aborted).toBe(false);
      await page.close(); // Real Chrome tab, with the BrowserContext left alive.
      expect(page.isClosed()).toBe(true);
      await expectPending(wire.whenStopped(closedGrant.grantId));
      expect(leaseSignal?.aborted).toBe(true);
      expect(Date.now()).toBeLessThan(closedGrant.expiresAtMs); // Not a timer-only cancellation.
      expect(edge.lane.ownsSocket(edge.socket)).toBe(true);
      expect(worker.connected).toBe(true);
      release.resolve();
      await expectPending(heldDrained.promise);
      expect(await authority.readAutomaticPanel(owner)).toMatchObject({ enabled: true, revision: policy.revision });
      expect(captures).toBe(2);
      const reopened = await context.newPage();
      expect(Date.now()).toBeLessThan(closedGrant.expiresAtMs);
      const waitOnFence = reopened.waitForResponse(response =>
        response.url() === origin + grantViewPath + "/frame?afterSeq=0" && response.status() === 409, { timeout: 4_000 });
      await reopened.goto(origin + grantViewPath);
      expect(Number(await (await waitOnFence).headerValue(BROWSER_ONLY_VIEWER_WIRE_RETRY_HEADER))).toBeGreaterThan(0);
      await reopened.waitForFunction("Number(document.body.dataset.paintCount) >= 1", null, { timeout: 8_000 });
      expect(await reopened.locator('input[name="owner_password"]').count()).toBe(0);
      expect(await reopened.evaluate<number>(pixel + "[0]")).toBeGreaterThan(155);
      expect(automaticGrants).toHaveLength(2);
      expect(automaticGrants[1]?.grantId).not.toBe(closedGrant.grantId);
      expect(automaticGrants[1]?.sessionRef).toBe(closedGrant.sessionRef);
      expect(automaticGrants[1]?.connectionGeneration).toBe(closedGrant.connectionGeneration);
      expect(signIns).toBe(1);
      expect(legacy).toBe(0);
      return;
    }
    const first = await confirm();
    await page.goto(origin + grantViewPath);
    await page.waitForFunction("document.body.dataset.paintCount === '1'", null, { timeout: 4_000 });
    expect(await page.evaluate<number>(pixel + "[0]")).toBeGreaterThan(155);
    const firstPaint = await page.evaluate<{ red: number; blue: number; png: string | null }>(`(() => {
      const canvas = document.querySelector("canvas");
      const [red, , blue] = canvas.getContext("2d").getImageData(0, 0, 1, 1).data;
      let png = null;
      if (${Boolean(previewDirectory)} && red > 155 && blue < 85 &&
          canvas.width === 2 && canvas.height === 2) {
        try { png = canvas.toDataURL("image/png"); } catch {}
      }
      return { red, blue, png };
    })()`);
    expect(firstPaint.red).toBeGreaterThan(155);
    expect(firstPaint.blue).toBeLessThan(85);
    previewPng = firstPaint.png;
    await expectPending(held.promise);
    expect(leaseSignal?.aborted).toBe(false);
    const revoke = new Request(origin + grantViewPath, {
      method: "POST", headers: { origin, "sec-fetch-site": "same-origin" },
    });
    expect(await authority.revoke(revoke, first, password)).toBe(true);
    expect(leaseSignal?.aborted).toBe(true);
    expect(edge.lane.ownsSocket(edge.socket)).toBe(true);
    await expectPending(wire.whenStopped(first));
    await page.waitForFunction("document.body.dataset.state === 'cleared'", null, { timeout: 4_000 });
    release.resolve();
    expect(await page.evaluate<number>(pixel + "[3]")).toBe(0);
    expect(await page.evaluate("document.body.dataset.paintCount")).toBe("1");

    const second = await confirm();
    expect(second).not.toBe(first);
    await page.goto(origin + grantViewPath);
    await page.waitForFunction("document.body.dataset.paintCount === '1'", null, { timeout: 4_000 });
    expect(await page.evaluate<number>(pixel + "[0]")).toBeGreaterThan(155);
    await expectPending(nextHeld.promise);
    expect(edge.lane.forget(edge.socket)).toBe(true);
    edge.socket.close();
    expect(leaseSignal?.aborted).toBe(true);
    await expectPending(wire.whenStopped(second));
    await page.waitForFunction("document.body.dataset.state === 'cleared'", null, { timeout: 4_000 });
    nextRelease.resolve();
    expect(await page.evaluate<number>(pixel + "[3]")).toBe(0);
    expect(await page.evaluate("document.body.dataset.paintCount")).toBe("1");
    expect(captures).toBe(4);
    expect(legacy).toBe(0);
    }
  } catch (error) {
    if (!openFromChat) throw error;
    if (error instanceof NativeProductRetirementError) {
      process.stderr.write("[vm2-native-retirement-wire] " + JSON.stringify(retirementWire.snapshot()) + "\n");
    }
    const detail = error instanceof ComposedDesktopProofError
      ? { operation: error.operation, code: error.code }
      : error instanceof NativeProductRetirementError ? { operation: "exact native Page retirement", code: error.code }
      : { operation: proofStage === "revocation clears the same two authorized surfaces" ? "revoke" : "test-gate",
          code: fixtureBoundaryCode(error) };
    process.stderr.write("[vm2-native-proof] " + JSON.stringify({ phase: "primary", stage: proofStage, ...detail }) + "\n");
    primaryFailure = new Error("Native B proof failed (" + proofStage + "; " + detail.operation + ": " + detail.code + ")");
    throw primaryFailure;
  } finally {
    release.resolve();
    nextRelease.resolve();
    stopObservingRetirement?.();
    phaseLifetime.abort();
    bridge?.close();
    const stopChild = async () => {
      if (!child) return;
      const worker = child;
      let forced = false;
      if (worker.exitCode === null && worker.signalCode === null) {
        if (!openFromChat) {
          const done = once(worker, "exit");
          worker.kill();
          const killTimer = setTimeout(() => worker.kill("SIGKILL"), 2_000);
          try { await done; } finally { clearTimeout(killTimer); }
          return;
        }
        // The site-mode artifact gives each of Page/DNR drain, Worker listener,
        // fixture HTTPS, and Chromium shutdown up to 5s. Reserve 2s for its
        // final filesystem cleanup and 2s to observe a forced exit. Do not
        // extend the enclosing case, or any active authority or lease.
        const forceExitAckMs = 2_000;
        const exitBudgetMs = Math.max(1, Math.min(4 * 5_000 + 2_000 + forceExitAckMs,
          Math.floor(nativeCaseDeadline - performance.now()) - 1_000));
        const done = once(worker, "exit", { signal: AbortSignal.timeout(exitBudgetMs) }).then(() => true, () => false);
        const forceStop = () => {
          forced = true;
          try { worker.kill("SIGKILL"); } catch { /* A signal attempt never confirms an exit. */ }
        };
        const killTimer = setTimeout(forceStop, Math.max(0, exitBudgetMs - forceExitAckMs));
        try {
          if (worker.connected) worker.disconnect();
          if (!await done) {
            if (!forced) forceStop();
            throw new NativeFixtureWorkerExitError("child-exit-unconfirmed");
          }
        } catch (error) {
          if (!forced && worker.exitCode === null && worker.signalCode === null) forceStop();
          throw error;
        } finally { clearTimeout(killTimer); }
      }
      if (openFromChat && forced) throw new NativeFixtureWorkerExitError("child-cleanup-deadline-exceeded");
      if (openFromChat && (worker.exitCode !== 0 || worker.signalCode !== null)) {
        throw new NativeFixtureWorkerExitError("child-exit-not-clean");
      }
    };
    if (openFromChat) {
      const cleanupErrors: unknown[] = [];
      const failedSteps: string[] = [];
      for (const [step, cleanup] of [
        ["exact Worker exit", stopChild], ["viewer browser close", async () => { await chrome?.close(); }],
        ["fixture HTTPS close", stopServer], ["temporary fixture removal", () => rm(directory, { recursive: true, force: true })],
      ] as const) {
        try { await cleanup(); } catch (error) {
          const code = error instanceof NativeFixtureWorkerExitError ? error.code : fixtureBoundaryCode(error);
          const workerExit = step === "exact Worker exit" ? {
            childExitCode: child?.exitCode ?? null, childSignal: child?.signalCode ?? null,
            childCleanup: [...childCleanupNotes.values()],
          } : {};
          const detail = { phase: "cleanup", stage: proofStage, operation: step, code, ...workerExit };
          process.stderr.write("[vm2-native-proof] " + JSON.stringify(detail) + "\n");
          cleanupErrors.push(new Error("Native B cleanup failed (" + step + ": " + code + ")"));
          failedSteps.push(step);
        }
      }
      if (cleanupErrors.length) throw new AggregateError(
        primaryFailure ? [primaryFailure, ...cleanupErrors] : cleanupErrors,
        "Native B proof or cleanup failed (proof: " + (primaryFailure ? proofStage : "passed") +
          "; cleanup: " + failedSteps.join(", ") + ")",
      );
    } else {
      await stopChild();
      await chrome?.close();
      await stopServer();
      await rm(directory, { recursive: true, force: true });
    }
  }
  // Optional synthetic paint evidence. Never write while the grant is live.
  if (previewDirectory && process.env.RUNNER_TEMP && previewPng && previewPng.length <= 512 &&
      /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/u.test(previewPng)) {
    try {
      const runnerTemp = await realpath(process.env.RUNNER_TEMP);
      const preview = await realpath(previewDirectory);
      if (dirname(preview) === runnerTemp && /^mcp-native-viewer\.[A-Za-z0-9]+$/u.test(basename(preview))) {
        const png = Buffer.from(previewPng.slice("data:image/png;base64,".length), "base64");
        await writeFile(join(preview, "viewer.png"), png, { flag: "wx", mode: 0o600 });
      }
    } catch {
      // A missing preview cannot change the Chromium gate result.
    }
  }
}
