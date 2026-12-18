import type { EdgeAccountStore } from "./account-store.js";

export type TrustedBrowserOnlyPublicPinScope = Readonly<{
  registrationId: string;
  runtimeId: string;
  auxiliaryInventoryId: string;
  audience: string;
  keyFingerprint: string;
  expiresAt: string;
}>;

type BrowserOnlyPublicPin = TrustedBrowserOnlyPublicPinScope & Readonly<{
  version: 2;
  ownerUserId: string;
  purpose: "browser-only";
  keyVersion: number;
  publicKeySpkiDer: Uint8Array<ArrayBuffer>;
}>;

type BrowserOnlyPublicPinProposal = Readonly<{
  expectedKeyVersion: number | null;
  next: BrowserOnlyPublicPin;
}>;

type RegistrationPrincipal = Parameters<EdgeAccountStore["resolveActiveBrowserOnlyRegistration"]>[0];

const pinFields = [
  "version", "ownerUserId", "registrationId", "runtimeId", "auxiliaryInventoryId", "purpose", "audience",
  "keyVersion", "keyFingerprint", "expiresAt", "publicKeySpkiDer",
] as const;
const ed25519SpkiLength = 44;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validFingerprint(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]{64}$/u.test(value);
}

function utcInstant(value: unknown): number | null {
  if (typeof value !== "string" || value.length !== 24) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : null;
}

function canonicalAudience(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 512) return false;
  const url = new URL(value);
  return url.protocol === "https:" && url.origin + url.pathname === value;
}

function copySpki(value: unknown): Uint8Array<ArrayBuffer> | null {
  return value instanceof Uint8Array && value.byteLength === ed25519SpkiLength ? new Uint8Array(value) : null;
}

async function canonicalEd25519Key(
  spki: Uint8Array<ArrayBuffer>, fingerprint: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  // RFC 8410 SPKI: import only as a public Ed25519 verification key. The public
  // export is compared byte-for-byte, not used to normalize an alternative encoding.
  const publicKey = await crypto.subtle.importKey("spki", spki, "Ed25519", true, ["verify"]);
  const canonical = new Uint8Array(await crypto.subtle.exportKey("spki", publicKey));
  if (publicKey.type !== "public" || canonical.length !== spki.length ||
      canonical.some((byte, index) => byte !== spki[index])) return null;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", canonical));
  const observed = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  return observed === fingerprint ? canonical : null;
}

/** Shared validation only; the returned bytes confer no approval or grant. */
export async function validateCanonicalBrowserOnlyPublicKey(
  candidate: unknown, fingerprint: unknown,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const spki = copySpki(candidate);
  if (!spki || !validFingerprint(fingerprint)) return null;
  try { return await canonicalEd25519Key(spki, fingerprint); }
  catch { return null; }
}

/**
 * Prepares canonical bytes and a comparison contract for permanent enrollment.
 * No approval, durable reservation, persistence or rotation is performed here.
 * Read-only owner grant visibility is not enrollment consent. A future writer
 * must attest the exact approval and reread the observed row in its transaction.
 */
export async function prepareBrowserOnlyPublicPin(
  accounts: EdgeAccountStore,
  principal: RegistrationPrincipal,
  trustedScope: TrustedBrowserOnlyPublicPinScope,
  publicKeySpkiDer: unknown,
  observedPin: unknown,
  expectedKeyVersion: number | null,
): Promise<BrowserOnlyPublicPinProposal | null> {
  try {
    const { userId: ownerUserId, ownerScope } = principal;
    const { registrationId, runtimeId, auxiliaryInventoryId, audience, keyFingerprint, expiresAt } = trustedScope;
    const candidateExpiryMs = utcInstant(expiresAt);
    const candidateSpki = copySpki(publicKeySpkiDer);
    if (ownerScope !== "owner" || typeof ownerUserId !== "string" || !candidateSpki || candidateExpiryMs === null ||
        typeof runtimeId !== "string" || runtimeId.length !== 39 ||
        !/^rt_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(runtimeId) ||
        typeof auxiliaryInventoryId !== "string" || auxiliaryInventoryId.trim() !== auxiliaryInventoryId ||
        !/^[a-z0-9][a-z0-9._:-]{0,127}$/u.test(auxiliaryInventoryId) || !canonicalAudience(audience) ||
        !validFingerprint(keyFingerprint) || !isRecord(observedPin) || !Object.hasOwn(observedPin, "state")) return null;

    let keyVersion = 1;
    let previous: { spki: Uint8Array<ArrayBuffer>; fingerprint: string; expiryMs: number } | null = null;
    if (observedPin.state === "present" && Object.keys(observedPin).length === 2 && Object.hasOwn(observedPin, "record")) {
      const current = observedPin.record;
      if (!isRecord(current) || Object.keys(current).length !== pinFields.length ||
          !pinFields.every(field => Object.hasOwn(current, field)) || current.version !== 2 ||
          current.ownerUserId !== ownerUserId || current.registrationId !== registrationId ||
          current.runtimeId !== runtimeId || current.auxiliaryInventoryId !== auxiliaryInventoryId ||
          current.purpose !== "browser-only" || current.audience !== audience ||
          !validFingerprint(current.keyFingerprint) || current.keyFingerprint === keyFingerprint ||
          typeof expectedKeyVersion !== "number" || !Number.isSafeInteger(expectedKeyVersion) || expectedKeyVersion < 1 ||
          expectedKeyVersion === Number.MAX_SAFE_INTEGER || current.keyVersion !== expectedKeyVersion) return null;
      const spki = copySpki(current.publicKeySpkiDer);
      const expiryMs = utcInstant(current.expiresAt);
      if (!spki || expiryMs === null) return null;
      previous = { spki, fingerprint: current.keyFingerprint, expiryMs };
      keyVersion = expectedKeyVersion + 1;
    } else if (observedPin.state !== "absent" || Object.keys(observedPin).length !== 1 || expectedKeyVersion !== null) {
      return null;
    }

    const canonical = await canonicalEd25519Key(candidateSpki, keyFingerprint);
    if (!canonical || (previous && !await canonicalEd25519Key(previous.spki, previous.fingerprint))) return null;
    const grant = await accounts.resolveActiveBrowserOnlyRegistration({ userId: ownerUserId, ownerScope }, registrationId);
    const grantExpiryMs = utcInstant(grant?.expiresAt);
    const now = Date.now();
    if (!grant || grant.ownerUserId !== ownerUserId || grant.id !== registrationId || grant.routeClass !== "browser-only" ||
        grant.revokedAt !== undefined || grantExpiryMs === null || now >= candidateExpiryMs ||
        (previous && now >= previous.expiryMs) || candidateExpiryMs > grantExpiryMs) return null;

    return {
      expectedKeyVersion,
      next: {
        version: 2, ownerUserId, registrationId, runtimeId, auxiliaryInventoryId, purpose: "browser-only",
        audience, keyVersion, keyFingerprint, expiresAt, publicKeySpkiDer: canonical,
      },
    };
  } catch {
    return null;
  }
}
