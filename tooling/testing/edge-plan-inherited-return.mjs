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
function checkDeployable(read, state, at, ...details) {
  const path = "/accounts/" + state.accountId + "/workers/scripts/" + state.worker.name + "/versions?deployable=true";
  const items = read.body.result.items;
  const newest = [...state.inventory.versions].sort((a, b) => b.number - a.number).slice(0, 100);
  check(Array.isArray(items) && items.length <= newest.length && items[0]?.id === newest[0].id);
  const known = new Map(newest.map(({ id, number }) => [id, { id, number }]));
  const ids = new Set(Array.from(items, item => item.id));
  const qualified = new Set(details.map(v => v.id));
  check(ids.size === items.length && qualified.size === details.length &&
    qualified.has(state.deployment.versions[0].version_id) && qualified.has(newest[0].id) &&
    details.every(({ id, number }) => ids.has(id) && known.get(id)?.number === number));
  const expected = Array.from(ids, id => known.get(id));
  check(equal(read, { at, deploymentId: state.deployment.id, method: "GET", path, status: 200,
    body: { success: true, errors: [], messages: [], result: { items: expected } } }));
}

// Compare the existing v5 snapshot and the observations already needed for
// version selection. No new receipt, authority, provider or publication mode.
function qualify(data) {
  const { observation, preflight, staged, stagedActive } = data;
  const { history } = assessInheritedHistory(observation);
  check(history === "reserved" || history === "candidate_observed");
  const { after, trial: { before, now, decision }, observedAt } = observation;
  const at = preflight.at;
  check(observedAt < decision.expiresAt &&
    Number.isSafeInteger(at) && now <= at && (history === "reserved" ? at === observedAt :
      at < Date.parse(observation.history.events[1].occurred_at)));
  // A later read of the same reservation needs a fresh complete snapshot.
  // The corresponding historical measurement must precede the first claim.
  const selection = { observation, preflight, ...(at === now ? {} : { preflightState: { at, state: before } }) };
  // History validates full bindings, their exact env mirror and both disabled
  // switches. A deployable row by itself never carries those settings.
  checkDeployable(preflight, before, at, before.version);
  if (history === "reserved") {
    check(equal(data, selection));
    return "preflight";
  }
  check(equal(data, { ...selection, staged, stagedActive }));
  // After staging, after.version is the latest *inactive* upload. Require
  // the still-serving detail at this observation, not the old active row.
  const path = "/accounts/" + after.accountId + "/workers/workers/" + after.worker.id +
    "/versions/" + before.version.id + "?include=modules,sourcemaps";
  check(equal(stagedActive, { at: observedAt, deploymentId: after.deployment.id,
    method: "GET", path, status: 200, body: { success: true, errors: [], messages: [], result: before.version } }));
  checkDeployable(staged, after, observedAt, stagedActive.body.result, after.version);
  return "staged";
}

export function assessInheritedQualification(data) {
  let qualification = "blocked";
  try { qualification = qualify(data); } catch { /* Never expose provider data. */ }
  return { mode: "offline", qualification, authorizes: false, mayRelease: false, mayRetry: false,
    exclusivePublisher: "unverified", providerManifest: "unknown", aliasInventory: "unknown" };
}

function inspect(data) {
  const { candidate, origin, reviewedAt, ...selection } = data;
  check(equal(data, { ...selection, candidate, origin, reviewedAt }) && qualify(selection) === "staged");
  const { observation } = selection;
  const { after, trial: { before, decision }, observedAt } = observation;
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
      checkDeployable(deployable, state, at, sample.state.version, sample.inactiveVersion);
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
