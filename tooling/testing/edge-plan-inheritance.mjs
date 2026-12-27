// Entirely fabricated metadata, including all namespace IDs and binding text.
// No provider, executor, token, workflow or reservation is available here.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { assessInheritedTrial } from "../update-control-code-only.mjs";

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

export function inheritanceTests(fixture) {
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

  for (const [label, alter] of Object.entries({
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
