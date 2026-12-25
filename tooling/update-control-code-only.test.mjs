import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { checkedBuild, stageCodeOnly } from "./update-control-code-only.mjs";

const uuid = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const hash = b => createHash("sha256").update(b).digest("hex");
const worker = "mcp-v3-update-control";
const contentType = "application/javascript+module";
const origin = "https://mcp-v3-update-control.example.workers.dev";
const moduleFor = bytes => ({ name: "worker.js", content_type: contentType,
  content_base64: bytes.toString("base64") });
const local = { sha: "b".repeat(40), js: Buffer.from("export default {};"), css: Buffer.from("body{}") };
const descriptor = (name, text) => ({ type: "plain_text", name, text });

function fixture(build = local) {
  const a = {
    accountId: "1".repeat(32), workerId: "2".repeat(32), versionId: uuid(1), deploymentId: uuid(2),
    operationId: uuid(3), sha: build.sha, ciRunId: 91, jsSha256: hash(build.js),
    cssSha256: hash(build.css), manifestSha256: hash("immutable provider manifest"),
  };
  const bindings = [
    descriptor("MCP_UPDATE_CONTROL_PUBLIC_URL", origin + "/"),
    descriptor("UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL", "owner@example.test"),
    ...["ORACLE_CHANNEL_TOKEN", "ADMIN_HMAC_KEY", "TOTP_ENCRYPTION_KEY",
      "ORACLE_WORKFLOW_PROVIDER_TOKEN", "ORACLE_WORKFLOW_HMAC_KEY"]
      .map(name => ({ type: "secret_text", name: "UPDATE_CONTROL_" + name })),
    ...["AuthState", "OracleChannel"].map((kind, index) => ({
      name: index ? "UPDATE_CONTROL_ORACLE_CHANNEL" : "UPDATE_CONTROL_AUTH_STATE",
      type: "durable_object_namespace", namespace_id: String(index + 5).repeat(32),
      class_name: "UpdateControl" + kind,
    })),
  ];
  const subdomain = { enabled: true, previews_enabled: false };
  const repository = { id: 1379020190, full_name: "iFael/mcp-access-stack" };
  const state = {
    accountId: a.accountId, environment: "production", mainSha: a.sha,
    ci: { id: 91, workflow_id: 363022257, event: "push", status: "completed", conclusion: "success", run_attempt: 1,
      path: ".github/workflows/ci.yml", head_branch: "main", head_sha: a.sha, repository, head_repository: repository },
    worker: { id: a.workerId, name: worker, subdomain: { ...subdomain, url: origin },
      references: { domains: [] }, observability: { logs: { enabled: true, invocation_logs: true } } },
    routes: [], subdomain,
    deployment: { id: a.deploymentId, versions: [{ version_id: a.versionId, percentage: 100 }] },
    version: { id: a.versionId, number: 7, urls: [], annotations: {}, bindings, main_module: "worker.js",
      modules: [moduleFor(Buffer.from("export default { old: true };"))],
      compatibility_date: "2026-08-17", migration_tag: "v2", compatibility_flags: [],
      assets: { config: { base_path: "/", run_worker_first: false }, asset_manifest_sha256: a.manifestSha256 } },
    asset: { versionId: a.versionId, path: "/assets/update-control.css", manifestSha256: a.manifestSha256,
      css: Uint8Array.from(build.css) },
    inventory: { total: 1, versions: [{ id: a.versionId, number: 7 }] },
  };

  // This is a simulated *provider-wide* critical section, not GitHub concurrency.
  // The real Worker has no qualified enforcement mechanism yet.
  let held = false;
  let spent = false;
  const calls = [];
  const f = { a, state, calls, beforePatch() {}, afterPatch() {},
    otherWriter() {
      if (held) return false;
      state.inventory.versions.unshift({ id: uuid(6), number: 8 });
      state.inventory.total++;
      return true;
    },
    revoke() { held = false; },
  };
  const executor = {
    async withExclusivePublisher(intent, use) {
      assert.deepEqual(intent, a);
      if (held || spent) throw new Error("unavailable");
      held = true;
      try {
        await use({
          async read() {
            if (!held) throw new Error("stale");
            return state;
          },
          async patchOnce(request) {
            await f.beforePatch();
            if (!held || spent) throw new Error("fence lost");
            spent = true;
            calls.push(request);
            state.inventory.versions.unshift({ id: uuid(4), number: 8 });
            state.inventory.total++;
            Object.assign(state.version, { id: uuid(4), number: 8, modules: JSON.parse(request.body).modules });
            await f.afterPatch();
            return { success: true, result: { id: uuid(4) } };
          },
        });
      } finally {
        held = false;
      }
    },
  };
  f.run = () => stageCodeOnly(a, build, executor);
  return f;
}

async function positive(build) {
  const f = fixture(build);
  const prior = structuredClone(f.state.deployment);
  const receipt = await f.run();
  assert.equal(receipt.status, "staged_no_traffic");
  assert.equal(receipt.rollbackVersionId, f.a.versionId);
  assert.equal(receipt.candidateId, uuid(4));
  assert.equal(receipt.jsSha256, hash(build.js));
  assert.equal(receipt.reconciled, false);
  assert.ok(!JSON.stringify(receipt).includes("owner@example.test"));
  assert.deepEqual(f.state.deployment, prior);
  assert.equal(f.calls.length, 1);
  const { body, ...method } = f.calls[0];
  assert.deepEqual(method, {
    method: "PATCH", contentType: "application/merge-patch+json",
    path: "/accounts/" + f.a.accountId + "/workers/workers/" + f.a.workerId + "/versions/latest",
  });
  assert.ok(JSON.stringify({ modules: [moduleFor(build.js)] }) === body);
  await assert.rejects(f.run(), /UNVERIFIED/);
  assert.equal(f.calls.length, 1);
}

test("stage only, no activation, alias, settings or second submission", () => positive(local));

test("no flag, run ID, unguarded API or local queue can grant exclusivity", async () => {
  const f = fixture();
  for (const untrusted of [undefined, true, { locked: true, concurrency: worker },
    { withExclusivePublisher: async () => {} }, { patchOnce: async () => f.calls.push("write") }]) {
    await assert.rejects(stageCodeOnly(f.a, local, untrusted), /EXCLUSION_REQUIRED/);
  }
  assert.equal(f.calls.length, 0);
});

test("another writer wins before the window or loses inside the window", async () => {
  const f = fixture();
  assert.equal(f.otherWriter(), true);
  await assert.rejects(f.run(), /LATEST/);
  assert.equal(f.calls.length, 0);
  const g = fixture();
  g.beforePatch = async () => {
    assert.equal(g.otherWriter(), false);
    await assert.rejects(g.run(), /UNVERIFIED/);
  };
  g.afterPatch = () => assert.equal(g.otherWriter(), false);
  assert.equal((await g.run()).candidateId, uuid(4));
  assert.equal(g.calls.length, 1);
});

test("loss of the fence after the last read prevents the write", async () => {
  const f = fixture();
  f.beforePatch = () => { f.revoke(); assert.equal(f.otherWriter(), true); };
  await assert.rejects(f.run(), /RECONCILE_ORIGINAL_NO_RETRY/);
  assert.equal(f.calls.length, 0);
});

test("lost reply reconciles by exact successor, no automatic retry", async () => {
  const f = fixture();
  f.afterPatch = () => { throw new Error("sensitive provider response"); };
  assert.equal((await f.run()).reconciled, true);
  await assert.rejects(f.run(), /UNVERIFIED/);
  assert.equal(f.calls.length, 1);
});

const invalid = {
  "wrong account": s => s.accountId = "4".repeat(32),
  "other Worker": s => s.worker.name = "mcp-access-stack",
  "different main": s => s.mainSha = "1".repeat(40),
  "CI on other SHA": s => s.ci.head_sha = "2".repeat(40),
  "wrong CI workflow": s => s.ci.workflow_id++,
  "CI re-run": s => s.ci.run_attempt = 2,
  "CI failed": s => s.ci.conclusion = "failure",
  "CI on PR": s => s.ci.event = "pull_request",
  "split traffic": s => s.deployment.versions.push({ version_id: uuid(7), percentage: 0 }),
  "other deployment": s => s.deployment.id = uuid(9),
  "partial inventory": s => s.inventory.total++,
  "public version": s => s.version.urls.push(origin),
  "worker previews": s => s.worker.subdomain.previews_enabled = true,
  "subdomain previews": s => s.subdomain.previews_enabled = true,
  "alias without direct URL": s => s.version.annotations["workers/alias"] = "stage",
  "inventory alias": s => s.inventory.versions[0].annotations = { "workers/alias": "prod" },
  "alias list": s => s.version.aliases = ["public"],
  "unverifiable annotations": s => s.version.annotations = null,
  "unverified origin": s => {
    s.worker.subdomain.url = "https://another.example.workers.dev";
    s.version.bindings[0].text = s.worker.subdomain.url;
  },
  "zone route": s => s.routes.push("example.test/*"),
  "custom domain": s => s.worker.references.domains.push("example.test"),
  "other runtime": s => s.version.compatibility_date = "2026-08-18",
  "null compatibility flags": s => s.version.compatibility_flags = null,
  "pending lifecycle change": s => s.version.migration_tag = "v3",
  "public URL missing": s => s.version.bindings.shift(),
  "missing secret": s => s.version.bindings.splice(2, 1),
  "partial optional pair": s => s.version.bindings.splice(5, 1),
  "unredacted secret": s => s.version.bindings[2].text = "sensitive fixture",
  "duplicate binding": s => s.version.bindings.push(s.version.bindings[2]),
  "merged namespaces": s => s.version.bindings.at(-1).namespace_id = s.version.bindings.at(-2).namespace_id,
  "different DO class": s => s.version.bindings.at(-1).class_name = "Other",
  "planning enabled": s => s.version.bindings.push(descriptor("UPDATE_CONTROL_ORACLE_PLAN_ENABLED", "1")),
  "stale CSS": s => s.asset.css = Uint8Array.from([1]),
  "wrong CSS origin version": s => s.asset.versionId = uuid(8),
  "wrong provider manifest": s => s.version.assets.asset_manifest_sha256 = "6".repeat(64),
  "assets config absent": s => delete s.version.assets.config,
  "unexpected extra module": s => s.version.modules.push(moduleFor(Buffer.from("x"))),
};
for (const [reason, mutate] of Object.entries(invalid)) {
  test("no submission on " + reason, async () => {
    const f = fixture();
    mutate(f.state);
    await assert.rejects(f.run(), /^Error: UC_CANDIDATE_[A-Z_]+$/);
    assert.equal(f.calls.length, 0);
  });
}
for (const [reason, mutate] of Object.entries({
  ...invalid,
  "changed namespace": s => s.version.bindings.at(-1).namespace_id = "f".repeat(32),
  "changed routing settings": s => s.version.assets.config.run_worker_first = true,
  "changed variable": s => s.version.bindings[1].text = "not-the-owner@example.test",
  "wrong uploaded bytes": s => s.version.modules[0] = moduleFor(Buffer.from("other")),
  "extra intervening upload": s => s.inventory.versions.push({ id: uuid(5), number: 9 }),
})) {
  test("no receipt or retry on readback with " + reason, async () => {
    const f = fixture();
    f.afterPatch = () => mutate(f.state);
    await assert.rejects(f.run(), /^Error: UC_CANDIDATE_RECONCILE_ORIGINAL_NO_RETRY$/);
    await assert.rejects(f.run(), /UNVERIFIED/);
    assert.equal(f.calls.length, 1);
  });
}

test("local content must match the approved SHA and both digests", async () => {
  for (const key of ["sha", "jsSha256", "cssSha256"]) {
    const f = fixture();
    f.a[key] = "c".repeat(key === "sha" ? 40 : 64);
    await assert.rejects(f.run(), /BUILD/);
    assert.equal(f.calls.length, 0);
  }
});

// Exercise the real dry-run produced by the existing workflow, without uploading it.
if (process.env.UC_OFF_WORKER_SHA !== undefined || process.env.GITHUB_ACTIONS === "true") {
  test("checked-out Worker bundle and UI assets pass the same OFF boundary", async () => {
    const { sha, js, css } = checkedBuild(process.env.UC_OFF_WORKER_SHA);
    await positive({ sha, js, css });
    console.log(JSON.stringify({ sha, jsSha256: hash(js), cssSha256: hash(css), mode: "offline" }));
  });
}
