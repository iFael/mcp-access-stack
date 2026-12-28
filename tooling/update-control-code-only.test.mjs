import test from "node:test";
import { checkReviewedBody, inheritanceTests } from "./testing/edge-plan-inheritance.mjs";
import assert from "node:assert/strict";
import { bootstrapOnce, checkedBuild, diagnoseVersions, stageCodeOnly, inheritedBindings, releaseManifest } from "./update-control-code-only.mjs";
import { uuid, hash, worker, origin, moduleFor, local, descriptor, workerSnapshot }
  from "./testing/edge-plan-worker-snapshot.mjs";

function fixture(build = local, accountId) {
  const { a, state } = workerSnapshot(build, accountId);
  // This is a simulated *provider-wide* critical section, not GitHub concurrency.
  // The real Worker has no qualified enforcement mechanism yet.
  let held = false;
  let spent = false;
  const calls = [];
  const f = { a, state, calls, beforePatch() {}, afterPatch() {},
    reply: { success: true, errors: [], result: { id: uuid(4) } },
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
            state.inventory.versions.unshift({ id: uuid(4), number: 8, aliases: [] });
            state.inventory.total++;
            Object.assign(state.version, { id: uuid(4), number: 8, modules: JSON.parse(request.body).modules });
            await f.afterPatch();
            return f.reply;
          },
        });
      } finally {
        held = false;
      }
    },
  };
  f.executor = executor;
  f.run = () => stageCodeOnly(a, build, executor);
  return f;
}

inheritanceTests(fixture);

for (const overlap of ["serial", "concurrent"]) {
  test("reject callback reuse even if the executor hides the second denial " + overlap, async () => {
    const f = fixture();
    const broken = {
      async withExclusivePublisher(intent, use) {
        return f.executor.withExclusivePublisher(intent, async window => {
          const first = use(window);
          if (overlap === "serial") await first;
          await use(window).catch(() => {});
          await first;
        });
      },
    };
    await assert.rejects(stageCodeOnly(f.a, local, broken),
      overlap === "serial" ? /RECONCILE_ORIGINAL_NO_RETRY/ : /EXCLUSION_REQUIRED/);
    assert.equal(f.calls.length, overlap === "serial" ? 1 : 0);
  });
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
    path: "/accounts/" + f.a.accountId + "/workers/workers/" + f.a.workerId + "/versions/latest?deploy=false",
  });
  assert.ok(JSON.stringify({ modules: [moduleFor(build.js)] }) === body);
  await assert.rejects(f.run(), /UNVERIFIED/);
  assert.equal(f.calls.length, 1);
}

test("stage only, no activation, alias, settings or second submission", () => positive(local));

test("every upload has explicit alias coverage and both local classes match by ID", async () => {
  const f = fixture();
  f.state.inventory.versions.push({ id: uuid(7), number: 6, aliases: [], urls: [] });
  f.state.inventory.total++;
  f.state.namespaces.local.reverse();
  f.state.namespaces.total++; // One unrelated namespace on the account.
  const result = await f.run();
  assert.equal(result.status, "staged_no_traffic");
  assert.equal(f.calls.length, 1);
});

test("no flag, run ID, unguarded API or local queue can grant exclusivity", async () => {
  const f = fixture();
  for (const untrusted of [undefined, true, { locked: true, concurrency: worker },
    { withExclusivePublisher: async () => {} }, { patchOnce: async () => f.calls.push("write") }]) {
    await assert.rejects(stageCodeOnly(f.a, local, untrusted), /EXCLUSION_REQUIRED/);
  }
  assert.equal(f.calls.length, 0);
});

// Deliberately detach the callback while the inner test publisher is still
// usable. A local denial must end the callback even if the executor is broken.
test("a detached callback with an immediately available snapshot cannot write", async () => {
  const f = fixture();
  let pending;
  const broken = {
    async withExclusivePublisher(intent, use) {
      pending = f.executor.withExclusivePublisher(intent, use);
    },
  };
  const operation = stageCodeOnly(f.a, local, broken);
  await Promise.all([assert.rejects(operation, /EXCLUSION_REQUIRED/), assert.rejects(pending, /EXCLUSION_REQUIRED/)]);
  assert.equal(f.calls.length, 0);
});

for (const stop of ["entry", "read", "patch", "readback"]) {
  test("a closed publisher callback cannot resume at " + stop, async () => {
    const f = fixture(), paused = Promise.withResolvers(), resume = Promise.withResolvers();
    const calls = [];
    let pending;
    async function waitAt(phase) {
      calls.push(phase);
      if (phase === stop) {
        paused.resolve();
        await resume.promise;
      }
    }
    const broken = {
      async withExclusivePublisher(intent, use) {
        pending = f.executor.withExclusivePublisher(intent, async window => {
          await waitAt("entry");
          await use({
            async read() {
              const result = await window.read();
              await waitAt(f.calls.length ? "readback" : "read");
              return result;
            },
            async patchOnce(request) {
              const result = await window.patchOnce(request);
              await waitAt("patch");
              return result;
            },
          });
        });
        await paused.promise;
        if (stop === "patch") throw Error("private");
      },
    };
    const attempted = stop === "patch" || stop === "readback";
    await assert.rejects(stageCodeOnly(f.a, local, broken),
      attempted ? /RECONCILE_ORIGINAL_NO_RETRY/ : /EXCLUSION_REQUIRED/);
    resume.resolve();
    await assert.rejects(pending, /EXCLUSION_REQUIRED/);
    assert.equal(f.calls.length, attempted ? 1 : 0);
    assert.equal(calls.at(-1), stop);
  });
}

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

for (const [label, alter] of Object.entries({
  "missing errors": reply => delete reply.errors,
  "null errors in a mutation": reply => reply.errors = null,
  "provider errors": reply => reply.errors = [{ message: "private" }],
  "conflicting version": reply => reply.result.id = uuid(8),
})) test("uncertain version response with " + label + " has no receipt or retry", async () => {
  const f = fixture();
  alter(f.reply);
  await assert.rejects(f.run(), /^Error: UC_CANDIDATE_RECONCILE_ORIGINAL_NO_RETRY$/);
  await assert.rejects(f.run(), /UNVERIFIED/);
  assert.equal(f.calls.length, 1);
});

const invalid = {
  "missing explicit alias inventory": s => delete s.version.aliases,
  "activated staging preview": s => s.inventory.versions[0].urls = ["https://example.invalid/"],
  "malformed namespace identity": s => s.namespaces.local[1].script = "external",
  "module payload has extra fields": s => s.version.modules[0].extra = true,
  "incomplete alias coverage": s => delete s.inventory.versions[0].aliases,
  "unknown aliases on an older upload": s => {
    s.inventory.versions.push({ id: uuid(87), number: 6 });
    s.inventory.total++;
  },
  "missing namespace inventory": s => delete s.namespaces,
  "invalid namespace count": s => s.namespaces.total = 1,
  "namespace class borrowed from another Worker": s => s.namespaces.local[1].class = "DifferentClass",
  "namespace identifier mismatch": s => s.namespaces.local[0].id = "9".repeat(32),
  "namespace SQLite unreported": s => delete s.namespaces.local[0].sqlite,
  "namespace not on SQLite": s => s.namespaces.local[1].sqlite = false,
  "unverified extra class": s => s.namespaces.local.push(structuredClone(s.namespaces.local[0])),
  "declarative class management": s => s.version.exports = { default: { type: "worker" } },
  "unreconciled class transfer": s => s.version.exports_reconciliation = { transferred: ["example"] },
  "unreviewed top level setting": s => s.version.limits = { cpu_ms: 20 },
  "usage model allowed for observation only": s => s.version.usage_model = "standard",
  "unknown routing setting": s => s.version.assets.config.extra = true,
  "non-default routing": s => s.version.assets.config.run_worker_first = true,
  "hidden asset changes": s => s.version.assets.extra = true,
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
  "old aliased version": s => {
    s.inventory.versions.push({ id: uuid(87), number: 6, annotations: { "workers/alias": "live" } });
    s.inventory.total++;
  },
  "unverifiable inventory annotations": s => s.inventory.versions[0].annotations = null,
  "non-empty inventory aliases": s => s.inventory.versions[0].aliases = ["live"],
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
  "workflow dispatch enabled": s => s.version.bindings.push(descriptor("UPDATE_CONTROL_ORACLE_WORKFLOW_DISPATCH_ENABLED", "1")),
  "unknown dispatch mode": s => s.version.bindings.push(descriptor("UPDATE_CONTROL_ORACLE_WORKFLOW_DISPATCH_ENABLED", "true")),
  "unexpected DO attribute": s => s.version.bindings.at(-1).namespace = "remote",
  "ambiguous variable descriptor": s => s.version.bindings[0].other = "sensitive",
  "pending migration": s => s.version.migrations = { new_tag: "v3" },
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
  "alias added to former active": s => s.inventory.versions[1].annotations = { "workers/alias": "live" },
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
function bootstrapFixture(build = local, accountId) {
  const { a, state } = fixture(build, accountId);
  // Preserve the historical wire responses of the expired workflow.
  delete state.version.aliases;
  delete state.inventory.versions[0].aliases;
  delete state.namespaces;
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
    checkReviewedBody(fixture, { js, css });
    await positive({ sha, js, css });
    await bootstrapPositive({ sha, js, css });
    console.log(JSON.stringify({ sha, jsSha256: hash(js), cssSha256: hash(css), mode: "offline" }));
  });
}

function diagnosticFixture(accountId) {
  const f = bootstrapFixture(local, accountId);
  f.event.inputs.operation = "diagnose-versions";
  f.run.workflow_id = 374299629;
  f.reference.start -= 10000;
  f.reference.authorized = f.reference.start + 5000;
  f.reference.diagnosticRuns = [18, 20, 21, 22].map((id, i) => [id, String(i + 1).repeat(40)]);
  for (const [id, head_sha] of f.reference.diagnosticRuns) {
    f.queue.push({ ...structuredClone(f.run), id, head_sha, status: "completed", conclusion: "failure",
      created_at: new Date(f.reference.start).toISOString(),
      updated_at: new Date(f.reference.start + 500).toISOString() });
  }
  f.prior = f.queue[1];
  f.state.version.aliases = [];
  f.state.version.env = Object.fromEntries(f.state.version.bindings.map(({ name, ...b }) => [name, b]));
  f.calls = [];
  f.sendGuarded = async (url, init) => {
    const parsed = new URL(url);
    const service = parsed.origin === "https://api.github.com" ? "github"
      : parsed.origin === "https://api.cloudflare.com" ? "cloudflare" : "css";
    f.calls.push({ service, method: init.method, redirect: init.redirect, path: parsed.pathname,
      auth: init.headers?.authorization, body: init.body });
    const raw = await f.send(url, { ...init, method: undefined });
    raw.headers.set("content-type", service === "css" ? "text/css" : "application/json");
    return await f.intercept?.(parsed, raw, f.calls.length) ?? raw;
  };
  f.diagnose = () => diagnoseVersions(f.env, f.event, row => f.records.push(row),
    { send: f.sendGuarded, now: () => f.clock, reference: f.reference });
  f.observations = () => f.records.filter(row => row.status === "observation");
  return f;
}

function assertPrivate(f) {
  assert.equal(f.writes.length, 0);
  assert.ok(f.calls.every(c => c.method === "GET" && c.redirect === "error" && !c.body &&
    c.auth === (c.service === "cloudflare" ? "Bearer synthetic-publisher" : undefined)));
  assert.doesNotMatch(JSON.stringify(f.records), /sensitive|synthetic-publisher|workers\.dev|content_base64|owner@example|github\.com/);
  assert.ok(!f.records.some(row => row.status === "attempting_once"));
}

test("two serial GET rounds qualify the exact deployed snapshot without staging", async () => {
  const f = diagnosticFixture();
  f.intercept = async (url, raw) => {
    if (url.pathname.endsWith("/versions")) {
      const d = await raw.json();
      return Response.json({ ...d, errors: null, result_info: { ...d.result_info, per_page: 100 } });
    }
  };
  await f.diagnose();
  assertPrivate(f);
  const order = ["head", "source", "ci", "deployQueue", "adminQueue", "oauthQueue",
    "worker", "deployments", "subdomain", "routes", "versions", "version", "css"];
  assert.deepEqual(f.records.filter(r => r.endpoint).map(r => r.endpoint), [...order, ...order]);
  assert.equal(f.calls.length, 26);
  assert.equal(f.observations().length, 2);
  assert.ok(f.observations().every(o => o.stable && Object.values(o.flags).every(Boolean)));
  assert.equal(f.records.at(-1).status, "get_checks_passed");
});

for (const [i, endpoint] of ["head", "source", "ci", "deployQueue", "adminQueue", "oauthQueue"].entries()) {
  test("identify the failed public GET " + endpoint + " and withhold Cloudflare", async () => {
    const f = diagnosticFixture();
    f.intercept = (path, raw, index) => index === i + 1 ? new Response("sensitive", { status: 502,
      headers: { "x-ratelimit-reset": "sensitive", "x-ratelimit-remaining": "15" } }) : raw;
    await assert.rejects(f.diagnose(), /GITHUB_READ/);
    assertPrivate(f);
    assert.equal(f.calls.length, 6);
    assert.ok(f.calls.every(c => c.service === "github"));
    const denial = f.records.find(r => r.http === 502);
    assert.equal(denial.endpoint, endpoint);
    assert.equal(denial["x-ratelimit-remaining"], 15);
    assert.equal(denial.bytes, 9);
  });
}

for (const [key, reply] of [
  ["HTTP", () => new Response("sensitive", { status: 429 })],
  ["retry", () => Response.json({}, { headers: { "retry-after": "5" } })],
  ["quota", () => Response.json({}, { headers: { "x-ratelimit-remaining": "0" } })],
]) test("no later call on rate signal " + key, async () => {
  const f = diagnosticFixture();
  f.intercept = reply;
  await assert.rejects(f.diagnose());
  assert.equal(f.calls.length, 1);
  assertPrivate(f);
});

test("report all independent mismatches even without a manifest or alias evidence", async () => {
  const f = diagnosticFixture();
  delete f.state.version.assets.asset_manifest_sha256;
  delete f.state.version.aliases;
  f.state.version.exports.UpdateControlAuthState.state = "expecting-transfer";
  f.state.version.bindings[2].text = "sensitive";
  f.state.asset.css = Uint8Array.of(1);
  f.state.version.modules.push({ name: "sensitive" });
  f.state.routes.push({});
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.equal(f.observations().length, 2);
  for (const { flags } of f.observations()) {
    for (const k of ["routeCoverage", "aliasesExplicitlyEmpty", "manifest", "css", "exports",
      "moduleLayout", "descriptors", "secretDescriptors", "envMirror"]) assert.equal(flags[k], false, k);
  }
});

test("no derived request to an untrusted target", async () => {
  const f = diagnosticFixture();
  f.state.worker.id = "https://sensitive";
  f.state.worker.subdomain.url = "https://sensitive";
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.ok(f.calls.every(c => !c.path.includes("sensitive") && c.service !== "css"));
  assert.ok(f.observations().every(o => !o.detailRequested && !o.cssRequested));
});

test("an unverified version envelope cannot pass even if the shape looks usable", async () => {
  const f = diagnosticFixture();
  f.intercept = async (u, raw) => {
    if (u.pathname.includes("/versions/")) return Response.json({ ...await raw.json(), errors: null });
  };
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.ok(f.observations().every(o => o.flags.manifest && !o.flags.detailEnvelope));
});

test("second read detects drift even between individually valid snapshots", async () => {
  const f = diagnosticFixture();
  let n = 0;
  f.beforeRead = () => { f.etag = String(++n); };
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.equal(f.observations()[1].stable, false);
});

test("another dispatch between rounds fences the second cloud read", async () => {
  const f = diagnosticFixture();
  f.beforeRead = () => f.previous.push({ status: "waiting" });
  await assert.rejects(f.diagnose(), /QUEUE/);
  assertPrivate(f);
  assert.equal(f.observations().length, 1);
});

for (const [label, errors, codes] of [
  ["missing", undefined, []], ["empty_object", {}, []],
  ["object", { code: 1234, message: "sensitive" }, [1234]],
  ["object", { code: "sensitive" }, []], ["string", "sensitive", []],
  ["boolean", false, []], ["number", 0, []], ["nonempty", [{ code: 1234 }], [1234]],
]) test("diagnosis distinguishes " + label + " without accepting an invalid envelope", async () => {
  const f = diagnosticFixture();
  f.intercept = u => u.pathname.endsWith("/versions") ? Response.json({
    success: true, errors, result: Array(81).fill({ id: "sensitive" }),
    result_info: { page: 1, count: 81, total_count: 81, per_page: 100 },
  }) : undefined;
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  const row = f.records.find(r => r.endpoint === "versions");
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
  const f = diagnosticFixture();
  f.intercept = u => u.pathname.endsWith("/versions") ? response() : undefined;
  await assert.rejects(f.diagnose(), /UC_CANDIDATE_/);
  assertPrivate(f);
  const row = f.records.find(r => r.endpoint === "versions");
  assert.equal(row.format, format);
  assert.equal(row.http, status);
  assert.deepEqual(row.codes, status === 403 ? [10000] : []);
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
  assert.ok(f.calls.every(c => c.service === "github"));
  assertPrivate(f);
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
  const f = diagnosticFixture();
  mutate(f);
  await assert.rejects(f.diagnose(), /UC_CANDIDATE_(PRIOR_RUN|QUEUE)/);
  assert.ok(f.calls.every(c => c.service === "github"));
  assertPrivate(f);
});

test("stage cannot inherit the GET-only queue exception", async () => {
  const f = diagnosticFixture();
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
  "alias array in history": d => { d.result[1].aliases = ["sensitive"]; },
  "version URL in history": d => { d.result[1].urls = ["sensitive"]; },
  "malformed URLs in history": d => { d.result[1].urls = null; },
  "unverifiable annotations": d => { d.result[1].annotations = null; },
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
  const f = diagnosticFixture();
  f.event.inputs.operation = "stage-code-only-once";
  f.reference.priorRuns = [f.prior, { ...f.prior, id: 20 }, { ...f.prior, id: 21 }]
    .map(row => [row.id, row.head_sha]);
  f.queue.splice(2, 3, { ...f.prior, id: 20 }, { ...f.prior, id: 21 });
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

test("report concurrent GitHub failures together before any protected read", async () => {
  const f = diagnosticFixture();
  f.state.mainSha = "c".repeat(40);
  f.run.triggering_actor.id = "7";
  f.state.ci.conclusion = "failure";
  f.queue[1].run_attempt = 2;
  f.previous.push({ status: "waiting" });
  await assert.rejects(f.diagnose(), /HEAD/);
  assertPrivate(f);
  const { flags } = f.records.find(r => r.status === "github_checks");
  for (const key of ["HEAD", "RUN", "REFERENCE_CI", "MAIN_CI", "PRIOR_RUN", "QUEUE"]) {
    assert.equal(flags[key], false, key);
  }
  assert.equal(f.calls.length, 6);
});

test("two complete observations with paginated version lists", async () => {
  const f = diagnosticFixture();
  const rows = f.state.inventory.versions;
  f.state.version.number = rows[0].number = 101;
  for (let i = 1; i <= 100; i++) rows.push({ id: uuid(i + 10), number: i });
  f.response = (doc, list, method, search) => {
    if (!list) return;
    const page = Number(search.get("page"));
    const result = rows.slice((page - 1) * 100, page * 100);
    return Response.json({ ...doc, result, errors: null, result_info: { page, per_page: 100,
      count: result.length, total_count: 101, total_pages: 2 } });
  };
  await f.diagnose();
  assertPrivate(f);
  assert.deepEqual(f.records.filter(r => r.endpoint === "versions").map(r => r.page), [1, 2, 1, 2]);
});

for (const bad of [{ state: "active" }, { state: "created", storage: "kv" },
  { state: "created", transfer_from: "sensitive" }]) {
  test("reject unproven local SQLite export " + Object.keys(bad).join("/"), async () => {
    const f = diagnosticFixture();
    Object.assign(f.state.version.exports.UpdateControlAuthState, bad);
    await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
    assertPrivate(f);
    assert.ok(f.observations().every(o => !o.flags.exports));
  });
}

test("documented created does not qualify or open the existing stage gate", async () => {
  const f = diagnosticFixture();
  f.state.version.exports.UpdateControlAuthState.state = "created";
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.ok(f.observations().every(o => o.flags.exports && !o.flags.stageExports
    && o.exportsState.includes("created")));
  const stage = bootstrapFixture();
  stage.state.version.exports.UpdateControlAuthState.state = "created";
  await assert.rejects(stage.go(), /EXPORTS/);
  assert.equal(stage.writes.length, 0);
});

function releaseFixture(accountId) {
  const f = diagnosticFixture(accountId);
  f.event.inputs.operation = "qualify-module-assets";
  const v = f.state.version;
  f.response = (doc, list) => {
    if (list) return Response.json({ ...doc, errors: null, result_info: { ...doc.result_info, per_page: 100 } });
  };
  f.reference.rollback = v.id;
  const prior = { ...structuredClone(f.prior), id: 23, head_sha: "9".repeat(40) };
  f.queue.push(prior);
  f.reference.diagnosticRuns.push([prior.id, prior.head_sha]);
  delete v.exports;
  delete v.aliases;
  delete v.assets.asset_manifest_sha256;
  f.state.asset.css = Uint8Array.of(1);
  f.namespaces = v.bindings.filter(b => b.namespace_id).map(b =>
    ({ class: b.class_name, script: worker, id: b.namespace_id, use_sqlite: true }));
  const previous = f.send;
  f.send = async (url, init) => {
    if (!url.includes("/durable_objects/")) return previous(url, init);
    assert.equal(url, "https://api.cloudflare.com/client/v4/accounts/" + f.env.CLOUDFLARE_ACCOUNT_ID
      + "/workers/durable_objects/namespaces?page=1&per_page=100");
    const count = f.namespaces.length;
    return Response.json({ success: true, errors: [], result: f.namespaces,
      result_info: { page: 1, per_page: 100, count, total_count: count } });
  };
  return f;
}

function nullableNamespaces(change = () => {}, status = 200) {
  const f = releaseFixture();
  f.intercept = async (url, response) => {
    if (!url.pathname.endsWith("/durable_objects/namespaces")) return response;
    const doc = await response.json();
    doc.errors = null;
    change(doc);
    return Response.json(doc, { status });
  };
  return f;
}

test("nullable namespace envelope proves only a complete read without granting a write", async () => {
  const f = nullableNamespaces();
  await assert.rejects(f.diagnose(), /EXTERNAL_PROOF_REQUIRED/);
  assertPrivate(f);
  const rows = f.records.filter(r => r.endpoint === "namespaces");
  assert.equal(rows.length, 2);
  assert.ok(rows.every(r => r.accepted && r.http === 200 && r.errors === "null" && r.length === 2));
  assert.equal(f.observations().length, 2);
  assert.ok(f.observations().every(o => o.flags.namespaceCoverage && o.flags.namespaceMatch && o.flags.sqlite));
  const last = f.records.at(-1);
  assert.equal(last.status, "release_hold");
  assert.equal(last.assetSessionAuthority, "unverified");
  assert.equal(last.externalPublisherExclusion, "unverified");
  assert.equal(last.durablePrewrite, "unverified");
  assert.equal(last.attempted, false);
});

for (const [label, mutate, status] of [
  ["other HTTP status", () => {}, 201],
  ["error despite success", d => d.errors = [{ message: "sensitive" }]],
  ["contradictory error", d => d.error = "sensitive"],
  ["partial notice", d => d.messages = ["sensitive"]],
  ["missing success", d => delete d.success],
  ["extra envelope field", d => d.sensitive = true],
  ["non-array", d => d.result = {}],
  ["empty response", d => { d.result = []; d.result_info.count = d.result_info.total_count = 0; }],
  ["missing page", d => delete d.result_info.page],
  ["wrong page", d => d.result_info.page = 2],
  ["page size", d => d.result_info.per_page = 2],
  ["partial page", d => d.result_info.total_count = 3],
  ["mismatched count", d => d.result_info.count = 1],
  ["page total", d => d.result_info.total_pages = 2],
  ["ambiguous cursor", d => d.result_info.cursor = "sensitive"],
  ["too many pages", d => d.result_info.total_count = 10001],
  ["missing row", d => d.result[0] = null],
  ["bad id", d => d.result[0].id = "sensitive"],
  ["duplicate", d => d.result[0].id = d.result[1].id],
  ["missing script", d => delete d.result[0].script],
  ["blank class", d => d.result[0].class = " "],
  ["unknown storage", d => delete d.result[0].use_sqlite],
  ["storage type", d => d.result[0].use_sqlite = "true"],
]) test("nullable namespace response rejects " + label, async () => {
  const f = nullableNamespaces(mutate, status);
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.equal(f.observations().length, 2);
  assert.ok(f.observations().every(o => !o.flags.namespaceCoverage));
  assert.equal(f.records.at(-1).attempted, false);
});

test("nullable namespace metadata cannot substitute for SQLite or binding proof", async () => {
  for (const [field, value, denied] of [["use_sqlite", false, "sqlite"],
    ["script", "other", "namespaceMatch"], ["class", "Other", "namespaceMatch"]]) {
    const f = nullableNamespaces(d => d.result[0][field] = value);
    await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
    assertPrivate(f);
    assert.ok(f.observations().every(o => o.flags.namespaceCoverage && !o.flags[denied]));
  }
});

test("two complete but different namespace inventories block the release", async () => {
  let round = 0;
  const f = nullableNamespaces(d => {
    if (++round === 2) {
      d.result.push({ ...d.result[0], id: "f".repeat(32), script: "other" });
      d.result_info.count = d.result_info.total_count = 3;
    }
  });
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.ok(f.observations().every(o => o.flags.namespaceMatch && o.flags.sqlite));
  assert.deepEqual(f.observations().map(o => o.stable), [true, false]);
  assert.equal(f.records.at(-1).attempted, false);
});

function paginatedNamespaces(change) {
  const f = releaseFixture(), previous = f.send;
  const others = Array.from({ length: 99 }, (_, i) => ({
    id: (i + 1).toString(16).padStart(32, "0"), script: "other", class: "Other", use_sqlite: false,
  }));
  const all = [f.namespaces[0], ...others, f.namespaces[1]];
  const pages = [];
  f.send = async (url, init) => {
    if (!url.includes("/durable_objects/")) return previous(url, init);
    const page = Number(new URL(url).searchParams.get("page"));
    assert.equal(url, "https://api.cloudflare.com/client/v4/accounts/" + f.env.CLOUDFLARE_ACCOUNT_ID
      + "/workers/durable_objects/namespaces?page=" + page + "&per_page=100");
    pages.push(page);
    const result = structuredClone(all.slice((page - 1) * 100, page * 100));
    const doc = { success: true, errors: null, messages: null, result,
      result_info: { page, per_page: 100, total_pages: 2, count: result.length, total_count: 101 } };
    if (page === 2) change?.(doc, all);
    return Response.json(doc);
  };
  return { f, pages };
}

test("nullable namespaces require full coverage across all pages in both rounds", async () => {
  const { f, pages } = paginatedNamespaces();
  await assert.rejects(f.diagnose(), /EXTERNAL_PROOF_REQUIRED/);
  assertPrivate(f);
  assert.deepEqual(pages, [1, 2, 1, 2]);
  assert.ok(f.observations().every(o => o.flags.namespaceCoverage && o.flags.namespaceMatch));
  assert.equal(f.records.at(-1).attempted, false);
});

for (const [label, change] of [
  ["duplicate across pages", (d, all) => d.result[0].id = all[0].id],
  ["total drift", (d, all) => { d.result_info.total_count = 102; d.result_info.count = 2;
    d.result.push({ ...all[1], id: "f".repeat(32) }); }],
]) test("nullable namespaces reject " + label, async () => {
  const { f, pages } = paginatedNamespaces(change);
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.deepEqual(pages, [1, 2, 1, 2]);
  assert.ok(f.observations().every(o => !o.flags.namespaceCoverage));
});

test("two release observations can pass local checks but cannot prove external authority", async () => {
  const f = releaseFixture();
  await assert.rejects(f.diagnose(), /EXTERNAL_PROOF_REQUIRED/);
  assertPrivate(f);
  assert.equal(f.calls.length, 28);
  assert.equal(f.observations().length, 2);
  for (const o of f.observations()) {
    assert.equal(o.namespaceCount, 2);
    assert.ok(o.flags.exactRollback && o.flags.sqlite && o.flags.legacyMode && o.flags.namespaceMatch);
    assert.ok(!o.legacyObservations.css && !o.legacyObservations.manifest && !o.legacyObservations.aliasesExplicitlyEmpty);
    assert.equal(o.inheritanceCount, f.state.version.bindings.length);
  }
  assert.equal(f.records.at(-1).assetSessionAuthority, "unverified");
  assert.equal(f.records.at(-1).durablePrewrite, "unverified");
  assert.equal(f.records.at(-1).attempted, false);
  assert.ok(!f.records.some(row => row.status === "get_checks_passed"));
});

for (const [label, mutate, flag] of [
  ["different rollback", f => f.reference.rollback = uuid(99), "exactRollback"],
  ["unknown storage", f => delete f.namespaces[0].use_sqlite, "sqlite"],
  ["KV", f => f.namespaces[0].use_sqlite = false, "sqlite"],
  ["other script", f => f.namespaces[1].script = "sensitive", "namespaceMatch"],
  ["other class", f => f.namespaces[0].class = "sensitive", "namespaceMatch"],
  ["missing ID", f => delete f.namespaces[0].id, "namespaceCoverage"],
  ["duplicate ID", f => f.namespaces.push(f.namespaces[0]), "namespaceCoverage"],
  ["new namespace", f => f.namespaces.push({ ...f.namespaces[0], id: "a".repeat(32) }), "namespaceMatch"],
  ["transfer", f => f.state.version.exports_reconciliation = { transferred: ["sensitive"] }, "reconciliation"],
  ["lifecycle", f => f.state.version.exports = { sensitive: { state: "created" } }, "legacyMode"],
  ["migration", f => f.state.version.migrations = { new_tag: "sensitive" }, "migration"],
  ["alias", f => f.state.version.aliases = ["sensitive"], "aliasConflictFree"],
  ["alias in inventory", f => f.state.inventory.versions[0].aliases = ["sensitive"], "noAliasTags"],
  ["URL in inventory", f => f.state.inventory.versions[0].urls = ["sensitive"], "noAliasTags"],
  ["dispatch enabled", f => f.state.version.bindings.push(descriptor("UPDATE_CONTROL_ORACLE_WORKFLOW_DISPATCH_ENABLED", "1")), "descriptorPolicy"],
  ["unexpected asset setting", f => f.state.version.assets.config.sensitive = true, "routingShape"],
  ["unknown property", f => f.state.version.bindings[0].extra = "sensitive", "descriptorPolicy"],
  ["preview", f => f.state.subdomain.previews_enabled = true, "subdomain"],
]) test("release is blocked by " + label, async () => {
  const f = releaseFixture();
  mutate(f);
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.equal(f.observations().length, 2);
  assert.ok(f.observations().every(o => !o.flags[flag]));
});

test("an explicit OFF dispatch setting and clean prior inventory remain eligible for simulation", async () => {
  const f = fixture();
  f.state.version.bindings.push(descriptor("UPDATE_CONTROL_ORACLE_WORKFLOW_DISPATCH_ENABLED", "0"));
  f.state.inventory.versions.push({ id: uuid(87), number: 6, annotations: {}, aliases: [] });
  f.state.inventory.total++;
  assert.equal((await f.run()).status, "staged_no_traffic");
});

test("release classifies unsupported version fields without allowing them or logging provider data", async () => {
  const f = releaseFixture();
  Object.assign(f.state.version, {
    usage_model: "sensitive", containers: [], placement: { mode: "sensitive" },
    limits: null, cache_options: {}, package_dependencies: [], sensitive_field: 1,
  });
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  for (const o of f.observations()) {
    assert.equal(o.flags.knownVersionFields, false);
    assert.equal(o.extraVersionFields, 7);
    assert.deepEqual(o.unsupportedSettings, ["cache", "compute_limits", "containers", "dependencies",
      "other", "placement", "usage_model"]);
  }
});

test("legacy and unrecognized secrets remain blocked, with no binding names in diagnostics", async () => {
  const f = releaseFixture();
  for (const name of ["MICROSOFT_CLIENT_SECRET", "UPDATE_CONTROL_OAUTH_REPROVISION_HMAC_KEY", "sensitive"]) {
    f.state.version.bindings.push({ name, type: "secret_text" });
    f.state.version.env[name] = { type: "secret_text" };
  }
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.doesNotMatch(JSON.stringify(f.records), /MICROSOFT|REPROVISION/);
  for (const o of f.observations()) {
    assert.ok(o.flags.envMirror && !o.flags.descriptors && !o.flags.descriptorPolicy);
    assert.equal(o.inheritanceCount, null);
    assert.deepEqual(o.descriptorIssues, ["retired_secret", "unknown_secret"]);
  }
  assert.throws(() => inheritedBindings(f.state.version, f.reference.rollback), /INHERIT/);
});

const preservedPair = ["UPDATE_CONTROL_OAUTH_REPROVISION_HMAC_KEY", "MCP_OWNER_TOKEN"];

function reviewedRelease(accountId = "e88f25a38c797ebbbd20f470ca988083") {
  const f = releaseFixture(accountId);
  const { version, inventory, deployment } = f.state;
  const base = "66f27a00-7a78-4745-8f70-5e774eddcfa0";
  f.reference.base = base.slice(0, 9);
  f.reference.js = "0770a9a18e97e0316e5fd21d2931af5c4fc4b5d9605f0fec13f24eca17203564";
  f.reference.rollback = version.id = inventory.versions[0].id = deployment.versions[0].version_id = base;
  deployment.id = "0348e4fc-7fdb-485e-a890-497615741a16";
  for (const name of [...preservedPair,
    "UPDATE_CONTROL_ORACLE_SOURCE_HMAC_KEY", "UPDATE_CONTROL_ORACLE_SOURCE_PROVIDER_TOKEN"]) {
    version.bindings.push({ name, type: "secret_text" });
    version.env[name] = { type: "secret_text" };
  }
  return f;
}

test("only the dedicated reviewed release can project both inert bindings and still stops before any write", async () => {
  const f = reviewedRelease();
  await assert.rejects(f.diagnose(), /EXTERNAL_PROOF_REQUIRED/);
  assertPrivate(f);
  for (const o of f.observations()) {
    assert.deepEqual(o.descriptorIssues, []);
    assert.ok(o.flags.descriptors && o.flags.descriptorPolicy && o.flags.envMirror);
    assert.equal(o.inheritanceCount, 13);
    assert.equal(o.retiredPairProjected, true);
  }
  assert.doesNotMatch(JSON.stringify(f.records), /MCP_OWNER_TOKEN|OAUTH_REPROVISION/);
  assert.equal(f.records.at(-1).attempted, false);
  assert.throws(() => inheritedBindings(f.state.version, f.reference.rollback), /INHERIT/);
});

for (const [why, mutate] of [
  ["wrong source", f => {
    const v = f.state.version;
    const id = v.id.slice(0, -1) + "1";
    f.reference.rollback = v.id = f.state.inventory.versions[0].id = f.state.deployment.versions[0].version_id = id;
  }],
  ["other deployment", f => f.state.deployment.id = uuid(42)],
  ["different module", f => f.reference.js = "b".repeat(64)],
  ["a source module still referencing an old binding", f => {
    f.state.version.modules[0] = moduleFor(Buffer.from("env." + preservedPair[1]));
  }],
  ["unsupported version setting", f => f.state.version.usage_model = "sensitive"],
  ["alias conflict", f => f.state.inventory.versions[0].annotations = { "workers/alias": "sensitive" }],
  ["non-SQLite namespace", f => f.namespaces[0].use_sqlite = false],
  ["source previews enabled", f => f.state.subdomain.previews_enabled = true],
  ["missing both", f => f.state.version.bindings.splice(-4, 2)],
  ["missing first", f => f.state.version.bindings.splice(-4, 1)],
  ["missing second", f => f.state.version.bindings.splice(-3, 1)],
  ["secret with value", f => f.state.version.bindings.at(-3).value = "sensitive"],
  ["wrong type", f => f.state.version.bindings.at(-4).type = "plain_text"],
  ["another historic name", f => f.state.version.bindings.push({ name: "MICROSOFT_CLIENT_SECRET", type: "secret_text" })],
  ["disagreeing mirror", f => delete f.state.version.env[preservedPair[0]]],
  ["duplicate", f => f.state.version.bindings.push(f.state.version.bindings.at(-3))],
  ["different Worker", f => f.state.worker.name = "mcp-access-stack"],
  ["another account", () => {}],
  ["non-latest source", f => {
    f.state.inventory.versions.push({ id: uuid(51), number: 8 });
    f.state.inventory.total++;
  }],
]) test("withhold legacy pair on " + why, async () => {
  const f = reviewedRelease(why === "another account" ? "1".repeat(32) : undefined);
  mutate(f);
  const v = f.state.version;
  if (why !== "disagreeing mirror")
    v.env = Object.fromEntries(v.bindings.map(({ name, ...b }) => [name, b]));
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.equal(f.observations().length, 2);
  assert.ok(f.observations().every(o => !o.retiredPairProjected && o.inheritanceCount === null));
});

test("release reports multiple descriptor reasons without binding data", async () => {
  const f = releaseFixture();
  const b = f.state.version.bindings;
  b[2].value = "sensitive";
  b.push(descriptor("sensitive", "sensitive"), b[0]);
  b[5].name = "sensitive";
  b[7].script_name = "sensitive";
  b[8].namespace_id = b[7].namespace_id;
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  for (const issue of ["secret_extra_field", "duplicate_name", "unknown_variable", "unknown_secret",
    "external_namespace", "unpaired_secret", "shared_namespace"]) {
    assert.ok(f.observations()[0].descriptorIssues.includes(issue), issue);
  }
  assert.throws(() => inheritedBindings(f.state.version, f.reference.rollback), /INHERIT/);
});

test("release projection pins every binding to one UUID without transferring values", () => {
  const f = releaseFixture();
  const v = f.state.version;
  const result = inheritedBindings(v, v.id);
  assert.deepEqual(result, v.bindings.map(b => b.name).sort().map(name =>
    ({ name, type: "inherit", version_id: v.id })));
  for (const id of [undefined, "latest", v.id.slice(0, 8), uuid(88)])
    assert.throws(() => inheritedBindings(v, id), /INHERIT/);
  assert.throws(() => releaseManifest(local), /REFERENCE_BYTES/);
});

test("release never retries an uncertain read or uses a previous operation", async () => {
  const f = releaseFixture();
  f.intercept = (url, raw) => url.pathname.includes("durable_objects")
    ? new Response("sensitive", { status: 429 }) : raw;
  await assert.rejects(f.diagnose(), /WINDOW/);
  assertPrivate(f);
  assert.equal(f.calls.filter(c => c.path.includes("durable_objects")).length, 1);
  const other = releaseFixture();
  other.queue.pop();
  await assert.rejects(other.diagnose(), /PRIOR_RUN/);
  assertPrivate(other);
  assert.ok(other.calls.every(c => c.service === "github"));
});

function originFixture() {
  const f = reviewedRelease();
  f.event.inputs.operation = "inspect-worker-model";
  f.state.version.usage_model = "standard";
  f.parents = [{ sha: f.reference.source }];
  const send = f.send;
  f.send = async (url, init) => {
    const raw = await send(url, init);
    if (!url.endsWith("/branches/main")) return raw;
    const head = await raw.json();
    head.commit.parents = f.parents;
    return Response.json(head);
  };
  const prior = { ...structuredClone(f.prior), id: 24, head_sha: "8".repeat(40) };
  const held = { ...structuredClone(f.prior), id: 25, head_sha: "7".repeat(40) };
  f.skipped = { ...structuredClone(f.prior), id: 52040300637, run_number: 411,
    head_sha: f.reference.source, conclusion: "skipped",
    created_at: new Date(f.reference.authorized - 2000).toISOString(),
    updated_at: new Date(f.reference.authorized).toISOString() };
  f.queue.push(prior, held, f.skipped);
  f.reference.diagnosticRuns.push([prior.id, prior.head_sha], [held.id, held.head_sha]);
  Object.assign(f.reference, { observationOnly: true, origin,
    deployment: f.state.deployment.id, css: hash(f.state.asset.css),
    previousJs: hash(Buffer.from(f.state.version.modules[0].content_base64, "base64")) });
  return f;
}

test("the owner observes the standard model after seven failures and the reconciled skipped run", async () => {
  const f = originFixture();
  await f.diagnose();
  assertPrivate(f);
  const result = f.records.at(-1);
  assert.equal(result.status, "origin_observed");
  assert.equal(result.releaseAuthorized, false);
  assert.equal(result.attempted, false);
  assert.equal(result.assetSessionAuthority, "unverified");
  assert.equal(f.observations().length, 2);
  for (const o of f.observations()) {
    assert.ok(o.stable && o.flags.originDeployment && o.flags.originModule && o.flags.originCss);
    assert.equal(o.usageModel, "standard");
    assert.ok(o.flags.standardUsageModel && o.flags.knownVersionFields);
    assert.deepEqual(o.unsupportedSettings, []);
    assert.equal(o.extraVersionFields, 0);
    assert.ok(o.flags.namespaceMatch && o.flags.sqlite && o.retiredPairProjected);
  }
  assert.ok(f.calls.every(c => !/upload|\/objects|\/query|\/secrets|\/export/.test(c.path)));
  assert.doesNotMatch(JSON.stringify(f.records), /MCP_OWNER_TOKEN|REPROVISION_HMAC|Bearer |unknown-key/);
});

test("the second origin read withholds the retired pair on a URL on an older page", async () => {
  const f = originFixture();
  const rows = f.state.inventory.versions;
  rows[0].number = f.state.version.number = 101;
  for (let n = 100; n > 0; n--) rows.push({ id: uuid(n + 10), number: n });
  let rounds = 0;
  f.response = (doc, list, method, query) => {
    if (!list) return;
    const page = Number(query.get("page"));
    if (page === 1) rounds++;
    const result = rows.slice((page - 1) * 100, page * 100);
    if (page === 2) result[0] = { ...result[0], aliases: [], urls: rounds === 1 ? [] : ["sensitive"] };
    return Response.json({ ...doc, errors: null, result, result_info: {
      count: result.length, total_count: rows.length, page, per_page: 100, total_pages: 2 } });
  };
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.deepEqual(f.observations().map(o => [o.pages, o.flags.noAliasTags, o.stable, o.retiredPairProjected,
    o.inheritanceCount]), [[2, true, true, true, 13], [2, false, false, false, null]]);
  assert.equal(f.records.at(-1).status, "origin_hold");
});

for (const [label, change] of Object.entries({
  "old selector": f => f.event.inputs.operation = "qualify-module-assets",
  "omitted main SHA": f => delete f.event.inputs.expected_main_sha,
  "empty main SHA": f => f.event.inputs.expected_main_sha = "",
  "blank main SHA": f => f.event.inputs.expected_main_sha = " ",
  "skipped dispatch not in the original queue": f => f.skipped.id++,
  "wrong skipped workflow number": f => f.skipped.run_number++,
  "skipped workflow on a different branch": f => f.skipped.head_branch = "other",
  "skipped workflow from a different owner": f => f.skipped.actor.id++,
  "skipped workflow with another actor": f => f.skipped.triggering_actor.login = "other",
  "skipped workflow now failed": f => f.skipped.conclusion = "failure",
  "skipped workflow now succeeded": f => f.skipped.conclusion = "success",
  "changed skipped workflow start": f => f.skipped.created_at = f.skipped.updated_at,
  "changed skipped workflow end": f => f.skipped.updated_at = f.skipped.created_at,
  "another skipped dispatch": f => f.queue.push({ ...f.skipped, id: 912 }),
  "duplicate skipped dispatch": f => f.queue.push({ ...f.skipped }),
  "historical failure became skipped": f => f.prior.conclusion = "skipped",
  "skipped workflow still running": f => f.skipped.status = "in_progress",
  "spent origin selector": f => f.event.inputs.operation = "inspect-worker-origin",
  "old profile": f => delete f.reference.observationOnly,
  "different origin": f => f.env.MCP_UPDATE_CONTROL_PUBLIC_URL = origin.replace("example", "other"),
  "unapproved start": f => f.reference.authorized = f.clock + 1,
  "expired window": f => f.reference.end = f.clock,
  "attempt two": f => f.env.GITHUB_RUN_ATTEMPT = "2",
  "newest history missing": f => f.queue.pop(),
  "old history": f => { f.reference.diagnosticRuns.pop(); f.queue.pop(); },
  "changed history": f => f.queue.at(-1).head_sha = "1".repeat(40),
  "rerun history": f => f.queue.at(-1).run_attempt = 2,
  "new owner": f => f.event.sender.id++,
  "different approved head": f => f.event.inputs.expected_main_sha = "0".repeat(40),
  "newer main": f => f.parents[0].sha = "7".repeat(40),
  "missing parent": f => delete f.parents,
  "extra parent": f => f.parents.push({ sha: "7".repeat(40) }),
  "competing dispatch": f => f.queue.push({ ...f.run, id: 922 }),
  "same dispatch twice": f => f.queue.push({ ...f.run }),
  "second attempt with fresh id": f => f.queue.push({ ...f.run, id: 923, status: "completed",
    updated_at: f.run.created_at, conclusion: "success" }),
})) test("origin read refuses before provider access: " + label, async () => {
  const f = originFixture();
  change(f);
  await assert.rejects(f.diagnose());
  assertPrivate(f);
  assert.ok(f.calls.every(c => c.service === "github"));
});

for (const [label, change] of Object.entries({
  "old module drift": f => f.state.version.modules[0] = moduleFor(Buffer.from("different")),
  "wrong release": f => f.state.deployment.versions[0].version_id = uuid(99),
  "wrong deployment": f => f.state.deployment.id = uuid(99),
  "unexpected version fields": f => { f.state.version.limits = { cpu_ms: 5 }; f.state.version["unknown-key"] = 1; },
  "CSS drift": f => f.state.asset.css = Uint8Array.of(3),
  "account transfer": f => f.state.worker.name = "other",
  "newer upload": f => { f.state.inventory.versions.push({id: uuid(12), number: 10}); f.state.inventory.total++; },
  "missing approved descriptor": f => f.state.version.bindings.splice(-3, 1),
  "unknown descriptor": f => f.state.version.bindings.push({name:"unknown-key",type:"secret_text"}),
  "absent SQLite backend": f => delete f.namespaces[0].use_sqlite,
  "other namespace": f => f.namespaces[0].id = "c".repeat(32),
  "unstable round": f => { f.intercept = async (url, r) => {
    if (url.pathname.endsWith("/update-control.css")) f.state.worker.observability.logs.enabled = false;
    return r;
  }; },
})) test("origin read reports incomplete evidence without a write: " + label, async () => {
  const f = originFixture();
  change(f);
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.equal(f.records.at(-1).status, "origin_hold");
  if (label === "unexpected version fields") {
    assert.deepEqual(f.observations()[0].unsupportedSettings, ["compute_limits", "other"]);
    assert.equal(f.observations()[0].retiredPairProjected, false);
  }
  assert.equal(f.records.at(-1).releaseAuthorized, false);
  assert.doesNotMatch(JSON.stringify(f.records), /MCP_OWNER_TOKEN|REPROVISION_HMAC|Bearer |unknown-key/);
  if (label === "wrong release" || label === "wrong deployment" || label === "account transfer")
    assert.ok(!f.calls.some(c => c.path.includes("/versions/")));
});

for (const [label, input, category] of [
  ["missing", undefined, "missing"], ["null", null, "invalid"], ["boolean", false, "invalid"],
  ["integer", 1, "invalid"], ["empty", "", "invalid"], ["unexpected", "sensitive", "invalid"],
  ["case", "Standard", "invalid"], ["whitespace", "standard ", "invalid"],
  ["array", ["standard"], "invalid"], ["object", { name: "sensitive" }, "invalid"],
  ["bundled", "bundled", "bundled"], ["unbound", "unbound", "unbound"],
]) test("usage model stays read-only and blocks on " + label, async () => {
  const f = originFixture();
  if (input === undefined) delete f.state.version.usage_model;
  else f.state.version.usage_model = input;
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.equal(f.observations().length, 2);
  for (const o of f.observations()) {
    assert.equal(o.usageModel, category);
    assert.equal(o.flags.standardUsageModel, false);
    assert.equal(o.retiredPairProjected, false);
    assert.equal(o.inheritanceCount, null);
  }
  assert.equal(f.records.at(-1).status, "origin_hold");
  assert.equal(f.records.at(-1).releaseAuthorized, false);
  assert.equal(f.records.at(-1).attempted, false);
});

test("a change to the skipped run between rounds blocks the second provider read", async () => {
  const f = originFixture();
  f.intercept = async url => {
    if (url.pathname.endsWith("/update-control.css")) f.skipped.run_attempt++;
  };
  await assert.rejects(f.diagnose(), /PRIOR_RUN/);
  assertPrivate(f);
  assert.equal(f.observations().length, 1);
  assert.equal(f.calls.filter(c => c.service === "cloudflare").length, 7);
  assert.ok(f.calls.slice(-6).every(c => c.service === "github"));
});

test("an unstable usage model cannot qualify or change the active subscription", async () => {
  const f = originFixture();
  f.intercept = async (url, r) => {
    if (url.pathname.endsWith("/update-control.css")) f.state.version.usage_model = "bundled";
    return r;
  };
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  assert.deepEqual(f.observations().map(o => [o.usageModel, o.stable]), [["standard", true], ["bundled", false]]);
  assert.equal(f.records.at(-1).status, "origin_hold");
});

test("the spent release qualifier still refuses standard as an unreviewed setting", async () => {
  const f = reviewedRelease();
  f.state.version.usage_model = "standard";
  await assert.rejects(f.diagnose(), /QUALIFICATION_INCOMPLETE/);
  assertPrivate(f);
  for (const o of f.observations()) {
    assert.equal(o.flags.knownVersionFields, false);
    assert.deepEqual(o.unsupportedSettings, ["usage_model"]);
    assert.equal(o.retiredPairProjected, false);
    assert.equal(Object.hasOwn(o, "usageModel"), false);
  }
});
