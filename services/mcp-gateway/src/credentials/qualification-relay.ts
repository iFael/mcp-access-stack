import type { RequestHandler } from "express";
import { CREDENTIAL_SERVICE_PATH, parseCredentialServiceFrame,
  readCredentialServiceFrame } from "@mcp-access-stack/edge-protocol";

// Fixed loopback destination, no signing key in this shared process.
// Return only a structurally valid envelope; Edge verifies its MAC.
export function credentialQualificationRelay(fetchImpl: typeof fetch = fetch): RequestHandler {
  return async (request, response) => {
    const frame = parseCredentialServiceFrame(request.body);
    if (!frame) {
      response.status(400).json({ error: "invalid_qualification_frame" });
      return;
    }
    try {
      const upstream = await fetchImpl("http://127.0.0.1:9383" + CREDENTIAL_SERVICE_PATH, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(frame), redirect: "error", signal: AbortSignal.timeout(8_000),
      });
      if (!upstream.ok) {
        response.status(503).json({ error: "qualification_unavailable" });
        return;
      }
      const receipt = await readCredentialServiceFrame(upstream);
      if (!receipt || receipt.nonce !== frame.nonce) {
        response.status(503).json({ error: "qualification_outcome_unknown" });
        return;
      }
      response.json(receipt);
    } catch {
      response.status(503).json({ error: "qualification_outcome_unknown" });
    }
  };
}
