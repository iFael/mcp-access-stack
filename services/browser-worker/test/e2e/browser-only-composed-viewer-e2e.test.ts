import { execFile, fork } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, it } from "@jest/globals";
import { chromium, type Browser } from "playwright";
import ts from "typescript";

import { openInheritedBWireFixture } from "./browser-only-inherited-b-wire-fixture.js";
import { readBrowserOnlyWorkerFrame } from "../../../mcp-gateway/src/browser/browser-only-worker-frame-client.js";
import { BrowserLiveViewer } from "../../../mcp-edge-gateway/src/control-plane/browser-live-viewer.js";
import { BrowserOnlyViewerConsentAuthority } from "../../../mcp-edge-gateway/src/control-plane/browser-only-viewer-consent.js";
import { prepareComposedViewerEdge } from "../../../mcp-edge-gateway/test/browser-only-composed-viewer-fixture.js";
import { BrowserWorkerApplication } from "../../controllers/browser-worker-application.js";
import { BrowserRuntime } from "../../services/browser-runtime.js";
import { DirectPlaywrightDriver } from "../../drivers/direct/direct-playwright-driver.js";
import { BrowserSessionRegistry } from "../../domain/session-registry.js";
import { createBrowserSession } from "../../domain/browser-session-model.js";
import { hashOwnerScope } from "../../domain/browser-task-registry.js";
import type { BrowserWorkerConfig } from "../../config/browser-worker-config.js";
import { jest } from "@jest/globals";

const taskId = "task-12000000-2000-4000-8000-000000000001";
const tabId = "12000000-2000-4000-8000-000000000021";
const password = "synthetic composed viewer password";
const edgeModules = new URL("../../../mcp-edge-gateway/src/control-plane/", import.meta.url);
const modules = [
  "browser-only-viewer-client", "browser-only-viewer-renderer", "browser-only-viewer-wire-protocol",
];
const pageHtml = (binding: { runtimeId: string; browserEpoch: string; taskId: string; tabId: string }) => `<!doctype html><canvas width="2" height="2"></canvas>
<script type="module">
import { createBrowserOnlyViewerWireClient } from "/fixture-assets/browser-only-viewer-client.js";
const canvas = document.querySelector("canvas"), ctx = canvas.getContext("2d");
const lifecycle = new AbortController();
addEventListener("pagehide", () => lifecycle.abort(), { once: true });
const client = createBrowserOnlyViewerWireClient({
  binding: ${JSON.stringify(binding)}, expectedOrigin: location.origin, revoked: lifecycle.signal, continuous: true,
  fetchFrameResponse: fetch.bind(globalThis),
  decodeJpeg: bytes => createImageBitmap(new Blob([bytes], {type:"image/jpeg"})),
  paint: image => {
    ctx.drawImage(image, 0, 0);
    document.body.dataset.paintCount = String(Number(document.body.dataset.paintCount || "0") + 1);
    document.body.dataset.state = "painted";
    return true;
  },
  clear: () => { ctx.clearRect(0,0,2,2); document.body.dataset.state = "cleared"; },
});
void client.paintFirstFrame();
</script>`;

function toHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else if (value) headers.set(name, value.join(", "));
  }
  return headers;
}

async function send(reply: Response, res: ServerResponse): Promise<void> {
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
      if (!res.write(chunk.value)) await Promise.race([once(res, "drain"), once(res, "close")]);
    }
    res.end();
  } finally { res.removeListener("close", cancel); cancel(); reader.releaseLock(); }
}

async function testOpenSsl(): Promise<string> {
  if (process.platform !== "win32") return "openssl";
  const gitOpenSsl = join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "openssl.exe");
  try { await access(gitOpenSsl); return gitOpenSsl; } catch { return "openssl"; }
}

it("paints two distinct B screenshots from one grant and drops a retained third after consent-only revoke", async () => {
  const directory = await mkdtemp(join(tmpdir(), "viewer-wire-e2e-"));
  const workerPhase = new AbortController();
  const second = Promise.withResolvers<void>();
  const thirdCaptured = Promise.withResolvers<void>();
  const releaseThird = Promise.withResolvers<void>();
  const thirdReturned = Promise.withResolvers<void>();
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
      maxConcurrent = Math.max(maxConcurrent, ++concurrent);
      try {
        if (frame === 2) await second.promise;
        if (frame > 1) await source.addStyleTag({
          content: "html{background:" + (frame === 2 ? "#1010ea" : "#10ea10") + "}",
        });
        const jpeg = { data: (await source.screenshot({ type: "jpeg" })).toString("base64"), width: 2, height: 2 };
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
        const access = authority.forViewer(request, requested);
        const grant = await access.authenticate();
        if (!grant) return new Response(null, { status: 404 });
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
        res.writeHead(200, { "content-type": "text/html" }); res.end(target === "/" ? "<p>Consent</p>" : pageHtml(route)); return;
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
      void viewer.handle(request).then(reply => send(reply, res)).catch(() => res.destroy());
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
    await page.waitForFunction("document.body.dataset.paintCount === '1'", null, { timeout: 4_000 });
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

async function waitForChildMessage(child: ReturnType<typeof fork>, detail: () => string): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [value] = await Promise.race([
      once(child, "message"),
      once(child, "exit").then(() => { throw new Error("Fixture B worker failed: " + detail()); }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Fixture B worker startup timed out: " + detail())), 15_000);
      }),
    ]);
    return value;
  } finally { clearTimeout(timer); }
}

linuxIt("carries the durable B claim into the same IPC child that captures and serves the native Page", async () => {
  const directory = await mkdtemp(join(tmpdir(), "viewer-inherited-e2e-"));
  const keyPath = join(directory, "key.pem"), certPath = join(directory, "cert.pem");
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const nextHeld = Promise.withResolvers<void>();
  const nextRelease = Promise.withResolvers<void>();
  let chrome: Browser | undefined;
  let child: ReturnType<typeof fork> | undefined;
  let bridge: Awaited<ReturnType<typeof openInheritedBWireFixture>> | undefined;
  let stopServer = async () => {};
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
    chrome = await chromium.launch({ headless: true, args: ["--ignore-certificate-errors-spki-list=" + pin] });
    const page = await chrome.newPage();
    const transport = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    type Ready = { type: string; pid: number; port: number; selection: {
      ownerScope: string; taskId: string; tabId: string; selectionRevision: number;
    } };
    const running: { worker?: ReturnType<typeof fork>; observed?: Ready } = {};
    const wire = bridge = await openInheritedBWireFixture(server, origin, cert);
    const edge = await prepareComposedViewerEdge(origin, password, taskId, tabId, async ownerScope => {
      const worker = fork(fileURLToPath(new URL("browser-only-inherited-worker-child.ts", import.meta.url)), [], {
        execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      child = running.worker = worker;
      let detail = "";
      worker.stderr?.on("data", data => { detail = (detail + String(data)).slice(-2_000); });
      expect(await waitForChildMessage(worker, () => detail)).toEqual({ type: "fixture:awaiting-start" });
      const readiness = waitForChildMessage(worker, () => detail);
      worker.send({ directory: join(directory, "worker"), ownerScope, taskId, tabId, transport });
      running.observed = await readiness as Ready;
    }, wire.edgeSocket);
    const { worker, observed: ready } = running;
    if (!worker || !ready) throw new Error("Expected the native Worker before acquiring the timed B lease");
    const approved = edge.selection;
    expect(ready.type).toBe("fixture:ready");
    expect(ready.pid).not.toBe(process.pid);
    expect(ready.selection).toMatchObject({ ownerScope: approved.ownerUserId, taskId, tabId });
    const channel = {
      origin: "http://127.0.0.1:" + ready.port, transportBearer: transport, maxPayloadBytes: 384 * 1024,
    };
    expect(await readBrowserOnlyWorkerFrame(channel, {
      grantId: crypto.randomUUID(), requestId: crypto.randomUUID(), signal: new AbortController().signal, isCurrent: () => true,
    })).toBeNull(); // Worker with IPC open is still OFF without the exact claimed grant.
    const scope = { ...approved, selectionRevision: ready.selection.selectionRevision };
    const keySelection = "fixture:actual-child-selection";
    await edge.storage.put(keySelection, scope);
    const authority = new BrowserOnlyViewerConsentAuthority({
      origin, storage: edge.storage, ownerOAuth: edge.oauth,
      readCurrentSelection: async tx => edge.lane.ownsSocket(edge.socket) && child?.connected === true
        ? (await tx.get<typeof scope>(keySelection) ?? null) : null,
      runAuthorityMutation: work => edge.lane.runAuthorityMutation(work),
    });
    const owner = await edge.oauth.authenticateViewer(password);
    if (!owner) throw new Error("Expected the fixture owner");
    const grantViewPath = "/viewer/runtime/" + [scope.runtimeId, scope.browserEpoch, taskId, tabId].join("/");
    let leaseSignal: AbortSignal | undefined;
    let captures = 0;
    let legacy = 0;
    wire.mount(worker, channel, candidate => candidate.ownerUserId === scope.ownerUserId &&
      candidate.registrationId === scope.registrationId && candidate.connectionGeneration === scope.connectionGeneration &&
      candidate.slotRevision === scope.slotRevision && candidate.selectionRevision === scope.selectionRevision &&
      candidate.runtimeId === scope.runtimeId && candidate.browserEpoch === scope.browserEpoch &&
      candidate.attemptId === scope.attemptId && candidate.taskId === scope.taskId && candidate.tabId === scope.tabId,
    async () => {
      if (++captures === 2) { held.resolve(); await release.promise; }
      if (captures === 4) { nextHeld.resolve(); await nextRelease.promise; }
    });
    const viewer = new BrowserLiveViewer(edge.storage, {
      authenticate: async () => null, credentialVersion: async () => "", registerViewerDevice: async () => "",
      viewerDeviceAuthorized: async () => false, blockLegacyRuntime: async () => true, authorizeSource: async () => false,
      frame: async () => { legacy++; return new Response(null, { status: 404 }); },
      browserOnlyWireFrame: async (request, requested) => {
        const access = authority.forViewer(request, requested);
        const grant = await access.authenticate();
        if (!grant) return new Response(null, { status: 404 });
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
      if (target === grantViewPath) {
        res.writeHead(200, { "content-type": "text/html" }); res.end(pageHtml(scope)); return;
      }
      void viewer.handle(new Request(origin + target, { headers: toHeaders(req) }))
        .then(reply => send(reply, res)).catch(() => res.destroy());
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
    const first = await confirm();
    await page.goto(origin + grantViewPath);
    const pixel = "document.querySelector('canvas').getContext('2d').getImageData(0,0,1,1).data";
    await page.waitForFunction("document.body.dataset.paintCount === '1'", null, { timeout: 4_000 });
    expect(await page.evaluate<number>(pixel + "[0]")).toBeGreaterThan(155);
    expect(await page.evaluate<number>(pixel + "[2]")).toBeLessThan(85);
    async function expectPending(pending: Promise<void>) {
      let holdTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([pending, new Promise<never>((_resolve, reject) => {
          holdTimer = setTimeout(() => reject(new Error("Expected the pending native JPEG")), 3_500);
        })]);
      } finally { clearTimeout(holdTimer); }
    }
    await expectPending(held.promise);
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
  } finally {
    release.resolve();
    nextRelease.resolve();
    bridge?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const worker = child;
      const done = once(worker, "exit");
      worker.kill();
      const killTimer = setTimeout(() => worker.kill("SIGKILL"), 2_000);
      try { await done; } finally { clearTimeout(killTimer); }
    }
    await chrome?.close();
    await stopServer();
    await rm(directory, { recursive: true, force: true });
  }
});
