// Dedicated qualification channel. The relay is not a signer and must never
// receive this key. Request and response domains are disjoint.
export const CREDENTIAL_SERVICE_PATH = "/internal/v1/credential-qualification";
export const CREDENTIAL_SERVICE_MAX_FRAME = 32 * 1024;
export const CREDENTIAL_SERVICE_MAX_WIRE = CREDENTIAL_SERVICE_MAX_FRAME * 2 + 1024;
const TTL_MS = 30_000;
const NONCE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const MAC = /^[a-f0-9]{64}$/u;
export type CredentialServiceDirection = "request" | "response";
export type CredentialServiceFrame = Readonly<{
  nonce: string;
  issuedAt: number;
  body: string;
  mac: string;
}>;

export async function importCredentialServiceKey(bytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  if (bytes.byteLength !== 32) throw new Error("invalid_service_key");
  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

function canonical(direction: CredentialServiceDirection, frame: Omit<CredentialServiceFrame, "mac">): Uint8Array<ArrayBuffer> {
  if (!NONCE.test(frame.nonce) || !Number.isSafeInteger(frame.issuedAt) || frame.issuedAt < 0 ||
      typeof frame.body !== "string" || frame.body.length > CREDENTIAL_SERVICE_MAX_FRAME ||
      new TextEncoder().encode(frame.body).byteLength > CREDENTIAL_SERVICE_MAX_FRAME) throw new Error("invalid_service_frame");
  return new TextEncoder().encode(JSON.stringify(["mcp-v3:credential-qualification:v1", direction,
    CREDENTIAL_SERVICE_PATH, frame.nonce, frame.issuedAt, frame.body]));
}

export async function signCredentialServiceFrame(key: CryptoKey, direction: CredentialServiceDirection,
    body: string, nonce: string = crypto.randomUUID(), issuedAt = Date.now()): Promise<CredentialServiceFrame> {
  const frame = { nonce, issuedAt, body };
  const signature = await crypto.subtle.sign("HMAC", key, canonical(direction, frame));
  return { ...frame, mac: [...new Uint8Array(signature)].map(byte => byte.toString(16).padStart(2, "0")).join("") };
}

// Structural validation only, for the untrusted transport. Never use the
// contents until verifyCredentialServiceFrame authenticates them.
export function parseCredentialServiceFrame(value: unknown): CredentialServiceFrame | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const f = value as Record<string, unknown>;
  if (Object.keys(f).sort().join(",") !== "body,issuedAt,mac,nonce" ||
      typeof f.nonce !== "string" || typeof f.issuedAt !== "number" ||
      typeof f.body !== "string" || typeof f.mac !== "string" || !MAC.test(f.mac) ||
      !NONCE.test(f.nonce) || !Number.isSafeInteger(f.issuedAt) || f.issuedAt < 0 ||
      f.body.length > CREDENTIAL_SERVICE_MAX_FRAME ||
      new TextEncoder().encode(f.body).byteLength > CREDENTIAL_SERVICE_MAX_FRAME) return null;
  return { nonce: f.nonce, issuedAt: f.issuedAt, body: f.body, mac: f.mac };
}

export async function readCredentialServiceFrame(response: Response): Promise<CredentialServiceFrame | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  try {
    let bytes = 0;
    let text = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > CREDENTIAL_SERVICE_MAX_WIRE) { await reader.cancel(); return null; }
      text += decoder.decode(next.value, { stream: true });
    }
    text += decoder.decode();
    return parseCredentialServiceFrame(JSON.parse(text));
  } catch { return null; }
  finally { reader.releaseLock(); }
}

// Verify before parsing or using body, including challenge public keys.
export async function verifyCredentialServiceFrame(key: CryptoKey, direction: CredentialServiceDirection,
    value: unknown, now = Date.now(), expectedNonce?: string): Promise<CredentialServiceFrame | null> {
  const frame = parseCredentialServiceFrame(value);
  if (!frame || (expectedNonce !== undefined && frame.nonce !== expectedNonce) ||
      Math.abs(now - frame.issuedAt) > TTL_MS) return null;
  try {
    const tag = Uint8Array.from(frame.mac.match(/../gu)!, hex => Number.parseInt(hex, 16));
    return await crypto.subtle.verify("HMAC", key, tag, canonical(direction, frame)) ? frame : null;
  } catch { return null; }
}
