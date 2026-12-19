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
import { readBrowserOnlyWorkerFrame } from "../../../mcp-gateway/src/browser/browser-only-worker-frame-client.js";
import { BrowserLiveViewer } from "../../../mcp-edge-gateway/src/control-plane/browser-live-viewer.js";
import { BrowserOnlyViewerConsentAuthority, type BrowserOnlyViewerConsentGrant } from "../../../mcp-edge-gateway/src/control-plane/browser-only-viewer-consent.js";
import { BROWSER_ONLY_VIEWER_WIRE_MEDIA, BROWSER_ONLY_VIEWER_WIRE_RETRY_HEADER } from "../../../mcp-edge-gateway/src/control-plane/browser-only-viewer-wire-protocol.js";
import { fixtureMcpBearer, prepareComposedBrowserOnlyConnection,
  prepareComposedViewerEdge } from "../../../mcp-edge-gateway/test/browser-only-composed-viewer-fixture.js";
import { createMcpControlPlane } from "../../../mcp-edge-gateway/src/control-plane/mcp-control-plane.js";
import { BROWSER_ONLY_SITE_AUTHORITY_KEY } from "../../../mcp-edge-gateway/src/control-plane/browser-only-connector.js";
import type { BrowserOnlyViewerSelection } from "../../../mcp-edge-gateway/src/control-plane/browser-only-viewer-consent.js";
import { browserTabResultSchema } from "../../../../packages/mcp-core/src/browser-contracts.js";
import { createBrowserOnlyPhaseSender, type BrowserOnlyPhaseRequest } from
  "../../../../packages/mcp-core/src/browser-only-phase-ipc.js";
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

if (!requiresSiteOpen) linuxIt("carries the durable B claim into the same IPC child that captures and serves the native Page",
  () => exerciseNativeViewer(false));
if (!requiresSiteOpen) linuxIt("closes and reopens a real Chrome tab without renewing the owner sign-in",
  () => exerciseNativeViewer(true));

// The one official Jammy artifact supplies the source Chrome and the real
// native group. All other jobs keep their existing viewer proofs unchanged.
if (requiresSiteOpen) it("opens the permitted B site from the authenticated MCP request and paints the same live tab",
  () => exerciseNativeViewer(false, true), 95_000);

async function exerciseNativeViewer(automatic: boolean, openFromChat = false): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "viewer-inherited-e2e-"));
  const keyPath = join(directory, "key.pem"), certPath = join(directory, "cert.pem");
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const nextHeld = Promise.withResolvers<void>();
  const nextRelease = Promise.withResolvers<void>();
  const heldDrained = Promise.withResolvers<void>();
  let chrome: Browser | undefined;
  let child: ReturnType<typeof fork> | undefined;
  let bridge: Awaited<ReturnType<typeof openInheritedBWireFixture>> | undefined;
  let stopServer = async () => {};
  const phaseLifetime = new AbortController();
  let proofStage = "fixture startup";
  let primaryFailure: unknown;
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
    }; browserScope?: { ownerScope: string; taskId: string; sessionId: string } };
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
      worker.stderr?.on("data", data => { detail = (detail + String(data)).slice(-2_000); });
      expect(await waitForChildMessage(worker, () => detail)).toEqual({ type: "fixture:awaiting-start" });
      const readiness = waitForChildMessage(worker, () => detail, openFromChat ? 45_000 : 15_000);
      worker.send(openFromChat ? { ownerScope, transport } : { directory: join(directory, "worker"), ownerScope, taskId, tabId, transport });
      running.observed = await readiness as Ready;
    }, wire.edgeSocket);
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
    const keySelection = "fixture:actual-child-selection";
    let scope: BrowserOnlyViewerSelection;
    let listNativeTabs: (() => ReturnType<typeof edge.lane.requestBrowserTabs>) | undefined;
    let verifyPhaseEndsOnExactTabClose: (() => Promise<void>) | undefined;
    if (openFromChat) {
      const pinned = ready.browserScope;
      expect(ready).not.toHaveProperty("selection");
      if (!pinned || pinned.ownerScope !== approved.ownerUserId) throw new Error("Expected the actual child's owner/session/task");
      const gotPin = waitForChildMessage(worker, () => "B lease binding");
      worker.send({ type: "fixture:site-open:lease", lease: approved });
      expect(await gotPin).toEqual({ type: "fixture:site-open:bound" });
      const siteId = "synthetic-dnr-document", policyRevision = 1;
      await edge.storage.put(BROWSER_ONLY_SITE_AUTHORITY_KEY, {
        version: 1, state: "approved", ownerUserId: approved.ownerUserId, registrationId: approved.registrationId,
        runtimeId: approved.runtimeId, slotRevision: approved.slotRevision, policyRevision, siteIds: [siteId],
      });
      wire.mountOpen(worker, c => c.ownerUserId === approved.ownerUserId && c.sessionId === pinned.sessionId &&
        c.taskId === pinned.taskId && c.registrationId === approved.registrationId && c.runtimeId === approved.runtimeId &&
        c.browserEpoch === approved.browserEpoch && c.slotRevision === approved.slotRevision && c.siteId === siteId &&
        c.policyRevision === policyRevision && c.connectionGeneration === approved.connectionGeneration &&
        c.attemptId === approved.attemptId && c.leaseExpiresAtMs === approved.leaseExpiresAtMs);
      expect(await edge.lane.readBrowserOnlyOpenedSite(edge.storage)).toBeNull();
      const bearer = await fixtureMcpBearer(edge.oauth, origin, password);
      wire.mountNativeFrames(text => edge.lane.receiveBrowserOnlyMessage(edge.socket, text));
      const listRequest = new Request(origin + "/mcp", { headers: { authorization: "Bearer " + bearer } });
      listNativeTabs = () => edge.lane.requestBrowserTabs({
        async authenticate() {
          const actual = await edge.oauth.authenticate(listRequest).catch(() => null);
          return actual?.userId === pinned.ownerScope
            ? { sessionRef: pinned.sessionId, ownerUserId: actual.userId, subject: actual.subject, capability: "browser_tabs" }
            : null;
        },
        async checkSession(tx, expected) {
          const actual = await edge.oauthFor(tx).authenticate(listRequest).catch(() => null);
          const opened = await edge.lane.readBrowserOnlyOpenedSite(tx);
          return expected.sessionRef === pinned.sessionId && actual?.userId === expected.ownerUserId &&
            actual.subject === expected.subject && opened?.taskId === pinned.taskId;
        },
      }, approved.runtimeId);
      expect(await listNativeTabs()).toMatchObject({ status: "unavailable" });
      const manifest = [{ name: "browser_open" }];
      const control = createMcpControlPlane({
        manifest, catalogMetadata: {}, serverIdentity: { name: "synthetic-b", version: "0" }, authenticator: edge.oauth,
        execution: { getGeneration: () => null, isReady: () => true,
          execute: async () => { throw new Error("B must never use legacy execution"); } },
        browserOnlyOpen: async (input, principal, request) => {
          const result = await edge.lane.requestBrowserOnlyOpen(input.operationId, input.siteId, request.signal, {
            principal,
            readAuthorization: async (tx, requested) => {
              if (requested !== siteId || worker.connected !== true) return null;
              const actual = await edge.oauthFor(tx).authenticate(request).catch(() => null);
              return actual?.userId === pinned.ownerScope && actual.subject === principal.subject ? {
                ownerUserId: actual.userId, subject: actual.subject, sessionId: pinned.sessionId,
                taskId: pinned.taskId, policyRevision,
              } : null;
            },
            dispatch: wire.openSite,
            abandon: wire.abandonOpen,
          });
          return result ? { tab: result.tab } : null;
        },
      });
      const input = { browserMode: "browser-only", siteId, operationId: crypto.randomUUID() };
      const phaseBinding = {
        operationId: input.operationId, ownerUserId: approved.ownerUserId, sessionId: pinned.sessionId,
        taskId: pinned.taskId, registrationId: approved.registrationId, slotRevision: approved.slotRevision,
        runtimeId: approved.runtimeId, browserEpoch: approved.browserEpoch, connectionGeneration: approved.connectionGeneration,
        attemptId: approved.attemptId, policyRevision, leaseExpiresAtMs: approved.leaseExpiresAtMs,
      };
      // This fixture drives the private parent-child IPC directly. It neither
      // supplies production phase nor changes how the existing viewer grants operate.
      const phasePort = createBrowserOnlyPhaseSender(worker, phaseLifetime.signal, request =>
        JSON.stringify(request.binding) === JSON.stringify(phaseBinding));
      if (!phasePort) throw new Error("Expected the actual child's phase IPC");
      const observePhase = (tabId: string, selectionRevision: number) => phasePort.observe({
        binding: phaseBinding, tabId, selectionRevision,
      } satisfies BrowserOnlyPhaseRequest, phaseLifetime.signal);
      proofStage = "phase before opened tab";
      expect(await observePhase(crypto.randomUUID(), 1)).toBeNull();
      proofStage = "authenticated native opening";
      const call = async (args: unknown, authorized = true) => (await control.handle(new Request(origin + "/mcp", {
        method: "POST", headers: authorized ? { authorization: "Bearer " + bearer } : {},
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_open", arguments: args } }),
      })));
      expect((await call(input, false)).status).toBe(401);
      expect(await (await call({ ...input, siteId: "not-configured" })).json()).toHaveProperty("error");
      expect(await (await call({ ...input, url: origin })).json()).toHaveProperty("error");
      expect(await edge.lane.readBrowserOnlyOpenedSite(edge.storage)).toBeNull();
      const response = await (await call(input)).json() as { result?: { structuredContent?: unknown } };
      const tab = browserTabResultSchema.parse(response.result?.structuredContent).tab;
      expect(tab).toMatchObject({ taskId: pinned.taskId, purpose: siteId, ownership: "mcp", title: "DNR fixture" });
      const receipt = await edge.lane.readBrowserOnlyOpenedSite(edge.storage);
      if (!receipt || receipt.tabId !== tab.tabId || receipt.operationId !== input.operationId) {
        throw new Error("Expected the locally registered logical tab from the B opening");
      }
      expect(await (await call(input)).json()).toHaveProperty("error");
      expect(await (await call({ ...input, operationId: crypto.randomUUID() })).json()).toHaveProperty("error");
      scope = { ...approved, taskId: pinned.taskId, tabId: tab.tabId, selectionRevision: receipt.selectionRevision };
      // Actual Edge typed request → private WSS → inherited child IPC → real
      // native group snapshot. The focused extension control page is not listed.
      expect(await listNativeTabs()).toEqual({ status: "ok", tabRefs: [tab.tabId] });
      expect(await wire.probeForeignTabsTask()).toBeNull();
      proofStage = "phase for opened tab";
      expect(await observePhase(crypto.randomUUID(), receipt.selectionRevision)).toBeNull();
      const observation = await observePhase(tab.tabId, receipt.selectionRevision);
      expect(observation?.current()).toMatchObject({
        phase: "view-only-safe", profileId: "fixture-linux-b", tabId: tab.tabId, selectionRevision: receipt.selectionRevision,
      });
      observation?.close();
      verifyPhaseEndsOnExactTabClose = async () => {
        const closing = await observePhase(tab.tabId, receipt.selectionRevision);
        const live = closing?.current();
        if (!closing || !live) throw new Error("Expected an open phase before closing its own tab");
        const terminal = once(closing.ended, "abort", { signal: AbortSignal.timeout(2_000) }).then(() => Date.now());
        // The same child sends phase END before its fixture cleanup ACK. END
        // must complete the phase port, not settle the independent ACK wait.
        const closeAck = waitForChildMessage(worker, () => "exact phase tab close", 4_000, message =>
          !!message && typeof message === "object" && "type" in message && message.type === "fixture:exact-phase-tab-closed");
        const outcome = Promise.all([terminal, closeAck]);
        worker.send({ type: "fixture:close-exact-phase-tab" });
        const [endedAt, ack] = await outcome;
        expect(endedAt).toBeLessThan(live.expiresAtMs); // Not expiry or a new observation.
        expect(closing.current()).toBeNull();
        expect(ack).toEqual({ type: "fixture:exact-phase-tab-closed", ok: true });
        expect(await observePhase(tab.tabId, receipt.selectionRevision)).toBeNull();
      };
    } else {
      expect(ready.selection).toMatchObject({ ownerScope: approved.ownerUserId, taskId, tabId });
      if (!ready.selection) throw new Error("Expected the existing fixture selection");
      scope = { ...approved, taskId, tabId, selectionRevision: ready.selection.selectionRevision };
      await edge.storage.put(keySelection, scope);
    }
    proofStage = "authorized viewer";
    const automaticSelection = { selection: scope, profileId: "fixture-linux-b", keyVersion: 1,
      keyFingerprint: edge.keyFingerprint, phase: "view-only-safe" as const };
    type SelectionReader = ConstructorParameters<typeof BrowserOnlyViewerConsentAuthority>[0]["readCurrentSelection"];
    const readCurrentSelection: SelectionReader = async tx => {
      if (!edge.lane.ownsSocket(edge.socket) || child?.connected !== true) return null;
      if (!openFromChat) return await tx.get<typeof scope>(keySelection) ?? null;
      const receipt = await edge.lane.readBrowserOnlyOpenedSite(tx);
      return receipt?.tabId === scope.tabId && receipt.taskId === scope.taskId &&
        receipt.selectionRevision === scope.selectionRevision ? scope : null;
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
    let checkedWrongSelection = false;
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
        if (openFromChat && !checkedWrongSelection) {
          checkedWrongSelection = true;
          // Even an internal authority fixture offering a malformed selection
          // cannot dispatch or consume the legitimate granted frame scope.
          const claimWrong = jest.fn(async () => true);
          const wrong = await edge.lane.requestBrowserOnlyViewerFrame(requested, {
            authenticate: async () => ({ ...grant, selectionRevision: grant.selectionRevision + 1 }),
            checkGrant: async () => true,
          }, undefined, request.signal, { claimGrant: claimWrong, phaseRevoked: phase.signal });
          expect(wrong.status).toBe(404);
          expect(claimWrong).not.toHaveBeenCalled();
          expect(captures).toBe(0);
        }
        return edge.lane.requestBrowserOnlyViewerFrame(requested, access, openFromChat ? undefined : async (socket, input, signal) => {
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
    if (!openFromChat) expect(leaseSignal?.aborted).toBe(false);
    const revoke = new Request(origin + grantViewPath, {
      method: "POST", headers: { origin, "sec-fetch-site": "same-origin" },
    });
    expect(await authority.revoke(revoke, first, password)).toBe(true);
    if (!openFromChat) expect(leaseSignal?.aborted).toBe(true);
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
    if (openFromChat) {
      // The second consent is already claimed and its next JPEG is still in
      // flight. Removing only site authority must end the stream before it
      // can paint the retained frame, without disconnecting the owner slot.
      expect(await edge.lane.runAuthorityMutation(() =>
        edge.storage.transaction(tx => tx.delete(BROWSER_ONLY_SITE_AUTHORITY_KEY)))).toBe(true);
      expect(await edge.lane.readBrowserOnlyOpenedSite(edge.storage)).toBeNull();
      expect(await listNativeTabs?.()).toMatchObject({ status: "unavailable" });
      expect(edge.lane.ownsSocket(edge.socket)).toBe(true);
      expect(worker.connected).toBe(true);
    } else {
      expect(edge.lane.forget(edge.socket)).toBe(true);
      edge.socket.close();
    }
    if (!openFromChat) expect(leaseSignal?.aborted).toBe(true);
    await expectPending(wire.whenStopped(second));
    await page.waitForFunction("document.body.dataset.state === 'cleared'", null, { timeout: 4_000 });
    nextRelease.resolve();
    expect(await page.evaluate<number>(pixel + "[3]")).toBe(0);
    expect(await page.evaluate("document.body.dataset.paintCount")).toBe("1");
    expect(captures).toBe(4);
    expect(legacy).toBe(0);
    proofStage = "phase terminal after exact tab close";
    await verifyPhaseEndsOnExactTabClose?.();
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    release.resolve();
    nextRelease.resolve();
    phaseLifetime.abort();
    bridge?.close();
    const stopChild = async () => {
      if (!child) return;
      const worker = child;
      if (worker.exitCode === null && worker.signalCode === null) {
        const done = once(worker, "exit");
        if (!openFromChat) worker.kill();
        else if (worker.connected) worker.disconnect();
        const killTimer = setTimeout(() => worker.kill("SIGKILL"), 2_000);
        try { await done; } finally { clearTimeout(killTimer); }
      }
      if (openFromChat && (worker.exitCode !== 0 || worker.signalCode !== null)) {
        throw new Error("Native B child cleanup was not clean (exit=" + worker.exitCode + ", signal=" + worker.signalCode + ")");
      }
    };
    if (openFromChat) {
      const cleanupErrors: unknown[] = [];
      const failedSteps: string[] = [];
      for (const [step, cleanup] of [
        ["exact Worker exit", stopChild], ["viewer browser close", async () => { await chrome?.close(); }],
        ["fixture HTTPS close", stopServer], ["temporary fixture removal", () => rm(directory, { recursive: true, force: true })],
      ] as const) {
        try { await cleanup(); } catch (error) { cleanupErrors.push(error); failedSteps.push(step); }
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
