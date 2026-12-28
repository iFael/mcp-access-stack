// Historical comparison in a disposable test. No production reader or transport.
// A match does not establish attribution, continuous exclusion, or permission.
import { isDeepStrictEqual as equal } from "node:util";
import { assessInheritedHistory } from "./edge-plan-inherited-history.mjs";

function check(ok) {
  if (!ok) throw Error("Unverified return");
}
const decisionSlot = "68a4c956-49c6-42f7-97e2-3cdfa40956ed";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

// Only a normalized historical projection. The legacy script-name filter
// ignores pagination. The separate Worker-ID inventory can contain uploads
// missing from this list. Absence leaves eligibility unverified.
function checkDeployable(read, state, at, ...required) {
  const path = "/accounts/" + state.accountId + "/workers/scripts/" + state.worker.name + "/versions?deployable=true";
  const items = read.body.result.items;
  const newest = [...state.inventory.versions].sort((a, b) => b.number - a.number).slice(0, 100);
  check(Array.isArray(items) && items.length <= newest.length && items[0]?.id === newest[0].id);
  const known = new Map(newest.map(({ id, number }) => [id, { id, number }]));
  const ids = new Set(Array.from(items, item => item.id));
  check(ids.size === items.length && required.every(id => ids.has(id)));
  const expected = Array.from(ids, id => known.get(id));
  check(equal(read, { at, deploymentId: state.deployment.id, method: "GET", path, status: 200,
    body: { success: true, errors: [], messages: [], result: { items: expected } } }));
}

function inspect(data) {
  const { observation, preflight, staged, candidate, origin, reviewedAt } = data;
  check(equal(data, { observation, preflight, staged, candidate, origin, reviewedAt }) &&
    assessInheritedHistory(observation).history === "candidate_observed");
  const { after, trial: { before, decision }, observedAt } = observation;
  checkDeployable(preflight, before, observation.trial.now, before.version.id);
  checkDeployable(staged, after, observedAt, before.version.id, after.version.id);
  check(Number.isSafeInteger(reviewedAt) && new Date(reviewedAt).getTime() === reviewedAt);
  const used = new Set([decisionSlot, before.deployment.id, decision.decisionId, decision.operationId,
    decision.publisherLeaseId, decision.ownerId.slice(4), ...after.inventory.versions.map(v => v.id),
    ...observation.history.events.map(e => e.event_id), ...observation.history.audit.map(a => a.audit_id)]);
  let latest = observedAt;
  const chain = [before.deployment];

  // These are ordered, normalized comparison inputs, not raw account responses.
  // The version list identifies both uploads, but carries no module or binding
  // detail. Require a separate detail for the version without traffic at each
  // read. Only the serving version can supply the public CSS observation.
  function readPair(pair, snapshot, inactiveVersion) {
    check(Array.isArray(pair) && pair.length === 2);
    const id = pair[0].state.deployment.id;
    check(typeof id === "string" && uuid.test(id) && id !== "00000000-0000-0000-0000-000000000000" && !used.has(id));
    used.add(id);
    const versionId = snapshot.version.id;
    const deployment = { id, strategy: "percentage", versions: [{ version_id: versionId, percentage: 100 }] };
    const state = { ...snapshot, deployment, inventory: after.inventory, asset: { ...snapshot.asset, versionId } };
    chain.unshift(deployment);
    for (const sample of pair) {
      const { at, deployable } = sample;
      check(Number.isSafeInteger(at) && at > latest && at <= reviewedAt && new Date(at).getTime() === at);
      check(equal(sample, { at, state, inactiveVersion, recent: chain, deployable }));
      checkDeployable(deployable, state, at, before.version.id, after.version.id);
      latest = at;
    }
  }
  readPair(candidate, after, before.version);
  readPair(origin, before, after.version);
}

export function assessInheritedReturn(data) {
  let result = "blocked";
  try {
    inspect(data);
    result = "consistent";
  } catch { /* No raw history in a report. */ }
  return { mode: "offline", result, authorizes: false, mayRelease: false, mayRetry: false,
    exclusivePublisher: "unverified", providerManifest: "unknown", aliasInventory: "unknown" };
}
