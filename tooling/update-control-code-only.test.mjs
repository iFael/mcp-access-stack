import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { bootstrapOnce, checkedBuild, diagnoseVersions, stageCodeOnly } from "./update-control-code-only.mjs";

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


// HTTP contract test for the time-limited personal dispatch. No real endpoints.
function bootstrapFixture(build = local) {
  const { a, state } = fixture(build);
  state.deployment.strategy = "percentage";
  const origin = state.worker.subdomain.url;
  const exports = { default: { type: "worker" } };
  for (const name of ["UpdateControlAuthState", "UpdateControlOracleChannel"]) {
    exports[name] = { type: "durable-object", storage: "sqlite" };
  }
  state.version.exports = exports;
  const actor = { login: "iFael", id: 7, type: "User" };
  const workflow = "update-control-deploy.yml";
  const path = ".github/workflows/" + workflow;
  const repo = { ...state.ci.repository, owner: actor };
  const event = { repository: repo, sender: { ...actor },
    inputs: { operation: "stage-code-only-once", expected_main_sha: a.sha } };
  const env = {
    GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true", GITHUB_REPOSITORY: repo.full_name, GITHUB_REPOSITORY_ID: String(repo.id),
    GITHUB_REPOSITORY_OWNER_ID: "7", GITHUB_ACTOR: actor.login, GITHUB_ACTOR_ID: "7",
    GITHUB_TRIGGERING_ACTOR: actor.login, GITHUB_WORKFLOW_REF: repo.full_name + "/" + path + "@refs/heads/main",
    GITHUB_WORKFLOW_SHA: a.sha, GITHUB_SHA: a.sha, GITHUB_RUN_ATTEMPT: "1", GITHUB_RUN_ID: "17",
    CLOUDFLARE_ACCOUNT_ID: a.accountId, MCP_UPDATE_CONTROL_PUBLIC_URL: origin,
    UPDATE_CONTROL_CF_API_TOKEN: "synthetic-publisher",
  };
  const start = Date.parse("2026-12-25T15:00:00Z");
  const reference = { operationId: a.operationId, accountHash: hash(a.accountId),
    base: state.version.id.slice(0,9), source: "3".repeat(40), sourceCi: 19, artifact: 14,
    archive: hash("zip"), js: a.jsSha256, css: a.cssSha256, start, end: start + 1800000 };
  const run = { id: 17, path, event: "workflow_dispatch", repository: repo, head_repository: repo,
    head_branch: "main", status: "in_progress", run_attempt: 1, head_sha: a.sha,
    actor, triggering_actor: { ...actor }, created_at: new Date(start).toISOString() };
  const writes = [], records = [];
  const f = { env, event, run, state, reference, writes, records, clock: start + 20,
    queue: [run], previous: [], beforeRead() {}, afterPatch() {}, lost: false };
  const send = async (url, init) => {
    assert.equal(init.redirect, "error");
    const json = data => new Response(JSON.stringify(data));
    const parsed = new URL(url);
    if (parsed.origin !== "https://api.cloudflare.com") {
      assert.equal(init.headers?.authorization, undefined);
      assert.equal(init.method, undefined);
      if (url === origin + "/assets/update-control.css") return new Response(state.asset.css);
      assert.equal(parsed.origin, "https://api.github.com");
      const root = "/repos/" + repo.full_name + "/";
      assert.ok(parsed.pathname.startsWith(root));
      const endpoint = parsed.pathname.slice(root.length);
      if (endpoint === "branches/main") return json({ name: "main", protected: true, commit: { sha: state.mainSha } });
      if (endpoint === "actions/runs/19") return json({ ...state.ci, id: 19, head_sha: reference.source });
      const rows = endpoint === "actions/workflows/ci.yml/runs" ? [state.ci]
        : endpoint === "actions/workflows/" + workflow + "/runs" ? f.queue : f.previous;
      return json({ total_count: rows.length, workflow_runs: rows });
    }
    assert.equal(init.headers.authorization, "Bearer synthetic-publisher");
    const prefix = "/client/v4/accounts/" + a.accountId + "/workers/";
    assert.ok(parsed.pathname.startsWith(prefix));
    const ep = parsed.pathname.slice(prefix.length);
    const versions = "workers/" + a.workerId + "/versions";
    const cf = (result, result_info) => {
      const doc = { success: true, errors: [], result, result_info };
      return f.response?.(doc, ep === versions, init.method, parsed.searchParams) ?? json(doc);
    };
    if (init.method !== undefined) {
      writes.push({ url, method: init.method, type: init.headers["content-type"], body: JSON.parse(init.body) });
      assert.equal(ep, versions + "/latest");
      const id = uuid(4);
      const number = state.version.number + 1;
      state.inventory.versions.unshift({ id, number });
      state.inventory.total++;
      Object.assign(state.version, { id, number, modules: JSON.parse(init.body).modules });
      f.afterPatch();
      if (f.lost) throw Error("server message must stay private");
      return cf({ id: f.wrongId ? uuid(9) : id });
    }
    if (ep === "workers/" + worker) {
      f.beforeRead();
      return cf(state.worker);
    }
    if (ep === "scripts/" + worker + "/deployments") return cf({ deployments: [state.deployment] });
    if (ep === "scripts/" + worker + "/subdomain") return cf(state.subdomain);
    if (ep === "scripts/" + worker + "/routes") return cf(state.routes);
    if (ep === versions) return cf(state.inventory.versions,
      { page: 1, count: state.inventory.versions.length, total_count: state.inventory.total });
    assert.equal(ep, versions + "/" + state.version.id);
    assert.equal(parsed.searchParams.get("include"), "modules,sourcemaps");
    const response = cf(state.version);
    if (f.etag) response.headers.set("etag", f.etag);
    return response;
  };
  f.send = send;
  f.go = () => bootstrapOnce(env, event, build, r => records.push(r), { send, now: () => f.clock, reference });
  return f;
}

async function bootstrapPositive(build) {
  const f = bootstrapFixture(build);
  await f.go();
  assert.deepEqual(f.writes, [{
    url: "https://api.cloudflare.com/client/v4/accounts/" + f.env.CLOUDFLARE_ACCOUNT_ID +
      "/workers/workers/" + f.state.worker.id + "/versions/latest",
    method: "PATCH", type: "application/merge-patch+json", body: { modules: [moduleFor(build.js)] },
  }]);
  assert.deepEqual(f.records.map(x => x.status),
    ["preflight", "attempting_once", "reply", "observed_after_attempt", "staged_no_traffic"]);
  assert.equal(f.records.at(-1).candidatePercentage, 0);
  assert.equal(f.records.at(-1).rollbackVersionId, uuid(1));
  assert.doesNotMatch(JSON.stringify(f.records), /synthetic-publisher|owner@example|content_base64/);
  await assert.rejects(f.go(), /BASE_OR_DUPLICATE|LATEST/);
  assert.equal(f.writes.length, 1);
}
test("operator bootstrap sends the module once and checks the immutable active deployment", () =>
  bootstrapPositive(local));

for (const [name, mutate] of Object.entries({
  "legacy mode": f => f.event.inputs.operation = "deploy",
  "unprotected ref": f => f.env.GITHUB_REF_PROTECTED = "false",
  "owner impersonation": f => f.event.sender.id++,
  "actor is bot": f => f.run.triggering_actor.type = "Bot",
  "re-run": f => f.env.GITHUB_RUN_ATTEMPT = "2",
  "wrong account": f => f.env.CLOUDFLARE_ACCOUNT_ID = "f".repeat(32),
  "main moved": f => f.state.mainSha = "3".repeat(40),
  "expected SHA": f => f.event.inputs.expected_main_sha = "a".repeat(40),
  "changed package": f => f.reference.js = hash("drift"),
  "expired approval": f => f.clock = f.reference.end,
  "other group job": f => f.previous.push({ status: "pending" }),
  "earlier dispatch": f => f.queue.push({ status: "completed", updated_at: f.run.created_at }),
  "other active version": f => f.reference.base = "abcdef12-",
  "preview enabled": f => f.state.subdomain.previews_enabled = true,
  "alias": f => f.state.version.annotations["workers/alias"] = "test",
  "CSS drift": f => f.state.asset.css = Uint8Array.of(0),
  "no provider manifest": f => delete f.state.version.assets.asset_manifest_sha256,
  "unexpected migrations": f => f.state.version.migrations = { new_tag: "v3" },
  "malformed active ID": f => f.state.deployment.versions[0].version_id = "not-a-uuid",
  "partial inventory": f => f.state.inventory.total = 11,
  "changed workflow commit": f => f.env.GITHUB_WORKFLOW_SHA = "9".repeat(40),
  "wrong original run actor": f => f.run.actor = { login: "iFael", type: "User", id: 42 },
  "DO migration": f => f.state.version.exports.UpdateControlAuthState.storage = "kv",
  "nonempty route": f => f.state.routes.push({}),
  "secret value": f => f.state.version.bindings[2].text = "do not print",
  "different version ETag at recheck": f => {
    let n = 0;
    f.beforeRead = () => { f.etag = '"version-' + ++n + '"'; };
  },
  "conflicting write at recheck": f => {
    let n = 0;
    f.beforeRead = () => { if (++n === 2) f.state.version.bindings[1].text = "changed"; };
  },
})) test("window stops before PATCH on " + name, async () => {
  const f = bootstrapFixture();
  mutate(f);
  await assert.rejects(f.go(), /^Error: UC_CANDIDATE_[A-Z_]+$/);
  assert.equal(f.writes.length, 0);
});

for (const [name, mutate] of Object.entries({
  "lost response even when successor matches": f => f.lost = true,
  "different returned ID": f => f.wrongId = true,
  "another writer": f => f.state.version.number++,
  "preview enabled": f => f.state.worker.subdomain.previews_enabled = true,
  "deployment changed": f => f.state.deployment.id = uuid(9),
  "binding change": f => f.state.version.bindings[1].text = "changed",
  "queue conflict": f => f.queue.push({ status: "waiting" }),
})) test("uncertain window never resubmits after " + name, async () => {
  const f = bootstrapFixture();
  f.afterPatch = () => mutate(f);
  await assert.rejects(f.go(), /RECONCILE_ORIGINAL_NO_RETRY/);
  assert.equal(f.writes.length, 1);
  assert.ok(!f.records.some(x => x.status === "staged_no_traffic"));
  if (f.lost) assert.equal(f.records.find(x => x.status === "observed_after_attempt").observedId, uuid(4));
});

// Exercise the real dry-run produced by the existing workflow, without uploading it.
if (process.env.UC_OFF_WORKER_SHA !== undefined || process.env.GITHUB_ACTIONS === "true") {
  test("checked-out Worker bundle and UI assets pass the same OFF boundary", async () => {
    const { sha, js, css } = checkedBuild(process.env.UC_OFF_WORKER_SHA);
    await positive({ sha, js, css });
    await bootstrapPositive({ sha, js, css });
    console.log(JSON.stringify({ sha, jsSha256: hash(js), cssSha256: hash(css), mode: "offline" }));
  });
}

function diagnosticFixture(reply) {
  const f = bootstrapFixture();
  f.event.inputs.operation = "diagnose-versions";
  const calls = [];
  const send = async (url, init) => {
    if (new URL(url).origin === "https://api.github.com") return f.send(url, init);
    const prefix = "https://api.cloudflare.com/client/v4/accounts/" + f.env.CLOUDFLARE_ACCOUNT_ID +
      "/workers/workers/";
    assert.ok(url.startsWith(prefix));
    const path = url.slice(prefix.length);
    calls.push([init.method, init.redirect, path]);
    if (path === worker) return Response.json({ success: true, errors: [], result: f.state.worker });
    return reply(calls.length - 1);
  };
  f.calls = calls;
  f.diagnose = () => diagnoseVersions(f.env, f.event, row => f.records.push(row),
    { send, now: () => f.clock, reference: f.reference });
  return f;
}

test("diagnosis reads the exact ID page once and emits only structural data", async () => {
  const f = diagnosticFixture(page => Response.json({
    success: true, errors: [], result: [{ id: uuid(page), number: page, bindings: ["sensitive"] }],
    result_info: { page, count: 1, per_page: 1, total_count: 2, total_pages: 2 },
  }));
  await f.diagnose();
  assert.deepEqual(f.calls, [["GET", "error", worker], ...[1, 2].map(page =>
    ["GET", "error", f.state.worker.id + "/versions?page=" + page + "&per_page=100"])]);
  assert.deepEqual(f.records.map(r => r.page), [null, 1, 2]);
  assert.equal(f.records[2].info_total_count, 2);
  assert.equal(f.records[1].length, 1);
  assert.equal(f.records[1].http, 200);
  assert.equal(f.records[1].result, "array");
  assert.doesNotMatch(JSON.stringify(f.records), /sensitive|workers.dev|synthetic-publisher|bindings/);
});

for (const [label, errors, codes] of [
  ["missing", undefined, []], ["null", null, []], ["empty_object", {}, []],
  ["object", { code: 1234, message: "sensitive" }, [1234]],
  ["object", { code: "sensitive" }, []], ["string", "sensitive", []],
  ["boolean", false, []], ["number", 0, []], ["nonempty", [{ code: 1234 }], [1234]],
]) test("diagnosis distinguishes " + label + " without accepting an invalid envelope", async () => {
  const f = diagnosticFixture(() => Response.json({
    success: true, errors, result: Array(81).fill({ id: "sensitive" }),
    result_info: { page: 1, count: 81, total_count: 81, per_page: 100 },
  }));
  await assert.rejects(f.diagnose(), /UC_CANDIDATE_DIAGNOSTIC_READ/);
  assert.deepEqual(f.calls.map(([method]) => method), ["GET", "GET"]);
  const row = f.records[1];
  assert.equal(row.errors, label);
  assert.deepEqual(row.codes, codes);
  assert.equal(row.length, 81);
  assert.doesNotMatch(JSON.stringify(f.records), /sensitive|message|synthetic-publisher/);
});

for (const [name, response, format, status] of [
  ["HTTP error", () => Response.json({ success: false, errors: [
    { code: 10000, message: "sensitive" }, { code: "sensitive" }] }, { status: 403 }), "object", 403],
  ["unexpected HTML", () => new Response("sensitive", { status: 502,
    headers: { "content-type": "text/html; sensitive" } }), "invalid_json", 502],
  ["empty body", () => new Response(null, { status: 204 }), "no_body", 204],
  ["no errors array", () => Response.json({ success: true, result: [] }), "object", 200],
  ["no pagination", () => Response.json({ success: true, result: [{}], errors: [] }), "object", 200],
  ["transport", () => { throw Error("sensitive"); }, "transport", null],
  ["size cap", () => new Response(new Uint8Array(16 * 1024 * 1024 + 1)), "size_limit", 200],
]) test("GET diagnostic stops and redacts " + name, async () => {
  const f = diagnosticFixture(response);
  await assert.rejects(f.diagnose(), /UC_CANDIDATE_(DIAGNOSTIC_READ|INCOMPLETE_INVENTORY)/);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(([method]) => method === "GET"));
  assert.equal(f.records[1].format, format);
  assert.equal(f.records[1].http, status);
  assert.deepEqual(f.records[1].codes, status === 403 ? [10000] : []);
  assert.doesNotMatch(JSON.stringify(f.records), /sensitive|synthetic-publisher|workers.dev|message/);
});

for (const [name, change] of Object.entries({
  "other operation": f => f.event.inputs.operation = "stage-code-only-once",
  "other actor": f => f.event.sender.id++,
  "wrong account": f => f.env.CLOUDFLARE_ACCOUNT_ID = "e".repeat(32),
  "re-run": f => f.env.GITHUB_RUN_ATTEMPT = "2",
  "moved main": f => f.state.mainSha = "c".repeat(40),
  "failed CI": f => f.state.ci.conclusion = "failure",
  "second dispatch": f => f.queue.push({ status: "completed", updated_at: f.run.created_at }),
})) test("GET diagnosis rejects " + name + " before Cloudflare", async () => {
  const f = diagnosticFixture();
  change(f);
  await assert.rejects(f.diagnose(), /UC_CANDIDATE_/);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.records, []);
});

function followUpFixture() {
  const f = diagnosticFixture(() => Response.json({ success: true, errors: [],
    result: [{ id: uuid(1), number: 1 }], result_info: { page: 1, count: 1, total_count: 1 } }));
  f.reference.diagnosisId = 18;
  f.reference.start -= 1000;
  f.prior = { ...structuredClone(f.run), id: 18, workflow_id: 374299629,
    head_sha: f.reference.source, status: "completed", conclusion: "failure",
    created_at: new Date(f.reference.start).toISOString(),
    updated_at: new Date(f.reference.start + 500).toISOString() };
  f.queue.push(f.prior);
  return f;
}

test("GET follow-up requires the exact completed diagnostic", async () => {
  const f = followUpFixture();
  await f.diagnose();
  assert.deepEqual(f.calls.map(([method]) => method), ["GET", "GET"]);
});

for (const [name, mutate] of Object.entries({
  "missing prior": f => f.queue.pop(),
  "changed SHA": f => f.prior.head_sha = f.run.head_sha,
  "other actor": f => f.prior.triggering_actor.id++,
  "other workflow": f => f.prior.workflow_id++,
  "prior retry": f => f.prior.run_attempt++,
  "other conclusion": f => f.prior.conclusion = "success",
  "still pending": f => f.prior.status = "waiting",
  "overlap": f => f.prior.updated_at = f.run.created_at,
  "another dispatch": f => f.queue.push({ ...f.prior, id: 20 }),
  "wrong time order": f => f.prior.created_at = f.run.created_at,
})) test("no provider read on " + name, async () => {
  const f = followUpFixture();
  mutate(f);
  await assert.rejects(f.diagnose(), /UC_CANDIDATE_(PRIOR_RUN|QUEUE)/);
  assert.deepEqual(f.calls, []);
});

test("stage cannot inherit the GET-only queue exception", async () => {
  const f = followUpFixture();
  f.event.inputs.operation = "stage-code-only-once";
  await assert.rejects(f.go(), /UC_CANDIDATE_QUEUE/);
  assert.equal(f.writes.length, 0);
});

// Use the observed page shape with synthetic identifiers and no provider content.
function inventoryFixture(total = 81) {
  const f = bootstrapFixture();
  const rows = f.state.inventory.versions;
  rows[0].number = f.state.version.number = total;
  for (let n = total - 1; n > 0; n--) rows.push({ id: uuid(n + 10), number: n });
  f.state.inventory.total = total;
  f.response = (doc, list, method, query) => {
    if (!list) return;
    doc.errors = null;
    const page = Number(query.get("page"));
    doc.result = doc.result.slice((page - 1) * 100, page * 100);
    Object.assign(doc.result_info, { page, per_page: 100, count: doc.result.length });
    return f.page?.(doc) ?? Response.json(doc);
  };
  return f;
}

test("81 complete versions with literal null errors allow only the verified module update", async () => {
  const f = inventoryFixture();
  const counts = [];
  f.page = doc => { counts.push(doc.result_info.count); };
  await f.go();
  assert.deepEqual(counts, [81, 81, 82]);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.writes[0].body, { modules: [moduleFor(local.js)] });
  assert.equal(f.records.at(-1).status, "staged_no_traffic");
});

for (const [name, mutate] of Object.entries({
  "missing errors": d => { delete d.errors; },
  "empty object": d => { d.errors = {}; },
  "scalar": d => { d.errors = false; },
  "reported error": d => { d.errors = [{ code: 1234, message: "sensitive" }]; },
  "reported error object": d => { d.errors = { code: 1234 }; },
  "unsuccessful": d => { d.success = false; },
  "embedded error": d => { d.error = "sensitive"; },
  "failed HTTP": d => Response.json(d, { status: 403 }),
  "non-JSON": () => new Response("sensitive"),
  "transport": () => { throw Error("sensitive"); },
  "partial HTTP even with errors array": d => Response.json({ ...d, errors: [] }, { status: 206 }),
  "partial HTTP": d => Response.json(d, { status: 206 }),
  "nonempty message": d => { d.messages = [{ code: 1 }]; },
  "wrong page": d => { d.result_info.page++; },
  "null errors on empty page": d => { d.result = []; d.result_info.count = 0; },
  "wrong count": d => { d.result_info.count--; },
  "wrong page size": d => { d.result_info.per_page = 1; },
  "wrong page total": d => { d.result_info.total_pages = 2; },
  "short page": d => { d.result_info.total_count++; },
  "duplicate": d => { d.result[1].id = d.result[0].id; },
  "alias": d => { d.result[1].annotations = { "workers/alias": "sensitive" }; },
})) test("no PATCH for invalid version list with " + name, async () => {
  const f = inventoryFixture();
  f.page = mutate;
  await assert.rejects(f.go(), /UC_CANDIDATE_/);
  assert.equal(f.writes.length, 0);
  assert.doesNotMatch(JSON.stringify(f.records), /sensitive/);
  if (["failed HTTP", "non-JSON", "transport"].includes(name)) {
    assert.equal(f.records[0].endpoint, "VERSIONS");
    assert.equal(f.records[0].errors, "unreadable");
    assert.equal(f.records[0].http, name === "transport" ? null : name === "failed HTTP" ? 403 : 200);
  }
});

test("null is not an empty array on other GETs or a PATCH reply", async () => {
  for (const patch of [false, true]) {
    const f = bootstrapFixture();
    f.response = (doc, list, method) => {
      if (!list && (method === "PATCH") === patch) return Response.json({ ...doc, errors: null });
    };
    await assert.rejects(f.go(), patch ? /RECONCILE_ORIGINAL_NO_RETRY/ : /UC_CANDIDATE_/);
    assert.equal(f.writes.length, Number(patch));
    assert.ok(!f.records.some(row => row.status === "staged_no_traffic"));
  }
});

test("complete inventory crosses the 100-row boundary on readback", async () => {
  const f = inventoryFixture(100);
  const pages = [];
  f.page = doc => { pages.push([doc.result_info.page, doc.result.length]); };
  await f.go();
  assert.deepEqual(pages, [[1, 100], [1, 100], [1, 100], [2, 1]]);
  assert.equal(f.records.at(-1).candidatePercentage, 0);
});

for (const at of [2, 3]) test("list error on observation " + at + " stops without retry", async () => {
  const f = inventoryFixture();
  let n = 0;
  f.page = d => { if (++n === at) d.errors = [{ code: 1234 }]; };
  await assert.rejects(f.go(), at === 2 ? /VERSIONS/ : /RECONCILE_ORIGINAL_NO_RETRY/);
  assert.equal(f.writes.length, at === 2 ? 0 : 1);
  assert.equal(n, at);
  assert.ok(!f.records.some(row => row.status === "staged_no_traffic"));
});

function stageWithHistory() {
  const f = followUpFixture();
  f.event.inputs.operation = "stage-code-only-once";
  f.reference.priorRuns = [f.prior, { ...f.prior, id: 20 }, { ...f.prior, id: 21 }]
    .map(row => [row.id, row.head_sha]);
  f.queue.push({ ...f.prior, id: 20 }, { ...f.prior, id: 21 });
  return f;
}

test("stage recognizes only its reconciled terminal runs", async () => {
  const f = stageWithHistory();
  await f.go();
  assert.equal(f.writes.length, 1);
});

for (const [name, mutate] of Object.entries({
  "one missing": f => f.queue.pop(),
  "different SHA": f => f.prior.head_sha = "a".repeat(40),
  "another attempt": f => f.queue[2].run_attempt++,
  "different conclusion": f => f.queue[3].conclusion = "success",
  "another run": f => f.queue.push({ ...f.prior, id: 22 }),
  "new run after preflight": f => { f.beforeRead = () => f.queue.push({ ...f.prior, id: 23 }); },
})) test("no stage on changed history: " + name, async () => {
  const f = stageWithHistory();
  mutate(f);
  await assert.rejects(f.go(), /UC_CANDIDATE_(QUEUE|PRIOR_RUN)/);
  assert.equal(f.writes.length, 0);
});
