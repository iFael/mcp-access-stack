import type { CredentialEnvelope } from "@mcp-access-stack/edge-protocol";

// Public, fixed test fixture only. Never accept a caller-supplied secret.
// The challenge comes from the signed, owner-bound qualification receipt.
export async function encryptSyntheticQualification(challenge: unknown): Promise<CredentialEnvelope> {
  if (typeof challenge !== "object" || challenge === null) throw Error("invalid_qualification_challenge");
  const c = challenge as Record<string, unknown>;
  if (typeof c.publicKey !== "string" || typeof c.salt !== "string" ||
      typeof c.context !== "string" || typeof c.expiresAt !== "number" ||
      c.expiresAt <= Date.now()) throw Error("invalid_qualification_challenge");
  const decode = (value: string) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));
  const encode = (value: Uint8Array) => btoa(String.fromCharCode(...value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const secret = new TextEncoder().encode("mcp-v3-synthetic-credential-qualification");
  let shared: Uint8Array<ArrayBuffer> | undefined;
  let encrypted: Uint8Array<ArrayBuffer> | undefined;
  try {
    const subtle = crypto.subtle;
    const server = await subtle.importKey("spki", decode(c.publicKey), { name: "ECDH", namedCurve: "P-256" }, false, []);
    const keys = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    shared = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: server }, keys.privateKey, 256));
    const base = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
    const context = new TextEncoder().encode(c.context);
    const aes = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: decode(c.salt), info: context }, base,
      { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    encrypted = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: context, tagLength: 128 }, aes, secret));
    const publicKey = encode(new Uint8Array(await subtle.exportKey("spki", keys.publicKey)));
    if (c.expiresAt <= Date.now()) throw Error("qualification_challenge_expired");
    return { publicKey, iv: encode(iv), ciphertext: encode(encrypted.subarray(0, -16)), tag: encode(encrypted.subarray(-16)) };
  } finally {
    secret.fill(0); shared?.fill(0); encrypted?.fill(0);
  }
}
