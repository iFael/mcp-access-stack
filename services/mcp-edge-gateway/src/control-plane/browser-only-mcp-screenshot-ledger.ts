// One bounded private row per account/auxiliary slot. The storage adapter
// must compare and put in the same verified binding transaction.
export const MCP_SCREENSHOT_CLAIMS_KEY = "browser-only:mcp-screenshot-claims:v2:auxiliary";
export const MAX_MCP_SCREENSHOT_CLAIMS = 16;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;

type ScreenshotClaim = Readonly<{ captureId: string; grantId: string }>;
type ScreenshotAttempt = Readonly<{ attemptId: string; boundAtMs: number; leaseExpiresAtMs: number }>;
type ScreenshotLedger = ScreenshotAttempt & Readonly<{ claims: readonly ScreenshotClaim[] }>;

function validAttempt(value: Partial<ScreenshotAttempt>): value is ScreenshotAttempt {
  return typeof value.attemptId === "string" && value.attemptId.startsWith("bca_") && uuid.test(value.attemptId.slice(4)) &&
    typeof value.boundAtMs === "number" && Number.isSafeInteger(value.boundAtMs) && value.boundAtMs > 0 &&
    typeof value.leaseExpiresAtMs === "number" && Number.isSafeInteger(value.leaseExpiresAtMs) &&
    value.leaseExpiresAtMs > value.boundAtMs;
}

function validClaim(value: unknown): value is ScreenshotClaim {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2) return false;
  const claim = value as Partial<ScreenshotClaim>;
  return typeof claim.captureId === "string" && uuid.test(claim.captureId) &&
    typeof claim.grantId === "string" && uuid.test(claim.grantId);
}

function readScreenshotLedger(value: unknown): ScreenshotLedger | null {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 4) return null;
  const row = value as Partial<ScreenshotLedger>;
  if (!validAttempt(row) || !Array.isArray(row.claims) ||
      row.claims.length < 1 || row.claims.length > MAX_MCP_SCREENSHOT_CLAIMS ||
      !row.claims.every(validClaim) ||
      new Set(row.claims.map(claim => claim.captureId)).size !== row.claims.length ||
      new Set(row.claims.map(claim => claim.grantId)).size !== row.claims.length) return null;
  return row as ScreenshotLedger;
}

function sameAttempt(a: ScreenshotAttempt, b: ScreenshotAttempt): boolean {
  return a.attemptId === b.attemptId && a.boundAtMs === b.boundAtMs && a.leaseExpiresAtMs === b.leaseExpiresAtMs;
}

export function planBrowserOnlyMcpScreenshotClaim(
  stored: unknown, attempt: ScreenshotAttempt, claim: ScreenshotClaim,
): ScreenshotLedger | null {
  if (!validAttempt(attempt) || !validClaim(claim)) return null;
  let claims: readonly ScreenshotClaim[] = [];
  if (stored !== undefined) {
    const row = readScreenshotLedger(stored);
    if (!row) return null;
    if (row.attemptId === attempt.attemptId) {
      if (!sameAttempt(row, attempt)) return null;
      claims = row.claims;
    } else if (row.leaseExpiresAtMs > attempt.boundAtMs) {
      // A different attempt can replace the row only once the new *verified*
      // binding starts at or after the earlier lease's end (not token expiry).
      return null;
    }
  }
  if (claims.length >= MAX_MCP_SCREENSHOT_CLAIMS ||
      claims.some(old => old.captureId === claim.captureId || old.grantId === claim.grantId)) return null;
  return { attemptId: attempt.attemptId, boundAtMs: attempt.boundAtMs, leaseExpiresAtMs: attempt.leaseExpiresAtMs,
    claims: [...claims, { captureId: claim.captureId, grantId: claim.grantId }] };
}

export function matchesBrowserOnlyMcpScreenshotClaim(
  stored: unknown, attempt: ScreenshotAttempt, claim: ScreenshotClaim,
): boolean {
  const row = readScreenshotLedger(stored);
  return row !== null && sameAttempt(row, attempt) &&
    row.claims.some(old => old.captureId === claim.captureId && old.grantId === claim.grantId);
}
