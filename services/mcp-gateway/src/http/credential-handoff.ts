import type { CredentialHandoff } from "@vs-code-gpt/local-agent";
import type { RequestHandler } from "express";
import { parseCredentialInput } from "@mcp-access-stack/edge-protocol";
import type { AuthenticatedRequest } from "./mcp-middleware.js";

// Only the owner-input relay can enter this route. An ordinary MCP OAuth
// principal, even an owner principal, is not an owner-input session.
export const requireCredentialInputPrincipal: RequestHandler = (request: AuthenticatedRequest, response, next) => {
  const userId = request.auth?.extra?.userId;
  if (typeof userId !== "string" ||
      request.auth?.extra?.ownerScope !== "owner" ||
      request.auth.extra.subject !== "credential-owner:" + userId ||
      !request.auth.scopes.includes("credentials:input")) {
    response.status(403).json({ error: "credential_input_forbidden" });
    return;
  }
  next();
};

export function credentialHandoffHandler(broker: CredentialHandoff): RequestHandler {
  return (request: AuthenticatedRequest, response) => {
    const owner = request.auth?.extra?.userId;
    if (typeof owner !== "string") {
      response.status(403).json({ error: "credential_input_forbidden" });
      return;
    }
    const input = parseCredentialInput(request.body);
    if (!input) {
      response.status(400).json({ error: "invalid_credential_envelope" });
      return;
    }
    const ticket = broker.inspectForOwner(owner, input.id);
    if (!ticket) {
      response.status(404).json({ error: "credential_ticket_unavailable" });
      return;
    }
    if (input.action === "inspect") {
      response.json(ticket);
      return;
    }
    // The consumer, not the HTTP caller, controls execution and reconciliation.
    const state = broker.submitForOwner(owner, input.id, input.envelope);
    response.status(state === "denied" ? 400 : 200).json({ state });
  };
}
