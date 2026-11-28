// The only wire data accepted by the owner-input relay. No plaintext field,
// caller-supplied owner, consumer selection or execution command is supported.
export const CREDENTIAL_HANDOFF_PATH = "/_credentials/handoff";
export const CREDENTIAL_HANDOFF_MAX_BYTES = 24 * 1024;

export type CredentialEnvelope = {
  publicKey: string;
  iv: string;
  ciphertext: string;
  tag: string;
};

export type CredentialInputRequest =
  | { action: "inspect"; id: string }
  | { action: "submit"; id: string; envelope: CredentialEnvelope };

export function isCredentialTicketId(value: unknown): value is string {
  return typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exact(value: Record<string, unknown>, keys: string): boolean {
  return Object.keys(value).sort().join(",") === keys;
}

function encoded(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max &&
    /^[A-Za-z0-9_-]+$/u.test(value);
}

export function parseCredentialInput(value: unknown): CredentialInputRequest | null {
  if (!record(value) || !isCredentialTicketId(value.id)) return null;
  if (value.action === "inspect" && exact(value, "action,id")) {
    return { action: "inspect", id: value.id };
  }
  if (value.action !== "submit" || !exact(value, "action,envelope,id")) return null;
  const e = value.envelope;
  if (!record(e) || !exact(e, "ciphertext,iv,publicKey,tag") ||
      !encoded(e.publicKey, 342) || !encoded(e.iv, 16) || e.iv.length !== 16 ||
      !encoded(e.ciphertext, 21846) || !encoded(e.tag, 22) || e.tag.length !== 22) return null;
  return { action: "submit", id: value.id,
    envelope: { publicKey: e.publicKey, iv: e.iv, ciphertext: e.ciphertext, tag: e.tag } };
}

const STATES = new Set([
  "awaiting_input", "ready", "running", "succeeded", "outcome_unknown", "cancelled", "expired",
]);
export function parseCredentialStateReceipt(value: unknown): { state: string } | null {
  return record(value) && exact(value, "state") && typeof value.state === "string" && STATES.has(value.state)
    ? { state: value.state } : null;
}
const BINDING_KEYS = ["ownerUserId", "workspaceId", "provider", "consumer", "operationId"] as const;
function field(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9._:-]{1,200}$/u.test(value);
}

// Reject any unexpected response fields (including credential material) rather
// than copying an upstream response verbatim into the owner's browser.
export function parseCredentialInputReceipt(
  value: unknown, input: CredentialInputRequest, ownerUserId: string,
): Record<string, unknown> | null {
  if (!record(value) || typeof value.state !== "string" || !STATES.has(value.state)) return null;
  if (input.action === "submit") {
    return parseCredentialStateReceipt(value);
  }
  const binding = value.binding;
  if (!record(binding) || !exact(binding, "consumer,operationId,ownerUserId,provider,workspaceId") ||
      binding.ownerUserId !== ownerUserId || !BINDING_KEYS.every(key => field(binding[key]))) return null;
  if (value.state !== "awaiting_input") {
    return exact(value, "binding,state") ? { binding, state: value.state } : null;
  }
  const c = value.challenge;
  if (!exact(value, "binding,challenge,state") || !record(c) ||
      !exact(c, "context,expiresAt,id,publicKey,salt") || c.id !== input.id ||
      !encoded(c.publicKey, 342) || !encoded(c.salt, 43) || c.salt.length !== 43 ||
      typeof c.expiresAt !== "number" || !Number.isSafeInteger(c.expiresAt) || c.expiresAt <= 0 ||
      c.context !== JSON.stringify(["mcp-v3-credential-handoff-v1", input.id,
        JSON.stringify(BINDING_KEYS.map(key => binding[key])), c.expiresAt])) return null;
  return { binding, state: value.state, challenge: c };
}
