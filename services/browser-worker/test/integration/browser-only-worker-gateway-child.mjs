// Test-only: separate Gateway process calls the actual Worker HTTP listener.
import { readBrowserOnlyWorkerFrame } from "../../../mcp-gateway/src/browser/browser-only-worker-frame-client.ts";

process.on("message", async ({ origin, token, grantId, requestId }) => {
  const jpeg = await readBrowserOnlyWorkerFrame({ origin, transportBearer: token, maxPayloadBytes: 384 * 1024 }, {
    grantId, requestId, signal: AbortSignal.timeout(2_000), isCurrent: () => true,
  });
  process.send?.({ pid: process.pid, jpeg: jpeg === null ? null : Buffer.from(jpeg).toString("base64") });
});
