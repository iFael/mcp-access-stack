// Reusable OFF contract for the administrative Worker. The temporary bootstrap below is separate.
// A trusted executor, not a workflow input, must exclude every writer for the entire
// operation and reject a stale or already consumed intent at the point of mutation.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";

const WORKER = "mcp-v3-update-control";
const MODULE = "application/javascript+module";
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[a-f0-9]{32}$/;
const REQUIRED = ["UPDATE_CONTROL_ORACLE_CHANNEL_TOKEN", "UPDATE_CONTROL_ADMIN_HMAC_KEY",
  "UPDATE_CONTROL_TOTP_ENCRYPTION_KEY"];
const PAIRS = [
  ["UPDATE_CONTROL_ORACLE_SOURCE_PROVIDER_TOKEN", "UPDATE_CONTROL_ORACLE_SOURCE_HMAC_KEY"],
  ["UPDATE_CONTROL_ORACLE_WORKFLOW_PROVIDER_TOKEN", "UPDATE_CONTROL_ORACLE_WORKFLOW_HMAC_KEY"],
  ["UPDATE_CONTROL_ORACLE_CONTROL_TOKEN", "UPDATE_CONTROL_ORACLE_CONTROL_HMAC_KEY"],
];
const DURABLE = {
  UPDATE_CONTROL_AUTH_STATE: "UpdateControlAuthState",
  UPDATE_CONTROL_ORACLE_CHANNEL: "UpdateControlOracleChannel",
};

const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const empty = value => Array.isArray(value) && value.length === 0;
class Denial extends Error {}
function check(condition, reason) {
  if (!condition) throw new Denial("UC_CANDIDATE_" + reason);
}

function prepare(intent, build) {
  const { accountId, workerId, deploymentId, versionId, operationId, sha, ciRunId } = intent;
  check(matches(accountId, ID) && matches(workerId, ID) && matches(sha, /^[a-f0-9]{40}$/)
    && Number.isSafeInteger(ciRunId) && ciRunId > 0
    && [deploymentId, versionId, operationId].every(id => matches(id, UUID))
    && new Set([deploymentId, versionId, operationId]).size === 3, "INTENT");
  check([intent.jsSha256, intent.cssSha256, intent.manifestSha256].every(x => matches(x, HASH))
    && build.sha === sha && Buffer.isBuffer(build.js) && build.js.length > 0
    && Buffer.isBuffer(build.css) && build.css.length > 0
    && hash(build.js) === intent.jsSha256 && hash(build.css) === intent.cssSha256, "BUILD");
  // JSON Merge Patch replaces an array in full. Only the reviewed single-module
  // layout is supported. Do not send a null, keep_assets or any settings.
  return {
    method: "PATCH", path: "/accounts/" + accountId + "/workers/workers/" + workerId + "/versions/latest",
    contentType: "application/merge-patch+json",
    body: JSON.stringify({ modules: [{ name: "worker.js", content_type: MODULE,
      content_base64: build.js.toString("base64") }] }),
  };
}

function descriptors(bindings) {
  check(!descriptorIssues(bindings).length, "BINDINGS");
  return new Map(bindings.map(b => [b.name, b]));
}

// An omitted alias list is not positive evidence of a complete alias inventory.
// Reject any observed conflict, including on versions older than the active one.
function noAliasConflict(row) {
  return record(row) && (row.annotations === undefined ||
    (record(row.annotations) && !Object.hasOwn(row.annotations, "workers/alias")))
    && (row.aliases === undefined || empty(row.aliases))
    && (row.urls === undefined || empty(row.urls));
}

function noMigrations(version) {
  return version?.migration_tag === "v2" && (version.migrations === undefined ||
    (record(version.migrations) && !Object.keys(version.migrations).length));
}

function checkMainCi(ci, sha) {
  check(ci.workflow_id === 363022257 && ci.run_attempt === 1
    && ci.event === "push" && ci.path === ".github/workflows/ci.yml"
    && ci.repository?.full_name === "iFael/mcp-access-stack" && ci.head_repository?.id === ci.repository.id
    && ci.head_repository.full_name === ci.repository.full_name && ci.repository.id === 1379020190 && ci.head_branch === "main" && ci.head_sha === sha
    && ci.status === "completed" && ci.conclusion === "success", "MAIN_CI");
}

function inspect(intent, state, previous) {
  const { worker, deployment, version, inventory, asset, subdomain, ci, routes } = state;
  check(state.accountId === intent.accountId && worker.id === intent.workerId && worker.name === WORKER
    && state.environment === "production", "TARGET");
  check(state.mainSha === intent.sha && ci.id === intent.ciRunId, "MAIN_CI");
  checkMainCi(ci, intent.sha);
  check(deployment.id === intent.deploymentId && deployment.versions?.length === 1
    && deployment.versions[0].version_id === intent.versionId
    && deployment.versions[0].percentage === 100, "ACTIVE");
  check(subdomain.enabled === true && subdomain.previews_enabled === false
    && worker.subdomain?.enabled === true && worker.subdomain.previews_enabled === false
    && empty(worker.references?.domains) && empty(routes) && empty(version.urls)
    && noAliasConflict(version), "PUBLIC_ROUTE");
  check(worker.observability?.logs?.enabled === true && worker.observability.logs.invocation_logs === true
    && version.compatibility_date === "2026-08-17" && (version.compatibility_flags === undefined || empty(version.compatibility_flags))
    && noMigrations(version) && version.main_module === "worker.js", "RUNTIME");
  const bindings = descriptors(version.bindings);
  const url = new URL(bindings.get("MCP_UPDATE_CONTROL_PUBLIC_URL").text);
  check(url.origin === worker.subdomain.url && url.href === url.origin + "/"
    && /^https:\/\/mcp-v3-update-control\.[a-z0-9-]+\.workers\.dev$/.test(url.origin), "ORIGIN");
  if (version.env !== undefined) {
    check(record(version.env) && Object.keys(version.env).length === bindings.size, "ENV");
    for (const { name, ...descriptor } of bindings.values()) {
      check(equal(version.env[name], descriptor), "ENV");
    }
  }

  // The serving CSS is a separate observation of the active deployment.
  // Never compare its file digest directly to the provider's manifest digest.
  check(record(version.assets?.config) && !Object.hasOwn(version.assets, "jwt")
    && version.assets.asset_manifest_sha256 === intent.manifestSha256
    && asset.versionId === intent.versionId && asset.path === "/assets/update-control.css"
    && asset.manifestSha256 === intent.manifestSha256
    && asset.css instanceof Uint8Array && hash(asset.css) === intent.cssSha256, "ASSETS");
  check(Array.isArray(inventory.versions) && inventory.versions.length > 0
    && inventory.total === inventory.versions.length, "INCOMPLETE_INVENTORY");
  check(inventory.versions.every(noAliasConflict), "INVENTORY_ALIAS");
  const rows = inventory.versions.map(({ id, number }) => ({ id, number })).sort((a,b) => b.number - a.number);
  check(rows.every(r => matches(r.id, UUID) && Number.isSafeInteger(r.number) && r.number > 0)
    && new Set(rows.map(r => r.id)).size === rows.length
    && new Set(rows.map(r => r.number)).size === rows.length
    && rows[0].id === version.id && rows[0].number === version.number, "LATEST");
  check(Array.isArray(version.modules) && version.modules.length === 1
    && version.modules[0].name === "worker.js" && version.modules[0].content_type === MODULE,
    "MODULE_LAYOUT");
  const bytes = Buffer.from(version.modules[0].content_base64, "base64");
  check(bytes.length > 0 && bytes.toString("base64") === version.modules[0].content_base64, "MODULE_BYTES");
  // Only provider-assigned per-version identity, source and timing may change.
  const { id, number, created_on, author_id, author_email, startup_time_ms, source, modules,
    ...settings } = version;
  const stable = { worker, subdomain, deployment, routes, settings };
  if (!previous) {
    check(id === intent.versionId && hash(bytes) !== intent.jsSha256, "BASE_OR_DUPLICATE");
  } else {
    check(id !== intent.versionId && number === previous.rows[0].number + 1
      && equal(rows.slice(1), previous.rows), "INTERLEAVED_VERSION");
    check(equal(stable, previous.stable) && hash(bytes) === intent.jsSha256, "DRIFT");
  }
  return { id, rows, stable };
}

// Only the OFF tests provide this capability. A read-twice check, a workflow
// concurrency group, a flag or an operator-supplied lock ID cannot provide it.
// The executor must bind the approved operation in Update Control, acquire the
// account/Worker fence before read(), enforce it atomically at patchOnce(), and
// retain it through readback. A consumed or uncertain operation cannot be replayed.
export async function stageCodeOnly(approved, build, executor) {
  let attempted = false;
  let entered = false;
  let closed = false;
  let receipt;
  try {
    const intent = Object.freeze(structuredClone(approved));
    // Staging must never rely on a provider default for traffic allocation.
    const request = prepare(intent, build);
    request.path += "?deploy=false";
    check(typeof executor?.withExclusivePublisher === "function", "EXCLUSION_REQUIRED");
    await executor.withExclusivePublisher(intent, async window => {
      // A second invocation invalidates even a pending first call. The
      // enclosing executor can catch the rejection, but cannot restore it.
      if (entered) closed = true;
      entered = true;
      check(!closed && typeof window?.read === "function" && typeof window.patchOnce === "function",
        "EXCLUSION_REQUIRED");
      // Finish each snapshot before rechecking the enclosing operation. Even
      // an immediately resolved read can race an executor that returns early.
      const read = async previous => inspectStage(intent, structuredClone(await window.read()), previous);
      const before = await read(null);
      check(!closed, "EXCLUSION_REQUIRED");
      let reply;
      attempted = true;
      try {
        reply = await window.patchOnce(request);
      } catch {
        // Never attempt a second write. A lost reply can be reconciled only
        // within the same exclusive window and with exact immutable evidence.
      }
      check(!closed, "EXCLUSION_REQUIRED");
      const after = await read(before);
      check(!closed, "EXCLUSION_REQUIRED");
      check(reply === undefined || (acceptedResponse(reply, false) && reply.result?.id === after.id), "REPLY");
      receipt = {
        status: "staged_no_traffic", operationId: intent.operationId, sha: intent.sha,
        deploymentId: intent.deploymentId, rollbackVersionId: before.id, candidateId: after.id,
        jsSha256: intent.jsSha256, cssSha256: intent.cssSha256, manifestSha256: intent.manifestSha256,
        reconciled: reply === undefined,
      };
    });
    check(!closed && receipt, "EXCLUSION_REQUIRED");
    return receipt;
  } catch (error) {
    // No raw provider response, thrown text, credential or descriptor is printable.
    if (attempted) throw new Denial("UC_CANDIDATE_RECONCILE_ORIGINAL_NO_RETRY");
    if (error instanceof Denial && /^UC_CANDIDATE_[A-Z_]+$/.test(error.message)) throw error;
    throw new Denial("UC_CANDIDATE_UNVERIFIED");
  } finally {
    // Revoke a detached callback even on failure. This local lifetime check
    // cannot cancel a submitted write or replace the executor's atomic fence.
    closed = true;
  }
}

const ROOT = "services/update-control-worker/";
const CONFIG_SHA = "b2c28f06f99a7ee3f234fc2c1fd251ab9f6821652dbff8215a7b8031e9a498d2";

function exactFiles(directory, names) {
  check(realpathSync(directory) === resolve(directory), "BUNDLE_DIRECTORY");
  const entries = readdirSync(directory, { withFileTypes: true });
  check(entries.every(e => names.includes(e.name) && e.isFile()), "BUNDLE_FILES");
}

// Run after the pinned Wrangler dry-run. No
// environment settings, CLI metadata, maps or deployment requests enter the zip.
export function checkedBuild(sha) {
  check(matches(sha, /^[a-f0-9]{40}$/)
    && execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() === sha, "CHECKOUT");
  check(hash(readFileSync(ROOT + "wrangler.jsonc")) === CONFIG_SHA, "CONFIG");
  // Main reuses the pinned planning job's isolated output. PR validation runs
  // after the npm workspace check and therefore uses a separate absolute path.
  const dry = ROOT + (process.env.GITHUB_EVENT_NAME === "push"
    ? ".wrangler/dry-run/" : ".wrangler/candidate-off/");
  const ui = ROOT + ".wrangler/ui-assets/";
  exactFiles(dry, ["README.md", "worker.js.map", "worker.js"]);
  check(equal(readdirSync(ui), ["assets"]), "ASSET_TREE");
  exactFiles(ui + "assets", ["update-control.css"]);
  const js = readFileSync(dry + "worker.js");
  const css = readFileSync(ui + "assets/update-control.css");
  check(js.length && css.length && !preservePair.some(name => js.includes(name))
    && !js.includes("https://mcp-v3-update-control.example.workers.dev/")
    && !js.includes("https://uc-test.workers.dev/"),
    "BUNDLE");
  return { sha, js, css };
}

// A single, time-bounded bootstrap approved for an operator-coordinated window.
// There is no provider-wide lock on PATCH latest. This path must never implement
// withExclusivePublisher or be used as an exclusive executor by stageCodeOnly.
const REPO = "iFael/mcp-access-stack";
const WORKFLOW = "update-control-deploy.yml";
const CHOICE = "stage-code-only-once";
const APPROVAL = {
  operationId: "5c438e89-e0ce-4c49-8de0-ca9822f0127d",
  // New stage only. Keep the original queue cutoff and absolute expiry.
  priorRuns: [
    [51811604705, "ccb0030bf671e96b06dd3ddab5259b34d736bbfb"],
    [51816599826, "355ead81ba2b23e44ca28adf96bf415a05155287"],
    [51819647896, "3f49b2b300a102752408879bef20c82e2a6d8695"],
  ],
  accountHash: "6bb69bfda670fd355ba985319c6a6f9bd483691f0a274169939177921be2b0bd",
  base: "66f27a00-", source: "8f47a8a57ac463e2f386c3c3f8b899b91f4ce5a2", sourceCi: 51797490392,
  artifact: 17853064210,
  archive: "c4b4c31886056c19732e1da3308d43dfde200d86cdd04ab184a963975e888771",
  js: "7f30f7567d2989fca2f62861ced5356322f856890f9059239d64fea92ff4c90a",
  css: "c5bad080ade1b8ed39eb07c169d77d98be47d5fe4696d93846ef0443ab644f2b",
  start: Date.parse("2026-12-25T14:57:09Z"), end: Date.parse("2026-12-26T14:57:09Z"),
};

function operator(env, event, choice = CHOICE) {
  const owner = event.repository?.owner;
  check(env.GITHUB_ACTIONS === "true" && env.GITHUB_EVENT_NAME === "workflow_dispatch"
    && env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REF_PROTECTED === "true"
    && env.GITHUB_REPOSITORY === REPO && env.GITHUB_REPOSITORY_ID === "1379020190"
    && event.repository?.full_name === REPO && event.repository.id === 1379020190
    && owner?.type === "User" && owner.login === "iFael" && Number.isSafeInteger(owner.id) && owner.id > 0
    && event.sender?.type === "User" && event.sender.login === owner.login && event.sender.id === owner.id
    && env.GITHUB_ACTOR === owner.login && env.GITHUB_TRIGGERING_ACTOR === owner.login
    && env.GITHUB_ACTOR_ID === String(owner.id) && env.GITHUB_REPOSITORY_OWNER_ID === String(owner.id)
    && env.GITHUB_WORKFLOW_REF === REPO + "/.github/workflows/" + WORKFLOW + "@refs/heads/main"
    && env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA && /^[a-f0-9]{40}$/.test(env.GITHUB_SHA)
    && event.inputs?.operation === choice && event.inputs.expected_main_sha === env.GITHUB_SHA
    && env.GITHUB_RUN_ATTEMPT === "1" && /^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID)
    && Number.isSafeInteger(Number(env.GITHUB_RUN_ID)), "OPERATOR");
}

function checkReference(build, sha, reference) {
  check(build.sha === sha && hash(build.js) === reference.js && hash(build.css) === reference.css,
    "REFERENCE_BYTES");
}

async function responseBytes(response, code, observeBytes) {
  check((response.ok || observeBytes) && !response.redirected && response.body, code);
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    observeBytes?.(length);
    check(length <= 16 * 1024 * 1024, "SIZE");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function guardedFetch(send, url, init, code, observeResponse) {
  try {
    const response = await send(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15000) });
    observeResponse?.(response.headers.get("etag"), response.status);
    return await responseBytes(response, code);
  } catch { throw new Denial("UC_CANDIDATE_" + code); }
}

// This repository is public. No additional Actions scope or GitHub token.
// A missing page, inaccessible public metadata or a second dispatch must stop the run.
async function publicRun(env, send, reference, now, observe) {
  const gh = async path => JSON.parse(await guardedFetch(send,
    "https://api.github.com/repos/" + REPO + "/" + path, {}, "GITHUB_READ"));
  const sha = env.GITHUB_SHA;
  const list = (file, filter) => "actions/workflows/" + file + "/runs?per_page=100&" + filter;
  const queries = [
    ["head", "branches/main"], ["source", "actions/runs/" + reference.sourceCi],
    ["ci", list("ci.yml", "branch=main&event=push&head_sha=" + sha)],
    ["deployQueue", list(WORKFLOW, "event=workflow_dispatch")],
    ["adminQueue", list("update-control-admin-bootstrap.yml", "event=workflow_dispatch")],
    ["oauthQueue", list("update-control-oauth-reprovision.yml", "event=workflow_dispatch")],
  ];
  const responses = [];
  if (observe) {
    for (const [key, path] of queries) responses.push(await observe.get(key, path));
    check(responses.every(record), "GITHUB_READ");
  } else {
    responses.push(...await Promise.all(queries.map(([, path]) => gh(path))));
  }
  const [head, source, ...lists] = responses;
  const [current, deploy, admin, oauth] = lists.map(result => {
    check(Array.isArray(result.workflow_runs) && result.total_count === result.workflow_runs.length
      && result.workflow_runs.every(record),
      "RUN_INVENTORY");
    return result.workflow_runs;
  });
  // Aggregate semantic failures for this observation only. No provider reads
  // are allowed until every identity, CI, queue and time check passes.
  const flags = {};
  const verify = (ok, key) => {
    if (!observe) check(ok, key);
    flags[key] = flags[key] !== false && Boolean(ok);
  };
  verify(head.name === "main" && head.protected === true && head.commit?.sha === sha, "HEAD");
  if (reference.observationOnly) {
    const parents = head.commit?.parents;
    verify(Array.isArray(parents) && parents.length === 1 && parents[0]?.sha === reference.source, "PARENT");
  }
  verify(source.id === reference.sourceCi && source.head_sha === reference.source
    && source.head_branch === "main" && source.event === "push" && source.workflow_id === 363022257
    && source.path === ".github/workflows/ci.yml" && source.head_repository?.id === 1379020190
    && source.repository?.id === 1379020190 && source.run_attempt === 1 && source.status === "completed"
    && source.conclusion === "success", "REFERENCE_CI");
  verify(current.length === 1, "CI_COUNT");
  if (observe) verify(verifies(() => {
    checkMainCi(current[0], sha);
    return Number.isSafeInteger(current[0].id) && current[0].id > 0;
  }), "MAIN_CI");
  const run = deploy.find(row => row.id === Number(env.GITHUB_RUN_ID)) ?? {};
  const owner = actor => actor?.type === "User" && actor.login === "iFael"
    && Number.isSafeInteger(actor.id) && String(actor.id) === env.GITHUB_ACTOR_ID;
  verify(run && run.path === ".github/workflows/" + WORKFLOW && run.event === "workflow_dispatch"
    && run.repository?.id === 1379020190 && run.head_repository?.id === 1379020190
    && run.status === "in_progress" && run.run_attempt === 1 && run.head_branch === "main"
    && run.head_sha === sha && owner(run.actor) && owner(run.triggering_actor), "RUN");
  const start = Date.parse(run.created_at);
  verify(start >= reference.start && start <= now && now < reference.end && now - start < 30 * 60000,
    "WINDOW");
  // Only the origin reader can account for #411. All six jobs were skipped
  // on its pinned parent. Other windows still require failures exclusively.
  const originRead = observe && reference.observationOnly === true;
  const failures = observe ? reference.diagnosticRuns : reference.priorRuns ?? [];
  const history = originRead ? [...failures, [SKIPPED_MODEL_RUN.id, reference.source]] : failures;
  if (observe) verify(start >= reference.authorized && run.workflow_id === 374299629
    && Array.isArray(history) && history.length === (originRead ? 8 : reference.rollback ? 5 : 4)
    && new Set(history.map(([id]) => id)).size === history.length, "WINDOW");
  const reconciled = new Set();
  for (const [id, head] of history) {
    const prior = deploy.find(row => row.id === id);
    const outcome = originRead && id === SKIPPED_MODEL_RUN.id
      ? prior?.conclusion === "skipped" && prior.run_number === SKIPPED_MODEL_RUN.number
        && Date.parse(prior.created_at) === reference.authorized - SKIPPED_MODEL_RUN.elapsedMs
        && Date.parse(prior.updated_at) === reference.authorized
      : prior?.conclusion === "failure";
    verify(prior && prior !== run && prior.head_sha !== sha && prior.status === "completed" && outcome
      && prior.run_attempt === 1 && prior.head_sha === head && prior.head_branch === "main"
      && prior.path === run.path && prior.workflow_id === 374299629 && prior.event === "workflow_dispatch"
      && prior.repository?.id === 1379020190 && prior.head_repository?.id === 1379020190
      && owner(prior.actor) && owner(prior.triggering_actor)
      && Date.parse(prior.created_at) >= reference.start
      && Date.parse(prior.created_at) <= Date.parse(prior.updated_at)
      && Date.parse(prior.updated_at) < start, "PRIOR_RUN");
    if (prior) reconciled.add(prior);
  }
  verify([...deploy, ...admin, ...oauth].every(row => row === run || reconciled.has(row) ||
    (row.status === "completed" && Date.parse(row.updated_at) < reference.start)), "QUEUE");
  if (observe) {
    observe.report(flags);
    const failed = Object.keys(flags).find(key => !flags[key]);
    check(!failed, failed);
  }
  return { ci: current[0], mainSha: sha, deadline: Math.min(reference.end, start + 30 * 60000) };
}

// Only the explicitly approved GET lists may use a nullable errors field.
// The runtime write client remains restricted to the versions exception.
function nullListPage(doc, page) {
  return doc.errors === null
    && Object.keys(doc).every(key => ["success", "errors", "messages", "result", "result_info"].includes(key))
    && (doc.messages === undefined || doc.messages === null || empty(doc.messages))
    && completePage(doc, page);
}

function completePage(doc, page) {
  const info = doc.result_info;
  return Array.isArray(doc.result) && info?.page === page && info.per_page === 100
    && Number.isSafeInteger(info.total_count) && info.total_count > 0
    && (info.total_pages === undefined || info.total_pages === Math.ceil(info.total_count / 100))
    && info.count === doc.result.length && info.count > 0
    && info.count === Math.min(100, info.total_count - (page - 1) * 100);
}

// Exact read-only qualification path. No widening of cfClient, version
// details, deployment responses or mutation acknowledgments. A locally
// valid page is still subject to cross-page, binding and stability checks.
function nullableNamespacePage(doc, path, page) {
  return Number.isSafeInteger(page) && page >= 1 && page <= 100
    && path === "durable_objects/namespaces?page=" + page + "&per_page=100"
    && doc.success === true && nullListPage(doc, page)
    && doc.result_info.total_count <= 10000
    && Object.keys(doc.result_info).every(k =>
      ["page", "per_page", "count", "total_count", "total_pages"].includes(k))
    && doc.result.every(row => record(row) && matches(row.id, ID)
      && matches(row.script, /^[a-zA-Z0-9_-]{1,255}$/)
      && matches(row.class, /^[a-zA-Z_$][a-zA-Z0-9_$]{0,254}$/)
      && typeof row.use_sqlite === "boolean")
    && new Set(doc.result.map(row => row.id)).size === doc.result.length;
}

function acceptedResponse(doc, list, http) {
  return record(doc) && doc.success === true && doc.result !== undefined
    && (!list || http === 200)
    && (empty(doc.errors) || (list && nullListPage(doc, Number(list[1]))));
}

function cfClient(accountId, token, send, report) {
  return async (path, code, request) => {
    const headers = { authorization: "Bearer " + token };
    const init = { headers };
    if (request) {
      headers["content-type"] = request.contentType;
      init.method = request.method;
      init.body = request.body;
    }
    let etagSha256 = null, http;
    let doc;
    try {
      const bytes = await guardedFetch(send, "https://api.cloudflare.com/client/v4/accounts/" +
        accountId + "/workers/" + path, init, code, (etag, status) => {
          http = status;
          if (etag) etagSha256 = hash(etag);
        });
      doc = JSON.parse(bytes);
    } catch {
      if (!request) report({ status: "read_denied", endpoint: code, http: http ?? null, errors: "unreadable" });
      throw new Denial("UC_CANDIDATE_" + code);
    }
    const list = !request && code === "VERSIONS"
      && /^workers\/[a-f0-9]{32}\/versions\?page=([1-9]\d*)&per_page=100$/.exec(path);
    const accepted = acceptedResponse(doc, list, http);
    if (!accepted && !request) {
      report({ status: "read_denied", endpoint: code, http,
        errors: record(doc) ? errorShape(doc) : "invalid_envelope" });
    }
    check(accepted, code);
    return { ...doc, etagSha256 };
  };
}

async function allVersions(cf, path) {
  const versions = [];
  let total;
  for (let page = 1; page <= 100; page++) {
    const { result, result_info: info } = await cf(path + "?page=" + page + "&per_page=100", "VERSIONS");
    total ??= info?.total_count;
    check(Array.isArray(result) && result.length && info?.page === page && info.count === result.length
      && Number.isSafeInteger(total) && total > 0 && total === info.total_count
      && versions.length + result.length <= total, "INCOMPLETE_INVENTORY");
    // Keep explicit URLs on every page for the conflict and drift checks.
    // Only the selected version has a separate detail read.
    versions.push(...result.map(({ id, number, annotations, aliases, urls }) =>
      ({ id, number, annotations, aliases, urls })));
    if (versions.length === total) return { total, versions };
  }
  throw new Denial("UC_CANDIDATE_INCOMPLETE_INVENTORY");
}

// Preserve the stage gate exactly. The documented state is a separate observation.
function stageExports(version) {
  return Object.values(DURABLE).every(name => {
    const entry = version.exports?.[name];
    return entry?.type === "durable-object" && entry.storage === "sqlite"
      && (!Object.hasOwn(entry, "state") || entry.state === "active");
  }) && version.exports?.default?.type === "worker" &&
    (version.migrations === undefined || (record(version.migrations) && !Object.keys(version.migrations).length));
}

function documentedExports(version) {
  return Object.values(DURABLE).every(name => {
    const entry = version.exports?.[name];
    // The documented default for a live class is created. Transfers are not local.
    return entry?.type === "durable-object" && entry.storage === "sqlite"
      && (!Object.hasOwn(entry, "state") || entry.state === "created")
      && !Object.hasOwn(entry, "transfer_from");
  }) && version.exports?.default?.type === "worker" &&
    (version.migrations === undefined || (record(version.migrations) && !Object.keys(version.migrations).length));
}

async function snapshot(cf, accountId, origin, send, reference, report, afterWrite) {
  const script = "scripts/" + WORKER;
  const [{ result: metadata }, { result: deployments }, { result: subdomain }, { result: routes }] =
    await Promise.all([
      cf("workers/" + WORKER, "WORKER"), cf(script + "/deployments", "DEPLOYMENTS"),
      cf(script + "/subdomain", "SUBDOMAIN"), cf(script + "/routes?show_zonename=true", "ROUTES"),
    ]);
  const { updated_on, ...worker } = metadata;
  const deployment = deployments.deployments?.[0];
  const active = deployment?.versions?.[0];
  check(worker.name === WORKER && matches(worker.id, ID) && worker.subdomain?.url === origin,
    "WORKER_ID");
  check(matches(deployment?.id, UUID) && deployment.strategy === "percentage"
    && deployment.versions.length === 1 && active?.percentage === 100
    && matches(active.version_id, UUID) && active.version_id.startsWith(reference.base), "BASE");
  check(subdomain.enabled === true && subdomain.previews_enabled === false
    && worker.subdomain.enabled === true && worker.subdomain.previews_enabled === false
    && empty(worker.references?.domains) && empty(routes), "PUBLIC_ROUTE");
  const path = "workers/" + worker.id + "/versions";
  const inventory = await allVersions(cf, path);
  const latest = inventory.versions.reduce((a,b) => a.number > b.number ? a : b);
  check(matches(latest.id, UUID) && (afterWrite || latest.id === active.version_id), "LATEST");
  check(inventory.versions.every(noAliasConflict), "INVENTORY_ALIAS");
  const { result: version, etagSha256 } =
    await cf(path + "/" + latest.id + "?include=modules,sourcemaps", "VERSION");
  check(version.id === latest.id && version.number === latest.number, "VERSION_ID");
  if (afterWrite) {
    report({ operationId: reference.operationId, status: "observed_after_attempt",
      activeId: active.version_id, deploymentId: deployment.id, observedId: latest.id, etagSha256 });
  }
  const exportsMatch = stageExports(version);
  const cssPath = "/assets/update-control.css";
  const css = await guardedFetch(send, origin + cssPath, { headers: { "cache-control": "no-cache" } }, "CSS_GET");
  // Never substitute a digest of the served CSS for a missing manifest.
  const cssMatches = hash(css) === reference.css;
  const manifestSha256 = version.assets?.asset_manifest_sha256;
  const manifestAvailable = matches(manifestSha256, HASH);
  if (!cssMatches || !manifestAvailable || !exportsMatch) {
    report({ operationId: reference.operationId, status: "evidence_incomplete", afterWrite,
      deploymentId: deployment.id, activeId: active.version_id, observedId: latest.id,
      cssMatches, manifestAvailable, exportsMatch });
  }
  check(cssMatches, "ACTIVE_CSS");
  check(manifestAvailable, "MANIFEST_UNAVAILABLE");
  check(exportsMatch, "EXPORTS");
  return { accountId, worker, updated_on, deployment, version, etagSha256, subdomain, routes, inventory,
    environment: "production", asset: { versionId: active.version_id, path: cssPath, css, manifestSha256 } };
}

// The CLI supplies only the built-in pins, wall clock and native fetch.
// Tests use this same sequence with an isolated HTTP model and synthetic data.
export async function bootstrapOnce(env, event, build, report, { send, now, reference }) {
  let attempted = false;
  try {
    operator(env, event);
    checkReference(build, env.GITHUB_SHA, reference);
    const account = env.CLOUDFLARE_ACCOUNT_ID;
    const origin = env.MCP_UPDATE_CONTROL_PUBLIC_URL?.replace(/\/$/, "");
    check(matches(account, ID) && hash(account) === reference.accountHash
      && matches(origin, /^https:\/\/mcp-v3-update-control\.[a-z0-9-]+\.workers\.dev$/)
      && matches(env.UPDATE_CONTROL_CF_API_TOKEN, /^\S+$/), "ENVIRONMENT");
    const cf = cfClient(account, env.UPDATE_CONTROL_CF_API_TOKEN, send, report);
    const read = (afterWrite = false) => snapshot(cf, account, origin, send, reference, report, afterWrite);
    const gate = await publicRun(env, send, reference, now());
    const state = await read();
    const intent = { accountId: account, workerId: state.worker.id, deploymentId: state.deployment.id,
      versionId: state.deployment.versions[0].version_id, operationId: reference.operationId,
      sha: env.GITHUB_SHA, ciRunId: gate.ci.id, jsSha256: reference.js, cssSha256: reference.css,
      manifestSha256: state.asset.manifestSha256 };
    const request = prepare(intent, build);
    const baseline = inspect(intent, { ...state, ...gate }, null);
    const receipt = {
      operationId: intent.operationId, runId: Number(env.GITHUB_RUN_ID), attempt: 1,
      sha: intent.sha, ciRunId: intent.ciRunId, referenceSha: reference.source,
      referenceCi: reference.sourceCi, referenceArtifact: reference.artifact, archiveSha256: reference.archive,
      deploymentId: intent.deploymentId, rollbackVersionId: intent.versionId, jsSha256: reference.js,
      cssSha256: reference.css, manifestSha256: intent.manifestSha256, baseETagSha256: state.etagSha256,
    };
    report({ ...receipt, status: "preflight" });

    const current = await publicRun(env, send, reference, now());
    const before = await read();
    inspect(intent, { ...before, ...current }, null);
    check(equal(state, before) && now() < current.deadline, "STALE");
    report({ operationId: intent.operationId, status: "attempting_once" });
    attempted = true;
    let reply;
    try {
      reply = await cf("workers/" + intent.workerId + "/versions/latest", "PATCH", request);
    } catch { /* Read back once even if the response was lost. Never repeat the PATCH. */ }
    if (matches(reply?.result?.id, UUID)) {
      report({ operationId: intent.operationId, status: "reply", candidateId: reply.result.id });
    }
    const after = await read(true);
    const final = await publicRun(env, send, reference, now());
    const result = inspect(intent, { ...after, ...final }, baseline);
    check(reply?.result?.id === result.id && now() < final.deadline, "UNATTRIBUTED");
    report({ ...receipt, status: "staged_no_traffic", candidateId: result.id,
      activePercentage: 100, candidatePercentage: 0, previews: false });
  } catch (error) {
    if (attempted) throw new Denial("UC_CANDIDATE_RECONCILE_ORIGINAL_NO_RETRY");
    if (error instanceof Denial && /^UC_CANDIDATE_[A-Z_]+$/.test(error.message)) throw error;
    throw new Denial("UC_CANDIDATE_UNVERIFIED");
  }
}

// A separate, single-use observation. The stage keeps its consumed history.
const DIAGNOSTIC = "diagnose-versions";
const DIAGNOSTIC_WINDOW = {
  ...APPROVAL, operationId: "b9b3f282-78c7-4051-8da9-bedfe1a6246c", authorized: Date.parse("2026-12-25T17:48:18.174Z"),
  diagnosticRuns: [...APPROVAL.priorRuns, [51822579672, "7d6527eea085b3a5be649037dbec5fbc07499ae9"]],
};

const RELEASE = "qualify-module-assets";
const RELEASE_WINDOW = {
  ...DIAGNOSTIC_WINDOW, operationId: "fc3a8a5a-d084-4e1f-878d-2b146b70fd54",
  authorized: Date.parse("2026-12-25T18:51:05.458Z"),
  rollback: "66f27a00-7a78-4745-8f70-5e774eddcfa0",
  diagnosticRuns: [...DIAGNOSTIC_WINDOW.diagnosticRuns, [51828312617, "ddeae48aaca67b4ba4c5a8d7f90dc7c9926ae1c5"]],
};
const ASSET_PATH = "/assets/update-control.css";
const TREE_SHA = "586d9a1f40fe1170ec82557aebbe759d09ff3eac2f2c37bb750e6750a67e6b28";
const CSS_KEY = "751abdabee9939e4838b4586afd0ceca";

// Only the unprivileged pack step loads the lockfile-pinned hash implementation.
// The protected reader rechecks all bytes against independent reviewed pins.
export function releaseManifest(build) {
  return pinnedManifest(build, APPROVAL, TREE_SHA, CSS_KEY);
}

function pinnedManifest(build, reference, treeSha256, assetKey) {
  checkReference(build, build.sha, reference);
  check(matches(build.sha, /^[a-f0-9]{40}$/), "RELEASE_SHA");
  const tree = [{ bytes: build.css.length, mime: "text/css", path: ASSET_PATH, sha256: hash(build.css) }];
  check(hash(JSON.stringify(tree)) === treeSha256, "ASSET_TREE");
  return { tree, treeSha256, manifest: { [ASSET_PATH]: { hash: assetKey, size: build.css.length } } };
}

// Diagnostic labels only. These names came from retired authentication and
// connection paths. Recognizing them never makes a binding eligible to inherit.
const retiredSecrets = new Set(["MICROSOFT_CLIENT_SECRET", "ORACLE_ACCESS_CLIENT_SECRET",
  "UPDATE_CONTROL_OAUTH_REPROVISION_HMAC_KEY", "UPDATE_CONTROL_ORCHESTRATOR_TOKEN", "MCP_OWNER_TOKEN"]);

// This pair was retired by the identity migration. Account and version
// approval applies only to a projection for the reviewed module digest.
const preservePair = ["UPDATE_CONTROL_OAUTH_REPROVISION_HMAC_KEY", "MCP_OWNER_TOKEN"];
const preservedSource = {
  deployment: "0348e4fc-7fdb-485e-a890-497615741a16",
  candidate: "0770a9a18e97e0316e5fd21d2931af5c4fc4b5d9605f0fec13f24eca17203564",
};

// Private read by the repository owner. Never pass this window to a publisher.
// Preserve the original queue cutoff, seven terminal failures and one skipped run.
const SKIPPED_MODEL_RUN = { id: 52040300637, number: 411, elapsedMs: 2000 };
const ORIGIN_READ = "inspect-worker-model";
const ORIGIN_WINDOW = {
  observationOnly: true, operationId: "94242d90-09cd-4364-b74f-539a1490eabc",
  start: APPROVAL.start, authorized: Date.parse("2026-12-27T01:49:11Z"),
  end: Date.parse("2026-12-27T22:30:00Z"),
  accountHash: APPROVAL.accountHash, base: RELEASE_WINDOW.rollback,
  rollback: RELEASE_WINDOW.rollback, deployment: preservedSource.deployment,
  origin: "https://mcp-v3-update-control.mcp-v3-update-control.workers.dev",
  previousJs: "8410c9222e43191a1f65b27cd34256b82925d8f3914c6f67ce32d8c90fa1d3e6",
  source: "a8ab3bdef3c60cdd5a0bda3f81186ebb6f3f13df", sourceCi: 52039064751,
  js: preservedSource.candidate,
  css: "4575ed91a3ad310dcb0546b612446e02632f0ca9168d9551fc534697f4b5917c",
  tree: "292e272dbf328cc3bec85c2de9d0f7832065dd87ce8552c08e4a4e18ba12019c",
  assetKey: "d57e06716adaef100d20314e74d01b01",
  diagnosticRuns: [...RELEASE_WINDOW.diagnosticRuns,
    [51835815448, "1557503b19ca5e684f9bd4930100895ae5693d04"],
    [52037028664, "66be1ccea254a2b63b0860ead7307bb2c26056ee"]],
};

// Return only fixed labels. Never echo an unexpected binding name, type or value.
function descriptorIssues(bindings, preserve = false) {
  if (!Array.isArray(bindings)) return ["missing_list"];
  const issues = new Set(), seen = new Map();
  const secrets = new Set([...REQUIRED, ...PAIRS.flat(), ...(preserve ? preservePair : [])]);
  const plain = ["MCP_UPDATE_CONTROL_PUBLIC_URL", "UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL",
    "UPDATE_CONTROL_ORACLE_WORKFLOW_DISPATCH_ENABLED", "UPDATE_CONTROL_ORACLE_PLAN_ENABLED"];
  for (const b of bindings) {
    if (!record(b) || typeof b.name !== "string") { issues.add("invalid_entry"); continue; }
    if (seen.has(b.name)) issues.add("duplicate_name");
    seen.set(b.name, b);
    if (secrets.has(b.name)) {
      if (b.type !== "secret_text") issues.add("secret_type");
      if (Object.keys(b).some(k => !["name", "type"].includes(k))) issues.add("secret_extra_field");
    } else if (Object.hasOwn(DURABLE, b.name)) {
      if (b.type !== "durable_object_namespace") issues.add("namespace_type");
      if (b.class_name !== DURABLE[b.name]) issues.add("class_mismatch");
      if (!matches(b.namespace_id, ID)) issues.add("namespace_format");
      if (b.script_name || b.environment || b.namespace) issues.add("external_namespace");
      if (Object.keys(b).some(k => !["name", "type", "class_name", "namespace_id"].includes(k)))
        issues.add("namespace_extra_field");
    } else if (plain.includes(b.name)) {
      if (b.type !== "plain_text" || typeof b.text !== "string" || !b.text) issues.add("variable_shape");
      if (Object.keys(b).some(k => !["name", "type", "text"].includes(k))) issues.add("variable_extra_field");
      if (b.name === plain[3] && b.text !== "0") issues.add("plan_enabled");
      if (b.name === plain[2] && b.text !== "0") issues.add("dispatch_flag");
    } else {
      if (b.type === "secret_text" && retiredSecrets.has(b.name)) issues.add("retired_secret");
      issues.add(b.type === "secret_text" ? "unknown_secret" :
        b.type === "plain_text" ? "unknown_variable" :
        b.type === "durable_object_namespace" ? "unknown_namespace" : "unapproved_type");
    }
  }
  if (!REQUIRED.every(k => seen.has(k))) issues.add("missing_secret");
  if (preserve && !preservePair.every(k => seen.has(k))) issues.add("missing_preserved_pair");
  if (!PAIRS.every(([a, b]) => seen.has(a) === seen.has(b))) issues.add("unpaired_secret");
  if (!plain.slice(0, 2).every(k => seen.has(k))) issues.add("missing_variable");
  const namespaces = Object.keys(DURABLE).map(k => seen.get(k)?.namespace_id);
  if (!namespaces.every(Boolean)) issues.add("missing_namespace");
  else if (new Set(namespaces).size !== namespaces.length) issues.add("shared_namespace");
  return [...issues].sort();
}

// No object data or storage calls. Retain metadata only for the two classes of this Worker.
async function readNamespaces(cf) {
  const ids = new Set(), local = [];
  let total;
  for (let page = 1; page <= 100; page++) {
    const doc = await cf("namespaces", "durable_objects/namespaces?page=" + page + "&per_page=100", page);
    check(doc?.accepted && completePage(doc, page), "NAMESPACE_PAGE");
    total ??= doc.result_info.total_count;
    check(total === doc.result_info.total_count, "NAMESPACE_TOTAL");
    for (const row of doc.result) {
      check(record(row) && matches(row.id, ID), "NAMESPACE_ID");
      check(!ids.has(row.id), "NAMESPACE_DUPLICATE");
      check(typeof row.script === "string" && row.script.length > 0, "NAMESPACE_SCRIPT");
      ids.add(row.id);
      if (row.script === WORKER) local.push({ id: row.id, class: row.class, sqlite: row.use_sqlite });
    }
    if (ids.size === total) return { total, local: local.sort((a, b) => a.id.localeCompare(b.id)) };
  }
  throw new Denial("UC_CANDIDATE_NAMESPACE_LIMIT");
}

// Use fixed categories only. Even documented version settings outside our
// reviewed projection require review, regardless of their value.
const unsupportedVersionFields = new Map([
  ["cache_options", "cache"], ["limits", "compute_limits"], ["containers", "containers"],
  ["package_dependencies", "dependencies"], ["placement", "placement"], ["usage_model", "usage_model"],
]);

// Both projections require the original local SQLite classes, v2 migrations and
// the reviewed routing shape. Missing data is not a positive observation.
function legacySettings(v, namespaces) {
  const bindings = v?.bindings;
  const local = namespaces?.local;
  const namespaceMatch = verifies(() => Number.isSafeInteger(namespaces?.total) && namespaces.total >= 2
    && Array.isArray(local) && local.length === 2
    && local.every(row => record(row) && Object.keys(row).every(k => ["id", "class", "sqlite"].includes(k)))
    && Object.entries(DURABLE).every(([name, cls]) => local.some(row =>
      row.class === cls && matches(row.id, ID) && row.id === bindings.find(b => b.name === name)?.namespace_id)));
  const lifecycle = v?.exports_reconciliation;
  const config = v?.assets?.config;
  const knownRouting = record(config) && Object.keys(config).every(k =>
    ["base_path", "html_handling", "not_found_handling", "run_worker_first"].includes(k))
    && (config.base_path === undefined || config.base_path === "/")
    && (config.html_handling === undefined || config.html_handling === "auto-trailing-slash")
    && (config.not_found_handling === undefined || config.not_found_handling === "none")
    && (config.run_worker_first === undefined || config.run_worker_first === false);
  const knownFields = new Set(["id", "number", "created_on", "author_id", "author_email", "source",
    "startup_time_ms", "annotations", "assets", "bindings", "env", "compatibility_date",
    "compatibility_flags", "exports", "exports_reconciliation", "main_module", "migration_tag",
    "migrations", "modules", "urls", "aliases"]);
  const extra = record(v) ? Object.keys(v).filter(k => !knownFields.has(k)) : null;
  return {
    namespaceMatch,
    sqlite: namespaceMatch && local.every(row => row.sqlite === true),
    legacyMode: noMigrations(v) && !Object.hasOwn(v, "exports"),
    reconciliation: record(v) && (lifecycle === undefined || (record(lifecycle) &&
      Object.values(lifecycle).every(empty))),
    routingShape: knownRouting,
    extra,
  };
}

function inspectStage(intent, state, previous) {
  const observed = inspect(intent, state, previous);
  const { version, inventory, namespaces } = state;
  check(empty(version.aliases) && inventory.versions.every(row => empty(row.aliases)), "ALIAS_COVERAGE");
  check(Object.keys(version.modules[0]).every(k => ["name", "content_type", "content_base64"].includes(k)),
    "MODULE_LAYOUT");
  const settings = legacySettings(version, namespaces);
  check(settings.sqlite && settings.legacyMode && settings.reconciliation, "DURABLE_OBJECT");
  check(settings.extra?.length === 0 && settings.routingShape &&
    Object.keys(version.assets).every(k => k === "config" || k === "asset_manifest_sha256"), "SETTINGS");
  return observed;
}

// Only classify the pinned version on the GET path. A provider default or
// an account setting cannot establish the actual model of this Worker.
function observedUsageModel(version, flags) {
  if (!flags.detailEnvelope || !flags.versionIdentity || !flags.latestActive) return "unverified";
  if (!Object.hasOwn(version, "usage_model")) return "missing";
  const value = version.usage_model;
  return ["standard", "bundled", "unbound"].includes(value) ? value : "invalid";
}

function releaseChecks(state, flags, reference) {
  const { version: v, inventory, deployment, namespaces } = state;
  const bindings = v?.bindings;
  // This exception is confined to the non-executable release projection.
  // Never add these names to REQUIRED, PAIRS or the code-only publisher.
  const pinnedSource = reference.rollback === RELEASE_WINDOW.rollback;
  const preserve = pinnedSource && v?.id === RELEASE_WINDOW.rollback
    && state.environment === "production" && hash(state.accountId) === APPROVAL.accountHash
    && deployment?.id === preservedSource.deployment && reference.js === preservedSource.candidate
    && flags.target && flags.base && flags.originMatches && flags.boundOrigin && flags.inventory
    && flags.latestActive && flags.versionIdentity && flags.detailEnvelope && flags.envMirror
    && flags.moduleBytes && flags.moduleLayout && flags.secretDescriptors
    && !preservePair.some(name => Buffer.from(v.modules[0].content_base64, "base64").includes(name));
  const issues = descriptorIssues(bindings, preserve);
  if (pinnedSource && !preserve) issues.push("unverified_preservation_scope");
  const local = namespaces?.local;
  const expected = deployment?.versions?.[0]?.version_id;
  const { extra: unreviewed, namespaceMatch, sqlite, legacyMode, reconciliation, routingShape } = legacySettings(v, namespaces);
  const usageModel = reference.observationOnly ? observedUsageModel(v, flags) : undefined;
  const extra = usageModel === "standard" ? unreviewed.filter(k => k !== "usage_model") : unreviewed;
  const extraFields = extra?.length ?? null;
  const unsupportedSettings = extra && [...new Set(extra.map(k => unsupportedVersionFields.get(k) ?? "other"))].sort();
  // Code-only gates remain visible as observations, not claims about the new asset tree.
  const { css, manifest, aliasesExplicitlyEmpty, stageExports, exports, stageInspection, ...common } = flags;
  const checks = {
    ...common,
    ...(reference.observationOnly && {
      standardUsageModel: usageModel === "standard",
      originDeployment: deployment?.id === reference.deployment,
      originModule: flags.moduleBytes && flags.moduleLayout &&
        hash(Buffer.from(v.modules[0].content_base64, "base64")) === reference.previousJs,
      originCss: css,
    }),
    activeCssReadable: state.asset.css?.length > 0,
    exactRollback: flags.base && expected === reference.rollback && v?.id === reference.rollback,
    rollbackRank: flags.inventory && flags.latestActive && inventory.versions
      .filter(row => row.number > v?.number).length < 100,
    namespaceCoverage: Boolean(namespaces),
    namespaceMatch,
    sqlite,
    descriptors: !issues.length,
    descriptorPolicy: !issues.length && (preserve || flags.descriptors),
    legacyMode,
    reconciliation,
    aliasConflictFree: record(v) && (!Object.hasOwn(v, "aliases") || aliasesExplicitlyEmpty),
    routingShape,
    knownVersionFields: extraFields === 0,
  };
  const projection = checks.descriptorPolicy && checks.exactRollback
    && (!pinnedSource || Object.values(checks).every(ok => ok === true))
    ? projectBindings(bindings, reference.rollback) : null;
  return { checks, issues, extraFields, unsupportedSettings, usageModel, namespaceCount: local?.length ?? null,
    inheritedCount: projection?.length, retiredPairProjected: Boolean(preserve && projection),
    sqliteReported: Boolean(local?.length) && local.every(row => typeof row.sqlite === "boolean"),
    exportsPresent: record(v) && Object.hasOwn(v, "exports"),
    reconciliationPresent: record(v) && Object.hasOwn(v, "exports_reconciliation"),
    activeCssBytes: state.asset.css?.length ?? null,
    legacyObservations: { css, manifest, aliasesExplicitlyEmpty, stageExports, exports, stageInspection } };
}

// Offline comparison of projected metadata only. No provider, callback, clock,
// operation or receipt. SHA fields are measurements in a laboratory transcript.
// None is a substitute for independent collection inside an exclusive window.
// Apply the same minimum identity checks to observations and proposed
// reservations. Equality between two placeholders is not evidence of continuity.
const inheritedWorker = (account, id) => matches(id, ID) && id !== "0".repeat(32) && id !== account;
const inheritedSource = sha => matches(sha, /^[a-f0-9]{40}$/) && sha !== "0".repeat(40);

function inheritedSnapshot(state, build, previous) {
  const { worker, deployment, version: v, inventory, asset, subdomain, ci, routes, namespaces } = state;
  const { rollback, origin, previousJs, js, css, deployment: deploymentId } = ORIGIN_WINDOW;
  check(equal(state, { worker, deployment, version: v, inventory, asset, subdomain, ci, routes, namespaces,
    accountId: state.accountId, environment: "production", mainSha: build.sha })
    && matches(state.accountId, ID) && hash(state.accountId) === APPROVAL.accountHash
    && inheritedWorker(state.accountId, worker.id) && ci.id === build.ciRunId, "TRIAL_TARGET");
  checkMainCi(ci, build.sha);
  check(equal(deployment, { id: deploymentId, strategy: "percentage",
    versions: [{ version_id: rollback, percentage: 100 }] }), "TRIAL_ACTIVE");
  const publicOnly = { enabled: true, previews_enabled: false };
  check(equal(subdomain, publicOnly) && equal(worker, { name: WORKER, id: worker.id,
    subdomain: { ...publicOnly, url: origin }, references: { domains: [] },
    observability: { logs: { enabled: true, invocation_logs: true } } })
    && empty(routes) && empty(v.urls) && noAliasConflict(v), "TRIAL_ROUTES");
  check(v.compatibility_date === "2026-08-17"
    && (v.compatibility_flags === undefined || empty(v.compatibility_flags))
    && v.usage_model === "standard" && v.main_module === "worker.js"
    && equal(v.modules, [{ name: "worker.js", content_type: MODULE, sha256: previous ? js : previousJs }]),
    "TRIAL_MODULE");
  check(equal(asset, { versionId: rollback, path: ASSET_PATH, cssSha256: css, bytes: 20095 })
    && equal(v.assets, { config: v.assets.config }), "TRIAL_CSS");

  // The dedicated origin and both modules are pinned. The two retired names
  // are mandatory here and cannot carry values. Keep the generic policy intact.
  check(!descriptorIssues(v.bindings, true).length && v.bindings.length === 13, "TRIAL_BINDINGS");
  const url = v.bindings.find(b => b.name === "MCP_UPDATE_CONTROL_PUBLIC_URL").text;
  check((url === origin || url === origin + "/")
    && equal(v.env, Object.fromEntries(v.bindings.map(({ name, ...b }) => [name, b]))), "TRIAL_ENV");
  const settings = legacySettings(v, namespaces);
  check(equal(namespaces, { total: namespaces.total, local: namespaces.local })
    && settings.sqlite && namespaces.local.every(n => n.id !== "0".repeat(32))
    && settings.legacyMode && settings.reconciliation && settings.routingShape
    && !Object.hasOwn(v, "exports_reconciliation") && equal(settings.extra, ["usage_model"]), "TRIAL_SETTINGS");

  // Both origin observations counted 81 uploads. The transcript may only
  // add one, with every prior identity, number and routing observation intact.
  const rows = inventory.versions;
  check(Array.isArray(rows) && rows.length === (previous ? 82 : 81)
    && equal(inventory, { versions: rows, total: rows.length })
    && rows.every(row => matches(row.id, UUID) && row.id !== "00000000-0000-0000-0000-000000000000"
      && row.id !== deploymentId && Number.isSafeInteger(row.number) && row.number > 0
      && Object.keys(row).every(k => ["id", "number", "annotations", "urls", "aliases"].includes(k))
      && noAliasConflict(row))
    && new Set(rows.map(r => r.id)).size === rows.length
    && new Set(rows.map(r => r.number)).size === rows.length, "TRIAL_INVENTORY");
  const sorted = [...rows].sort((a, b) => b.number - a.number);
  const { id, number, created_on, author_id, author_email, startup_time_ms, source, modules, ...stable } = v;
  check(sorted[0].id === id && sorted[0].number === number, "TRIAL_LATEST");
  const fixed = { worker, deployment, subdomain, ci, namespaces, stable };
  if (!previous) {
    check(id === rollback, "TRIAL_ORIGIN");
  } else {
    check(id !== rollback && number === previous.number + 1 && equal(sorted.slice(1), previous.sorted)
      && equal(fixed, previous.fixed), "TRIAL_SUCCESSOR");
  }
  return { sorted, fixed, number };
}

const INHERITED_BODY = "2568f996822ac134bc7565740b154ac87721cecbeefa79d137041fd6021c997f";

function inheritedInput(before, build, change) {
  check(inheritedSource(build.sha)
    && Number.isSafeInteger(build.ciRunId) && build.ciRunId > 0
    && equal(build, { sha: build.sha, ciRunId: build.ciRunId, jsSha256: ORIGIN_WINDOW.js,
      cssSha256: ORIGIN_WINDOW.css, configSha256: CONFIG_SHA }), "TRIAL_BUILD");
  const original = inheritedSnapshot(before, build, null);
  // Digest covers the entire canonical one-module JSON body, including its
  // exact base64 contents. There are no asset, alias or binding directives.
  check(equal(change, { method: "PATCH", contentType: "application/merge-patch+json",
    path: "/accounts/" + before.accountId + "/workers/workers/" + before.worker.id + "/versions/latest?deploy=false",
    bodySha256: INHERITED_BODY }), "TRIAL_CHANGE");
  return original;
}

export function assessInheritedTrial(transcript) {
  const comparison = verifies(() => {
    const { before, after, build, change } = transcript;
    check(equal(transcript, { before, after, build, change }), "TRIAL_INPUT");
    const original = inheritedInput(before, build, change);
    inheritedSnapshot(after, build, original);
    return true;
  });
  return { mode: "offline", authorizes: false, attempted: false,
    providerManifest: "unknown", aliasInventory: "unknown",
    reservation: "required", exclusivePublisher: "required",
    comparison: comparison ? "consistent" : "blocked" };
}

// An OFF schema check only. No installed reader accepts this binding or
// purpose. A lease reference does not prove control over other publishers.
const PLAN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REVIEW_SLOT = "68a4c956-49c6-42f7-97e2-3cdfa40956ed";
const REVIEW_BLUEPRINT = "2fd71dba7e071269375e59a88d8015c8009ab9a9bf60431d352354b201e97872";
const positiveId = n => Number.isSafeInteger(n) && n > 0;

// Only after inheritedInput has validated the descriptors, mirror and routing.
// A secret contributes its label and type only. Neither raw descriptors nor
// individual variable hashes leave this comparison.
function inheritedSettings({ version: v, namespaces }) {
  const byName = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;
  const bindings = v.bindings.map(b => {
    if (b.type === "secret_text") return [b.name, b.type];
    if (b.type === "plain_text") return [b.name, b.type, hash(JSON.stringify(b.text))];
    check(b.type === "durable_object_namespace", "TRIAL_DESCRIPTOR");
    return [b.name, b.type, b.class_name, b.namespace_id];
  }).sort(byName);
  const routing = Object.entries(v.assets.config).sort(byName);
  return hash(JSON.stringify(["uc-origin-v2", bindings, routing, v.compatibility_date,
    v.compatibility_flags ?? null, v.migration_tag, Object.hasOwn(v, "migrations"), namespaces.total]));
}

const reviewIds = d => [d.decisionId, d.operationId, d.publisherLeaseId, d.ownerId.slice(4), REVIEW_SLOT];

export function matchesInheritedDecision(binding, decision, ledgerPath, now) {
  return verifies(() => {
    const { ownerId, decisionId, operationId, publisherLeaseId, account, workerId, sourceSha,
      issuedAt, expiresAt, ciRunId, runId, bundleRunId, artifactId, archiveSha256,
      inventorySha256, namespaceSha256, settingsSha256 } = decision;
    const ids = [decisionId, operationId, publisherLeaseId];
    const jobs = [ciRunId, bundleRunId, runId];
    const bytes = JSON.stringify(decision);
    return typeof ownerId === "string" && ownerId.startsWith("usr_") && matches(ownerId.slice(4), PLAN_ID)
      && ids.every(id => matches(id, PLAN_ID))
      && new Set([...reviewIds(decision), ORIGIN_WINDOW.rollback, ORIGIN_WINDOW.deployment]).size === 7
      && matches(account, ID) && hash(account) === APPROVAL.accountHash
      && inheritedWorker(account, workerId) && inheritedSource(sourceSha)
      && typeof ledgerPath === "string" && posix.isAbsolute(ledgerPath) && !ledgerPath.includes("\0")
      && !ledgerPath.endsWith("/") && posix.normalize(ledgerPath) === ledgerPath
      && positiveId(issuedAt) && positiveId(expiresAt) && positiveId(now)
      && new Date(expiresAt).getTime() === expiresAt
      && issuedAt <= now && now < expiresAt && expiresAt - issuedAt <= 1_800_000
      // #414 and all earlier runs are ineligible. Freshness is not authentication.
      && jobs.every(n => positiveId(n) && n > 52045214185) && new Set(jobs).size === 3
      && positiveId(artifactId)
      && [archiveSha256, inventorySha256, namespaceSha256, settingsSha256]
        .every(h => matches(h, HASH) && h !== "0".repeat(64))
      && Buffer.byteLength(bytes) <= 4096
      && equal(binding, { kind: "uc-worker-inherited-review-v2", decisionId, ownerId, decisionSha256: hash(bytes) })
      && equal(decision, { ownerId, decisionId, operationId, publisherLeaseId, ledgerPath,
        purpose: "uc-worker-private-inherited-module", repositoryId: "repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767",
        account, worker: WORKER, workerId, baseVersionId: ORIGIN_WINDOW.rollback,
        deploymentId: ORIGIN_WINDOW.deployment, issuedAt, expiresAt, workflowId: 374299629, runId, attempt: 1,
        sourceSha, ciRunId, bundleRunId, artifactId, archiveSha256, moduleSha256: ORIGIN_WINDOW.js,
        cssSha256: ORIGIN_WINDOW.css, configSha256: CONFIG_SHA, bodySha256: INHERITED_BODY, deploy: false,
        inventorySha256, namespaceSha256, settingsSha256, providerManifest: "unknown", aliasInventory: "unknown" });
  });
}

// Compare independent laboratory projections before any hypothetical write.
// Never accept a comparison, receipt digest or GitHub run as a grant.
export function matchesInheritedReview(input) {
  return verifies(() => {
    const { before, change, build, scope, run, artifact, binding, decision: d, now } = input;
    check(equal(input, { before, change, build, scope, run, artifact, binding, decision: d, now })
      && matchesInheritedDecision(binding, d, scope.ledgerPath, now)
      && equal(scope, { ownerId: d.ownerId, ledgerPath: d.ledgerPath, operationId: d.operationId,
        decisionId: d.decisionId, publisherLeaseId: d.publisherLeaseId }), "TRIAL_SCOPE");
    const { sorted } = inheritedInput(before, build, change);
    const inventory = sorted.map(v => [v.number, v.id]);
    const namespaces = before.namespaces.local.map(n => [n.class, n.id]).sort();
    const privateIds = new Set(reviewIds(d));
    check(before.accountId === d.account && before.worker.id === d.workerId
      && sorted.every(v => !privateIds.has(v.id))
      && d.inventorySha256 === hash(JSON.stringify(inventory))
      && d.namespaceSha256 === hash(JSON.stringify(namespaces))
      && d.settingsSha256 === inheritedSettings(before)
      && build.sha === d.sourceSha && build.ciRunId === d.ciRunId, "TRIAL_ORIGIN");
    // GitHub resolves these times to seconds. Two events in one second
    // cannot prove that a package or dispatch preceded the next decision.
    check([artifact.completedAt, run.startedAt].every(t => positiveId(t) && t % 1000 === 0)
      && artifact.completedAt < run.startedAt && run.startedAt + 1000 <= d.issuedAt, "TRIAL_TIMELINE");
    check(equal(run, { id: d.runId, workflowId: d.workflowId, operation: "stage-inherited-module",
      event: "workflow_dispatch", actorId: 185357494, triggeringActorId: 185357494,
      repositoryId: 1379020190, branch: "main", protected: true, sha: d.sourceSha,
      status: "in_progress", startedAt: run.startedAt, attempt: 1 })
      && equal(artifact, { id: d.artifactId, runId: d.bundleRunId, attempt: 1, expired: false,
        event: "push", repositoryId: 1379020190, branch: "main", completedAt: artifact.completedAt,
        status: "completed", conclusion: "success", name: "update-control-code-" + d.sourceSha + "-" + d.bundleRunId,
        sha: d.sourceSha, archiveSha256: d.archiveSha256, workflow: "update-control-edge-planning.yml" }),
      "TRIAL_PROVENANCE");
    return true;
  });
}

export function assessInheritedReservation(input) {
  const matching = verifies(() => {
    const { receipt, ...review } = input;
    const { binding, decision: d, now } = review;
    check(matchesInheritedReview(review) && equal(input, { ...review, receipt }), "TRIAL_REVIEW");
    const { createdAt } = receipt;
    const stamp = Date.parse(createdAt);
    return new Date(stamp).toISOString() === createdAt && d.issuedAt <= stamp && stamp <= now
      && equal(receipt, { runId: d.operationId, sourceCommitSha: d.sourceSha,
        blueprintId: "uc-worker-reservation", blueprintVersion: 1, blueprintSha256: REVIEW_BLUEPRINT,
        targetRelease: "uc-" + binding.decisionSha256, status: "planned", createdAt, updatedAt: createdAt,
        lastSeq: 1, steps: [], gates: [] });
  });
  return { mode: "offline", authorizes: false, attempted: false, providerManifest: "unknown",
    aliasInventory: "unknown", exclusivePublisher: "unverified", reservation: matching ? "matching" : "blocked" };
}

// Build a non-executable binding projection. Never serialize env, text or secret material.
export function inheritedBindings(version, rollback) {
  check(matches(rollback, UUID) && version?.id === rollback &&
    !descriptorIssues(version.bindings).length, "INHERIT");
  return projectBindings(version.bindings, rollback);
}

function projectBindings(bindings, rollback) {
  check(matches(rollback, UUID), "INHERIT");
  return bindings.map(b => b.name).sort().map(name =>
    ({ name, type: "inherit", version_id: rollback }));
}

function errorShape(doc) {
  if (!Object.hasOwn(doc, "errors")) return "missing";
  const errors = doc.errors;
  if (errors === null) return "null";
  if (Array.isArray(errors)) return errors.length ? "nonempty" : "empty";
  if (record(errors)) return Object.keys(errors).length ? "object" : "empty_object";
  return typeof errors;
}

// No provider URL, method, headers or arbitrary strings from a response are
// forwarded. Only the fixed labels and bounded structural data below leave this job.
function qualificationReader(env, send, now, report, context) {
  const github = "https://api.github.com/repos/" + REPO + "/";
  const cloudflare = "https://api.cloudflare.com/client/v4/accounts/" + env.CLOUDFLARE_ACCOUNT_ID + "/workers/";
  return async (service, endpoint, path, page) => {
    const start = now();
    const row = { round: context.round, service, endpoint, page,
      http: null, bytes: 0, format: "not_checked", codes: [], accepted: false };
    if (context.stop || start >= context.deadline) {
      context.stop = true;
      report(row);
      return;
    }
    const signal = AbortSignal.timeout(Math.min(15000, context.deadline - start));
    const cf = service === "cloudflare";
    const css = service === "asset";
    const url = css ? context.origin + "/assets/update-control.css" : (cf ? cloudflare : github) + path;
    const headers = cf ? { authorization: "Bearer " + env.UPDATE_CONTROL_CF_API_TOKEN }
      : css ? { "cache-control": "no-cache" } : {};
    try {
      row.format = "transport";
      const response = await send(url, { method: "GET", redirect: "error", signal, headers });
      row.http = response.status;
      const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      row.mime = ["application/json", "text/css", "text/html", "text/plain"].includes(mime) ? mime : "other";
      const number = value => Number.isSafeInteger(value) && value >= 0 && value <= 9999999999;
      for (const key of ["x-ratelimit-remaining", "x-ratelimit-reset", "retry-after"]) {
        const raw = response.headers.get(key);
        if (raw && /^\d{1,10}$/.test(raw)) row[key] = Number(raw);
      }
      if (row.http === 429 || row["x-ratelimit-remaining"] === 0 || response.headers.has("retry-after")
        || (row.http === 403 && service === "github")) context.stop = true;
      row.format = response.body ? "stream" : "no_body";
      const bytes = await responseBytes(response, "READ", length => {
        row.bytes = length;
        if (length > 16 * 1024 * 1024) row.format = "size_limit";
      });
      if (css) {
        row.format = "asset";
        row.accepted = row.http === 200 && row.mime === "text/css";
        return row.accepted ? bytes : undefined;
      }
      row.format = "invalid_json";
      const doc = JSON.parse(bytes);
      row.format = record(doc) ? "object" : "non_object";
      if (!record(doc)) return;
      const ok = row.http === 200 && row.mime === "application/json";
      if (!cf) {
        if (endpoint !== "source" && endpoint !== "head") {
          row.count = Array.isArray(doc.workflow_runs) ? doc.workflow_runs.length : null;
          row.total = number(doc.total_count) ? doc.total_count : null;
          row.complete = row.count !== null && row.count <= 100 && row.total === row.count
            && doc.workflow_runs.every(record);
        }
        row.accepted = ok && row.complete !== false;
        return row.accepted ? doc : undefined;
      }
      row.success = doc.success === true;
      row.errors = errorShape(doc);
      const errors = Array.isArray(doc.errors) ? doc.errors : [doc.errors];
      row.codes = errors.slice(0, 5).map(e => e?.code).filter(n => number(n) && n <= 99999999);
      row.result = Array.isArray(doc.result) ? "array" : record(doc.result) ? "object"
        : !Object.hasOwn(doc, "result") ? "missing" : doc.result === null ? "null" : "other";
      if (Array.isArray(doc.result)) row.length = doc.result.length;
      for (const key of ["page", "count", "total_count", "per_page", "total_pages"]) {
        if (number(doc.result_info?.[key])) row["info_" + key] = doc.result_info[key];
      }
      const etag = response.headers.get("etag");
      row.etagPresent = Boolean(etag);
      const list = endpoint === "versions" && /^workers\/[a-f0-9]{32}\/versions\?page=([1-9]\d*)&per_page=100$/.exec(path);
      const namespacePage = cf && endpoint === "namespaces" && doc.errors === null;
      row.accepted = Boolean(ok && (namespacePage
        ? nullableNamespacePage(doc, path, page) : acceptedResponse(doc, list, row.http))
        && (doc.messages === undefined || doc.messages === null || empty(doc.messages))
        && !Object.hasOwn(doc, "error"));
      // A detail with a nullable envelope is NOT proof. Classify its shape
      // locally so a missing manifest or incompatible export is still visible.
      if (!row.accepted && !(ok && endpoint === "version" && row.success && doc.errors === null)) return;
      return { result: doc.result, result_info: doc.result_info, accepted: row.accepted,
        etagSha256: etag ? hash(etag) : null };
    } catch {
      if (signal.aborted) row.format = "timeout";
    } finally {
      report({ ...row, durationMs: now() - start });
    }
  };
}

function verifies(test) {
  try { return Boolean(test()); } catch { return false; }
}

async function observeWorker(get, env, reference, gate, origin) {
  const cf = (key, path, page) => get("cloudflare", key, path, page);
  const script = "scripts/" + WORKER;
  const metadata = await cf("worker", "workers/" + WORKER);
  const deployments = await cf("deployments", script + "/deployments");
  const subdomain = (await cf("subdomain", script + "/subdomain"))?.result;
  const routePage = await cf("routes", script + "/routes?show_zonename=true");
  let namespaces, namespaceError;
  if (reference.rollback) {
    try { namespaces = await readNamespaces(cf); }
    catch (error) {
      namespaceError = error instanceof Denial && /^UC_CANDIDATE_NAMESPACE_[A-Z]+$/.test(error.message)
        ? error.message : "unverified";
    }
  }
  const routes = routePage?.result;
  const worker = metadata?.result;
  const target = worker?.name === WORKER && matches(worker?.id, ID);
  const originMatches = target && worker.subdomain?.url === origin;
  const deployment = deployments?.result?.deployments?.[0];
  const active = deployment?.versions?.[0];
  const base = Array.isArray(deployments?.result?.deployments) && matches(deployment?.id, UUID) && deployment.strategy === "percentage"
    && Array.isArray(deployment.versions) && deployment.versions.length === 1
    && active?.percentage === 100 && matches(active.version_id, UUID)
    && active.version_id.startsWith(reference.base)
    && (!reference.observationOnly || (active.version_id === reference.rollback
      && deployment.id === reference.deployment && originMatches));
  let inventory, detail, css, page = 0;
  const path = target ? "workers/" + worker.id + "/versions" : null;
  if (target) {
    try {
      inventory = await allVersions(async url => {
        const doc = await cf("versions", url, ++page);
        check(doc?.accepted && completePage(doc, page), "INCOMPLETE_INVENTORY");
        return doc;
      }, path);
    } catch { /* Never use an incomplete inventory as evidence. */ }
    if (base) detail = await cf("version", path + "/" + active.version_id + "?include=modules,sourcemaps");
    if (originMatches) css = await get("asset", "css");
  }
  const rows = inventory?.versions ?? [];
  const latest = rows.reduce((a, b) => !a || a.number < b.number ? b : a, null);
  const version = detail?.result;
  const manifestSha256 = version?.assets?.asset_manifest_sha256;
  const bindings = version?.bindings;
  const state = { namespaces, accountId: env.CLOUDFLARE_ACCOUNT_ID, environment: "production",
    worker, deployment, subdomain, routes, inventory, version, etagSha256: detail?.etagSha256,
    asset: { versionId: active?.version_id, path: "/assets/update-control.css", css, manifestSha256 } };
  const intent = { accountId: state.accountId, workerId: worker?.id, deploymentId: deployment?.id,
    versionId: active?.version_id, sha: env.GITHUB_SHA, ciRunId: gate.ci.id, manifestSha256,
    jsSha256: reference.js, cssSha256: reference.css };
  const flags = {
    target, originMatches, base,
    routeCoverage: empty(routes) && (routePage.result_info === undefined ||
      (routePage.result_info?.total_count === 0 && (routePage.result_info.count ?? 0) === 0
        && (routePage.result_info.page ?? 1) === 1 && [0, 1].includes(routePage.result_info.total_pages ?? 1))),
    subdomain: subdomain?.enabled === true && subdomain.previews_enabled === false,
    previewsOff: worker?.subdomain?.enabled === true && worker.subdomain.previews_enabled === false,
    noDomains: empty(worker?.references?.domains),
    logging: worker?.observability?.logs?.enabled === true && worker.observability.logs.invocation_logs === true,
    inventory: Boolean(inventory) && rows.every(row => matches(row.id, UUID)
      && Number.isSafeInteger(row.number) && row.number > 0)
      && new Set(rows.map(row => row.id)).size === rows.length
      && new Set(rows.map(row => row.number)).size === rows.length,
    latestActive: base && latest?.id === active.version_id,
    noAliasTags: Boolean(inventory) && rows.every(noAliasConflict),
    detailEnvelope: detail?.accepted === true,
    versionIdentity: base && version?.id === active.version_id && version.number === latest?.number,
    urlsEmpty: empty(version?.urls),
    // urls excludes mutable aliases. Never infer a complete alias inventory from it.
    aliasesExplicitlyEmpty: empty(version?.aliases),
    noVersionAlias: record(version) && (version.annotations === undefined ||
      (record(version.annotations) && !Object.hasOwn(version.annotations, "workers/alias"))),
    compatibility: version?.compatibility_date === "2026-08-17"
      && (version.compatibility_flags === undefined || empty(version.compatibility_flags)),
    migration: noMigrations(version),
    stageExports: verifies(() => stageExports(version)),
    exports: verifies(() => documentedExports(version) && Object.keys(version.exports).length === 3),
    descriptors: verifies(() => descriptors(bindings)),
    secretDescriptors: verifies(() => {
      const secrets = bindings.filter(b => b.type === "secret_text");
      const has = name => secrets.some(b => b.name === name);
      return REQUIRED.every(has) && PAIRS.every(([a, b]) => has(a) === has(b))
        && secrets.every(b => Object.keys(b).every(k => k === "name" || k === "type"));
    }),
    localClasses: verifies(() => Object.entries(DURABLE).every(([key, cls]) => bindings.some(b =>
      b.name === key && b.type === "durable_object_namespace" && b.class_name === cls
        && !b.script_name && !b.environment))),
    namespaceIds: verifies(() => Object.entries(DURABLE).every(([key, cls]) => bindings.some(b =>
      b.name === key && b.class_name === cls && matches(b.namespace_id, ID)))),
    envMirror: verifies(() => record(version.env) && Object.keys(version.env).length === bindings.length
      && bindings.every(({ name, ...descriptor }) => equal(version.env[name], descriptor))),
    boundOrigin: verifies(() => {
      const text = bindings.find(b => b.name === "MCP_UPDATE_CONTROL_PUBLIC_URL").text;
      return text === origin || text === origin + "/";
    }),
    mainModule: version?.main_module === "worker.js",
    moduleLayout: verifies(() => Array.isArray(version.modules) && version.modules.length === 1
      && version.modules[0].name === "worker.js" && version.modules[0].content_type === MODULE),
    moduleBytes: verifies(() => {
      const data = version.modules[0].content_base64;
      const bytes = Buffer.from(data, "base64");
      return bytes.length > 0 && bytes.toString("base64") === data && hash(bytes) !== reference.js;
    }),
    assetsConfig: record(version?.assets?.config),
    noAssetCredential: record(version?.assets) && !Object.hasOwn(version.assets, "jwt"),
    manifest: matches(manifestSha256, HASH),
    css: Boolean(css) && hash(css) === reference.css,
    intent: matches(reference.operationId, UUID) && new Set([reference.operationId, deployment?.id,
      active?.version_id]).size === 3 && Number.isSafeInteger(gate.ci.id) && gate.ci.id > 0,
    stageInspection: verifies(() => inspect(intent, { ...state, ...gate }, null)),
  };
  const exportsState = Object.values(DURABLE).map(name => {
    const entry = version?.exports?.[name];
    if (!record(entry)) return "absent";
    if (!Object.hasOwn(entry, "state")) return "implicit";
    return ["created", "active", "expecting-transfer"].includes(entry.state) ? entry.state : "other";
  });
  const release = reference.rollback ? releaseChecks(state, flags, reference) : undefined;
  return { state, flags: release?.checks ?? flags, exportsState, pages: page, count: rows.length,
    ...(release && { descriptorIssues: release.issues, namespaceError,
      ...(reference.observationOnly && { usageModel: release.usageModel }),
      extraVersionFields: release.extraFields, unsupportedSettings: release.unsupportedSettings,
      retiredPairProjected: release.retiredPairProjected,
      ...(release.checks.exactRollback && release.checks.detailEnvelope && target && {
        deploymentId: deployment.id, rollbackId: active.version_id }),
      namespaceIdsDistinct: verifies(() => new Set(Object.keys(DURABLE).map(name =>
        bindings.find(b => b.name === name).namespace_id)).size === 2 && flags.namespaceIds),
      namespaceCount: release.namespaceCount, sqliteReported: release.sqliteReported,
      inheritanceCount: release.inheritedCount ?? null, reconciliationPresent: release.reconciliationPresent,
      exportsPresent: release.exportsPresent, activeCssBytes: release.activeCssBytes,
      legacyObservations: release.legacyObservations }),
    modules: Array.isArray(version?.modules) ? version.modules.length : null,
    aliasesPresent: record(version) && Object.hasOwn(version, "aliases"),
    manifestField: record(version?.assets) && Object.hasOwn(version.assets, "asset_manifest_sha256"),
    envPresent: record(version) && Object.hasOwn(version, "env"),
    bindingCount: Array.isArray(bindings) ? bindings.length : null,
    detailRequested: Boolean(target && base), cssRequested: Boolean(originMatches) };
}

export async function diagnoseVersions(env, event, report, { send, now, reference }) {
  operator(env, event, reference.observationOnly ? ORIGIN_READ : reference.rollback ? RELEASE : DIAGNOSTIC);
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const origin = env.MCP_UPDATE_CONTROL_PUBLIC_URL?.replace(/\/$/, "");
  check(matches(account, ID) && hash(account) === reference.accountHash
    && (!reference.observationOnly || (origin === reference.origin && matches(reference.rollback, UUID)
      && matches(reference.deployment, UUID) && matches(reference.previousJs, HASH)))
    && matches(origin, /^https:\/\/mcp-v3-update-control\.[a-z0-9-]+\.workers\.dev$/)
    && matches(env.UPDATE_CONTROL_CF_API_TOKEN, /^\S+$/), "ENVIRONMENT");
  const context = { origin, deadline: reference.end, round: 1, stop: false };
  const get = qualificationReader(env, send, now, report, context);
  let baseline, valid = true;
  report({ status: "qualifying_get_only", operationId: reference.operationId,
    runId: Number(env.GITHUB_RUN_ID), sha: env.GITHUB_SHA });
  for (const round of [1, 2]) {
    context.round = round;
    const gate = await publicRun(env, send, reference, now(), {
      get: (key, path) => get("github", key, path),
      report: flags => report({ round, status: "github_checks", flags }),
    });
    check(!context.stop && now() < gate.deadline, "WINDOW");
    context.deadline = gate.deadline;
    const { state, ...summary } = await observeWorker(get, env, reference, gate, origin);
    const stable = !baseline || (equal(baseline.state, state) && baseline.ci === gate.ci.id
      && baseline.deadline === gate.deadline);
    report({ round, status: "observation", ...summary, stable, ciRunId: gate.ci.id });
    if (!baseline) baseline = { state, ci: gate.ci.id, deadline: gate.deadline };
    valid = valid && stable && Object.values(summary.flags).every(v => v === true);
    check(!context.stop && now() < gate.deadline, "WINDOW");
  }
  if (reference.observationOnly) {
    report({ status: valid ? "origin_observed" : "origin_hold", rounds: 2,
      operationId: reference.operationId, readChecksPassed: valid, attempted: false,
      releaseAuthorized: false, assetSessionAuthority: "unverified", externalPublisherExclusion: "unverified",
      durablePrewrite: "unverified", aliasInventory: "unverified", lifecycleAndRollbackEligibility: "requires_review" });
    check(valid, "QUALIFICATION_INCOMPLETE");
    return;
  }
  if (reference.rollback) {
    // No GET proves an asset session grant. No authenticated pre-write receipt
    // or global writer fence is exposed to this job. Never probe with a POST.
    report({ status: "release_hold", readChecksPassed: valid, rounds: 2,
      assetSessionAuthority: "unverified", durablePrewrite: "unverified",
      externalPublisherExclusion: "unverified", aliasInventory: "unverified",
      lifecycleAndRollbackEligibility: "requires_review", attempted: false });
    throw new Denial(valid ? "UC_CANDIDATE_EXTERNAL_PROOF_REQUIRED" : "UC_CANDIDATE_QUALIFICATION_INCOMPLETE");
  }
  check(valid, "QUALIFICATION_INCOMPLETE");
  report({ status: "get_checks_passed", operationId: reference.operationId, rounds: 2 });
}

function manifestFor(build, reference) {
  return reference === ORIGIN_WINDOW
    ? pinnedManifest(build, reference, reference.tree, reference.assetKey)
    : releaseManifest(build);
}

async function writeBuild(env, reference) {
  check(env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REPOSITORY === REPO
    && env.GITHUB_REPOSITORY_ID === "1379020190" && env.GITHUB_RUN_ATTEMPT === "1"
    && resolve(env.RUNNER_TEMP) === env.RUNNER_TEMP, "PACK_SCOPE");
  const build = checkedBuild(env.GITHUB_SHA);
  if (reference) checkReference(build, env.GITHUB_SHA, reference);
  const { sha, js, css } = build;
  const manifest = { sha, worker: WORKER, jsSha256: hash(js), cssSha256: hash(css), configSha256: CONFIG_SHA };
  if (reference?.rollback) {
    const { hash: blake3 } = await import("blake3-wasm");
    manifest.assets = manifestFor(build, reference);
    const key = manifest.assets.manifest[ASSET_PATH].hash;
    check(blake3(css.toString("base64") + "css").toString("hex").slice(0, 32) === key, "ASSET_KEY");
  }
  const out = join(env.RUNNER_TEMP, "uc-code-only");
  mkdirSync(out);
  mkdirSync(join(out, "assets"));
  for (const [name, data] of [["worker.js", js], ["assets/update-control.css", css],
    ["build.json", JSON.stringify(manifest) + "\n"]]) {
    writeFileSync(join(out, name), data, { flag: "wx", mode: 0o600 });
  }
  console.log(JSON.stringify(manifest));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const mode = process.argv[2];
  try {
    check(process.argv.length === 3, "MODE");
    if (mode === "--diagnose-versions") {
      const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
      check(execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() === env.GITHUB_SHA,
        "CHECKOUT");
      check(hash(readFileSync(ROOT + "wrangler.jsonc")) === CONFIG_SHA, "CONFIG");
      await diagnoseVersions(env, event, row => console.log(JSON.stringify(row)),
        { send: fetch, now: Date.now, reference: DIAGNOSTIC_WINDOW });
    } else if (mode === "--pack-off") {
      check(env.GITHUB_EVENT_NAME === "push", "PACK_SCOPE");
      await writeBuild(env);
    } else {
      const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
      const observation = mode === "--inspect-origin" || mode === "--pack-origin";
      const release = mode === "--qualify-release" || mode === "--pack-release";
      const reference = observation ? ORIGIN_WINDOW : release ? RELEASE_WINDOW : APPROVAL;
      operator(env, event, observation ? ORIGIN_READ : release ? RELEASE : CHOICE);
      if (mode === "--pack-bootstrap" || mode === "--pack-release" || mode === "--pack-origin") {
        await writeBuild(env, reference);
      } else {
        check((mode === "--bootstrap-stage" || mode === "--qualify-release" || mode === "--inspect-origin")
          && resolve(env.RUNNER_TEMP) === env.RUNNER_TEMP
          && execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() === env.GITHUB_SHA
          && hash(readFileSync(ROOT + "wrangler.jsonc")) === CONFIG_SHA, "CHECKOUT");
        const dir = join(env.RUNNER_TEMP, "uc-code-only");
        check(realpathSync(dir) === dir, "ARTIFACT");
        check(equal(readdirSync(dir).sort(), ["assets", "build.json", "worker.js"]), "ARTIFACT");
        exactFiles(join(dir, "assets"), ["update-control.css"]);
        for (const file of ["worker.js", "build.json"]) {
          const path = join(dir, file);
          check(realpathSync(path) === path, "ARTIFACT");
        }
        const build = { sha: env.GITHUB_SHA, js: readFileSync(join(dir, "worker.js")),
          css: readFileSync(join(dir, "assets/update-control.css")) };
        const manifest = { sha: env.GITHUB_SHA, worker: WORKER, jsSha256: reference.js,
          cssSha256: reference.css, configSha256: CONFIG_SHA };
        if (release || observation) manifest.assets = manifestFor(build, reference);
        check(equal(JSON.parse(readFileSync(join(dir, "build.json"), "utf8")), manifest), "MANIFEST");
        const report = row => {
          const line = JSON.stringify(row);
          console.log(line);
          appendFileSync(env.GITHUB_STEP_SUMMARY, "    " + line + "\n\n");
        };
        if (release || observation) {
          check(matches(env.UC_ARCHIVE_ID, /^[1-9][0-9]{0,15}$/)
            && matches(env.UC_ARCHIVE_DIGEST, HASH), "ARCHIVE");
          report({ status: "release_package", ...manifest, artifactId: env.UC_ARCHIVE_ID,
            archiveSha256: env.UC_ARCHIVE_DIGEST });
          await diagnoseVersions(env, event, report, { send: fetch, now: Date.now, reference });
        } else {
          await bootstrapOnce(env, event, build, report, { send: fetch, now: Date.now, reference: APPROVAL });
        }
      }
    }
  } catch (error) {
    console.error(error instanceof Denial && /^UC_CANDIDATE_[A-Z_]+$/.test(error.message)
      ? error.message : "UC_CANDIDATE_UNVERIFIED");
    process.exitCode = 1;
  }
}
