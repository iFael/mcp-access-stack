import assert from "node:assert/strict";
import { readFile, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { operationTag, verifyOperationVersions, readCloudflareOperationVersions } from "./edge-stage-operation-versions.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import {
  verifyLocalCandidate, requirePublisherPrerequisites, verifyNoTrafficChange, parseInput,
  writeStageSecretFile, verifyVersionSecretBinding,
  resolvePins, classifyVersionLookupStatus, immutableVersion,
} from "./stage-edge-cas-candidate.mjs";

test("classifies Cloudflare immutable-version lookup failures without exposing response bodies", () => {
  assert.equal(classifyVersionLookupStatus(200), null);
  assert.equal(classifyVersionLookupStatus(401), "VERSION_LOOKUP_AUTH_REQUIRED");
  assert.equal(classifyVersionLookupStatus(403), "VERSION_LOOKUP_FORBIDDEN");
  assert.equal(classifyVersionLookupStatus(404), "VERSION_LOOKUP_NOT_FOUND");
  assert.equal(classifyVersionLookupStatus(408), "VERSION_LOOKUP_TIMEOUT");
  assert.equal(classifyVersionLookupStatus(429), "VERSION_LOOKUP_RATE_LIMITED");
  assert.equal(classifyVersionLookupStatus(503), "VERSION_LOOKUP_UNAVAILABLE");
});
import { CATALOG } from "./activate-edge-catalog.mjs";

const deployment = "10535ed8-c51b-418e-a387-3cf9ba8fde82";
const version = "7b536d5f-8afb-4da0-927e-44cf6e23b6d6";
const revision = CATALOG.targetRevision;
const nonTargetRevision = CATALOG.previousRevision !== revision
  ? CATALOG.previousRevision : ["0", "1"].map(digit => digit.repeat(64)).find(value => value !== revision);
const base = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const config = JSON.parse(await readFile(path.join(base, "services/mcp-edge-gateway/wrangler.jsonc"), "utf8"));
const manifest = await readFile(path.join(base, "services/mcp-edge-gateway/src/generated/mcp-tool-manifest.ts"), "utf8");


test("post-upload GET retries only bounded transient responses, with no second upload", async () => {
  const id="9a4d7ba4-7cdf-42b8-aab6-ab700ea855f8";
  const input={accountId:"c".repeat(32),token:"synthetic-token-only"};
  const statuses=[404,429,503,200], delays=[], requests=[];
  const payload={success:true,result:{id,resources:{
    script:{etag:"a".repeat(32)},
    bindings:{MCP_CONTRACT_PREPARE_TOKEN:{type:"secret_text"}}
  }}};
  const verified=await immutableVersion(input,id,{
    fetchImpl:async(url,opts)=>{
      requests.push({url,method:opts.method});
      return {status:statuses.shift(),text:async()=>JSON.stringify(payload)};
    },
    sleep:async(ms)=>{delays.push(ms);}
  });
  assert.equal(verified,id);
  assert.deepEqual(delays,[1000,2000,4000]);
  assert.equal(requests.length,4);
  assert.ok(requests.every(x=>x.method==="GET"&&x.url.endsWith("/versions/"+id)));
});

test("post-upload GET tolerates bounded transport failures without changing the target", async () => {
  const id = "9a4d7ba4-7cdf-42b8-aab6-ab700ea855f8";
  const input = { accountId: "c".repeat(32), token: "synthetic-token-only" };
  const statuses = [null, 408, 200];
  const delays = [];
  const payload = { success: true, result: {
    id, resources: { script: { etag: "a".repeat(32) },
      bindings: { MCP_CONTRACT_PREPARE_TOKEN: { type: "secret_text" } } },
  } };
  let requests = 0;
  const verified = await immutableVersion(input, id, {
    fetchImpl: async (url, opts) => {
      requests++;
      assert.equal(opts.method, "GET");
      assert.ok(url.endsWith("/versions/" + id));
      const status = statuses.shift();
      if (status === null) throw new Error("transient network error");
      return { status, text: async () => JSON.stringify(payload) };
    },
    sleep: async ms => { delays.push(ms); },
  });
  assert.equal(verified, id);
  assert.equal(requests, 3);
  assert.deepEqual(delays, [1000, 2000]);
});

test("post-upload GET fails closed on auth, malformed metadata and persistent absence",async()=>{
  const id="9a4d7ba4-7cdf-42b8-aab6-ab700ea855f8";
  const input={accountId:"c".repeat(32),token:"synthetic-token-only"};
  for(const [status,code] of [[401,"AUTH_REQUIRED"],[403,"FORBIDDEN"],[400,"FAILED"]]){
    let calls=0;
    await assert.rejects(immutableVersion(input,id,{
      fetchImpl:async()=>{calls++;return {status};},
      sleep:async()=>{throw Error("no retry on permanent errors");},
    }),new RegExp("EDGE_CAS_STAGE_VERSION_LOOKUP_"+code));
    assert.equal(calls,1);
  }
  let calls=0;const delays=[];
  await assert.rejects(immutableVersion(input,id,{
    fetchImpl:async()=>{calls++;return {status:404};},
    sleep:async ms=>{delays.push(ms);},
  }),/EDGE_CAS_STAGE_VERSION_LOOKUP_NOT_FOUND/);
  assert.equal(calls,6);
  assert.deepEqual(delays,[1000,2000,4000,8000,16000]);
  calls=0;
  await assert.rejects(immutableVersion(input,id,{
    fetchImpl:async()=>{calls++;return {status:200,text:async()=>JSON.stringify({
      success:true,result:{id,resources:{script:{etag:"a".repeat(32)},bindings:{}}}
    })};},
    sleep:async()=>{throw Error("no metadata retry");},
  }),/EDGE_CAS_STAGE_VERSION_SECRET_UNVERIFIED/);
  assert.equal(calls,1);
});

test("Edge staging accepts only the rollout's target catalog and rejects a different revision", () => {
  const pinned = `{\n  "contractRevision": "${revision}",\n  "toolCount": ${CATALOG.targetToolCount}\n}`;
  assert.equal(verifyLocalCandidate(config, pinned, revision), revision);
  assert.throws(() => verifyLocalCandidate(config, pinned, nonTargetRevision),
    /EDGE_CAS_STAGE_BUILD_CONTRACT_MISMATCH/u);
  assert.throws(() => verifyLocalCandidate(config,
    pinned.replace(`"toolCount": ${CATALOG.targetToolCount}`, `"toolCount": ${CATALOG.targetToolCount + 1}`), revision),
  /EDGE_CAS_STAGE_BUILD_CONTRACT_MISMATCH/u);
});
test("Edge staging takes the checked-out catalog only while it is the rollout target", () => {
  // A later catalog must move edge-catalog-rollout.json deliberately.
  if (manifest.includes(`"contractRevision": "${revision}"`)) {
    assert.equal(verifyLocalCandidate(config, manifest, revision), revision);
  } else {
    assert.throws(() => verifyLocalCandidate(config, manifest, revision),
      /EDGE_CAS_STAGE_BUILD_CONTRACT_MISMATCH/u);
  }
  assert.throws(() => verifyLocalCandidate(config, manifest, nonTargetRevision),
    /EDGE_CAS_STAGE_BUILD_CONTRACT_MISMATCH/u);
});
test("cannot stage a mismatched revision, fake manifest, missing secret, DO or migration drift", () => {
  for (const [c, m, rev] of [
    [config, manifest, "b".repeat(64)],
    [config, "export const manifest = {}", revision],
    [{ ...config, secrets: { required: [] } }, manifest, revision],
    [{ ...config, durable_objects: { bindings: [] } }, manifest, revision],
    [{ ...config, migrations: [{ tag: "v2" }] }, manifest, revision],
    [{ ...config, routes: ["*"] }, manifest, revision],
    [{ ...config, main: "different.ts" }, manifest, revision],
  ]) {
    assert.throws(() => verifyLocalCandidate(c, m, rev), /EDGE_CAS_STAGE_/u);
  }
});
test("candidate config must contain the exact planned new plain variable", () => {
  const name = "NEW_PUBLIC_FLAG";
  const planned = { ...CATALOG, plannedPlainVarAddition: { name, value: "true" } };
  assert.throws(() => verifyLocalCandidate(config, manifest, revision, planned), /EDGE_CAS_STAGE_CONFIG_DRIFT/u);
  assert.throws(() => verifyLocalCandidate({ ...config, vars: { ...config.vars, [name]: "false" } }, manifest, revision, planned),
    /EDGE_CAS_STAGE_CONFIG_DRIFT/u);
  assert.equal(verifyLocalCandidate({ ...config, vars: { ...config.vars, [name]: "true" } }, manifest, revision, planned), revision);
});

test("publisher metadata requires observed secret, exact CAS, migration and settings", () => {
  const healthy = {
    worker: "mcp-access-stack", activeDeploymentId: deployment, activeVersionId: version,
    tokenStatus: "active", remoteSettingsReadability: "readable",
    remotePlainVarsParity: "matching", serviceMigrationTagParity: "matching",
    remoteRequiredSecretsPresence: "present", remoteSecretNameCollision: "not_observed",
    publisherWriteScope: "unverified",
  };
  assert.equal(requirePublisherPrerequisites(healthy, deployment, version), true);
  const planned = { ...healthy, remotePlainVarsParity: "planned_addition_absent" };
  assert.equal(requirePublisherPrerequisites(planned, deployment, version, { plannedPlainVarAddition: true }), true);
  assert.throws(() => requirePublisherPrerequisites(planned, deployment, version),
    /EDGE_CAS_STAGE_PUBLISHER_PRECONDITION_UNVERIFIED/u);
  assert.throws(() => requirePublisherPrerequisites(healthy, deployment, version, { plannedPlainVarAddition: true }),
    /EDGE_CAS_STAGE_PUBLISHER_PRECONDITION_UNVERIFIED/u);
  assert.throws(() => requirePublisherPrerequisites({ ...planned, remoteSecretNameCollision: "present" },
    deployment, version, { plannedPlainVarAddition: true }), /EDGE_CAS_STAGE_PUBLISHER_PRECONDITION_UNVERIFIED/u);
  assert.equal(requirePublisherPrerequisites({
    ...healthy, remoteRequiredSecretsPresence: "not_observed",
  }, deployment, version, { bundledSecret: true }), true);
  assert.throws(() => requirePublisherPrerequisites({
    ...healthy, remoteRequiredSecretsPresence: "not_observed",
  }, deployment, version), /EDGE_CAS_STAGE_PUBLISHER_PRECONDITION_UNVERIFIED/u);
  for (const change of [
    { remoteRequiredSecretsPresence: "unverified" },
    { remotePlainVarsParity: "different" }, { serviceMigrationTagParity: "different" },
    { remoteSecretNameCollision: "present" }, { tokenStatus: "expired" },
    { activeVersionId: "c".repeat(8) + version.slice(8) },
    { activeDeploymentId: "c".repeat(8) + deployment.slice(8) },
  ]) {
    assert.throws(
      () => requirePublisherPrerequisites({ ...healthy, ...change }, deployment, version, { bundledSecret: true }),
      /EDGE_CAS_STAGE_PUBLISHER_PRECONDITION_UNVERIFIED/u,
    );
  }
});
test("rejects drift across pre/post upload active deployment and version", () => {
  const snapshot = { deploymentId: deployment, activeVersionId: version };
  assert.equal(verifyNoTrafficChange(snapshot, snapshot), true);
  assert.throws(() => verifyNoTrafficChange(snapshot, { ...snapshot, deploymentId: "x" }),
    /EDGE_CAS_STAGE_ACTIVE_CAS_CHANGED/u);
  assert.throws(() => verifyNoTrafficChange(snapshot, { ...snapshot, activeVersionId: "x" }),
    /EDGE_CAS_STAGE_ACTIVE_CAS_CHANGED/u);
});
test("rejects malformed environment without accessing Cloudflare", () => {
  const valid = {
    CLOUDFLARE_ACCOUNT_ID: "c".repeat(32), EXPECTED_ACTIVE_DEPLOYMENT_ID: deployment,
    EXPECTED_ACTIVE_VERSION_ID: version, EXPECTED_CONTRACT_REVISION: revision,
    RUNNER_TEMP: "/tmp/runner", CLOUDFLARE_API_TOKEN: "isolated-secret-not-exposed",
  };
  assert.equal(parseInput("before", valid).expectedRevision, revision);
  for (const changed of [
    { EXPECTED_ACTIVE_DEPLOYMENT_ID: "broken" },
    { EXPECTED_ACTIVE_VERSION_ID: "broken" },
    { EXPECTED_CONTRACT_REVISION: "bad" }, { CLOUDFLARE_ACCOUNT_ID: "broken" },
    { RUNNER_TEMP: "./relative" }, { CLOUDFLARE_API_TOKEN: undefined },
  ]) {
    assert.throws(() => parseInput("before", { ...valid, ...changed }), /EDGE_CAS_STAGE_/u);
  }
  assert.throws(() => parseInput("deploy", valid), /EDGE_CAS_STAGE_MODE_INVALID/u);
});
test("temporary secret file is private, exclusive, bounded and never a project artifact", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "edge-cas-stage-test-"));
  try {
    const synthetic = "A".repeat(64);
    const file = await writeStageSecretFile(synthetic, dir);
    assert.equal(path.dirname(file), dir);
    assert.equal(path.basename(file), "edge-cas-candidate-secrets.json");
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
      MCP_CONTRACT_PREPARE_TOKEN: synthetic,
    });
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await assert.rejects(writeStageSecretFile(synthetic, dir), { code: "EEXIST" });
    await assert.rejects(writeStageSecretFile("bad", dir), /EDGE_CAS_STAGE_SECRET_INVALID/u);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test("uploaded version accepts exactly one required secret in Cloudflare object or array metadata", () => {
  const payload = { success: true, result: { resources: {
    bindings: {
      MCP_SESSION: { type: "durable_object_namespace" },
      MCP_CONTRACT_PREPARE_TOKEN: { type: "secret_text", text: "synthetic-not-for-output" },
    },
  } } };
  assert.equal(verifyVersionSecretBinding(payload), true);
  const candidateBindings = [
    { name: "MCP_SESSION", type: "durable_object_namespace", value: "private-non-secret" },
    { name: "MCP_CONTRACT_PREPARE_TOKEN", type: "secret_text", text: "private-secret-NEVER-print" },
  ];
  assert.equal(verifyVersionSecretBinding({ result: { resources: { bindings: candidateBindings } } }), true);
  for (const bindings of [
    {}, { MCP_CONTRACT_PREPARE_TOKEN: { type: "plain_text" } },
    { MCP_OWNER_TOKEN: { type: "secret_text" } },
    { MCP_CONTRACT_PREPARE_TOKEN: { text: "missing-type" } },
    [{ name: "MCP_CONTRACT_PREPARE_TOKEN", type: "plain_text" }],
    [{ name: "MCP_OWNER_TOKEN", type: "secret_text" }],
    [{ name: "MCP_CONTRACT_PREPARE_TOKEN", type: "secret_text" },
      { name: "MCP_CONTRACT_PREPARE_TOKEN", type: "secret_text" }],
    [{ name: "MCP_CONTRACT_PREPARE_TOKEN", type: "secret_text" }, null],
    [{ name: "MCP_CONTRACT_PREPARE_TOKEN" }],
    { MCP_CONTRACT_PREPARE_TOKEN: [{ type: "secret_text" }] },
    undefined, null,
  ]) {
    assert.throws(() => verifyVersionSecretBinding({
      ...payload, result: { resources: { bindings } },
    }), /EDGE_CAS_STAGE_VERSION_SECRET_UNVERIFIED/u);
  }
});

test("active release workflows verify canonical CI locally instead of relying on a provider status filter", async () => {
  for (const [file, sha] of [
    ["edge-cas-candidate-stage.yml", "EXPECTED_MAIN_SHA"],
    ["edge-catalog-activate.yml", "EXPECTED_MAIN_SHA"],
    ["edge-catalog-recover-prepare.yml", "EXPECTED_MAIN_SHA"],
    ["release.yml", "SOURCE_COMMIT"],
  ]) {
    const source = await readFile(path.join(base, ".github/workflows", file), "utf8");
    const parsed = YAML.parseDocument(source, { uniqueKeys: true });
    assert.deepEqual(parsed.errors, [], file);
    const steps = Object.values(parsed.toJS().jobs).flatMap(job => job.steps ?? []);
    const guard = steps.find(step => step.run?.includes("gh run list") &&
      step.run.includes("--workflow ci.yml") && step.run.includes("env." + sha));
    assert.ok(guard, file);
    assert.doesNotMatch(guard.run, /--status\s+success/u, file);
    for (const condition of [
      ".headSha == env." + sha, '.headBranch == "main"', '.event == "push"',
      '.status == "completed"', '.conclusion == "success"',
    ]) assert.ok(guard.run.includes(condition), file + ": " + condition);
    assert.ok(guard.run.includes("CI_NOT_VERIFIED"), file);
    assert.match(guard.run, /exit 1/u, file);
  }
});

test("workflow stages ONE immutable version, no deploy, no secrets values, no DO calls", async () => {
  const workflow = await readFile(path.join(base, ".github/workflows/edge-cas-candidate-stage.yml"), "utf8");
  const parsed = YAML.parseDocument(workflow, { uniqueKeys: true });
  assert.deepEqual(parsed.errors, []);
  const yaml = parsed.toJS();
  assert.deepEqual(Object.keys(yaml.on.workflow_dispatch.inputs), [
    "expected_main_sha", "expected_active_deployment_id", "expected_active_version_id",
    "expected_contract_revision", "vm2_rollout_lane", "operation_id",
  ]);
  for (const name of ["expected_active_deployment_id", "expected_active_version_id",
    "expected_contract_revision"]) {
    assert.equal(yaml.on.workflow_dispatch.inputs[name].required, false, name);
  }
  assert.deepEqual(yaml.on.workflow_dispatch.inputs.vm2_rollout_lane.options, ["none", "native", "launch"]);
  assert.equal(yaml.on.workflow_dispatch.inputs.vm2_rollout_lane.default, "none");
  assert.equal(yaml.on.workflow_dispatch.inputs.vm2_rollout_lane.required, false);
  assert.equal(yaml.on.workflow_dispatch.inputs.operation_id.required, true);
  assert.equal(yaml["run-name"], "mcp-edge-stage-${{ inputs.operation_id }}");
  assert.match(workflow, /"mcp-edge-stage-" \+ env\.OPERATION_ID/u);
  assert.equal(yaml.concurrency.group, "public-release-edge");
  assert.equal(yaml.concurrency["cancel-in-progress"], false);
  assert.equal(yaml.jobs.stage.environment, "public-release");
  const steps = yaml.jobs.stage.steps;
  const checkout = steps.filter(s => s.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.length, 1);
  assert.equal(checkout[0].with.ref, "${{ inputs.expected_main_sha }}");
  assert.equal(checkout[0].with["persist-credentials"], false);
  const build = steps.findIndex(s => s.name === "Build Edge package dependencies");
  const check = steps.findIndex(s => s.name === "Validate exact CAS candidate source without network");
  const pre = steps.findIndex(s => s.name === "GET-only Cloudflare CAS and secret prerequisites before upload");
  const upload = steps.findIndex(s => s.id === "upload");
  const verify = steps.findIndex(s => s.id === "verify");
  const pins = steps.findIndex(s => s.id === "pins");
  assert.ok(build >= 0 && build < pins && pins < check && check < pre && pre < upload && upload < verify);
  assert.match(steps[pins].run, /stage-edge-cas-candidate\.mjs pins/u);
  for (const step of [steps[check], steps[pre], steps[upload], steps[verify]]) {
    assert.equal(step.env.EXPECTED_ACTIVE_DEPLOYMENT_ID, "${{ steps.pins.outputs.deployment_id }}");
    assert.equal(step.env.EXPECTED_ACTIVE_VERSION_ID, "${{ steps.pins.outputs.version_id }}");
  }
  assert.equal((workflow.match(/wrangler versions upload/gu) ?? []).length, 1);
  assert.match(steps[upload].run, /wrangler versions upload --strict --keep-vars/u);
  assert.ok(steps[upload].run.includes('--tag "mcp-edge-stage-$EDGE_CAS_STAGE_OPERATION_ID"'));
  assert.doesNotMatch(steps[upload].run, /--preview-alias/u);
  for (const step of [steps[pre], steps[upload], steps[verify]]) {
    assert.equal(step.env.EDGE_CAS_STAGE_OPERATION_ID, "${{ inputs.operation_id }}");
  }
  assert.match(steps[upload].run, /--secrets-file ["']?\$RUNNER_TEMP\/edge-cas-candidate-secrets\.json/u);
  assert.match(steps[upload].run, /stage-edge-cas-candidate\.mjs secret-file/u);
  assert.match(steps[upload].run, /trap .*rm -f.*edge-cas-candidate-secrets\.json/u);
  assert.equal(steps[upload].env.MCP_CONTRACT_PREPARE_TOKEN, "${{ (inputs.vm2_rollout_lane == '' || inputs.vm2_rollout_lane == 'none') && secrets.MCP_CONTRACT_PREPARE_TOKEN || '' }}");
  assert.ok(steps.every((step, index) =>
    index === upload || !JSON.stringify(step).includes("secrets.MCP_CONTRACT_PREPARE_TOKEN")));
  assert.doesNotMatch(steps[upload].run, /set -x|echo.*MCP_CONTRACT_PREPARE_TOKEN|cat .*secrets/u);
  assert.match(steps[upload].run, /stage-edge-cas-candidate\.mjs diagnose/u);
  assert.match(steps[pre].run, /stage-edge-cas-candidate\.mjs before/u);
  assert.match(steps[verify].run, /stage-edge-cas-candidate\.mjs after/u);
  assert.match(workflow, /GITHUB_RUN_ATTEMPT.*"1"/u);
  assert.doesNotMatch(workflow, /wrangler (?:versions deploy|secret put)/u);
  assert.match(steps[check].run, /wrangler deploy[^\n]*--dry-run/u);
  assert.ok(!steps.some(s => s.id !== "upload" && /wrangler versions upload/u.test(s.run ?? "")));
  assert.equal(steps[upload].env.EXPECTED_CONTRACT_REVISION, "${{ steps.pins.outputs.revision }}");
  assert.doesNotMatch(workflow, /\/_internal\/contract-rollout|\/health\b/u);
  assert.doesNotMatch(workflow, /secrets\.MCP_OWNER_TOKEN/u);
});

test("pins: explicit pins pass through, empty pins are read from Cloudflare, never half-given", async () => {
  const D = "11111111-1111-4111-8111-111111111111", V = "22222222-2222-4222-8222-222222222222";
  const creds = { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "t".repeat(40) };
  let reads = 0;
  const read = async (input) => {
    reads++;
    assert.equal(input.accountId, creds.CLOUDFLARE_ACCOUNT_ID);
    return { deploymentId: D, versionId: V };
  };
  assert.deepEqual(await resolvePins({ ...creds, INPUT_ACTIVE_DEPLOYMENT_ID: V, INPUT_ACTIVE_VERSION_ID: D }, { read }),
    { deploymentId: V, versionId: D, revision: CATALOG.targetRevision, source: "input" });
  assert.equal(reads, 0);
  assert.deepEqual(await resolvePins({ ...creds, INPUT_ACTIVE_DEPLOYMENT_ID: "", INPUT_ACTIVE_VERSION_ID: "" }, { read }),
    { deploymentId: D, versionId: V, revision: CATALOG.targetRevision, source: "cloudflare" });
  assert.equal(reads, 1);
  await assert.rejects(resolvePins({ ...creds, INPUT_ACTIVE_DEPLOYMENT_ID: D }, { read }), /EDGE_CAS_STAGE_PIN_INPUT_INVALID/u);
  await assert.rejects(resolvePins({ ...creds, INPUT_CONTRACT_REVISION: "f".repeat(64) }, { read }),
    /EDGE_CAS_STAGE_PIN_REVISION_INVALID/u);
  await assert.rejects(resolvePins({}, { read }), /EDGE_CAS_STAGE_READ_CREDENTIAL_UNAVAILABLE/u);
  await assert.rejects(resolvePins(creds, { read: async () => { throw new Error("cf body"); } }),
    /EDGE_CAS_STAGE_PIN_READ_FAILED/u);
});

const operationId="12345678-1234-4abc-8def-1234567890ab",tag=operationTag(operationId);
const v=(n,t)=>({id:"abcdef12-1234-4abc-8def-"+String(n).padStart(12,"0"),...(t?{annotations:{"workers/tag":t}}:{})});
const unrelated=v(2,"ordinary"),alias={...v(3),preview_alias:tag,annotations:{"workers/message":tag}},wanted=v(4,tag),duplicate=v(5,tag);
const read=(items)=>async url=>{if(!url.startsWith("https://api.cloudflare.com/client/v4/accounts/"+"e".repeat(32)+"/workers/workers/mcp-access-stack/versions?"))throw Error("URL unexpected");const m=url.match(/page=(\d+)&per_page=(\d+)$/),page=+m[1],per_page=+m[2];return {success:true,result:items.slice((page-1)*per_page,page*per_page),result_info:{page,per_page,total_count:items.length,total_pages:Math.max(1,Math.ceil(items.length/per_page))}};};
const noMetadata=f=>async url=>{const data=await f(url);delete data.result_info;return data;};
const cases=[
 ["before/0, alias and message ignored",[unrelated,alias],null,null],
 ["unrelated write and candidate on page 2",[unrelated,alias,wanted],wanted.id,null],
 ["zero after upload",[unrelated,alias],wanted.id,"CANDIDATE_NOT_OBSERVED"],
 ["two same-tag versions across pages",[wanted,alias,unrelated,duplicate],wanted.id,"MULTIPLE_CANDIDATES"],
 ["receipt ID disagrees",[unrelated,alias,wanted],duplicate.id,"RECEIPT_MISMATCH"],
 ["before tag already exists",[unrelated,wanted],null,"TAG_ALREADY_USED"],
 ["duplicate provider page rows",[unrelated,alias,wanted,unrelated],wanted.id,"DUPLICATE_ID"],
 ["list cap exceeded",[unrelated,alias,wanted,duplicate,v(6)],wanted.id,"INVENTORY_CAP"],
 ["metadata-free pagination reaches explicit sentinel",[unrelated,alias,wanted],wanted.id,null,noMetadata],
 ["partial metadata with no total_pages",[unrelated,alias,wanted],wanted.id,null,f=>async url=>{const data=await f(url);delete data.result_info.total_pages;return data;}],
 ["initial empty page is not evidence for the active Worker",[],null,"INVENTORY_EMPTY",noMetadata],
 ["active version absent from otherwise stable inventory",[alias,wanted],wanted.id,"ACTIVE_VERSION_NOT_OBSERVED",noMetadata],
 ["metadata-free list cap",[unrelated,alias,wanted,duplicate,v(6)],null,"INVENTORY_CAP",noMetadata],
 ["metadata-free repeated page",[unrelated,alias,wanted],wanted.id,"DUPLICATE_ID",f=>async url=>noMetadata(f)(url.replace(/page=\d+&/u,"page=1&"))],
 ["optional reported totals must agree with observed inventory",[unrelated,alias,wanted],wanted.id,"INVENTORY_TOTAL_MISMATCH",f=>async url=>{const data=await f(url);data.result_info.total_count=6;return data;}],
 ["metadata-free short page is not termination",[unrelated,alias,wanted],wanted.id,null,f=>async url=>{
   const page=Number(url.match(/page=(\d+)&/u)[1]);const pages=[[unrelated],[alias,wanted],[]];
   return {success:true,result:pages[page-1]};
 }],
 ["reported page must match request",[unrelated,alias,wanted],wanted.id,"INVENTORY_METADATA_INVALID",f=>async url=>{
   const data=await f(url);data.result_info.page=999;return data;
 }],
 ["reported page total must be numeric",[unrelated,alias,wanted],wanted.id,"INVENTORY_METADATA_INVALID",f=>async url=>{
   const data=await f(url);data.result_info.total_count="3";return data;
 }],
 ["missing result is not an empty sentinel",[unrelated,alias,wanted],wanted.id,"INVENTORY_FORMAT_INVALID",f=>async url=>{
   const data=await noMetadata(f)(url);if(data.result.length===0) delete data.result;return data;
 }],
 ["page totals move mid-scan",[unrelated,alias,wanted],wanted.id,"INVENTORY_MOVED",f=>async url=>url.includes("?page=2&")?read([unrelated,alias,wanted,duplicate])(url):f(url)],
 ["first page changes during scan",[unrelated,alias,wanted],wanted.id,"INVENTORY_MOVED",f=>{let times=0;return async url=>{const data=await f(url);if(url.includes("?page=1&")&&++times===2)data.result=[duplicate,alias];return data;};}],
 ["busy legacy result.items shape rejected",[wanted],wanted.id,"INVENTORY_FORMAT_INVALID",f=>async url=>{const data=await f(url);data.result={items:data.result};return data;}],
 ["invalid page length",[unrelated,alias,wanted],wanted.id,"INVENTORY_PAGE_LENGTH",f=>async url=>{const data=await f(url);data.result_info.count=data.result.length+1;return data;}],
 ["late duplicate after initially stable full sweep",[wanted,alias,unrelated],wanted.id,"INVENTORY_MOVED",f=>{let page1=0;return async url=>{if(url.includes("?page=1&"))page1++;return page1>2?read([wanted,alias,unrelated,duplicate])(url):f(url);};}],
 ["prefix is not exact tag",[unrelated,v(9,tag+"-suffix")],wanted.id,"CANDIDATE_NOT_OBSERVED"],
];

for(const [name,items,expectId,expectedError,mangle] of cases) {
  test("operation tag: "+name, async () => {
    const args={accountId:"e".repeat(32),operationId,requiredActiveVersionId:unrelated.id,expectedVersionId:expectId,perPage:2,maxPages:2,readPage:mangle?mangle(read(items)):read(items)};
    if(expectedError!==null) {
      await assert.rejects(verifyOperationVersions(args), {message:"EDGE_CAS_STAGE_OPERATION_"+expectedError});
    } else {
      assert.deepEqual(await verifyOperationVersions(args), expectId===null?{count:0}:{count:1,versionId:expectId});
    }
  });
}
test("operation tag transport only sends GET to the fixed Worker path and projects safe identity", async () => {
  const token="fixture-token-not-a-secret";
  const mock=read([unrelated,wanted]);
  let calls=0;
  const result=await readCloudflareOperationVersions({accountId:"e".repeat(32),token,operationId,requiredActiveVersionId:unrelated.id,expectedVersionId:wanted.id},
    {sleep:async()=>{},fetchImpl:async (url,opts)=>{
      calls++; assert.equal(opts.method,"GET"); assert.equal(opts.redirect,"error");
      assert.equal(opts.headers.authorization,"Bearer "+token);
      assert.match(url,/\/workers\/workers\/mcp-access-stack\/versions\?/u);
      const response=await mock(url);
      return Response.json(response);
    }});
  assert.deepEqual(result,{count:1,versionId:wanted.id});
  assert.equal(calls,6);
});
test("operation tag transport refuses forbidden and malformed without including provider data", async () => {
  const args={accountId:"e".repeat(32),token:"fixture-token-not-a-secret",operationId,requiredActiveVersionId:unrelated.id,expectedVersionId:wanted.id};
  await assert.rejects(readCloudflareOperationVersions(args,{fetchImpl:async()=>new Response("service-data-not-for-logs",{status:403})}),
    {message:"EDGE_CAS_STAGE_OPERATION_INVENTORY_FORBIDDEN"});
  await assert.rejects(readCloudflareOperationVersions(args,{fetchImpl:async()=>new Response("service-data-not-for-logs")}),
    {message:"EDGE_CAS_STAGE_OPERATION_INVENTORY_INVALID_JSON"});
});

test("candidate runtime must match the exact configured request signal opt-in locally and on immutable GET", async () => {
  const runtimePlan = { compatibilityDate: "2026-08-17", previousFlags: [], addedFlag: "enable_request_signal",
    previousRevision: "1".repeat(64), targetRevision: "2".repeat(64) };
  const catalog = { ...CATALOG, previousRevision: runtimePlan.previousRevision, targetRevision: runtimePlan.targetRevision,
    plannedPlainVarAddition: undefined, plannedRequestSignalOptIn: runtimePlan };
  const source = JSON.stringify({ contractRevision: runtimePlan.targetRevision, toolCount: catalog.targetToolCount });
  const runtime = { compatibility_date: runtimePlan.compatibilityDate, compatibility_flags: [runtimePlan.addedFlag] };
  assert.equal(verifyLocalCandidate({ ...config, ...runtime }, source, runtimePlan.targetRevision, catalog), runtimePlan.targetRevision);
  const id = "9a4d7ba4-7cdf-42b8-aab6-ab700ea855f8";
  const input = { accountId: "c".repeat(32), token: "synthetic-token-only" };
  const read = (value) => immutableVersion(input, id, {
    runtimePlan,
    fetchImpl: async (url, opts) => {
      assert.equal(opts.method, "GET");
      assert.ok(url.endsWith("/versions/" + id));
      return new Response(JSON.stringify({ success: true, result: { id, resources: {
        script: { etag: "a".repeat(32) }, script_runtime: value,
        bindings: { MCP_CONTRACT_PREPARE_TOKEN: { type: "secret_text" } },
      } } }));
    },
    sleep: async () => assert.fail("runtime drift must not retry a read or an upload"),
  });
  assert.equal(await read(runtime), id);
  for (const bad of [
    undefined, { ...runtime, compatibility_flags: undefined },
    { ...runtime, compatibility_flags: [] },
    { ...runtime, compatibility_flags: [runtimePlan.addedFlag, "request_signal_passthrough"] },
    { ...runtime, compatibility_flags: [runtimePlan.addedFlag, runtimePlan.addedFlag] },
    { ...runtime, compatibility_date: "2026-08-18" },
  ]) await assert.rejects(read(bad), /EDGE_CAS_STAGE_VERSION_RUNTIME_UNVERIFIED/u);
  assert.throws(() => verifyLocalCandidate({ ...config, ...runtime, compatibility_flags: [] },
    source, runtimePlan.targetRevision, catalog), /EDGE_CAS_STAGE_CONFIG_DRIFT/u);
});
