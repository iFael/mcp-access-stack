import type { RequestHandler } from "express";
import type { RemoteHostEnrollmentService } from "@vs-code-gpt/local-agent";
import { isCredentialTicketId } from "@mcp-access-stack/edge-protocol";
import type { AuthenticatedRequest } from "../http/mcp-middleware.js";

// Internal Edge-to-owner-companion only. The model and ordinary MCP principal
// never supply the HMAC. The companion sees only a wrapping public key
// and encrypted receipt; the primary shared Linux relay never sees either.
export function credentialKeyEnrollmentHandler(
  service: Pick<RemoteHostEnrollmentService, "provisionCredentialKey">,
  privateOriginReady: () => boolean,
): RequestHandler {
  return async (request: AuthenticatedRequest, response) => {
    const owner = request.auth?.extra?.userId;
    if (typeof owner !== "string" || request.auth?.extra?.ownerScope !== "owner" ||
        request.auth.extra.subject !== "credential-enrollment:" + owner ||
        request.auth.scopes.length !== 1 || !request.auth.scopes.includes("credentials:enroll")) {
      response.status(403).json({ error: "credential_enrollment_forbidden" });
      return;
    }
    const input = request.body;
    if (!input || typeof input !== "object" || Object.keys(input).sort().join(",") !== "operationId,phase,wrappingKey" ||
        !isCredentialTicketId(input.operationId) || !["inspect_credential_key", "provision_credential_key"].includes(input.phase) ||
        typeof input.wrappingKey !== "string" || !/^[A-Za-z0-9+/]{563}=$/u.test(input.wrappingKey)) {
      response.status(400).json({ error: "invalid_credential_enrollment" });
      return;
    }
    try {
      if (!privateOriginReady()) {
        response.json({ operationId: input.operationId, status: "blocked" });
        return;
      }
      const receipt = await service.provisionCredentialKey({ ...input, ownerUserId: owner }, request.signal);
      response.json({ operationId: input.operationId, ...receipt });
    } catch {
      response.status(503).json({ error: "credential_enrollment_unknown" });
    }
  };
}
