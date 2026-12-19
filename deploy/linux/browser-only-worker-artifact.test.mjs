import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../..", import.meta.url));
const mode = "--browser-only-inherited";
const frameType = "application/vnd.mcp.browser-frame-request-v1+json";

async function copyBuiltPackage(release, relative) {
  const source = join(root, relative);
  const staged = join(release, relative);
  await mkdir(staged, { recursive: true });
  await cp(join(source, "package.json"), join(staged, "package.json"));
  await cp(join(source, "dist"), join(staged, "dist"), { recursive: true });
}
async function linkDependency(release, dependency, source) {
  const destination = join(release, "node_modules", dependency);
  await mkdir(dirname(destination), { recursive: true });
  await symlink(source, destination, "dir");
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

test("the installed Linux Worker leaves B off and starts B only on an inherited opted-in channel", { timeout: 40_000 }, async t => {
  assert.equal(process.platform, "linux");
  assert.ok(Number(process.versions.node.split(".")[0]) >= 26);
  const stage = await mkdtemp(join(tmpdir(), "mcp-linux-worker-artifact-"));
  t.after(() => rm(stage, { recursive: true, force: true }));
  const release = join(stage, "release");
  const worker = "services/browser-worker";
  const gateway = "services/mcp-gateway";
  const shared = "packages/mcp-core";
  await copyBuiltPackage(release, worker);
  await copyBuiltPackage(release, gateway);
  await copyBuiltPackage(release, shared);
  await linkDependency(release, "@vs-code-gpt/shared", join(release, shared));
  // Third-party dependencies come from the official lockfile install. Do not
  // give the staged entrypoint access to workspace sources or a TS loader.
  for (const dep of ["zod", "playwright", "@modelcontextprotocol/sdk"]) {
    await linkDependency(release, dep, join(root, "node_modules", dep));
  }
  const entry = join(release, worker, "dist", "server.js");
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
