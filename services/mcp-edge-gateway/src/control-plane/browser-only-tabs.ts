const MAX_REPLY_BYTES = 16_384;
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const encoder = new TextEncoder();

export type BrowserOnlyTabsResult =
  | Readonly<{ status: "ok"; tabRefs: readonly string[] }>
  | Readonly<{ status: "unavailable" }>;

export const unavailableBrowserOnlyTabs = Object.freeze({ status: "unavailable" as const });

export function parseBrowserOnlyTabsReply(text: string): (BrowserOnlyTabsResult & { requestId: string }) | null {
  if (text.length > MAX_REPLY_BYTES || encoder.encode(text).byteLength > MAX_REPLY_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const { type, version, requestId, status, tabRefs } = parsed as Record<string, unknown>;
    if (type !== "browser-only-tabs-result" || version !== 1 || typeof requestId !== "string" ||
        requestId.length !== 36 || !uuidV4.test(requestId)) return null;
    const keys = Object.keys(parsed).length;
    if (status === "unavailable" && keys === 4) return { status, requestId };
    if (status !== "ok" || keys !== 5 || !Array.isArray(tabRefs) || tabRefs.length > 100) return null;
    const refs = new Set<string>();
    for (const ref of tabRefs as unknown[]) {
      if (typeof ref !== "string" || ref.length === 0 || ref.length > 128 || /[^A-Za-z0-9_-]/u.test(ref) ||
          refs.has(ref)) return null;
      refs.add(ref);
    }
    return { status, requestId, tabRefs: [...refs] };
  } catch { return null; }
}
