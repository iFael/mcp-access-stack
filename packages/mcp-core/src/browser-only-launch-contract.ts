/** Private VM2 launch authority wire. Decoding/commitments do not authorize
 * an operation, endorse a receipt, or give a caller access to the host. */
export const VM2_LAUNCH_MAX_INTENT_MS = 60_000;
export const VM2_LAUNCH_INTENT_DOMAIN = "mcp-vm2-launch-intent/v1\n";
export const VM2_LAUNCH_BOOT_INTENT_DOMAIN = "mcp-vm2-launch-intent/v2\n";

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
/** V2 is boot authority only: the worker receives separately authenticated, expiring per-operation grants. */
export type Vm2LaunchBootBinding = Readonly<Omit<Vm2LaunchBinding, "siteId" | "sitePolicyRevision" | "originSha256"> & {
  browserProfile: "personal-public-https-v1";
}>;
export type Vm2LaunchBootIntent = Readonly<Omit<Vm2LaunchIntent, "version" | "binding"> & {
  version: 2; binding: Vm2LaunchBootBinding;
}>;
export type Vm2AnyLaunchIntent = Vm2LaunchIntent | Vm2LaunchBootIntent;
export type Vm2LaunchBootAuthority = Readonly<{
  version: 2; enabled: true; policyRevision: number; binding: Vm2LaunchBootBinding; notBeforeMs: number;
}>;
export type Vm2AnyLaunchAuthority = Vm2LaunchAuthority | Vm2LaunchBootAuthority;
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
const bootBindingKeys = ["slotId", "slotRevision", "ownerUserId", "registrationId", "runtimeId", "keyFingerprint",
  "mcpClientId", "profileId", "sourceCommit", "archiveSha256", "launcherSha256", "unitSha256", "browserProfile"] as const;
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

export function readVm2LaunchBootBinding(raw: unknown): Vm2LaunchBootBinding | null {
  if (!exact(raw, bootBindingKeys)) return null;
  const { slotId, slotRevision, ownerUserId, registrationId, runtimeId, keyFingerprint,
    mcpClientId, profileId, sourceCommit, archiveSha256, launcherSha256, unitSha256, browserProfile } = raw;
  if (slotId !== "auxiliary" || !positive(slotRevision) || !taggedUuid(ownerUserId, "usr_") ||
      !taggedUuid(registrationId, "brg_") || !matches(runtimeId, RUNTIME) || !isVm2LaunchDigest(keyFingerprint) ||
      !taggedUuid(mcpClientId, "mcp-") || !matches(profileId, PROFILE) || !matches(sourceCommit, SHA40) ||
      !isVm2LaunchDigest(archiveSha256) || !isVm2LaunchDigest(launcherSha256) || !isVm2LaunchDigest(unitSha256) ||
      browserProfile !== "personal-public-https-v1") return null;
  return Object.freeze({ slotId, slotRevision, ownerUserId, registrationId, runtimeId, keyFingerprint,
    mcpClientId, profileId, sourceCommit, archiveSha256, launcherSha256, unitSha256, browserProfile });
}

export function readVm2AnyLaunchIntent(raw: unknown): Vm2AnyLaunchIntent | null {
  if (!exact(raw, intentKeys)) return null;
  const { version, operationId, kind, policyRevision, priorGeneration, priorChallengeExpiresAtMs,
    issuedAtMs, expiresAtMs } = raw;
  if ((version !== 1 && version !== 2) || !isVm2LaunchOperationId(operationId) || (kind !== "start" && kind !== "relaunch") ||
      !positive(policyRevision) || !positive(issuedAtMs) || !positive(expiresAtMs) ||
      expiresAtMs <= issuedAtMs || expiresAtMs - issuedAtMs > VM2_LAUNCH_MAX_INTENT_MS ||
      typeof priorGeneration !== "number" || !Number.isSafeInteger(priorGeneration) ||
      priorGeneration < 0 || priorGeneration === Number.MAX_SAFE_INTEGER ||
      typeof priorChallengeExpiresAtMs !== "number" || !Number.isSafeInteger(priorChallengeExpiresAtMs) ||
      (kind === "start" ? priorGeneration !== 0 || priorChallengeExpiresAtMs !== 0
        : priorGeneration === 0 || priorChallengeExpiresAtMs <= 0 || priorChallengeExpiresAtMs > issuedAtMs)) return null;
  if (version === 1) {
    const binding = readVm2LaunchBinding(raw.binding);
    return binding ? Object.freeze({ version, operationId, kind, policyRevision, binding, priorGeneration,
      priorChallengeExpiresAtMs, issuedAtMs, expiresAtMs }) : null;
  }
  const binding = readVm2LaunchBootBinding(raw.binding);
  return binding ? Object.freeze({ version, operationId, kind, policyRevision, binding, priorGeneration,
    priorChallengeExpiresAtMs, issuedAtMs, expiresAtMs }) : null;
}

export function readVm2LaunchIntent(raw: unknown): Vm2LaunchIntent | null {
  const value = readVm2AnyLaunchIntent(raw);
  return value?.version === 1 ? value : null;
}

export function canonicalVm2LaunchIntent(raw: unknown): string | null {
  const value = readVm2AnyLaunchIntent(raw);
  return value ? (value.version === 1 ? VM2_LAUNCH_INTENT_DOMAIN : VM2_LAUNCH_BOOT_INTENT_DOMAIN) + JSON.stringify(value) : null;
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

export function readVm2LaunchBootAuthority(raw: unknown): Vm2LaunchBootAuthority | null {
  if (!exact(raw, ["version", "enabled", "policyRevision", "binding", "notBeforeMs"])) return null;
  const { version, enabled, policyRevision, notBeforeMs } = raw;
  const binding = readVm2LaunchBootBinding(raw.binding);
  if (version !== 2 || enabled !== true || !positive(policyRevision) || !binding || !positive(notBeforeMs)) return null;
  return Object.freeze({ version, enabled, policyRevision, binding, notBeforeMs });
}

export function readVm2AnyLaunchAuthority(raw: unknown): Vm2AnyLaunchAuthority | null {
  return raw !== null && typeof raw === "object" && "version" in raw && raw.version === 2
    ? readVm2LaunchBootAuthority(raw) : readVm2LaunchAuthority(raw);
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

// OFF installation is a different, narrowly scoped operation on the same
// existing issuer. It can never be parsed as a browser start/relaunch intent.
export const VM2_OFF_INSTALL_INTENT_DOMAIN="mcp-vm2-off-install-intent/v1\n";
const offInstallArtifactKeys=["repositoryId","sourceCommit","archiveLength","archiveSha256","manifestSha256","bundleSha256","runId","runAttempt","artifactId"] as const;
const offInstallKeys=["version","kind","operationId","policyRevision","priorIntent","priorIntentSha256","priorGeneration",
  "candidateKey","grantSha256","artifact","issuedAtMs","expiresAtMs"] as const;
const numericId=/^[1-9][0-9]{0,19}(?![\s\S])/u;
export type Vm2OffInstallArtifact=Readonly<{repositoryId:"1379020190";sourceCommit:string;archiveLength:number;archiveSha256:string;
  manifestSha256:string;bundleSha256:string;runId:string;runAttempt:1;artifactId:string}>;
export type Vm2OffInstallIntent=Readonly<{version:1;kind:"install-off";operationId:string;policyRevision:number;priorIntent:Vm2LaunchBootIntent;
  priorIntentSha256:string;priorGeneration:number;candidateKey:string;grantSha256:string;artifact:Vm2OffInstallArtifact;issuedAtMs:number;expiresAtMs:number}>;
export function readVm2OffInstallIntent(raw:unknown):Vm2OffInstallIntent|null {
  if(!exact(raw,offInstallKeys)||raw.version!==1||raw.kind!=="install-off"||!isVm2LaunchOperationId(raw.operationId)||
    !positive(raw.policyRevision)||!positive(raw.priorGeneration)||!positive(raw.issuedAtMs)||!positive(raw.expiresAtMs)||
    raw.expiresAtMs<=raw.issuedAtMs||raw.expiresAtMs-raw.issuedAtMs>VM2_LAUNCH_MAX_INTENT_MS||
    !isVm2LaunchDigest(raw.priorIntentSha256)||!isVm2LaunchDigest(raw.candidateKey)||!isVm2LaunchDigest(raw.grantSha256))return null;
  const priorIntent=readVm2AnyLaunchIntent(raw.priorIntent),a=raw.artifact;
  if(priorIntent?.version!==2||priorIntent.operationId===raw.operationId||priorIntent.policyRevision!==raw.policyRevision||
    priorIntent.priorGeneration+1!==raw.priorGeneration||raw.issuedAtMs<priorIntent.expiresAtMs||
    !exact(a,offInstallArtifactKeys)||a.repositoryId!=="1379020190"||!matches(a.sourceCommit,SHA40)||
    a.sourceCommit===priorIntent.binding.sourceCommit||!positive(a.archiveLength)||a.archiveLength>128*1024*1024||
    !isVm2LaunchDigest(a.archiveSha256)||a.archiveSha256===priorIntent.binding.archiveSha256||
    !isVm2LaunchDigest(a.manifestSha256)||!isVm2LaunchDigest(a.bundleSha256)||!matches(a.runId,numericId)||
    !matches(a.artifactId,numericId)||a.runAttempt!==1)return null;
  const artifact=Object.freeze({repositoryId:a.repositoryId,sourceCommit:a.sourceCommit,archiveLength:a.archiveLength,
    archiveSha256:a.archiveSha256,manifestSha256:a.manifestSha256,bundleSha256:a.bundleSha256,runId:a.runId,runAttempt:a.runAttempt,artifactId:a.artifactId});
  return Object.freeze({version:1,kind:"install-off",operationId:raw.operationId,policyRevision:raw.policyRevision,priorIntent,
    priorIntentSha256:raw.priorIntentSha256,priorGeneration:raw.priorGeneration,candidateKey:raw.candidateKey,grantSha256:raw.grantSha256,
    artifact:artifact as Vm2OffInstallArtifact,issuedAtMs:raw.issuedAtMs,expiresAtMs:raw.expiresAtMs});
}
export function canonicalVm2OffInstallIntent(raw:unknown):string|null {
  const intent=readVm2OffInstallIntent(raw);
  return intent?VM2_OFF_INSTALL_INTENT_DOMAIN+JSON.stringify(intent):null;
}
export async function vm2OffInstallIntentSha256(raw:unknown):Promise<string|null>{
  const intent=readVm2OffInstallIntent(raw);
  if(!intent||await vm2LaunchIntentSha256(intent.priorIntent)!==intent.priorIntentSha256)return null;
  const canonical=canonicalVm2OffInstallIntent(intent);
  if(!canonical)return null;
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",encode.encode(canonical))),x=>x.toString(16).padStart(2,"0")).join("");
}

// Signed final-artifact acquisition plan. The one-minute URL is a sensitive
// capability carried only in the separate private non-persistent stream; the
// durable/signable plan commits to its SHA256, not the URL itself.
export const VM2_OFF_ACQUIRE_DOMAIN="mcp-vm2-off-acquire/v1\n";
export type Vm2OffAcquirePlan=Readonly<{version:1;kind:"acquire-off-artifact";operationId:string;policyRevision:number;
  priorIntent:Vm2LaunchBootIntent;priorIntentSha256:string;priorGeneration:number;artifact:Vm2OffInstallArtifact;catalogContractRevision:string;
  zipLength:number;zipSha256:string;urlSha256:string;issuedAtMs:number;expiresAtMs:number}>;
export function readVm2OffAcquirePlan(raw:unknown):Vm2OffAcquirePlan|null{
  if(!exact(raw,["version","kind","operationId","policyRevision","priorIntent","priorIntentSha256","priorGeneration",
    "artifact","catalogContractRevision","zipLength","zipSha256","urlSha256","issuedAtMs","expiresAtMs"])||raw.version!==1||raw.kind!=="acquire-off-artifact"||
    !isVm2LaunchDigest(raw.catalogContractRevision)||!positive(raw.zipLength)||raw.zipLength>129*1024*1024||!isVm2LaunchDigest(raw.zipSha256)||!isVm2LaunchDigest(raw.urlSha256))return null;
  const priorIntent=readVm2AnyLaunchIntent(raw.priorIntent),a=raw.artifact;
  if(!isVm2LaunchOperationId(raw.operationId)||!positive(raw.policyRevision)||!positive(raw.priorGeneration)||
    !positive(raw.issuedAtMs)||!positive(raw.expiresAtMs)||raw.expiresAtMs<=raw.issuedAtMs||
    raw.expiresAtMs-raw.issuedAtMs>VM2_LAUNCH_MAX_INTENT_MS||!isVm2LaunchDigest(raw.priorIntentSha256)||
    priorIntent?.version!==2||priorIntent.operationId===raw.operationId||priorIntent.policyRevision!==raw.policyRevision||
    priorIntent.priorGeneration+1!==raw.priorGeneration||raw.issuedAtMs<priorIntent.expiresAtMs||
    !exact(a,offInstallArtifactKeys)||a.repositoryId!=="1379020190"||!matches(a.sourceCommit,SHA40)||
    a.sourceCommit===priorIntent.binding.sourceCommit||!positive(a.archiveLength)||a.archiveLength>128*1024*1024||
    !isVm2LaunchDigest(a.archiveSha256)||a.archiveSha256===priorIntent.binding.archiveSha256||
    !isVm2LaunchDigest(a.manifestSha256)||!isVm2LaunchDigest(a.bundleSha256)||!matches(a.runId,numericId)||
    !matches(a.artifactId,numericId)||a.runAttempt!==1)return null;
  const artifact=Object.freeze({repositoryId:a.repositoryId,sourceCommit:a.sourceCommit,archiveLength:a.archiveLength,
    archiveSha256:a.archiveSha256,manifestSha256:a.manifestSha256,bundleSha256:a.bundleSha256,runId:a.runId,runAttempt:a.runAttempt,artifactId:a.artifactId}) as Vm2OffInstallArtifact;
  return Object.freeze({version:1,kind:"acquire-off-artifact",operationId:raw.operationId,policyRevision:raw.policyRevision,
    priorIntent,priorIntentSha256:raw.priorIntentSha256,priorGeneration:raw.priorGeneration,
    artifact,catalogContractRevision:raw.catalogContractRevision,zipLength:raw.zipLength,zipSha256:raw.zipSha256,urlSha256:raw.urlSha256,
    issuedAtMs:raw.issuedAtMs,expiresAtMs:raw.expiresAtMs});
}
export function canonicalVm2OffAcquirePlan(raw:unknown):string|null{
  const p=readVm2OffAcquirePlan(raw);return p?VM2_OFF_ACQUIRE_DOMAIN+JSON.stringify(p):null;
}
export async function vm2OffAcquirePlanSha256(raw:unknown):Promise<string|null>{
  const p=readVm2OffAcquirePlan(raw);
  if(!p||await vm2LaunchIntentSha256(p.priorIntent)!==p.priorIntentSha256)return null;
  const c=canonicalVm2OffAcquirePlan(p);
  return c?Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",encode.encode(c))),x=>x.toString(16).padStart(2,"0")).join(""):null;
}

export const VM2_OFF_PREPARE_INTENT_DOMAIN="mcp-vm2-off-prepare-grant/v1\n";
const offPrepareKeys=["version","kind","operationId","policyRevision","acquisitionOperationId","acquisitionPlanSha256",
  "priorIntent","priorIntentSha256","priorGeneration","artifact","catalogContractRevision","issuedAtMs","expiresAtMs"] as const;
export type Vm2OffPrepareIntent=Readonly<{version:1;kind:"prepare-off-install-grant";operationId:string;policyRevision:number;acquisitionOperationId:string;acquisitionPlanSha256:string;priorIntent:Vm2LaunchBootIntent;
  priorIntentSha256:string;priorGeneration:number;artifact:Vm2OffInstallArtifact;catalogContractRevision:string;issuedAtMs:number;expiresAtMs:number}>;
export function readVm2OffPrepareIntent(raw:unknown):Vm2OffPrepareIntent|null {
  if(!exact(raw,offPrepareKeys)||raw.version!==1||raw.kind!=="prepare-off-install-grant"||!isVm2LaunchOperationId(raw.operationId)||
    !positive(raw.policyRevision)||!positive(raw.priorGeneration)||!positive(raw.issuedAtMs)||!positive(raw.expiresAtMs)||
    raw.expiresAtMs<=raw.issuedAtMs||raw.expiresAtMs-raw.issuedAtMs>VM2_LAUNCH_MAX_INTENT_MS||
    !isVm2LaunchDigest(raw.priorIntentSha256)||!isVm2LaunchOperationId(raw.acquisitionOperationId)||raw.acquisitionOperationId===raw.operationId||!isVm2LaunchDigest(raw.acquisitionPlanSha256)||!isVm2LaunchDigest(raw.catalogContractRevision))return null;
  const priorIntent=readVm2AnyLaunchIntent(raw.priorIntent),a=raw.artifact;
  if(priorIntent?.version!==2||priorIntent.operationId===raw.operationId||priorIntent.policyRevision!==raw.policyRevision||
    priorIntent.priorGeneration+1!==raw.priorGeneration||raw.issuedAtMs<priorIntent.expiresAtMs||
    !exact(a,offInstallArtifactKeys)||a.repositoryId!=="1379020190"||!matches(a.sourceCommit,SHA40)||
    a.sourceCommit===priorIntent.binding.sourceCommit||!positive(a.archiveLength)||a.archiveLength>128*1024*1024||
    !isVm2LaunchDigest(a.archiveSha256)||a.archiveSha256===priorIntent.binding.archiveSha256||
    !isVm2LaunchDigest(a.manifestSha256)||!isVm2LaunchDigest(a.bundleSha256)||!matches(a.runId,numericId)||
    !matches(a.artifactId,numericId)||a.runAttempt!==1)return null;
  const artifact=Object.freeze({repositoryId:a.repositoryId,sourceCommit:a.sourceCommit,archiveLength:a.archiveLength,
    archiveSha256:a.archiveSha256,manifestSha256:a.manifestSha256,bundleSha256:a.bundleSha256,runId:a.runId,runAttempt:a.runAttempt,artifactId:a.artifactId});
  return Object.freeze({version:1,kind:"prepare-off-install-grant",operationId:raw.operationId,policyRevision:raw.policyRevision,acquisitionOperationId:raw.acquisitionOperationId,acquisitionPlanSha256:raw.acquisitionPlanSha256,priorIntent,
    priorIntentSha256:raw.priorIntentSha256,priorGeneration:raw.priorGeneration,
    artifact:artifact as Vm2OffInstallArtifact,catalogContractRevision:raw.catalogContractRevision,issuedAtMs:raw.issuedAtMs,expiresAtMs:raw.expiresAtMs});
}
export function canonicalVm2OffPrepareIntent(raw:unknown):string|null {
  const intent=readVm2OffPrepareIntent(raw);
  return intent?VM2_OFF_PREPARE_INTENT_DOMAIN+JSON.stringify(intent):null;
}
export async function vm2OffPrepareIntentSha256(raw:unknown):Promise<string|null>{
  const intent=readVm2OffPrepareIntent(raw);
  if(!intent||await vm2LaunchIntentSha256(intent.priorIntent)!==intent.priorIntentSha256)return null;
  const canonical=canonicalVm2OffPrepareIntent(intent);
  if(!canonical)return null;
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",encode.encode(canonical))),x=>x.toString(16).padStart(2,"0")).join("");
}
