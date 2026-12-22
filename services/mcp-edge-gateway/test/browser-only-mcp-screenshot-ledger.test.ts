import { expect, it } from "@jest/globals";
import { MAX_MCP_SCREENSHOT_CLAIMS, matchesBrowserOnlyMcpScreenshotClaim, planBrowserOnlyMcpScreenshotClaim } from
  "../src/control-plane/browser-only-mcp-screenshot-ledger.js";

const uuid = (n: number) => "86000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");
const attempt = { attemptId: "bca_" + uuid(1), boundAtMs: 1_000, leaseExpiresAtMs: 2_000 };
const next = { attemptId: "bca_" + uuid(2), boundAtMs: 2_000, leaseExpiresAtMs: 3_000 };
const claim = (n: number) => ({ captureId: uuid(100 + n), grantId: uuid(200 + n) });

it("charges all claimed captures, rejects replay and retains only one non-overlapping attempt", () => {
  let row: ReturnType<typeof planBrowserOnlyMcpScreenshotClaim> | undefined;
  for (let i = 0; i < MAX_MCP_SCREENSHOT_CLAIMS; i++) {
    row = planBrowserOnlyMcpScreenshotClaim(row, attempt, claim(i));
    expect(row).not.toBeNull();
    // Claims count even when capture or publication never returned a result.
    expect(matchesBrowserOnlyMcpScreenshotClaim(row, attempt, claim(i))).toBe(true);
    expect(planBrowserOnlyMcpScreenshotClaim(row, attempt, { ...claim(i), grantId: uuid(700) })).toBeNull();
  }
  expect(planBrowserOnlyMcpScreenshotClaim(row, attempt, claim(30))).toBeNull();
  expect(planBrowserOnlyMcpScreenshotClaim(row, { ...next, boundAtMs: 1_999 }, claim(30))).toBeNull();
  expect(planBrowserOnlyMcpScreenshotClaim(row, { ...attempt, boundAtMs: 2_000, leaseExpiresAtMs: 3_000 }, claim(30))).toBeNull();
  const rolled = planBrowserOnlyMcpScreenshotClaim(row, next, claim(30));
  expect(rolled?.claims).toEqual([claim(30)]);
  expect(matchesBrowserOnlyMcpScreenshotClaim(rolled, attempt, claim(0))).toBe(false);
  expect(planBrowserOnlyMcpScreenshotClaim(rolled, attempt, claim(31))).toBeNull();
});

it("fail-closes on mismatched ownership of a claim or malformed persistent state", () => {
  const row = planBrowserOnlyMcpScreenshotClaim(undefined, attempt, claim(0));
  expect(matchesBrowserOnlyMcpScreenshotClaim(row, attempt, { ...claim(0), grantId: uuid(700) })).toBe(false);
  expect(planBrowserOnlyMcpScreenshotClaim({ ...row, claims: [{ ...claim(0), jpeg: "not ledger metadata" }] }, next, claim(1))).toBeNull();
  expect(planBrowserOnlyMcpScreenshotClaim(null, next, claim(1))).toBeNull();
});
