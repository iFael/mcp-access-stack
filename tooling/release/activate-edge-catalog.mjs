import { PILOT, pilotAction, checkPilotHistory } from "./edge-owner-pilot.mjs";
import {readVm2AutomationBindings,vm2AutomationCommitment} from "./edge-vm2-launch-rollout.mjs";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compareWorkerVersions, validRequestSignalRollout } from "./compare-cloudflare-worker-versions.mjs";
import { readCloudflareOperationVersions } from "./edge-stage-operation-versions.mjs";
import { vm2NativeRotation, vm2RolloutLane,isRecoveryLane } from "./edge-vm2-launch-rollout.mjs";
import { verifyVm2AutomationJob, assertActivationNativeRotationWitness,assertActivationRecoveryPlacementMetadata } from "./vm2-native-rotation-witness.mjs";
import { expectedVm2BindingDelta } from "./edge-vm2-recovery-metadata.mjs";

const REVISION = /^[a-f0-9]{64}$/u;
const TOOL = /^[a-z][a-z0-9_]{0,63}$/u;

/** The one rollout this commit performs. A new catalog edits
 * edge-catalog-rollout.json (revisions, tool counts, required tools) instead
 * of copying this script and its workflow. */
export function loadCatalogRollout(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      value.worker !== "mcp-access-stack" ||
      value.origin !== "https://mcp-access-stack.rafaeldamasio77.workers.dev" ||
      !REVISION.test(value.previousRevision ?? "") || !REVISION.test(value.targetRevision ?? "") ||
      (value.mode !== undefined && !["catalog", "code-only"].includes(value.mode)) ||
      (value.mode === "code-only"
        ? value.previousRevision !== value.targetRevision || value.previousToolCount !== value.targetToolCount
        : value.previousRevision === value.targetRevision) ||
      !Number.isSafeInteger(value.previousToolCount) || value.previousToolCount < 1 ||
      !Number.isSafeInteger(value.targetToolCount) || value.targetToolCount < 1 ||
      !Array.isArray(value.requiredTools) || value.requiredTools.length < 1 ||
      !value.requiredTools.every((tool) => TOOL.test(tool ?? "")) ||
      new Set(value.requiredTools).size !== value.requiredTools.length) {
    throw new CatalogActivationRefused("ROLLOUT_CONFIG_INVALID");
  }
  const addition = value.plannedPlainVarAddition;
  if (addition !== undefined && (!record(addition) ||
      Object.keys(addition).sort().join(",") !== "name,previousRevision,targetRevision,value" ||
      value.mode !== "catalog" || addition.previousRevision !== value.previousRevision ||
      addition.targetRevision !== value.targetRevision ||
      typeof addition.name !== "string" || !/^[A-Z][A-Z0-9_]{0,80}$/u.test(addition.name) ||
      typeof addition.value !== "string" || addition.value.length < 1 || addition.value.length > 256)) {
    throw new CatalogActivationRefused("ROLLOUT_CONFIG_INVALID");
  }
  const requestSignal = value.plannedRequestSignalOptIn;
  if (requestSignal !== undefined && (!validRequestSignalRollout(requestSignal) ||
      value.mode !== "catalog" || addition !== undefined ||
      requestSignal.previousRevision !== value.previousRevision ||
      requestSignal.targetRevision !== value.targetRevision)) {
    throw new CatalogActivationRefused("ROLLOUT_CONFIG_INVALID");
  }
  return Object.freeze({ ...value, requiredTools: Object.freeze([...value.requiredTools]),
    ...(addition === undefined ? {} : { plannedPlainVarAddition: Object.freeze({ ...addition }) }),
    ...(requestSignal === undefined ? {} : { plannedRequestSignalOptIn: Object.freeze({
      ...requestSignal, previousFlags: Object.freeze([...requestSignal.previousFlags]),
    }) }) });
}
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const ACCOUNT = /^[a-f0-9]{32}$/u;
const RUN = /^[1-9][0-9]{4,20}$/u;
const MAX_JSON = 65536;
const API = "https://api.cloudflare.com/client/v4/accounts/";

export class CatalogActivationRefused extends Error {
  constructor(code) { super("EDGE_CATALOG_" + code); this.name = "CatalogActivationRefused"; }
}
function deny(code) { throw new CatalogActivationRefused(code); }
export const CATALOG = loadCatalogRollout(JSON.parse(
  readFileSync(new URL("./edge-catalog-rollout.json", import.meta.url), "utf8")));
function record(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }

export function requireExactSource(source, catalog = CATALOG) {
  const count = /"toolCount":\s*(\d+)\b/u.exec(typeof source === "string" ? source : "");
  if (typeof source !== "string" ||
      !source.includes('"contractRevision": "' + catalog.targetRevision + '"') ||
      Number(count?.[1]) !== catalog.targetToolCount ||
      !catalog.requiredTools.every((tool) => source.includes('"name": "' + tool + '"'))) deny("SOURCE_MISMATCH");
  return true;
}
export function parseInput(env, mode) {
  if (!["preflight", "deploy", "prepare"].includes(mode) ||
      !ACCOUNT.test(env.CLOUDFLARE_ACCOUNT_ID ?? "") ||
      !UUID.test(env.EXPECTED_ACTIVE_DEPLOYMENT_ID ?? "") ||
      !UUID.test(env.EXPECTED_ACTIVE_VERSION_ID ?? "") ||
      !UUID.test(env.STAGED_VERSION_ID ?? "") ||
      env.STAGED_VERSION_ID === env.EXPECTED_ACTIVE_VERSION_ID ||
      !UUID.test(env.EDGE_CATALOG_OPERATION_ID ?? "") ||
      !RUN.test(env.EDGE_CATALOG_STAGE_RUN_ID ?? "") ||
      !RUN.test(env.GITHUB_RUN_ID ?? "") ||
      env.GITHUB_RUN_ATTEMPT !== "1" ||
      typeof env.CLOUDFLARE_API_TOKEN !== "string" ||
      env.CLOUDFLARE_API_TOKEN.length < 12) deny("INPUT_INVALID");
  if (mode === "deploy" && (!UUID.test(env.EDGE_CATALOG_STAGE_OPERATION_ID ?? "") || env.EDGE_CATALOG_STAGE_OPERATION_ID === env.EDGE_CATALOG_OPERATION_ID)) deny("STAGE_OPERATION_INVALID");
  const vm2Lane = vm2RolloutLane(env);
  if(vm2Lane==="recovery-terminal")deny("RECOVERY_TERMINAL_READ_ONLY");
  const vm2Automation=readVm2AutomationBindings(env);
  if(vm2AutomationCommitment(vm2Automation)!==(env.VM2_STAGE_AUTOMATION_SHA256??""))deny("VM2_AUTOMATION_STAGE_MISMATCH");
  if (mode === "prepare" &&
      (!UUID.test(env.NEW_DEPLOYMENT_ID ?? "") ||
       vm2Lane === "none" && (typeof env.MCP_CONTRACT_PREPARE_TOKEN !== "string" ||
       env.MCP_CONTRACT_PREPARE_TOKEN.length < 43 ||
       env.MCP_CONTRACT_PREPARE_TOKEN === env.CLOUDFLARE_API_TOKEN))) deny("PREPARE_INPUT_INVALID");
  return {
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    token: env.CLOUDFLARE_API_TOKEN,
    vm2Lane, vm2Rotation: vm2NativeRotation(env),vm2Automation,
    deployment: env.EXPECTED_ACTIVE_DEPLOYMENT_ID,
    activeVersion: env.EXPECTED_ACTIVE_VERSION_ID,
    targetVersion: env.STAGED_VERSION_ID,
    stageRunId: env.EDGE_CATALOG_STAGE_RUN_ID,
    stageOperationId: env.EDGE_CATALOG_STAGE_OPERATION_ID,
    runId: env.GITHUB_RUN_ID,
    operationId: env.EDGE_CATALOG_OPERATION_ID,
    newDeployment: env.NEW_DEPLOYMENT_ID,
    prepareToken: env.MCP_CONTRACT_PREPARE_TOKEN,
  };
}
export function verifyProvenance(p, input, phase, receipt, catalog = CATALOG) {
  const vm2 = input.vm2Lane === "native" || input.vm2Lane === "launch" || input.vm2Lane === "preserve" || isRecoveryLane(input.vm2Lane);
  const bindingParity = vm2 ? p?.vm2BindingDelta === (phase === "before" ?
    expectedVm2BindingDelta(input.vm2Lane,input.vm2Rotation,p?.vm2RecoveryPreserveState) : "unchanged") :
    catalog.plannedPlainVarAddition === undefined
    ? ["matching", "unverified"].includes(p?.bindingMetadataParity)
    : p?.plannedPlainVarAddition === (phase === "before" ? "added" : "unchanged");
  const runtimePlan = catalog.plannedRequestSignalOptIn;
  const runtime = p?.plannedRequestSignalOptIn;
  const runtimeMatches = vm2 ? p?.runtimeMetadataParity === "matching" &&
    (runtimePlan === undefined || runtime?.activeTarget === true && runtime?.referenceTarget === true) :
    runtimePlan === undefined ?
    ["matching", "unverified"].includes(p?.runtimeMetadataParity) :
    validRequestSignalRollout(runtimePlan) && runtimePlan.previousRevision === catalog.previousRevision &&
      runtimePlan.targetRevision === catalog.targetRevision && runtime?.referenceTarget === true &&
      (phase === "before"
        ? runtime.activePrevious === true && runtime.activeTarget === false && p.runtimeMetadataParity === "different"
        : phase === "after" && runtime.activePrevious === false && runtime.activeTarget === true && p.runtimeMetadataParity === "matching");
  if (!record(p) || p.worker !== catalog.worker ||
      p.referenceVersionId !== input.targetVersion ||
      p.activeDeploymentId !== (phase === "before" ? input.deployment : receipt) ||
      p.activeVersionId !== (phase === "before" || receipt === input.deployment
        ? input.activeVersion : input.targetVersion) ||
      p.referenceVersionSource !== "wrangler" ||
      p.referenceBindingInspection?.namePresence !== "present" ||
      p.referenceBindingInspection?.type !== "secret_text" ||
      !runtimeMatches ||
      !bindingParity ||
      (["preserve","recovery-preserve"].includes(input.vm2Lane) && phase === "before" ?
        p.scriptEtagEqual !== false || p.status !== "different_script" :
        input.vm2Rotation && phase === "before" ?
        typeof p.scriptEtagEqual !== "boolean" ||
          p.status !== (p.scriptEtagEqual ? "matching_script" : "different_script") :
        p.status !== (!vm2 && phase === "before" ? "different_script" : "matching_script") ||
          p.scriptEtagEqual !== (vm2 || phase !== "before"))) deny("DEPLOYMENT_CAS_MISMATCH");
  return true;
}
export function verifyHealth(health, phase) {
  const before = phase === "before";
  const prepared = phase === "prepared";
  if (!record(health) || health.service !== "mcp-edge-gateway" ||
      health.status !== "ok" || health.controlPlaneReady !== true ||
      health.executionPlaneReady !== true ||
      health.connectorReady !== true || health.contractCompatible !== true ||
      health.activeContractRevision !== CATALOG.previousRevision ||
      health.expectedContractRevision !== (before ? CATALOG.previousRevision : CATALOG.targetRevision) ||
      health.candidateContractRevision !== (prepared ? CATALOG.targetRevision : undefined) ||
      health.runtime?.catalogContractRevision !== CATALOG.previousRevision ||
      health.runtime?.toolCount !== CATALOG.previousToolCount ||
      (prepared && typeof health.candidateConnectorReady !== "boolean")) deny("HEALTH_CAS_MISMATCH");
  return true;
}
// Code-only releases preserve the active tool contract. Never prepare a new
// contract when merely changing the Worker implementation.
export function verifyCodeOnlyHealth(status) {
  if (!record(status) || status.service !== "mcp-edge-gateway" ||
      status.status !== "ok" || status.controlPlaneReady !== true ||
      status.executionPlaneReady !== true || status.connectorReady !== true ||
      status.contractCompatible !== true ||
      status.activeContractRevision !== CATALOG.targetRevision ||
      status.expectedContractRevision !== CATALOG.targetRevision ||
      status.candidateContractRevision !== undefined ||
      status.runtime?.catalogContractRevision !== CATALOG.targetRevision ||
      status.runtime?.toolCount !== CATALOG.targetToolCount) {
    deny("CODE_ONLY_HEALTH_CAS_MISMATCH");
  }
  return true;
}

export function verifyDeploymentReceipt(data, input) {
  const result = data?.result;
  if (data?.success !== true || !record(result) ||
      !UUID.test(result.id ?? "") || result.id === input.deployment ||
      result.strategy !== "percentage" || !Array.isArray(result.versions) ||
      result.versions.length !== 1 ||
      result.versions[0]?.version_id !== input.targetVersion ||
      result.versions[0]?.percentage !== 100) deny("DEPLOYMENT_RECEIPT_INVALID");
  return result.id;
}
export function verifyPrepareReceipt(data) {
  if (!record(data) || !["prepared", "already-prepared"].includes(data.status) ||
      data.activeContractRevision !== CATALOG.previousRevision ||
      data.candidateContractRevision !== CATALOG.targetRevision ||
      typeof data.candidateConnectorReady !== "boolean") deny("PREPARE_RECEIPT_INVALID");
  return true;
}
async function json(response, maxBytes = MAX_JSON) {
  if (Number(response.headers?.get("content-length") ?? 0) > maxBytes) deny("RESPONSE_TOO_LARGE");
  let raw;
  try { raw = await response.text(); } catch { deny("RESPONSE_UNREADABLE"); }
  if (raw.length > maxBytes) deny("RESPONSE_TOO_LARGE");
  try { return JSON.parse(raw); } catch { deny("RESPONSE_INVALID"); }
}
async function health(fetchImpl) {
  let response;
  try {
    response = await fetchImpl(CATALOG.origin + "/health", {
      method: "GET", headers: { accept: "application/json" }, redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
  } catch { deny("HEALTH_UNAVAILABLE"); }
  if (response.status !== 200) deny("HEALTH_HTTP_INVALID");
  return json(response, 16384);
}
const provenance = (input, compare) =>
  compare({ accountId: input.accountId, token: input.token, referenceVersionId: input.targetVersion,
    ...(!input.vm2Lane || input.vm2Lane === "none" ? {} : { vm2Lane: input.vm2Lane, vm2Rotation: input.vm2Rotation === true,vm2Automation:input.vm2Automation??null }),
    ...(CATALOG.plannedPlainVarAddition === undefined ? {} : { plannedPlainVarAddition: CATALOG.plannedPlainVarAddition }),
    ...(CATALOG.plannedRequestSignalOptIn === undefined ? {} : { plannedRequestSignalOptIn: CATALOG.plannedRequestSignalOptIn }) });
const sleepDefault = ms => new Promise(resolve => setTimeout(resolve, ms));

/** "deployed" when an earlier activation of the same code already deployed it and only its
 * preparation failed: the pinned deployment then runs a script identical to the staged one. */
export async function preflight(input, {compare = compareWorkerVersions, fetchImpl = fetch, codeOnly = false} = {}) {
  const first = await provenance(input, compare);
  const vm2 = input.vm2Lane === "native" || input.vm2Lane === "launch" || input.vm2Lane === "preserve" || isRecoveryLane(input.vm2Lane);
  // Metadata-only VM2 transitions intentionally retain the same deployed JS.
  // "matching_script" alone can never mean the requested metadata is live.
  if (first?.status === "matching_script" && (!vm2 || first.activeVersionId === input.targetVersion)) {
    verifyProvenance(first, input, "after", input.deployment);
    (codeOnly ? verifyCodeOnlyHealth : (value) => verifyHealth(value, "deployed"))(await health(fetchImpl));
    verifyProvenance(await provenance(input, compare), input, "after", input.deployment);
    return "deployed";
  }
  verifyProvenance(first, input, "before");
  (codeOnly ? verifyCodeOnlyHealth : (value) => verifyHealth(value, "before"))(await health(fetchImpl));
  verifyProvenance(await provenance(input, compare), input, "before");
  return "fresh";
}

async function verifyStagedVersion(input, readStageInventory, fetchImpl) {
  let observed;
  try {
    observed = await readStageInventory({
      accountId: input.accountId, token: input.token,
      operationId: input.stageOperationId, expectedVersionId: input.targetVersion,
      requiredActiveVersionId: input.activeVersion,
      ...(input.vm2Lane && input.vm2Lane !== "none" ? { verifyInheritance: true } : {}),
    }, {fetchImpl});
  } catch { deny("STAGE_INVENTORY_UNVERIFIED"); }
  if (observed?.count !== 1 || observed.versionId !== input.targetVersion) deny("STAGE_INVENTORY_UNVERIFIED");
}

export async function deployOnce(input, {
  compare = compareWorkerVersions, fetchImpl = fetch, sleep = sleepDefault, codeOnly = false,
  readStageInventory = readCloudflareOperationVersions, onWriteAcknowledged = () => {}, verifyRotation,
} = {}) {
  if (!UUID.test(input.stageOperationId ?? "") || input.stageOperationId === input.operationId) {
    deny("STAGE_OPERATION_INVALID");
  }
  const phase = await preflight(input, {compare, fetchImpl, codeOnly});
  await verifyStagedVersion(input, readStageInventory, fetchImpl);
  if ((input.vm2Rotation||input.vm2Lane==="recovery-placement") && phase !== "deployed") {
    if (typeof verifyRotation !== "function") deny("VM2_ROTATION_WITNESS_UNVERIFIED");
    try { await verifyRotation(); } catch { deny("VM2_ROTATION_WITNESS_UNVERIFIED"); }
  }
  // The bounded inventory/authority read takes time; check the active CAS again before a write.
  verifyProvenance(await provenance(input, compare), input,
    phase === "deployed" ? "after" : "before", phase === "deployed" ? input.deployment : undefined);
  if (phase === "deployed") {
    console.error("EDGE_CATALOG_ALREADY_DEPLOYED id=" + input.deployment);
    return input.deployment;
  }
  return submitOnce(input, {compare, fetchImpl, sleep, codeOnly, onWriteAcknowledged});
}

async function submitOnce(input, {compare, fetchImpl, sleep, codeOnly, onWriteAcknowledged}) {
  let response;
  try {
    response = await fetchImpl(API + input.accountId + "/workers/scripts/" + CATALOG.worker + "/deployments", {
      method: "POST", headers: {
        authorization: "Bearer " + input.token, "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        strategy: "percentage",
        versions: [{ percentage: 100, version_id: input.targetVersion }],
        annotations: {
          "workers/message": "MCP Edge catalog " + CATALOG.targetToolCount + " stage " + input.stageRunId +
            " operation " + input.operationId + " run " + input.runId,
        },
      }),
      redirect: "error", signal: AbortSignal.timeout(20000),
    });
  } catch { return reconcileDeployment(input, "TRANSPORT", compare, fetchImpl, sleep, codeOnly); }
  // Any non-success status can still follow an applied remote mutation. Never POST again;
  // reconcile read-only against Cloudflare and the Edge instead.
  if (![200,201].includes(response.status)) {
    const status = Number.isInteger(response.status) &&
      response.status >= 100 && response.status <= 599 ? response.status : 0;
    return reconcileDeployment(input, "HTTP_" + status, compare, fetchImpl, sleep, codeOnly);
  }
  let receipt;
  try { receipt = verifyDeploymentReceipt(await json(response), input); }
  catch { return reconcileDeployment(input, "RECEIPT", compare, fetchImpl, sleep, codeOnly); }
  if (!await observeDeployment(input, receipt, compare, fetchImpl, sleep, codeOnly)) {
    deny("DEPLOYMENT_OUTCOME_UNKNOWN_VERIFY");
  }
  onWriteAcknowledged(receipt);
  return receipt;
}

async function observeDeployment(input, receipt, compare, fetchImpl, sleep, codeOnly) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      verifyProvenance(await provenance(input, compare), input, "after", receipt);
      (codeOnly ? verifyCodeOnlyHealth : (value) => verifyHealth(value, "deployed"))(await health(fetchImpl));
      return true;
    } catch {
      if (attempt < 4) await sleep(1500);
    }
  }
  return false;
}

/** The POST outcome is unknown (transport error, non-2xx or unreadable receipt).
 * Read Cloudflare only: accept the new deployment when it is active at 100% on the
 * staged version and differs from the CAS-pinned previous deployment. */
async function reconcileDeployment(input, cause, compare, fetchImpl, sleep, codeOnly) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const observed = await provenance(input, compare);
      const id = observed?.activeDeploymentId;
      if (UUID.test(id ?? "") && id !== input.deployment) {
        if (await observeDeployment(input, id, compare, fetchImpl, sleep, codeOnly)) {
          console.error("EDGE_CATALOG_DEPLOYMENT_RECONCILED cause=" + cause + " id=" + id);
          return id;
        }
        break;
      }
    } catch { /* Cloudflare read failed; try again read-only. */ }
    if (attempt < 4) await sleep(1500);
  }
  deny("DEPLOYMENT_OUTCOME_UNKNOWN_" + cause);
}

/** The Edge's refusal code, read only from a bounded, non-200 JSON body. */
async function refusalCode(response) {
  try {
    const raw = await response.text();
    if (raw.length > 8192) return "";
    const code = JSON.parse(raw)?.error;
    return typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(code) ? code : "";
  } catch { return ""; }
}

// Right after a deployment the session Durable Object can still run the
// previous build for a while; it then refuses with build_contract_mismatch and
// applies nothing. Only that refusal is retried.
const BUILD_MISMATCH_ATTEMPTS = 20;
const BUILD_MISMATCH_DELAY_MS = 30000;

export async function prepareOnce(input, {compare = compareWorkerVersions, fetchImpl = fetch, sleep = sleepDefault, codeOnly = false} = {}) {
  const metadataOnly = input.vm2Lane === "native" || input.vm2Lane === "launch" || input.vm2Lane === "preserve" || isRecoveryLane(input.vm2Lane);
  if (!UUID.test(input.newDeployment ?? "") ||
      !metadataOnly && (typeof input.prepareToken !== "string" || input.prepareToken.length < 43 ||
      input.prepareToken === input.token)) deny("PREPARE_INPUT_INVALID");
  if (metadataOnly && !codeOnly) deny("VM2_PREPARE_MUTATION_FORBIDDEN");
  verifyProvenance(await provenance(input, compare), input, "after", input.newDeployment);
  (codeOnly ? verifyCodeOnlyHealth : (value) => verifyHealth(value, "deployed"))(await health(fetchImpl));
  verifyProvenance(await provenance(input, compare), input, "after", input.newDeployment);
  if (codeOnly) return true; // No DO mutation when catalog revision is unchanged.
  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await fetchImpl(CATALOG.origin + "/_internal/contract-rollout/prepare", {
        method: "POST", headers: {
          authorization: "Bearer " + input.prepareToken,
          "content-type": "application/json", accept: "application/json",
        },
        body: JSON.stringify({
          expectedActiveContractRevision: CATALOG.previousRevision,
          expectedCandidateContractRevision: CATALOG.targetRevision,
        }),
        redirect: "error", signal: AbortSignal.timeout(20000),
      });
    } catch { deny("PREPARE_OUTCOME_UNKNOWN"); }
    if (response.status !== 200) {
      const status = Number.isInteger(response.status) &&
        response.status >= 100 && response.status <= 599 ? response.status : 0;
      const code = status === 401 ? "" : await refusalCode(response);
      if (status === 409 && code === "build_contract_mismatch" && attempt < BUILD_MISMATCH_ATTEMPTS) {
        console.error("EDGE_CATALOG_PREPARE_WAITING_FOR_NEW_BUILD attempt=" + attempt);
        await sleep(BUILD_MISMATCH_DELAY_MS);
        continue;
      }
      deny("PREPARE_OUTCOME_UNKNOWN_HTTP_" + status + (code ? "_" + code : ""));
    }
    try { verifyPrepareReceipt(await json(response, 8192)); }
    catch { deny("PREPARE_OUTCOME_UNKNOWN_RECEIPT"); }
    break;
  }
  verifyHealth(await health(fetchImpl), "prepared");
  return true;
}
// Both directions use the same protected workflow, single POST and read-only
// reconciliation. The stage and inheritance proof always point FORWARD.
export async function runPilot(input, mode, env, {
  compare = compareWorkerVersions, fetchImpl = fetch, sleep = sleepDefault,
  readStageInventory = readCloudflareOperationVersions, verifyIdentity = verifyVm2AutomationJob,
} = {}) {
  const action = pilotAction(input, env);
  if (!action || !["preflight", "deploy", "prepare"].includes(mode) ||
      CATALOG.mode !== "code-only" || CATALOG.targetRevision !== PILOT.revision ||
      CATALOG.previousRevision !== PILOT.revision || CATALOG.targetToolCount !== 151)
    deny("PILOT_INPUT_INVALID");
  if (await verifyIdentity(env, "activate", { fetchImpl }) !== true) deny("PILOT_IDENTITY_INVALID");
  const from = action === "return" ? env.EDGE_PILOT_DEPLOYMENT_ID : null;
  const effective = from ? { ...input, deployment: from, activeVersion: input.targetVersion, targetVersion: PILOT.activeVersion } : input;
  const checkHistory = receipt => checkPilotHistory(input, from, receipt, fetchImpl);
  const verify = async (pins, phase, receipt) => {
    const proof = await provenance(pins, compare);
    verifyProvenance(proof, pins, phase, receipt);
    if (proof.activeVersionSource !== "wrangler" || proof.vm2RecoveryPreserveState !== "placement" ||
        proof.vm2SourceBindings !== "ready") deny("PILOT_BINDINGS_UNVERIFIED");
  };
  if (mode === "prepare") {
    await checkHistory(effective.newDeployment);
    await prepareOnce(effective, { compare, fetchImpl, sleep, codeOnly: true });
    await verify(effective, "after", effective.newDeployment);
    await checkHistory(effective.newDeployment);
    return true;
  }
  await checkHistory(null);
  await verify(effective, "before");
  // Validate the immutable origin as a reference in its own right before
  // routing traffic. An unhealthy candidate must not prevent a proven return.
  if (!from) {
    await verify({ ...input, targetVersion: input.activeVersion }, "after", input.deployment);
    verifyCodeOnlyHealth(await health(fetchImpl));
  }
  await verifyStagedVersion(input, readStageInventory, fetchImpl);
  await checkHistory(null);
  await verify(effective, "before");
  if (mode === "preflight") return true;
  try {
    const receipt = await submitOnce(effective, { compare, fetchImpl, sleep, codeOnly: true, onWriteAcknowledged: () => {} });
    // Matching traffic alone cannot attribute a lost response to this run.
    await checkHistory(receipt);
    await verify(effective, "after", receipt);
    return receipt;
  } catch {
    deny("PILOT_DEPLOYMENT_OUTCOME_UNKNOWN_DO_NOT_REPEAT");
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length !== 3) deny("MODE_INVALID");
    const mode = process.argv[2];
    const manifest = readFileSync(new URL("../../services/mcp-edge-gateway/src/generated/mcp-tool-manifest.ts", import.meta.url), "utf8");
    requireExactSource(manifest);
    const input = parseInput(process.env, mode);
    const pilot = pilotAction(input, process.env);
    if (pilot) {
      if (mode === "deploy" && !process.env.GITHUB_OUTPUT) deny("GITHUB_OUTPUT_MISSING");
      const result = await runPilot(input, mode, process.env);
      if (mode === "deploy") {
        appendFileSync(process.env.GITHUB_OUTPUT, "deployment_id=" + result + "\n");
        console.log("EDGE_PILOT_DEPLOYMENT_VERIFIED direction=" + pilot + " id=" + result);
      } else {
        console.log("EDGE_PILOT_VERIFIED direction=" + pilot + " check=" + mode);
      }
    } else if (mode === "preflight") {
      await preflight(input, { codeOnly: CATALOG.mode === "code-only" || input.vm2Lane !== "none" });
      console.log("EDGE_CATALOG_PREFLIGHT_VERIFIED");
    } else if (mode === "deploy") {
      const receipt = await deployOnce(input, {codeOnly: CATALOG.mode === "code-only" || input.vm2Lane !== "none", onWriteAcknowledged: id => console.log("EDGE_CATALOG_DEPLOYMENT_WRITE_ACK id=" + id),
        verifyRotation: async () => {
          try { if(input.vm2Lane==="recovery-placement")await assertActivationRecoveryPlacementMetadata({...process.env,EXPECTED_CONTRACT_REVISION:CATALOG.targetRevision});
            else await assertActivationNativeRotationWitness(process.env); }
          finally {
            delete process.env.MCP_VM2_RECOVERY_METADATA_PLAN;
            delete process.env.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY;
            delete process.env.MCP_VM2_HOST_LAUNCH_POLICY;
            delete process.env.GH_TOKEN;
            delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
            delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
          }
        }});
      if (!process.env.GITHUB_OUTPUT) deny("GITHUB_OUTPUT_MISSING");
      appendFileSync(process.env.GITHUB_OUTPUT, "deployment_id=" + receipt + "\n");
      console.log("EDGE_CATALOG_DEPLOYMENT_VERIFIED id=" + receipt);
    } else {
      await prepareOnce(input, { codeOnly: CATALOG.mode === "code-only" || input.vm2Lane !== "none" });
      console.log((CATALOG.mode === "code-only" || input.vm2Lane !== "none" ? "EDGE_CODE_ONLY_CONTRACT_PRESERVED" : "EDGE_CATALOG_CANDIDATE_PREPARED") + " operation=" + input.operationId);
    }
  } catch (error) {
    console.error(error instanceof CatalogActivationRefused ? error.message : "EDGE_CATALOG_UNAVAILABLE");
    process.exitCode = 1;
  }
}
