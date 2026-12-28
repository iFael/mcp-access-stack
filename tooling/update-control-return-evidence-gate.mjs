// One reviewed dispatch, bound to a protected push and its unprivileged
// planning artifact. The GitHub checks never receive a Cloudflare credential.
import { createHash } from "node:crypto";

const repo = "iFael/mcp-access-stack";
const repositoryId = 1379020190;
const workflow = "update-control-rollback-evidence.yml";
const started = Date.parse("2026-12-28T05:19:00Z");
const ends = Date.parse("2026-12-30T05:19:00Z");
const parent = "f9bdc73d07df62d493ef4d4b48078925123137ff";
const operator = user => user?.type === "User" && user.id === 185357494 && user.login === "iFael";
const positive = value => Number.isSafeInteger(value) && value > 0;
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function requireCheck(ok) {
  if (!ok) throw Error("Return check unavailable");
}

export function source(env, event, head, now) {
  const workflowPath = ".github/workflows/" + workflow;
  const exact = {
    GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: String(repositoryId),
    GITHUB_ACTOR: "iFael", GITHUB_TRIGGERING_ACTOR: "iFael", GITHUB_ACTOR_ID: "185357494",
    GITHUB_REPOSITORY_OWNER: "iFael", GITHUB_REPOSITORY_OWNER_ID: "185357494",
    GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_JOB: "inspect-return",
    GITHUB_REF: "refs/heads/main", GITHUB_REF_PROTECTED: "true", GITHUB_REF_TYPE: "branch",
    GITHUB_RUN_NUMBER: "1", GITHUB_RUN_ATTEMPT: "1",
    GITHUB_WORKFLOW_REF: repo + "/" + workflowPath + "@refs/heads/main",
    GITHUB_WORKFLOW_SHA: env.GITHUB_SHA,
  };
  requireCheck(Object.entries(exact).every(([key, value]) => env[key] === value) &&
    event.repository.full_name === repo && event.repository.id === repositoryId &&
    operator(event.sender) && operator(event.repository.owner) && positive(now) && now >= started && now < ends);
  const input = event.inputs.reviewed_source;
  requireCheck(Object.keys(event.inputs).length === 1 && typeof input === "string" &&
    /^[a-f0-9]{40}(?:\.[1-9][0-9]{0,15}){3}\.[a-f0-9]{64}$/u.test(input) &&
    /^[1-9][0-9]{0,15}$/u.test(env.GITHUB_RUN_ID));
  const [sha, ci, planning, artifact, archive] = input.split(".");
  const ids = [env.GITHUB_RUN_ID, ci, planning, artifact].map(Number);
  requireCheck(ids.every(positive) && new Set(ids).size === 4 && sha !== "0".repeat(40) && sha !== parent &&
    env.GITHUB_SHA === sha && head === sha + "\n" && archive !== "0".repeat(64));
  return { sha, id: ids[0], ci: ids[1], planning: ids[2], artifact: ids[3], archive };
}

function stamp(text) {
  const value = Date.parse(text);
  requireCheck(positive(value));
  const iso = new Date(value).toISOString();
  requireCheck(text === iso || text === iso.replace(".000Z", "Z"));
  return value;
}

function checkedRun(row, path, event) {
  requireCheck(row.path === ".github/workflows/" + path && row.repository.id === repositoryId &&
    row.head_repository.id === repositoryId && row.event === event && row.head_branch === "main" &&
    positive(row.id) && positive(row.run_number) && positive(row.run_attempt) && /^[a-f0-9]{40}$/u.test(row.head_sha));
}

// Hash the exact prior IDs, attempts, outcomes and commits in numeric ID order.
// This includes unsuccessful, skipped and cancelled operations on main.
export function checkHistory(path, rows, reviewed) {
  const projection = rows.map(row => {
    checkedRun(row, path, "workflow_dispatch");
    requireCheck(row.status === "completed" && typeof row.conclusion === "string");
    return [row.id, row.run_number, row.run_attempt, row.head_sha, row.conclusion];
  }).sort((a, b) => a[0] - b[0]);
  requireCheck(projection.length === reviewed[0] && digest(projection) === reviewed[1]);
}

async function readJson(send, path) {
  const url = "https://api.github.com/repos/" + repo + "/" + path;
  const response = await send(url, { method: "GET", redirect: "error", credentials: "omit", cache: "no-store",
    headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }, signal: AbortSignal.timeout(10000) });
  requireCheck(response.url === url && !response.redirected && response.status === 200 && response.body &&
    !response.headers.has("content-range") && !response.headers.has("retry-after") &&
    response.headers.get("x-ratelimit-remaining") !== "0");
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    requireCheck(length <= 4 * 1024 * 1024);
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)));
}

export async function verify(scope, send, now, history) {
  const paths = ["update-control-deploy.yml", "update-control-admin-bootstrap.yml", "update-control-oauth-reprovision.yml",
    "update-control-rollback-read.yml"];
  const began = now();
  let last = began;
  let until = ends;
  const tick = () => {
    const at = now();
    requireCheck(positive(at) && at >= started && at >= last && at < until);
    return last = at;
  };
  const get = async path => {
    tick();
    const result = await readJson(send, path);
    tick();
    return result;
  };
  const runs = async (path, event, filter = "") => {
    const doc = await get("actions/workflows/" + path + "/runs?per_page=100&event=" + event + filter);
    requireCheck(Array.isArray(doc.workflow_runs) && doc.total_count === doc.workflow_runs.length &&
      doc.total_count > 0 && doc.total_count < 100);
    return doc.workflow_runs;
  };
  const dispatches = await runs(workflow, "workflow_dispatch");
  const run = dispatches[0];
  checkedRun(run, workflow, "workflow_dispatch");
  const start = stamp(run.created_at);
  requireCheck(dispatches.length === 1 && run.id === scope.id && run.run_number === 1 && run.run_attempt === 1 &&
    run.head_sha === scope.sha && run.status === "in_progress" && run.conclusion === null &&
    operator(run.actor) && operator(run.triggering_actor) && start >= started && start <= began);
  until = Math.min(ends, start + 30 * 60_000);
  for (const [path, id] of [["ci.yml", scope.ci], ["update-control-edge-planning.yml", scope.planning]]) {
    const list = await runs(path, "push", "&branch=main&head_sha=" + scope.sha);
    const row = list[0];
    checkedRun(row, path, "push");
    const created = stamp(row.created_at), completed = stamp(row.updated_at);
    requireCheck(list.length === 1 && row.id === id && row.head_sha === scope.sha && row.run_attempt === 1 &&
      row.status === "completed" && row.conclusion === "success" && created >= started && created <= completed &&
      completed + 1000 <= start && (path !== "ci.yml" || row.workflow_id === 363022257));
  }
  const bundle = await get("actions/runs/" + scope.planning + "/artifacts?per_page=100");
  const artifact = bundle.artifacts[0];
  requireCheck(bundle.total_count === 1 && Array.isArray(bundle.artifacts) && bundle.artifacts.length === 1 &&
    artifact.name === "update-control-code-" + scope.sha + "-" + scope.planning &&
    artifact.id === scope.artifact && artifact.expired === false && stamp(artifact.expires_at) > until && stamp(artifact.created_at) < start &&
    artifact.digest === "sha256:" + scope.archive && positive(artifact.size_in_bytes) &&
    artifact.workflow_run.id === scope.planning && artifact.workflow_run.head_sha === scope.sha &&
    artifact.workflow_run.head_branch === "main" && artifact.workflow_run.repository_id === repositoryId &&
    artifact.workflow_run.head_repository_id === repositoryId);
  for (const path of paths) checkHistory(path, await runs(path, "workflow_dispatch"), history[path]);
  const branch = await get("branches/main");
  requireCheck(branch.name === "main" && branch.protected === true && branch.commit.sha === scope.sha &&
    branch.commit.parents.length === 1 && branch.commit.parents[0].sha === parent);
  const at = tick();
  return { at, until: Math.min(at + 60_000, until) };
}

export function checkTiming(checked, deadline, now) {
  const at = Number(checked), until = Number(deadline);
  requireCheck(positive(now) && positive(at) && positive(until) && String(at) === checked && String(until) === deadline &&
    started <= at && at <= now && now < until && until <= ends && until <= at + 60_000);
  return until;
}
