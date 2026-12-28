// Entirely fabricated metadata, including all namespace IDs and binding text.
// No provider, executor, token, workflow or reservation is available here.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { assessInheritedTrial, assessInheritedReservation } from "../update-control-code-only.mjs";
import { workerSnapshot } from "./edge-plan-worker-snapshot.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const account = "e88f25a38c797ebbbd20f470ca988083";
const origin = "https://mcp-v3-update-control.mcp-v3-update-control.workers.dev";
const base = "66f27a00-7a78-4745-8f70-5e774eddcfa0";
const next = "00000000-0000-4000-8000-000000000010";
const oldCode = "8410c9222e43191a1f65b27cd34256b82925d8f3914c6f67ce32d8c90fa1d3e6";
const newCode = "0770a9a18e97e0316e5fd21d2931af5c4fc4b5d9605f0fec13f24eca17203564";
const css = "4575ed91a3ad310dcb0546b612446e02632f0ca9168d9551fc534697f4b5917c";
const config = "b2c28f06f99a7ee3f234fc2c1fd251ab9f6821652dbff8215a7b8031e9a498d2";
const body = "2568f996822ac134bc7565740b154ac87721cecbeefa79d137041fd6021c997f";
const contentType = "application/javascript+module";
const retired = ["UPDATE_CONTROL_OAUTH_REPROVISION_HMAC_KEY", "MCP_OWNER_TOKEN"];
const moduleFor = sha256 => ({ name: "worker.js", content_type: contentType, sha256 });
const mirror = v => v.env = Object.fromEntries(v.bindings.map(({ name, ...b }) => [name, b]));
const expected = {
  mode: "offline", authorizes: false, attempted: false,
  providerManifest: "unknown", aliasInventory: "unknown",
  reservation: "required", exclusivePublisher: "required",
};

function transcript(fixture) {
  const { state: before } = fixture(undefined, account);
  const { worker, deployment, version, inventory } = before;
  worker.subdomain.url = origin;
  version.bindings[0].text = origin;
  for (const name of [...retired, "UPDATE_CONTROL_ORACLE_SOURCE_HMAC_KEY",
    "UPDATE_CONTROL_ORACLE_SOURCE_PROVIDER_TOKEN"]) version.bindings.push({ type: "secret_text", name });
  mirror(version);
  deployment.id = "0348e4fc-7fdb-485e-a890-497615741a16";
  deployment.strategy = "percentage";
  deployment.versions[0].version_id = version.id = inventory.versions[0].id = base;
  // The observed inventory had 81 entries. Simulate the other 80 IDs.
  delete inventory.versions[0].aliases;
  inventory.versions[0].number = version.number = 81;
  for (let n = 1; n <= 80; n++) {
    const id = "00000000-0000-4000-9000-" + String(n).padStart(12, "0");
    inventory.versions.push({ id, number: n });
  }
  inventory.total = inventory.versions.length;
  delete version.aliases;
  delete version.assets.asset_manifest_sha256;
  version.modules = [moduleFor(oldCode)];
  version.usage_model = "standard";
  before.asset = { path: "/assets/update-control.css", versionId: base, cssSha256: css, bytes: 20095 };
  const after = structuredClone(before);
  after.version.id = next;
  after.version.number++;
  after.version.modules = [moduleFor(newCode)];
  after.inventory.total++;
  after.inventory.versions.unshift({ id: next, number: after.version.number });
  const build = { sha: before.mainSha, ciRunId: before.ci.id, jsSha256: newCode,
    cssSha256: css, configSha256: config };
  const change = { method: "PATCH", path: "/accounts/" + account + "/workers/workers/" + worker.id +
    "/versions/latest?deploy=false", contentType: "application/merge-patch+json", bodySha256: body };
  return { before, after, build, change };
}

export function checkReviewedBody(fixture, { js, css: bytes }) {
  // The fixed module-only body excludes assets, settings and all binding values.
  const encoded = JSON.stringify({ modules: [{ name: "worker.js", content_type: contentType,
    content_base64: js.toString("base64") }] });
  const measured = transcript(fixture);
  measured.build.jsSha256 = measured.after.version.modules[0].sha256 = digest(js);
  measured.build.cssSha256 = digest(bytes);
  measured.change.bodySha256 = digest(encoded);
  const pinned = digest(js) === newCode && digest(bytes) === css;
  if (pinned) assert.equal(digest(encoded), body);
  // A later release may change the code. It cannot reuse this proof.
  assert.equal(assessInheritedTrial(measured).comparison, pinned ? "consistent" : "blocked");
}

// A future caller would have to authenticate the sources separately. All IDs are synthetic.
export function reservation(fixture = workerSnapshot, now = Date.parse("2026-12-27T08:00:00Z")) {
  const { before, build, change } = transcript(fixture);
  const id = n => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
  const ownerId = "usr_" + id(1), ledgerPath = "/lab/ledger.sqlite";
  const issuedAt = now - 5000, expiresAt = now + 60000;
  const ciRunId = before.ci.id = build.ciRunId = 60000000001;
  const run = { id: 60000000003, workflowId: 374299629, operation: "stage-inherited-module",
    event: "workflow_dispatch", actorId: 185357494, triggeringActorId: 185357494,
    repositoryId: 1379020190, branch: "main", protected: true, sha: build.sha,
    status: "in_progress", startedAt: Math.floor(issuedAt / 1000) * 1000 - 3000, attempt: 1 };
  const artifact = { id: 17000000001, runId: 60000000002, attempt: 1, expired: false,
    event: "push", repositoryId: 1379020190, branch: "main", completedAt: Math.floor(issuedAt / 1000) * 1000 - 60000, status: "completed", conclusion: "success",
    sha: build.sha, archiveSha256: digest("synthetic archive"), workflow: "update-control-edge-planning.yml",
    name: "update-control-code-" + build.sha + "-60000000002" };
  const inventory = before.inventory.versions.map(v => [v.number, v.id]).sort(([a], [b]) => b - a);
  const namespaces = before.namespaces.local.map(n => [n.class, n.id]).sort();
  // Independent projection of the synthetic origin. No secret values are available.
  const bindings = before.version.bindings.map(b => {
    const row = [b.name, b.type];
    if (b.type === "plain_text") row.push(digest(JSON.stringify(b.text)));
    if (b.type === "durable_object_namespace") row.push(b.class_name, b.namespace_id);
    return row;
  }).sort();
  const settingsSha256 = digest(JSON.stringify(["uc-origin-v2", bindings,
    [["base_path", "/"], ["run_worker_first", false]], "2026-08-17", [], "v2", false, 2]));
  const scope = { ownerId, ledgerPath, operationId: id(2), decisionId: id(3), publisherLeaseId: id(4) };
  const decision = { ...scope, purpose: "uc-worker-private-inherited-module",
    repositoryId: "repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767", account, worker: "mcp-v3-update-control",
    workerId: before.worker.id, baseVersionId: base, deploymentId: before.deployment.id, issuedAt, expiresAt,
    workflowId: run.workflowId, runId: run.id, attempt: 1, sourceSha: build.sha, ciRunId,
    bundleRunId: artifact.runId, artifactId: artifact.id, archiveSha256: artifact.archiveSha256,
    moduleSha256: newCode, cssSha256: css, configSha256: config, bodySha256: body, deploy: false,
    inventorySha256: digest(JSON.stringify(inventory)), namespaceSha256: digest(JSON.stringify(namespaces)), settingsSha256,
    providerManifest: "unknown", aliasInventory: "unknown" };
  const decisionSha256 = digest(JSON.stringify(decision));
  const binding = { kind: "uc-worker-inherited-review-v2", decisionId: scope.decisionId, ownerId, decisionSha256 };
  const createdAt = new Date(now - 20).toISOString();
  const receipt = { runId: decision.operationId, sourceCommitSha: decision.sourceSha,
    blueprintId: "uc-worker-reservation", blueprintVersion: 1,
    blueprintSha256: "2fd71dba7e071269375e59a88d8015c8009ab9a9bf60431d352354b201e97872",
    targetRelease: "uc-" + decisionSha256, status: "planned", createdAt, updatedAt: createdAt,
    lastSeq: 1, steps: [], gates: [] };
  return { before, change, build, scope, run, artifact, binding, decision, receipt, now };
}

export function inheritanceTests(fixture) {
  const report = { mode: "offline", authorizes: false, attempted: false, providerManifest: "unknown",
    aliasInventory: "unknown", exclusivePublisher: "unverified", reservation: "matching" };
  test("inherited candidate matches a separate pre-write receipt without authorizing an effect", () => {
    const t = reservation(fixture), copy = structuredClone(t);
    assert.deepEqual(assessInheritedReservation(t), report);
    assert.deepEqual(t, copy);
    t.before.inventory.versions.reverse();
    t.before.namespaces.local.reverse();
    t.before.version.bindings.reverse();
    t.before.version.assets.config = { run_worker_first: false, base_path: "/" };
    assert.deepEqual(assessInheritedReservation(t), report);
  });
  test("the last representable expiry is valid, the next millisecond is not", () => {
    const last = 8_640_000_000_000_000;
    const edge = reservation(fixture, last - 60_000);
    const overflow = reservation(fixture, last - 59_999);
    assert.equal(edge.decision.expiresAt, last);
    assert.equal(overflow.decision.expiresAt, last + 1);
    assert.deepEqual(assessInheritedReservation(edge), report);
    assert.deepEqual(assessInheritedReservation(overflow), { ...report, reservation: "blocked" });
  });
  for (const field of ["ownerId", "decisionId", "operationId", "publisherLeaseId"]) {
    for (const source of ["deployment", "active", "older"]) {
      test("inherited reservation isolates " + field + " from " + source, () => {
        const t = reservation(fixture);
        const id = source === "deployment" ? t.before.deployment.id :
          t.before.inventory.versions[source === "active" ? 0 : 17].id;
        const value = field === "ownerId" ? "usr_" + id : id;
        t.decision[field] = t.scope[field] = value;
        if (field in t.binding) t.binding[field] = value;
        if (field === "operationId") t.receipt.runId = id;
        t.binding.decisionSha256 = digest(JSON.stringify(t.decision));
        t.receipt.targetRelease = "uc-" + t.binding.decisionSha256;
        assert.deepEqual(assessInheritedReservation(t), { ...report, reservation: "blocked" });
      });
    }
  }
  const alterBindings = change => t => {
    change(t.before.version.bindings);
    mirror(t.before.version);
  };
  for (const [reason, edit] of Object.entries({
    "older review without settings": t => {
      t.binding.kind = "uc-worker-inherited-review-v1";
      delete t.decision.settingsSha256;
    },
    "unsupported review revision": t => t.binding.kind = "uc-worker-inherited-review-v1",
    "missing settings": t => delete t.decision.settingsSha256,
    "changed settings digest": t => t.decision.settingsSha256 = digest("different"),
    "other optional pair": alterBindings(b => b.splice(-2, 2, ...["TOKEN", "HMAC_KEY"].map(k =>
      ({ name: "UPDATE_CONTROL_ORACLE_CONTROL_" + k, type: "secret_text" })))),
    "flags instead of optional pair": alterBindings(b => b.splice(-2, 2, ...["PLAN", "WORKFLOW_DISPATCH"].map(k =>
      ({ name: "UPDATE_CONTROL_ORACLE_" + k + "_ENABLED", type: "plain_text", text: "0" })))),
    "other plain text": alterBindings(b => b[1].text = "another@example.test"),
    "other public URL spelling": alterBindings(b => b[0].text += "/"),
    "implicit base path": t => delete t.before.version.assets.config.base_path,
    "explicit asset fallback": t => t.before.version.assets.config.not_found_handling = "none",
    "absent compatibility flags": t => delete t.before.version.compatibility_flags,
    "changed namespace total": t => t.before.namespaces.total++,
    "inventory uses decision slot": t => {
      t.before.inventory.versions[10].id = "68a4c956-49c6-42f7-97e2-3cdfa40956ed";
      t.decision.inventorySha256 = digest(JSON.stringify(t.before.inventory.versions
        .map(v => [v.number, v.id]).sort(([a], [b]) => b - a)));
    },
    "legacy purpose": t => t.decision.purpose = "uc-worker-private-module-assets",
    "substituted manifest": t => t.decision.manifestSha256 = css,
    "invented alias inventory": t => t.decision.aliasInventory = [],
    "new manifest proof": t => t.decision.providerManifest = css,
    "wrong account": t => t.decision.account = "a".repeat(32),
    "other ledger": t => t.decision.ledgerPath += ".old",
    "owner mismatch": t => t.scope.ownerId = "usr_" + next,
    "unbound lease": t => t.decision.publisherLeaseId = t.scope.publisherLeaseId = t.scope.operationId,
    "publisher changed": t => t.scope.publisherLeaseId = next,
    "changed namespace": t => t.decision.namespaceSha256 = digest("unobserved"),
    "inventory drift": t => t.before.inventory.versions[30].id = next,
    "namespace drift": t => {
      const item = t.before.namespaces.local[0];
      item.id = t.before.version.bindings.find(b => b.class_name === item.class).namespace_id = "f".repeat(32);
      mirror(t.before.version);
    },
    "different receipt ID": t => t.receipt.runId = next,
    "wrong authority": t => t.binding.kind = "uc-worker-authority-v1",
    "invalid ledger path": t => t.scope.ledgerPath = t.decision.ledgerPath = "/lab/../v5.sqlite",
    "root as ledger path": t => t.scope.ledgerPath = t.decision.ledgerPath = "/",
    "worker as account": t => t.before.worker.id = t.decision.workerId = account,
    "empty lease ID": t => t.scope.publisherLeaseId = t.decision.publisherLeaseId = "",
    "invalid binding": t => t.binding.decisionId = next,
    "reserved slot": t => t.scope.operationId = t.decision.operationId = t.receipt.runId =
      "68a4c956-49c6-42f7-97e2-3cdfa40956ed",
    "other package": t => t.artifact.name = "some-other-archive",
    "pull request": t => t.artifact.event = "pull_request",
    "failed bundle": t => t.artifact.conclusion = "failure",
    "unfinished bundle": t => t.artifact.status = "in_progress",
    "new bundle branch": t => t.artifact.branch = "topic",
    "other repository": t => t.artifact.repositoryId++,
    "moved main": t => t.run.sha = "e".repeat(40),
    "no CI": t => t.before.ci.conclusion = "skipped",
    "dispatch before package": t => t.run.startedAt = t.artifact.completedAt - 10,
    "unprovable package order": t => t.run.startedAt = t.artifact.completedAt,
    "same second as package completion": t => t.run.startedAt = t.artifact.completedAt + 999,
    "approval in dispatch second": t => t.run.startedAt = t.decision.issuedAt,
    "fractional second in build evidence": t => t.artifact.completedAt++,
    "fractional second in dispatch evidence": t => t.run.startedAt++,
    "approval before dispatch": t => t.run.startedAt = t.decision.issuedAt + 10,
    "other worker": t => t.before.worker.id = "a".repeat(32),
    "unapproved body": t => t.decision.bodySha256 = t.change.bodySha256 = digest("tampered"),
    "routing change": t => t.decision.deploy = true,
    "reused read": t => t.decision.runId = t.run.id = 52045214185,
    "CI as dispatch": t => t.decision.runId = t.run.id = t.build.ciRunId,
    "bundle run": t => t.artifact.runId++,
    "bundle rerun": t => t.artifact.attempt++,
    "bundle expired": t => t.artifact.expired = true,
    "archive digest": t => t.artifact.archiveSha256 = digest("replacement"),
    "missing archive": t => t.artifact.archiveSha256 = t.decision.archiveSha256 = "0".repeat(64),
    "no source pin": t => t.decision.sourceSha = t.run.sha = t.before.mainSha = t.before.ci.head_sha =
      t.build.sha = t.artifact.sha = "0".repeat(40),
    "wrong operation": t => t.run.operation = "deploy",
    "owner rerun": t => t.run.attempt++,
    "different actor": t => t.run.triggeringActorId++,
    "unprotected ref": t => t.run.protected = false,
    "window too long": t => t.decision.expiresAt = t.decision.issuedAt + 1800001,
    "decision expired": t => t.now = t.decision.expiresAt,
    "outdated receipt": t => t.receipt.createdAt = t.receipt.updatedAt =
      new Date(t.decision.issuedAt - 1).toISOString(),
    "future receipt": t => t.receipt.createdAt = t.receipt.updatedAt = new Date(t.now + 1).toISOString(),
    "receipt has gates": t => t.receipt.gates.push({}),
    "receipt has steps": t => t.receipt.steps.push({}),
    "receipt already closed": t => t.receipt.status = "failed",
    "receipt sequence": t => t.receipt.lastSeq++,
    "wrong blueprint": t => t.receipt.blueprintSha256 = css,
    "unrecognized metadata": t => t.receipt.note = "hidden",
    "post-write data": t => t.after = {},
    "partial retired pair": t => t.before.version.bindings.pop(),
    "provider alias": t => t.before.inventory.versions[50].aliases = ["test"],
  })) test("inherited reservation holds on " + reason, () => {
    const t = reservation(fixture);
    edit(t);
    // A coherently reissued decision and receipt must still match independent measurements.
    t.binding.decisionSha256 = digest(JSON.stringify(t.decision));
    t.receipt.targetRelease = "uc-" + t.binding.decisionSha256;
    assert.deepEqual(assessInheritedReservation(t), { ...report, reservation: "blocked" });
  });
  test("inherited reservation binds the exact decision bytes", () => {
    for (const key of ["decision", "binding", "receipt"]) {
      const t = reservation(fixture);
      if (key === "decision") t.decision = Object.fromEntries(Object.entries(t.decision).reverse());
      if (key === "binding") t.binding.decisionSha256 = css;
      if (key === "receipt") t.receipt.targetRelease = "uc-" + css;
      assert.deepEqual(assessInheritedReservation(t), { ...report, reservation: "blocked" });
    }
  });

  const trial = () => transcript(fixture);
  test("offline inheritance compares a single successor without asserting external proof", () => {
    const t = trial(), copy = structuredClone(t);
    assert.deepEqual(assessInheritedTrial(t), { ...expected, comparison: "consistent" });
    assert.deepEqual(t, copy);
  });

  test("inventory order alone does not change the comparison", () => {
    const t = trial();
    t.before.inventory.versions.reverse();
    assert.deepEqual(assessInheritedTrial(t), { ...expected, comparison: "consistent" });
  });

  const unknown = "private-data-not-for-output";
  const changeBoth = (t, update) => {
    for (const state of [t.before, t.after]) update(state);
  };
  const edit = update => t => changeBoth(t, s => {
    update(s.version.bindings);
    mirror(s.version);
  });

  const emptyVersion = "00000000-0000-0000-0000-000000000000";
  const replaceWorker = id => t => {
    t.change.path = t.change.path.replace("/workers/" + t.before.worker.id + "/", "/workers/" + id + "/");
    changeBoth(t, s => s.worker.id = id);
  };
  for (const [label, alter] of Object.entries({
    "zero Worker identifier on both sides": replaceWorker("0".repeat(32)),
    "account in place of Worker": replaceWorker(account),
    "null Git object in both builds and CI": t => {
      t.build.sha = "0".repeat(40);
      changeBoth(t, s => s.mainSha = s.ci.head_sha = t.build.sha);
    },
    "zero namespace in both bindings and classes": t => changeBoth(t, s => {
      const b = s.version.bindings.find(v => v.namespace_id);
      const row = s.namespaces.local.find(v => v.class === b.class_name);
      b.namespace_id = row.id = "0".repeat(32);
      mirror(s.version);
    }),
    "nil successor UUID": t => t.after.version.id = t.after.inventory.versions[0].id = emptyVersion,
    "nil historical UUID": t => changeBoth(t, s => s.inventory.versions.at(-1).id = emptyVersion),
    "deployment among earlier versions": t => changeBoth(t, s => s.inventory.versions.at(-1).id = s.deployment.id),
    "different account": t => changeBoth(t, s => s.accountId = "a".repeat(32)),
    "different script": t => changeBoth(t, s => s.worker.name = "other"),
    "different origin": t => changeBoth(t, s => s.worker.subdomain.url = "https://example.org"),
    "different environment": t => changeBoth(t, s => s.environment = "preview"),
    "unreviewed observation field": t => changeBoth(t, s => s.other = unknown),
    "unexpected route setting": t => changeBoth(t, s => s.worker.subdomain.other = unknown),
    "unexpected route on older row": t => changeBoth(t, s => s.inventory.versions.at(-1).alias = unknown),
    "unexpected URL on inventory": t => changeBoth(t, s => s.inventory.aliases = [unknown]),
    "overridden destination": t => changeBoth(t, s => s.worker.references.extra = [unknown]),
    "other deployment": t => changeBoth(t, s => s.deployment.id = next),
    "other source": t => t.before.version.id = next,
    "unreviewed source module": t => t.before.version.modules[0].sha256 = newCode,
    "unreviewed candidate": t => t.after.version.modules[0].sha256 = oldCode,
    "additional source map": t => t.before.version.modules.push(moduleFor(newCode)),
    "settings inside module": t => t.after.version.modules[0].extra = unknown,
    "other CSS bytes": t => changeBoth(t, s => s.asset.cssSha256 = oldCode),
    "missing CSS bytes": t => delete t.before.asset.bytes,
    "private CSS mistaken for active": t => t.after.asset.versionId = next,
    "drift in configuration hash": t => t.build.configSha256 = newCode,
    "drift in artifact": t => t.build.jsSha256 = oldCode,
    "drift in asset hash": t => t.build.cssSha256 = oldCode,
    "mismatched CI": t => t.build.ciRunId++,
    "second CI attempt": t => changeBoth(t, s => s.ci.run_attempt++),
    "changed main": t => t.after.mainSha = "a".repeat(40),
    "unknown model": t => changeBoth(t, s => delete s.version.usage_model),
    "another model": t => changeBoth(t, s => s.version.usage_model = "bundled"),
    "route": t => t.after.routes.push({}),
    "domain": t => t.before.worker.references.domains.push({}),
    "preview switch": t => t.before.worker.subdomain.previews_enabled = true,
    "preview endpoint": t => t.after.subdomain.previews_enabled = true,
    "version URL": t => t.after.version.urls.push(unknown),
    "older version URL": t => t.after.inventory.versions[1].urls = [unknown],
    "alias on a previous upload": t => t.after.inventory.versions[1].annotations = { "workers/alias": unknown },
    "explicit alias": t => t.before.version.aliases = [unknown],
    "malformed alias list": t => t.after.inventory.versions[0].aliases = null,
    "unreviewed asset credential": t => t.after.version.assets.jwt = unknown,
    "unexpected manifest": t => changeBoth(t, s => s.version.assets.asset_manifest_sha256 = css),
    "different asset routing": t => changeBoth(t, s => s.version.assets.config.run_worker_first = true),
    "unexpected reconciliation": t => changeBoth(t, s => s.version.exports_reconciliation = {}),
    "false disabled dispatch": edit(b => b[12] = { name: "UPDATE_CONTROL_ORACLE_WORKFLOW_DISPATCH_ENABLED",
      type: "plain_text", text: "false" }),
    "other lifecycle": t => changeBoth(t, s => s.version.exports = {}),
    "migration": t => changeBoth(t, s => s.version.migrations = { deleted_classes: ["UpdateControlAuthState"] }),
    "namespace missing": t => t.before.namespaces.local.pop(),
    "namespace not SQLite": t => changeBoth(t, s => s.namespaces.local[0].sqlite = false),
    "namespace replacement": t => {
      t.after.namespaces.local[0].id = t.after.version.bindings[7].namespace_id = "a".repeat(32);
      mirror(t.after.version);
    },
    "namespace shared": edit(b => b[8].namespace_id = b[7].namespace_id),
    "other script bound": edit(b => b[7].script_name = unknown),
    "legacy secret missing": edit(b => b.splice(9, 1)),
    "second legacy secret missing": edit(b => b.splice(10, 1)),
    "unknown replacement for the first retired secret": edit(b => b[9].name = unknown),
    "unknown replacement for the second retired secret": edit(b => b[10].name = unknown),
    "secret value": edit(b => b[9].text = unknown),
    "additional secret": edit(b => b.push({ name: unknown, type: "secret_text" })),
    "unpaired optional secret": edit(b => b.pop()),
    "duplicate binding": edit(b => b.push(b[0])),
    "dispatch enabled": edit(b => b.push({ name: "UPDATE_CONTROL_ORACLE_WORKFLOW_DISPATCH_ENABLED",
      type: "plain_text", text: "1" })),
    "binding text changed": t => { t.after.version.bindings[1].text = unknown; mirror(t.after.version); },
    "inconsistent env": t => delete t.after.version.env[retired[1]],
    "extra settings": t => changeBoth(t, s => s.version.limits = {}),
    "incomplete inventory": t => t.after.inventory.total++,
    "same missing inventory on both sides": t => changeBoth(t, s => {
      s.inventory.total--; s.inventory.versions.pop();
    }),
    "changed earlier upload": t => t.after.inventory.versions[4].id = "00000000-0000-4000-8000-000000000012",
    "deployment and successor share an ID": t => {
      t.after.inventory.versions[0].id = t.after.version.id = t.before.deployment.id;
    },
    "repeated version": t => t.after.inventory.versions[0].id = base,
    "interleaved upload": t => {
      t.after.inventory.versions[0].number = ++t.after.version.number;
    },
    "lost original": t => { t.after.inventory.total--; t.after.inventory.versions.pop(); },
    "repointed traffic": t => t.after.deployment.versions[0].version_id = next,
    "traffic divided": t => t.after.deployment.versions[0].percentage = 99,
    "implicit or immediate routing": t => t.change.path = t.change.path.split("?")[0],
    "new settings or extra byte": t => t.change.bodySha256 = digest(" " + body),
    "other method": t => t.change.method = "POST",
    "other account path": t => t.change.path = t.change.path.replace(account, "a".repeat(32)),
    "unknown request property": t => t.change.alias = unknown,
    "supplied lock": t => t.exclusivePublisher = true,
    "supplied approval": t => t.reservation = { approved: true },
    "changed alias metadata on both sides": t => changeBoth(t, s => s.version.aliases = [unknown]),
    "pre-existing new latest": t => {
      const other = t.before.inventory.versions[1];
      other.number = t.before.version.number + 2;
      t.after.inventory.versions[2].number = other.number;
    },
    "unavailable readback": t => delete t.after,
  })) test("inherited code comparison refuses " + label, () => {
    const t = trial();
    alter(t);
    assert.deepEqual(assessInheritedTrial(t), { ...expected, comparison: "blocked" });
  });
}
