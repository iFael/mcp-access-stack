import { parseBrowserOnlyDesktopEvent, type BrowserOnlyDesktopEvent } from "@vs-code-gpt/shared";
import type { Page } from "playwright";

type Port = Readonly<{
  event: BrowserOnlyDesktopEvent;
  signal: AbortSignal;
  expiresAtMs: number;
  // Exact native Page lookup from the existing opened selection, never focus.
  readPage(): Page | null;
  stillAuthorized(): boolean;
}>;
type Result = "applied" | "refused" | "uncertain";

/** Fixed local DOM observation, not a remotely supplied script. Unknown
 * embedding/shadow targets and visible credential controls fail closed.
 * The separate Runtime gate denies any active credential operation. */
async function inspectOrdinaryPage(page: Page, event: BrowserOnlyDesktopEvent): Promise<boolean> {
  return page.evaluate((intent) => {
    // This callback runs in Chromium. Keep its minimal browser shape here
    // instead of changing the Node-only Worker's TypeScript libraries.
    type Element = {
      isConnected: boolean; shadowRoot: unknown; localName: string;
      closest(selector: string): Element | null;
      getRootNode(): unknown;
      getClientRects(): { length: number };
      readOnly?: boolean; disabled?: boolean; type?: string; isContentEditable?: boolean;
    };
    const browser = globalThis as unknown as {
      document: {
        documentElement: unknown; body: unknown; fullscreenElement: unknown; pointerLockElement: unknown;
        querySelectorAll(selector: string): Iterable<Element>;
        elementFromPoint(x: number, y: number): Element | null;
        activeElement: Element | null;
      };
      getComputedStyle(element: Element): { visibility: string };
    };
    const { document } = browser;
    if (!document.documentElement || !document.body || document.fullscreenElement || document.pointerLockElement) return false;
    for (const field of document.querySelectorAll("input[type=password],input[type=file],input[autocomplete~=one-time-code]")) {
      if (field.getClientRects().length > 0 && browser.getComputedStyle(field).visibility === "visible") return false;
    }
    const ordinary = (target: Element | null): target is Element => !!target && target.isConnected &&
      target.closest("iframe,object,embed,[inert],[data-mcp-input-protected],input[type=password],input[type=file],input[autocomplete~=one-time-code]") === null &&
      !target.shadowRoot && !target.localName.includes("-") && target.getRootNode() === document;
    if (intent.kind === "click" || intent.kind === "scroll") return ordinary(document.elementFromPoint(intent.x, intent.y));
    const focused = document.activeElement;
    if (!ordinary(focused)) return false;
    if (intent.kind === "text") {
      if (focused.localName === "textarea") return focused.readOnly === false && focused.disabled === false;
      if (focused.localName === "input") return focused.readOnly === false && focused.disabled === false &&
        typeof focused.type === "string" && ["text", "search", "email", "tel", "url"].includes(focused.type);
      return focused.isContentEditable === true;
    }
    return true;
  }, event).catch(() => false);
}

/** Called only by the B child after checking the private IPC binding and
 * authenticated desktop capability. Never selects or navigates a Page, never
 * invokes a generic action. A started side effect is uncertain if the Page
 * ends or Playwright fails. A caller must not retry it. */
export async function dispatchBrowserOnlyDesktopPageInput(port: Port): Promise<Result> {
  const event = parseBrowserOnlyDesktopEvent(port.event);
  if (!event || !Number.isSafeInteger(port.expiresAtMs)) return "refused";
  let started = false;
  try {
    const read = () => port.signal.aborted || Date.now() >= port.expiresAtMs || port.stillAuthorized() !== true
      ? null : port.readPage();
    const page = read();
    if (!page || page.isClosed()) return "refused";
    const isCurrent = () => {
      if (read() !== page || page.isClosed()) return false;
      if (event.kind !== "click" && event.kind !== "scroll") return true;
      const viewport = page.viewportSize();
      return viewport?.width === event.width && viewport.height === event.height;
    };
    if (!isCurrent() || !await inspectOrdinaryPage(page, event) || !isCurrent()) return "refused";
    started = true;
    switch (event.kind) {
      case "click": await page.mouse.click(event.x, event.y, { button: "left", clickCount: 1 }); break;
      case "scroll":
        await page.mouse.move(event.x, event.y);
        if (!isCurrent() || !await inspectOrdinaryPage(page, event) || !isCurrent()) return "uncertain";
        await page.mouse.wheel(event.deltaX, event.deltaY);
        break;
      case "key": await page.keyboard.press(event.key); break;
      case "text": await page.keyboard.insertText(event.text); break;
    }
    return isCurrent() ? "applied" : "uncertain";
  } catch { return started ? "uncertain" : "refused"; }
}
