// OFF contract for the administrative Worker only. No deployment CLI, credentials or network client.
// A trusted executor, not a workflow input, must exclude every writer for the entire
// operation and reject a stale or already consumed intent at the point of mutation.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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

function inspect(intent, state, previous) {
  const { worker, deployment, version, inventory, asset, subdomain, ci, routes } = state;
  check(state.accountId === intent.accountId && worker.id === intent.workerId && worker.name === WORKER
    && state.environment === "production", "TARGET");
  check(state.mainSha === intent.sha && ci.id === intent.ciRunId && ci.workflow_id === 363022257 && ci.run_attempt === 1
    && ci.event === "push" && ci.path === ".github/workflows/ci.yml"
    && ci.repository?.full_name === "iFael/mcp-access-stack" && ci.head_repository?.id === ci.repository.id
    && ci.head_repository.full_name === ci.repository.full_name && ci.repository.id === 1379020190 && ci.head_branch === "main" && ci.head_sha === intent.sha
    && ci.status === "completed" && ci.conclusion === "success", "MAIN_CI");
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

// This is the only CLI operation. Run after the pinned Wrangler dry-run. No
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  check(process.argv.length === 3 && process.argv[2] === "--pack-off"
    && env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF === "refs/heads/main"
    && env.GITHUB_REPOSITORY === "iFael/mcp-access-stack" && env.GITHUB_REPOSITORY_ID === "1379020190"
    && env.GITHUB_RUN_ATTEMPT === "1" && resolve(env.RUNNER_TEMP) === env.RUNNER_TEMP, "PACK_SCOPE");
  const { sha, js, css } = checkedBuild(env.GITHUB_SHA);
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
