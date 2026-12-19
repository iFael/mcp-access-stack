import { execFile } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "@jest/globals";
import { chromium, type Browser } from "playwright";
import ts from "typescript";

import { BrowserLiveViewer } from "../../../mcp-edge-gateway/src/control-plane/browser-live-viewer.js";
import { createBrowserOnlyViewerWireResponse } from "../../../mcp-edge-gateway/src/control-plane/browser-only-viewer-wire-response.js";

const binding = {
  runtimeId: "rt_11111111-1111-4111-8111-111111111111",
  browserEpoch: "22222222-2222-4222-8222-222222222222",
  taskId: "task-b", tabId: "tab-b",
};
const fixtureCookie = "__Host-viewer-wire-fixture=owner";
const edgeModules = new URL("../../../mcp-edge-gateway/src/control-plane/", import.meta.url);
const modules = [
  "browser-only-viewer-client", "browser-only-viewer-renderer", "browser-only-viewer-wire-protocol",
];
const pageHtml = `<!doctype html><canvas width="2" height="2"></canvas>
<script type="module">
import { createBrowserOnlyViewerWireClient } from "/fixture-assets/browser-only-viewer-client.js";
const canvas = document.querySelector("canvas"), ctx = canvas.getContext("2d");
const lifecycle = new AbortController();
addEventListener("pagehide", () => lifecycle.abort(), { once: true });
const client = createBrowserOnlyViewerWireClient({
  binding: ${JSON.stringify(binding)}, expectedOrigin: location.origin, revoked: lifecycle.signal,
  fetchFrameResponse: fetch.bind(globalThis),
  decodeJpeg: bytes => createImageBitmap(new Blob([bytes], {type:"image/jpeg"})),
  paint: image => { ctx.drawImage(image, 0, 0); document.body.dataset.state = "painted"; return true; },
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

it("clears a painted B frame when the HTTPS response ends after owner revocation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "viewer-wire-e2e-"));
  const serverScope = new AbortController();
  let browser: Browser | undefined;
  let stopServer = async () => {};
  let expiry: ReturnType<typeof setTimeout> | undefined;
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
    const jpeg = new Uint8Array(await source.screenshot({ type: "jpeg" }));
    await source.close();

    let origin = "";
    let claim = false;
    let captures = 0;
    let legacyCalls = 0;
    const viewer = new BrowserLiveViewer({
      get: async () => undefined, put: async () => {}, delete: async () => false,
    }, {
      authenticate: async () => null, credentialVersion: async () => "",
      registerViewerDevice: async () => "", viewerDeviceAuthorized: async () => false,
      blockLegacyRuntime: async () => false, authorizeSource: async () => false,
      frame: async () => { legacyCalls++; return new Response(null, { status: 404 }); },
      browserOnlyWireFrame: async (request, scope) => {
        if (request.headers.get("cookie") !== fixtureCookie ||
            scope.runtimeId !== binding.runtimeId || scope.browserEpoch !== binding.browserEpoch ||
            scope.taskId !== binding.taskId || scope.tabId !== binding.tabId || claim) {
          return new Response(null, { status: 404 });
        }
        claim = true;
        expiry = setTimeout(() => serverScope.abort(), 5_000);
        return createBrowserOnlyViewerWireResponse({
          signal: serverScope.signal, stop: () => serverScope.abort(), deadline: Date.now() + 5_000,
          releaseFirst: async emit => { captures++; return !serverScope.signal.aborted && emit(jpeg); },
        });
      },
    });
    const server = createServer({ key, cert }, (req, res) => {
      const headers = toHeaders(req);
      const path = req.url ?? "/";
      const asset = assets.get(path);
      if (asset) { res.writeHead(200, { "content-type": "text/javascript" }); res.end(asset); return; }
      if (path === "/") {
        res.writeHead(200, { "content-type": "text/html", "set-cookie": fixtureCookie + "; Path=/; HttpOnly; Secure; SameSite=Strict" });
        res.end(pageHtml);
        return;
      }
      if (path === "/fixture-revoke" && req.method === "POST" &&
          headers.get("origin") === origin && headers.get("cookie") === fixtureCookie) {
        serverScope.abort();
        res.writeHead(204); res.end(); return;
      }
      void viewer.handle(new Request(origin + path, { method: req.method ?? "GET", headers }))
        .then(reply => send(reply, res)).catch(() => res.destroy());
    });
    stopServer = async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); };
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected a loopback listener");
    origin = "https://127.0.0.1:" + addr.port;

    const page = await browser.newPage();
    await page.goto(origin);
    await page.waitForFunction("document.body.dataset.state === 'painted'", null, { timeout: 4_000 });
    expect(await page.evaluate("document.querySelector('canvas').getContext('2d').getImageData(0,0,1,1).data[3]")).toBe(255);
    expect(serverScope.signal.aborted).toBe(false);
    const revoked = await page.evaluate(async ({ path, fields }) => {
      const response = await fetch(path, { method: "POST", body: new URLSearchParams(fields) });
      return { status: response.status, body: await response.text() };
    }, { path: "/fixture-revoke", fields: { action: "revoke" } });
    expect(revoked).toEqual({ status: 204, body: "" });
    await page.waitForFunction("document.body.dataset.state === 'cleared'", null, { timeout: 4_000 });
    expect(await page.evaluate("document.querySelector('canvas').getContext('2d').getImageData(0,0,1,1).data[3]")).toBe(0);
    expect(captures).toBe(1);
    expect(legacyCalls).toBe(0);
  } finally {
    serverScope.abort();
    clearTimeout(expiry);
    await browser?.close();
    await stopServer();
    await rm(directory, { recursive: true, force: true });
  }
});
