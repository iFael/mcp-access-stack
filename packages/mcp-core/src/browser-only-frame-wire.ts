import {
  readBrowserOnlyInheritedGrant,
  type BrowserOnlyInheritedGrant,
} from "./browser-only-inherited-authority.js";

export const MAX_BROWSER_ONLY_JPEG_BYTES = 384 * 1024;
const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_BROWSER_ONLY_JPEG_BYTES / 3);
export const MAX_BROWSER_ONLY_FRAME_WIRE_BYTES = MAX_BASE64_LENGTH + 256;
const MAX_REQUEST_BYTES = 4_096;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export type BrowserOnlyFrameWire =
  | Readonly<{ type: "frame"; version: 1; requestId: string; grant: BrowserOnlyInheritedGrant }>
  | Readonly<{ type: "reply"; version: 1; requestId: string; grantId: string; jpeg?: string }>
  | Readonly<{ type: "ended" | "cancel"; version: 1; grantId: string }>;

function id(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && ID.test(value);
}

export function encodeBrowserOnlyFrameWire(value: BrowserOnlyFrameWire): string {
  // Fixed order for the canonical envelope. The nested grant is already
  // projected by the internal authority, never from the viewer request.
  switch (value.type) {
    case "frame":
      return JSON.stringify({ type: value.type, version: 1, requestId: value.requestId, grant: value.grant });
    case "reply":
      return JSON.stringify({ type: value.type, version: 1, requestId: value.requestId, grantId: value.grantId, jpeg: value.jpeg });
    default:
      return JSON.stringify({ type: value.type, version: 1, grantId: value.grantId });
  }
}

/** A shape and size check only. An already admitted socket and an exact
 * current grant/request must be checked by the caller before decoding pixels. */
export function readBrowserOnlyFrameWire(text: string, now = Date.now()): BrowserOnlyFrameWire | null {
  if (typeof text !== "string" || text.length > MAX_BROWSER_ONLY_FRAME_WIRE_BYTES ||
      new TextEncoder().encode(text).byteLength > MAX_BROWSER_ONLY_FRAME_WIRE_BYTES) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const { type, version, requestId, grantId, grant, jpeg } = value as Record<string, unknown>;
    if (version !== 1) return null;
    let result: BrowserOnlyFrameWire | undefined;
    if (type === "frame" && text.length <= MAX_REQUEST_BYTES && id(requestId)) {
      const projected = readBrowserOnlyInheritedGrant(grant, now);
      if (projected) result = { type, version, requestId, grant: projected };
    } else if (type === "reply" && id(requestId) && id(grantId) &&
        (jpeg === undefined || (typeof jpeg === "string" && jpeg.length >= 8 && jpeg.length <= MAX_BASE64_LENGTH))) {
      result = { type, version, requestId, grantId, ...(jpeg === undefined ? {} : { jpeg }) };
    } else if ((type === "ended" || type === "cancel") && id(grantId)) {
      result = { type, version, grantId };
    }
    // In particular, duplicate properties or unknown fields are not accepted.
    return result && encodeBrowserOnlyFrameWire(result) === text ? result : null;
  } catch { return null; }
}

export function decodeBrowserOnlyJpeg(value: string | undefined): Uint8Array<ArrayBuffer> | null {
  if (typeof value !== "string" || value.length < 8 || value.length > MAX_BASE64_LENGTH ||
      value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) return null;
  try {
    const bytes = atob(value);
    if (bytes.length < 4 || bytes.length > MAX_BROWSER_ONLY_JPEG_BYTES || btoa(bytes) !== value ||
        bytes.charCodeAt(0) !== 255 || bytes.charCodeAt(1) !== 216 ||
        bytes.charCodeAt(bytes.length - 2) !== 255 || bytes.charCodeAt(bytes.length - 1) !== 217) return null;
    return Uint8Array.from(bytes, byte => byte.charCodeAt(0));
  } catch { return null; }
}
