import { pathToFileURL } from "node:url";
import path from "node:path";
import { observeVm2LaunchBindingDelta, observeVm2LaunchSourceBindings } from "./edge-vm2-launch-rollout.mjs";
import { recoveryPreserveBindingState } from "./edge-vm2-recovery-metadata.mjs";

const API = "https://api.cloudflare.com/client/v4/accounts/";
const SCRIPT = "mcp-access-stack";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const ACCOUNT = /^[a-f0-9]{32}$/u;
const MAX_BYTES = 256 * 1024;
const SAFE_SOURCES = new Set([
  "unknown", "api", "wrangler", "terraform", "dash", "cf_cli",
  "dash_template", "integration", "quick_editor", "playground", "workersci",
]);

function safeSource(value) {
  return typeof value === "string" && SAFE_SOURCES.has(value)
    ? value : "unverified";
}

function safeTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString() : null;
}

export class ProvenanceError extends Error {
  constructor(code) {
    super(code);
    this.name = "ProvenanceError";
    this.code = code;
  }
}

function requireString(value, pattern, code) {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new ProvenanceError(code);
  }
  return value;
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function boundedJson(response) {
  if (response.status !== 200) throw new ProvenanceError("CLOUDFLARE_READ_FAILED");
  const reader = response.body?.getReader();
  if (!reader) throw new ProvenanceError("RESPONSE_STREAM_INVALID");
  const chunks = [];
  let count = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      count += value.byteLength;
      if (count > MAX_BYTES) throw new ProvenanceError("RESPONSE_TOO_LARGE");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    const bytes = new Uint8Array(count);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ProvenanceError("RESPONSE_JSON_INVALID");
  }
}

function unwrap(payload) {
  if (!record(payload) || payload.success !== true || !record(payload.result)) {
    throw new ProvenanceError("RESPONSE_SHAPE_INVALID");
  }
  return payload.result;
}

function deployment(payload) {
  const entries = unwrap(payload).deployments;
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 100) {
    throw new ProvenanceError("DEPLOYMENT_LIST_INVALID");
  }
  const parsed = entries.map((item) => {
    if (!record(item) || !UUID.test(item.id) ||
        typeof item.created_on !== "string" ||
        !Number.isFinite(Date.parse(item.created_on)) ||
        !Array.isArray(item.versions) || item.versions.length < 1) {
      throw new ProvenanceError("DEPLOYMENT_SHAPE_INVALID");
    }
    const versions = item.versions.map((version) => {
      if (!record(version) || !UUID.test(version.version_id) ||
          !Number.isFinite(version.percentage) || version.percentage <= 0 ||
          version.percentage > 100) {
        throw new ProvenanceError("DEPLOYMENT_TRAFFIC_INVALID");
      }
      return { id: version.version_id, percentage: version.percentage };
    });
    if (Math.abs(versions.reduce((sum, v) => sum + v.percentage, 0) - 100) > 0.001) {
      throw new ProvenanceError("DEPLOYMENT_TRAFFIC_INVALID");
    }
    return {
      id: item.id,
      createdOn: new Date(item.created_on).toISOString(),
      source: safeSource(item.source),
      versions,
    };
  });
  // Cloudflare documents the FIRST deployment as the active one. Do not
  // infer active traffic from timestamps, which can differ across records.
  const latest = parsed[0];
  if (latest.versions.length !== 1 || latest.versions[0].percentage !== 100) {
    throw new ProvenanceError("TRAFFIC_SPLIT_UNSUPPORTED");
  }
  return {
    id: latest.id,
    versionId: latest.versions[0].id,
    createdOn: latest.createdOn,
    source: latest.source,
  };
}

function inspectVersionBinding(bindings) {
  // Never return binding values, unexpected names, or arbitrary remote types.
  const shape = bindings === undefined ? "missing" : bindings === null ? "null" :
    Array.isArray(bindings) ? "array" : record(bindings) ? "object" : "other";
  if (shape !== "object" && shape !== "array") {
    return { shape, namePresence: "unverified", type: "unverified" };
  }
  const target = "MCP_CONTRACT_PREPARE_TOKEN";
  const matching = shape === "object"
    ? Object.hasOwn(bindings, target) ? [bindings[target]] : []
    : bindings.filter(item => record(item) && item.name === target);
  if (matching.length > 1) {
    return { shape, namePresence: "unverified", type: "unverified" };
  }
  if (matching.length === 0) {
    const namesReadable = shape === "object" ||
      bindings.every(item => record(item) && typeof item.name === "string");
    return { shape, namePresence: namesReadable ? "not_observed" : "unverified",
      type: "unverified" };
  }
  const rawType = record(matching[0]) ? matching[0].type : undefined;
  const type = typeof rawType !== "string" ? "unverified" :
    rawType === "secret_text" || rawType === "plain_text" ? rawType : "other";
  return { shape, namePresence: "present", type };
}

// A declared addition is not general permission to change binding metadata.
function plannedPlainVarAdditionStatus(activeBindings, referenceBindings, addition) {
  if (!record(addition) || typeof addition.name !== "string" || !/^[A-Z][A-Z0-9_]{0,80}$/u.test(addition.name) ||
      typeof addition.value !== "string") return "unverified";
  const byName = bindings => {
    const entries = Array.isArray(bindings)
      ? bindings.map(item => [item?.name, item])
      : record(bindings) ? Object.entries(bindings) : null;
    if (!entries || !entries.every(([name, item]) => typeof name === "string" &&
        record(item) && typeof item.type === "string") ||
        new Set(entries.map(([name]) => name)).size !== entries.length) return null;
    return new Map(entries);
  };
  const active = byName(activeBindings);
  const reference = byName(referenceBindings);
  if (!active || !reference) return "unverified";
  const { name, value } = addition;
  const exact = binding => binding?.type === "plain_text" && binding.text === value;
  const present = active.has(name);
  if (!exact(reference.get(name)) || (present && !exact(active.get(name)))) return "different";
  active.delete(name);
  reference.delete(name);
  if (active.size !== reference.size ||
      [...active].some(([key, binding]) => {
        const peer = reference.get(key);
        return !peer || binding.type !== peer.type ||
          (binding.type === "plain_text" && typeof binding.text === "string" &&
           typeof peer.text === "string" && binding.text !== peer.text);
      })) return "different";
  return present ? "unchanged" : "added";
}

// This is a single bounded policy transition, not arbitrary compatibility edits.
const REQUEST_SIGNAL_DATE = "2026-08-17";
const REQUEST_SIGNAL_FLAG = "enable_request_signal";
const CONTRACT_REVISION = /^[a-f0-9]{64}$/u;

export function validRequestSignalRollout(plan) {
  return record(plan) &&
    Object.keys(plan).sort().join(",") === "addedFlag,compatibilityDate,previousFlags,previousRevision,targetRevision" &&
    plan.compatibilityDate === REQUEST_SIGNAL_DATE && plan.addedFlag === REQUEST_SIGNAL_FLAG &&
    Array.isArray(plan.previousFlags) && plan.previousFlags.length === 0 &&
    typeof plan.previousRevision === "string" && CONTRACT_REVISION.test(plan.previousRevision) &&
    typeof plan.targetRevision === "string" && CONTRACT_REVISION.test(plan.targetRevision) &&
    plan.previousRevision !== plan.targetRevision;
}

function runtimeFlags(runtime) {
  if (!record(runtime)) return null;
  // Get Version Details omits compatibility_flags when there are no explicit flags.
  if (!Object.hasOwn(runtime, "compatibility_flags")) return [];
  const flags = runtime.compatibility_flags;
  return Array.isArray(flags) && flags.every(flag => typeof flag === "string") &&
    new Set(flags).size === flags.length ? flags : null;
}

export function matchesRequestSignalRuntime(runtime, plan, target) {
  const flags = runtimeFlags(runtime);
  if (!validRequestSignalRollout(plan) || flags === null ||
      ![plan.compatibilityDate, plan.compatibilityDate + "T00:00:00Z",
        plan.compatibilityDate + "T00:00:00.000Z"].includes(runtime.compatibility_date)) return false;
  const expected = target ? [...plan.previousFlags, plan.addedFlag] : plan.previousFlags;
  return flags.length === expected.length && flags.every(flag => expected.includes(flag));
}

function version(payload, requestedId) {
  const data = unwrap(payload);
  if (data.id !== requestedId || !record(data.resources)) {
    throw new ProvenanceError("VERSION_ID_MISMATCH");
  }
  const etag = data.resources.script?.etag;
  const scriptEtag = typeof etag === "string" && /^[a-fA-F0-9]{16,128}$/u.test(etag)
    ? etag.toLowerCase() : null;
  const runtime = data.resources.script_runtime;
  const flags = runtimeFlags(runtime);
  let runtimeConfig = null;
  if (flags !== null && typeof runtime.compatibility_date === "string") {
    runtimeConfig = JSON.stringify([
      runtime.compatibility_date,
      [...flags].sort(),
    ]);
  }
  const bindings = data.resources.bindings;
  let bindingMetadata = null;
  if (record(bindings)) {
    const descriptors = Object.entries(bindings);
    if (descriptors.every(([name, value]) =>
      typeof name === "string" && record(value) && typeof value.type === "string")) {
      bindingMetadata = JSON.stringify(descriptors
        .map(([name, value]) => [name, value.type])
        .sort(([a], [b]) => a.localeCompare(b)));
    } else if (descriptors.length === 0) {
      bindingMetadata = "[]";
    }
  }
  return {
    scriptEtag, runtimeConfig, runtime, bindingMetadata, bindings,
    bindingInspection: inspectVersionBinding(bindings),
    source: safeSource(data.metadata?.source),
    createdOn: safeTimestamp(data.metadata?.created_on),
  };
}

function parity(left, right) {
  return left === null || right === null ? "unverified" :
    left === right ? "matching" : "different";
}

function scriptReader(input, fetchImpl) {
  const accountId = requireString(input.accountId, ACCOUNT, "ACCOUNT_ID_INVALID");
  if (typeof input.token !== "string" || input.token.length < 12) {
    throw new ProvenanceError("READ_TOKEN_MISSING");
  }
  const prefix = API + accountId + "/workers/scripts/" + SCRIPT;
  return async (suffix) => {
    let response;
    try {
      response = await fetchImpl(prefix + suffix, {
        method: "GET",
        headers: {
          authorization: "Bearer " + input.token,
          accept: "application/json",
          "user-agent": "mcp-cloudflare-version-provenance",
        },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new ProvenanceError("CLOUDFLARE_NETWORK_FAILED");
    }
    return boundedJson(response);
  };
}

// Only the gateway catalog's public, canonical receipt fields may leave this reader.
export async function readCatalogTransitions(input, count, fetchImpl = fetch) {
  const payload = await scriptReader(input, fetchImpl)("/deployments");
  deployment(payload);
  const rows = payload.result.deployments;
  const refuse = () => { throw new ProvenanceError("DEPLOYMENT_CHAIN_UNVERIFIED"); };
  if (![1, 2, 3].includes(count) || rows.length < count || new Set(rows.map(r => r.id)).size !== rows.length ||
      (payload.errors !== undefined && (!Array.isArray(payload.errors) || payload.errors.length))) refuse();
  return rows.slice(0, count).map(row => {
    const message = row.annotations?.["workers/message"];
    if (row.strategy !== "percentage" || row.versions.length !== 1 || row.versions[0].percentage !== 100 ||
        typeof message !== "string" || message.length > 200) refuse();
    const parts = /^MCP Edge catalog 151 stage ([1-9][0-9]{4,20}) operation ([a-f0-9-]{36}) run ([1-9][0-9]{4,20})$/u.exec(message);
    if (!parts || !UUID.test(parts[2])) refuse();
    return { id: row.id, versionId: row.versions[0].version_id, stageRun: parts[1], operation: parts[2], run: parts[3] };
  });
}

/** The active 100% deployment and its version, read twice so a concurrent
 * deployment is never pinned. Read-only. */
export async function readActiveDeployment(input, fetchImpl = fetch) {
  const read = scriptReader(input, fetchImpl);
  const first = deployment(await read("/deployments"));
  const second = deployment(await read("/deployments"));
  if (first.id !== second.id || first.versionId !== second.versionId ||
      first.createdOn !== second.createdOn) {
    throw new ProvenanceError("DEPLOYMENT_CHANGED_DURING_READ");
  }
  return { deploymentId: first.id, versionId: first.versionId };
}

function verifyPrimaryVersionUrlsOff(payload) {
  const result = unwrap(payload);
  if (result.enabled !== true || result.previews_enabled !== false) {
    throw new ProvenanceError("VM2_VERSION_URLS_NOT_CONFINED");
  }
}

// Only a fully verified dark source is classified. Partial/mismatched automation is never repairable.
export function recoveryObserveAutomationBaseline(bindings,automation){
  if(automation===null||observeVm2LaunchSourceBindings(bindings,"recovery-observe",false,automation)!=="ready")return "unverified";
  if(observeVm2LaunchSourceBindings(bindings,"preserve",false,null)==="ready")return "absent";
  if(observeVm2LaunchSourceBindings(bindings,"preserve",false,automation)==="ready")return "configured";
  return "unverified";
}

export async function compareWorkerVersions(input, fetchImpl = fetch) {
  const read = scriptReader(input, fetchImpl);
  const referenceVersionId = requireString(
    input.referenceVersionId, UUID, "REFERENCE_VERSION_INVALID");
  if (input.vm2Lane !== undefined) verifyPrimaryVersionUrlsOff(await read("/subdomain"));

  const first = deployment(await read("/deployments"));
  const active = version(
    await read("/versions/" + first.versionId), first.versionId);
  const reference = first.versionId === referenceVersionId
    ? active : version(
      await read("/versions/" + referenceVersionId), referenceVersionId);
  const second = deployment(await read("/deployments"));
  if (first.id !== second.id || first.versionId !== second.versionId ||
      first.createdOn !== second.createdOn || first.source !== second.source) {
    throw new ProvenanceError("DEPLOYMENT_CHANGED_DURING_READ");
  }
  if (input.vm2Lane !== undefined) verifyPrimaryVersionUrlsOff(await read("/subdomain"));
  const scriptEtagEqual = active.scriptEtag && reference.scriptEtag
    ? active.scriptEtag === reference.scriptEtag : null;
  return {
    worker: SCRIPT,
    activeDeploymentId: first.id,
    activeVersionId: first.versionId,
    referenceVersionId,
    deploymentSource: first.source,
    deploymentCreatedOn: first.createdOn,
    activeVersionSource: active.source,
    activeVersionCreatedOn: active.createdOn,
    referenceVersionSource: reference.source,
    referenceVersionCreatedOn: reference.createdOn,
    // Source/timestamps are evidence for review, NOT proof of what action
    // created the deployment, nor evidence that secret VALUES are equal.
    scriptEtagEqual,
    runtimeMetadataParity: parity(active.runtimeConfig, reference.runtimeConfig),
    ...(input.plannedRequestSignalOptIn === undefined ? {} : {
      plannedRequestSignalOptIn: {
        activePrevious: matchesRequestSignalRuntime(active.runtime, input.plannedRequestSignalOptIn, false),
        activeTarget: matchesRequestSignalRuntime(active.runtime, input.plannedRequestSignalOptIn, true),
        referenceTarget: matchesRequestSignalRuntime(reference.runtime, input.plannedRequestSignalOptIn, true),
      },
    }),
    bindingMetadataParity: parity(active.bindingMetadata, reference.bindingMetadata),
    ...(input.plannedPlainVarAddition === undefined ? {} : {
      plannedPlainVarAddition: plannedPlainVarAdditionStatus(active.bindings, reference.bindings, input.plannedPlainVarAddition),
    }),
    ...(input.vm2Lane === undefined ? {} : {
      vm2BindingDelta: observeVm2LaunchBindingDelta(active.bindings, reference.bindings, input.vm2Lane, input.vm2Rotation === true,input.vm2Automation??null),
      vm2SourceBindings: observeVm2LaunchSourceBindings(active.bindings, input.vm2Lane, input.vm2Rotation === true,input.vm2Automation??null),
      ...(input.vm2Lane !== "recovery-observe" ? {} : { vm2RecoveryAutomationBaseline:
        recoveryObserveAutomationBaseline(active.bindings,input.vm2Automation??null) }),
      ...(!["recovery-preserve","recovery-placement","recovery-terminal"].includes(input.vm2Lane) ? {} : {
        vm2RecoveryPreserveState: recoveryPreserveBindingState(active.bindings),
      }),
    }),
    referenceBindingInspection: reference.bindingInspection,
    secretValueParity: "unverified",
    status: scriptEtagEqual === null ? "inconclusive" :
      scriptEtagEqual ? "matching_script" : "different_script",
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const result = await compareWorkerVersions({
      accountId: process.env.CF_ACCOUNT_ID,
      token: process.env.CF_PROVENANCE_READ_TOKEN,
      referenceVersionId: process.env.REFERENCE_VERSION_ID,
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error("provenance: " + (error instanceof ProvenanceError
      ? error.code : "UNEXPECTED_ERROR"));
    process.exitCode = 1;
  }
}
