const PROOF_TYPE = "mcp-browser-only-initial-proof-v2+jwt";
const REQUEST_TYPE = "mcp-browser-only-challenge-request-v2+jwt";
const ALGORITHM = "Ed25519";
const MAX_AGE_MS = 60_000;
const MAX_REQUEST_AGE_MS = 30_000;
const MAX_PROOF_CHARS = 4096;
const MAX_DATE_MS = 8_640_000_000_000_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
// A configured runtime identity follows Edge's broader canonical UUID rule.
const RUNTIME_ID = /^rt_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const FIELDS = [
  "version", "state", "enrollmentOperationId", "attemptId", "nonce", "ownerUserId", "registrationId",
  "runtimeId", "audience", "purpose", "slotRevision", "keyVersion", "keyFingerprint", "browserEpoch",
  "connectionGeneration", "issuedAtMs", "expiresAtMs",
] as const;

/** Loaded only from the separately enrolled local service, never from a peer or browser page. */
export type BrowserOnlySignerBinding = Readonly<{
  ownerUserId: string;
  registrationId: string;
  runtimeId: string;
  audience: string;
  purpose: "browser-only";
  slotRevision: number;
  keyVersion: 1;
  keyFingerprint: string;
  grantExpiresAtMs: number;
  /** Explicit root-pinned v2 descriptor; historical admission deadline does not authorize host reconnect. */
  schemaVersion?: 1 | 2;
}>;

function uuid(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && UUID.test(value);
}

function prefixedUuid(value: unknown, prefix: "usr_" | "brg_" | "bca_" | "bcn_" | "bcr_"): value is string {
  return typeof value === "string" && value.length === prefix.length + 36 &&
    value.startsWith(prefix) && uuid(value.slice(prefix.length));
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function time(value: unknown): value is number {
  return positiveInteger(value) && value <= MAX_DATE_MS;
}

function connectorAudience(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 512) return false;
  const url = new URL(value);
  return url.protocol === "https:" && url.pathname === "/connector" && url.origin + url.pathname === value;
}

function ownChallenge(value: unknown): Record<(typeof FIELDS)[number], unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Reflect.ownKeys(value).length !== FIELDS.length) return null;
  const result = {} as Record<(typeof FIELDS)[number], unknown>;
  for (const name of FIELDS) {
    const field = Object.getOwnPropertyDescriptor(value, name);
    if (!field?.enumerable || !Object.hasOwn(field, "value")) return null;
    result[name] = field.value;
  }
  return result;
}

function isCanonicalBinding(binding: BrowserOnlySignerBinding): boolean {
  const { ownerUserId, registrationId, runtimeId, audience, purpose, slotRevision, keyVersion, keyFingerprint, grantExpiresAtMs } = binding;
  return (binding.schemaVersion === undefined || binding.schemaVersion === 1 || binding.schemaVersion === 2) &&
    prefixedUuid(ownerUserId, "usr_") && prefixedUuid(registrationId, "brg_") &&
    typeof runtimeId === "string" && runtimeId.length === 39 && RUNTIME_ID.test(runtimeId) &&
    connectorAudience(audience) && purpose === "browser-only" && positiveInteger(slotRevision) && keyVersion === 1 &&
    typeof keyFingerprint === "string" && /^[0-9a-f]{64}$/u.test(keyFingerprint) && time(grantExpiresAtMs);
}

/** The prior VM2 authorization, not an owner web session, limits this request. */
export function prepareBrowserOnlyChallengeRequest(binding: BrowserOnlySignerBinding, requestId: string, nowMs: number) {
  try {
    if (!isCanonicalBinding(binding) || !prefixedUuid(requestId, "bcr_") || !time(nowMs)) return null;
    const { ownerUserId, registrationId, runtimeId, audience, slotRevision, keyVersion, keyFingerprint, grantExpiresAtMs } = binding;
    const iat = Math.floor(nowMs / 1000);
    const exp = Math.floor((binding.schemaVersion === 2 ? nowMs + MAX_REQUEST_AGE_MS : Math.min(grantExpiresAtMs, nowMs + MAX_REQUEST_AGE_MS)) / 1000);
    const expiresAtMs = exp * 1000;
    if (exp <= iat || expiresAtMs <= nowMs) return null;
    return {
      payload: {
        iss: registrationId, sub: runtimeId, aud: audience, jti: requestId, iat, exp,
        ownerUserId, registrationId, runtimeId, purpose: "browser-only-challenge-request", slotRevision, keyVersion, keyFingerprint,
      },
      expiresAtMs,
    };
  } catch {
    return null;
  }
}

/** Validate and copy the exact Edge v2 challenge into a closed signing profile. */
export function prepareBrowserOnlyInitialProof(challenge: unknown, binding: BrowserOnlySignerBinding, nowMs: number) {
  try {
    const fields = ownChallenge(challenge);
    if (!fields || fields.version !== 2 || fields.state !== "pending-proof" || !isCanonicalBinding(binding)) return null;
    const { ownerUserId, registrationId, runtimeId, audience, purpose, slotRevision, keyVersion, keyFingerprint, grantExpiresAtMs } = binding;
    if (fields.ownerUserId !== ownerUserId || fields.registrationId !== registrationId || fields.runtimeId !== runtimeId ||
        fields.audience !== audience || fields.purpose !== purpose || fields.slotRevision !== slotRevision ||
        fields.keyVersion !== keyVersion || fields.keyFingerprint !== keyFingerprint) return null;

    const { attemptId, nonce, enrollmentOperationId, browserEpoch, connectionGeneration, issuedAtMs, expiresAtMs } = fields;
    if (!prefixedUuid(attemptId, "bca_") || !prefixedUuid(nonce, "bcn_") || attemptId.slice(4) === nonce.slice(4) ||
        !uuid(enrollmentOperationId) || !uuid(browserEpoch) || !positiveInteger(connectionGeneration) ||
        !time(issuedAtMs) || !time(expiresAtMs) || !time(grantExpiresAtMs) || !time(nowMs) ||
        issuedAtMs > nowMs || expiresAtMs <= nowMs || (binding.schemaVersion !== 2 && expiresAtMs > grantExpiresAtMs) ||
        expiresAtMs - issuedAtMs > MAX_AGE_MS) return null;

    const iat = Math.floor(nowMs / 1000);
    const exp = Math.floor(expiresAtMs / 1000);
    const signedExpiryMs = exp * 1000;
    if (exp <= iat || signedExpiryMs <= nowMs) return null;
    return {
      payload: {
        iss: registrationId, sub: runtimeId, aud: audience, jti: attemptId, iat, exp,
        ownerUserId, registrationId, runtimeId, browserEpoch, connectionGeneration, purpose,
        keyFingerprint, keyVersion, slotRevision, nonce,
      },
      expiresAtMs: signedExpiryMs,
    };
  } catch {
    return null;
  }
}

/** Pure final signer. Does not load credentials, obtain a challenge, open sockets, or admit a host. */
export async function signBrowserOnlyInitialProof(
  challenge: unknown, binding: BrowserOnlySignerBinding, key: CryptoKey, now: () => number = Date.now,
): Promise<string | null> {
  try {
    const startedAtMs = now();
    const plan = prepareBrowserOnlyInitialProof(challenge, binding, startedAtMs);
    return plan ? await signProofPlan(plan, key, PROOF_TYPE, startedAtMs, now) : null;
  } catch {
    return null;
  }
}

/** Sign exactly one challenge request. This proof has no connector upgrade authority. */
export async function signBrowserOnlyChallengeRequest(
  binding: BrowserOnlySignerBinding, requestId: string, key: CryptoKey, now: () => number = Date.now,
): Promise<{ proof: string; expiresAtMs: number } | null> {
  try {
    const startedAtMs = now();
    const plan = prepareBrowserOnlyChallengeRequest(binding, requestId, startedAtMs);
    if (!plan) return null;
    const proof = await signProofPlan(plan, key, REQUEST_TYPE, startedAtMs, now);
    return proof === null ? null : { proof, expiresAtMs: plan.expiresAtMs };
  } catch {
    return null;
  }
}

async function signProofPlan(
  plan: Readonly<{ payload: Record<string, unknown>; expiresAtMs: number }>, key: CryptoKey,
  type: typeof PROOF_TYPE | typeof REQUEST_TYPE, startedAtMs: number, now: () => number,
): Promise<string | null> {
  try {
    if (key.type !== "private" || key.extractable || key.algorithm.name !== ALGORITHM ||
        key.usages.length !== 1 || key.usages[0] !== "sign") return null;
    const { SignJWT } = await import("edge-browser-jose");
    const proof = await new SignJWT(plan.payload).setProtectedHeader({ alg: ALGORITHM, typ: type }).sign(key);
    const finishedAtMs = now();
    return time(finishedAtMs) && finishedAtMs >= startedAtMs && finishedAtMs < plan.expiresAtMs &&
      proof.length > 0 && proof.length <= MAX_PROOF_CHARS ? proof : null;
  } catch {
    // Never pass key material, a signed proof or peer-controlled errors to logs.
    return null;
  }
}
