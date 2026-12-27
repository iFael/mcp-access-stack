// OFF only. Review one isolated v5 snapshot and the original pre-write observation.
// No database, environment, transport, public API, current authority or storage writes.
import {createHash} from "node:crypto";
import {isDeepStrictEqual as equal} from "node:util";
import {assessInheritedReservation, assessInheritedTrial} from "../update-control-code-only.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const requireMatch = ok => { if (!ok) throw Error("Invalid history"); };
const canonical = payload => JSON.stringify(Object.fromEntries(
  Object.entries(payload).sort(([a],[b])=>a.localeCompare(b))));
function stamp(value) {
  const time=Date.parse(value);
  requireMatch(Number.isSafeInteger(time) && time>0 && new Date(time).toISOString()===value);
  return time;
}

function inspect(input) {
  const {trial, history, observedAt, after}=input;
  const {decision:d, receipt:r, before, build, change, binding}=trial;
  // Expiration stops further work. A historical observation can still be reviewed.
  requireMatch(assessInheritedReservation(trial).reservation==="matching" &&
    Number.isSafeInteger(observedAt) && new Date(observedAt).getTime()===observedAt && trial.now<=observedAt);
  const {runs, scopes, blueprints, events, audit}=history;
  requireMatch(equal(history, {runs,scopes,blueprints,events,audit,steps:[],attempts:[],gates:[]}));
  const id=d.operationId, last=runs[0].last_seq, decisionSha256=binding.decisionSha256;
  requireMatch([1,2,3].includes(last) && Array.isArray(events) && Array.isArray(audit) &&
    events.length===last && audit.length===last &&
    equal(input,{trial,history,observedAt,...(last===3?{after}:{})}));
  requireMatch(equal(runs,[{
    run_id:id,blueprint_id:r.blueprintId,blueprint_version:r.blueprintVersion,blueprint_sha256:r.blueprintSha256,
    target_release:r.targetRelease,source_commit_sha:d.sourceSha,create_idempotency_key:"uc-worker/"+id,
    create_request_sha256:decisionSha256,created_at:r.createdAt,updated_at:events.at(-1).occurred_at,
    last_seq:last,status:last===1?"planned":"paused_outcome_unknown",
  }]));
  requireMatch(equal(scopes,[{run_id:id,scope_json:JSON.stringify([r.blueprintId,d.repositoryId])}]));
  const {registered_at,definition_json}=blueprints[0];
  // The v5 transaction samples createdAt before registering a missing
  // blueprint. Both must be present at the independent receipt readback.
  requireMatch(equal(blueprints,[{blueprint_id:r.blueprintId,version:r.blueprintVersion,
    sha256:r.blueprintSha256,registered_at,definition_json}]) && stamp(registered_at)<=trial.now &&
    typeof definition_json==="string" && digest(definition_json)===r.blueprintSha256);

  const proof=[
    ["worker.reserved",{decisionId:d.decisionId,digest:decisionSha256,workflowRun:d.runId,sourceSha:d.sourceSha}],
    ["worker.inherited_attempt",{decisionSha256,bodySha256:change.bodySha256,
      publisherLeaseId:d.publisherLeaseId,workflowRun:d.runId}],
  ];
  if(last===3) {
    requireMatch(assessInheritedTrial({before,after,build,change}).comparison==="consistent");
    proof.push(["worker.inherited_observation",{decisionSha256,candidateId:after.version.id,
      activeVersionId:before.version.id,activeDeploymentId:before.deployment.id}]);
  }

  const seen=new Set([id,d.decisionId,d.publisherLeaseId,d.ownerId.slice(4),
    "68a4c956-49c6-42f7-97e2-3cdfa40956ed"]); // Fixed decision slot.
  // Keep provider identifiers distinct from the private decision and both
  // journal streams, including uploads that never received traffic.
  const inventory = last === 3 ? after.inventory : before.inventory;
  for (const key of [before.deployment.id, ...inventory.versions.map(v => v.id)]) {
    requireMatch(!seen.has(key));
    seen.add(key);
  }
  let earliest=stamp(r.createdAt);
  for(let i=0;i<last;i++) {
    const {event_id,occurred_at}=events[i], {audit_id}=audit[i];
    for(const key of [event_id,audit_id]) {
      requireMatch(typeof key==="string" && uuid.test(key) && !seen.has(key));
      seen.add(key);
    }
    const at=stamp(occurred_at), [event_type,payload]=proof[i], payload_json=canonical(payload);
    requireMatch(earliest<=at && at<=observedAt && at<d.expiresAt
      && (i===0 ? occurred_at===r.createdAt : trial.now<=at));
    earliest=at;
    requireMatch(equal(events[i],{run_id:id,seq:i+1,event_id,event_type,payload_json,occurred_at}) &&
      equal(audit[i],{run_id:id,event_seq:i+1,audit_id,actor_id:d.ownerId,action:event_type,
        details_json:payload_json,occurred_at}));
  }
  return ["","reserved","unknown","candidate_observed"][last];
}

export function assessInheritedHistory(input) {
  let history="blocked";
  try { history=inspect(input); } catch { /* Withhold the private input and the failure detail. */ }
  return {mode:"offline",history,authorizes:false,mayRetry:false,mayRelease:false,
    providerManifest:"unknown",aliasInventory:"unknown",exclusivePublisher:"unverified"};
}
