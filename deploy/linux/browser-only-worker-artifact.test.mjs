import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import {
  browserOnlyFixtureManifestName, browserOnlyNativeGroupArtifactPath, browserOnlyVm2OffEntrypoints,
  stageBrowserOnlyWorkerArtifact, verifyBrowserOnlyWorkerFixture,
} from "./stage-browser-only-worker-artifact.mjs";
import { readBrowserOnlyNativeGroupArtifact, readInstalledBrowserOnlyNativeGroupArtifact } from
  "../../services/browser-worker/drivers/direct/browser-only-native-group.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const mode = "--browser-only-inherited";
const frameType = "application/vnd.mcp.browser-frame-request-v1+json";
const observerFiles = ["bind.html", "default-deny.json", "manifest.json", "observe.html"];
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

async function pinOffEntrypoints(source) {
  return Object.fromEntries(await Promise.all(browserOnlyVm2OffEntrypoints.map(async file =>
    [file, sha256(await readFile(join(source, file)))])));
}

async function loopbackPort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}
function running(child, t) {
  const exit = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  });
  return exit;
}
function started(child) {
  child.stderr.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error("Missing Worker startup event")), 12_000);
    let log = "";
    function data(chunk) {
      log += chunk;
      if (log.includes('"event":"browser_worker_started"')) finish();
    }
    function exit(code) { finish(new Error("Worker exited before startup: " + code)); }
    function finish(error) {
      clearTimeout(timeout);
      child.stderr.off("data", data);
      child.off("exit", exit);
      if (error) reject(error);
      else resolve();
    }
    child.stderr.on("data", data);
    child.once("exit", exit);
  });
}

test("portable staged browser worker carries only its locked dependency closure without a browser", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "mcp-browser-only-portable-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const checkout = join(scratch, "checkout");
  const release = join(scratch, "staged");
  const moved = join(scratch, "relocated");
  const sourceCommit = "a".repeat(40);
  async function put(file, contents) {
    const target = join(checkout, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
  for (const [base, entry, name] of [
    ["packages/mcp-core", "index.js", "@vs-code-gpt/shared"],
    ["services/browser-worker", "server.js", "fixture-worker"],
    ["services/browser-worker", "browser-only-inherited-server.js", "fixture-worker"],
    ["services/browser-worker", "drivers/direct/vm2-native-chromium-context.js", "fixture-worker"],
    ["packages/edge-protocol", "index.js", "@mcp-access-stack/edge-protocol"],
    ...[
      "browser-only-vm2-cli.js",
      "browser/browser-only-installed-worker.js",
      "browser/browser-only-inherited-worker-frame-source.js",
      "browser/browser-only-worker-frame-client.js",
      "browser/vm2-native-browser-bootstrap.js",
      "browser/vm2-native-egress-witness.js",
      "browser/native-cloud-viewer-adapter.js",
      "browser/vm2-native-browser-control.js",
      "edge/browser-only-inherited-peer.js",
      "edge/browser-only-tabs-driver.js",
      "edge/browser-only-wss-transport.js",
      "edge/browser-only-bootstrap.js",
      "edge/browser-only-initial-proof-signer.js",
      "edge/native-browser-provider-peer.js",
      "edge/native-cloud-viewer-peer.js",
      "edge/native-browser-provider-dispatch.js",
      "mcp/operation-registry.js",
      "companion/personal-browser-bridge.js",
      "companion/personal-browser-cloud-policy.js",
      "companion/personal-browser-accessibility.js",
      "companion/personal-browser-action-policy.js",
      "companion/personal-browser-dom-settle-assets.js",
      "companion/personal-browser-extension-assets.js",
      "companion/personal-browser-recording.js",
      "companion/personal-browser-secret-handoff-assets.js",
      "companion/personal-browser-snapshot-state.js",
      "companion/personal-browser-task-inbox.js",
      "companion/desktop-notifier.js", // no Windows companion dependencies
      "edge-connector-cli.js", // not in the B closure
    ].map(entry => ["services/mcp-gateway", entry, "fixture-gateway"]),
  ]) {
    await put(base + "/package.json", JSON.stringify({ name, version: "1.2.3", main: "./dist/" + entry }));
    await put(base + "/dist/" + entry, "module.exports = 1;");
  }
  await put("packages/edge-protocol/dist/browser-provider-tools.js", "module.exports = 2;");
  for (const name of observerFiles) {
    const file = browserOnlyNativeGroupArtifactPath + "/" + name;
    await put(file, await readFile(join(root, file)));
  }
  for (const path of browserOnlyVm2OffEntrypoints.slice(1)) {
    await put(path, "# Synthetic helper bytes, never executed in this test\n");
  }
  const packages = {};
  for (const [location, name, dependencies, code] of [
    ["node_modules/zod", "zod", {}, "module.exports = 1;"],
    ["node_modules/playwright", "playwright", { "playwright-core": "1.0.0" }, "module.exports = require('playwright-core');"],
    ["node_modules/playwright/node_modules/playwright-core", "playwright-core", {}, "module.exports = 42;"],
    ["node_modules/@modelcontextprotocol/sdk", "@modelcontextprotocol/sdk", {}, "module.exports = 1;"],
    ["node_modules/ws", "ws", {}, "module.exports = 3;"],
    ["node_modules/edge-browser-jose", "jose", {}, "exports.SignJWT = 4;"],
    ["node_modules/unrelated", "unrelated", {}, "throw Error('out of closure');"],
  ]) {
    packages[location] = { name, version: "1.0.0", dependencies,
      integrity: "sha512-" + createHash("sha512").update(location).digest("base64") };
    await put(location + "/package.json", JSON.stringify({ name, version: "1.0.0", dependencies }));
    await put(location + "/index.js", code);
  }
  await put("node_modules/playwright/node_modules/playwright-core/.local-browsers/chromium-test/chrome", "not an artifact file");
  const lock = JSON.stringify({ lockfileVersion: 3, packages });
  await put("package-lock.json", lock);
  const lockSha256 = createHash("sha256").update(lock).digest("hex");
  const expected = { sourceCommit, workerVersion: "1.2.3", lockSha256, offEntrypointSha256: await pinOffEntrypoints(checkout) };

  await stageBrowserOnlyWorkerArtifact(checkout, release, { includeGateway: true, sourceCommit });
  await rename(release, moved);
  await rm(checkout, { recursive: true });
  assert.equal(await verifyBrowserOnlyWorkerFixture(moved, expected), true);
  assert.equal(await verifyBrowserOnlyWorkerFixture(moved, { ...expected, lockSha256: "f".repeat(64) }), false);
  const local = createRequire(pathToFileURL(join(moved, "services/browser-worker/dist/server.js")));
  assert.equal(local("playwright"), 42);
  assert.equal(local("@vs-code-gpt/shared"), 1);
  assert.equal(local("@mcp-access-stack/edge-protocol"), 1);
  assert.equal(await readFile(join(moved, "node_modules/@mcp-access-stack/edge-protocol/dist/browser-provider-tools.js"), "utf8"),
    "module.exports = 2;");
  assert.equal(local("ws"), 3);
  const signer = createRequire(pathToFileURL(join(moved, "services/mcp-gateway/dist/edge/browser-only-initial-proof-signer.js")));
  const joseEntry = signer.resolve("edge-browser-jose");
  assert.equal(joseEntry, join(moved, "node_modules/edge-browser-jose/index.js"));
  assert.equal(signer("edge-browser-jose").SignJWT, 4);
  await assert.rejects(lstat(join(moved, "services/mcp-gateway/dist/edge-connector-cli.js")), { code: "ENOENT" });
  assert.equal((await lstat(join(moved, "node_modules/playwright"))).isSymbolicLink(), false);
  await assert.rejects(lstat(join(moved, "node_modules/unrelated")), { code: "ENOENT" });
  const supervisor = "deploy/linux/mcp-vm2-snap-runtime-supervisor.py";
  assert.ok(browserOnlyVm2OffEntrypoints.includes(supervisor));
  const supervisorStat = await lstat(join(moved, supervisor));
  assert.equal(supervisorStat.isFile() && supervisorStat.nlink === 1, true);
  // The executor may impose a stricter umask than 022; require owner read
  // and deny group/other writes and execution without widening the mode.
  assert.equal(supervisorStat.mode & (0o400 | 0o133), 0o400);
  const supervisorBytes = await readFile(join(moved, supervisor));
  assert.equal(expected.offEntrypointSha256[supervisor], sha256(supervisorBytes));
  await rm(join(moved, supervisor));
  assert.equal(await verifyBrowserOnlyWorkerFixture(moved, expected), false,
    "the additional supervisor remains mandatory even when the stage root is only OFF");
  await writeFile(join(moved, supervisor), supervisorBytes, { mode: 0o644 });
  const core = join(moved, "node_modules/playwright/node_modules/playwright-core");
  await assert.rejects(lstat(join(core, ".local-browsers")), { code: "ENOENT" });
  const unexpected = join(moved, "unexpected.txt");
  await writeFile(unexpected, "unmanifested");
  assert.equal(await verifyBrowserOnlyWorkerFixture(moved, expected), false);
  await rm(unexpected);
  await symlink(join(scratch, "missing-target"), unexpected);
  assert.equal(await verifyBrowserOnlyWorkerFixture(moved, expected), false);
  await rm(unexpected);
  const manifestPath = join(moved, browserOnlyFixtureManifestName);
  const manifestBytes = await readFile(manifestPath);
  for (const path of browserOnlyVm2OffEntrypoints) {
    const original = await readFile(join(moved, path));
    const altered = Buffer.concat([original, Buffer.from("\n# changed")]);
    const forged = JSON.parse(manifestBytes);
    forged.files[path] = sha256(altered);
    await writeFile(join(moved, path), altered);
    await writeFile(manifestPath, JSON.stringify(forged) + "\n");
    assert.equal(await verifyBrowserOnlyWorkerFixture(moved, expected), false,
      "a changed OFF entry and matching replacement hash cannot pass the trusted pin");
    await writeFile(manifestPath, manifestBytes);
    await writeFile(join(moved, path), original);
  }
  const observer = join(moved, browserOnlyNativeGroupArtifactPath);
  const installedManifest = JSON.parse(manifestBytes);
  const pinned = installedManifest.nativeGroupObserver;
  assert.equal(pinned.mode, "verified-bytes-off");
  assert.equal(pinned.version, "1.1.0");
  assert.equal(pinned.identityMode, "canonical-installed-path");
  assert.equal(Object.hasOwn(pinned, "expectedExtensionId"), false);
  assert.equal(Object.hasOwn(pinned, "extensionId"), false);
  assert.deepEqual(Object.keys(pinned.files), observerFiles);
  assert.deepEqual((await readdir(observer)).sort(), observerFiles);
  const alias = join(scratch, "observer-link");
  await symlink(observer, alias, "dir");
  assert.equal(await readBrowserOnlyNativeGroupArtifact(alias), null);
  assert.equal(await readInstalledBrowserOnlyNativeGroupArtifact(alias, alias), null);
  assert.equal(await readInstalledBrowserOnlyNativeGroupArtifact(observer, join(scratch, "deployed")), null);
  await chmod(observer, 0o777);
  try {
    assert.equal((await readBrowserOnlyNativeGroupArtifact(observer))?.mode, "verified-bytes-off");
    assert.equal(await readInstalledBrowserOnlyNativeGroupArtifact(observer, observer), null,
      "same path string cannot turn writable staging into an installed identity");
  } finally { await chmod(observer, 0o755); }
  for (const file of observerFiles) {
    const bytes = await readFile(join(observer, file));
    assert.equal(pinned.files[file], sha256(bytes));
    assert.equal(installedManifest.files[browserOnlyNativeGroupArtifactPath + "/" + file], sha256(bytes));
  }
  const manifestFile = join(observer, "manifest.json");
  const originalObserverManifest = await readFile(manifestFile);
  const changedObserver = JSON.parse(originalObserverManifest);
  assert.deepEqual(changedObserver.permissions, ["tabGroups", "declarativeNetRequest"]);
  assert.equal(Object.hasOwn(changedObserver, "host_permissions"), false);
  assert.equal(Object.hasOwn(changedObserver, "externally_connectable"), false);
  assert.equal(Object.hasOwn(changedObserver, "background"), false);
  assert.deepEqual(changedObserver.declarative_net_request.rule_resources, [{
    id: "deny_unless_owned", enabled: true, path: "default-deny.json",
  }]);
  const denialPath = join(observer, "default-deny.json");
  const denialBytes = await readFile(denialPath);
  const denial = JSON.parse(denialBytes);
  assert.equal(denial.length, 1);
  assert.equal(denial[0].action.type, "block");
  assert.equal(denial[0].condition.resourceTypes.includes("main_frame"), true);
  await writeFile(denialPath, "[]\n");
  assert.equal(await readBrowserOnlyNativeGroupArtifact(observer), null,
    "no default-deny asset substitution becomes a protected browser");
  await writeFile(denialPath, denialBytes);
  assert.equal(Object.hasOwn(changedObserver, "key"), false);
  for (const forbidden of [{ ...changedObserver, permissions: ["tabGroups", "tabs"] }, { ...changedObserver, key: "" }]) {
    const changedObserverBytes = Buffer.from(JSON.stringify(forbidden) + "\n");
    const forgedObserverManifest = JSON.parse(manifestBytes);
    forgedObserverManifest.nativeGroupObserver.files["manifest.json"] = sha256(changedObserverBytes);
    forgedObserverManifest.files[browserOnlyNativeGroupArtifactPath + "/manifest.json"] = sha256(changedObserverBytes);
    await writeFile(manifestFile, changedObserverBytes);
    await writeFile(manifestPath, JSON.stringify(forgedObserverManifest) + "\n");
    assert.equal(await verifyBrowserOnlyWorkerFixture(moved, expected), false,
      "manifest cannot promote extra permissions or select a key identity");
  }
  await writeFile(manifestPath, manifestBytes);
  await writeFile(manifestFile, originalObserverManifest);
  const extraObserverFile = join(observer, "background.js");
  await writeFile(extraObserverFile, "/* never staged */");
  assert.equal(await verifyBrowserOnlyWorkerFixture(moved, expected), false);
  await rm(extraObserverFile);
  await writeFile(join(core, "index.js"), "module.exports = 43;");
  assert.equal(await verifyBrowserOnlyWorkerFixture(moved, expected), false);
});

// This path now copies and hashes the locked dependencies as well as the
// compiled code. Keep the process/startup timers below at their old limits.
test("the installed Linux Worker leaves B off and starts B only on an inherited opted-in channel", { timeout: 75_000 }, async t => {
  assert.equal(process.platform, "linux");
  assert.ok(Number(process.versions.node.split(".")[0]) >= 26);
  const stage = await mkdtemp(join(tmpdir(), "mcp-linux-worker-artifact-"));
  t.after(() => rm(stage, { recursive: true, force: true }));
  const release = join(stage, "release");
  const worker = "services/browser-worker";
  const gateway = "services/mcp-gateway";
  const sourceCommit = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  assert.match(sourceCommit, /^[0-9a-f]{40}$/u);
  const expectedSource = process.env.MCP_BROWSER_ONLY_FIXTURE_SOURCE_COMMIT;
  if (process.env.GITHUB_ACTIONS === "true" || expectedSource !== undefined) {
    assert.equal(sourceCommit, expectedSource, "Fixture checkout does not match the exact CI source");
  }
  const workerPackage = JSON.parse(await readFile(join(root, worker, "package.json"), "utf8"));
  const stagedAt = performance.now();
  await stageBrowserOnlyWorkerArtifact(root, release, { includeGateway: true, sourceCommit });
  t.diagnostic("Versioned portable fixture staged in " + Math.round(performance.now() - stagedAt) + " ms");
  const manifestPath = join(release, browserOnlyFixtureManifestName);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifest.kind, "browser-only-worker-ci-fixture");
  const signer = createRequire(pathToFileURL(join(release, gateway, "dist/edge/browser-only-initial-proof-signer.js")));
  const joseEntry = signer.resolve("edge-browser-jose");
  assert.ok(joseEntry.startsWith(join(release, "node_modules/edge-browser-jose") + "/"));
  const lockedJose = manifest.dependencies["node_modules/edge-browser-jose"];
  assert.equal(lockedJose.name, "jose");
  assert.equal(lockedJose.version, "6.3.1");
  assert.equal(typeof (await import(pathToFileURL(joseEntry).href)).SignJWT, "function");
  assert.equal(typeof manifest.files["services/mcp-gateway/dist/companion/personal-browser-bridge.js"], "string");
  assert.equal(typeof manifest.files["services/mcp-gateway/dist/edge/native-browser-provider-peer.js"], "string");
  assert.equal(typeof manifest.files["services/mcp-gateway/dist/edge/native-cloud-viewer-peer.js"], "string");
  assert.equal(typeof manifest.files["services/mcp-gateway/dist/edge/native-browser-provider-dispatch.js"], "string");
  assert.equal(typeof manifest.files["services/mcp-gateway/dist/mcp/operation-registry.js"], "string");
  assert.equal(typeof manifest.files["services/mcp-gateway/dist/browser/native-cloud-viewer-adapter.js"], "string");
  assert.equal(typeof manifest.files["services/mcp-gateway/dist/browser/vm2-native-browser-control.js"], "string");
  assert.equal(typeof manifest.files["services/mcp-gateway/dist/browser/vm2-native-egress-witness.js"], "string");
  assert.equal(Object.hasOwn(manifest.files, "services/mcp-gateway/dist/companion/desktop-notifier.js"), false);
  assert.equal(manifest.vm2Runtime, "off-only-no-authority");
  assert.equal(manifest.nativeGroupObserver.mode, "verified-bytes-off");
  assert.equal(manifest.nativeGroupObserver.identityMode, "canonical-installed-path");
  assert.equal(Object.hasOwn(manifest.nativeGroupObserver, "extensionId"), false);
  assert.deepEqual(Object.keys(manifest.nativeGroupObserver.files), observerFiles);
  assert.equal(manifest.sourceCommit, sourceCommit);
  assert.equal(manifest.workerVersion, workerPackage.version);
  const lockSha256 = createHash("sha256").update(await readFile(join(root, "package-lock.json"))).digest("hex");
  const expected = { sourceCommit, workerVersion: workerPackage.version, lockSha256, offEntrypointSha256: await pinOffEntrypoints(root) };
  for (const [path, hash] of Object.entries(expected.offEntrypointSha256)) assert.equal(manifest.files[path], hash);
  const wrongCommit = (sourceCommit[0] === "0" ? "1" : "0") + sourceCommit.slice(1);
  assert.equal(await verifyBrowserOnlyWorkerFixture(release, { ...expected, sourceCommit: wrongCommit }), false);

  // No subprocess can start until the staged bytes pass verification below.
  const entry = join(release, worker, "dist", "server.js");
  const heldEntry = join(stage, "held-worker-server.js");
  await rename(entry, heldEntry);
  try {
    assert.equal(await verifyBrowserOnlyWorkerFixture(release, expected), false, "missing entrypoint must deny");
  } finally { await rename(heldEntry, entry); }
  const original = await readFile(entry);
  const altered = Buffer.from(original);
  altered[0] ^= 1;
  await writeFile(entry, altered);
  try {
    assert.equal(await verifyBrowserOnlyWorkerFixture(release, expected), false, "changed entrypoint must deny");
  } finally { await writeFile(entry, original); }
  const verificationAt = performance.now();
  assert.equal(await verifyBrowserOnlyWorkerFixture(release, expected), true);
  t.diagnostic("Versioned portable fixture verified in " + Math.round(performance.now() - verificationAt) + " ms");
  // Guard the default entrypoint before it is imported: even a short-lived
  // connection or a child that immediately exits would fail this proof.
  const guard = join(stage, "deny-off-side-effects.mjs");
  await writeFile(guard, [
    'import child from "node:child_process";',
    'import net from "node:net";',
    'import { syncBuiltinESMExports } from "node:module";',
    'const reject = () => { process.exitCode = 86; throw new Error("Unexpected OFF I/O"); };',
    'for (const name of ["spawn", "spawnSync", "fork", "exec", "execSync", "execFile", "execFileSync"]) child[name] = reject;',
    'net.Socket.prototype.connect = reject;',
    'net.Server.prototype.listen = reject;',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const off = execFileSync(process.execPath, [
    "--import", pathToFileURL(guard).href, join(release, browserOnlyVm2OffEntrypoints[0]),
  ], { timeout: 5_000, cwd: stage, env: { HOME: stage, PATH: "/usr/bin:/bin" }, encoding: "utf8" });
  assert.equal(off, "VM2_BROWSER_ONLY_OFF\n");
  await assert.rejects(lstat(join(release, gateway, "dist", "edge-connector-cli.js")), { code: "ENOENT" });
  const token = randomBytes(32).toString("base64url");
  const environment = async name => ({
    PATH: process.env.PATH,
    HOME: stage,
    BROWSER_WORKER_HOST: "127.0.0.1",
    BROWSER_WORKER_PORT: String(await loopbackPort()),
    BROWSER_WORKER_TOKEN: token,
    BROWSER_WORKER_HEADLESS: "true",
    BROWSER_WORKER_RUNTIME_DIR: join(stage, name, "runtime"),
    BROWSER_WORKER_PRIVATE_DIR: join(stage, name, "private"),
  });
  const request = (env, contentType, body) => fetch(`http://127.0.0.1:${env.BROWSER_WORKER_PORT}/operations`, {
    method: "POST",
    headers: { "content-type": contentType, authorization: "Bearer " + token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(2_000),
  });
  const randomRequest = () => ({ grantId: randomUUID(), requestId: randomUUID() });

  const legacyEnv = await environment("normal");
  const normal = spawn(process.execPath, [entry], { env: legacyEnv, stdio: ["ignore", "ignore", "pipe"] });
  const normalExit = running(normal, t);
  await started(normal);
  const normalFrame = await request(legacyEnv, frameType, randomRequest());
  assert.equal(normalFrame.status, 404);
  await normalFrame.arrayBuffer();
  normal.kill();
  await normalExit;

  const rejectedEnv = await environment("not-a-child");
  const rejected = spawn(process.execPath, [entry, mode], { env: rejectedEnv, stdio: "ignore" });
  const rejectedExit = running(rejected, t);
  const refused = await Promise.race([rejectedExit, new Promise(resolve => {
    const timeout = setTimeout(() => resolve(null), 2_000);
    rejectedExit.finally(() => clearTimeout(timeout));
  })]);
  assert.ok(refused, "explicit B without IPC must exit rather than start the normal listener");
  assert.equal(refused[0], 1);

  // Use the compiled Gateway just like the release: it must be the process
  // that selects the Worker and observes the actual inherited ready ACK.
  const { launchBrowserOnlyInstalledWorker } = await import(pathToFileURL(
    join(release, gateway, "dist", "browser", "browser-only-installed-worker.js")));
  assert.equal(await launchBrowserOnlyInstalledWorker(), null);
  const selectedEnv = await environment("dedicated-B");
  const lease = new AbortController();
  const selected = await launchBrowserOnlyInstalledWorker({
    releaseRoot: release, workerPort: Number(selectedEnv.BROWSER_WORKER_PORT), transportBearer: token,
    runtimeDirectory: selectedEnv.BROWSER_WORKER_RUNTIME_DIR, privateDirectory: selectedEnv.BROWSER_WORKER_PRIVATE_DIR,
    binding: { ownerScope: "synthetic-owner", sessionId: randomUUID(), taskId: "task-" + randomUUID() },
    lifetime: lease.signal, isAdmittedClaim: () => false,
  });
  assert.ok(selected, "compiled Gateway must observe ready on the selected compiled Worker");
  t.after(() => selected.close());
  assert.equal(selected.signal.aborted, false);
  const legacy = await request(selectedEnv, "application/json", { operation: "tabs" });
  assert.equal(legacy.status, 404);
  assert.equal(await legacy.text(), "");
  const noGrant = await request(selectedEnv, frameType, randomRequest());
  assert.equal(noGrant.status, 404);
  assert.equal(noGrant.headers.get("cache-control"), "no-store");
  assert.equal(await noGrant.text(), "");
  lease.abort();
  await selected.closed;
  assert.equal(selected.signal.aborted, true);
  await assert.rejects(request(selectedEnv, frameType, randomRequest()),
    error => error?.cause?.code === "ECONNREFUSED");
});
