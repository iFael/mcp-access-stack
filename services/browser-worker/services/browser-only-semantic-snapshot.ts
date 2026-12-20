import {
  browserSnapshotInputSchema, browserSnapshotResultSchema,
  type BrowserOnlyLocalSelection, type BrowserSnapshotResult,
} from "@vs-code-gpt/shared";
import type { Page } from "playwright";
import { hasBrowserCaptchaChallenge } from "./browser-captcha-detector.js";

const snapshotInput = browserSnapshotInputSchema.pick({ tabId: true, maxChars: true });
const maxDurationMs = 1_000;
const maxChars = 24_000;
const maxRawChars = 256_000;
const credentialInput = 'input[type="password" i], [autocomplete~="current-password" i], ' +
  '[autocomplete~="new-password" i], [autocomplete~="one-time-code" i], ' +
  '[contenteditable]:not([contenteditable="false" i]), [role="textbox"]:not(input):not(textarea)';

type SnapshotPorts = Readonly<{
  readSelection(): BrowserOnlyLocalSelection | null;
  /** Separate MCP observation authority, never just a viewer/session cookie. */
  authorizeSnapshot(selection: BrowserOnlyLocalSelection): boolean;
  /** A closed-over local lookup of the Page already registered for this selection. */
  readExactPage(selection: BrowserOnlyLocalSelection, signal: AbortSignal, stillAuthorized: () => boolean): Page | null;
}>;

function staticSemantics(source: string): string {
  const lines: string[] = [];
  let hiddenIndent: number | undefined;
  for (const line of source.split(/\r?\n/u)) {
    if (line.trim() === "") continue;
    const indent = line.length - line.trimStart().length;
    if (hiddenIndent !== undefined && indent > hiddenIndent) continue;
    hiddenIndent = undefined;
    // Standard ARIA output uses nested YAML-style roles. These subtrees may
    // contain current form values or destinations beyond visible label text.
    if (/^\s*-\s+(?:(?:textbox|searchbox|spinbutton|combobox|slider|option)(?=\s|:|$)|\/url:|\/value:)/iu.test(line)) {
      hiddenIndent = indent;
      continue;
    }
    lines.push(line.replace(/\s\[ref=[A-Za-z0-9_-]{1,128}\]/gu, ""));
  }
  return lines.join("\n").trim();
}

export function createBrowserOnlySemanticSnapshotReader(ports: SnapshotPorts) {
  let pending = false;
  return async (input: unknown, lifetime: AbortSignal, emit: (result: BrowserSnapshotResult) => boolean): Promise<boolean> => {
    if (pending || !(lifetime instanceof AbortSignal) || lifetime.aborted || typeof emit !== "function") return false;
    const parsed = snapshotInput.safeParse(input);
    if (!parsed.success) return false;

    let selection: BrowserOnlyLocalSelection | null;
    try { selection = ports.readSelection(); } catch { return false; }
    if (!selection || selection.phase !== "view-only-safe" || selection.ended.aborted ||
        selection.tabId !== parsed.data.tabId) return false;
    const pinned = selection;
    const documentEnded = new AbortController();
    const signal = AbortSignal.any([lifetime, pinned.ended, documentEnded.signal, AbortSignal.timeout(maxDurationMs)]);
    const authorized = () => {
      try {
        return !signal.aborted && ports.readSelection() === pinned && ports.authorizeSnapshot(pinned) === true &&
          ports.readSelection() === pinned && !signal.aborted;
      }
      catch { return false; }
    };
    if (!authorized()) return false;

    pending = true;
    const collect = Promise.resolve().then(async () => {
      if (!authorized()) return false;
      const page = ports.readExactPage(pinned, signal, authorized);
      if (!page || page.isClosed() || page.frames().length !== 1) return false;
      const mainFrame = page.mainFrame();
      const rawUrl = page.url();
      if (rawUrl.length > 8_192) return false;
      const url = new URL(rawUrl);
      if (url.protocol !== "https:" || url.username || url.password) return false;
      url.search = "";
      url.hash = "";
      const retire = () => documentEnded.abort();
      page.on("close", retire).on("crash", retire).on("frameattached", retire)
        .on("framedetached", retire).on("framenavigated", retire);
      try {
        const current = () => authorized() && !page.isClosed() && page.frames().length === 1 &&
          page.mainFrame() === mainFrame && page.url() === rawUrl &&
          ports.readExactPage(pinned, signal, authorized) === page && authorized();
        // Read only from the already selected document. Neither create/select a
        // tab nor accept arbitrary selectors, JavaScript, URLs or CDP methods.
        if (!current() || await page.locator(credentialInput).count() !== 0 || !current()) return false;
        const raw = await page.locator("body").ariaSnapshot({ timeout: maxDurationMs });
        if (!current() || raw.length > maxRawChars ||
            hasBrowserCaptchaChallenge(raw, [rawUrl]) ||
            await page.locator(credentialInput).count() !== 0 || !current()) return false;
        const safe = staticSemantics(raw);
        const budget = Math.min(parsed.data.maxChars ?? maxChars, maxChars);
        const result = browserSnapshotResultSchema.safeParse({
          tabId: pinned.tabId, url: url.href, content: safe.slice(0, budget),
          refs: [], truncated: safe.length > budget,
        });
        // Publish only in the same turn as the final positive readback.
        return result.success && current() && emit(result.data) === true;
      } finally {
        page.off("close", retire).off("crash", retire).off("frameattached", retire)
          .off("framedetached", retire).off("framenavigated", retire);
      }
    }).catch(() => false).finally(() => { pending = false; });

    // Native work may finish after cancellation. Do not clear the busy gate
    // until it settles; it can never emit after any stale boundary.
    let abort!: () => void;
    const canceled = new Promise<false>(resolve => {
      abort = () => resolve(false);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
    try { return await Promise.race([collect, canceled]); }
    finally { signal.removeEventListener("abort", abort); }
  };
}
