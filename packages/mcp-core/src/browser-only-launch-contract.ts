/** Private VM2 launch authority wire. Decoding/commitments do not authorize
 * an operation, endorse a receipt, or give a caller access to the host. */
export const VM2_LAUNCH_MAX_INTENT_MS = 60_000;
export const VM2_LAUNCH_INTENT_DOMAIN = "mcp-vm2-launch-intent/v1\n";

export type Vm2LaunchBinding = Readonly<{
  slotId: "auxiliary"; slotRevision: number;
  ownerUserId: string; registrationId: string; runtimeId: string; keyFingerprint: string;
  mcpClientId: string; siteId: string; sitePolicyRevision: number; originSha256: string; profileId: string;
  sourceCommit: string; archiveSha256: string; launcherSha256: string; unitSha256: string;
}>;
export type Vm2LaunchIntent = Readonly<{
  version: 1; operationId: string; kind: "start" | "relaunch"; policyRevision: number; binding: Vm2LaunchBinding;
  priorGeneration: number; priorChallengeExpiresAtMs: number; issuedAtMs: number; expiresAtMs: number;
}>;
export type Vm2LaunchAuthority = Readonly<{
  version: 1; enabled: true; policyRevision: number; binding: Vm2LaunchBinding; notBeforeMs: number; expiresAtMs: number;
}>;
type ReceiptBase = Readonly<{ version: 1; operationId: string; intentSha256: string; observedAtMs: number }>;
type PeerIdentity = Readonly<{ attemptId: string; browserEpoch: string; connectionGeneration: number }>;
export type Vm2LaunchHostClaim = ReceiptBase & Readonly<{ kind: "host-claimed" }>;
export type Vm2LaunchPeerReady = ReceiptBase & PeerIdentity & Readonly<{ kind: "peer-ready"; leaseExpiresAtMs: number }>;
export type Vm2LaunchSlotOff = ReceiptBase & PeerIdentity & Readonly<{ kind: "slot-off"; challengeExpiresAtMs: number }>;
export type Vm2LaunchReceipt = Vm2LaunchHostClaim | Vm2LaunchPeerReady | Vm2LaunchSlotOff;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
const RUNTIME = /^rt_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
const SHA40 = /^[0-9a-f]{40}(?![\s\S])/u;
const SHA64 = /^[0-9a-f]{64}(?![\s\S])/u;
const SITE = /^[a-z0-9][a-z0-9-]{0,63}(?![\s\S])/u;
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?![\s\S])/u;
const bindingKeys = ["slotId", "slotRevision", "ownerUserId", "registrationId", "runtimeId", "keyFingerprint",
  "mcpClientId", "siteId", "sitePolicyRevision", "originSha256", "profileId", "sourceCommit", "archiveSha256",
  "launcherSha256", "unitSha256"] as const;
const intentKeys = ["version", "operationId", "kind", "policyRevision", "binding", "priorGeneration",
  "priorChallengeExpiresAtMs", "issuedAtMs", "expiresAtMs"] as const;
const receiptKeys = ["version", "kind", "operationId", "intentSha256", "observedAtMs"] as const;
const peerKeys = ["attemptId", "browserEpoch", "connectionGeneration"] as const;
const encode = new TextEncoder();

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
}
function matches(value: unknown, re: RegExp): value is string { return typeof value === "string" && re.test(value); }
function taggedUuid(value: unknown, prefix: string): value is string {
  return typeof value === "string" && value.startsWith(prefix) && UUID.test(value.slice(prefix.length));
}
function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
export function isVm2LaunchOperationId(value: unknown): value is string { return matches(value, UUID); }
export function isVm2LaunchDigest(value: unknown): value is string { return matches(value, SHA64); }

export function readVm2LaunchBinding(raw: unknown): Vm2LaunchBinding | null {
  if (!exact(raw, bindingKeys)) return null;
  const { slotId, slotRevision, ownerUserId, registrationId, runtimeId, keyFingerprint,
    mcpClientId, siteId, sitePolicyRevision, originSha256, profileId, sourceCommit, archiveSha256,
    launcherSha256, unitSha256 } = raw;
  if (slotId !== "auxiliary" || !positive(slotRevision) || !taggedUuid(ownerUserId, "usr_") ||
      !taggedUuid(registrationId, "brg_") || !matches(runtimeId, RUNTIME) || !isVm2LaunchDigest(keyFingerprint) ||
      !taggedUuid(mcpClientId, "mcp-") || !matches(siteId, SITE) || !positive(sitePolicyRevision) ||
      !isVm2LaunchDigest(originSha256) || !matches(profileId, PROFILE) || !matches(sourceCommit, SHA40) ||
      !isVm2LaunchDigest(archiveSha256) || !isVm2LaunchDigest(launcherSha256) || !isVm2LaunchDigest(unitSha256)) return null;
  // This explicitly ordered object is the v1 host interop sequence, not caller property order.
  return Object.freeze({ slotId, slotRevision, ownerUserId, registrationId, runtimeId, keyFingerprint,
    mcpClientId, siteId, sitePolicyRevision, originSha256, profileId, sourceCommit, archiveSha256,
    launcherSha256, unitSha256 });
}

export function readVm2LaunchIntent(raw: unknown): Vm2LaunchIntent | null {
  if (!exact(raw, intentKeys)) return null;
  const { version, operationId, kind, policyRevision, priorGeneration, priorChallengeExpiresAtMs,
    issuedAtMs, expiresAtMs } = raw;
  const binding = readVm2LaunchBinding(raw.binding);
  if (version !== 1 || !isVm2LaunchOperationId(operationId) || (kind !== "start" && kind !== "relaunch") ||
      !positive(policyRevision) || !binding || !positive(issuedAtMs) || !positive(expiresAtMs) ||
      expiresAtMs <= issuedAtMs || expiresAtMs - issuedAtMs > VM2_LAUNCH_MAX_INTENT_MS ||
      typeof priorGeneration !== "number" || !Number.isSafeInteger(priorGeneration) ||
      priorGeneration < 0 || priorGeneration === Number.MAX_SAFE_INTEGER ||
      typeof priorChallengeExpiresAtMs !== "number" || !Number.isSafeInteger(priorChallengeExpiresAtMs) ||
      (kind === "start" ? priorGeneration !== 0 || priorChallengeExpiresAtMs !== 0
        : priorGeneration === 0 || priorChallengeExpiresAtMs <= 0 || priorChallengeExpiresAtMs > issuedAtMs)) return null;
  return Object.freeze({ version, operationId, kind, policyRevision, binding, priorGeneration,
    priorChallengeExpiresAtMs, issuedAtMs, expiresAtMs });
}

export function canonicalVm2LaunchIntent(raw: unknown): string | null {
  const value = readVm2LaunchIntent(raw);
  return value ? VM2_LAUNCH_INTENT_DOMAIN + JSON.stringify(value) : null;
}

export async function vm2LaunchIntentSha256(raw: unknown): Promise<string | null> {
  const value = canonicalVm2LaunchIntent(raw);
  if (value === null) return null;
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encode.encode(value)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function readVm2LaunchAuthority(raw: unknown): Vm2LaunchAuthority | null {
  if (!exact(raw, ["version", "enabled", "policyRevision", "binding", "notBeforeMs", "expiresAtMs"])) return null;
  const { version, enabled, policyRevision, notBeforeMs, expiresAtMs } = raw;
  const binding = readVm2LaunchBinding(raw.binding);
  if (version !== 1 || enabled !== true || !positive(policyRevision) || !binding ||
      !positive(notBeforeMs) || !positive(expiresAtMs) || expiresAtMs <= notBeforeMs) return null;
  return Object.freeze({ version, enabled, policyRevision, binding, notBeforeMs, expiresAtMs });
}

export function readVm2LaunchReceipt(raw: unknown): Vm2LaunchReceipt | null {
  if (!raw || typeof raw !== "object" || !("kind" in raw)) return null;
  const keys = raw.kind === "host-claimed" ? receiptKeys :
    raw.kind === "peer-ready" ? [...receiptKeys, ...peerKeys, "leaseExpiresAtMs"] :
    raw.kind === "slot-off" ? [...receiptKeys, ...peerKeys, "challengeExpiresAtMs"] : null;
  if (!keys || !exact(raw, keys)) return null;
  const row = raw as Record<string, unknown>;
  const { version, kind, operationId, intentSha256, observedAtMs } = row;
  if (version !== 1 || !isVm2LaunchOperationId(operationId) || !isVm2LaunchDigest(intentSha256) ||
      !positive(observedAtMs)) return null;
  const parent = { version, operationId, intentSha256, observedAtMs } as const;
  if (kind === "host-claimed") return Object.freeze({ ...parent, kind });
  const { attemptId, browserEpoch, connectionGeneration } = row;
  if (!taggedUuid(attemptId, "bca_") || !matches(browserEpoch, UUID) || !positive(connectionGeneration)) return null;
  const peer = { ...parent, attemptId, browserEpoch, connectionGeneration };
  if (kind === "peer-ready" && positive(row.leaseExpiresAtMs) && row.leaseExpiresAtMs > observedAtMs &&
      row.leaseExpiresAtMs - observedAtMs <= VM2_LAUNCH_MAX_INTENT_MS)
    return Object.freeze({ ...peer, kind, leaseExpiresAtMs: row.leaseExpiresAtMs });
  if (kind === "slot-off" && positive(row.challengeExpiresAtMs))
    return Object.freeze({ ...peer, kind, challengeExpiresAtMs: row.challengeExpiresAtMs });
  return null;
}
