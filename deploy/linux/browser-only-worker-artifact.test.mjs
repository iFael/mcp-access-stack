import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import {
  browserOnlyFixtureManifestName, stageBrowserOnlyWorkerArtifact, verifyBrowserOnlyWorkerFixture,
} from "./stage-browser-only-worker-artifact.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const mode = "--browser-only-inherited";
const frameType = "application/vnd.mcp.browser-frame-request-v1+json";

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

test("the installed Linux Worker leaves B off and starts B only on an inherited opted-in channel", { timeout: 40_000 }, async t => {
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
  await stageBrowserOnlyWorkerArtifact(root, release, { includeGateway: true, sourceCommit });
  const manifestPath = join(release, browserOnlyFixtureManifestName);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifest.kind, "browser-only-worker-ci-fixture");
  assert.equal(manifest.sourceCommit, sourceCommit);
  assert.equal(manifest.workerVersion, workerPackage.version);
  const expected = { sourceCommit, workerVersion: workerPackage.version };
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
  assert.equal(await verifyBrowserOnlyWorkerFixture(release, expected), true);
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
