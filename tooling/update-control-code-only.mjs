// Reusable OFF contract for the administrative Worker. The temporary bootstrap below is separate.
// A trusted executor, not a workflow input, must exclude every writer for the entire
// operation and reject a stale or already consumed intent at the point of mutation.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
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
  check(Array.isArray(bindings), "BINDINGS");
  const names = new Map();
  for (const b of bindings) {
    check(record(b) && typeof b.name === "string" && !names.has(b.name), "BINDING_NAME");
    if (b.type === "secret_text") {
      check([...REQUIRED, ...PAIRS.flat()].includes(b.name)
        && Object.keys(b).every(k => k === "name" || k === "type"), "SECRET_DESCRIPTOR");
    } else if (b.type === "durable_object_namespace") {
      check(Object.hasOwn(DURABLE, b.name) && b.class_name === DURABLE[b.name]
        && matches(b.namespace_id, ID) && !b.script_name && !b.environment, "DURABLE_OBJECT");
    } else {
      check(b.type === "plain_text" && ["MCP_UPDATE_CONTROL_PUBLIC_URL",
        "UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL", "UPDATE_CONTROL_ORACLE_WORKFLOW_DISPATCH_ENABLED",
        "UPDATE_CONTROL_ORACLE_PLAN_ENABLED"].includes(b.name), "UNEXPECTED_BINDING");
      if (b.name === "UPDATE_CONTROL_ORACLE_PLAN_ENABLED") check(b.text === "0", "PLAN_ENABLED");
      check(typeof b.text === "string" && b.text.length > 0, "VARIABLE");
    }
    names.set(b.name, b);
  }
  check(REQUIRED.every(k => names.has(k)) && PAIRS.every(([a, b]) => names.has(a) === names.has(b))
    && names.has("MCP_UPDATE_CONTROL_PUBLIC_URL") && names.has("UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL")
    && Object.keys(DURABLE).every(k => names.has(k))
    && names.get("UPDATE_CONTROL_AUTH_STATE").namespace_id !==
      names.get("UPDATE_CONTROL_ORACLE_CHANNEL").namespace_id, "BINDING_CLOSURE");
  return names;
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
    && (version.annotations === undefined || (record(version.annotations)
      && !Object.hasOwn(version.annotations, "workers/alias")))
    && (version.aliases === undefined || empty(version.aliases)), "PUBLIC_ROUTE");
  check(worker.observability?.logs?.enabled === true && worker.observability.logs.invocation_logs === true
    && version.compatibility_date === "2026-08-17" && (version.compatibility_flags === undefined || empty(version.compatibility_flags))
    && version.migration_tag === "v2" && version.main_module === "worker.js", "RUNTIME");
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
  const latest = inventory.versions.find(row => row.id === version.id);
  check(latest && !Object.hasOwn(latest.annotations ?? {}, "workers/alias"), "INVENTORY_ALIAS");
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
  let receipt;
  try {
    const intent = Object.freeze(structuredClone(approved));
    const request = prepare(intent, build);
    check(typeof executor?.withExclusivePublisher === "function", "EXCLUSION_REQUIRED");
    await executor.withExclusivePublisher(intent, async window => {
      check(!entered && typeof window?.read === "function" && typeof window.patchOnce === "function",
        "EXCLUSION_REQUIRED");
      entered = true;
      const before = inspect(intent, structuredClone(await window.read()), null);
      let reply;
      attempted = true;
      try {
        reply = await window.patchOnce(request);
      } catch {
        // Never attempt a second write. A lost reply can be reconciled only
        // within the same exclusive window and with exact immutable evidence.
      }
      const after = inspect(intent, await window.read(), before);
      check(reply === undefined || (reply.success === true && reply.result?.id === after.id), "REPLY");
      receipt = {
        status: "staged_no_traffic", operationId: intent.operationId, sha: intent.sha,
        deploymentId: intent.deploymentId, rollbackVersionId: before.id, candidateId: after.id,
        jsSha256: intent.jsSha256, cssSha256: intent.cssSha256, manifestSha256: intent.manifestSha256,
        reconciled: reply === undefined,
      };
    });
    check(receipt, "EXCLUSION_REQUIRED");
    return receipt;
  } catch (error) {
    // No raw provider response, thrown text, credential or descriptor is printable.
    if (attempted) throw new Denial("UC_CANDIDATE_RECONCILE_ORIGINAL_NO_RETRY");
    if (error instanceof Denial && /^UC_CANDIDATE_[A-Z_]+$/.test(error.message)) throw error;
    throw new Denial("UC_CANDIDATE_UNVERIFIED");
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
  check(js.length && css.length && !js.includes("https://mcp-v3-update-control.example.workers.dev/")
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

async function responseBytes(response, code) {
  check(response.ok && !response.redirected && response.body, code);
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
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
async function publicRun(env, send, reference, now, diagnosisId) {
  const gh = async path => JSON.parse(await guardedFetch(send,
    "https://api.github.com/repos/" + REPO + "/" + path, {}, "GITHUB_READ"));
  const runs = async (file, filter) => {
    const result = await gh("actions/workflows/" + file + "/runs?per_page=100&" + filter);
    check(Array.isArray(result.workflow_runs) && result.total_count === result.workflow_runs.length,
      "RUN_INVENTORY");
    return result.workflow_runs;
  };
  const sha = env.GITHUB_SHA;
  const [head, source, current, deploy, admin, oauth] = await Promise.all([
    gh("branches/main"), gh("actions/runs/" + reference.sourceCi),
    runs("ci.yml", "branch=main&event=push&head_sha=" + sha),
    ...[WORKFLOW, "update-control-admin-bootstrap.yml", "update-control-oauth-reprovision.yml"]
      .map(name => runs(name, "event=workflow_dispatch")),
  ]);
  check(head.name === "main" && head.protected === true && head.commit?.sha === sha, "HEAD");
  check(source.id === reference.sourceCi && source.head_sha === reference.source
    && source.head_branch === "main" && source.event === "push" && source.workflow_id === 363022257
    && source.path === ".github/workflows/ci.yml" && source.head_repository?.id === 1379020190
    && source.repository?.id === 1379020190 && source.run_attempt === 1 && source.status === "completed"
    && source.conclusion === "success" && current.length === 1, "REFERENCE_CI");
  const run = deploy.find(row => row.id === Number(env.GITHUB_RUN_ID));
  const owner = actor => actor?.type === "User" && actor.login === "iFael"
    && String(actor.id) === env.GITHUB_ACTOR_ID;
  check(run && run.path === ".github/workflows/" + WORKFLOW && run.event === "workflow_dispatch"
    && run.repository?.id === 1379020190 && run.head_repository?.id === 1379020190
    && run.status === "in_progress" && run.run_attempt === 1 && run.head_branch === "main"
    && run.head_sha === sha && owner(run.actor) && owner(run.triggering_actor), "RUN");
  const start = Date.parse(run.created_at);
  check(start >= reference.start && start <= now && now < reference.end && now - start < 30 * 60000,
    "WINDOW");
  // Only the exact reconciled failures may precede this dispatch. A rerun,
  // missing evidence or any other dispatch since the cutoff closes the gate.
  const history = diagnosisId === undefined ? reference.priorRuns ?? [] : [[diagnosisId, reference.source]];
  const reconciled = new Set();
  for (const [id, head] of history) {
    const prior = deploy.find(row => row.id === id);
    check(prior && prior !== run && prior.head_sha !== sha && prior.status === "completed" && prior.conclusion === "failure"
      && prior.run_attempt === 1 && prior.head_sha === head && prior.head_branch === "main"
      && prior.path === run.path && prior.workflow_id === 374299629 && prior.event === "workflow_dispatch"
      && prior.repository?.id === 1379020190 && prior.head_repository?.id === 1379020190
      && owner(prior.actor) && owner(prior.triggering_actor)
      && Date.parse(prior.created_at) >= reference.start
      && Date.parse(prior.created_at) <= Date.parse(prior.updated_at)
      && Date.parse(prior.updated_at) < start, "PRIOR_RUN");
    reconciled.add(prior);
  }
  check([...deploy, ...admin, ...oauth].every(row => row === run || reconciled.has(row) ||
    (row.status === "completed" && Date.parse(row.updated_at) < reference.start)), "QUEUE");
  return { ci: current[0], mainSha: sha, deadline: Math.min(reference.end, start + 30 * 60000) };
}

// Only the modern GET list returned errors:null. Reject contradictory
// envelopes, partial responses and metadata inconsistent with the request.
function nullListPage(doc, page) {
  const info = doc.result_info;
  return doc.errors === null
    && Object.keys(doc).every(key => ["success", "errors", "messages", "result", "result_info"].includes(key))
    && (doc.messages === undefined || doc.messages === null || empty(doc.messages))
    && Array.isArray(doc.result) && info?.page === page && info.per_page === 100
    && Number.isSafeInteger(info.total_count) && info.total_count > 0
    && (info.total_pages === undefined || info.total_pages === Math.ceil(info.total_count / 100))
    && info.count === doc.result.length && info.count > 0
    && info.count === Math.min(100, info.total_count - (page - 1) * 100);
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
    const accepted = record(doc) && doc.success === true && doc.result !== undefined
      && (!list || http === 200)
      && (empty(doc.errors) || (list && nullListPage(doc, Number(list[1]))));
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
    versions.push(...result.map(({ id, number, annotations }) => ({ id, number, annotations })));
    if (versions.length === total) return { total, versions };
  }
  throw new Denial("UC_CANDIDATE_INCOMPLETE_INVENTORY");
}

// Read the current deployment separately from the newest upload. Never follow a
// URL from provider metadata with the Cloudflare credential.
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
  check(inventory.versions.every(row => !Object.hasOwn(row.annotations ?? {}, "workers/alias")), "INVENTORY_ALIAS");
  const { result: version, etagSha256 } =
    await cf(path + "/" + latest.id + "?include=modules,sourcemaps", "VERSION");
  check(version.id === latest.id && version.number === latest.number, "VERSION_ID");
  if (afterWrite) {
    report({ operationId: reference.operationId, status: "observed_after_attempt",
      activeId: active.version_id, deploymentId: deployment.id, observedId: latest.id, etagSha256 });
  }
  const exportsMatch = Object.values(DURABLE).every(name => {
    const entry = version.exports?.[name];
    return entry?.type === "durable-object" && entry.storage === "sqlite"
      && (!Object.hasOwn(entry, "state") || entry.state === "active");
  }) && version.exports?.default?.type === "worker" &&
    (version.migrations === undefined || (record(version.migrations) && !Object.keys(version.migrations).length));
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

// Independent GET-only observation of the failed inventory. No stage or retry.
const DIAGNOSTIC = "diagnose-versions";
const DIAGNOSTIC_WINDOW = {
  ...APPROVAL, start: Date.parse("2026-12-25T16:18:38Z"),
  source: "355ead81ba2b23e44ca28adf96bf415a05155287", sourceCi: 51815067006, diagnosisId: 51816599826,
};

function errorShape(doc) {
  if (!Object.hasOwn(doc, "errors")) return "missing";
  const errors = doc.errors;
  if (errors === null) return "null";
  if (Array.isArray(errors)) return errors.length ? "nonempty" : "empty";
  if (record(errors)) return Object.keys(errors).length ? "object" : "empty_object";
  return typeof errors;
}

export async function diagnoseVersions(env, event, report, { send, now, reference }) {
  operator(env, event, DIAGNOSTIC);
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  check(matches(account, ID) && hash(account) === reference.accountHash
    && matches(env.UPDATE_CONTROL_CF_API_TOKEN, /^\S+$/), "ENVIRONMENT");
  const gate = await publicRun(env, send, reference, now(), reference.diagnosisId);
  checkMainCi(gate.ci, env.GITHUB_SHA);

  async function read(path, page) {
    const start = now();
    check(start < gate.deadline, "WINDOW");
    const details = { page, http: null, codes: [], bytes: 0, mime: "absent", format: "transport" };
    const signal = AbortSignal.timeout(15000);
    try {
      const response = await send("https://api.cloudflare.com/client/v4/accounts/" + account +
        "/workers/workers/" + path, {
        method: "GET", redirect: "error", signal,
        headers: { authorization: "Bearer " + env.UPDATE_CONTROL_CF_API_TOKEN },
      });
      details.http = response.status;
      const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      if (mime) details.mime = ["application/json", "text/html", "text/plain"].includes(mime) ? mime : "other";
      details.format = "no_body";
      check(!response.redirected && response.body, "READ");
      details.format = "stream";
      const chunks = [];
      for await (const chunk of response.body) {
        details.bytes += chunk.length;
        if (details.bytes > 16 * 1024 * 1024) {
          details.format = "size_limit";
          throw new Denial();
        }
        chunks.push(chunk);
      }
      details.format = "invalid_json";
      const doc = JSON.parse(Buffer.concat(chunks));
      details.format = "non_object";
      check(record(doc), "READ");
      details.format = "object";
      details.success = doc.success === true;
      details.errors = errorShape(doc);
      const errors = Array.isArray(doc.errors) ? doc.errors : record(doc.errors) ? [doc.errors] : [];
      details.codes = errors.slice(0, 5)
        .map(e => e?.code).filter(n => Number.isSafeInteger(n) && n >= 0 && n <= 99999999);
      details.result = !Object.hasOwn(doc, "result") ? "missing" : Array.isArray(doc.result)
        ? "array" : record(doc.result) ? "object" : doc.result === null ? "null" : "other";
      if (Array.isArray(doc.result)) details.length = doc.result.length;
      details.pagination = record(doc.result_info);
      for (const key of ["page", "count", "total_count", "per_page", "total_pages"]) {
        const n = doc.result_info?.[key];
        if (Number.isSafeInteger(n) && n >= 0) details["info_" + key] = n;
      }
      check(response.ok && details.success && empty(doc.errors) && doc.result !== undefined, "READ");
      return doc;
    } catch {
      if (signal.aborted) details.format = "timeout";
      throw new Denial("UC_CANDIDATE_DIAGNOSTIC_READ");
    } finally {
      report({ ...details, durationMs: now() - start });
    }
  }

  const { result: worker } = await read(WORKER, null);
  check(worker?.name === WORKER && matches(worker.id, ID), "WORKER_ID");
  let page = 0;
  await allVersions(path => read(path, ++page), worker.id + "/versions");
}

function writeBuild(env, bootstrap) {
  check(env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REPOSITORY === REPO
    && env.GITHUB_REPOSITORY_ID === "1379020190" && env.GITHUB_RUN_ATTEMPT === "1"
    && resolve(env.RUNNER_TEMP) === env.RUNNER_TEMP, "PACK_SCOPE");
  const build = checkedBuild(env.GITHUB_SHA);
  if (bootstrap) checkReference(build, env.GITHUB_SHA, APPROVAL);
  const { sha, js, css } = build;
  const manifest = { sha, worker: WORKER, jsSha256: hash(js), cssSha256: hash(css), configSha256: CONFIG_SHA };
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
      await diagnoseVersions(env, event, row => console.log(JSON.stringify(row)),
        { send: fetch, now: Date.now, reference: DIAGNOSTIC_WINDOW });
    } else if (mode === "--pack-off") {
      check(env.GITHUB_EVENT_NAME === "push", "PACK_SCOPE");
      writeBuild(env, false);
    } else {
      const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
      operator(env, event);
      if (mode === "--pack-bootstrap") {
        writeBuild(env, true);
      } else {
        check(mode === "--bootstrap-stage" && resolve(env.RUNNER_TEMP) === env.RUNNER_TEMP
          && execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() === env.GITHUB_SHA
          && hash(readFileSync(ROOT + "wrangler.jsonc")) === CONFIG_SHA, "CHECKOUT");
        const dir = join(env.RUNNER_TEMP, "uc-code-only");
        check(equal(readdirSync(dir).sort(), ["assets", "build.json", "worker.js"]), "ARTIFACT");
        exactFiles(join(dir, "assets"), ["update-control.css"]);
        for (const file of ["worker.js", "build.json"]) {
          const path = join(dir, file);
          check(realpathSync(path) === path, "ARTIFACT");
        }
        check(equal(JSON.parse(readFileSync(join(dir, "build.json"), "utf8")), {
          sha: env.GITHUB_SHA, worker: WORKER, jsSha256: APPROVAL.js, cssSha256: APPROVAL.css,
          configSha256: CONFIG_SHA,
        }), "MANIFEST");
        const build = { sha: env.GITHUB_SHA, js: readFileSync(join(dir, "worker.js")),
          css: readFileSync(join(dir, "assets/update-control.css")) };
        const report = row => {
          const line = JSON.stringify(row);
          console.log(line);
          appendFileSync(env.GITHUB_STEP_SUMMARY, "    " + line + "\n\n");
        };
        await bootstrapOnce(env, event, build, report, { send: fetch, now: Date.now, reference: APPROVAL });
      }
    }
  } catch (error) {
    console.error(error instanceof Denial && /^UC_CANDIDATE_[A-Z_]+$/.test(error.message)
      ? error.message : "UC_CANDIDATE_UNVERIFIED");
    process.exitCode = 1;
  }
}
