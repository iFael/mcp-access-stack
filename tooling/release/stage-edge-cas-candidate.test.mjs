import "./edge-vm2-recovery-metadata.test.mjs";
import { expectedVm2BindingDelta } from "./edge-vm2-recovery-metadata.mjs";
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
  resolvePins, classifyVersionLookupStatus, immutableVersion, stagePublisherConfig,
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
import { CATALOG, deployOnce, prepareOnce } from "./activate-edge-catalog.mjs";
import { compareWorkerVersions } from "./compare-cloudflare-worker-versions.mjs";
import { readArtifactAcquisitionReceipt } from "./vm2-native-rotation-witness.mjs";

const deployment = "10535ed8-c51b-418e-a387-3cf9ba8fde82";
const version = "7b536d5f-8afb-4da0-927e-44cf6e23b6d6";
const revision = CATALOG.targetRevision;
const nonTargetRevision = CATALOG.previousRevision !== revision
  ? CATALOG.previousRevision : ["0", "1"].map(digit => digit.repeat(64)).find(value => value !== revision);
const base = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const config = JSON.parse(await readFile(path.join(base, "services/mcp-edge-gateway/wrangler.jsonc"), "utf8"));
const manifest = await readFile(path.join(base, "services/mcp-edge-gateway/src/generated/mcp-tool-manifest.ts"), "utf8");


test("accepts the exact VM2 acquisition receipt only for the generated catalog revision", () => {
  const locator = {sourceCommit:"a".repeat(40)};
  const artifact = {repositoryId:"1379020190",sourceCommit:locator.sourceCommit,archiveLength:123456,
    archiveSha256:"b".repeat(64),manifestSha256:"c".repeat(64),bundleSha256:"d".repeat(64),
    runId:"12345",runAttempt:1,artifactId:"67890"};
  // The protected Edge acquisition route returns this exact root/relay shape.
  const reply = {version:1,status:"candidate-verified-off",
    operationId:"11111111-2222-4333-8444-555555555557",planSha256:"e".repeat(64),artifact,
    catalogContractRevision:revision,candidate:"candidate-"+locator.sourceCommit+"-"+artifact.archiveSha256.slice(0,16)};
  const read = value => readArtifactAcquisitionReceipt(value,locator,artifact,revision);
  assert.deepEqual(read(reply),{operationId:reply.operationId,planSha256:reply.planSha256});
  const {catalogContractRevision: _required, ...missing} = reply;
  for (const value of [missing, {...reply,catalogContractRevision:nonTargetRevision}, {...reply,extra:true}]) {
    assert.throws(() => read(value), /EDGE_VM2_ROTATION_WITNESS_UNVERIFIED/u);
  }
});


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
    "expected_contract_revision", "vm2_rollout_lane", "vm2_native_rotation", "vm2_acquire_only", "operation_id",
  ]);
  for (const name of ["expected_active_deployment_id", "expected_active_version_id",
    "expected_contract_revision"]) {
    assert.equal(yaml.on.workflow_dispatch.inputs[name].required, false, name);
  }
  assert.deepEqual(yaml.on.workflow_dispatch.inputs.vm2_rollout_lane.options, ["none", "native", "launch", "preserve","recovery-observe","recovery-preserve","recovery-terminal","recovery-placement"]);
  assert.equal(yaml.on.workflow_dispatch.inputs.vm2_rollout_lane.default, "none");
  assert.equal(yaml.on.workflow_dispatch.inputs.vm2_rollout_lane.required, false);
  const acquisitionInput=yaml.on.workflow_dispatch.inputs.vm2_acquire_only;
  assert.equal(acquisitionInput.required,false);
  assert.equal(acquisitionInput.default,false);
  assert.equal(acquisitionInput.type,"boolean");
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
  const preserveDryRun = steps.findIndex(s => s.name === "Dry-run the exact recovery preservation configuration");
  const upload = steps.findIndex(s => s.id === "upload");
  const verify = steps.findIndex(s => s.id === "verify");
  const pins = steps.findIndex(s => s.id === "pins");
  const terminal=steps.findIndex(s=>s.name==="Read exact recovery terminal without Edge write or launch");
  const acquire=steps.findIndex(s=>s.name==="Acquire official signed artifact without Edge write or installation");
  assert.ok(build >= 0 && build < pins && pins < check && check < pre && pre < acquire && acquire < upload && upload < verify);
  assert.ok(pre < preserveDryRun && preserveDryRun < upload);
  assert.equal(steps[preserveDryRun].if, "${{ inputs.vm2_rollout_lane == 'recovery-preserve' }}");
  assert.match(steps[preserveDryRun].run, /--config services\/mcp-edge-gateway\/edge-vm2-launch-guarded\.json --dry-run/u);
  assert.match(steps[upload].run, /== recovery-preserve \]\]; then\s+node tooling\/release\/stage-edge-cas-candidate\.mjs preserve-upload-check\s+fi\s+if ! npx wrangler versions upload/u);
  assert.ok(terminal>acquire&&terminal<upload);
  assert.equal(steps[terminal].if,"${{ inputs.vm2_rollout_lane == 'recovery-terminal' }}");
  assert.doesNotMatch(steps[terminal].run,/wrangler|secret-file|--install|systemctl|sudo/u);
  assert.equal(steps[acquire].if,"${{ inputs.vm2_acquire_only }}");
  assert.equal(steps[upload].if,"${{ !inputs.vm2_acquire_only && inputs.vm2_rollout_lane != 'recovery-terminal' }}");
  assert.equal(steps[verify].if,"${{ !inputs.vm2_acquire_only && inputs.vm2_rollout_lane != 'recovery-terminal' }}");
  assert.equal(steps.find(s=>s.name==="Return immutable version ID, NOT a traffic deployment").if,
    "${{ steps.verify.outcome == 'success' }}");
  assert.match(steps[acquire].run,/await acquireStageNativeArtifact\(process.env\)/u);
  assert.doesNotMatch(steps[acquire].run,/wrangler|secret-file|--install|systemctl|sudo/u);
  assert.ok(!Object.values(steps[acquire].env).some(v=>/secrets\.MCP_/u.test(v)));
  const guard=yaml.jobs.preflight.steps.find(s=>s.env?.EDGE_VM2_ACQUIRE_ONLY);
  assert.ok(guard);
  assert.equal(guard.env.EDGE_VM2_ACQUIRE_ONLY,"${{ inputs.vm2_acquire_only }}");
  assert.ok(guard.run.includes('[[ "$EDGE_VM2_ACQUIRE_ONLY" == false || ( "$EDGE_VM2_ACQUIRE_ONLY" == true && "$EDGE_VM2_NATIVE_ROTATION" == true && "$EDGE_VM2_ROLLOUT_LANE" == native ) ]]'));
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
  assert.match(steps[upload].run, /if \[\[ "\$EDGE_VM2_ROLLOUT_LANE" != preserve && "\$EDGE_VM2_ROLLOUT_LANE" != recovery-observe && "\$EDGE_VM2_ROLLOUT_LANE" != recovery-preserve \]\]; then\n\s+trap .*?\n\s+#.*?\n\s+node tooling\/release\/stage-edge-cas-candidate\.mjs secret-file\n\s+secret_args=\(--secrets-file .*?\)\n[ \t]*fi/u);
  assert.ok(steps[upload].run.includes('"${secret_args[@]}"'));
  assert.match(guard.run,/preserve\|recovery-observe\|recovery-preserve\|recovery-terminal\|recovery-placement\)\n\s+\[\[ "\$EXPECTED_ACTIVE_DEPLOYMENT_ID" =~ \$uuid && "\$EXPECTED_ACTIVE_VERSION_ID" =~ \$uuid \]\]\n\s+\[\[ "\$EXPECTED_CONTRACT_REVISION" =~ \^\[a-f0-9\]\{64\}\$ \]\]/u);
  for (const [name, expression] of Object.entries(steps[upload].env)) {
    if (/^MCP_(?:CONTRACT_PREPARE_TOKEN|BROWSER_ONLY_|VM2_(?:HOST_LAUNCH_POLICY|LAUNCH_))/.test(name)) {
      assert.doesNotMatch(expression, /'preserve'/u);
    }
  }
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
 ["provider error blocks staging even on a successful HTTP status",[unrelated],null,"INVENTORY_ERRORS",
   f=>async url=>({...await f(url),errors:[{message:"private"}]})],
 ["unexpected error object blocks activation",[unrelated,wanted],wanted.id,"INVENTORY_ERRORS",
   f=>async url=>({...await f(url),errors:{}})],
 ["error on the last empty page blocks the operation",[unrelated],null,"INVENTORY_ERRORS",
   f=>async url=>({...await f(url),errors:url.includes("?page=2&")?[{}]:[]})],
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

import { generateKeyPairSync, createHash } from "node:crypto";
import { readVm2NativeStageSecrets, readVm2LaunchStageSecrets, readVm2NativeRotationStageSecrets } from "./edge-vm2-launch-rollout.mjs";
const vm2Now = 1797970000000;
const vm2Source = "1".repeat(40), vm2Archive = "2".repeat(64), vm2Catalog = "3".repeat(64);
function nativeVm2Fixture() {
  const spki = generateKeyPairSync("ed25519").publicKey.export({type:"spki",format:"der"});
  const fingerprint = createHash("sha256").update(spki).digest("hex");
  const slot = {
    version:1, revision:1, ownerUserId:"usr_00000000-0000-4000-8000-000000000001",
    registrationId:"brg_00000000-0000-4000-8000-000000000002",
    runtimeId:"rt_00000000-0000-4000-8000-000000000003"
  };
  const expires = new Date(vm2Now + 120000).toISOString();
  const ingress = {
    version:1, enabled:true, slotId:"auxiliary", purpose:"browser-only", slotRevision:slot.revision,
    ownerUserId:slot.ownerUserId, registrationId:slot.registrationId, runtimeId:slot.runtimeId,
    audience:"https://mcp-access-stack.rafaeldamasio77.workers.dev/connector",
    enrollmentOperationId:"00000000-0000-4000-8000-000000000004", keyVersion:1,
    keyFingerprint:fingerprint, ingressSha256:"4".repeat(64), expiresAt:expires
  };
  const policy = {version:2,scope:"personal-public-https-v1",revision:1,
    clientId:"test-native-client",redirectUri:"https://example.com/oauth",profileId:"test-profile",
    sourceCommit:vm2Source,archiveSha256:vm2Archive,catalogContractRevision:vm2Catalog};
  const env = {GITHUB_SHA:vm2Source,MCP_BROWSER_ONLY_AUX_SLOT:JSON.stringify(slot),
    MCP_BROWSER_ONLY_PROTECTED_INGRESS:JSON.stringify(ingress),
    MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT:expires,
    MCP_BROWSER_ONLY_ENROLLMENT_PUBLIC_SPKI:spki.toString("hex"),
    MCP_BROWSER_ONLY_WATCH_PROFILE_ID:policy.profileId,
    MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY:JSON.stringify(policy)};
  const options={clock:()=>vm2Now,readClient:()=>true,expectedCatalogRevision:vm2Catalog};
  return {env,policy,options};
}
test("native VM2 rollout accepts exact V2 owner scope without legacy sites", async () => {
  const {env,policy,options}=nativeVm2Fixture();
  const result=await readVm2NativeStageSecrets(env,options);
  assert.equal(Object.keys(result).length,6);
  assert.equal(result.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY,JSON.stringify(policy));
  for(const mutant of [{...policy,sites:[]},{...policy,profileId:"wrong"},{...policy,sourceCommit:"a".repeat(40)},
    {...policy,catalogContractRevision:"a".repeat(64)},{...policy,installGrantSha256:"f".repeat(64)}]){
    await assert.rejects(readVm2NativeStageSecrets({...env,MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY:JSON.stringify(mutant)},options));
  }
  // The V1 contract and explicit site rules are unaffected.
  const old={version:1,revision:1,clientId:policy.clientId,redirectUri:policy.redirectUri,
    sites:[{siteId:"wiki",origin:"https://example.com"}]};
  assert.equal((await readVm2NativeStageSecrets({...env,MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY:JSON.stringify(old)},options))
    .MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY,JSON.stringify(old));
});
test("native release transition requires independently authenticated exact signed package and install grant evidence", async () => {
  const {env,policy,options}=nativeVm2Fixture();
  const artifact={repositoryId:"1379020190",sourceCommit:vm2Source,archiveLength:12,archiveSha256:vm2Archive,
    manifestSha256:"5".repeat(64),bundleSha256:"6".repeat(64),runId:"123",runAttempt:1,artifactId:"456"};
  const installGrantSha256="7".repeat(64);
  const next={...policy,approvedArtifact:artifact,installGrantSha256};
  const e={...env,MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY:JSON.stringify(next)};
  await assert.rejects(readVm2NativeStageSecrets(e,options),/NATIVE_RELEASE_WITNESS_UNVERIFIED/u);
  await assert.rejects(readVm2NativeStageSecrets(e,{...options,readReleaseWitness:()=>({approvedArtifact:{...artifact,artifactId:"999"},installGrantSha256})}),/NATIVE_RELEASE_WITNESS_UNVERIFIED/u);
  assert.equal((await readVm2NativeStageSecrets(e,{...options,readReleaseWitness:()=>({approvedArtifact:artifact,installGrantSha256})}))
    .MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY,JSON.stringify(next));
  await assert.rejects(readVm2NativeStageSecrets({...e,MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY:JSON.stringify({...next,approvedArtifact:{...artifact,runAttempt:2}})},
    {...options,readReleaseWitness:()=>({approvedArtifact:artifact,installGrantSha256})}));
});
test("native launch V2 pins source and positive consent time without an expiry field; V1 still expires", async () => {
  const binding={sourceCommit:vm2Source,browserProfile:"personal-public-https-v1"};
  const policy={version:2,enabled:true,policyRevision:1,binding,notBeforeMs:vm2Now-1000};
  const env={GITHUB_SHA:vm2Source, MCP_VM2_HOST_LAUNCH_POLICY:JSON.stringify(policy),
    MCP_VM2_LAUNCH_RELAY_TOKEN_SHA256:"a".repeat(64),
    MCP_VM2_LAUNCH_SIGNER_TOKEN:"A".repeat(43),MCP_VM2_LAUNCH_AUTHORITY_TOKEN:"B".repeat(43)};
  const readBootAuthority=value=>value.version===2?value:null;
  const readAuthority=value=>value.version===1?value:null;
  const opts={clock:()=>vm2Now,readBootAuthority,readAuthority};
  assert.equal((await readVm2LaunchStageSecrets(env,opts)).MCP_VM2_HOST_LAUNCH_POLICY,JSON.stringify(policy));
  for(const mutant of [{...policy,notBeforeMs:vm2Now+1},{...policy,notBeforeMs:0},
    {...policy,expiresAtMs:vm2Now+100000},{...policy,binding:{...binding,sourceCommit:"a".repeat(40)}}]){
    await assert.rejects(readVm2LaunchStageSecrets({...env,MCP_VM2_HOST_LAUNCH_POLICY:JSON.stringify(mutant)},opts));
  }
  const legacy={...policy,version:1,expiresAtMs:vm2Now+120000};
  assert.equal((await readVm2LaunchStageSecrets({...env,MCP_VM2_HOST_LAUNCH_POLICY:JSON.stringify(legacy)},opts))
    .MCP_VM2_HOST_LAUNCH_POLICY,JSON.stringify(legacy));
  await assert.rejects(readVm2LaunchStageSecrets({...env,MCP_VM2_HOST_LAUNCH_POLICY:JSON.stringify({...legacy,expiresAtMs:vm2Now+60000})},opts));
});

test("rotation reads both protected policies together from independently verified authority and exact install binding", async () => {
  const {env,policy,options}=nativeVm2Fixture();
  const slot=JSON.parse(env.MCP_BROWSER_ONLY_AUX_SLOT);
  const ingress=JSON.parse(env.MCP_BROWSER_ONLY_PROTECTED_INGRESS);
  const artifact={repositoryId:"1379020190",sourceCommit:vm2Source,archiveLength:12,archiveSha256:vm2Archive,
    manifestSha256:"5".repeat(64),bundleSha256:"6".repeat(64),runId:"123",runAttempt:1,artifactId:"456"};
  const installGrantSha256="7".repeat(64);
  const next={...policy,approvedArtifact:artifact,installGrantSha256};
  const binding={slotId:"auxiliary",slotRevision:slot.revision,ownerUserId:slot.ownerUserId,
    registrationId:slot.registrationId,runtimeId:slot.runtimeId,keyFingerprint:ingress.keyFingerprint,
    mcpClientId:policy.clientId,profileId:policy.profileId,sourceCommit:vm2Source,archiveSha256:vm2Archive,
    launcherSha256:"8".repeat(64),unitSha256:"9".repeat(64),browserProfile:"personal-public-https-v1"};
  const boot={version:2,enabled:true,policyRevision:policy.revision,binding,notBeforeMs:vm2Now-1000};
  const stage={...env,MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY:JSON.stringify(next),
    MCP_VM2_HOST_LAUNCH_POLICY:JSON.stringify(boot),MCP_VM2_LAUNCH_RELAY_TOKEN_SHA256:"a".repeat(64),
    MCP_VM2_LAUNCH_SIGNER_TOKEN:"A".repeat(43),MCP_VM2_LAUNCH_AUTHORITY_TOKEN:"B".repeat(43),
    EXPECTED_ACTIVE_DEPLOYMENT_ID:"00000000-0000-4000-8000-000000000005",
    EXPECTED_ACTIVE_VERSION_ID:"00000000-0000-4000-8000-000000000006"};
  const consent={version:1,state:"approved",operationId:"00000000-0000-4000-8000-000000000007",revision:2,
    facts:{ownerUserId:slot.ownerUserId,registrationId:slot.registrationId,runtimeId:slot.runtimeId,
      slotRevision:slot.revision,keyFingerprint:ingress.keyFingerprint,enrollmentOperationId:ingress.enrollmentOperationId,
      credentialVersion:"01",clientId:policy.clientId,redirectUri:policy.redirectUri,profileId:policy.profileId,
      scope:policy.scope,policyRevision:policy.revision},decidedAtMs:vm2Now-2000,observedAtMs:boot.notBeforeMs};
  const witness={approvedArtifact:artifact,installGrantSha256,catalogContractRevision:vm2Catalog,
    installedBinding:binding,consent,activeDeploymentId:stage.EXPECTED_ACTIVE_DEPLOYMENT_ID,
    activeVersionId:stage.EXPECTED_ACTIVE_VERSION_ID};
  const baseOpts={...options,readBootAuthority:v=>v.version===2?v:null};
  await assert.rejects(readVm2NativeRotationStageSecrets(stage,baseOpts),/ROTATION_WITNESS_UNVERIFIED/u);
  const result=await readVm2NativeRotationStageSecrets(stage,{...baseOpts,readRotationWitness:()=>witness});
  assert.equal(Object.keys(result).length,10);
  const priorSource="a".repeat(40),priorArchive="b".repeat(64);
  const prior={...stage,MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY:JSON.stringify({...policy,
    sourceCommit:priorSource,archiveSha256:priorArchive,catalogContractRevision:"c".repeat(64)}),
    MCP_VM2_HOST_LAUNCH_POLICY:JSON.stringify({...boot,binding:{...binding,sourceCommit:priorSource,
      archiveSha256:priorArchive,launcherSha256:"d".repeat(64),unitSha256:"e".repeat(64)}})};
  const derived=await readVm2NativeRotationStageSecrets(prior,{...baseOpts,readRotationWitness:locator=>{
    assert.equal(locator.sourceCommit,vm2Source);
    assert.equal(locator.artifactId,undefined);
    return witness;
  }});
  assert.equal(derived.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY,JSON.stringify(next));
  assert.equal(derived.MCP_VM2_HOST_LAUNCH_POLICY,JSON.stringify(boot));
  await assert.rejects(readVm2NativeRotationStageSecrets(prior,{...baseOpts,readRotationWitness:()=>({...witness,
    installedBinding:{...binding,ownerUserId:"usr_other"}})}));
  for(const invalid of [{...witness,activeVersionId:stage.EXPECTED_ACTIVE_DEPLOYMENT_ID},
    {...witness,consent:{...consent,observedAtMs:vm2Now-1}},
    {...witness,consent:{...consent,state:"revoked"}},
    {...witness,installedBinding:{...binding,launcherSha256:"0".repeat(64)}},
    {...witness,approvedArtifact:{...artifact,artifactId:"999"}}]){
    await assert.rejects(readVm2NativeRotationStageSecrets(stage,{...baseOpts,readRotationWitness:()=>invalid}));
  }
});

import { guardedVm2LaunchConfig, observeVm2LaunchBindingDelta, observeVm2LaunchSourceBindings, vm2NativeRotation } from "./edge-vm2-launch-rollout.mjs";
import { rotationReceiptRequest, readRotationReceipt, witnessCommitment, identityTokenRequestUrl, verifyVm2AutomationJob } from "./vm2-native-rotation-witness.mjs";

test("rotation is an explicit native-only mode with both complete binding sets and no metadata drift", () => {
  assert.equal(vm2NativeRotation({EDGE_VM2_ROLLOUT_LANE:"native",EDGE_VM2_NATIVE_ROTATION:"true"}),true);
  assert.equal(vm2NativeRotation({EDGE_VM2_ROLLOUT_LANE:"native"}),false);
  assert.throws(()=>vm2NativeRotation({EDGE_VM2_ROLLOUT_LANE:"launch",EDGE_VM2_NATIVE_ROTATION:"true"}));
  const base={main:"src/index.ts",vars:{base:"yes"},secrets:{required:["MCP_CONTRACT_PREPARE_TOKEN"]}};
  const cfg=guardedVm2LaunchConfig(base,"/tmp/wrangler.jsonc","native",true);
  assert.equal(cfg.secrets.required.length,11);
  assert.equal(cfg.services[0].service,"mcp-vm2-launch-signer");
  const bindings=Object.fromEntries(cfg.secrets.required.map(name=>[name,{type:"secret_text"}]));
  for(const [name,text] of Object.entries(cfg.vars)) bindings[name]={type:"plain_text",text};
  bindings.MCP_VM2_LAUNCH_SIGNER={type:"service",service:"mcp-vm2-launch-signer"};
  assert.equal(observeVm2LaunchSourceBindings(bindings,"native",true),"ready");
  assert.equal(observeVm2LaunchBindingDelta(bindings,bindings,"native",true),"unchanged");
  assert.equal(observeVm2LaunchSourceBindings(bindings,"native"),"unverified");
  const missing={...bindings};delete missing.MCP_VM2_HOST_LAUNCH_POLICY;
  assert.equal(observeVm2LaunchBindingDelta(bindings,missing,"native",true),"unverified");
  assert.equal(observeVm2LaunchBindingDelta(bindings,{...bindings,base:{type:"plain_text",text:"bad"}},"native",true),"different");
});

test("rotation OIDC request binds exact protected workflow, operation and artifact locators; no redirect or mismatched receipt", async () => {
  const env={GITHUB_REPOSITORY:"iFael/mcp-access-stack",GITHUB_REPOSITORY_ID:"1379020190",
    GITHUB_REF:"refs/heads/main",GITHUB_REF_PROTECTED:"true",GITHUB_RUN_ATTEMPT:"1",
    GITHUB_EVENT_NAME:"workflow_dispatch",GITHUB_WORKFLOW_SHA:vm2Source,GITHUB_SHA:vm2Source,
    GITHUB_WORKFLOW_REF:"iFael/mcp-access-stack/.github/workflows/edge-cas-candidate-stage.yml@refs/heads/main",
    GITHUB_RUN_ID:"111",EDGE_CAS_STAGE_OPERATION_ID:"00000000-0000-4000-8000-000000000001",
    EXPECTED_ACTIVE_DEPLOYMENT_ID:"00000000-0000-4000-8000-000000000002",
    EXPECTED_ACTIVE_VERSION_ID:"00000000-0000-4000-8000-000000000003",
    ACTIONS_ID_TOKEN_REQUEST_URL:"https://pipelines.actions.githubusercontent.com/request",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN:"r".repeat(40)};
  const locator={sourceCommit:vm2Source,runId:"222",artifactId:"333",
    activeDeploymentId:env.EXPECTED_ACTIVE_DEPLOYMENT_ID,activeVersionId:env.EXPECTED_ACTIVE_VERSION_ID};
  const nonce="00000000-0000-4000-8000-000000000004";
  const evidence={deploymentObservation:{activeDeploymentId:locator.activeDeploymentId,activeVersionId:locator.activeVersionId,
    candidateVersionId:null,observedAtMs:Date.now(),apiEvidenceSha256:"a".repeat(64)}};
  const expected=rotationReceiptRequest(env,locator,"stage",nonce,evidence);
  assert.throws(()=>rotationReceiptRequest(env,{...locator,artifactId:locator.artifactId+"!"},"stage",nonce,evidence));
  assert.throws(()=>rotationReceiptRequest(env,locator,"stage",nonce));
  assert.throws(()=>rotationReceiptRequest(env,locator,"stage",nonce,{deploymentObservation:{...evidence.deploymentObservation,observedAtMs:Date.now()-61000}}));
  assert.throws(()=>rotationReceiptRequest(env,locator,"stage",nonce,{deploymentObservation:{...evidence.deploymentObservation,activeVersionId:nonce}}));
  const witness={approvedArtifact:{},installGrantSha256:"x",catalogContractRevision:"y",installedBinding:{},consent:{},
    activeDeploymentId:locator.activeDeploymentId,activeVersionId:locator.activeVersionId};
  const responses = [];
  const fetchImpl=async(url,opts)=>{
    assert.equal(opts.redirect,"error");
    responses.push(String(url));
    if (responses.length===1) {
      const audience=new URL(url).searchParams.get("audience");
      assert.equal(audience,"mcp-vm2-native-rotation-receipt:v1:"+createHash("sha256").update(JSON.stringify(expected)).digest("hex"));
      return Response.json({value:"t".repeat(40)});
    }
    assert.equal(String(url),"https://mcp-access-stack.rafaeldamasio77.workers.dev/internal/vm2-native/v1/rotation-receipt");
    assert.equal(opts.body,JSON.stringify(expected));
    return Response.json({version:1,request:expected,witness});
  };
  assert.deepEqual(await readRotationReceipt(env,locator,"stage",{fetchImpl,nonce,evidence}),witness);
  assert.equal(responses.length,2);
  assert.equal(witnessCommitment(witness),witnessCommitment({...witness,approvedArtifact:{}}));
  await assert.rejects(readRotationReceipt({...env,GITHUB_REF_PROTECTED:"false"},locator,"stage",{
    fetchImpl:()=>{throw new Error("must not make network request")},nonce,evidence}));
  let count=0;
  await assert.rejects(readRotationReceipt(env,locator,"stage",{nonce,evidence,fetchImpl:async()=>++count===1?
    Response.json({value:"t".repeat(40)}):Response.json({version:1,request:{...expected,nonce:"wrong"},witness})}));
});

import {readVm2AutomationBindings,vm2AutomationCommitment} from "./edge-vm2-launch-rollout.mjs";
test("one-time protected launch adds exact automation policy; rotation only preserves",()=>{
  const env={EDGE_VM2_ROLLOUT_LANE:"launch",MCP_VM2_AUTOMATION_BOOTSTRAP_ENABLED:"true",
    MCP_VM2_NATIVE_ROTATION_OIDC_SUBJECT:"repo:iFael@185357494/mcp-access-stack@1379020190:environment:public-release",
    MCP_VM2_NATIVE_ROTATION_ENV_NODE_ID:"EN_fixture",MCP_VM2_NATIVE_ROTATION_OIDC_ACTOR_IDS:"123"};
  assert.equal(readVm2AutomationBindings({EDGE_VM2_ROLLOUT_LANE:"launch"}),null);
  assert.throws(()=>readVm2AutomationBindings({...env,EDGE_VM2_ROLLOUT_LANE:"native"}));
  assert.throws(()=>readVm2AutomationBindings({...env,MCP_VM2_NATIVE_ROTATION_OIDC_ACTOR_IDS:"123,123"}));
  assert.throws(()=>readVm2AutomationBindings({...env,MCP_VM2_NATIVE_ROTATION_OIDC_SUBJECT:"repo:other"}));
  assert.throws(()=>readVm2AutomationBindings({...env,MCP_VM2_NATIVE_ROTATION_ENV_NODE_ID:"x\n"}));
  const policy=readVm2AutomationBindings(env);
  assert.equal(Object.keys(policy).length,6);
  assert.match(vm2AutomationCommitment(policy),/^[0-9a-f]{64}$/u);
  const base={main:"src/index.ts",vars:{base:"yes"},secrets:{required:["MCP_CONTRACT_PREPARE_TOKEN"]}};
  const toBindings=cfg=>{
    const bindings=Object.fromEntries(cfg.secrets.required.map(name=>[name,{type:"secret_text"}]));
    for(const [name,text] of Object.entries(cfg.vars))bindings[name]={type:"plain_text",text};
    if(cfg.services)bindings.MCP_VM2_LAUNCH_SIGNER={type:"service",service:"mcp-vm2-launch-signer"};
    return bindings;
  };
  const prior=toBindings(guardedVm2LaunchConfig(base,"/tmp/wrangler.jsonc","native"));
  const next=toBindings(guardedVm2LaunchConfig(base,"/tmp/wrangler.jsonc","native",true,policy));
  assert.equal(observeVm2LaunchSourceBindings(prior,"launch",false,policy),"ready");
  assert.equal(observeVm2LaunchBindingDelta(prior,next,"launch",false,policy),"added");
  assert.equal(observeVm2LaunchBindingDelta(next,next,"launch",false,policy),"unchanged");
  assert.equal(observeVm2LaunchBindingDelta(next,next,"native",true,policy),"unchanged");
  assert.notEqual(observeVm2LaunchBindingDelta(prior,next,"launch",false,null),"added");
  const wrong={...next,MCP_VM2_NATIVE_ROTATION_OIDC_ACTOR_IDS:{type:"plain_text",text:"999"}};
  assert.notEqual(observeVm2LaunchBindingDelta(prior,wrong,"launch",false,policy),"added");
  assert.notEqual(observeVm2LaunchBindingDelta(next,wrong,"native",true,policy),"unchanged");
});

test("preserve keeps full deployed binding set and can never write a secret file", async () => {
  const cfg = guardedVm2LaunchConfig({main:"src/index.ts", vars:{base:"yes"},
    secrets:{required:["MCP_CONTRACT_PREPARE_TOKEN"]}}, "/tmp/wrangler.jsonc", "preserve");
  assert.equal(cfg.secrets.required.length, 11);
  assert.equal(cfg.services[0].service, "mcp-vm2-launch-signer");
  const b = Object.fromEntries(cfg.secrets.required.map(name => [name,{type:"secret_text"}]));
  for (const [name,text] of Object.entries(cfg.vars)) b[name] = {type:"plain_text",text};
  b.MCP_VM2_LAUNCH_SIGNER = {type:"service",service:"mcp-vm2-launch-signer"};
  b.MCP_SESSION = {type:"durable_object_namespace",class_name:"McpSession",namespace_id:"a".repeat(32)};
  assert.equal(observeVm2LaunchSourceBindings(b,"preserve"),"ready");
  assert.equal(observeVm2LaunchBindingDelta(b,b,"preserve"),"unchanged");
  const missing = {...b};
  delete missing.MCP_VM2_HOST_LAUNCH_POLICY;
  assert.notEqual(observeVm2LaunchSourceBindings(missing,"preserve"),"ready");
  for (const bad of [
    missing,
    {...b,MCP_SESSION:{...b.MCP_SESSION,namespace_id:"b".repeat(32)}},
    {...b,MCP_SESSION:{type:"durable_object_namespace",class_name:"McpSession"}},
    {...b,MCP_VM2_LAUNCH_SIGNER:{type:"service",service:"wrong"}},
    {...b,extra:{type:"secret_text"}},
    {...b,base:{type:"plain_text",text:"changed"}},
  ]) assert.notEqual(observeVm2LaunchBindingDelta(b,bad,"preserve"),"unchanged");
  const noNamespace = {...b}; delete noNamespace.MCP_SESSION;
  const noContract = {...b}; delete noContract.MCP_CONTRACT_PREPARE_TOKEN;
  for (const unproved of [noNamespace,noContract]) {
    assert.notEqual(observeVm2LaunchSourceBindings(unproved,"preserve"),"ready");
    assert.notEqual(observeVm2LaunchBindingDelta(unproved,unproved,"preserve"),"unchanged");
  }
  assert.throws(() => vm2NativeRotation({EDGE_VM2_ROLLOUT_LANE:"preserve",EDGE_VM2_NATIVE_ROTATION:"true"}));
  const dir = await mkdtemp(path.join(tmpdir(),"edge-preserve-"));
  try {
    await assert.rejects(writeStageSecretFile("x".repeat(64),dir,{lane:"preserve",env:{}}),/EDGE_CAS_STAGE_SECRET_INVALID/u);
    await assert.rejects(stat(path.join(dir,"edge-cas-candidate-secrets.json")),{code:"ENOENT"});
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test("recovery observation is read-only metadata, placement adds exact approval and no unrelated binding",async()=>{
 const env={EDGE_VM2_ROLLOUT_LANE:"recovery-observe",MCP_VM2_AUTOMATION_BOOTSTRAP_ENABLED:"true",
    MCP_VM2_NATIVE_ROTATION_OIDC_SUBJECT:"repo:iFael@185357494/mcp-access-stack@1379020190:environment:public-release",
    MCP_VM2_NATIVE_ROTATION_ENV_NODE_ID:"EN_fixture",MCP_VM2_NATIVE_ROTATION_OIDC_ACTOR_IDS:"123"};
 const auto=readVm2AutomationBindings(env);
 assert.throws(()=>readVm2AutomationBindings({EDGE_VM2_ROLLOUT_LANE:"recovery-observe"}));
 const base={name:"mcp-access-stack",main:"src/index.ts",workers_dev:true,vars:{base:"yes"},secrets:{required:["MCP_CONTRACT_PREPARE_TOKEN"]}};
 const bindings=cfg=>{const b=Object.fromEntries(cfg.secrets.required.map(n=>[n,{type:"secret_text"}]));
   for(const [n,text] of Object.entries(cfg.vars))b[n]={type:"plain_text",text};
   b.MCP_VM2_LAUNCH_SIGNER={type:"service",service:"mcp-vm2-launch-signer"};b.MCP_SESSION={type:"durable_object_namespace",class_name:"McpSession",namespace_id:"a".repeat(32)};return b;};
 const dark=bindings(guardedVm2LaunchConfig(base,"/tmp/wrangler.jsonc","preserve",false,auto));
 const obs=bindings(guardedVm2LaunchConfig(base,"/tmp/wrangler.jsonc","recovery-observe",false,auto));
 const place=bindings(guardedVm2LaunchConfig(base,"/tmp/wrangler.jsonc","recovery-placement",false,auto));
 assert.equal(observeVm2LaunchSourceBindings(dark,"recovery-observe",false,auto),"ready");
 assert.equal(observeVm2LaunchSourceBindings(obs,"recovery-observe",false,auto),"unverified");
 assert.equal(observeVm2LaunchSourceBindings(obs,"recovery-placement",false,auto),"ready");
 assert.equal(observeVm2LaunchSourceBindings(obs,"recovery-terminal",false,auto),"ready");
 assert.equal(observeVm2LaunchSourceBindings(place,"recovery-terminal",false,auto),"ready");
 assert.equal(observeVm2LaunchSourceBindings(place,"recovery-placement",false,auto),"ready");
 assert.equal(observeVm2LaunchBindingDelta(place,place,"recovery-terminal",false,auto),"unchanged");
 assert.equal(expectedVm2BindingDelta("recovery-placement",false,"placement"),"unchanged");
 assert.equal(expectedVm2BindingDelta("recovery-placement",false,"observe"),"added");
 assert.equal(observeVm2LaunchBindingDelta(place,obs,"recovery-placement",false,auto),"different");
 assert.equal(observeVm2LaunchBindingDelta(place,{...place,unrelated:{type:"plain_text",text:"changed"}},"recovery-placement",false,auto),"different");
 const recoveryPreserve={vm2Lane:"recovery-preserve",vm2Automation:auto};
 const preserved=guardedVm2LaunchConfig(base,"/tmp/wrangler.jsonc","recovery-preserve",false,auto,"observe");
 assert.deepEqual(bindings(preserved),obs);
 assert.deepEqual(stagePublisherConfig(base,recoveryPreserve,{recoveryPreserveState:"observe"},"/tmp/wrangler.jsonc"),preserved);
 assert.equal(observeVm2LaunchSourceBindings(obs,"recovery-preserve",false,auto),"ready");
 assert.equal(observeVm2LaunchBindingDelta(obs,obs,"recovery-preserve",false,auto),"unchanged");
 assert.notEqual(observeVm2LaunchSourceBindings(dark,"recovery-preserve",false,auto),"ready");
 assert.equal(observeVm2LaunchSourceBindings(place,"recovery-preserve",false,auto),"ready");
 const placementConfig=stagePublisherConfig(base,recoveryPreserve,{recoveryPreserveState:"placement"},"/tmp/wrangler.jsonc");
 assert.deepEqual(bindings(placementConfig),place);
 assert.throws(()=>stagePublisherConfig(base,recoveryPreserve,{},"/tmp/wrangler.jsonc"),/VM2_BASELINE_UNVERIFIED/u);
 assert.equal(observeVm2LaunchBindingDelta(place,place,"recovery-preserve",false,auto),"unchanged");
 assert.throws(()=>verifyNoTrafficChange({deploymentId:deployment,activeVersionId:version,recoveryPreserveState:"placement"},
   {deploymentId:deployment,activeVersionId:version,recoveryPreserveState:"observe"}),/VM2_BASELINE_UNVERIFIED/u);
 assert.notEqual(observeVm2LaunchBindingDelta(obs,place,"recovery-preserve",false,auto),"unchanged");
 assert.notEqual(observeVm2LaunchBindingDelta(place,obs,"recovery-preserve",false,auto),"unchanged");
 assert.notEqual(observeVm2LaunchBindingDelta(obs,dark,"recovery-preserve",false,auto),"unchanged");
 assert.notEqual(observeVm2LaunchBindingDelta(obs,{...obs,unrelated:{type:"plain_text",text:"changed"}},"recovery-preserve",false,auto),"unchanged");
 assert.notEqual(observeVm2LaunchBindingDelta(obs,obs,"preserve",false,auto),"unchanged");
 assert.equal(observeVm2LaunchBindingDelta(dark,obs,"recovery-observe",false,auto),"added");
 assert.equal(observeVm2LaunchBindingDelta(obs,place,"recovery-placement",false,auto),"added");
 assert.equal(observeVm2LaunchBindingDelta(place,place,"recovery-placement",false,auto),"unchanged");
 assert.notEqual(observeVm2LaunchBindingDelta(dark,place,"recovery-observe",false,auto),"added");
 assert.notEqual(observeVm2LaunchBindingDelta(obs,{...place,extra:{type:"plain_text",text:"true"}},"recovery-placement",false,auto),"added");
 const dir=await mkdtemp(path.join(tmpdir(),"edge-recovery-"));
 try{
   await assert.rejects(writeStageSecretFile("",dir,{lane:"recovery-observe",env:{}}),/EDGE_CAS_STAGE_SECRET_INVALID/u);
   await assert.rejects(writeStageSecretFile("",dir,{lane:"recovery-preserve",env:{}}),/EDGE_CAS_STAGE_SECRET_INVALID/u);
   await assert.rejects(writeStageSecretFile("",dir,{lane:"recovery-placement",env:{}}),/RECOVERY_WITNESS_UNVERIFIED/u);
   await assert.rejects(writeStageSecretFile("",dir,{lane:"recovery-placement",env:{},readRecoveryMetadata:async()=>({secretValues:{x:"bad"}})}),/RECOVERY_WITNESS_UNVERIFIED/u);
   const values={MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY:"typed native",MCP_VM2_HOST_LAUNCH_POLICY:"typed boot",MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY:"typed approval"};
   const file=await writeStageSecretFile("",dir,{lane:"recovery-placement",env:{},readRecoveryMetadata:async()=>({secretValues:values})});
   assert.deepEqual(JSON.parse(await readFile(file,"utf8")),values);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test("placement code-only promotion inherits the exact predecessor and reconciles a lost reply once",async()=>{
  const env={EDGE_VM2_ROLLOUT_LANE:"recovery-preserve",MCP_VM2_AUTOMATION_BOOTSTRAP_ENABLED:"true",
    MCP_VM2_NATIVE_ROTATION_OIDC_SUBJECT:"repo:iFael@185357494/mcp-access-stack@1379020190:environment:public-release",
    MCP_VM2_NATIVE_ROTATION_ENV_NODE_ID:"EN_fixture",MCP_VM2_NATIVE_ROTATION_OIDC_ACTOR_IDS:"123"};
  const automation=readVm2AutomationBindings(env);
  const input={accountId:"c".repeat(32),token:"synthetic-token-only",deployment,activeVersion:version,
    targetVersion:"9a4d7ba4-7cdf-42b8-aab6-ab700ea855f8",stageOperationId:"11111111-2222-4333-8444-555555555557",
    operationId:"11111111-2222-4333-8444-555555555558",stageRunId:"12345",runId:"12346",
    vm2Lane:"recovery-preserve",vm2Automation:automation};
  const cfg=stagePublisherConfig(config,input,{recoveryPreserveState:"placement"});
  const bindings={...Object.fromEntries(cfg.secrets.required.map(name=>[name,{type:"secret_text"}])),
    ...Object.fromEntries(Object.entries(cfg.vars).map(([name,text])=>[name,{type:"plain_text",text}])),
    MCP_VM2_LAUNCH_SIGNER:{type:"service",service:"mcp-vm2-launch-signer"},
    MCP_SESSION:{type:"durable_object_namespace",class_name:"McpSession",namespace_id:"a".repeat(32)}};
  const newDeployment="11111111-2222-4333-8444-555555555559";
  let activeVersion=version,activeDeployment=deployment,targetBindings=bindings,posts=0;
  const json=result=>Response.json({success:true,result});
  const fetchImpl=async(address,request)=>{
    const url=new URL(address);
    if(request.method==="POST"){
      posts++;
      assert.ok(url.pathname.endsWith("/deployments"));
      assert.deepEqual(JSON.parse(request.body).versions,[{percentage:100,version_id:input.targetVersion}]);
      activeVersion=input.targetVersion;
      activeDeployment=newDeployment;
      throw Error("response lost after applying deployment");
    }
    assert.equal(request.method,"GET");
    if(url.pathname.endsWith("/health"))return Response.json({service:"mcp-edge-gateway",status:"ok",
      controlPlaneReady:true,executionPlaneReady:true,connectorReady:true,contractCompatible:true,
      activeContractRevision:revision,expectedContractRevision:revision,runtime:{catalogContractRevision:revision,toolCount:CATALOG.targetToolCount}});
    if(url.pathname.endsWith("/subdomain"))return json({enabled:true,previews_enabled:false});
    if(url.pathname.endsWith("/deployments"))return json({deployments:[{id:activeDeployment,source:"wrangler",
      created_on:"2026-12-23T22:00:00Z",versions:[{version_id:activeVersion,percentage:100}]}]});
    const id=url.pathname.split("/").at(-1);
    assert.ok([version,input.targetVersion].includes(id));
    return json({id,metadata:{source:"wrangler",created_on:"2026-12-23T22:00:00Z"},resources:{
      bindings:id===version?bindings:targetBindings,script:{etag:(id===version?"a":"b").repeat(32)},
      script_runtime:{compatibility_date:cfg.compatibility_date,compatibility_flags:cfg.compatibility_flags??[]}}});
  };
  const tag=operationTag(input.stageOperationId);
  let versions=[{id:input.targetVersion,number:12,annotations:{"workers/tag":tag}},{id:version,number:11}];
  const readStageInventory=options=>verifyOperationVersions({...options,readPage:async url=>({success:true,
    result:new URL(url).searchParams.get("page")==="1"?versions:[]})});
  const compare=options=>compareWorkerVersions(options,fetchImpl);
  const options={compare,fetchImpl,codeOnly:true,readStageInventory,sleep:async()=>{}};
  const {MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY: placement,...withoutPlacement}=bindings;
  targetBindings=withoutPlacement;
  await assert.rejects(deployOnce(input,options),/EDGE_CATALOG_DEPLOYMENT_CAS_MISMATCH/u);
  targetBindings={...bindings,MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY:{...placement,type:"plain_text",text:"fixture"}};
  await assert.rejects(deployOnce(input,options),/EDGE_CATALOG_DEPLOYMENT_CAS_MISMATCH/u);
  targetBindings=bindings;
  versions=[{...versions[0],number:13},versions[1]];
  await assert.rejects(deployOnce(input,options),/EDGE_CATALOG_STAGE_INVENTORY_UNVERIFIED/u);
  assert.equal(posts,0);
  versions=[{...versions[0],number:12},versions[1]];
  assert.equal(await deployOnce(input,options),newDeployment);
  assert.equal(await prepareOnce({...input,newDeployment},options),true);
  assert.equal(posts,1);
  await assert.rejects(deployOnce(input,options),/EDGE_CATALOG_DEPLOYMENT_CAS_MISMATCH/u);
  assert.equal(posts,1);

  // Simulate the protected operator restoring the exact immutable predecessor.
  // Its next deployment ID changes, but its binding and runtime parity survive.
  activeVersion=version;
  activeDeployment="11111111-2222-4333-8444-555555555560";
  const restored=await compare({...input,referenceVersionId:input.targetVersion});
  assert.equal(restored.activeVersionId,version);
  assert.equal(restored.activeDeploymentId,activeDeployment);
  assert.equal(restored.vm2RecoveryPreserveState,"placement");
  assert.equal(restored.vm2BindingDelta,"unchanged");
  assert.equal(restored.runtimeMetadataParity,"matching");
  await assert.rejects(deployOnce(input,options),/EDGE_CATALOG_DEPLOYMENT_CAS_MISMATCH/u);
  await assert.rejects(readStageInventory({accountId:input.accountId,operationId:input.operationId,
    requiredActiveVersionId:version,verifyInheritance:true}),/SECRET_INHERITANCE_PREDECESSOR_UNVERIFIED/u);
  assert.equal(posts,1);
});

import {recoveryObserveAutomationBaseline} from "./compare-cloudflare-worker-versions.mjs";
test("initial recovery observation bootstraps exactly all six absent automation bindings",()=>{
 const env={EDGE_VM2_ROLLOUT_LANE:"recovery-observe",MCP_VM2_AUTOMATION_BOOTSTRAP_ENABLED:"true",
   MCP_VM2_NATIVE_ROTATION_OIDC_SUBJECT:"repo:iFael@185357494/mcp-access-stack@1379020190:environment:public-release",
   MCP_VM2_NATIVE_ROTATION_ENV_NODE_ID:"EN_fixture",MCP_VM2_NATIVE_ROTATION_OIDC_ACTOR_IDS:"123"};
 const auto=readVm2AutomationBindings(env),names=Object.keys(auto);
 const base={name:"mcp-access-stack",main:"src/index.ts",workers_dev:true,vars:{base:"yes"},secrets:{required:["MCP_CONTRACT_PREPARE_TOKEN"]}};
 const bindings=cfg=>{const b=Object.fromEntries(cfg.secrets.required.map(n=>[n,{type:"secret_text"}]));
   for(const [n,text] of Object.entries(cfg.vars))b[n]={type:"plain_text",text};
   b.MCP_VM2_LAUNCH_SIGNER={type:"service",service:"mcp-vm2-launch-signer"};b.MCP_SESSION={type:"durable_object_namespace",class_name:"McpSession",namespace_id:"a".repeat(32)};return b;};
 const old=bindings(guardedVm2LaunchConfig(base,"/tmp/wrangler.jsonc","preserve",false,null));
 const obs=bindings(guardedVm2LaunchConfig(base,"/tmp/wrangler.jsonc","recovery-observe",false,auto));
 const place=bindings(guardedVm2LaunchConfig(base,"/tmp/wrangler.jsonc","recovery-placement",false,auto));
 const flag="MCP_VM2_NATIVE_RECOVERY_ENABLED";
 const configured=bindings(guardedVm2LaunchConfig(base,"/tmp/wrangler.jsonc","preserve",false,auto));
 assert.equal(recoveryObserveAutomationBaseline(old,auto),"absent");
 assert.equal(recoveryObserveAutomationBaseline(configured,auto),"configured");
 assert.equal(recoveryObserveAutomationBaseline(obs,auto),"unverified");
 assert.equal(recoveryObserveAutomationBaseline(old,null),"unverified");
 const input={vm2Lane:"recovery-observe",vm2Automation:auto};
 assert.deepEqual(stagePublisherConfig(base,input,{recoveryAutomationBaseline:"absent"},"/tmp/wrangler.jsonc"),guardedVm2LaunchConfig(base,"/tmp/wrangler.jsonc","preserve",false,null));
 assert.deepEqual(stagePublisherConfig(base,input,{recoveryAutomationBaseline:"configured"},"/tmp/wrangler.jsonc"),guardedVm2LaunchConfig(base,"/tmp/wrangler.jsonc","preserve",false,auto));
 assert.throws(()=>stagePublisherConfig(base,input,{},"/tmp/wrangler.jsonc"),/VM2_BASELINE_UNVERIFIED/);
 assert.equal(names.length,6);
 assert.equal(observeVm2LaunchSourceBindings(old,"recovery-observe",false,auto),"ready");
 assert.equal(observeVm2LaunchBindingDelta(old,obs,"recovery-observe",false,auto),"added");
 assert.equal(observeVm2LaunchSourceBindings(obs,"recovery-terminal",false,auto),"ready");
 assert.equal(observeVm2LaunchBindingDelta(obs,place,"recovery-placement",false,auto),"added");
 assert.equal(observeVm2LaunchSourceBindings(old,"recovery-observe",false,null),"unverified");
 assert.equal(observeVm2LaunchSourceBindings(old,"recovery-terminal",false,auto),"unverified");
 assert.equal(observeVm2LaunchSourceBindings(old,"recovery-placement",false,auto),"unverified");
 assert.notEqual(observeVm2LaunchBindingDelta(old,place,"recovery-observe",false,auto),"added");
 assert.notEqual(observeVm2LaunchBindingDelta(old,place,"recovery-placement",false,auto),"added");
 const allPresent=Object.fromEntries(names.map(n=>[n,obs[n]]));
 for(const n of names){
   const partial={...old,[n]:obs[n]};
   const wrong={...old,...allPresent,[n]:{type:"plain_text",text:"wrong"}};
   assert.equal(recoveryObserveAutomationBaseline(partial,auto),"unverified");
   assert.equal(recoveryObserveAutomationBaseline(wrong,auto),"unverified");
   assert.notEqual(observeVm2LaunchSourceBindings(partial,"recovery-observe",false,auto),"ready");
   assert.notEqual(observeVm2LaunchSourceBindings(wrong,"recovery-observe",false,auto),"ready");
   assert.notEqual(observeVm2LaunchBindingDelta(partial,obs,"recovery-observe",false,auto),"added");
   assert.notEqual(observeVm2LaunchBindingDelta(wrong,obs,"recovery-observe",false,auto),"added");
   const missing={...obs};delete missing[n];
   assert.notEqual(observeVm2LaunchBindingDelta(old,missing,"recovery-observe",false,auto),"added");
   assert.notEqual(observeVm2LaunchBindingDelta(old,{...obs,[n]:{type:"plain_text",text:"wrong"}},"recovery-observe",false,auto),"added");
 }
 const missingFlag={...obs};delete missingFlag[flag];
 for(const bad of [missingFlag,{...obs,[flag]:{type:"plain_text",text:"false"}},{...obs,extra:{type:"secret_text"}},
   {...obs,MCP_SESSION:{...obs.MCP_SESSION,namespace_id:"b".repeat(32)}},{...obs,MCP_VM2_LAUNCH_SIGNER:{type:"service",service:"wrong"}}])
   assert.notEqual(observeVm2LaunchBindingDelta(old,bad,"recovery-observe",false,auto),"added");
 assert.notEqual(observeVm2LaunchBindingDelta(old,obs,"preserve",false,auto),"unchanged");
 assert.notEqual(observeVm2LaunchBindingDelta(old,obs,"recovery-observe",true,auto),"added");
});

test("runner OIDC endpoint accepts official regional HTTPS and rejects ambiguous or external URLs without disclosure",()=>{
 const origin="https://pipelinesghubeus23.actions.githubusercontent.com";
 const path="/opaque/00000000-0000-0000-0000-000000000000/_apis/distributedtask/hubs/Actions/plans/opaque/jobs/opaque/idtoken";
 const audience="mcp-vm2-native-automation-bootstrap:v1:"+"a".repeat(64);
 const regional=identityTokenRequestUrl(origin+path+"?api-version=2.0",audience);
 assert.equal(regional.origin,origin);assert.equal(regional.pathname,path);
 assert.equal(regional.searchParams.get("api-version"),"2.0");
 assert.deepEqual(regional.searchParams.getAll("audience"),[audience]);
 assert.equal(identityTokenRequestUrl("https://pipelines.actions.githubusercontent.com/request",audience).hostname,"pipelines.actions.githubusercontent.com");
 for(const bad of [
   "https://example.invalid/request", "https://actions.githubusercontent.com/request",
   "https://pipelines.actions.githubusercontent.com.evil.invalid/request",
   "https://pipelines.actions.githubusercontents.com/request", "https://x.pipelines.actions.githubusercontent.com/request",
   "https://pipelines.githubusercontent.com/request", "https://pipelines.actions.githubusercontent.com./request",
   "https://pipelines.actions.githubusercontent.com:443/request", "https://pipelines.actions.githubusercontent.com:8443/request",
   "https://fake@pipelines.actions.githubusercontent.com/request", "https://pipelines.actions.githubusercontent.com@evil.invalid/request",
   "http://pipelines.actions.githubusercontent.com/request", "https://pipelines.actions.githubusercontent.com/request#",
   "https://pipelines.actions.githubusercontent.com/request?audience=existing",
   "https://pipelines.actions.githubusercontent.com/request?%61udience=existing",
   "https://pipelines.actions.githubusercontent.com/request?Audience=existing",
   "https://pipelines.actions.githubusercontent.com/request?audience=one&audience=two",
   "https://pipelines.actions.githubusercontent.com\\\\evil.invalid/request","https://%70ipelines.actions.githubusercontent.com/request",
   "https://pipelines.actions.githubusercontent.com/request\n"," https://pipelines.actions.githubusercontent.com/request",
   "not-a-url"
 ]){
   assert.throws(()=>identityTokenRequestUrl(bad,audience),err=>/^EDGE_VM2_ROTATION_WITNESS_UNVERIFIED: OIDC_URL_[A-Z]+$/u.test(err.message)&&!err.message.includes(bad));
 }
 assert.throws(()=>identityTokenRequestUrl(origin+path,"bad audience"),/OIDC_URL_AUDIENCE/u);
});

test("protected automation OIDC fetch keeps exact claims, no redirect, and sanitized failure categories",async()=>{
 const source="a".repeat(40),ref="iFael/mcp-access-stack/.github/workflows/edge-cas-candidate-stage.yml@refs/heads/main";
 const subject="repo:iFael@185357494/mcp-access-stack@1379020190:environment:public-release",envNode="EN_fixture";
 const env={EDGE_VM2_ROLLOUT_LANE:"recovery-observe",MCP_VM2_AUTOMATION_BOOTSTRAP_ENABLED:"true",
   MCP_VM2_NATIVE_ROTATION_OIDC_SUBJECT:subject,MCP_VM2_NATIVE_ROTATION_ENV_NODE_ID:envNode,MCP_VM2_NATIVE_ROTATION_OIDC_ACTOR_IDS:"185357494",
   GITHUB_SHA:source,GITHUB_RUN_ID:"12345",GITHUB_REPOSITORY:"iFael/mcp-access-stack",GITHUB_REF:"refs/heads/main",GITHUB_REF_PROTECTED:"true",
   GITHUB_RUN_ATTEMPT:"1",GITHUB_EVENT_NAME:"workflow_dispatch",GITHUB_WORKFLOW_REF:ref,GITHUB_WORKFLOW_SHA:source,GITHUB_REPOSITORY_ID:"1379020190",
   ACTIONS_ID_TOKEN_REQUEST_URL:"https://pipelinesghubeus23.actions.githubusercontent.com/opaque/_apis/distributedtask/hubs/Actions/plans/p/jobs/j/idtoken?api-version=2.0",
   ACTIONS_ID_TOKEN_REQUEST_TOKEN:"synthetic-token-for-fake-fetch-only"};
 let calls=0;
 const fake=(mutate=()=>{})=>async(url,opts)=>{
   calls++;assert.equal(url.hostname,"pipelinesghubeus23.actions.githubusercontent.com");
   assert.equal(opts.redirect,"error");assert.equal(opts.method,"GET");assert.equal(url.searchParams.get("api-version"),"2.0");
   assert.equal(opts.headers.Authorization,"Bearer "+env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
   const audience=url.searchParams.get("audience");assert.match(audience,/^mcp-vm2-native-automation-bootstrap:v1:[a-f0-9]{64}$/u);
   assert.deepEqual(url.searchParams.getAll("audience"),[audience]);
   const now=Math.floor(Date.now()/1000),claims={iss:"https://token.actions.githubusercontent.com",aud:audience,sub:subject,
     repository:env.GITHUB_REPOSITORY,repository_id:env.GITHUB_REPOSITORY_ID,repository_owner_id:"185357494",environment:"public-release",environment_node_id:envNode,actor_id:"185357494",
     workflow_ref:ref,workflow_sha:source,sha:source,ref:env.GITHUB_REF,ref_type:"branch",ref_protected:true,event_name:env.GITHUB_EVENT_NAME,
     run_id:env.GITHUB_RUN_ID,run_attempt:"1",runner_environment:"github-hosted",job_workflow_ref:ref,job_workflow_sha:source,iat:now,nbf:now-1,exp:now+60};
   mutate(claims);return Response.json({value:"synthetic."+Buffer.from(JSON.stringify(claims)).toString("base64url")+".synthetic"});
 };
 assert.equal(await verifyVm2AutomationJob(env,"stage",{fetchImpl:fake()}),true);
 for(const [mutate,reason] of [
   [c=>{c.iss="wrong";},"JWT_ISSUER_OR_AUDIENCE"],[c=>{c.aud="wrong";},"JWT_ISSUER_OR_AUDIENCE"],[c=>{c.sub="wrong";},"JWT_SUBJECT"],
   [c=>{c.repository_id="wrong";},"JWT_REPOSITORY"],[c=>{c.environment_node_id="wrong";},"JWT_ENVIRONMENT"],[c=>{c.actor_id="wrong";},"JWT_ACTOR"],
   [c=>{c.workflow_sha="wrong";},"JWT_CONTEXT"],[c=>{c.run_attempt="2";},"JWT_CONTEXT"],[c=>{c.runner_environment="self-hosted";},"JWT_RUNNER"],
   [c=>{c.exp=0;},"JWT_TIME"]
 ]) await assert.rejects(verifyVm2AutomationJob(env,"stage",{fetchImpl:fake(mutate)}),err=>err.message==="EDGE_VM2_ROTATION_WITNESS_UNVERIFIED: OIDC_"+reason);
 const previous=calls;
 await assert.rejects(verifyVm2AutomationJob({...env,ACTIONS_ID_TOKEN_REQUEST_URL:"https://external.invalid/token"},"stage",{fetchImpl:fake()}),/OIDC_URL_HOST/u);
 assert.equal(calls,previous);
 await assert.rejects(verifyVm2AutomationJob(env,"stage",{fetchImpl:async()=>{throw Error("sensitive synthetic marker");}}),err=>err.message==="EDGE_VM2_ROTATION_WITNESS_UNVERIFIED: OIDC_REQUEST_FAILED");
});
