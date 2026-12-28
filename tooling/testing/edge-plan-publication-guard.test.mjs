// Offline application of the deployment guard. Production steps never run. The isolated script
// sees only the synthetic event, synthetic checkout and in-memory GET below.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Script } from "node:vm";
import { parseDocument } from "yaml";

const path = ".github/workflows/update-control-deploy.yml";
const candidate = readFileSync(new URL("../../" + path, import.meta.url), "utf8");
function workflow(source) {
  const doc = parseDocument(source, { uniqueKeys: true, strict: true, logLevel: "silent" });
  assert.equal(doc.errors.length + doc.warnings.length, 0);
  return doc.toJS({ maxAliasCount: 100 });
}
const after = workflow(candidate);
const operations = { deploy: "deploy", "enroll-workflow-read": "oracle-workflow-read-enrollment" };
const guard = after.jobs.deploy.steps[2];
const body = /^set -euo pipefail\nnode --input-type=commonjs - <<'NODE'\n([\s\S]+)\nNODE\n$/u.exec(guard.run)?.[1];
assert.ok(body);
const program = new Script(body);
const sha = "a".repeat(40);
const repo = "iFael/mcp-access-stack";
const endpoint = "https://api.github.com/repos/" + repo + "/branches/main";
const user = { id: 185357494, login: "iFael", type: "User" };

function fixture(job) {
  return {
    env: {
      GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: "1379020190", GITHUB_REPOSITORY_OWNER: user.login,
      GITHUB_REPOSITORY_OWNER_ID: "185357494", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main",
      GITHUB_REF_TYPE: "branch", GITHUB_REF_PROTECTED: "true", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: job,
      GITHUB_ACTOR: user.login, GITHUB_ACTOR_ID: "185357494", GITHUB_TRIGGERING_ACTOR: user.login,
      GITHUB_WORKFLOW_REF: repo + "/" + path + "@refs/heads/main", GITHUB_WORKFLOW_SHA: sha, GITHUB_SHA: sha,
      GITHUB_EVENT_PATH: "event.json", GH_TOKEN: "synthetic",
    },
    event: {
      inputs: { operation: operations[job], expected_main_sha: sha },
      repository: { full_name: repo, id: 1379020190, owner: { ...user } }, sender: { ...user },
    },
    head: sha + "\n", response: { status: 200, url: endpoint, redirected: false },
    branch: { name: "main", protected: true, commit: { sha } },
  };
}

async function check(f, success, reads = 1) {
  const messages = [], requests = [];
  const state = { env: f.env };
  const result = program.runInNewContext({
    process: state,
    console: { error: value => messages.push(value) },
    require(module) {
      assert.equal(module, "node:fs");
      return { readFileSync(file, encoding) {
        assert.equal(encoding, "utf8");
        if (file === "event.json") return JSON.stringify(f.event);
        assert.equal(file, ".git/HEAD");
        return f.head;
      } };
    },
    AbortSignal: { timeout: ms => ms },
    async fetch(url, options) {
      requests.push({ url, ...options });
      if (f.transportError) throw Error("synthetic private transport text");
      if (f.pending) return new Promise(() => {});
      return { ...f.response, async json() { return f.branch; } };
    },
  }, { timeout: 500, contextCodeGeneration: { strings: false, wasm: false } });
  assert.equal(state.exitCode, 1);
  if (!f.pending) await result;
  assert.equal(state.exitCode, success ? 0 : 1);
  assert.deepEqual(messages, success || f.pending ? [] : ["Production source could not be verified."]);
  assert.equal(requests.length, reads);
  if (reads) {
    assert.deepEqual(JSON.parse(JSON.stringify(requests[0])), {
      url: endpoint, method: "GET", redirect: "error", cache: "no-store", signal: 10000,
      headers: { Accept: "application/vnd.github+json", Authorization: "Bearer synthetic" },
    });
  }
}

test("the inactive default, PR, dry run, credentials, checkout, permissions and command targets remain pinned", () => {
  assert.equal(after.on.workflow_dispatch.inputs.operation.default, "no-action");
  assert.deepEqual(Object.keys(after.jobs), ["validate", "deploy", "enroll-workflow-read"]);
  assert.deepEqual(after.permissions, { contents: "read" });
  assert.deepEqual(after.concurrency, { group: "update-control-production", "cancel-in-progress": false });
  assert.doesNotMatch(JSON.stringify(after.jobs.validate), /secrets\.|vars\.|GH_TOKEN|github\.token|environment/u);
  assert.match(JSON.stringify(after.jobs.validate), /wrangler\.js deploy --dry-run/u);
  assert.deepEqual(guard.env, { GH_TOKEN: "$" + "{{ github.token }}" });
  assert.deepEqual(Object.keys(guard).sort(), ["env", "name", "run", "shell"]);
  assert.equal(guard.shell, "bash");
  for (const [job, op] of Object.entries(operations)) {
    const newJob = after.jobs[job];
    assert.deepEqual(newJob.permissions, { contents: "read" });
    assert.deepEqual(newJob.environment, { name: "update-control-production" });
    assert.equal(newJob.steps[0].with.ref, "$" + "{{ github.sha }}");
    assert.equal(newJob.steps[0].with["persist-credentials"], false);
    assert.deepEqual(newJob.steps[2], guard);
    const clauses = newJob.if.trim().split(" && ");
    assert.deepEqual(clauses, [
      "github.event_name == 'workflow_dispatch'", "github.ref == 'refs/heads/main'",
      "github.ref_protected == true", "github.run_attempt == '1'",
      "github.repository == 'iFael/mcp-access-stack'", "github.repository_id == '1379020190'",
      "github.repository_owner_id == '185357494'", "github.actor_id == '185357494'",
      "github.actor == 'iFael'", "github.triggering_actor == 'iFael'",
      "github.workflow_sha == github.sha", "inputs.operation == '" + op + "'", "inputs.expected_main_sha == github.sha",
    ]);
    const expected = job === "deploy"
      ? ["ORACLE_CHANNEL_TOKEN", "ADMIN_HMAC_KEY", "TOTP_ENCRYPTION_KEY", "ORACLE_SOURCE_PROVIDER_TOKEN",
        "ORACLE_SOURCE_HMAC_KEY", "deploy"] : ["ORACLE_WORKFLOW_PROVIDER_TOKEN", "ORACLE_WORKFLOW_HMAC_KEY"];
    const calls = newJob.steps.filter(s => s.run?.includes(" -- wrangler "));
    assert.deepEqual(calls.map(s => s.run.match(/wrangler secret put UPDATE_CONTROL_([A-Z0-9_]+)/u)?.[1]
      ?? (s.run.includes(" -- wrangler deploy ") ? "deploy" : "other")), expected);
    assert.equal(newJob.steps.filter(s => s.env?.UPDATE_CONTROL_CF_API_TOKEN).length, 1);
    for (const [i, step] of newJob.steps.entries()) {
      if (step.env?.GH_TOKEN) assert.deepEqual(step, guard);
      if (calls.includes(step)) assert.ok(step.env?.CLOUDFLARE_API_TOKEN);
      if (!step.env?.CLOUDFLARE_API_TOKEN && !step.env?.UPDATE_CONTROL_CF_API_TOKEN) continue;
      assert.deepEqual(newJob.steps[i - 1], guard);
      assert.equal(step.env.GH_TOKEN, undefined);
      assert.equal(step.if, undefined);
      if (step.env.UPDATE_CONTROL_CF_API_TOKEN) {
        assert.equal(step.env.UPDATE_CONTROL_CF_API_TOKEN, "$" + "{{ secrets.UPDATE_CONTROL_CF_API_TOKEN }}");
        assert.ok(step.run.startsWith("node tooling/update-control-deploy-preflight.mjs"));
        continue;
      }
      assert.equal(step.env.CLOUDFLARE_API_TOKEN, "$" + "{{ secrets.UPDATE_CONTROL_CF_API_TOKEN }}");
      assert.equal(step.env.CLOUDFLARE_ACCOUNT_ID, "$" + "{{ vars.CLOUDFLARE_ACCOUNT_ID }}");
      assert.equal(step.run.match(/ -- wrangler /gu)?.length, 1);
      assert.ok(step.run.includes("--cwd ../.. --config services/update-control-worker/wrangler.jsonc"));
      const binding = step.run.match(/wrangler secret put ([A-Z0-9_]+)/u)?.[1];
      if (binding) {
        assert.equal(step.env[binding], "$" + "{{ secrets." + binding + " }}");
        assert.equal(Object.keys(step.env).length, 3);
        if (binding.includes("_ORACLE_SOURCE_")) assert.ok(step.run.includes('if [[ -z "$' + binding + '" ]]; then exit 0; fi'));
      }
    }
  }
});

for (const job of Object.keys(operations)) {
  test(job + " validates actor, origin and checkout before making any request", async () => {
    await check(fixture(job), true);
    for (const name of Object.keys(fixture(job).env)) {
      const f = fixture(job);
      if (name === "GITHUB_EVENT_PATH") f.env[name] = "invalid";
      else delete f.env[name];
      await check(f, false, 0);
    }
    for (const edit of [
      f => f.env.GITHUB_RUN_ATTEMPT = "2", f => f.env.GITHUB_TRIGGERING_ACTOR = "other",
      f => f.env.GITHUB_ACTOR_ID = "185357495", f => f.env.GITHUB_REF_PROTECTED = "false",
      f => f.env.GITHUB_WORKFLOW_SHA = "b".repeat(40), f => f.env.GITHUB_SHA = sha.toUpperCase(),
      f => f.event.inputs.expected_main_sha = sha.toUpperCase(), f => f.event.inputs.operation = "no-action",
      f => f.event.sender.id++, f => f.event.sender.type = "Bot", f => f.event.repository.id++,
      f => f.event.repository.owner.login = "someone", f => f.event.repository.owner.id++,
      f => f.event.repository.full_name = "fork/mcp-access-stack", f => f.head = "ref: refs/heads/main\n",
      f => f.head = "b".repeat(40) + "\n", f => f.event.inputs = null,
    ]) {
      const f = fixture(job); edit(f); await check(f, false, 0);
    }
  });
  test(job + " fails closed on a stale, incomplete, redirected or unavailable branch observation", async () => {
    for (const edit of [
      f => f.response.status = 403, f => f.response.status = 429, f => f.response.redirected = true,
      f => f.response.url += "/other", f => f.branch.name = "other", f => f.branch.protected = false,
      f => f.branch.protected = "true", f => f.branch.commit.sha = "b".repeat(40),
      f => f.branch = null, f => f.transportError = true, f => f.pending = true,
    ]) {
      const f = fixture(job); edit(f); await check(f, false);
    }
  });
}

test("a new branch head between any two calls blocks the next call, with no claim about the previous effect", async () => {
  for (const job of Object.keys(operations)) {
    const steps = after.jobs[job].steps;
    const calls = steps.map((s,i) => s.env?.CLOUDFLARE_API_TOKEN ? i : null).filter(i => i !== null);
    assert.equal(calls.length, job === "deploy" ? 6 : 2);
    for (let i = 1; i < calls.length; i++) {
      assert.deepEqual(steps[calls[i] - 1], guard);
      const f = fixture(job);
      await check(f, true);
      f.branch.commit.sha = "c".repeat(40);
      await check(f, false);
    }
  }
});
