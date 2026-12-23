import {recoveryGuardedConfig,recoveryBindingDelta,recoverySourceBindingState} from "./edge-vm2-recovery-metadata.mjs";
import { createHash, createPublicKey } from "node:crypto";
import path from "node:path";

export const VM2_ROLLOUT_LANE = "EDGE_VM2_ROLLOUT_LANE";
export const VM2_NATIVE_ROTATION = "EDGE_VM2_NATIVE_ROTATION";
export const VM2_LAUNCH_STAGE_CONFIG = "edge-vm2-launch-guarded.json";
export const VM2_LAUNCH_STAGE_SECRETS = Object.freeze([
  "MCP_VM2_HOST_LAUNCH_POLICY",
  "MCP_VM2_LAUNCH_RELAY_TOKEN_SHA256",
  "MCP_VM2_LAUNCH_SIGNER_TOKEN",
  "MCP_VM2_LAUNCH_AUTHORITY_TOKEN",
]);
const NATIVE_SECRETS = Object.freeze([
  "MCP_BROWSER_ONLY_AUX_SLOT", "MCP_BROWSER_ONLY_PROTECTED_INGRESS", "MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT",
  "MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY", "MCP_BROWSER_ONLY_WATCH_PROFILE_ID", "MCP_BROWSER_ONLY_ENROLLMENT_PUBLIC_SPKI",
]);
const NATIVE_FLAGS = Object.freeze([
  "MCP_BROWSER_ONLY_ENROLLMENT_ROUTE_ENABLED", "MCP_BROWSER_ONLY_SLOT_APPROVAL_ENABLED",
  "MCP_BROWSER_ONLY_SITE_OPEN_ENABLED", "MCP_BROWSER_ONLY_MCP_READ_ENABLED",
  "MCP_BROWSER_ONLY_DESKTOP_CONTROL_ENABLED", "MCP_BROWSER_ONLY_WATCH_ENABLED",
]);
const NATIVE = new Set([...NATIVE_SECRETS, ...NATIVE_FLAGS]);
const ENABLE_NAME = "MCP_VM2_LAUNCH_RELAY_ENABLED";
const SIGNER_NAME = "MCP_VM2_LAUNCH_SIGNER";
const SIGNER_SERVICE = "mcp-vm2-launch-signer";
const ADDITIONS = new Set([ENABLE_NAME, SIGNER_NAME, ...VM2_LAUNCH_STAGE_SECRETS]);
const AUTO_FLAGS=["MCP_VM2_NATIVE_ROTATION_RECEIPT_ENABLED","MCP_VM2_NATIVE_ARTIFACT_ACQUIRE_ENABLED","MCP_VM2_OFF_INSTALL_AUTOMATION_ENABLED"];
const AUTO_PINS=["MCP_VM2_NATIVE_ROTATION_OIDC_SUBJECT","MCP_VM2_NATIVE_ROTATION_ENV_NODE_ID","MCP_VM2_NATIVE_ROTATION_OIDC_ACTOR_IDS"];
const AUTO_NAMES=[...AUTO_FLAGS,...AUTO_PINS];
export const isRecoveryLane=lane=>["recovery-observe","recovery-terminal","recovery-placement","recovery-preserve"].includes(lane);
const SUBJECTS=["repo:iFael@185357494/mcp-access-stack@1379020190:environment:public-release",
  "repo:iFael/mcp-access-stack:environment:public-release"];
function validAutomation(v) {
  if(!record(v)||Object.keys(v).length!==AUTO_NAMES.length||!AUTO_FLAGS.every(k=>v[k]==="true")||
      !SUBJECTS.includes(v[AUTO_PINS[0]])||typeof v[AUTO_PINS[1]]!=="string"||
      !/^[A-Za-z0-9_+=/-]{1,128}(?![\s\S])/u.test(v[AUTO_PINS[1]])||typeof v[AUTO_PINS[2]]!=="string")return false;
  const actors=v[AUTO_PINS[2]].split(",");
  return actors.length>=1&&actors.length<=8&&actors.every(x=>/^[1-9][0-9]{0,14}(?![\s\S])/u.test(x))&&new Set(actors).size===actors.length;
}
// One-time protected Environment opt-in, never dispatch-supplied values.
// Launch can add these exact six bindings; subsequent rotation only preserves.
export function readVm2AutomationBindings(env,lane=vm2RolloutLane(env),rotation=vm2NativeRotation(env)) {
  const enabled=env.MCP_VM2_AUTOMATION_BOOTSTRAP_ENABLED??"";
  const present=AUTO_PINS.some(k=>typeof env[k]==="string"&&env[k]!=="");
  if(enabled===""||enabled==="false"){
    if(present||rotation||isRecoveryLane(lane))deny("AUTOMATION_POLICY_INVALID");
    return null;
  }
  if(enabled!=="true"||(lane!=="launch"&&lane!=="preserve"&&!isRecoveryLane(lane)&&!rotation))deny("AUTOMATION_POLICY_INVALID");
  const v=Object.fromEntries([...AUTO_FLAGS.map(k=>[k,"true"]),...AUTO_PINS.map(k=>[k,env[k]])]);
  if(!validAutomation(v))deny("AUTOMATION_POLICY_INVALID");
  return Object.freeze(v);
}
export function vm2AutomationCommitment(v) {
  if(v==null)return "";
  if(!validAutomation(v))deny("AUTOMATION_POLICY_INVALID");
  return createHash("sha256").update(JSON.stringify(Object.fromEntries(AUTO_NAMES.map(k=>[k,v[k]])))).digest("hex");
}
function automationComplete(bindings,expected){
  return expected==null?!AUTO_NAMES.some(k=>bindings.has(k)):
    validAutomation(expected)&&AUTO_NAMES.every(k=>same(bindings.get(k),{type:"plain_text",text:expected[k]}));
}
const SHA256 = /^[0-9a-f]{64}(?![\s\S])/u;
const TOKEN = /^[A-Za-z0-9_-]{43}(?![\s\S])/u;
const record = x => x !== null && typeof x === "object" && !Array.isArray(x);
const deny = code => { throw new Error("EDGE_VM2_LAUNCH_" + code); };

export function vm2RolloutLane(env = process.env) {
  const lane = env[VM2_ROLLOUT_LANE];
  if (lane === undefined || lane === "" || lane === "none") return "none";
  if (lane === "native" || lane === "launch" || lane === "preserve" || isRecoveryLane(lane)) return lane;
  deny("LANE_INVALID");
}
export function vm2NativeRotation(env = process.env) {
  const value = env[VM2_NATIVE_ROTATION];
  if (value === undefined || value === "" || value === "false") return false;
  if (value === "true" && vm2RolloutLane(env) === "native") return true;
  deny("ROTATION_LANE_INVALID");
}
const laneSecrets = (lane, rotation) => rotation || lane === "preserve" ? [...NATIVE_SECRETS, ...VM2_LAUNCH_STAGE_SECRETS] :
  lane === "native" ? NATIVE_SECRETS : VM2_LAUNCH_STAGE_SECRETS;
const laneFlags = (lane, rotation) => rotation || lane === "preserve" ? [...NATIVE_FLAGS, ENABLE_NAME] :
  lane === "native" ? NATIVE_FLAGS : [ENABLE_NAME];

export function guardedVm2LaunchConfig(config, sourcePath, lane, rotation = false, automation = null, recoveryPreserveState) {
  if(isRecoveryLane(lane)){
    if(rotation||!validAutomation(automation))deny("RECOVERY_LANE_INVALID");
    // Preservation takes its shape from the authenticated active version.
    const mode=lane==="recovery-preserve"?recoveryPreserveState:lane==="recovery-placement"?"placement":"observe";
    return recoveryGuardedConfig(guardedVm2LaunchConfig(config,sourcePath,"preserve",false,automation),mode);
  }
  if (rotation && lane !== "native" || !["native", "launch", "preserve"].includes(lane) || !record(config) ||
      !path.isAbsolute(sourcePath) || config.main !== "src/index.ts" ||
      config.services !== undefined || config.env !== undefined || config.alias !== undefined ||
      config.route !== undefined || config.routes !== undefined ||
      !record(config.vars) || JSON.stringify(config.secrets?.required) !== '["MCP_CONTRACT_PREPARE_TOKEN"]' ||
      [...ADDITIONS, ...NATIVE,...AUTO_NAMES,"MCP_VM2_NATIVE_RECOVERY_ENABLED","MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY"].some(name => Object.hasOwn(config.vars, name)) ||
      automation!==null&&(!validAutomation(automation)||(lane!=="launch"&&lane!=="preserve"&&!rotation))) deny("BASE_CONFIG_DRIFT");
  const { $schema: _ignoredSchema, ...base } = config;
  return { ...base,
    vars: { ...config.vars, ...Object.fromEntries(laneFlags(lane, rotation).map(name => [name, "true"])), ...(automation??{}) },
    secrets: { ...config.secrets, required: [...config.secrets.required, ...laneSecrets(lane, rotation)] },
    ...(lane === "launch" || lane === "preserve" || rotation ? { services: [{ binding: SIGNER_NAME, service: SIGNER_SERVICE }] } : {}) };
}

function canonicalJson(raw, limit) {
  if (typeof raw !== "string" || !raw || raw.length > limit) deny("NATIVE_CONFIG_INVALID");
  try {
    const obj = JSON.parse(raw);
    if (JSON.stringify(obj) !== raw) deny("NATIVE_CONFIG_INVALID");
    return obj;
  } catch { deny("NATIVE_CONFIG_INVALID"); }
}
const keys = (v, ...names) => record(v) && Object.keys(v).length === names.length &&
  names.every(name => Object.hasOwn(v, name));
const uint = v => Number.isSafeInteger(v) && v > 0;
const uuid4 = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
function id(v, prefix) { return typeof v === "string" && new RegExp("^" + prefix + uuid4 + "(?![\\s\\S])", "u").test(v); }

// The protected uploader receives a verified immutable catalog/source pin.
// For release rotation, an independently authenticated official installer and
// signed-artifact witness must be supplied by the protected caller; no hash-only
// or unsigned producer receipt is acceptable. The current uploader has no
// such reader and therefore cannot silently rotate a live native authority.
async function requireNativeReleaseWitness(policy, readReleaseWitness) {
  const artifact = policy.approvedArtifact;
  const digit = /^[1-9][0-9]{0,19}(?![\s\S])/u;
  if (!keys(artifact, "repositoryId", "sourceCommit", "archiveLength", "archiveSha256",
      "manifestSha256", "bundleSha256", "runId", "runAttempt", "artifactId") ||
      artifact.repositoryId !== "1379020190" || artifact.sourceCommit !== policy.sourceCommit ||
      artifact.archiveSha256 !== policy.archiveSha256 || !uint(artifact.archiveLength) ||
      artifact.archiveLength > 128 * 1024 * 1024 || artifact.runAttempt !== 1 ||
      typeof artifact.runId !== "string" || !digit.test(artifact.runId) ||
      typeof artifact.artifactId !== "string" || !digit.test(artifact.artifactId) ||
      typeof artifact.manifestSha256 !== "string" || !SHA256.test(artifact.manifestSha256) ||
      typeof artifact.bundleSha256 !== "string" || !SHA256.test(artifact.bundleSha256) ||
      typeof policy.installGrantSha256 !== "string" || !SHA256.test(policy.installGrantSha256)) {
    deny("NATIVE_RELEASE_CONFIG_INVALID");
  }
  const expected = { approvedArtifact: Object.freeze({ ...artifact }),
    installGrantSha256: policy.installGrantSha256 };
  let observed;
  try {
    observed = await readReleaseWitness?.(Object.freeze({ sourceCommit: artifact.sourceCommit,
      runId: artifact.runId, artifactId: artifact.artifactId }));
  } catch { deny("NATIVE_RELEASE_WITNESS_UNVERIFIED"); }
  if (!keys(observed, "approvedArtifact", "installGrantSha256") || !same(expected, observed)) {
    deny("NATIVE_RELEASE_WITNESS_UNVERIFIED");
  }
}

export async function readVm2NativeStageSecrets(env, {clock = Date.now, readClient,
    expectedCatalogRevision = env.EXPECTED_CONTRACT_REVISION, readReleaseWitness} = {}) {
  const clientOk = readClient ?? (await import("@mcp-access-stack/mcp-owner-auth")).isPinnedBrowserOnlyOAuthClient;
  const slot = canonicalJson(env.MCP_BROWSER_ONLY_AUX_SLOT, 1024);
  const ingress = canonicalJson(env.MCP_BROWSER_ONLY_PROTECTED_INGRESS, 1024);
  const stageSecrets = Object.fromEntries(NATIVE_SECRETS.map(name => [name, env[name]]));
  const ceiling = canonicalJson(stageSecrets.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY, 8192);
  const native = ceiling?.version === 2;
  const transition = native && Object.hasOwn(ceiling, "approvedArtifact");
  const expires = env.MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT;
  const spki = env.MCP_BROWSER_ONLY_ENROLLMENT_PUBLIC_SPKI;
  const profile = env.MCP_BROWSER_ONLY_WATCH_PROFILE_ID;
  const expiryMs = typeof expires === "string" ? Date.parse(expires) : NaN;
  // A fresh initial enrollment always retains its existing 60s margin. A
  // verified later release never replaces or extends that historical expiry.
  if (!Number.isSafeInteger(expiryMs) || (!transition && expiryMs <= clock() + 60_000) ||
      new Date(expiryMs).toISOString() !== expires ||
      typeof spki !== "string" || !/^[0-9a-f]{88}(?![\s\S])/u.test(spki) ||
      typeof profile !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?![\s\S])/u.test(profile) ||
      !keys(slot, "version", "revision", "ownerUserId", "registrationId", "runtimeId") || slot.version !== 1 ||
      !uint(slot.revision) || !id(slot.ownerUserId, "usr_") || !id(slot.registrationId, "brg_") ||
      typeof slot.runtimeId !== "string" || !/^rt_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u.test(slot.runtimeId)) {
    deny("NATIVE_CONFIG_INVALID");
  }
  let fingerprint;
  try {
    const der = Buffer.from(spki, "hex");
    const key = createPublicKey({ key: der, type: "spki", format: "der" });
    if (key.asymmetricKeyType !== "ed25519" || !der.equals(key.export({ type: "spki", format: "der" }))) deny("NATIVE_KEY_INVALID");
    fingerprint = createHash("sha256").update(der).digest("hex");
  } catch { deny("NATIVE_KEY_INVALID"); }
  if (!keys(ingress, "version", "enabled", "slotId", "purpose", "slotRevision", "ownerUserId", "registrationId",
      "runtimeId", "audience", "enrollmentOperationId", "keyVersion", "keyFingerprint", "ingressSha256", "expiresAt") ||
      ingress.version !== 1 || ingress.enabled !== true || ingress.slotId !== "auxiliary" || ingress.purpose !== "browser-only" ||
      ingress.slotRevision !== slot.revision || ingress.ownerUserId !== slot.ownerUserId || ingress.registrationId !== slot.registrationId ||
      ingress.runtimeId !== slot.runtimeId || ingress.audience !== "https://mcp-access-stack.rafaeldamasio77.workers.dev/connector" ||
      !id(ingress.enrollmentOperationId, "") || ingress.keyVersion !== 1 || ingress.keyFingerprint !== fingerprint ||
      typeof ingress.ingressSha256 !== "string" || !SHA256.test(ingress.ingressSha256) || ingress.ingressSha256 === fingerprint ||
      ingress.expiresAt !== expires) deny("NATIVE_CONFIG_INVALID");
  if (native) {
    const fields = ["version", "scope", "revision", "clientId", "redirectUri", "profileId",
      "sourceCommit", "archiveSha256", "catalogContractRevision"];
    if (transition) fields.push("approvedArtifact", "installGrantSha256");
    if (stageSecrets.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY.length > 2048 ||
        !keys(ceiling, ...fields) || ceiling.scope !== "personal-public-https-v1" ||
        !uint(ceiling.revision) || typeof ceiling.clientId !== "string" ||
        typeof ceiling.redirectUri !== "string" ||
        !clientOk({ clientId: ceiling.clientId, redirectUri: ceiling.redirectUri }) ||
        ceiling.profileId !== profile || typeof env.GITHUB_SHA !== "string" ||
        !/^[0-9a-f]{40}(?![\s\S])/u.test(env.GITHUB_SHA) || ceiling.sourceCommit !== env.GITHUB_SHA ||
        typeof ceiling.archiveSha256 !== "string" || !SHA256.test(ceiling.archiveSha256) ||
        typeof expectedCatalogRevision !== "string" || !SHA256.test(expectedCatalogRevision) ||
        ceiling.catalogContractRevision !== expectedCatalogRevision) deny("NATIVE_CONFIG_INVALID");
    if (transition) await requireNativeReleaseWitness(ceiling, readReleaseWitness);
    // Refuse a changed protected input after asynchronous witness resolution.
    if (NATIVE_SECRETS.some(name => stageSecrets[name] !== env[name]) ||
        ceiling.sourceCommit !== env.GITHUB_SHA) deny("NATIVE_CONFIG_INVALID");
    return stageSecrets;
  }
  if (!keys(ceiling, "version", "revision", "clientId", "redirectUri", "sites") || ceiling.version !== 1 ||
      !uint(ceiling.revision) || !clientOk({ clientId: ceiling.clientId, redirectUri: ceiling.redirectUri }) ||
      !Array.isArray(ceiling.sites) || ceiling.sites.length < 1 || ceiling.sites.length > 20) deny("NATIVE_SITE_CEILING_INVALID");
  const seen = new Set();
  for (const site of ceiling.sites) {
    if (!record(site) || !Object.hasOwn(site, "siteId") || !Object.hasOwn(site, "origin") ||
        !Object.keys(site).every(name => ["siteId", "origin", "mcpRead", "mcpClose"].includes(name)) ||
        typeof site.siteId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}(?![\s\S])/u.test(site.siteId) ||
        seen.has(site.siteId) || typeof site.origin !== "string" || site.origin.length > 300 ||
        ("mcpRead" in site && site.mcpRead !== true) || ("mcpClose" in site && site.mcpClose !== true)) deny("NATIVE_SITE_CEILING_INVALID");
    try { const u = new URL(site.origin); if (u.protocol !== "https:" || u.origin !== site.origin) deny("NATIVE_SITE_CEILING_INVALID"); }
    catch { deny("NATIVE_SITE_CEILING_INVALID"); }
    seen.add(site.siteId);
  }
  return Object.fromEntries(NATIVE_SECRETS.map(name => [name, env[name]]));
}

export async function readVm2LaunchStageSecrets(env, {readAuthority, readBootAuthority, clock = Date.now} = {}) {
  const policy = env.MCP_VM2_HOST_LAUNCH_POLICY;
  const relayDigest = env.MCP_VM2_LAUNCH_RELAY_TOKEN_SHA256;
  const signToken = env.MCP_VM2_LAUNCH_SIGNER_TOKEN;
  const readToken = env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN;
  let parsed;
  try {
    if (typeof policy !== "string" || !policy || policy.length > 2048) deny("POLICY_INVALID");
    const value = JSON.parse(policy);
    // Canonical source only: duplicate/extra keys are not a provisioned policy.
    if (JSON.stringify(value) !== policy) deny("POLICY_INVALID");
    // An explicit V2 never falls back to the legacy site-scoped decoder.
    if (value?.version === 2) {
      if (!keys(value, "version", "enabled", "policyRevision", "binding", "notBeforeMs") ||
          value.enabled !== true || !uint(value.policyRevision) || !uint(value.notBeforeMs) ||
          value.binding?.browserProfile !== "personal-public-https-v1") deny("POLICY_INVALID");
      const decode = readBootAuthority ?? (await import("@vs-code-gpt/shared/browser-only-launch-contract")).readVm2LaunchBootAuthority;
      parsed = decode(value);
      if (parsed?.version !== 2 || parsed.notBeforeMs !== value.notBeforeMs) deny("POLICY_INVALID");
    } else {
      const decode = readAuthority ?? (await import("@vs-code-gpt/shared/browser-only-launch-contract")).readVm2LaunchAuthority;
      parsed = decode(value);
      if (parsed?.version !== 1) deny("POLICY_INVALID");
    }
  } catch { deny("POLICY_INVALID"); }
  const now = clock();
  if (!parsed || typeof env.GITHUB_SHA !== "string" || !/^[0-9a-f]{40}(?![\s\S])/u.test(env.GITHUB_SHA) ||
      parsed.binding?.sourceCommit !== env.GITHUB_SHA ||
      now < parsed.notBeforeMs || (parsed.version === 1 && now + 60_000 >= parsed.expiresAtMs) ||
      typeof relayDigest !== "string" || !SHA256.test(relayDigest) ||
      typeof signToken !== "string" || typeof readToken !== "string" ||
      !TOKEN.test(signToken) || !TOKEN.test(readToken) || signToken === readToken ||
      [signToken, readToken].includes(env.MCP_CONTRACT_PREPARE_TOKEN) ||
      [signToken, readToken].includes(env.CLOUDFLARE_API_TOKEN)) deny("CREDENTIAL_OR_POLICY_INVALID");
  // The protected policy carries the already observed owner consent time.
  // Never synthesize it at staging. The actual launch authority rechecks
  // equality to the current owner receipt before issuing any boot intent.
  if (env.MCP_VM2_HOST_LAUNCH_POLICY !== policy || env.MCP_VM2_LAUNCH_RELAY_TOKEN_SHA256 !== relayDigest ||
      env.MCP_VM2_LAUNCH_SIGNER_TOKEN !== signToken || env.MCP_VM2_LAUNCH_AUTHORITY_TOKEN !== readToken) {
    deny("CREDENTIAL_OR_POLICY_INVALID");
  }
  return Object.fromEntries(VM2_LAUNCH_STAGE_SECRETS.map(name => [name, env[name]]));
}

// Pure composition boundary for the existing protected native lane when an
// authenticated official release/owner/placement reader is available.
// Deliberately not selected from JSON, a GitHub workflow input, or a caller
// boolean: the protected caller must provide an actual independent reader
// which verifies the final signed artifact and the settled installer grant,
// current owner consent, exact installed binding and active deployment.
// Merely echoing the candidate secret or a provider metadata list is not proof.
export async function readVm2NativeRotationStageSecrets(env, {readRotationWitness, ...options} = {}) {
  const names = [...NATIVE_SECRETS, ...VM2_LAUNCH_STAGE_SECRETS];
  const snapshot = Object.fromEntries(names.map(name => [name, env[name]]));
  const source = env.GITHUB_SHA;
  const deployment = env.EXPECTED_ACTIVE_DEPLOYMENT_ID;
  const version = env.EXPECTED_ACTIVE_VERSION_ID;
  const expectedRevision = options.expectedCatalogRevision ?? env.EXPECTED_CONTRACT_REVISION;
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/u;
  const now = (options.clock ?? Date.now)();
  if (typeof readRotationWitness !== "function" || typeof deployment !== "string" ||
      !uuid.test(deployment) || typeof version !== "string" || !uuid.test(version)) {
    deny("ROTATION_WITNESS_UNVERIFIED");
  }
  let ceiling = canonicalJson(snapshot.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY, 2048);
  let boot = canonicalJson(snapshot.MCP_VM2_HOST_LAUNCH_POLICY, 2048);
  if (ceiling?.version !== 2 || boot?.version !== 2 || !record(boot.binding) ||
      ceiling.scope!=="personal-public-https-v1" || boot.binding.sourceCommit!==ceiling.sourceCommit ||
      boot.binding.archiveSha256!==ceiling.archiveSha256 || boot.policyRevision!==ceiling.revision) {
    deny("ROTATION_CONFIG_INVALID");
  }
  // Protected baseline is stable across routine releases. The trusted reader
  // independently resolves the official signed artifact and settled root receipt
  // from the exact protected source and current live deployment CAS.
  let witness;
  try {
    witness = await readRotationWitness(Object.freeze({ sourceCommit: source,
      activeDeploymentId: deployment, activeVersionId: version }));
  } catch { deny("ROTATION_WITNESS_UNVERIFIED"); }
  if (!keys(witness, "approvedArtifact", "installGrantSha256", "catalogContractRevision",
      "installedBinding", "consent", "activeDeploymentId", "activeVersionId") ||
      witness.activeDeploymentId !== deployment || witness.activeVersionId !== version ||
      witness.catalogContractRevision !== expectedRevision || !record(witness.approvedArtifact) ||
      witness.approvedArtifact.sourceCommit!==source || !record(witness.installedBinding) ||
      witness.installedBinding.sourceCommit!==source ||
      witness.installedBinding.archiveSha256!==witness.approvedArtifact.archiveSha256) deny("ROTATION_WITNESS_UNVERIFIED");
  if (ceiling.sourceCommit===source) {
    // Same release reconciliation remains byte-exact.
    if (!same(witness.installedBinding,boot.binding) ||
        !same(witness.approvedArtifact,ceiling.approvedArtifact) ||
        witness.installGrantSha256!==ceiling.installGrantSha256) deny("ROTATION_WITNESS_UNVERIFIED");
  } else {
    // Stable owner authority may never change. Only independently attested
    // release-specific pins can be composed, without a new per-release secret.
    const releaseKeys=new Set(["sourceCommit","archiveSha256","launcherSha256","unitSha256"]);
    const stableBinding=b=>Object.fromEntries(Object.entries(b).filter(([key])=>!releaseKeys.has(key)));
    if (!keys(witness.installedBinding,...Object.keys(boot.binding)) ||
        !same(stableBinding(witness.installedBinding),stableBinding(boot.binding)) ||
        ![witness.installedBinding.launcherSha256,witness.installedBinding.unitSha256].every(d=>typeof d==="string"&&SHA256.test(d)))
      deny("ROTATION_WITNESS_UNVERIFIED");
    ceiling={...ceiling,sourceCommit:source,archiveSha256:witness.approvedArtifact.archiveSha256,
      catalogContractRevision:expectedRevision,approvedArtifact:witness.approvedArtifact,
      installGrantSha256:witness.installGrantSha256};
    boot={...boot,binding:witness.installedBinding};
  }
  const stage = { ...snapshot,
    MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY:JSON.stringify(ceiling),
    MCP_VM2_HOST_LAUNCH_POLICY:JSON.stringify(boot),
    GITHUB_SHA: source, EXPECTED_CONTRACT_REVISION: expectedRevision,
    MCP_CONTRACT_PREPARE_TOKEN: env.MCP_CONTRACT_PREPARE_TOKEN, CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN };
  const native = await readVm2NativeStageSecrets(stage, { ...options,
    expectedCatalogRevision: expectedRevision,
    readReleaseWitness: () => ({
      approvedArtifact: witness.approvedArtifact, installGrantSha256: witness.installGrantSha256,
    }) });
  const launch = await readVm2LaunchStageSecrets(stage, options);
  const slot = JSON.parse(native.MCP_BROWSER_ONLY_AUX_SLOT);
  const ingress = JSON.parse(native.MCP_BROWSER_ONLY_PROTECTED_INGRESS);
  const b = boot.binding;
  const consent = witness.consent, facts = consent?.facts;
  if (b.slotId !== "auxiliary" || b.slotRevision !== slot.revision ||
      b.ownerUserId !== slot.ownerUserId || b.registrationId !== slot.registrationId ||
      b.runtimeId !== slot.runtimeId || b.keyFingerprint !== ingress.keyFingerprint ||
      b.mcpClientId !== ceiling.clientId || b.profileId !== ceiling.profileId ||
      b.sourceCommit !== ceiling.sourceCommit || b.archiveSha256 !== ceiling.archiveSha256 ||
      boot.policyRevision !== ceiling.revision ||
      !keys(consent, "version", "state", "operationId", "revision", "facts", "decidedAtMs", "observedAtMs") ||
      consent.version !== 1 || consent.state !== "approved" || !uint(consent.revision) ||
      !id(consent.operationId, "") || !uint(consent.decidedAtMs) ||
      !uint(consent.observedAtMs) || consent.decidedAtMs > consent.observedAtMs ||
      consent.observedAtMs > now || consent.observedAtMs !== boot.notBeforeMs ||
      !keys(facts, "ownerUserId", "registrationId", "runtimeId", "slotRevision", "keyFingerprint",
        "enrollmentOperationId", "credentialVersion", "clientId", "redirectUri", "profileId",
        "scope", "policyRevision") ||
      facts.ownerUserId !== slot.ownerUserId || facts.registrationId !== slot.registrationId ||
      facts.runtimeId !== slot.runtimeId || facts.slotRevision !== slot.revision ||
      facts.keyFingerprint !== ingress.keyFingerprint ||
      facts.enrollmentOperationId !== ingress.enrollmentOperationId ||
      typeof facts.credentialVersion !== "string" || !facts.credentialVersion ||
      facts.clientId !== ceiling.clientId || facts.redirectUri !== ceiling.redirectUri ||
      facts.profileId !== ceiling.profileId || facts.scope !== ceiling.scope ||
      facts.policyRevision !== ceiling.revision) deny("ROTATION_WITNESS_UNVERIFIED");
  // An authenticated caller must also recheck deployment CAS and publish both
  // policies in ONE immutable candidate. Do not expose a partial result.
  if (names.some(name => env[name] !== snapshot[name]) || env.GITHUB_SHA !== source ||
      env.EXPECTED_ACTIVE_DEPLOYMENT_ID !== deployment || env.EXPECTED_ACTIVE_VERSION_ID !== version ||
      (options.expectedCatalogRevision ?? env.EXPECTED_CONTRACT_REVISION) !== expectedRevision) {
    deny("ROTATION_CONFIG_INVALID");
  }
  return { ...native, ...launch };
}

function byName(bindings) {
  const entries = Array.isArray(bindings) ? bindings.map(x => [x?.name, x]) :
    record(bindings) ? Object.entries(bindings) : null;
  if (!entries || entries.some(([name, value]) => typeof name !== "string" || !name ||
      !record(value) || typeof value.type !== "string" ||
      ("name" in value && value.name !== name)) ||
      new Set(entries.map(([name]) => name)).size !== entries.length) return null;
  return new Map(entries.map(([name, { name: _discard, ...payload }]) => [name, payload]));
}
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!record(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
}
function same(a, b) { return JSON.stringify(stable(a)) === JSON.stringify(stable(b)); }
function complete(bindings) {
  const signer = bindings.get(SIGNER_NAME);
  return same(bindings.get(ENABLE_NAME), { type: "plain_text", text: "true" }) &&
    (same(signer, { type: "service", service: SIGNER_SERVICE }) ||
     same(signer, { type: "service", service: SIGNER_SERVICE, environment: "production" })) &&
    VM2_LAUNCH_STAGE_SECRETS.every(name => same(bindings.get(name), { type: "secret_text" }));
}
function present(bindings, name) {
  const b = bindings.get(name);
  // Version metadata never includes secret values. Require only verified type
  // for confidential native configuration; a scoped operator attests values.
  return b?.type === "secret_text" || b?.type === "plain_text" && typeof b.text === "string" && b.text.length > 0;
}
function activeFlag(bindings, name) {
  const b = bindings.get(name);
  return b?.type === "plain_text" && b.text === "true";
}
function nativePrerequisites(bindings) {
  return NATIVE_SECRETS.every(name => present(bindings, name)) &&
    NATIVE_FLAGS.every(name => activeFlag(bindings, name));
}
function hasAnyLaunch(bindings) { return [...ADDITIONS].some(name => bindings.has(name)); }
function prerequisites(bindings, lane) { return lane === "native" ? !hasAnyLaunch(bindings) : nativePrerequisites(bindings); }

/** Only exact additive metadata for the authorized lane. Return a label and
 * never expose provider binding contents. Existing metadata (including A) is
 * normalized only for map/array descriptors and otherwise exact to compare. */
export function observeVm2LaunchBindingDelta(activeValue, targetValue, lane, rotation = false, automation = null) {
  if(isRecoveryLane(lane))return !rotation&&validAutomation(automation)?recoveryBindingDelta(activeValue,targetValue,lane.slice(9),observeVm2LaunchBindingDelta,automation):"unverified";
  if (rotation && lane !== "native" || !["native", "launch", "preserve"].includes(lane)) return "unverified";
  const active = byName(activeValue), target = byName(targetValue);
  if (!active || !target || automation!==null&&(!validAutomation(automation)||(lane!=="launch"&&lane!=="preserve"&&!rotation))) return "unverified";
  if (rotation || lane === "preserve") {
    // Rotation/preservation is allowed only with both lanes already complete; every
    // descriptor (including non-VM2 bindings) must be unchanged. This is
    // metadata only: verified OIDC receipt and exact atomic upload prove the
    // authorized inputs, never provider metadata alone.
    if (lane === "preserve" && [active, target].some(bindings => {
      if(bindings.has("MCP_VM2_NATIVE_RECOVERY_ENABLED")||bindings.has("MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY"))return true;
      const namespace = bindings.get("MCP_SESSION");
      return !same(bindings.get("MCP_CONTRACT_PREPARE_TOKEN"), { type: "secret_text" }) ||
        namespace?.type !== "durable_object_namespace" || namespace.class_name !== "McpSession" ||
        typeof namespace.namespace_id !== "string" ||
        !/^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/u.test(namespace.namespace_id) ||
        (namespace.script_name !== undefined && namespace.script_name !== "mcp-access-stack");
    })) return "unverified";
    if (!nativePrerequisites(active) || !complete(active) ||
        !nativePrerequisites(target) || !complete(target) ||
        !automationComplete(active,automation) || !automationComplete(target,automation) ||
        [...NATIVE_SECRETS, ...VM2_LAUNCH_STAGE_SECRETS].some(
          name => !same(active.get(name), { type: "secret_text" }) ||
            !same(target.get(name), { type: "secret_text" }))) return "unverified";
    return active.size === target.size && [...active].every(([name, value]) => same(value, target.get(name)))
      ? "unchanged" : "different";
  }
  const names = lane === "native" ? NATIVE : new Set([...ADDITIONS,...(automation===null?[]:AUTO_NAMES)]);
  if (!automationComplete(target,automation) || !(automationComplete(active,null)||automationComplete(active,automation))) return "different";
  const eligible = lane === "native" ? nativePrerequisites : bindings=>complete(bindings)&&automationComplete(bindings,automation);
  if (!prerequisites(active, lane) || !prerequisites(target, lane)) return "native-prerequisites-missing";
  const absent = ![...names].some(name => active.has(name));
  if ((!absent && !eligible(active)) || !eligible(target)) return "different";
  if (lane === "native" && NATIVE_SECRETS.some(name => !same(target.get(name), { type: "secret_text" }))) return "different";
  if (!absent && [...names].some(name => !same(active.get(name), target.get(name)))) return "different";
  for (const name of names) { active.delete(name); target.delete(name); }
  if (active.size !== target.size || [...active].some(([name, value]) => !same(value, target.get(name)))) return "different";
  return absent ? "added" : "unchanged";
}
export function observeVm2LaunchSourceBindings(activeValue, lane, rotation = false, automation = null) {
  if(isRecoveryLane(lane))return !rotation&&validAutomation(automation)?recoverySourceBindingState(activeValue,lane.slice(9),observeVm2LaunchBindingDelta,automation):"unverified";
  if (rotation && lane !== "native" || !["native", "launch", "preserve"].includes(lane)) return "unverified";
  const active = byName(activeValue);
  if (rotation || lane === "preserve") return observeVm2LaunchBindingDelta(activeValue, activeValue, lane, rotation,automation) === "unchanged" ? "ready" : "unverified";
  const names = lane === "native" ? NATIVE : ADDITIONS;
  return active && prerequisites(active, lane) && automationComplete(active,null) &&
    (automation===null||lane==="launch"&&validAutomation(automation)) && ![...names].some(name => active.has(name)) ? "ready" : "unverified";
}
