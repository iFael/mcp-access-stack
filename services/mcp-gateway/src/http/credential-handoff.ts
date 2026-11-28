import type { CredentialHandoff } from "@vs-code-gpt/local-agent";
import type { RequestHandler } from "express";
import { z } from "zod";
import type { AuthenticatedRequest } from "./mcp-middleware.js";

const id = z.uuid();
const encoded = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/u);
const requestSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("inspect"), id }),
  z.strictObject({
    action: z.literal("submit"),
    id,
    envelope: z.strictObject({
      publicKey: encoded(342),
      iv: encoded(16),
      ciphertext: encoded(21846),
      tag: encoded(22),
    }),
  }),
]);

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
    const parsed = requestSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "invalid_credential_envelope" });
      return;
    }
    const input = parsed.data;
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
