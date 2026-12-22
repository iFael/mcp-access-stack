/** Explicit finite VM2 page input. This decodes text, not authorization. The
 * receiver must still match the private live lease, selected Page, desktop
 * capability and input safety gate before touching any browser. */
import { isBrowserOnlyViewerTaskId } from "./browser-only-inherited-authority.js";

export const MAX_BROWSER_ONLY_DESKTOP_INPUT_BYTES = 4_096;
export const MAX_BROWSER_ONLY_DESKTOP_INPUT_MS = 1_000;
const MAX_SEQUENCE = 65_535;
const MAX_VIEWPORT = 16_384;
const MAX_SCROLL = 1_200;
const MAX_TEXT_BYTES = 256;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?![\s\S])/u;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}(?![\s\S])/u;
const SITE = /^[a-z0-9][a-z0-9-]{0,63}(?![\s\S])/u;
const SHA = /^[a-f0-9]{64}(?![\s\S])/u;
const SIGNATURE = /^[a-f0-9]{128}(?![\s\S])/u;
const PAGE_KEYS = ["ArrowDown", "ArrowLeft", "ArrowRight", "ArrowUp", "Backspace",
  "Delete", "End", "Enter", "Escape", "Home", "PageDown", "PageUp", "Tab"] as const;
const encode = new TextEncoder();

type Coordinates = Readonly<{ x: number; y: number; width: number; height: number }>;
export type BrowserOnlyDesktopEvent = Readonly<{ frameDigest?: string }> & (
  | (Coordinates & Readonly<{ kind: "click" }>)
  | (Coordinates & Readonly<{ kind: "scroll"; deltaX: number; deltaY: number }>)
  | Readonly<{ kind: "key"; key: typeof PAGE_KEYS[number] }>
  | Readonly<{ kind: "text"; text: string }>);

export type BrowserOnlyDesktopClientMessage =
  | Readonly<{ type: "proof"; id: string; signature: string }>
  | Readonly<{ type: "input"; sequence: number; event: BrowserOnlyDesktopEvent }>;

export type BrowserOnlyDesktopInputBinding = Readonly<{
  ownerUserId: string; registrationId: string; runtimeId: string; browserEpoch: string; operationId: string;
  attemptId: string; sessionId: string; taskId: string; slotRevision: number; connectionGeneration: number;
  policyRevision: number; originSha256: string; siteId: string; tabId: string; selectionRevision: number;
  leaseExpiresAtMs: number;
}>;
export type BrowserOnlyDesktopWireRequest = Readonly<{
  version: 1; type: "desktop-input"; requestId: string; desktopId: string; sequence: number; expiresAtMs: number;
  binding: BrowserOnlyDesktopInputBinding; event: BrowserOnlyDesktopEvent;
}>;
export type BrowserOnlyDesktopWireResult = Readonly<{
  version: 1; type: "desktop-input-result"; requestId: string; desktopId: string; sequence: number;
  status: "applied" | "refused";
}>;
export type BrowserOnlyDesktopWire = BrowserOnlyDesktopWireRequest | BrowserOnlyDesktopWireResult;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;
}
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function range(v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
}
function accepts(v: unknown, pattern: RegExp): v is string {
  return typeof v === "string" && pattern.test(v);
}
function read(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw.length > MAX_BROWSER_ONLY_DESKTOP_INPUT_BYTES ||
      encode.encode(raw).byteLength > MAX_BROWSER_ONLY_DESKTOP_INPUT_BYTES) return null;
  try {
    const data: unknown = JSON.parse(raw);
    // Require the exact JSON form emitted by the isolated clients. This
    // rejects duplicated keys instead of accepting the parser's final value.
    return record(data) && JSON.stringify(data) === raw ? data : null;
  } catch { return null; }
}
export function parseBrowserOnlyDesktopEvent(v: unknown): BrowserOnlyDesktopEvent | null {
  if (!record(v)) return null;
  const digest = Object.hasOwn(v,"frameDigest") ? v.frameDigest : undefined;
  if (Object.hasOwn(v,"frameDigest") && !accepts(digest,SHA)) return null;
  const frame = typeof digest==="string" ? {frameDigest:digest} : {};
  const fields=(keys: string[])=>typeof digest==="string"?[...keys,"frameDigest"]:keys;
  if (v.kind === "key") return exact(v, fields(["kind", "key"])) && PAGE_KEYS.includes(v.key as typeof PAGE_KEYS[number])
    ? Object.freeze({ kind: "key", key: v.key as typeof PAGE_KEYS[number], ...frame }) : null;
  if (v.kind === "text") {
    return exact(v, fields(["kind", "text"])) && typeof v.text === "string" && v.text.length > 0 &&
      v.text.length <= MAX_TEXT_BYTES && encode.encode(v.text).byteLength <= MAX_TEXT_BYTES &&
      !/[\p{Cc}\p{Cs}]/u.test(v.text) ? Object.freeze({ kind: "text", text: v.text, ...frame }) : null;
  }
  if (!range(v.width, 1, MAX_VIEWPORT) || !range(v.height, 1, MAX_VIEWPORT) ||
      !range(v.x, 0, v.width - 1) || !range(v.y, 0, v.height - 1)) return null;
  const coordinates = { x: v.x, y: v.y, width: v.width, height: v.height };
  if (v.kind === "click" && exact(v, fields(["kind", "x", "y", "width", "height"]))) return Object.freeze({ kind: "click", ...coordinates, ...frame });
  if (v.kind === "scroll" && exact(v, fields(["kind", "x", "y", "width", "height", "deltaX", "deltaY"])) &&
      range(v.deltaX, -MAX_SCROLL, MAX_SCROLL) && range(v.deltaY, -MAX_SCROLL, MAX_SCROLL) &&
      (v.deltaX !== 0 || v.deltaY !== 0)) return Object.freeze({ kind: "scroll", ...coordinates, deltaX: v.deltaX, deltaY: v.deltaY, ...frame });
  return null;
}
export function parseBrowserOnlyDesktopClient(raw: unknown): BrowserOnlyDesktopClientMessage | null {
  const v = read(raw);
  if (!v) return null;
  if (v.type === "proof") return exact(v, ["type", "id", "signature"]) && accepts(v.id, UUID) && accepts(v.signature, SIGNATURE)
    ? Object.freeze({ type: "proof", id: v.id, signature: v.signature }) : null;
  if (v.type !== "input" || !exact(v, ["type", "sequence", "event"]) || !range(v.sequence, 1, MAX_SEQUENCE)) return null;
  const event = parseBrowserOnlyDesktopEvent(v.event);
  return event ? Object.freeze({ type: "input", sequence: v.sequence, event }) : null;
}
const bindingFields = [
  "ownerUserId", "registrationId", "runtimeId", "browserEpoch", "operationId", "attemptId", "sessionId",
  "taskId", "slotRevision", "connectionGeneration", "policyRevision", "originSha256", "siteId", "tabId",
  "selectionRevision", "leaseExpiresAtMs",
] as const satisfies readonly (keyof BrowserOnlyDesktopInputBinding)[];
export function parseBrowserOnlyDesktopBinding(v: unknown): BrowserOnlyDesktopInputBinding | null {
  if (!record(v) || !exact(v, bindingFields) ||
      !["ownerUserId", "registrationId", "runtimeId", "tabId"].every(k => accepts(v[k], TOKEN)) ||
      !["operationId", "sessionId", "browserEpoch"].every(k => accepts(v[k], UUID)) ||
      typeof v.attemptId !== "string" || !v.attemptId.startsWith("bca_") || !UUID.test(v.attemptId.slice(4)) ||
      !isBrowserOnlyViewerTaskId(v.taskId) ||
      !accepts(v.siteId, SITE) || !accepts(v.originSha256, SHA) ||
      !["slotRevision", "connectionGeneration", "policyRevision", "selectionRevision", "leaseExpiresAtMs"]
        .every(k => range(v[k], 1))) return null;
  return Object.freeze({ ...v }) as BrowserOnlyDesktopInputBinding;
}
export function matchBrowserOnlyDesktopBinding(a: BrowserOnlyDesktopInputBinding, b: BrowserOnlyDesktopInputBinding): boolean {
  return bindingFields.every(field => a[field] === b[field]);
}
export function parseBrowserOnlyDesktopWire(raw: unknown, now = Date.now()): BrowserOnlyDesktopWire | null {
  const v = read(raw);
  if (!v || v.version !== 1 || !accepts(v.requestId, UUID) || !accepts(v.desktopId, UUID) ||
      !range(v.sequence, 1, MAX_SEQUENCE)) return null;
  const common = { requestId: v.requestId, desktopId: v.desktopId, sequence: v.sequence, version: 1 as const };
  if (v.type === "desktop-input-result") return exact(v, ["version", "type", "requestId", "desktopId", "sequence", "status"]) &&
    (v.status === "applied" || v.status === "refused") ? Object.freeze({ ...common, type: v.type, status: v.status }) : null;
  if (v.type !== "desktop-input" || !exact(v, ["version", "type", "requestId", "desktopId", "sequence", "expiresAtMs", "binding", "event"]) ||
      !range(v.expiresAtMs, now + 1, now + MAX_BROWSER_ONLY_DESKTOP_INPUT_MS)) return null;
  const binding = parseBrowserOnlyDesktopBinding(v.binding);
  const event = parseBrowserOnlyDesktopEvent(v.event);
  return binding && event && v.expiresAtMs <= binding.leaseExpiresAtMs
    ? Object.freeze({ ...common, type: v.type, expiresAtMs: v.expiresAtMs, binding, event })
    : null;
}

/** One outstanding side effect. No retries or gaps, including after timeout.
 * Rebind to another authenticated control capability after any uncertainty. */
export function createBrowserOnlyDesktopInputSequence() {
  let next = 1;
  let inFlight: number | undefined;
  let ended = false;
  const close = () => { ended = true; inFlight = undefined; };
  return Object.freeze({
    begin(sequence: number): boolean {
      if (ended || inFlight !== undefined || sequence !== next || !range(sequence, 1, MAX_SEQUENCE)) {
        close();
        return false;
      }
      inFlight = sequence;
      return true;
    },
    finish(sequence: number, status: "applied" | "refused" | "uncertain"): boolean {
      if (ended || inFlight !== sequence || status !== "applied") { close(); return false; }
      inFlight = undefined;
      next++;
      return true;
    },
    close,
  });
}
