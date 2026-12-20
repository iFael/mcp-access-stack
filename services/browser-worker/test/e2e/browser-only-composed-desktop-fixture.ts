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

type ColorChannel = 0 | 1 | 2;
type ColorAction = "initial" | "after-click" | "after-typing";
type WatchSurface = "PC" | "mobile";
type DesktopOperation = "separate-watch-sessions" | "pairing-page" | "owner-sign-in" |
  "pairing-proof-of-possession" | "pairing-page-close" | "watch-client-ready" | "paired-toggle-ready" |
  "PC-front" | "control-toggle" |
  "desktop-channel-ready" | "PC-click" | "PC-idle" | "PC-typing" | "mobile-view-only" |
  `${WatchSurface}-canvas-${ColorAction}`;
type BoundaryCode = "deadline-exceeded" | "assertion-failed" | "transport-closed" |
  "transport-failed" | "operation-failed";
type DesktopCode = BoundaryCode | "watch-scope-or-mode-mismatch" | "pairing-rejected" |
  "watch-hidden" | "no-current-frame" | "unexpected-frame-color" |
  "watch-toolbar-missing" | "watch-pointer-not-fine";

export class ComposedDesktopProofError extends Error {
  constructor(readonly operation: DesktopOperation, readonly code: DesktopCode) {
    super(operation + ": " + code);
  }
}

/** Keep browser/runner diagnostics useful without copying locator details,
 * page contents, connection addresses or credential material into CI logs. */
export function fixtureBoundaryCode(error: unknown): BoundaryCode {
  if (!(error instanceof Error)) return "operation-failed";
  if (error.name === "TimeoutError") return "deadline-exceeded";
  if (error.name === "TargetClosedError" ||
      error.message.includes("Target page, context or browser has been closed")) return "transport-closed";
  if (error.name === "AssertionError" || "matcherResult" in error) return "assertion-failed";
  if (/net::ERR_|ECONNRESET|ECONNREFUSED|EPIPE/u.test(error.message)) return "transport-failed";
  return "operation-failed";
}

async function desktopOperation<T>(operation: DesktopOperation, work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof ComposedDesktopProofError) throw error;
    throw new ComposedDesktopProofError(operation, fixtureBoundaryCode(error));
  }
}

async function expectColor(page: Page, wanted: ColorChannel, surface: WatchSurface, action: ColorAction) {
  return desktopOperation(`${surface}-canvas-${action}`, async () => {
    // Poll outside the page: waitForFunction evaluates a string in the
    // document, which the product's nonce-only CSP correctly rejects.
    const image = page.locator(canvas);
    const deadline = performance.now() + 4000;
    let last: "watch-hidden" | "no-current-frame" | "unexpected-frame-color" = "no-current-frame";
    while (performance.now() < deadline) {
      const state = await image.evaluate((node, wantedChannel) => {
        const CanvasElement = node.ownerDocument.defaultView?.HTMLCanvasElement;
        if (!CanvasElement || !(node instanceof CanvasElement) ||
            node.dataset.mcpVm2FrameCurrent !== "true") {
          return node.ownerDocument.visibilityState === "hidden" ? "watch-hidden" : "no-current-frame";
        }
        const rgb = node.getContext("2d")?.getImageData(22, 22, 1, 1).data;
        return !!rgb && (rgb[wantedChannel] ?? 0) > 135 &&
          [0, 1, 2].every(i => i === wantedChannel || (rgb[i] ?? 255) < 100)
          ? "expected-frame" : "unexpected-frame-color";
      }, wanted, { timeout: Math.max(1, Math.ceil(deadline - performance.now())) });
      if (state === "expected-frame" && performance.now() <= deadline) return;
      if (state !== "expected-frame") last = state;
      const rest = deadline - performance.now();
      if (rest > 0) await new Promise<void>(resolve => setTimeout(resolve, Math.min(40, rest)));
    }
    throw new ComposedDesktopProofError(`${surface}-canvas-${action}`, last);
  });
}

async function requireUiOutcome(
  page: Page, operation: "pairing-proof-of-possession" | "desktop-channel-ready",
  expected: string, refusal: string, refusalCode: "pairing-rejected" | "transport-closed",
) {
  const outcome = await page.getByText(expected, { exact: true })
    .or(page.getByText(refusal, { exact: true })).waitFor({ timeout: 4000 }).then(() =>
      page.getByText(expected, { exact: true }).isVisible());
  if (!outcome) throw new ComposedDesktopProofError(operation, refusalCode);
}

/** Both authentic Viewer sessions already watch the exact native child
 * URL; caller must install the real desktop route, never a mock input echo. */
export async function proveComposedDesktop(pc: Page, iphone: Page, link: string, password: string) {
  await desktopOperation("separate-watch-sessions", async () => {
    if (pc.context() === iphone.context() || pc.url() !== link || iphone.url() !== link ||
        await iphone.locator(toggle).isVisible() || await iphone.locator(pairLink).isVisible()) {
      throw new ComposedDesktopProofError("separate-watch-sessions", "watch-scope-or-mode-mismatch");
    }
  });
  await desktopOperation("watch-client-ready", async () => {
    const state = await pc.locator(toggle).evaluateAll(nodes => {
      if (nodes.length !== 1) return "watch-toolbar-missing";
      return nodes[0].ownerDocument.defaultView?.matchMedia("(pointer:fine)").matches
        ? "ready" : "watch-pointer-not-fine";
    });
    if (state !== "ready") throw new ComposedDesktopProofError("watch-client-ready", state);
    await pc.locator(pairLink).waitFor({ state: "visible", timeout: 4000 });
  });
  const setup = await desktopOperation("pairing-page", async () => pc.context().newPage());
  let pairingFailure: unknown;
  try {
    await desktopOperation("owner-sign-in", async () => {
      await setup.goto(new URL("/setup/vm2/desktop", link).href, { referer: link });
      const login = setup.getByRole("button", { name: "Entrar", exact: true });
      if (await login.isVisible()) {
        await setup.getByLabel("Senha do proprietário").fill(password);
        await login.click();
      }
    });
    await desktopOperation("pairing-proof-of-possession", async () => {
      const approval = setup.getByRole("button", { name: "Autorizar este navegador", exact: true });
      await approval.waitFor({ timeout: 4000 });
      await setup.getByLabel("Senha do proprietário").fill(password);
      await approval.click();
      await requireUiOutcome(setup, "pairing-proof-of-possession", "Controle autorizado neste navegador.",
        "Não foi possível confirmar o controle neste navegador.", "pairing-rejected");
    });
  } catch (error) {
    pairingFailure = error;
    throw error;
  } finally {
    try { await desktopOperation("pairing-page-close", async () => setup.close()); }
    catch (cleanup) {
      if (!pairingFailure) throw cleanup;
      // The parent gate reports the primary separately. Keep this diagnostic
      // independent so closing the fixture tab cannot mask rejected pairing.
      const code = cleanup instanceof ComposedDesktopProofError ? cleanup.code : fixtureBoundaryCode(cleanup);
      process.stderr.write("[vm2-native-proof] " + JSON.stringify({
        phase: "cleanup", stage: "desktop-pairing", operation: "pairing-page-close", code,
      }) + "\n");
    }
  }

  // The already-open canonical Viewer must discover pairing on its own.
  // Check before explicitly focusing it; no reload/focus can make this pass.
  await desktopOperation("paired-toggle-ready", async () =>
    pc.locator(toggle).waitFor({ state: "visible", timeout: 4000 }));
  await desktopOperation("PC-front", async () => pc.bringToFront());
  await Promise.all([expectColor(pc, 0, "PC", "initial"), expectColor(iphone, 0, "mobile", "initial")]);
  await desktopOperation("control-toggle", async () => pc.locator(toggle).click({ timeout: 4000 }));
  await desktopOperation("desktop-channel-ready", async () =>
    requireUiOutcome(pc, "desktop-channel-ready", "Controle ativo neste PC. Selecione a imagem para usar o teclado.",
      "Controle encerrado. O acompanhamento continua.", "transport-closed"));
  const image = pc.locator(canvas);
  await desktopOperation("PC-click", async () => {
    const position = await image.evaluate(node => {
      const view = node as unknown as { width: number; height: number; getBoundingClientRect(): { width: number; height: number } };
      const box = view.getBoundingClientRect();
      return { x: 60 * box.width / view.width, y: 75 * box.height / view.height };
    });
    await image.click({ position, timeout: 4000 });
  });
  await Promise.all([expectColor(pc, 2, "PC", "after-click"), expectColor(iphone, 2, "mobile", "after-click")]);
  await desktopOperation("PC-idle", async () =>
    pc.locator('[data-mcp-vm2-control-idle="true"]').waitFor({ timeout: 4000 }));
  await desktopOperation("PC-typing", async () => pc.keyboard.press("x"));
  await Promise.all([expectColor(pc, 1, "PC", "after-typing"), expectColor(iphone, 1, "mobile", "after-typing")]);
  await desktopOperation("mobile-view-only", async () => {
    if (await iphone.locator(toggle).isVisible() || iphone.url() !== link) {
      throw new ComposedDesktopProofError("mobile-view-only", "watch-scope-or-mode-mismatch");
    }
  });
}
