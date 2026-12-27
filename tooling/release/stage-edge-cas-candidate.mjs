import { checkPilotStage } from "./edge-owner-pilot.mjs";
import {readVm2AutomationBindings,vm2AutomationCommitment} from "./edge-vm2-launch-rollout.mjs";
import { readFile, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareWorkerVersions, readActiveDeployment, matchesRequestSignalRuntime,
} from "./compare-cloudflare-worker-versions.mjs";
import { inspectPublisherReadOnly } from "./inspect-cloudflare-publisher-policy.mjs";
import { validateActiveProvenance, readUploadedVersionId, verifyUploadedVersion } from "./stage-edge-beta84-bridge-guard.mjs";
import { classifyUploadLogFile } from "./diagnose-edge-beta84-stage-upload.mjs";
import { CATALOG } from "./activate-edge-catalog.mjs";
import { guardedVm2LaunchConfig, readVm2LaunchStageSecrets, readVm2NativeStageSecrets,
  readVm2NativeRotationStageSecrets, vm2NativeRotation, vm2RolloutLane,isRecoveryLane, VM2_LAUNCH_STAGE_CONFIG } from "./edge-vm2-launch-rollout.mjs";
import { operationTag, readCloudflareOperationVersions } from "./edge-stage-operation-versions.mjs";
import { readStageNativeRotationWitness,readStageRecoveryPlacementMetadata,witnessCommitment } from "./vm2-native-rotation-witness.mjs";
import { expectedVm2BindingDelta } from "./edge-vm2-recovery-metadata.mjs";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const HEX32 = /^[a-f0-9]{32}$/u;
const REVISION = /^[a-f0-9]{64}$/u;
const WORKER = "mcp-access-stack";
const LOG = "edge-cas-candidate-upload.log";
const BASELINE = "edge-cas-candidate-stage-baseline.json";
const WRANGLER_CONFIG = "services/mcp-edge-gateway/wrangler.jsonc";
const SECRET_FILE = "edge-cas-candidate-secrets.json";
const ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));

function deny(code) { throw new Error("EDGE_CAS_STAGE_" + code); }
export function verifyLocalCandidate(config, source, expectedRevision, catalog = CATALOG) {
  if (!REVISION.test(expectedRevision) ||
      config?.name !== WORKER || config?.main !== "src/index.ts" ||
      config?.workers_dev !== true || config?.alias !== undefined ||
      config?.routes !== undefined || config?.route !== undefined ||
      config?.durable_objects?.bindings?.length !== 1 ||
      config.durable_objects.bindings[0]?.name !== "MCP_SESSION" ||
      config.durable_objects.bindings[0]?.class_name !== "McpSession" ||
      config?.migrations?.length !== 1 ||
      config.migrations[0]?.tag !== "v1" ||
      JSON.stringify(config.migrations[0]?.new_sqlite_classes) !== '["McpSession"]' ||
      JSON.stringify(config?.secrets?.required) !== '["MCP_CONTRACT_PREPARE_TOKEN"]' ||
      (catalog.plannedPlainVarAddition !== undefined &&
       config?.vars?.[catalog.plannedPlainVarAddition.name] !== catalog.plannedPlainVarAddition.value) ||
      (catalog.plannedRequestSignalOptIn !== undefined &&
       !matchesRequestSignalRuntime(config, catalog.plannedRequestSignalOptIn, true))) {
    deny("CONFIG_DRIFT");
  }
  const match = /"contractRevision":\s*"([a-f0-9]{64})"/u.exec(source);
  // Only the catalog named in edge-catalog-rollout.json can be staged.
  const count = /"toolCount":\s*(\d+)\b/u.exec(source);
  if (!match || match[1] !== expectedRevision || expectedRevision !== catalog.targetRevision ||
      Number(count?.[1]) !== catalog.targetToolCount) deny("BUILD_CONTRACT_MISMATCH");
  return expectedRevision;
}
export function requirePublisherPrerequisites(report, expectedDeployment, expectedVersion, options = {}) {
  const requiredPresence = report?.remoteRequiredSecretsPresence;
  const secretAcceptable = requiredPresence === "present" ||
    (options.bundledSecret === true && requiredPresence === "not_observed");
  if (report?.worker !== WORKER ||
      report?.activeDeploymentId !== expectedDeployment ||
      report?.activeVersionId !== expectedVersion ||
      report?.tokenStatus !== "active" ||
      report?.remoteSettingsReadability !== "readable" ||
      report?.remotePlainVarsParity !== (options.plannedPlainVarAddition === true ? "planned_addition_absent" : "matching") ||
      report?.serviceMigrationTagParity !== "matching" ||
      !secretAcceptable ||
      report?.remoteSecretNameCollision !== "not_observed") {
    deny("PUBLISHER_PRECONDITION_UNVERIFIED");
  }
  // GET-only token introspection cannot prove effective WRITE access.
  return true;
}
export async function writeStageSecretFile(rawSecret, runnerTemp, { lane = "none", rotation = false, env = process.env, readRotationWitness,readRecoveryMetadata } = {}) {
  // The GH environment secret is injected only into the upload step; no output
  // includes the secret, and this path is outside the checkout/artifacts.
  if (lane === "none" && (typeof rawSecret !== "string" ||
      !/^[A-Za-z0-9+/_=-]{43,256}$/u.test(rawSecret)) ||
      rotation && lane !== "native" || !["none", "native", "launch","recovery-placement"].includes(lane) ||
      typeof runnerTemp !== "string" || !path.isAbsolute(runnerTemp)) {
    deny("SECRET_INVALID");
  }
  let recovery;
  if(lane==="recovery-placement"){
    if(rotation||typeof readRecoveryMetadata!=="function")deny("RECOVERY_WITNESS_UNVERIFIED");
    recovery=await readRecoveryMetadata();
    const allowed=["MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY","MCP_VM2_HOST_LAUNCH_POLICY","MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY"];
    if(!recovery?.secretValues||Object.keys(recovery.secretValues).length!==allowed.length||!allowed.every(k=>typeof recovery.secretValues[k]==="string"&&recovery.secretValues[k].length>0&&recovery.secretValues[k].length<=8192))deny("RECOVERY_WITNESS_UNVERIFIED");
  }
  const extra = recovery?recovery.secretValues:rotation ? await readVm2NativeRotationStageSecrets(env, { readRotationWitness }) :
    lane === "launch" ? await readVm2LaunchStageSecrets(env) :
    lane === "native" ? await readVm2NativeStageSecrets(env) : {};
  const filepath = path.join(runnerTemp, SECRET_FILE);
  await writeFile(filepath, JSON.stringify({
    ...(lane === "none" ? { MCP_CONTRACT_PREPARE_TOKEN: rawSecret } : {}),
    ...extra,
  }), { flag: "wx", mode: 0o600 });
  return filepath;
}

export function verifyVersionSecretBinding(payload) {
  // Cloudflare Workers Version details can expose bindings as an object keyed
  // by name OR an array of descriptors. Never inspect or return secret values.
  const bindings = payload?.result?.resources?.bindings;
  const required = "MCP_CONTRACT_PREPARE_TOKEN";
  if (Array.isArray(bindings)) {
    if (!bindings.every(item => item && typeof item === "object" &&
        !Array.isArray(item) && typeof item.name === "string" &&
        typeof item.type === "string")) {
      deny("VERSION_SECRET_UNVERIFIED");
    }
    const matches = bindings.filter(item => item.name === required);
    if (matches.length !== 1 || matches[0].type !== "secret_text") {
      deny("VERSION_SECRET_UNVERIFIED");
    }
    return true;
  }
  if (!bindings || typeof bindings !== "object" ||
      !Object.hasOwn(bindings, required) ||
      bindings[required]?.type !== "secret_text") {
    deny("VERSION_SECRET_UNVERIFIED");
  }
  return true;
}

export function verifyNoTrafficChange(before, after) {
  if (before?.deploymentId !== after?.deploymentId ||
      before?.activeVersionId !== after?.activeVersionId) deny("ACTIVE_CAS_CHANGED");
  if (before?.recoveryPreserveState !== after?.recoveryPreserveState) deny("VM2_BASELINE_UNVERIFIED");
  return true;
}
/** The Cloudflare CAS pins and contract revision for this run. Explicit pins
 * are kept as given (later steps verify them against Cloudflare); when both are
 * omitted they are read from the active 100% deployment, and the revision
 * defaults to the catalog rollout target. */
export async function resolvePins(env, { read = readActiveDeployment, catalog = CATALOG } = {}) {
  const deployment = env.INPUT_ACTIVE_DEPLOYMENT_ID ?? "";
  const version = env.INPUT_ACTIVE_VERSION_ID ?? "";
  const revision = env.INPUT_CONTRACT_REVISION || catalog.targetRevision;
  if (!REVISION.test(revision) || revision !== catalog.targetRevision) deny("PIN_REVISION_INVALID");
  if (vm2RolloutLane(env) !== "none" && (!UUID.test(deployment) || !UUID.test(version))) deny("VM2_EXPLICIT_PINS_REQUIRED");
  if (deployment !== "" || version !== "") {
    if (!UUID.test(deployment) || !UUID.test(version)) deny("PIN_INPUT_INVALID");
    return { deploymentId: deployment, versionId: version, revision, source: "input" };
  }
  if (!HEX32.test(env.CLOUDFLARE_ACCOUNT_ID ?? "") ||
      typeof env.CLOUDFLARE_API_TOKEN !== "string" || env.CLOUDFLARE_API_TOKEN.length < 12) {
    deny("READ_CREDENTIAL_UNAVAILABLE");
  }
  let active;
  try {
    active = await read({ accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN });
  } catch { deny("PIN_READ_FAILED"); }
  if (!UUID.test(active?.deploymentId ?? "") || !UUID.test(active?.versionId ?? "")) deny("PIN_READ_FAILED");
  return { deploymentId: active.deploymentId, versionId: active.versionId, revision, source: "cloudflare" };
}

export function parseInput(mode, env) {
  if (!["preflight", "before", "preserve-upload-check", "after", "diagnose", "secret-file"].includes(mode)) deny("MODE_INVALID");
  if (!HEX32.test(env.CLOUDFLARE_ACCOUNT_ID ?? "") ||
      !UUID.test(env.EXPECTED_ACTIVE_DEPLOYMENT_ID ?? "") ||
      !UUID.test(env.EXPECTED_ACTIVE_VERSION_ID ?? "") ||
      !REVISION.test(env.EXPECTED_CONTRACT_REVISION ?? "") ||
      typeof env.RUNNER_TEMP !== "string" || !path.isAbsolute(env.RUNNER_TEMP)) deny("INPUT_INVALID");
  if (mode !== "preflight" && mode !== "diagnose" &&
      (typeof env.CLOUDFLARE_API_TOKEN !== "string" || env.CLOUDFLARE_API_TOKEN.length < 12)) {
    deny("READ_CREDENTIAL_UNAVAILABLE");
  }
  return {
    accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN,
    expectedDeployment: env.EXPECTED_ACTIVE_DEPLOYMENT_ID,
    expectedVersion: env.EXPECTED_ACTIVE_VERSION_ID,
    expectedRevision: env.EXPECTED_CONTRACT_REVISION,
    temp: env.RUNNER_TEMP, vm2Lane: vm2RolloutLane(env), vm2Rotation: vm2NativeRotation(env),
    vm2Automation:readVm2AutomationBindings(env),
  };
}
async function validateLocal(expectedRevision) {
  const config = JSON.parse(await readFile(path.join(ROOT, WRANGLER_CONFIG), "utf8"));
  const manifest = await readFile(path.join(ROOT, "services/mcp-edge-gateway/src/generated/mcp-tool-manifest.ts"), "utf8");
  verifyLocalCandidate(config, manifest, expectedRevision);
  return config;
}
async function activeSnapshot(input) {
  const runtimePlan = CATALOG.plannedRequestSignalOptIn;
  const comparison = await compareWorkerVersions({
    accountId: input.accountId, token: input.token,
    referenceVersionId: input.expectedVersion,
    ...(input.vm2Lane === "none" ? {} : { vm2Lane: input.vm2Lane, vm2Rotation: input.vm2Rotation,vm2Automation:input.vm2Automation }),
    ...(runtimePlan === undefined ? {} : { plannedRequestSignalOptIn: runtimePlan }),
  });
  const baseline = validateActiveProvenance(comparison, input.expectedDeployment, input.expectedVersion);
  if (input.vm2Lane !== "none") {
    if (comparison.vm2SourceBindings !== "ready" || comparison.runtimeMetadataParity !== "matching" ||
        runtimePlan !== undefined && comparison.plannedRequestSignalOptIn?.activeTarget !== true) deny("VM2_BASELINE_UNVERIFIED");
  } else if (runtimePlan !== undefined &&
      (comparison.plannedRequestSignalOptIn?.activePrevious !== true ||
       comparison.plannedRequestSignalOptIn?.activeTarget !== false ||
       comparison.runtimeMetadataParity !== "matching")) deny("ACTIVE_RUNTIME_UNVERIFIED");
  if(input.vm2Lane==="recovery-observe"){
    if(!["absent","configured"].includes(comparison.vm2RecoveryAutomationBaseline))deny("VM2_BASELINE_UNVERIFIED");
    return {...baseline,recoveryAutomationBaseline:comparison.vm2RecoveryAutomationBaseline};
  }
  if(["recovery-preserve","recovery-placement","recovery-terminal"].includes(input.vm2Lane)){
    const recoveryPreserveState=comparison.vm2RecoveryPreserveState;
    if(!["observe","placement"].includes(recoveryPreserveState))deny("VM2_BASELINE_UNVERIFIED");
    return {...baseline,recoveryPreserveState};
  }
  return baseline;
}
// Select the expected active publisher vars, never the target vars, from the
// exact prior immutable version whose automation state was verified above.
export function stagePublisherConfig(config,input,baseline,sourcePath=path.join(ROOT,WRANGLER_CONFIG)){
  if(input.vm2Lane==="recovery-preserve"){
    if(!["observe","placement"].includes(baseline?.recoveryPreserveState))deny("VM2_BASELINE_UNVERIFIED");
    return guardedVm2LaunchConfig(config,sourcePath,input.vm2Lane,false,input.vm2Automation,baseline.recoveryPreserveState);
  }
  if(input.vm2Lane==="recovery-observe"){
    if(!["absent","configured"].includes(baseline?.recoveryAutomationBaseline)||input.vm2Automation==null)deny("VM2_BASELINE_UNVERIFIED");
    return guardedVm2LaunchConfig(config,sourcePath,"preserve",false,
      baseline.recoveryAutomationBaseline==="absent"?null:input.vm2Automation);
  }
  return input.vm2Lane==="preserve"||isRecoveryLane(input.vm2Lane)
    ?guardedVm2LaunchConfig(config,sourcePath,isRecoveryLane(input.vm2Lane)?"recovery-terminal":input.vm2Lane,false,input.vm2Automation):config;
}
// Stable, response-body-free diagnoses for a read-only Cloudflare lookup.
export function classifyVersionLookupStatus(status) {
  if (status === 200) return null;
  if (status === 401) return "VERSION_LOOKUP_AUTH_REQUIRED";
  if (status === 403) return "VERSION_LOOKUP_FORBIDDEN";
  if (status === 404) return "VERSION_LOOKUP_NOT_FOUND";
  if (status === 408) return "VERSION_LOOKUP_TIMEOUT";
  if (status === 429) return "VERSION_LOOKUP_RATE_LIMITED";
  if (status >= 500 && status <= 599) return "VERSION_LOOKUP_UNAVAILABLE";
  return "VERSION_LOOKUP_FAILED";
}
// Cloudflare may expose an uploaded immutable version after the Wrangler command
// succeeds. Retry only GETs: never rerun the upload or relax provenance checks.
const VERSION_READ_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
export async function immutableVersion(input, id, {
  fetchImpl = fetch,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  runtimePlan,
} = {}) {
  const url = "https://api.cloudflare.com/client/v4/accounts/" + input.accountId +
    "/workers/scripts/" + WORKER + "/versions/" + id;
  for (let attempt = 0; attempt <= VERSION_READ_DELAYS_MS.length; attempt++) {
    let response;
    let networkError = false;
    try {
      response = await fetchImpl(url, {
        method: "GET", headers: {
          authorization: "Bearer " + input.token, accept: "application/json",
        }, redirect: "error", signal: AbortSignal.timeout(10000),
      });
    } catch {
      networkError = true;
    }
    const status = networkError ? "network" : response.status;
    const reason = networkError
      ? "VERSION_LOOKUP_NETWORK_UNAVAILABLE"
      : classifyVersionLookupStatus(status);
    if (reason === null) {
      const raw = await response.text();
      if (raw.length > 262144) deny("VERSION_RESPONSE_TOO_LARGE");
      let payload;
      try { payload = JSON.parse(raw); } catch { deny("VERSION_RESPONSE_INVALID"); }
      verifyUploadedVersion(payload, id);
      verifyVersionSecretBinding(payload);
      if (runtimePlan !== undefined &&
          !matchesRequestSignalRuntime(payload.result.resources.script_runtime, runtimePlan, true)) {
        deny("VERSION_RUNTIME_UNVERIFIED");
      }
      return id;
    }
    const transient = networkError || status === 404 || status === 408 || status === 429 ||
      (status >= 500 && status <= 599);
    if (!transient || attempt === VERSION_READ_DELAYS_MS.length) deny(reason);
    // Print only an allowlisted status/attempt. Never print tokens or response bodies.
    console.log("EDGE_CAS_STAGE_VERSION_LOOKUP_RETRY status=" + status +
      " attempt=" + (attempt + 1) + "/" + VERSION_READ_DELAYS_MS.length);
    await sleep(VERSION_READ_DELAYS_MS[attempt]);
  }
}
async function main() {
  const mode = process.argv[2];
  if (process.argv.length !== 3) deny("MODE_INVALID");
  if (mode === "pins") {
    const pins = await resolvePins(process.env);
    if (!process.env.GITHUB_OUTPUT) deny("OUTPUT_UNAVAILABLE");
    await appendFile(process.env.GITHUB_OUTPUT, "deployment_id=" + pins.deploymentId +
      "\nversion_id=" + pins.versionId + "\nrevision=" + pins.revision + "\n", "utf8");
    console.log("EDGE_CAS_STAGE_PINNED_ACTIVE deployment_id=" + pins.deploymentId +
      " version_id=" + pins.versionId + " source=" + pins.source);
    return;
  }
  const input = parseInput(mode, process.env);
  if (mode === "diagnose") {
    const reason = await classifyUploadLogFile(path.join(input.temp, LOG));
    console.log("EDGE_CAS_STAGE_UPLOAD_DIAGNOSTIC " + reason + "; outcome_unknown; DO_NOT_RETRY");
    return;
  }
  const config = await validateLocal(input.expectedRevision);
  const vm2 = input.vm2Lane !== "none";
  const addition = vm2 ? undefined : CATALOG.plannedPlainVarAddition;
  if (mode === "secret-file") {
    if (["preserve","recovery-observe","recovery-terminal","recovery-preserve"].includes(input.vm2Lane)) deny("PRESERVE_SECRET_FILE_FORBIDDEN");
    let verified,recovery;
    await writeStageSecretFile(process.env.MCP_CONTRACT_PREPARE_TOKEN, input.temp, { lane: input.vm2Lane,
      rotation: input.vm2Rotation, readRotationWitness: async locator => {
        verified = await readStageNativeRotationWitness(process.env, locator);
        return verified;
      },readRecoveryMetadata:async()=>{
        recovery=await readStageRecoveryPlacementMetadata(process.env);return recovery;
      } });
    if(input.vm2Lane==="recovery-placement"){
      if(!recovery||!REVISION.test(recovery.witnessSha256??""))deny("RECOVERY_WITNESS_UNVERIFIED");
      console.log("EDGE_CAS_STAGE_VM2_RECOVERY_WITNESS_VERIFIED operation_id="+process.env.EDGE_CAS_STAGE_OPERATION_ID+
        " signer_run_id="+recovery.artifact.runId+" signed_artifact_id="+recovery.artifact.artifactId+" witness_sha256="+recovery.witnessSha256);
    }
    if (input.vm2Rotation) {
      if (!verified) deny("VM2_ROTATION_WITNESS_UNVERIFIED");
      console.log("EDGE_CAS_STAGE_VM2_ROTATION_WITNESS_VERIFIED operation_id=" + process.env.EDGE_CAS_STAGE_OPERATION_ID +
        " signer_run_id=" + verified.approvedArtifact.runId + " signed_artifact_id=" + verified.approvedArtifact.artifactId +
        " witness_sha256=" + witnessCommitment(verified));
    }
    console.log("EDGE_CAS_STAGE_PROTECTED_SECRET_FILE_READY");
    return;
  }
  const configPath=path.join(path.dirname(path.join(ROOT,WRANGLER_CONFIG)),VM2_LAUNCH_STAGE_CONFIG);
  if (mode === "preflight") {
    if (vm2 && input.vm2Lane!=="recovery-preserve") await writeFile(configPath,
      JSON.stringify(guardedVm2LaunchConfig(config,path.join(ROOT,WRANGLER_CONFIG),input.vm2Lane,input.vm2Rotation,input.vm2Automation)),
      { flag:"wx",mode:0o600 });
    console.log("EDGE_CAS_STAGE_LOCAL_CONTRACT_VERIFIED");
    return;
  }
  const operationId = process.env.EDGE_CAS_STAGE_OPERATION_ID;
  const tag = operationTag(operationId);
  if (mode === "before") {
    const first = await activeSnapshot(input);
    await checkPilotStage(input, first, operationId, process.env);
    const publisherConfig = stagePublisherConfig(config,input,first);
    const report = await inspectPublisherReadOnly({
      accountId: input.accountId, token: input.token,
      deploymentId: input.expectedDeployment, versionId: input.expectedVersion,
      vars: publisherConfig.vars, requiredSecrets: publisherConfig.secrets.required,
      ...(addition === undefined ? {} : { plannedPlainVarAddition: addition.name }),
    });
    // Only sanitized verification states; never print bindings or credentials.
    console.log("EDGE_CAS_STAGE_PUBLISHER_CHECKS " + JSON.stringify({
      tokenActive: report.tokenStatus === "active",
      settingsReadable: report.remoteSettingsReadability === "readable",
      plainVarsParity: report.remotePlainVarsParity,
      migrationTagParity: report.serviceMigrationTagParity,
      requiredSecretsPresence: report.remoteRequiredSecretsPresence,
      secretNameCollision: report.remoteSecretNameCollision,
    }));
    requirePublisherPrerequisites(report, input.expectedDeployment, input.expectedVersion,
      { bundledSecret: !vm2, plannedPlainVarAddition: addition !== undefined });
    await readCloudflareOperationVersions({ accountId: input.accountId, token: input.token, operationId,
      requiredActiveVersionId: input.expectedVersion, ...(vm2 ? { verifyInheritance: true } : {}) });
    const second = await activeSnapshot(input);
    verifyNoTrafficChange(first, second);
    if(input.vm2Lane==="recovery-preserve"){
      await writeFile(configPath,JSON.stringify(publisherConfig),{flag:"wx",mode:0o600});
    }
    await writeFile(path.join(input.temp, BASELINE), JSON.stringify({
      ...first, revision: input.expectedRevision, operationId, vm2Lane: input.vm2Lane, vm2Rotation: input.vm2Rotation,
      vm2AutomationSha256:vm2AutomationCommitment(input.vm2Automation),
    }), { flag: "wx", mode: 0o600 });
    console.log("EDGE_CAS_STAGE_SAFE_BASELINE_VERIFIED");
    return;
  }
  const baseline = JSON.parse(await readFile(path.join(input.temp, BASELINE), "utf8"));
  if (baseline.operationId !== operationId || baseline.revision !== input.expectedRevision ||
      baseline.deploymentId !== input.expectedDeployment ||
      baseline.activeVersionId !== input.expectedVersion || baseline.vm2Lane !== input.vm2Lane ||
      baseline.vm2Rotation !== input.vm2Rotation ||
      baseline.vm2AutomationSha256!==vm2AutomationCommitment(input.vm2Automation)) deny("BASELINE_MISMATCH");
  if(mode==="preserve-upload-check"){
    if(input.vm2Lane!=="recovery-preserve")deny("MODE_INVALID");
    const expectedConfig=stagePublisherConfig(config,input,baseline);
    if(await readFile(configPath,"utf8")!==JSON.stringify(expectedConfig))deny("CONFIG_DRIFT");
    await readCloudflareOperationVersions({accountId:input.accountId,token:input.token,operationId,
      requiredActiveVersionId:input.expectedVersion,verifyInheritance:true});
    verifyNoTrafficChange(baseline,await activeSnapshot(input));
    return;
  }
  const uploadLog = await readFile(path.join(input.temp, LOG), "utf8");
  const uploaded = readUploadedVersionId(uploadLog, input.expectedVersion);
  // An immutable version ID is not a secret; keep it in sanitized CI output so
  // a failed read-only verification can be reconciled without another upload.
  console.log("EDGE_CAS_STAGE_RECONCILE_VERSION_ID " + uploaded);
  await immutableVersion(input, uploaded, { runtimePlan: CATALOG.plannedRequestSignalOptIn });
  if (vm2) {
    const comparison = await compareWorkerVersions({ accountId: input.accountId, token: input.token,
      referenceVersionId: uploaded, vm2Lane: input.vm2Lane, vm2Rotation: input.vm2Rotation,vm2Automation:input.vm2Automation });
    verifyNoTrafficChange(baseline, { deploymentId: comparison.activeDeploymentId, activeVersionId: comparison.activeVersionId,
      recoveryPreserveState:comparison.vm2RecoveryPreserveState });
    if (comparison.vm2BindingDelta !== expectedVm2BindingDelta(input.vm2Lane,input.vm2Rotation,comparison.vm2RecoveryPreserveState) || comparison.runtimeMetadataParity !== "matching" ||
        (["preserve","recovery-preserve"].includes(input.vm2Lane) ? comparison.scriptEtagEqual !== false || comparison.status !== "different_script" :
          input.vm2Rotation ? typeof comparison.scriptEtagEqual !== "boolean" ||
          comparison.status !== (comparison.scriptEtagEqual ? "matching_script" : "different_script") :
          comparison.scriptEtagEqual !== true || comparison.status !== "matching_script"))
      deny("VM2_ADDITIVE_CONFIG_UNVERIFIED");
    if(input.vm2Automation)console.log("EDGE_CAS_STAGE_VM2_AUTOMATION_VERIFIED sha256="+vm2AutomationCommitment(input.vm2Automation));
    console.log("EDGE_CAS_STAGE_VM2_BINDINGS_VERIFIED lane=" + input.vm2Lane +
      (input.vm2Rotation ? " rotation=true" : "") + " version_id=" + uploaded);
  }
  if (addition !== undefined) {
    const comparison = await compareWorkerVersions({
      accountId: input.accountId, token: input.token,
      referenceVersionId: uploaded, plannedPlainVarAddition: addition,
    });
    verifyNoTrafficChange(baseline, {
      deploymentId: comparison.activeDeploymentId, activeVersionId: comparison.activeVersionId,
    });
    if (comparison.plannedPlainVarAddition !== "added") deny("PLAIN_VAR_ADDITION_UNVERIFIED");
    console.log("EDGE_CAS_STAGE_PLANNED_PLAIN_VAR_ADDITION_VERIFIED");
  }
  await readCloudflareOperationVersions({
    accountId: input.accountId, token: input.token, operationId, expectedVersionId: uploaded,
    requiredActiveVersionId: input.expectedVersion, ...(vm2 ? { verifyInheritance: true } : {}),
  });
  verifyNoTrafficChange(baseline, await activeSnapshot(input));
  if(input.vm2Lane==="recovery-preserve")console.log("EDGE_CAS_STAGE_VM2_RECOVERY_PRESERVED state="+baseline.recoveryPreserveState);
  console.log("EDGE_CAS_STAGE_OPERATION_TAG_VERIFIED tag=" + tag + " version_id=" + uploaded);
  if (!process.env.GITHUB_OUTPUT) deny("OUTPUT_UNAVAILABLE");
  await appendFile(process.env.GITHUB_OUTPUT, "version_id=" + uploaded + "\n", "utf8");
  console.log("EDGE_CAS_STAGE_UPLOADED_NO_TRAFFIC version_id=" + uploaded);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    // Preserve only allowlisted classification codes; never print Cloudflare replies or credentials.
    const message = typeof error?.message === "string" && /^EDGE_CAS_STAGE_[A-Z_]+$/u.test(error.message)
      ? error.message : "EDGE_CAS_STAGE_UNAVAILABLE";
    console.error(message);
    process.exitCode = 1;
  });
}
