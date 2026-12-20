import type { Page } from "playwright";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { createBrowserOnlyDesktopComposition } from
  "../../../mcp-edge-gateway/src/control-plane/browser-only-desktop-composition.js";
import { readBrowserOnlyDesktopSocketScope } from
  "../../../mcp-edge-gateway/src/control-plane/browser-only-desktop-route.js";

type Desktop = ReturnType<typeof createBrowserOnlyDesktopComposition>;
type SocketPort = Parameters<Desktop["serve"]>[2];

/** Test-only Node transport for the existing HTTPS fixture. Uses the actual
 * desktop authorization before WS upgrade; distinguishes it from B connector
 * upgrades without opening another listener. Caller keeps the production
 * lane/child receive path and explicitly opts in using only fixture env. */
export function composedDesktopUpgrade(fixture: Desktop) {
  const origin = new URL(fixture.origin);
  if (origin.protocol !== "https:" || origin.hostname !== "127.0.0.1" || origin.origin !== fixture.origin) {
    throw new Error("Desktop browser fixture requires its existing HTTPS loopback origin");
  }
  const server = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const absent = (raw: Duplex) => {
    if (!raw.destroyed) raw.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  };
  function upgrade(incoming: IncomingMessage, raw: Duplex, head: Buffer): boolean {
    const url = new URL(incoming.url ?? "/", origin);
    if (!url.pathname.startsWith("/viewer/runtime/") || !url.pathname.endsWith("/desktop")) return false;
    if (url.origin !== origin.origin) { absent(raw); return true; }
    const lifecycle = new AbortController();
    raw.once("close", () => lifecycle.abort());
    const headers = new Headers();
    for (const [key, value] of Object.entries(incoming.headers)) {
      if (Array.isArray(value)) for (const field of value) headers.append(key, field);
      else if (typeof value === "string") headers.set(key, value);
    }
    const request = new Request(url, { method: incoming.method ?? "GET", headers, signal: lifecycle.signal });
    const scope = readBrowserOnlyDesktopSocketScope(request, origin.origin);
    if (!scope) { absent(raw); return true; }
    let ws: WebSocket | undefined;
    const socket: SocketPort = {
      accept() {
        if (lifecycle.signal.aborted || raw.destroyed || ws) throw new Error("Fixture desktop upgrade is not live");
        server.handleUpgrade(incoming, raw, head, accepted => { ws = accepted; });
        if (!ws) throw new Error("Fixture desktop upgrade was not accepted");
      },
      close(code, reason) { ws?.close(code, reason); },
      send(text) {
        if (!ws) throw new Error("Fixture desktop socket must be accepted first");
        ws.send(text);
      },
      addEventListener(type, listener) {
        if (!ws) throw new Error("Fixture desktop socket must be accepted first");
        if (type === "message") ws.on("message", (data, binary) => {
          const callback = listener as (event: MessageEvent) => void;
          callback({ data: binary ? null : data.toString() } as MessageEvent);
        });
        else ws.on(type, () => { (listener as () => void)(); });
      },
    };
    void fixture.serve(request, scope, socket).then(accepted => {
      if (!accepted && !ws) absent(raw);
    }, () => { if (!ws) absent(raw); else ws.terminate(); });
    return true;
  }
  return Object.freeze({
    upgrade,
    async close() {
      for (const client of server.clients) client.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  });
}

// A same-document, synthetic visual witness on the existing permitted B site.
// No new browser, external target or manual-capability substitute.
export const desktopFixtureMarkup = `<div id="pc-proof" style="position:fixed;top:16px;left:16px;
width:32px;height:32px;background:#e01e1e"></div>
<input id="pc-input" type="text" aria-label="Synthetic input" style="position:fixed;top:64px;left:32px;width:240px;height:36px">
<script>
const box = document.getElementById("pc-input");
const mark = document.getElementById("pc-proof");
box.addEventListener("focus", () => { mark.style.background = "#1e1ee0"; });
box.addEventListener("input", () => { if (box.value === "x") mark.style.background = "#1ee01e"; });
</script>`;

const toggle = "[data-mcp-vm2-control]";
const pairLink = "[data-mcp-vm2-desktop-link]";
const canvas = "canvas[data-mcp-vm2-frame]";

async function expectColor(page: Page, channel: 0 | 1 | 2) {
  // Poll outside the page: waitForFunction evaluates a string in the
  // document, which the product's nonce-only CSP correctly rejects.
  const image = page.locator(canvas);
  const deadline = performance.now() + 4000;
  while (performance.now() < deadline) {
    const live = await image.evaluate((node, wantedChannel) => {
      const CanvasElement = node.ownerDocument.defaultView?.HTMLCanvasElement;
      if (!CanvasElement || !(node instanceof CanvasElement) ||
          node.dataset.mcpVm2FrameCurrent !== "true") return false;
      const rgb = node.getContext("2d")?.getImageData(22, 22, 1, 1).data;
      return !!rgb && (rgb[wantedChannel] ?? 0) > 135 &&
        [0, 1, 2].every(i => i === wantedChannel || (rgb[i] ?? 255) < 100);
    }, channel, { timeout: Math.max(1, Math.ceil(deadline - performance.now())) });
    if (live && performance.now() <= deadline) return;
    const rest = deadline - performance.now();
    if (rest > 0) await new Promise<void>(resolve => setTimeout(resolve, Math.min(40, rest)));
  }
  throw new Error(`Viewer did not display expected current color channel ${channel}`);
}

/** Both authentic Viewer sessions already watch the exact native child
 * URL; caller must install the real desktop route, never a mock input echo. */
export async function proveComposedDesktop(pc: Page, iphone: Page, link: string, password: string) {
  if (pc.context() === iphone.context() || pc.url() !== link || iphone.url() !== link ||
      await iphone.locator(toggle).isVisible() || await iphone.locator(pairLink).isVisible()) {
    throw new Error("Different Viewer scope or desktop UI visible on the iPhone watcher");
  }
  const setup = await pc.context().newPage();
  try {
    await setup.goto(new URL("/setup/vm2/desktop", link).href, { referer: link });
    const login = setup.getByRole("button", { name: "Entrar", exact: true });
    const approval = setup.getByRole("button", { name: "Autorizar este navegador", exact: true });
    if (await login.isVisible()) {
      await setup.getByLabel("Senha do proprietário").fill(password);
      await login.click();
    }
    await approval.waitFor({ timeout: 4000 });
    await setup.getByLabel("Senha do proprietário").fill(password);
    await approval.click();
    await setup.getByText("Controle autorizado neste navegador.", { exact: true }).waitFor({ timeout: 4000 });
  } finally { await setup.close(); }

  await pc.bringToFront();
  await Promise.all([expectColor(pc, 0), expectColor(iphone, 0)]);
  await pc.locator(toggle).click({ timeout: 4000 });
  await pc.getByText("Controle ativo neste PC. Selecione a imagem para usar o teclado.", { exact: true })
    .waitFor({ timeout: 4000 });
  const image = pc.locator(canvas);
  const position = await image.evaluate(node => {
    const view = node as unknown as { width: number; height: number; getBoundingClientRect(): { width: number; height: number } };
    const box = view.getBoundingClientRect();
    return { x: 60 * box.width / view.width, y: 75 * box.height / view.height };
  });
  await image.click({ position, timeout: 4000 });
  await Promise.all([expectColor(pc, 2), expectColor(iphone, 2)]);
  await pc.locator('[data-mcp-vm2-control-idle="true"]').waitFor({ timeout: 4000 });
  await pc.keyboard.press("x");
  await Promise.all([expectColor(pc, 1), expectColor(iphone, 1)]);
  if (await iphone.locator(toggle).isVisible() || iphone.url() !== link) {
    throw new Error("iPhone unexpectedly acquired control or navigated to a second link");
  }
}
