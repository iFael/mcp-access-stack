import { createHash, createPublicKey } from "node:crypto";
import path from "node:path";

export const VM2_ROLLOUT_LANE = "EDGE_VM2_ROLLOUT_LANE";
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
const SHA256 = /^[0-9a-f]{64}(?![\s\S])/u;
const TOKEN = /^[A-Za-z0-9_-]{43}(?![\s\S])/u;
const record = x => x !== null && typeof x === "object" && !Array.isArray(x);
const deny = code => { throw new Error("EDGE_VM2_LAUNCH_" + code); };

export function vm2RolloutLane(env = process.env) {
  const lane = env[VM2_ROLLOUT_LANE];
  if (lane === undefined || lane === "" || lane === "none") return "none";
  if (lane === "native" || lane === "launch") return lane;
  deny("LANE_INVALID");
}
const laneSecrets = lane => lane === "native" ? NATIVE_SECRETS : VM2_LAUNCH_STAGE_SECRETS;
const laneFlags = lane => lane === "native" ? NATIVE_FLAGS : [ENABLE_NAME];

export function guardedVm2LaunchConfig(config, sourcePath, lane) {
  if (!["native", "launch"].includes(lane) || !record(config) ||
      !path.isAbsolute(sourcePath) || config.main !== "src/index.ts" ||
      config.services !== undefined || config.env !== undefined || config.alias !== undefined ||
      config.route !== undefined || config.routes !== undefined ||
      !record(config.vars) || JSON.stringify(config.secrets?.required) !== '["MCP_CONTRACT_PREPARE_TOKEN"]' ||
      [...ADDITIONS, ...NATIVE].some(name => Object.hasOwn(config.vars, name))) deny("BASE_CONFIG_DRIFT");
  const { $schema: _ignoredSchema, ...base } = config;
  return { ...base,
    vars: { ...config.vars, ...Object.fromEntries(laneFlags(lane).map(name => [name, "true"])) },
    secrets: { ...config.secrets, required: [...config.secrets.required, ...laneSecrets(lane)] },
    ...(lane === "launch" ? { services: [{ binding: SIGNER_NAME, service: SIGNER_SERVICE }] } : {}) };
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

export async function readVm2NativeStageSecrets(env, {clock = Date.now, readClient} = {}) {
  const clientOk = readClient ?? (await import("@mcp-access-stack/mcp-owner-auth")).isPinnedBrowserOnlyOAuthClient;
  const slot = canonicalJson(env.MCP_BROWSER_ONLY_AUX_SLOT, 1024);
  const ingress = canonicalJson(env.MCP_BROWSER_ONLY_PROTECTED_INGRESS, 1024);
  const ceiling = canonicalJson(env.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY, 8192);
  const expires = env.MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT;
  const spki = env.MCP_BROWSER_ONLY_ENROLLMENT_PUBLIC_SPKI;
  const profile = env.MCP_BROWSER_ONLY_WATCH_PROFILE_ID;
  const expiryMs = typeof expires === "string" ? Date.parse(expires) : NaN;
  if (!Number.isSafeInteger(expiryMs) || expiryMs <= clock() + 60_000 || new Date(expiryMs).toISOString() !== expires ||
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

export async function readVm2LaunchStageSecrets(env, {readAuthority, clock = Date.now} = {}) {
  const decode = readAuthority ?? (await import("@vs-code-gpt/shared/browser-only-launch-contract")).readVm2LaunchAuthority;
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
    parsed = decode(value);
  } catch { deny("POLICY_INVALID"); }
  const now = clock();
  if (!parsed || typeof env.GITHUB_SHA !== "string" || !/^[0-9a-f]{40}(?![\s\S])/u.test(env.GITHUB_SHA) ||
      parsed.binding?.sourceCommit !== env.GITHUB_SHA ||
      now < parsed.notBeforeMs || now + 60_000 >= parsed.expiresAtMs ||
      typeof relayDigest !== "string" || !SHA256.test(relayDigest) ||
      typeof signToken !== "string" || typeof readToken !== "string" ||
      !TOKEN.test(signToken) || !TOKEN.test(readToken) || signToken === readToken ||
      [signToken, readToken].includes(env.MCP_CONTRACT_PREPARE_TOKEN) ||
      [signToken, readToken].includes(env.CLOUDFLARE_API_TOKEN)) deny("CREDENTIAL_OR_POLICY_INVALID");
  return Object.fromEntries(VM2_LAUNCH_STAGE_SECRETS.map(name => [name, env[name]]));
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
export function observeVm2LaunchBindingDelta(activeValue, targetValue, lane) {
  if (!["native", "launch"].includes(lane)) return "unverified";
  const active = byName(activeValue), target = byName(targetValue);
  if (!active || !target) return "unverified";
  const names = lane === "native" ? NATIVE : ADDITIONS;
  const eligible = lane === "native" ? nativePrerequisites : complete;
  if (!prerequisites(active, lane) || !prerequisites(target, lane)) return "native-prerequisites-missing";
  const absent = ![...names].some(name => active.has(name));
  if ((!absent && !eligible(active)) || !eligible(target)) return "different";
  if (lane === "native" && NATIVE_SECRETS.some(name => !same(target.get(name), { type: "secret_text" }))) return "different";
  if (!absent && [...names].some(name => !same(active.get(name), target.get(name)))) return "different";
  for (const name of names) { active.delete(name); target.delete(name); }
  if (active.size !== target.size || [...active].some(([name, value]) => !same(value, target.get(name)))) return "different";
  return absent ? "added" : "unchanged";
}
export function observeVm2LaunchSourceBindings(activeValue, lane) {
  if (!["native", "launch"].includes(lane)) return "unverified";
  const active = byName(activeValue);
  const names = lane === "native" ? NATIVE : ADDITIONS;
  return active && prerequisites(active, lane) && ![...names].some(name => active.has(name)) ? "ready" : "unverified";
}
