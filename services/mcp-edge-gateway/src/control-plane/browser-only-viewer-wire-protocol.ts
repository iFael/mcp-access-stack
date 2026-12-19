/** One authenticated same-origin response, a bounded sequence of length-prefixed
 * JPEGs, and EOF as terminal. Neither the media type nor the framing grants access. */
export const BROWSER_ONLY_VIEWER_WIRE_MEDIA = "application/vnd.mcp.browser-view-v1";
export const BROWSER_ONLY_VIEWER_WIRE_TTL_HEADER = "x-mcp-browser-view-ttl-ms";
export const BROWSER_ONLY_VIEWER_WIRE_MAX_MS = 5_000;
export const BROWSER_ONLY_VIEWER_FRAME_BYTES = 384 * 1024;
export const BROWSER_ONLY_VIEWER_RECORD_PREFIX_BYTES = 4;
