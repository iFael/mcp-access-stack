// An isolated Linux v5 fixture replays a provider history. No credentials, HTTP or releases.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { assessInheritedReturn } from "./edge-plan-inherited-return.mjs";

export function checkInheritedReturn(observation) {
  const { trial: { before }, after, observedAt } = observation;
  function eligible(at, deploymentId, ...versions) {
    const items = versions.map(({ id, number }) => ({ id, number }));
    return { at, deploymentId, method: "GET", status: 200,
      path: "/accounts/" + before.accountId + "/workers/scripts/mcp-v3-update-control/versions?deployable=true",
      body: { success: true, errors: [], messages: [], result: { items } } };
  }
  const preflight = eligible(observation.trial.now, before.deployment.id, before.version);
  const staged = eligible(observedAt, before.deployment.id, after.version, before.version);
  function serving(version, inactiveVersion, recent, at) {
    const { id } = version.version;
    const deployment = { id: randomUUID(), strategy: "percentage",
      versions: [{version_id: id, percentage: 100}] };
    const state = { ...version, inventory: after.inventory, deployment,
      asset: { ...version.asset, versionId: id } };
    return [at, at + 1].map(time => structuredClone({ at: time, state, inactiveVersion,
      recent: [deployment, ...recent], deployable: eligible(time, deployment.id, after.version, before.version) }));
  }
  const candidate = serving(after, before.version, [before.deployment], observedAt + 1);
  const origin = serving(before, after.version, candidate[0].recent, observedAt + 3);
  const transcript = { observation, preflight, staged, candidate, origin, reviewedAt: observedAt + 4 };
  const replaceReturnId = (t, id) => {
    for (const { state, recent, deployable } of t.origin)
      state.deployment.id = recent[0].id = deployable.deploymentId = id;
  };
  const verify = (t, result, label) => {
    const untouched = structuredClone(t);
    assert.deepEqual(assessInheritedReturn(t), { mode: "offline", result, authorizes: false,
      mayRelease: false, mayRetry: false, exclusivePublisher: "unverified",
      providerManifest: "unknown", aliasInventory: "unknown" }, label);
    assert.deepEqual(t, untouched, label);
  };
  verify(transcript, "consistent", "origin after candidate");
  verify({ ...transcript, reviewedAt: observation.trial.decision.expiresAt + 1 }, "consistent", "past snapshot, no renewal");
  const partial = structuredClone(transcript);
  partial.staged.body.result.items.push(structuredClone(before.inventory.versions.at(-1)));
  verify(partial, "consistent", "older eligible uploads can form a subset of the inventory");
  const corrupt = {
    "missing preflight": t => { delete t.preflight; },
    "no positive origin before staging": t => t.preflight.body.result.items.pop(),
    "staged list used before staging": t => t.preflight.body = t.staged.body,
    "no staged evidence": t => { delete t.staged; },
    "original absent before promotion": t => t.staged.body.result.items.pop(),
    "candidate absent before promotion": t => t.staged.body.result.items.shift(),
    "unfiltered list": t => t.staged.path = t.staged.path.split("?")[0],
    "different script": t => t.staged.path = t.staged.path.replace(before.worker.name, "other"),
    "different account": t => t.staged.path = t.staged.path.replace(before.accountId, "0".repeat(32)),
    "Worker ID endpoint": t => t.staged.path = t.staged.path.replace("scripts/" + before.worker.name,
      "workers/" + before.worker.id),
    "pagination": t => t.staged.path += "&page=1",
    "wrong method": t => t.staged.method = "HEAD",
    "request failed": t => t.staged.status = 403,
    "unsuccessful envelope": t => t.staged.body.success = false,
    "provider errors": t => t.staged.body.errors.push({ code: 1001, message: "private" }),
    "messages omitted": t => { delete t.staged.body.messages; },
    "new inventory shape": t => t.staged.body.result = t.staged.body.result.items,
    "items absent": t => { delete t.staged.body.result.items; },
    "duplicated upload": t => t.staged.body.result.items.push(t.staged.body.result.items[0]),
    "latest not first": t => t.staged.body.result.items.reverse(),
    "unknown older upload": t => t.staged.body.result.items.push({ id: randomUUID(), number: 1 }),
    "truncated version ID": t => t.staged.body.result.items[1].id = before.version.id.slice(0, 8),
    "wrong version number": t => t.staged.body.result.items[0].number--,
    "unverified number": t => { delete t.staged.body.result.items[1].number; },
    "unprojected metadata": t => t.staged.body.result.items[0].metadata = { author_email: "private" },
    "wrong stage time": t => t.staged.at--,
    "staged evidence reused during promotion": t => t.candidate[0].deployable = t.staged,
    "earlier promotion read reused before return": t => t.candidate[1].deployable = t.candidate[0].deployable,
    "not yet observed": t => t.reviewedAt--,
    "invalid review time": t => t.reviewedAt = Number.MAX_SAFE_INTEGER,
    "proof claiming an action": t => t.mayRetry = true,
    "moves latest while returning old traffic": t => t.origin.forEach(p => p.state.inventory.versions.reverse()),
    "nil deployment": t => replaceReturnId(t, "00000000-0000-0000-0000-000000000000"),
    "wrong ID type": t => replaceReturnId(t, 20),
    "version ID instead of deployment": t => replaceReturnId(t, after.version.id),
    "old version instead of deployment": t => replaceReturnId(t, before.version.id),
    "reused deployment": t => replaceReturnId(t, t.candidate[0].state.deployment.id),
    "publication operation": t => replaceReturnId(t, observation.trial.decision.operationId),
    "lease instead of deployment": t => replaceReturnId(t, observation.trial.decision.publisherLeaseId),
    "decision slot as deployment": t => replaceReturnId(t, "68a4c956-49c6-42f7-97e2-3cdfa40956ed"),
    "decision owner as deployment": t => replaceReturnId(t, observation.trial.decision.ownerId.slice(4)),
    "audit instead of deployment": t => replaceReturnId(t, observation.history.audit[0].audit_id),
    "event instead of deployment": t => replaceReturnId(t, observation.history.events[2].event_id),
    "displaced agreement": t => replaceReturnId(t, observation.trial.decision.decisionId),
    "swapped namespaces": t => t.origin.forEach(p => p.state.namespaces.local.reverse()),
    "namespace count changed": t => t.origin.forEach(p => p.state.namespaces.total++),
    "verification after an intervening version": t => {
      const older = randomUUID();
      t.origin.forEach(p => p.recent[1].id = older);
    },
    "no history": t => { delete t.observation; },
    "no private event": t => t.observation.history.events.pop(),
    "no audit event": t => t.observation.history.audit.pop(),
    "revived pending step": t => t.observation.history.steps.push({}),
    "receipt sequence advanced": t => t.observation.trial.receipt.lastSeq++,
    "provider authority": t => t.authorizes = true,
    "wrong direction": t => [t.origin, t.candidate] = [t.candidate, t.origin],
    "overlap": t => t.origin[0].at = t.candidate[1].at,
    "before observation": t => t.candidate[0].at = t.observation.observedAt - 1,
    "clock missing": t => { delete t.candidate[1].at; },
    "missing repeat": t => t.origin.pop(),
    "stale deployment": t => {
      for (const {state,recent} of t.origin) {
        state.deployment.id = recent[0].id = before.deployment.id;
      }
    },
    "other writer between deployments": t => t.origin.forEach(p => p.recent[1].id = randomUUID()),
    "old comparison without inactive details": t => {
      for (const sample of [...t.candidate, ...t.origin]) delete sample.inactiveVersion;
    },
    "both reads lose the rollback module": t => t.candidate.forEach(p => p.inactiveVersion.modules = []),
    "both reads expose latest after return": t => t.origin.forEach(p => p.inactiveVersion.urls = ["private"]),
    "substituted owner": t => t.observation.trial.decision.ownerId = randomUUID(),
    "different deployment": t => t.candidate[1].state.deployment.id = randomUUID(),
    "old inventory without new version": t => t.origin.forEach(p => p.state.inventory = before.inventory),
    "same malformed records on both reads": t => {
      for (const phase of [t.candidate,t.origin])
        for (const sample of phase) sample.state.worker.subdomain.previews_enabled = true;
    },
  };
  const mutations = {
    "no eligibility evidence": p => { delete p.deployable; },
    "unverified origin": p => p.deployable.body.result.items.pop(),
    "unverified candidate": p => p.deployable.body.result.items.shift(),
    "other deployment": p => p.deployable.deploymentId = randomUUID(),
    "missing row": p => p.recent.pop(),
    "self as predecessor": p => p.recent[1] = p.recent[0],
    "added row": p => p.recent.unshift(p.recent[0]),
    "wrong deployment receipt": p => p.recent[0].id = randomUUID(),
    "split traffic": p => p.state.deployment.versions[0].percentage = 99,
    "wrong version": p => p.state.deployment.versions[0].version_id = randomUUID(),
    "other module": p => p.state.version.modules[0].sha256 = "0".repeat(64),
    "no inactive detail": p => { delete p.inactiveVersion; },
    "active detail twice": p => p.inactiveVersion = p.state.version,
    "inactive inventory row only": p => p.inactiveVersion = p.state.inventory.versions.find(v =>
      v.id === p.inactiveVersion.id),
    "different inactive module": p => p.inactiveVersion.modules[0].sha256 = p.state.version.modules[0].sha256,
    "different inactive namespace": p => p.inactiveVersion.bindings.find(b => b.namespace_id).namespace_id = "a".repeat(32),
    "inactive alias": p => p.inactiveVersion.annotations["workers/alias"] = "private",
    "inactive routing drift": p => p.inactiveVersion.assets.config.run_worker_first = true,
    "inactive secret value": p => p.inactiveVersion.bindings.at(-3).text = "private",
    "inactive orphaned label": p => p.inactiveVersion.bindings.splice(-4, 1),
    "inactive mirror drift": p => { delete p.inactiveVersion.env[p.inactiveVersion.bindings.at(-3).name]; },
    "extra upload": p => p.state.inventory.versions.unshift({id: randomUUID(),number:100}),
    "other worker": p => p.state.worker.id = "0".repeat(32),
    "other account": p => p.state.accountId = "1".repeat(32),
    "different auth namespace": p => p.state.namespaces.local[0].id = "a".repeat(32),
    "different channel namespace": p => p.state.namespaces.local[1].id = "b".repeat(32),
    "missing retained pair": p => p.state.version.bindings.splice(-4,2),
    "orphaned retained label": p => p.state.version.bindings.splice(-3,1),
    "changed usage": p => p.state.version.usage_model = "bundled",
    "parallel URL": p => p.state.routes.push({}),
    "preview enabled": p => p.state.subdomain.previews_enabled = true,
    "unrelated CSS": p => p.state.asset.versionId = randomUUID(),
    "changed CSS": p => p.state.asset.cssSha256 = "f".repeat(64),
    "unverified inventory": p => p.state.version.aliases = ["test"],
    "invented manifest": p => p.state.version.assets.asset_manifest_sha256 = "9".repeat(64),
    "missing new version": p => p.state.inventory.versions.shift(),
    "another build": p => p.state.mainSha = "0".repeat(40),
    "extra evidence": p => p.scope = "trusted",
  };
  let rejected = 0;
  function refuse(label, mutate) {
    const copy = structuredClone(transcript);
    mutate(copy);
    verify(copy, "blocked", label);
    rejected++;
  }
  for (const [label,mutate] of Object.entries(corrupt)) refuse(label, mutate);
  for (const phase of ["candidate","origin"]) {
    for (const i of [0,1]) {
      for (const [label,mutate] of Object.entries(mutations))
        refuse(phase+" read "+i+" "+label, t => mutate(t[phase][i]));
    }
  }
  return rejected;
}
