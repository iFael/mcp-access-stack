import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";

const source = await readFile(new URL("../../.github/workflows/edge-breakglass.yml", import.meta.url), "utf8");
const parsed = YAML.parseDocument(source, { uniqueKeys: true });
const workflow = parsed.toJS();
const sha = "a".repeat(40);
const repo = "iFael/mcp-access-stack";
const env = {
  OPERATION: "verify", CONFIRMATION: "", EXPECTED_MAIN_SHA: sha,
  GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, GITHUB_WORKFLOW_SHA: sha,
  GITHUB_WORKFLOW_REF: repo + "/.github/workflows/edge-breakglass.yml@refs/heads/main",
  GITHUB_RUN_ATTEMPT: "1", REAL_MAIN: sha, REAL_HEAD: sha,
};
const external = String.raw`
  gh() {
    [[ "$*" == "api repos/iFael/mcp-access-stack/git/ref/heads/main --jq .object.sha" ]]
    [[ "$REAL_MAIN" != "offline" ]] || return 1
    printf '%s\n' "$REAL_MAIN"
  }
  git() {
    [[ "$*" == "rev-parse HEAD" ]]
    printf '%s\n' "$REAL_HEAD"
  }
  curl() {
    local target out hdr code response body="" args="$*"
    [[ "$args" == *"--proto =https"* && "$args" == *"--max-time "* && "$args" != *"--location"* && "$args" != *"--verbose"* && "$args" != *"--trace"* ]] || return 98
    while (( "$#" > 0 )); do
      case "$1" in
        --output) out="$2"; shift 2 ;;
        --data) body="$2"; shift 2 ;;
        https:*) target="$1"; shift ;;
        *) shift ;;
      esac
    done
    case "$target" in
      https://mcp-access-stack.rafaeldamasio77.workers.dev/health)
        [[ "$args" == *"--request GET"* && "$args" != *"Authorization"* && -z "$MCP_OWNER_TOKEN$CLOUDFLARE_API_TOKEN" ]] || return 97
        code="$HEALTH_CODE"
        response="$HEALTH" ;;
      https://mcp-access-stack.rafaeldamasio77.workers.dev/_internal/owner-oauth/recover-access|https://mcp-access-stack.rafaeldamasio77.workers.dev/_internal/single-user/migrate)
        [[ "$args" == *"--request POST"* && "$args" == *"--header @-"* && "$args" != *"fixture-owner"* && "$args" != *"Authorization"* ]] || return 96
        IFS= read -r hdr
        [[ "$hdr" == "Authorization: Bearer fixture-owner" ]] || return 95
        if [[ "$target" == */recover-access ]]; then
          [[ "$args" == *"Content-Type: text/plain"* && "$body" == "probe" ]] || return 94
          code="$PROBE_CODE"
          response='{"error":"invalid_owner_recovery_content_type"}'
        else
          [[ "$args" == *"Content-Type: application/json"* && "$body" == *'"fromUserId":'* && "$body" == *'"toUser":'* && "$body" != *"fixture-owner"* ]] || return 93
          code="$MIGRATION_CODE"
          response="$MIGRATION_BODY"
        fi ;;
      *) return 92 ;;
    esac
    [[ -n "$out" ]] || return 91
    printf '%s\n' "$response" > "$out"
    printf '%s' "$code"
  }
  sleep() { :; }
  npx() {
    [[ "$*" == "wrangler secret put MCP_OWNER_TOKEN --config services/mcp-edge-gateway/wrangler.jsonc" ]] || return 96
    [[ "$CLOUDFLARE_API_TOKEN" == "fixture-cf" && "$CLOUDFLARE_ACCOUNT_ID" == "fixture-account" ]] || return 95
    IFS= read -r token || [[ -n "$token" ]]
    [[ "$token" == "fixture-owner" ]] || return 94
    printf '%s\n' "FAKE_SECRET_WRITE"
  }
`;
function run(steps, extra = {}) {
  const script = ["set -euo pipefail", external, ...steps.map(step => {
    assert.equal(typeof step?.run, "string");
    return step.run;
  })].join("\n");
  const dir = mkdtempSync(path.join(tmpdir(), "edge-breakglass-test-"));
  const actionsOutput = path.join(dir, "actions-output");
  try {
    const result = spawnSync("bash", ["--noprofile", "--norc", "-c", script], {
      env: { PATH: process.env.PATH, LC_ALL: "C", ...env, HEALTH: '{"status":"ok"}',
        HEALTH_CODE: "200", MIGRATION_CODE: "200", PROBE_CODE: "415",
        MIGRATION_BODY: '{"status":"migrated","user":{"id":"usr_bd5ee3a9-b231-4062-beb5-b441467cea5b","displayName":"Rafael"},"repositoryCount":2,"deviceCount":1,"materializationCount":3}',
        MCP_OWNER_TOKEN: "", CLOUDFLARE_API_TOKEN: "", ...extra, GITHUB_OUTPUT: actionsOutput, RUNNER_TEMP: dir },
      encoding: "utf8", timeout: 10000,
    });
    assert.ifError(result.error);
    let outputs = "";
    try { outputs = readFileSync(actionsOutput, "utf8"); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    return { ...result, outputs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("normal verification has no secrets, no deployment environment, and is not the incident job", () => {
  assert.deepEqual(parsed.errors, []);
  const { preflight, verify, provision } = workflow.jobs;
  assert.equal(workflow.on.workflow_dispatch.inputs.operation.default, "verify");
  assert.equal(workflow.on.workflow_dispatch.inputs.expected_main_sha?.required, true);
  assert.equal(preflight.environment, undefined);
  assert.equal(verify.environment, undefined);
  assert.equal(verify.needs, "preflight");
  assert.equal(verify.if, "${{ needs.preflight.outputs.mode == 'verify' }}");
  assert.doesNotMatch(JSON.stringify(verify), /secrets\.|wrangler|Authorization|CLOUDFLARE|request POST/);
  assert.equal(provision.environment, "public-release");
  assert.equal(provision.needs, "preflight");
  assert.equal(workflow.concurrency, undefined);
  assert.equal(verify.concurrency, undefined);
  assert.deepEqual(provision.concurrency, { group: "public-release-edge", "cancel-in-progress": false });
  assert.equal(provision.if, "${{ needs.preflight.outputs.mode == 'sync-owner-secret' || needs.preflight.outputs.mode == 'migrate-single-user' }}");
});

test("verify performs the public health GET and cannot claim owner authentication", () => {
  const step = workflow.jobs.verify?.steps[0];
  const success = run([step]);
  assert.equal(success.status, 0, success.stderr);
  assert.match(success.stdout, /EDGE_BREAKGLASS_HEALTH_OK_OWNER_AUTH_NOT_VERIFIED/);
  assert.doesNotMatch(success.stdout, /FAKE_SECRET_WRITE/);
  for (const negative of [{ HEALTH: '{"status":"degraded"}' }, { HEALTH_CODE: "302" }]) {
    const failure = run([step], negative);
    assert.notEqual(failure.status, 0);
    assert.doesNotMatch(failure.stdout, /HEALTH_OK|FAKE_SECRET_WRITE/);
  }
});

test("authenticated main dispatch selects verify, explicit repair or explicit migration", () => {
  const preflight = workflow.jobs.preflight?.steps[0];
  for (const [mode, phrase] of [["verify", ""], ["sync-owner-secret", "SYNC_EDGE_OWNER_SECRET"], ["migrate-single-user", "MIGRATE_OWNER_TO_RAFAEL"]]) {
    const result = run([preflight], { OPERATION: mode, CONFIRMATION: phrase });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.outputs.trim(), "mode=" + mode);
  }
});

test("invalid confirmation, ref, context, attempt or remote main cannot authorize a write", () => {
  const preflight = workflow.jobs.preflight?.steps[0];
  const write = workflow.jobs.provision?.steps.find(step => step.name === "Sync Edge break-glass secret");
  const changes = [
    { CONFIRMATION: "" }, { CONFIRMATION: "SYNC_EDGE_OWNER_SECRET" }, { OPERATION: "typo" },
    { OPERATION: "verify", CONFIRMATION: "MIGRATE_OWNER_TO_RAFAEL" },
    { GITHUB_REF: "refs/tags/v1" }, { GITHUB_REPOSITORY: "other/repository" }, { GITHUB_EVENT_NAME: "push" },
    { GITHUB_RUN_ATTEMPT: "2" }, { GITHUB_WORKFLOW_REF: repo + "/.github/workflows/other.yml@refs/heads/main" },
    { EXPECTED_MAIN_SHA: "not-a-sha" }, { GITHUB_SHA: "b".repeat(40) },
    { GITHUB_WORKFLOW_SHA: "b".repeat(40) }, { REAL_MAIN: "b".repeat(40) }, { REAL_MAIN: "offline" },
  ];
  for (const changed of changes) {
    const result = run([preflight, write], {
      OPERATION: "migrate-single-user", CONFIRMATION: "MIGRATE_OWNER_TO_RAFAEL",
      MCP_OWNER_TOKEN: "fixture-owner", CLOUDFLARE_API_TOKEN: "fixture-cf",
      CLOUDFLARE_ACCOUNT_ID: "fixture-account", ...changed,
    });
    assert.notEqual(result.status, 0, JSON.stringify(changed));
    assert.equal(result.outputs, "", JSON.stringify(changed));
    assert.doesNotMatch(result.stdout, /FAKE_SECRET_WRITE/, JSON.stringify(changed));
  }
});

test("incident preserves one simulated sync, then probe, then optional identity migration", () => {
  const steps = workflow.jobs.provision?.steps ?? [];
  const preWrite = steps.findIndex(step => step.name === "Reconcile main immediately before secret sync");
  const write = steps.findIndex(step => step.name === "Sync Edge break-glass secret");
  const probe = steps.findIndex(step => step.name === "Verify authenticated break-glass gate without mutation");
  const migrate = steps.findIndex(step => step.name === "Migrate synthetic Owner to historical Rafael identity");
  assert.ok(preWrite >= 0 && write === preWrite + 1 && probe === write + 1 && migrate === probe + 1);
  assert.equal(steps.find(step => step.uses?.startsWith("actions/checkout@")).with.ref, "${{ inputs.expected_main_sha }}");
  assert.equal(steps[migrate].if, "${{ needs.preflight.outputs.mode == 'migrate-single-user' }}");
  assert.match(steps[migrate].run, /git rev-parse HEAD[\s\S]*git\/ref\/heads\/main[\s\S]*_internal\/single-user\/migrate/);
  assert.match(steps[probe].run, /text\/plain[\s\S]*invalid_owner_recovery_content_type/);
  assert.equal(steps[write].env.CLOUDFLARE_API_TOKEN, "${{ secrets.CLOUDFLARE_API_TOKEN }}");
  assert.equal(steps.filter(step => step.env?.CLOUDFLARE_API_TOKEN).length, 1);
  const fixture = { MCP_OWNER_TOKEN: "fixture-owner", CLOUDFLARE_API_TOKEN: "fixture-cf", CLOUDFLARE_ACCOUNT_ID: "fixture-account" };
  for (const drift of [{ REAL_HEAD: "b".repeat(40) }, { REAL_MAIN: "b".repeat(40) }]) {
    const failure = run(steps.slice(preWrite, probe), { ...fixture, ...drift });
    assert.notEqual(failure.status, 0);
    assert.doesNotMatch(failure.stdout, /FAKE_SECRET_WRITE/);
  }
  const accepted = run(steps.slice(preWrite, probe), fixture);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(accepted.stdout.trim(), "FAKE_SECRET_WRITE");
});

test("the incident probe accepts only the intended 415, and migration needs HTTP 200 plus its verified receipt", () => {
  const steps = workflow.jobs.provision.steps;
  const probe = steps.find(step => step.name === "Verify authenticated break-glass gate without mutation");
  const migrate = steps.find(step => step.name === "Migrate synthetic Owner to historical Rafael identity");
  const fixture = { MCP_OWNER_TOKEN: "fixture-owner" };
  const probePass = run([probe], fixture);
  assert.equal(probePass.status, 0, probePass.stderr);
  assert.match(probePass.stdout, /authentication|authenticated/);
  assert.doesNotMatch(probePass.stdout + probePass.stderr, /fixture-owner|Authorization: Bearer/);
  const probeFail = run([probe], { ...fixture, PROBE_CODE: "401" });
  assert.notEqual(probeFail.status, 0);
  assert.doesNotMatch(probeFail.stdout + probeFail.stderr, /authenticated|fixture-owner|Authorization: Bearer/);

  const confirmed = run([migrate], fixture);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.match(confirmed.stdout, /Single-user migration completed/);
  assert.doesNotMatch(confirmed.stdout + confirmed.stderr, /fixture-owner|Authorization: Bearer/);

  for (const vars of [{ MIGRATION_CODE: "302" }, { MIGRATION_CODE: "503" }, { MIGRATION_BODY: '{"status":"migrated"}' }, { REAL_MAIN: "b".repeat(40) }]) {
    const refused = run([migrate], { ...fixture, ...vars });
    assert.notEqual(refused.status, 0);
    assert.doesNotMatch(refused.stdout + refused.stderr, /Single-user migration completed|fixture-owner|Authorization: Bearer/);
  }
});
