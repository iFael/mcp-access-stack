import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseDocument } from "yaml";
import { checkTiming, source, verify } from "../update-control-return-evidence-gate.mjs";

const file = "update-control-rollback-evidence.yml";
const owner = { id: 185357494, login: "iFael", type: "User" };
const repository = { id: 1379020190, full_name: "iFael/mcp-access-stack", owner };
const sha = "c".repeat(40);
const parent = "f9bdc73d07df62d493ef4d4b48078925123137ff";
const archive = "d".repeat(64);
const now = Date.parse("2026-12-28T06:00:00Z");
const time = offset => new Date(now + offset).toISOString().replace(".000Z", "Z");
const endpoint = "https://api.github.com/repos/" + repository.full_name + "/";
const list = row => ({ total_count: 1, workflow_runs: [row] });
const scope = { sha, id: 106, ci: 101, planning: 102, artifact: 103, archive };
const workflows = ["update-control-deploy.yml", "update-control-admin-bootstrap.yml", "update-control-oauth-reprovision.yml",
  "update-control-rollback-read.yml"];

function context() {
  return {
    env: {
      GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: repository.full_name, GITHUB_REPOSITORY_ID: String(repository.id),
      GITHUB_ACTOR: owner.login, GITHUB_ACTOR_ID: String(owner.id), GITHUB_TRIGGERING_ACTOR: owner.login,
      GITHUB_REPOSITORY_OWNER: owner.login, GITHUB_REPOSITORY_OWNER_ID: String(owner.id),
      GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_JOB: "inspect-return",
      GITHUB_REF: "refs/heads/main", GITHUB_REF_PROTECTED: "true", GITHUB_REF_TYPE: "branch",
      GITHUB_RUN_ID: "106", GITHUB_RUN_NUMBER: "1", GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: sha,
      GITHUB_WORKFLOW_REF: repository.full_name + "/.github/workflows/" + file + "@refs/heads/main",
      GITHUB_WORKFLOW_SHA: sha,
    },
    event: structuredClone({ repository, sender: owner, inputs: { reviewed_source: sha + ".101.102.103." + archive } }),
    head: sha + "\n", at: now,
  };
}

function fixture() {
  const row = (name, id) => ({
    path: ".github/workflows/" + name, repository: { id: repository.id }, head_repository: { id: repository.id },
    id, run_number: 1, run_attempt: 1, event: "push", head_branch: "main", head_sha: sha,
    status: "completed", conclusion: "success", created_at: time(-300000), updated_at: time(-90000),
  });
  const prior = workflows.map((name, i) => ({
    ...row(name, 5 + i), event: "workflow_dispatch", run_attempt: i + 1,
    conclusion: ["failure", "skipped", "cancelled", "failure"][i],
  }));
  const history = Object.fromEntries(prior.map((entry, index) => [workflows[index], [1,
    createHash("sha256").update(JSON.stringify([[entry.id, 1, entry.run_attempt, sha, entry.conclusion]])).digest("hex")]]));
  const docs = [
    list({ ...row(file, scope.id), event: "workflow_dispatch", status: "in_progress", conclusion: null,
      created_at: time(-60000), actor: { ...owner }, triggering_actor: { ...owner } }),
    list({ ...row("ci.yml", scope.ci), workflow_id: 363022257 }),
    list(row("update-control-edge-planning.yml", scope.planning)),
    { total_count: 1, artifacts: [{ id: scope.artifact, expired: false, created_at: time(-100000),
      expires_at: time(86400000), digest: "sha256:" + archive, size_in_bytes: 6000,
      name: "update-control-code-" + sha + "-" + scope.planning, workflow_run: {
        id: scope.planning, head_sha: sha, head_branch: "main", repository_id: repository.id, head_repository_id: repository.id,
      } }] },
    ...prior.map(list), { name: "main", commit: { sha, parents: [{ sha: parent }] }, protected: true },
  ];
  const filter = (path, condition = "workflow_dispatch") =>
    "actions/workflows/" + path + "/runs?per_page=100&event=" + condition;
  const urls = [filter(file), ...["ci.yml", "update-control-edge-planning.yml"].map(path =>
    filter(path, "push&branch=main&head_sha=" + sha)), "actions/runs/102/artifacts?per_page=100",
    ...workflows.map(w => filter(w)), "branches/main"];
  const calls = [];
  const send = async (url, options) => {
    calls.push([url, options]);
    const doc = docs[calls.length - 1];
    return Object.defineProperty(Response.json(doc), "url", { value: url });
  };
  return { calls, urls, docs, history, send };
}

test("first dispatch requires exact checkout, event, owner and a single reviewed input", () => {
  const check = f => source(f.env, f.event, f.head, f.at);
  assert.deepEqual(check(context()), scope);
  for (const key of Object.keys(context().env)) {
    const f = context();
    delete f.env[key];
    assert.throws(() => check(f), key);
  }
  for (const change of [
    f => f.at = Date.parse("2026-12-28T05:18:59Z"), f => f.at = Date.parse("2026-12-30T05:19:00Z"),
    f => f.env.GITHUB_RUN_ATTEMPT = "2", f => f.env.GITHUB_RUN_NUMBER = "2",
    f => f.env.GITHUB_REF_PROTECTED = "false", f => f.env.GITHUB_TRIGGERING_ACTOR = "other",
    f => f.event.repository.owner.type = "Bot", f => f.event.repository.id++, f => f.event.sender.id++,
    f => f.event.inputs.extra = "ignored", f => f.head = parent + "\n",
  ]) {
    const f = context(); change(f); assert.throws(() => check(f));
  }
  for (const incorrect of [sha, sha.toUpperCase() + ".101.102.103." + archive, parent + ".101.102.103." + archive,
    sha + ".101.101.103." + archive, sha + ".101.102.106." + archive, sha + ".101.102.103." + "0".repeat(64),
    sha + ".101.102.0103." + archive, sha + ".101.102.103." + archive + "\n", "a", null]) {
    const f = context(); f.event.inputs.reviewed_source = incorrect; assert.throws(() => check(f));
  }
});

test("sequential, anonymous GitHub reads pin the receipt, graph, history and protected parent", async () => {
  const f = fixture();
  assert.deepEqual(await verify(scope, f.send, () => now, f.history), { at: now, until: now + 60000 });
  assert.deepEqual(f.calls.map(c => c[0]), f.urls.map(p => endpoint + p));
  for (const [, options] of f.calls) {
    const { signal, ...request } = options;
    assert(signal instanceof AbortSignal);
    assert.deepEqual(request, { method: "GET", redirect: "error", credentials: "omit", cache: "no-store",
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } });
  }
});

test("uncertain public evidence prevents use of the credential", async () => {
  const blocked = async mutate => {
    const f = fixture();
    mutate(f.docs);
    await assert.rejects(verify(scope, f.send, () => now, f.history));
  };
  for (const i of [0,1,2,4,5,6]) {
    await blocked(d => d[i].total_count++);
    await blocked(d => d[i].workflow_runs[0].run_attempt++);
    await blocked(d => d[i].workflow_runs[0].head_repository.id++);
    await blocked(d => d[i].workflow_runs[0].head_sha = parent);
    await blocked(d => d[i].workflow_runs[0].status = "queued");
  }
  for (const change of [
    d => d[0].workflow_runs[0].actor.type = "Bot", d => d[0].workflow_runs[0].triggering_actor.id++,
    d => d[0].workflow_runs[0].created_at = time(-1800000), d => d[1].workflow_runs[0].workflow_id++,
    d => d[2].workflow_runs[0].conclusion = "failure", d => d[2].workflow_runs[0].updated_at = time(-60000),
    d => d[4].workflow_runs[0].conclusion = "success", d => d[5].workflow_runs[0].id++,
    d => d[7].workflow_runs[0].run_attempt++, d => d[7].workflow_runs[0].status = "waiting",
    d => d[7].total_count++,
    d => d.at(-1).protected = false, d => d.at(-1).commit.parents.push({ sha: parent }),
    d => d.at(-1).commit.parents[0].sha = sha, d => d.at(-1).commit.sha = parent,
  ]) await blocked(change);
  for (const key of Object.keys(fixture().docs[3].artifacts[0]))
    await blocked(d => delete d[3].artifacts[0][key]);
  for (const key of Object.keys(fixture().docs[3].artifacts[0].workflow_run))
    await blocked(d => delete d[3].artifacts[0].workflow_run[key]);
});

test("do not follow redirects, retry or continue on a rate signal or an expired reading", async () => {
  for (const problem of ["error","status","redirect","retry","limit","shape","address","overflow","expired"]) {
    const f = fixture();
    let calls = 0, at = now;
    const fake = async (url, options) => {
      calls++;
      if (problem === "error") throw Error("connection failed");
      if (problem === "expired") at += 86400000;
      if (problem === "overflow") return Object.defineProperty(new Response(" ".repeat(4194305)), "url", { value: url });
      const response = await f.send(url, options);
      if (problem === "status") Object.defineProperty(response, "status", { value: 403 });
      if (problem === "redirect") Object.defineProperty(response, "redirected", { value: true });
      if (problem === "retry") response.headers.set("retry-after", "30");
      if (problem === "limit") response.headers.set("x-ratelimit-remaining", "0");
      if (problem === "shape") return Response.json(null);
      if (problem === "address") return f.send(url + "/", options);
      return response;
    };
    await assert.rejects(verify(scope, fake, () => at, f.history));
    assert.equal(calls, 1);
  }
  assert.equal(checkTiming(String(now), String(now+60000), now), now+60000);
  for (const [checked, until, current] of [[now,now+60001,now], [now,now,now], [now,now+1,now+1],
    [now,now+60000,now-1], [now-90000,now+60000,now], [null,now+60000,now]])
    assert.throws(() => checkTiming(String(checked), String(until), current));
});

test("a separate first-run workflow uses one protected credential only for the final check", () => {
  const raw = readFileSync(new URL("../../.github/workflows/" + file, import.meta.url), "utf8");
  const doc = parseDocument(raw, { uniqueKeys: true, strict: true, logLevel: "silent" });
  assert.equal(doc.errors.length + doc.warnings.length, 0);
  const workflow = doc.toJS();
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  const fields = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(fields), ["reviewed_source"]);
  assert(fields.reviewed_source.type === "string" && fields.reviewed_source.required === true);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(workflow.jobs), ["inspect-return"]);
  const job = workflow.jobs["inspect-return"];
  assert.deepEqual(job.environment, { name: "update-control-production" });
  assert.deepEqual(job.concurrency, { group: "update-control-production", "cancel-in-progress": false });
  assert.equal(job["runs-on"], "ubuntu-24.04");
  assert.equal(job.permissions, undefined);
  for (const expected of ["github.ref_protected == true","github.run_number == '1'", "github.run_attempt == '1'",
    "github.workflow_sha == github.sha","github.actor_id == '185357494'", "github.actor == 'iFael'",
    "github.triggering_actor == 'iFael'", "github.repository_id == '1379020190'", "github.ref == 'refs/heads/main'",
    "github.event.sender.type == 'User'", "github.event.sender.id == 185357494"])
    assert(job.if.includes(expected));
  const [checkout, setup, verifyStep, read, final] = job.steps;
  assert.equal(job.steps.length, 5);
  assert.equal(checkout.uses, "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1");
  assert.deepEqual(checkout.with, { ref: "${{ github.sha }}", "persist-credentials": false });
  assert.equal(setup.uses, "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020");
  assert.deepEqual(setup.with, { "node-version": "26.10.0", "package-manager-cache": false });
  assert.equal(verifyStep.id, "verify");
  assert.equal(read.id, "observed");
  assert.equal(read.if, "${{ success() && steps.verify.outputs.checked_sha == github.sha }}");
  assert.equal(read.env.UPDATE_CONTROL_CF_API_TOKEN, "${{ secrets.UPDATE_CONTROL_CF_API_TOKEN }}");
  assert.equal(read.env.CLOUDFLARE_ACCOUNT_ID, "${{ vars.CLOUDFLARE_ACCOUNT_ID }}");
  assert.equal(raw.match(/secrets\./gu).length, 1);
  assert(!/wrangler|github\.token|id-token:|curl|--allow-child|npm (?:ci|install)|rerun/iu.test(raw));
  for (const [step, mode] of [[verifyStep, "verify"], [read, "read"]]) {
    assert.equal(step.shell, "bash");
    assert(step.run.includes("node --permission --allow-net --allow-fs-read=. "));
    assert(step.run.trimEnd().endsWith("tooling/update-control-return-evidence.mjs " + mode));
    assert.equal(step.run.includes("--allow-fs-write"), mode === "verify");
  }
  assert.equal(final.if, "${{ !cancelled() && steps.observed.outcome != 'success' }}");
  assert.equal(final.run, "exit 1");
});
