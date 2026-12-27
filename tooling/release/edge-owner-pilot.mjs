import { readCatalogTransitions } from "./compare-cloudflare-worker-versions.mjs";

// Public CAS pins and one-use operation identifiers. No input can nominate a
// different predecessor. Reserved IDs cannot select the ordinary workflow.
export const PILOT = Object.freeze({
  deployment: "4c2a6b0a-a3b5-4194-a507-78f30bd60533",
  activeVersion: "5a4d684e-67b0-44a6-88e3-16e06cf9dd8f",
  stage: "9ed66477-6d1e-43da-b2bf-7a89da18e7c3",
  activate: "c1fcb5fa-5d7e-4d39-a089-e5059b9f2c35",
  restore: "d593bc3f-f232-4ca6-886b-f226dee30a6a",
  revision: "4ed4adbe74e5d6830c31b4cb5ec429bb1b3058b74c4ebb67641153d661d45a89",
});
const original = {
  id: PILOT.deployment, versionId: PILOT.activeVersion, operation: "c3200a9f-0b9b-4de9-b287-9c8cff65eae7",
  stageRun: "51629767117", run: "51631370722",
};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const reserved = new Set([PILOT.stage, PILOT.activate, PILOT.restore]);
function requirePilot(ok) {
  if (!ok) throw Error("EDGE_SESSION_PILOT_UNVERIFIED");
}
function operator(input, env) {
  requirePilot(input.vm2Lane === "recovery-preserve" && input.vm2Rotation === false && input.vm2Automation &&
    env.GITHUB_ACTOR_ID === "185357494" && env.GITHUB_ACTOR_ID === env.GITHUB_REPOSITORY_OWNER_ID &&
    env.GITHUB_ACTOR && env.GITHUB_TRIGGERING_ACTOR === env.GITHUB_ACTOR &&
    env.GITHUB_RUN_ATTEMPT === "1" && env.GITHUB_REF_PROTECTED === "true");
}
function sameOrigin(row) {
  return row && Object.entries(original).every(([k, v]) => row[k] === v);
}
// A bounded read can report whether this deployment carries the expected
// receipt. The protected workflow repeats the complete verification itself.
export function pilotOriginReport(row) {
  if (row.id !== original.id) return {};
  const message = "MCP Edge catalog 151 stage " + original.stageRun +
    " operation " + original.operation + " run " + original.run;
  return { historicalOrigin: row.strategy === "percentage" &&
    row.versions[0].version_id === original.versionId && row.annotations?.["workers/message"] === message };
}
export async function checkPilotStage(input, snapshot, operation, env, fetchImpl = fetch) {
  if (!reserved.has(operation) && input.expectedDeployment !== PILOT.deployment) return;
  operator(input, env);
  requirePilot(operation === PILOT.stage && input.expectedRevision === PILOT.revision &&
    input.expectedDeployment === PILOT.deployment && input.expectedVersion === PILOT.activeVersion &&
    snapshot.recoveryPreserveState === "placement");
  requirePilot(sameOrigin((await readCatalogTransitions(input, 1, fetchImpl))[0]));
}

export function pilotAction(input, env) {
  const from = env.EDGE_PILOT_DEPLOYMENT_ID ?? "";
  const action = env.EDGE_PILOT_ACTION ?? "activate";
  if (action === "activate" && !from && input.deployment !== PILOT.deployment &&
      !reserved.has(input.operationId) && !reserved.has(input.stageOperationId)) return null;
  operator(input, env);
  requirePilot(input.stageOperationId === PILOT.stage && input.deployment === PILOT.deployment &&
    input.activeVersion === PILOT.activeVersion && input.targetVersion !== input.activeVersion &&
    env.EDGE_VM2_REVIEWED_STAGE_CONTINUATION === "false" && /^[a-f0-9]{40}$/u.test(env.GITHUB_SHA ?? "") &&
    env.EDGE_CATALOG_STAGE_SOURCE_SHA === env.GITHUB_SHA);
  if (action === "activate") {
    requirePilot(!from && input.operationId === PILOT.activate);
    return "activate";
  }
  requirePilot(action === "return-to-origin" && input.operationId === PILOT.restore &&
    uuid.test(from) && ![PILOT.deployment, input.activeVersion, input.targetVersion].includes(from));
  return "return";
}

// Read the first deployment and its actual predecessors. Timestamps or a
// currently matching script alone cannot prove which transition took place.
export async function checkPilotHistory(input, from, receipt, fetchImpl) {
  const rows = await readCatalogTransitions(input, 1 + Number(!!from) + Number(!!receipt), fetchImpl);
  requirePilot(sameOrigin(rows.pop()));
  if (from || receipt) {
    const activated = rows.pop();
    requirePilot(activated.id === (from || receipt) && activated.versionId === input.targetVersion &&
      activated.operation === PILOT.activate && activated.stageRun === input.stageRunId &&
      activated.run !== input.stageRunId && (from ? activated.run !== input.runId : activated.run === input.runId));
  }
  if (from && receipt) {
    const restored = rows.pop();
    requirePilot(restored.id === receipt && restored.versionId === PILOT.activeVersion &&
      restored.operation === PILOT.restore && restored.stageRun === input.stageRunId && restored.run === input.runId);
  }
}
