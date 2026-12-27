import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import YAML from "yaml";
import { CATALOG, runPilot } from "./activate-edge-catalog.mjs";
import { PILOT, pilotAction, checkPilotStage } from "./edge-owner-pilot.mjs";

const target = randomUUID(), live = randomUUID(), returned = randomUUID();
const SHA = "a".repeat(40);
const stageRun = "81347750327";
const activationRun = "81347750333";
const returnRun = "81347750345";
const env = {
  GITHUB_ACTOR: "owner", GITHUB_TRIGGERING_ACTOR: "owner",
  GITHUB_ACTOR_ID: "185357494", GITHUB_REPOSITORY_OWNER_ID: "185357494",
  GITHUB_REF_PROTECTED: "true", GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: SHA,
  EDGE_CATALOG_STAGE_SOURCE_SHA: SHA, EDGE_VM2_REVIEWED_STAGE_CONTINUATION: "false",
  EDGE_PILOT_ACTION: "return-to-origin", EDGE_PILOT_DEPLOYMENT_ID: live,
};
const input = {
  token: "synthetic-test-token", accountId: "a".repeat(32),
  deployment: "4c2a6b0a-a3b5-4194-a507-78f30bd60533", activeVersion: "5a4d684e-67b0-44a6-88e3-16e06cf9dd8f",
  stageOperationId: "9ed66477-6d1e-43da-b2bf-7a89da18e7c3", targetVersion: target, stageRunId: stageRun,
  operationId: "d593bc3f-f232-4ca6-886b-f226dee30a6a", runId: returnRun,
  vm2Lane: "recovery-preserve", vm2Rotation: false, vm2Automation: { enabled: true },
};
const forward = { ...input, operationId: "c1fcb5fa-5d7e-4d39-a089-e5059b9f2c35", runId: activationRun };
const normal = { ...env, EDGE_PILOT_ACTION: "activate", EDGE_PILOT_DEPLOYMENT_ID: "" };
const row = (id, version_id, message) => ({ id, strategy: "percentage", created_on: "2026-12-24T16:00:00Z",
  versions: [{ version_id, percentage: 100 }], annotations: { "workers/message": message } });
const original = row(input.deployment, input.activeVersion,
  "MCP Edge catalog 151 stage 51629767117 operation c3200a9f-0b9b-4de9-b287-9c8cff65eae7 run 51631370722");
const candidate = row(live, target, "MCP Edge catalog 151 stage " + stageRun + " operation " + forward.operationId + " run " + activationRun);
const healthy = { service: "mcp-edge-gateway", status: "ok", controlPlaneReady: true, executionPlaneReady: true, connectorReady: true,
  contractCompatible: true, activeContractRevision: CATALOG.targetRevision, expectedContractRevision: CATALOG.targetRevision,
  runtime: { catalogContractRevision: CATALOG.targetRevision, toolCount: 151 } };

function exercise(options = {}) {
  let rows = structuredClone(options.rows ?? [candidate, original]);
  let verified = 0, stages = 0, health = 0, history = 0;
  const writes = [], effects = [];
  const deps = {
    async verifyIdentity() { if (options.noIdentity) throw Error("inactive"); verified++; return true; },
    async readStageInventory(q) {
      stages++;
      assert.equal(q.expectedVersionId, target);
      assert.equal(q.requiredActiveVersionId, original.versions[0].version_id);
      assert.equal(q.operationId, input.stageOperationId);
      assert.equal(q.verifyInheritance, true);
      return { count: 1, versionId: target, ...options.inventory };
    },
    async compare(q) {
      const current = rows[0];
      const same = current.versions[0].version_id === q.referenceVersionId;
      return {
        worker: "mcp-access-stack", activeDeploymentId: current.id, activeVersionId: current.versions[0].version_id,
        referenceVersionId: q.referenceVersionId, activeVersionSource: "wrangler", referenceVersionSource: "wrangler",
        referenceBindingInspection: { namePresence: "present", type: "secret_text" },
        runtimeMetadataParity: "matching", plannedRequestSignalOptIn: { activeTarget: true, referenceTarget: true },
        vm2RecoveryPreserveState: "placement", vm2SourceBindings: "ready", vm2BindingDelta: "unchanged",
        scriptEtagEqual: same, status: same ? "matching_script" : "different_script", ...options.parity,
      };
    },
    async fetchImpl(url, req) {
      if (url === CATALOG.origin + "/health") {
        health++;
        assert.equal(req.method, "GET");
        return Response.json(options.sick || options.candidateSick && rows[0].id === live ? {} : healthy);
      }
      assert.equal(url, "https://api.cloudflare.com/client/v4/accounts/" + input.accountId + "/workers/scripts/mcp-access-stack/deployments");
      assert.equal(req.redirect, "error");
      if (req.method === "GET") {
        history++;
        if (options.drift && history === 2) rows[0].id = randomUUID();
        return Response.json({ success: true, result: { deployments: rows } });
      }
      assert.equal(req.method, "POST");
      const body = JSON.parse(req.body);
      writes.push(body);
      if (options.unchanged) throw Error("lost");
      const prior = rows[0];
      const next = row(prior.id === live ? returned : live, body.versions[0].version_id, body.annotations["workers/message"]);
      rows.unshift(next);
      if (options.stolen) rows[0].annotations["workers/message"] = "other deployment";
      if (options.lost) throw Error("lost");
      return Response.json({ success: true, result: next });
    },
    sleep: async () => {}, onWriteAcknowledged: id => effects.push(id),
  };
  return { deps, writes, effects, stats: () => ({ verified, stages, health, history }),
    run: (mode = "deploy", values = input, scope = env) => runPilot(values, mode, scope, deps) };
}

test("only this operator and the pinned stage can request a return", () => {
  assert.equal(pilotAction(input, env), "return");
  assert.equal(pilotAction(forward, normal), "activate");
  const other = { ...input, stageOperationId: randomUUID(), operationId: randomUUID() };
  assert.throws(() => pilotAction(other, normal));
  assert.equal(pilotAction({ ...other, deployment: randomUUID(), activeVersion: randomUUID() }, normal), null);
  assert.throws(() => pilotAction(other, env));
  assert.throws(() => pilotAction(input, normal));
  assert.throws(() => pilotAction(forward, env));
  for (const delta of [{ activeVersion: target }, { deployment: randomUUID() }, { stageOperationId: randomUUID() },
    { operationId: randomUUID() }, { vm2Rotation: true }, { vm2Lane: "launch" }, { vm2Automation: null }]) {
    assert.throws(() => pilotAction({ ...input, ...delta }, env));
  }
  for (const delta of [{ GITHUB_ACTOR_ID: "23" }, { GITHUB_TRIGGERING_ACTOR: "other" }, { GITHUB_RUN_ATTEMPT: "2" },
    { EDGE_VM2_REVIEWED_STAGE_CONTINUATION: "true" }, { EDGE_CATALOG_STAGE_SOURCE_SHA: "b".repeat(40) },
    { EDGE_PILOT_ACTION: "activate" }, { EDGE_PILOT_DEPLOYMENT_ID: "" }, { EDGE_PILOT_DEPLOYMENT_ID: original.id }]) {
    assert.throws(() => pilotAction(input, { ...env, ...delta }));
  }
});
test("checks the historical receipt before upload and blocks any other origin", async () => {
  const f = exercise({ rows: [original] });
  const request = { ...input, expectedRevision: CATALOG.targetRevision, expectedDeployment: original.id, expectedVersion: input.activeVersion };
  const snapshot = { recoveryPreserveState: "placement" };
  await checkPilotStage(request, snapshot, PILOT.stage, normal, f.deps.fetchImpl);
  assert.ok(f.stats().history > 0);
  await assert.rejects(checkPilotStage(request, snapshot, randomUUID(), normal, f.deps.fetchImpl));
  await assert.rejects(checkPilotStage({ ...request, expectedVersion: target }, snapshot, PILOT.stage, normal, f.deps.fetchImpl));
  await assert.rejects(checkPilotStage(request, snapshot, PILOT.stage, normal, exercise().deps.fetchImpl));
  await assert.rejects(checkPilotStage(request, { recoveryPreserveState: "observe" }, PILOT.stage, normal, f.deps.fetchImpl));
  assert.equal(f.writes.length, 0);
});

test("both preflights are read only, including a return from an unhealthy candidate", async () => {
  const a = exercise({ rows: [original] });
  await a.run("preflight", forward, normal);
  const r = exercise({ candidateSick: true });
  await r.run("preflight");
  for (const f of [a, r]) {
    assert.equal(f.writes.length, 0);
    assert.ok(f.stats().verified && f.stats().history && f.stats().stages);
  }
});
test("activates one exact candidate only after verifying the return path", async () => {
  const f = exercise({ rows: [original] });
  assert.equal(await f.run("deploy", forward, normal), live);
  assert.deepEqual(f.writes.map(v => v.versions), [[{ percentage: 100, version_id: target }]]);
  await f.run("prepare", { ...forward, newDeployment: live }, normal);
  assert.equal(f.writes.length, 1);
});
for (const lost of [false, true]) test("one protected return to the predecessor, lost receipt=" + lost, async () => {
  const f = exercise({ lost, candidateSick: true });
  assert.equal(await f.run(), returned);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.writes[0].versions, [{ percentage: 100, version_id: input.activeVersion }]);
  assert.ok(f.stats().health > 0);
  await f.run("prepare", { ...input, newDeployment: returned });
  await assert.rejects(f.run());
  assert.equal(f.writes.length, 1);
});
for (const [reason, options] of Object.entries({
  "missing identity": { noIdentity: true },
  "relabelled": { rows: [{ ...candidate, annotations: { "workers/message": "unverified" } }, original] },
  "new deployment": { rows: [{ ...candidate, id: randomUUID() }, original] },
  "wrong previous deployment": { rows: [candidate, { ...original, id: randomUUID() }] },
  "extra step": { rows: [candidate, { ...candidate, id: randomUUID() }, original] },
  "no predecessor": { rows: [candidate] },
  "started during inventory": { drift: true },
  "split": { rows: [{ ...candidate, versions: [{ version_id: target, percentage: 50 }, {version_id: input.activeVersion, percentage: 50 }] }, original] },
  "stage ambiguity": { inventory: { count: 2 } },
  "wrong immutable version": { inventory: { versionId: randomUUID() } },
  "settings": { parity: { vm2BindingDelta: "added" } },
  "recovery mode": { parity: { vm2RecoveryPreserveState: "observe" } },
  "incomplete baseline": { parity: { vm2SourceBindings: "unverified" } },
  "source": { parity: { activeVersionSource: "dash" } },
  "incompatible runtime": { parity: { runtimeMetadataParity: "different" } },
  "missing protected binding": { parity: { referenceBindingInspection: null } },
})) test("blocks return before any POST on " + reason, async () => {
  const f = exercise(options);
  await assert.rejects(f.run());
  assert.equal(f.writes.length, 0);
});
for (const reason of ["stolen", "unchanged", "sick"]) test("does not retry or accept an uncertain result: " + reason, async () => {
  const f = exercise({ [reason]: true });
  await assert.rejects(f.run(), /EDGE_CATALOG_.*OUTCOME_UNKNOWN/u);
  assert.equal(f.writes.length, 1);
});

test("return stays in the approved activation job, isolated from ordinary dispatch correlation", async () => {
  const source = await readFile(new URL("../../.github/workflows/edge-catalog-activate.yml", import.meta.url), "utf8");
  const flow = YAML.parse(source, { uniqueKeys: true });
  const choices = flow.on.workflow_dispatch.inputs;
  assert.deepEqual(choices.pilot_action.options, ["activate", "return-to-origin"]);
  assert.equal(choices.pilot_action.default, "activate");
  assert.equal(choices.pilot_deployment_id.default, "");
  assert.deepEqual(Object.keys(flow.on), ["workflow_dispatch"]);
  assert.equal(flow.jobs.publish.environment, "public-release");
  assert.equal(flow.jobs.publish.env.EDGE_CATALOG_STAGE_OPERATION_ID, "${{ needs.preflight.outputs.stage_operation_id }}");
  assert.equal(flow.jobs.publish.env.EDGE_PILOT_DEPLOYMENT_ID, "${{ inputs.pilot_deployment_id }}");
  assert.equal(flow.jobs.publish.env.EDGE_PILOT_ACTION, "${{ inputs.pilot_action }}");
  assert.equal(flow.jobs.publish.permissions["id-token"], "write");
  assert.ok(flow["run-name"].includes("mcp-edge-pilot-return"));
  assert.equal((source.match(/mcp-edge-pilot-return-/gu) ?? []).length, 2);
  assert.equal((source.match(/activate-edge-catalog\.mjs deploy/gu) ?? []).length, 1);
  assert.ok(source.includes("verifyVm2AutomationJob(process.env,"));
  assert.ok(source.includes('[[ "$EDGE_PILOT_DEPLOYMENT_ID" =~ $uuid ]]'));
  for (const step of flow.jobs.publish.steps.filter(s => s.run?.includes("activate-edge-catalog.mjs "))) {
    assert.equal(step.env.CLOUDFLARE_API_TOKEN, "${{ secrets.CLOUDFLARE_EDGE_SCOPED_DEPLOY_TOKEN }}");
  }
});
