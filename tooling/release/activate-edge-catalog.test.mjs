import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
// Keep VM2 receipt and composition regressions in the existing protected suite.
import "./vm2-stage-receipt-lines.test.mjs";
import "./edge-owner-pilot.test.mjs";
import "./edge-vm2-recovery-metadata.test.mjs";
import "./vm2-reviewed-stage-continuation.test.mjs";
import {
  CATALOG, loadCatalogRollout, requireExactSource, parseInput, verifyProvenance, verifyHealth, verifyCodeOnlyHealth,
  verifyDeploymentReceipt, verifyPrepareReceipt, preflight, deployOnce as deployWithInventory, prepareOnce,
} from "./activate-edge-catalog.mjs";

const root = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const manifest = await readFile(path.join(root, "services/mcp-edge-gateway/src/generated/mcp-tool-manifest.ts"), "utf8");
const OTHER_REVISION = ["0", "1", "2"].map(digit => digit.repeat(64))
  .find(revision => revision !== CATALOG.previousRevision && revision !== CATALOG.targetRevision);
const DEPLOY = "10535ed8-c51b-418e-a387-3cf9ba8fde82";
const ACTIVE = "7b536d5f-8afb-4da0-927e-44cf6e23b6d6";
const TARGET = "562c6fc3-78c7-4365-9c47-cc307f8c755e";
const RECEIPT = "7d2b9560-f0d8-4c6d-8a4f-f93cf0fc1380";
const OP = "8f02a2a4-2f1f-45de-b127-d11253aaa0d5";
const STAGE_OP = "ff20a2a4-2f1f-45de-b127-d11253aaa0d5";
const deployOnce = (input, options) => deployWithInventory(input, {
  readStageInventory: async () => ({count: 1, versionId: TARGET}), ...options,
});
const input = {
  accountId: "a".repeat(32), token: "t".repeat(64),
  deployment: DEPLOY, activeVersion: ACTIVE, targetVersion: TARGET,
  stageRunId: "38490000000", stageOperationId: STAGE_OP, runId: "38490000001", operationId: OP,
  newDeployment: RECEIPT, prepareToken: "p".repeat(64),
};
const env = {
  CLOUDFLARE_ACCOUNT_ID: input.accountId, CLOUDFLARE_API_TOKEN: input.token,
  EXPECTED_ACTIVE_DEPLOYMENT_ID: DEPLOY, EXPECTED_ACTIVE_VERSION_ID: ACTIVE,
  STAGED_VERSION_ID: TARGET, EDGE_CATALOG_OPERATION_ID: OP,
  EDGE_CATALOG_STAGE_RUN_ID: input.stageRunId,
  EDGE_CATALOG_STAGE_OPERATION_ID: STAGE_OP,
  GITHUB_RUN_ID: input.runId, GITHUB_RUN_ATTEMPT: "1",
  NEW_DEPLOYMENT_ID: RECEIPT, MCP_CONTRACT_PREPARE_TOKEN: input.prepareToken,
};
const provenance = (phase = "before") => ({
  worker: CATALOG.worker,
  activeDeploymentId: phase === "before" ? DEPLOY : RECEIPT,
  activeVersionId: phase === "before" ? ACTIVE : TARGET,
  referenceVersionId: TARGET,
  referenceVersionSource: "wrangler",
  referenceBindingInspection: { namePresence: "present", type: "secret_text" },
  runtimeMetadataParity: CATALOG.plannedRequestSignalOptIn && phase === "before" ? "different" : "matching",
  ...(CATALOG.plannedRequestSignalOptIn ? { plannedRequestSignalOptIn: {
    activePrevious: phase === "before", activeTarget: phase !== "before", referenceTarget: true,
  } } : {}),
  bindingMetadataParity: CATALOG.plannedPlainVarAddition && phase === "before" ? "different" : "matching",
  ...(CATALOG.plannedPlainVarAddition ? { plannedPlainVarAddition: phase === "before" ? "added" : "unchanged" } : {}),
  status: phase === "before" ? "different_script" : "matching_script",
  scriptEtagEqual: phase !== "before",
});
const health = (phase = "before") => ({
  service: "mcp-edge-gateway", status: "ok", controlPlaneReady: true,
  executionPlaneReady: true, connectorReady: true, contractCompatible: true,
  activeContractRevision: CATALOG.previousRevision,
  expectedContractRevision: phase === "before" ? CATALOG.previousRevision : CATALOG.targetRevision,
  ...(phase === "prepared" ? {
    candidateContractRevision: CATALOG.targetRevision, candidateConnectorReady: false,
  } : {}),
  runtime: { catalogContractRevision: CATALOG.previousRevision, toolCount: CATALOG.previousToolCount },
});
const response = (data, status = 200) => ({
  status, headers: { get: () => null }, text: async () => JSON.stringify(data),
});
const deployed = () => ({
  success: true, result: { id: RECEIPT, strategy: "percentage",
    versions: [{ version_id: TARGET, percentage: 100 }] },
});
const prepared = () => ({
  status: "prepared", activeContractRevision: CATALOG.previousRevision,
  candidateContractRevision: CATALOG.targetRevision, candidateConnectorReady: false,
});

test("rollout mode must match the pinned contract transition, even at equal tool counts", () => {
  const base = { ...CATALOG, plannedPlainVarAddition: undefined, plannedRequestSignalOptIn: undefined,
    previousRevision: "1".repeat(64), targetRevision: "2".repeat(64),
    previousToolCount: 148, targetToolCount: 148 };
  assert.equal(loadCatalogRollout({ ...base, mode: "catalog" }).mode, "catalog");
  assert.throws(() => loadCatalogRollout({ ...base, mode: "code-only" }), /EDGE_CATALOG_ROLLOUT_CONFIG_INVALID/u);
  const same = { ...base, previousRevision: base.targetRevision };
  assert.equal(loadCatalogRollout({ ...same, mode: "code-only" }).mode, "code-only");
  assert.throws(() => loadCatalogRollout({ ...same, mode: "catalog" }), /EDGE_CATALOG_ROLLOUT_CONFIG_INVALID/u);
  assert.throws(() => loadCatalogRollout({ ...same, mode: "code-only", previousToolCount: 147 }),
    /EDGE_CATALOG_ROLLOUT_CONFIG_INVALID/u);
});

test("release rollout is pinned to the generated MCP catalog", () => {
  assert.ok(manifest.includes(`"contractRevision": "${CATALOG.targetRevision}"`),
    "Rollout must target the generated contract revision before a connector release.");
  assert.ok(manifest.includes(`"toolCount": ${CATALOG.targetToolCount}`),
    "Rollout must target the generated tool count before a connector release.");
  assert.ok(CATALOG.requiredTools.includes("github_mark_pull_request_ready"),
    "Ready-for-review must be covered by the Edge rollout.");
});

test("rollout config is strict and the source must match its target catalog", () => {
  assert.equal(loadCatalogRollout({ ...CATALOG }).targetRevision, CATALOG.targetRevision);
  for (const delta of [
    { mode: CATALOG.mode === "code-only" ? "catalog" : "code-only" }, { targetRevision: "abc" },
    { targetToolCount: 0 }, { requiredTools: [] }, { requiredTools: ["browser_plan", "browser_plan"] },
    { worker: "other" }, { origin: "https://evil.example" },
  ]) assert.throws(() => loadCatalogRollout({ ...CATALOG, ...delta }), /EDGE_CATALOG_ROLLOUT_CONFIG_INVALID/);

  // CI keeps passing after a later catalog lands; that catalog edits the config.
  const pinnedSource = manifest.includes(`"contractRevision": "${CATALOG.targetRevision}"`)
    ? manifest
    : `{"contractRevision": "${CATALOG.targetRevision}", "toolCount": ${CATALOG.targetToolCount}, "tools": [` +
      CATALOG.requiredTools.map((tool) => `{"name": "${tool}"}`).join(", ") + "]}";
  assert.equal(requireExactSource(pinnedSource), true);
  for (const source of [
    pinnedSource.replace(`"toolCount": ${CATALOG.targetToolCount}`, `"toolCount": ${CATALOG.targetToolCount + 1}`),
    pinnedSource.replace(CATALOG.targetRevision, "0".repeat(64)),
    ...CATALOG.requiredTools.map((tool) => pinnedSource.replace(`"name": "${tool}"`, '"name": "missing"')),
  ]) assert.throws(() => requireExactSource(source), /EDGE_CATALOG_SOURCE_MISMATCH/);
  assert.equal(parseInput(env, "preflight").stageRunId, input.stageRunId);
  assert.equal(parseInput(env, "prepare").operationId, OP);
  assert.equal(parseInput(env, "deploy").stageOperationId, STAGE_OP);
  for (const stageOperationId of ["", OP, "invalid"]) {
    assert.throws(() => parseInput({...env, EDGE_CATALOG_STAGE_OPERATION_ID: stageOperationId}, "deploy"),
      /EDGE_CATALOG_STAGE_OPERATION_INVALID/u);
  }
  assert.equal(parseInput({...env, EDGE_CATALOG_STAGE_OPERATION_ID: ""}, "prepare").operationId, OP);
  for (const value of [
    { GITHUB_RUN_ATTEMPT: "2" }, { EDGE_CATALOG_OPERATION_ID: "invalid" },
    { STAGED_VERSION_ID: ACTIVE }, { EDGE_CATALOG_STAGE_RUN_ID: "invalid" },
    { EXPECTED_ACTIVE_DEPLOYMENT_ID: "invalid" }, { CLOUDFLARE_API_TOKEN: "" },
  ]) assert.throws(() => parseInput({ ...env, ...value }, "deploy"), /EDGE_CATALOG_INPUT_INVALID/);
  assert.throws(() => parseInput({ ...env, MCP_CONTRACT_PREPARE_TOKEN: input.token }, "prepare"),
    /EDGE_CATALOG_PREPARE_INPUT_INVALID/);
  assert.throws(() => parseInput(env, "rollback"), /EDGE_CATALOG_INPUT_INVALID/);
});

test("CAS checks require exact staging version, prior deployment and required secret binding", () => {
  assert.equal(verifyProvenance(provenance(), input, "before"), true);
  assert.equal(verifyProvenance(provenance("after"), input, "after", RECEIPT), true);
  for (const delta of [
    {activeDeploymentId: RECEIPT}, {referenceVersionId: ACTIVE},
    {referenceVersionSource: "dash"},
    {referenceBindingInspection: {namePresence: "not_observed", type: "unverified"}},
    {runtimeMetadataParity: CATALOG.plannedRequestSignalOptIn ? "unverified" : "different"}, {scriptEtagEqual: true},
  ]) assert.throws(() => verifyProvenance({...provenance(), ...delta}, input, "before"),
    /EDGE_CATALOG_DEPLOYMENT_CAS_MISMATCH/);
  assert.throws(() => verifyProvenance(provenance("after"), input, "after", DEPLOY),
    /EDGE_CATALOG_DEPLOYMENT_CAS_MISMATCH/);
});

test("planned binding transition is revision-pinned and only exact before/after evidence is accepted", () => {
  const addition = {
    name: "NEW_PUBLIC_FLAG", value: "true",
    previousRevision: CATALOG.previousRevision === CATALOG.targetRevision ? OTHER_REVISION : CATALOG.previousRevision,
    targetRevision: CATALOG.targetRevision,
  };
  const catalog = loadCatalogRollout({ ...CATALOG, previousRevision: addition.previousRevision,
    mode: "catalog", plannedPlainVarAddition: addition, plannedRequestSignalOptIn: undefined });
  for (const changed of [{ previousRevision: addition.targetRevision }, { targetRevision: addition.previousRevision },
    { name: "invalid-name" }, { name: ["NEW_PUBLIC_FLAG"] }, { value: true }, { extra: true }]) {
    assert.throws(() => loadCatalogRollout({ ...catalog, plannedPlainVarAddition: { ...addition, ...changed } }),
      /EDGE_CATALOG_ROLLOUT_CONFIG_INVALID/);
  }
  const before = { ...provenance(), runtimeMetadataParity: "matching",
    bindingMetadataParity: "different", plannedPlainVarAddition: "added" };
  const after = { ...provenance("after"), bindingMetadataParity: "matching", plannedPlainVarAddition: "unchanged" };
  assert.equal(verifyProvenance(before, input, "before", undefined, catalog), true);
  assert.equal(verifyProvenance(after, input, "after", RECEIPT, catalog), true);
  for (const value of [undefined, "different", "unverified", "unchanged"]) {
    assert.throws(() => verifyProvenance({ ...before, plannedPlainVarAddition: value }, input, "before", undefined, catalog),
      /EDGE_CATALOG_DEPLOYMENT_CAS_MISMATCH/);
  }
  assert.throws(() => verifyProvenance({ ...after, plannedPlainVarAddition: "added" }, input, "after", RECEIPT, catalog),
    /EDGE_CATALOG_DEPLOYMENT_CAS_MISMATCH/);
  assert.throws(() => verifyProvenance(before, input, "before", undefined, { ...catalog, plannedPlainVarAddition: undefined }),
    /EDGE_CATALOG_DEPLOYMENT_CAS_MISMATCH/);
});

test("catalog contract stays on the previous revision until prepared and rejects anything else", () => {
  assert.equal(verifyHealth(health(), "before"), true);
  assert.equal(verifyHealth(health("deployed"), "deployed"), true);
  assert.equal(verifyHealth(health("prepared"), "prepared"), true);
  for (const delta of [
    {activeContractRevision: OTHER_REVISION},
    {candidateContractRevision: CATALOG.targetRevision},
    {executionPlaneReady: false}, {runtime: {toolCount: CATALOG.targetToolCount}},
  ]) assert.throws(() => verifyHealth({...health(), ...delta}, "before"),
    /EDGE_CATALOG_HEALTH_CAS_MISMATCH/);
  assert.throws(() => verifyHealth({ ...health(), expectedContractRevision: OTHER_REVISION }, "deployed"),
    /EDGE_CATALOG_HEALTH_CAS_MISMATCH/);
  if (CATALOG.previousRevision !== CATALOG.targetRevision) {
    assert.throws(() => verifyHealth(health(), "deployed"), /EDGE_CATALOG_HEALTH_CAS_MISMATCH/);
  }
  assert.throws(() => verifyHealth(health("deployed"), "prepared"), /EDGE_CATALOG_HEALTH_CAS_MISMATCH/);
});

test("Cloudflare and Durable Object receipts must match exact CAS", () => {
  assert.equal(verifyDeploymentReceipt(deployed(), input), RECEIPT);
  assert.equal(verifyPrepareReceipt(prepared()), true);
  assert.throws(() => verifyDeploymentReceipt({...deployed(), result: {
    ...deployed().result, versions: [{version_id: ACTIVE, percentage: 100}] }}, input),
  /EDGE_CATALOG_DEPLOYMENT_RECEIPT_INVALID/);
  assert.throws(() => verifyPrepareReceipt({...prepared(), activeContractRevision: OTHER_REVISION}),
    /EDGE_CATALOG_PREPARE_RECEIPT_INVALID/);
});

test("successful deployment sends exactly ONE POST then checks GET-only after state", async () => {
  let post = 0, reads = 0;
  const compare = async () => ++reads <= 3 ? provenance() : provenance("after");
  const fetchImpl = async (url, request) => {
    if (request.method === "GET") return response(health(post ? "deployed" : "before"));
    post++;
    assert.match(url, /\/deployments$/);
    assert.deepEqual(JSON.parse(request.body).versions, [{percentage:100,version_id:TARGET}]);
    assert.match(JSON.parse(request.body).annotations["workers/message"], /38490000000/);
    return response(deployed(), 201);
  };
  assert.equal(await deployOnce(input,{compare,fetchImpl,sleep:async()=>{}}),RECEIPT);
  assert.equal(post,1);
  assert.equal(reads,4);
});

test("timeout and non-200 POST never retry, even when CF may have committed", async () => {
  for (const failure of ["throw", "http"]) {
    let posts=0;
    const fetchImpl=async(_url,init)=>{
      if(init.method==="GET")return response(health());
      posts++;
      if(failure==="throw")throw Error("network timeout");
      return response({errors:[{message:"sensitive-SECRET-NEVER-LOG"}]},500);
    };
    await assert.rejects(deployOnce(input,{compare:async()=>provenance(),fetchImpl,sleep:async()=>{}}),
      failure==="throw" ? /EDGE_CATALOG_DEPLOYMENT_OUTCOME_UNKNOWN_TRANSPORT/ : /EDGE_CATALOG_DEPLOYMENT_OUTCOME_UNKNOWN_HTTP_500/);
    assert.equal(posts,1);
  }
});

test("an applied deployment with an unknown POST outcome is reconciled read-only, never re-posted", async () => {
  for (const failure of ["throw", "http", "receipt"]) {
    let posts=0, reads=0, acks=0;
    const compare=async()=>++reads<=3?provenance():provenance("after");
    const fetchImpl=async(_url,init)=>{
      if(init.method==="GET")return response(health(posts?"deployed":"before"));
      posts++;
      if(failure==="throw")throw Error("network timeout after commit");
      if(failure==="http")return response({errors:[{code:10000}]},502);
      return response({success:true,result:{id:RECEIPT,strategy:"percentage",versions:[]}},200);
    };
    assert.equal(await deployOnce(input,{compare,fetchImpl,sleep:async()=>{},onWriteAcknowledged:()=>acks++}),RECEIPT);
    assert.equal(posts,1);
    assert.equal(acks,0);
  }
});

test("reconciliation never accepts the CAS-pinned previous deployment or another version", async () => {
  let posts=0, reads=0;
  const compare=async()=>++reads<=3?provenance():{...provenance("after"),activeVersionId:ACTIVE};
  const fetchImpl=async(_url,init)=>{
    if(init.method==="GET")return response(health(posts?"deployed":"before"));
    posts++;
    throw Error("network timeout");
  };
  await assert.rejects(deployOnce(input,{compare,fetchImpl,sleep:async()=>{}}),
    /EDGE_CATALOG_DEPLOYMENT_OUTCOME_UNKNOWN_TRANSPORT/);
  assert.equal(posts,1);
});

test("an activation whose code is already live under the pinned deployment only prepares", async () => {
  const live = {...provenance("after"), activeDeploymentId: DEPLOY, activeVersionId: ACTIVE};
  let posts = 0, prepares = 0, acks = 0;
  const fetchImpl = async (url, request) => {
    if (request.method === "GET") return response(health(prepares ? "prepared" : "deployed"));
    if (String(url).includes("/deployments")) posts++;
    else prepares++;
    return response(prepared());
  };
  assert.equal(await preflight(input, {compare: async () => live, fetchImpl}), "deployed");
  assert.equal(await deployOnce(input, {compare: async () => live, fetchImpl, sleep: async () => {}, onWriteAcknowledged: () => acks++}), DEPLOY);
  assert.equal(posts, 0);
  assert.equal(acks, 0);
  assert.equal(await prepareOnce({...input, newDeployment: DEPLOY}, {compare: async () => live, fetchImpl}), true);
  assert.equal(prepares, 1);

  for (const drift of [{activeDeploymentId: RECEIPT}, {activeVersionId: TARGET}, {scriptEtagEqual: false}]) {
    await assert.rejects(preflight(input, {compare: async () => ({...live, ...drift}), fetchImpl}),
      /DEPLOYMENT_CAS_MISMATCH/);
  }
  await assert.rejects(preflight(input, {compare: async () => live,
    fetchImpl: async () => response({ ...health(), expectedContractRevision: OTHER_REVISION })}),
    /HEALTH_CAS_MISMATCH/);
});

test("post-deploy preparation sends ONE isolated-token POST, never promotes", async () => {
  let post=0,reads=0;
  const fetchImpl=async(url,init)=>{
    if(init.method==="GET")return response(health(post ? "prepared" : "deployed"));
    post++;
    assert.match(url,/\/_internal\/contract-rollout\/prepare$/);
    assert.equal(init.headers.authorization, "Bearer " + input.prepareToken);
    assert.deepEqual(JSON.parse(init.body),{
      expectedActiveContractRevision: CATALOG.previousRevision,
      expectedCandidateContractRevision: CATALOG.targetRevision,
    });
    return response(prepared());
  };
  const compare=async()=>{reads++;return provenance("after");};
  assert.equal(await prepareOnce(input,{compare,fetchImpl}),true);
  assert.equal(post,1);
  assert.equal(reads,2);
});

test("candidate preparation ambiguous failure stops and emits no token", async () => {
  let post=0;
  const fetchImpl=async(_url,request)=>{
    if(request.method==="GET")return response(health("deployed"));
    post++;
    throw Error("sensitive-after-submit");
  };
  await assert.rejects(prepareOnce(input,{compare:async()=>provenance("after"),fetchImpl}),
    /EDGE_CATALOG_PREPARE_OUTCOME_UNKNOWN/);
  assert.equal(post,1);
});

test("candidate preparation names the Edge refusal and retries only an old-build refusal", async () => {
  let post=0,waits=0;
  const fetchImpl=async(_url,request)=>{
    if(request.method==="GET")return response(health(post>2 ? "prepared" : "deployed"));
    post++;
    return post<=2 ? response({error:"build_contract_mismatch",activeContractRevision:CATALOG.previousRevision},409)
      : response(prepared());
  };
  assert.equal(await prepareOnce(input,{compare:async()=>provenance("after"),fetchImpl,sleep:async()=>{waits++;}}),true);
  assert.equal(post,3);
  assert.equal(waits,2);

  let other=0;
  await assert.rejects(prepareOnce(input,{compare:async()=>provenance("after"),sleep:async()=>{},
    fetchImpl:async(_url,request)=>{
      if(request.method==="GET")return response(health("deployed"));
      other++;
      return response({error:"active_contract_mismatch"},409);
    }}),
    /EDGE_CATALOG_PREPARE_OUTCOME_UNKNOWN_HTTP_409_active_contract_mismatch/);
  assert.equal(other,1);

  let stuck=0;
  await assert.rejects(prepareOnce(input,{compare:async()=>provenance("after"),sleep:async()=>{},
    fetchImpl:async(_url,request)=>{
      if(request.method==="GET")return response(health("deployed"));
      stuck++;
      return response({error:"build_contract_mismatch"},409);
    }}),
    /EDGE_CATALOG_PREPARE_OUTCOME_UNKNOWN_HTTP_409_build_contract_mismatch/);
  assert.equal(stuck,20);
});


test("code-only mode keeps the existing tool contract and never prepares the Durable Object", async () => {
  // Keep the code-only compatibility test independent of this release's catalog rollout mode.
  assert.equal(loadCatalogRollout({ ...CATALOG, plannedPlainVarAddition: undefined, plannedRequestSignalOptIn: undefined, mode: "code-only",
    previousRevision: CATALOG.targetRevision, previousToolCount: CATALOG.targetToolCount }).mode, "code-only");
  if (CATALOG.plannedPlainVarAddition !== undefined) {
    assert.throws(() => loadCatalogRollout({ ...CATALOG, mode: "code-only" }), /EDGE_CATALOG_ROLLOUT_CONFIG_INVALID/u);
  }
  assert.throws(() => loadCatalogRollout({ ...CATALOG, mode: "bypass" }),
    /EDGE_CATALOG_ROLLOUT_CONFIG_INVALID/u);
  const live = {
    ...health("deployed"),
    activeContractRevision: CATALOG.targetRevision,
    expectedContractRevision: CATALOG.targetRevision,
    runtime: {
      catalogContractRevision: CATALOG.targetRevision,
      toolCount: CATALOG.targetToolCount,
    },
  };
  assert.equal(verifyCodeOnlyHealth(live), true);
  for (const mutation of [
    { activeContractRevision: OTHER_REVISION },
    { expectedContractRevision: OTHER_REVISION },
    { candidateContractRevision: CATALOG.targetRevision },
    { contractCompatible: false },
    { connectorReady: false },
    { controlPlaneReady: false },
    { executionPlaneReady: false },
    { runtime: { ...live.runtime, toolCount: CATALOG.targetToolCount + 1 } },
  ]) {
    assert.throws(() => verifyCodeOnlyHealth({ ...live, ...mutation }),
      /EDGE_CATALOG_CODE_ONLY_HEALTH_CAS_MISMATCH/u);
  }
  let posts = 0;
  const fetchImpl = async (url, request) => {
    if (request.method === "GET") return response(live);
    posts++;
    assert.match(String(url), /\/deployments$/u);
    return response(deployed(), 201);
  };
  let reads = 0;
  const compare = async () => ++reads <= 3 ? provenance() : provenance("after");
  assert.equal(await deployOnce(input, { compare, fetchImpl, codeOnly: true, sleep: async () => {} }), RECEIPT);
  assert.equal(posts, 1);
  assert.equal(await prepareOnce(input, { compare: async () => provenance("after"), fetchImpl, codeOnly: true }), true);
  assert.equal(posts, 1, "code-only must not send a contract preparation POST");
  await assert.rejects(preflight(input, {
    compare: async () => provenance(),
    fetchImpl: async () => response({ ...live, candidateContractRevision: CATALOG.targetRevision }),
    codeOnly: true,
  }), /EDGE_CATALOG_CODE_ONLY_HEALTH_CAS_MISMATCH/u);
});

test("workflow isolates CI/Stage identity, Environment and Cloudflare mutation", async () => {
  const source=await readFile(path.join(root,".github/workflows/edge-catalog-activate.yml"),"utf8");
  const parsed=YAML.parseDocument(source,{uniqueKeys:true});
  assert.deepEqual(parsed.errors,[]);
  const workflow=parsed.toJS();
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs),[
    "expected_main_sha","stage_run_id","expected_active_deployment_id",
    "expected_active_version_id","vm2_rollout_lane", "vm2_native_rotation", "vm2_reviewed_stage_continuation", "pilot_action", "pilot_deployment_id", "operation_id",
  ]);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.vm2_rollout_lane.options, ["none", "native", "launch", "preserve","recovery-observe","recovery-preserve","recovery-placement"]);
  assert.equal(workflow.on.workflow_dispatch.inputs.vm2_rollout_lane.default, "none");
  assert.equal(workflow.on.workflow_dispatch.inputs.vm2_rollout_lane.required, false);
  assert.equal(workflow.on.workflow_dispatch.inputs.vm2_reviewed_stage_continuation.default,false);
  assert.equal(workflow.on.workflow_dispatch.inputs.vm2_reviewed_stage_continuation.type,"boolean");
  assert.equal(workflow.concurrency.group,"public-release-edge");
  assert.equal(workflow.concurrency["cancel-in-progress"],false);
  assert.equal(workflow.jobs.publish.environment,"public-release");
  assert.match(source,/GITHUB_RUN_ATTEMPT.*"1"/);
  assert.match(source,/actions\/runs\/\$STAGE_RUN_ID/);
  assert.match(source,/EDGE_CAS_STAGE_UPLOADED_NO_TRAFFIC version_id=/);
  assert.ok(source.includes('[[ "$stage_path" == ".github/workflows/edge-cas-candidate-stage.yml" ]]'));
  // Normal activation still requires exact-main staging; only the reviewed continuation splits the SHAs.
  assert.ok(source.includes('[[ "$stage_sha" == "$EXPECTED_MAIN_SHA" ]]'));
  assert.doesNotMatch(source, /compare\/\$stage_sha/);
  const steps=workflow.jobs.publish.steps;
  const names=steps.map(s=>s.name);
  const pre=names.findIndex(s=>s.startsWith("Read-only dual"));
  const deploy=names.findIndex(s=>s.startsWith("ONE 100-percent"));
  const prep=names.findIndex(s=>s.startsWith("ONE authenticated"));
  assert.ok(pre>=0 && pre<deploy && deploy<prep);
  assert.equal((source.match(/activate-edge-catalog\.mjs deploy/g)??[]).length,1);
  assert.equal((source.match(/activate-edge-catalog\.mjs prepare/g)??[]).length,1);
  assert.equal(steps[prep].env.MCP_CONTRACT_PREPARE_TOKEN,
    "${{ (inputs.vm2_rollout_lane == '' || inputs.vm2_rollout_lane == 'none') && secrets.MCP_CONTRACT_PREPARE_TOKEN || '' }}");
  assert.equal(steps[deploy].env.MCP_CONTRACT_PREPARE_TOKEN,undefined);
  assert.equal(steps[deploy].env.EDGE_CATALOG_STAGE_OPERATION_ID,"${{ needs.preflight.outputs.stage_operation_id }}");
  assert.match(source,/EDGE_CAS_STAGE_OPERATION_TAG_VERIFIED tag=/u);
  assert.match(source,/native\|launch\|preserve\|recovery-observe\|recovery-preserve\|recovery-placement\)\n\s+\[\[ "\$EXPECTED_ACTIVE_DEPLOYMENT_ID" =~ \$uuid && "\$EXPECTED_ACTIVE_VERSION_ID" =~ \$uuid \]\]/u);
  assert.match(source,/EDGE_CAS_STAGE_VM2_BINDINGS_VERIFIED lane=\$EDGE_VM2_ROLLOUT_LANE\$suffix version_id=\$version_id/u);
  assert.doesNotMatch(source,/secrets\.CLOUDFLARE_API_TOKEN\b/u);
  for(const step of [steps[pre],steps[deploy],steps[prep]]) assert.equal(step.env.CLOUDFLARE_API_TOKEN,"${{ secrets.CLOUDFLARE_EDGE_SCOPED_DEPLOY_TOKEN }}");
  assert.doesNotMatch(source,/wrangler deploy|wrangler secret put|release-tag-bootstrap|\/_internal\/contract-rollout\/promote/);
  // Cloudflare pins default to the ones the stage run verified; explicit ones must agree.
  for (const name of ["expected_active_deployment_id","expected_active_version_id"]) {
    assert.equal(workflow.on.workflow_dispatch.inputs[name].required,false);
  }
  assert.ok(source.includes("EDGE_CAS_STAGE_PINNED_ACTIVE deployment_id="));
  assert.ok(source.includes('"$EXPECTED_ACTIVE_DEPLOYMENT_ID" == "$pinned_deployment"'));
  for (const step of [steps[pre],steps[deploy],steps[prep]]) {
    assert.equal(step.env.EXPECTED_ACTIVE_DEPLOYMENT_ID,"${{ needs.preflight.outputs.active_deployment_id }}");
    assert.equal(step.env.EXPECTED_ACTIVE_VERSION_ID,"${{ needs.preflight.outputs.active_version_id }}");
  }
});

test("activation rejects unresolved or ambiguous stage inventory before any Cloudflare POST", async () => {
  const scenarios = [
    {count: 0}, {count: 2, versionId: TARGET}, {count: 1, versionId: ACTIVE}, new Error("inventory forbidden"),
  ];
  for (const scenario of scenarios) {
    let posts = 0, acks = 0, inventoryReads = 0;
    await assert.rejects(deployOnce(input, {
      compare: async () => provenance(),
      fetchImpl: async (_url, request) => {
        if (request.method === "GET") return response(health());
        posts++;
        return response(deployed(), 201);
      },
      readStageInventory: async (args) => {
        inventoryReads++;
        assert.deepEqual(args, {accountId: input.accountId, token: input.token, operationId: STAGE_OP, expectedVersionId: TARGET, requiredActiveVersionId: ACTIVE});
        if (scenario instanceof Error) throw scenario;
        return scenario;
      },
      onWriteAcknowledged: () => acks++,
    }), /EDGE_CATALOG_STAGE_INVENTORY_UNVERIFIED/u);
    assert.equal(inventoryReads, 1);
    assert.equal(posts, 0);
    assert.equal(acks, 0);
  }
});

test("activation pins last provenance after inventory and acknowledges only one verified write", async () => {
  for (const moves of [true, false]) {
    let reads = 0, posts = 0;
    const acks = [];
    const op = deployOnce(input, {
      compare: async () => (++reads <= 2 ? provenance() :
        (moves ? {...provenance(), activeDeploymentId: RECEIPT} :
          (posts ? provenance("after") : provenance()))),
      fetchImpl: async (_url, request) => {
        if (request.method === "GET") return response(health(posts ? "deployed" : "before"));
        posts++;
        return response(deployed(), 201);
      },
      readStageInventory: async (args) => {
        assert.deepEqual(args, {accountId: input.accountId, token: input.token, operationId: STAGE_OP, expectedVersionId: TARGET, requiredActiveVersionId: ACTIVE});
        assert.equal(posts, 0);
        return {count: 1, versionId: TARGET};
      },
      onWriteAcknowledged: id => acks.push(id),
    });
    if(moves) {
      await assert.rejects(op, /EDGE_CATALOG_DEPLOYMENT_CAS_MISMATCH/u);
      assert.equal(posts, 0);
      assert.deepEqual(acks, []);
    } else {
      assert.equal(await op, RECEIPT);
      assert.equal(posts, 1);
      assert.deepEqual(acks, [RECEIPT]);
    }
  }
});

test("catalog CAS permits only the revision-bound request signal opt-in before and after the write", () => {
  const previousRevision = "1".repeat(64), targetRevision = "2".repeat(64);
  const plan = { compatibilityDate: "2026-08-17", previousFlags: [], addedFlag: "enable_request_signal",
    previousRevision, targetRevision };
  const catalog = loadCatalogRollout({ ...CATALOG, mode: "catalog", plannedPlainVarAddition: undefined,
    previousRevision, targetRevision, plannedRequestSignalOptIn: plan });
  for (const change of [{ addedFlag: "request_signal_passthrough" }, { compatibilityDate: "2026-08-18" },
    { previousFlags: ["extra"] }, { targetRevision: previousRevision }, { extra: true }]) {
    assert.throws(() => loadCatalogRollout({ ...catalog, plannedRequestSignalOptIn: { ...plan, ...change } }),
      /EDGE_CATALOG_ROLLOUT_CONFIG_INVALID/u);
  }
  const planned = (phase) => ({ ...provenance(phase), bindingMetadataParity: "matching",
    runtimeMetadataParity: phase === "before" ? "different" : "matching",
    plannedRequestSignalOptIn: { activePrevious: phase === "before", activeTarget: phase === "after", referenceTarget: true } });
  for (const phase of ["before", "after"]) {
    const rec = phase === "before" ? undefined : RECEIPT;
    const same = planned(phase);
    assert.equal(verifyProvenance(same, input, phase, rec, catalog), true);
    for (const bad of [{ runtimeMetadataParity: "unverified" }, { plannedRequestSignalOptIn: undefined },
      { plannedRequestSignalOptIn: { ...same.plannedRequestSignalOptIn, referenceTarget: false } },
      { plannedRequestSignalOptIn: { activePrevious: phase === "after", activeTarget: phase !== "after", referenceTarget: true } }]) {
      assert.throws(() => verifyProvenance({ ...same, ...bad }, input, phase, rec, catalog), /EDGE_CATALOG_DEPLOYMENT_CAS_MISMATCH/u);
    }
  }
  assert.throws(() => verifyProvenance(planned("before"), input, "before", undefined,
    { ...catalog, plannedRequestSignalOptIn: undefined }), /EDGE_CATALOG_DEPLOYMENT_CAS_MISMATCH/u);
});

test("native rotation requires current authenticated witness before any deployment POST", async () => {
  const rotating={...input,vm2Lane:"native",vm2Rotation:true};
  const compare=async()=>({...provenance(),vm2BindingDelta:"unchanged",runtimeMetadataParity:"matching",
    ...(CATALOG.plannedRequestSignalOptIn ? {plannedRequestSignalOptIn:{activePrevious:false,activeTarget:true,referenceTarget:true}} : {})});
  assert.equal(verifyProvenance(await compare(),rotating,"before"),true);
  assert.throws(()=>verifyProvenance({...provenance(),vm2BindingDelta:"added"},rotating,"before"));
  for(const verifyRotation of [undefined,async()=>{throw Error("revoked")}]) {
    let posts=0;
    await assert.rejects(deployOnce(rotating,{compare,codeOnly:true,verifyRotation,
      fetchImpl:async(_url,request)=>{if(request.method==="POST")posts++;return response({...health("deployed"),
        activeContractRevision:CATALOG.targetRevision,runtime:{catalogContractRevision:CATALOG.targetRevision,toolCount:CATALOG.targetToolCount}});}
    }),/EDGE_CATALOG_VM2_ROTATION_WITNESS_UNVERIFIED/u);
    assert.equal(posts,0);
  }
});

test("preserve admits only changed code and unchanged VM2 metadata under same contract", () => {
  for(const lane of ["preserve","recovery-preserve"]){
  const p = {...input,vm2Lane:lane,vm2Rotation:false};
  const same = phase => ({...provenance(phase),vm2BindingDelta:"unchanged",runtimeMetadataParity:"matching",
    ...(CATALOG.plannedRequestSignalOptIn ? {plannedRequestSignalOptIn:{
      activePrevious:false,activeTarget:true,referenceTarget:true}} : {})});
  assert.equal(verifyProvenance(same("before"),p,"before"),true);
  assert.equal(verifyProvenance(same("after"),p,"after",RECEIPT),true);
  for (const bad of [
    {vm2BindingDelta:"added"},{vm2BindingDelta:"different"},{runtimeMetadataParity:"unverified"},
    {scriptEtagEqual:true,status:"matching_script"},
  ]) assert.throws(() => verifyProvenance({...same("before"),...bad},p,"before"));
  }
});

test("recovery placement must revalidate exact protected witness before one metadata deployment",async()=>{
 const recovering={...input,vm2Lane:"recovery-placement",vm2Rotation:false};
 const before={...provenance(),status:"matching_script",scriptEtagEqual:true,vm2BindingDelta:"added",runtimeMetadataParity:"matching",
   ...(CATALOG.plannedRequestSignalOptIn?{plannedRequestSignalOptIn:{activePrevious:false,activeTarget:true,referenceTarget:true}}:{})};
 assert.equal(verifyProvenance(before,recovering,"before"),true);
 const replacing={...before,vm2BindingDelta:"unchanged",vm2RecoveryPreserveState:"placement"};
 assert.equal(verifyProvenance(replacing,recovering,"before"),true);
 assert.throws(()=>verifyProvenance({...replacing,vm2RecoveryPreserveState:"observe"},recovering,"before"),/EDGE_CATALOG_DEPLOYMENT_CAS_MISMATCH/u);
 const readStageInventory=async()=>({count:1,versionId:TARGET});
 const codeHealth={...health("deployed"),activeContractRevision:CATALOG.targetRevision,expectedContractRevision:CATALOG.targetRevision,
   runtime:{catalogContractRevision:CATALOG.targetRevision,toolCount:CATALOG.targetToolCount}};
 for(const [source,verifyRotation] of [[before,undefined],[before,async()=>{throw Error("changed terminal/placement");}],
   [replacing,undefined],[replacing,async()=>{throw Error("changed terminal/placement");}]]){
   let posts=0;
   await assert.rejects(deployOnce(recovering,{compare:async()=>source,codeOnly:true,verifyRotation,readStageInventory,
     fetchImpl:async(_url,request)=>{if(request.method==="POST")posts++;return response(codeHealth);}
   }),/EDGE_CATALOG_VM2_ROTATION_WITNESS_UNVERIFIED/u);
   assert.equal(posts,0);
 }
 let posts=0,reads=0;
 await assert.rejects(deployOnce(recovering,{compare:async()=>++reads<=2?before:{...before,activeDeploymentId:RECEIPT},
   codeOnly:true,verifyRotation:async()=>{},readStageInventory,fetchImpl:async(_url,request)=>{if(request.method==="POST")posts++;return response(codeHealth);}
 }),/EDGE_CATALOG_DEPLOYMENT_CAS_MISMATCH/u);
 assert.equal(posts,0);
});
