import { test } from "node:test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { archiveCandidate } from "./archive-release-candidate.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const releaseId = "1.1.0-beta.999-connector.1";
const activeId = "1.1.0-beta.998-connector.1";
const previousId = "1.1.0-beta.997-connector.1";

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "mcp-archive-candidate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateRoot = path.join(root, "state");
  const releaseRoot = path.join(root, "releases", releaseId);
  const activeRoot = path.join(root, "releases", activeId);
  const requestId = randomUUID();
  const runRoot = path.join(stateRoot, "linux-cutover-runs", requestId);
  await Promise.all([mkdir(releaseRoot, { recursive: true }), mkdir(activeRoot, { recursive: true }), mkdir(runRoot, { recursive: true })]);
  await symlink(activeRoot, path.join(root, "current"));
  const manifest = JSON.stringify({ schemaVersion: 1, platform: "linux-x64", releaseId });
  const manifestSha256 = sha(manifest);
  const materializedAt = "2026-12-05T12:00:00.000Z";
  const state = { version: 1, active: { releaseId: activeId, manifestSha256: "a".repeat(64), materializedAt },
    previous: { releaseId: previousId, manifestSha256: "b".repeat(64), materializedAt },
    candidate: { releaseId, manifestSha256, materializedAt }, updatedAt: materializedAt };
  const stateFile = path.join(stateRoot, "lifecycle-state.v1.json");
  const stateBytes = JSON.stringify(state);
  const expectedStateSha256 = sha(stateBytes);
  const request = { schemaVersion: 1, requestId, releaseId, candidateManifestSha256: manifestSha256, expectedStateSha256 };
  const result = { schemaVersion: 1, requestId, releaseId, status: "failed", recoveryVerified: true,
    completedAt: "2026-12-05T12:01:00.000Z" };
  await Promise.all([writeFile(stateFile, stateBytes), writeFile(path.join(releaseRoot, "linux-release-manifest.json"), manifest),
    writeFile(path.join(runRoot, "request.json"), JSON.stringify(request)),
    writeFile(path.join(runRoot, "result.json"), JSON.stringify(result))]);
  const input = { workspaceId: "mcp-access-stack", releaseId, manifestSha256, expectedStateSha256, requestId, operationId: randomUUID() };
  return { root, stateRoot, releaseRoot, archivedReleaseRoot: path.join(root, "archived-releases", releaseId), runRoot, stateFile, stateBytes, state, input, result,
    options: { processReferences: async () => false, mountPoints: async () => [] } };
}

test("archive clears only the exact candidate, preserves the package and receipts, and replays", async t => {
  const f = await fixture(t);
  const first = await archiveCandidate(f.root, f.input, f.options);
  assert.equal(first.status, "archived");
  const after = JSON.parse(await readFile(f.stateFile, "utf8"));
  assert.equal(after.candidate, null);
  assert.deepEqual(after.active, f.state.active);
  assert.deepEqual(after.previous, f.state.previous);
  assert.equal(sha(await readFile(path.join(f.archivedReleaseRoot, "linux-release-manifest.json"))), f.input.manifestSha256);
  await assert.rejects(lstat(f.releaseRoot), { code: "ENOENT" });
  assert.deepEqual(JSON.parse(await readFile(path.join(f.runRoot, "result.json"), "utf8")), f.result);
  const replay = await archiveCandidate(f.root, f.input, f.options);
  assert.equal(replay.status, "already_archived");
  assert.equal(replay.receiptSha256, first.receiptSha256);
  await assert.rejects(archiveCandidate(f.root, { ...f.input, operationId: randomUUID() }, f.options));
});

test("mismatched CAS, digest and attempt do not change the state", async t => {
  const f = await fixture(t);
  for (const override of [{ expectedStateSha256: "c".repeat(64) }, { manifestSha256: "c".repeat(64) }, { requestId: randomUUID() }]) {
    await assert.rejects(archiveCandidate(f.root, { ...f.input, ...override }, f.options));
    assert.equal(await readFile(f.stateFile, "utf8"), f.stateBytes);
  }
});

test("unknown or unsafe rollback cannot be archived", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.runRoot, "result.json"), JSON.stringify({ ...f.result, recoveryVerified: false }));
  await assert.rejects(archiveCandidate(f.root, f.input, f.options));
  await rm(path.join(f.runRoot, "result.json"));
  await assert.rejects(archiveCandidate(f.root, f.input, f.options));
  assert.equal(await readFile(f.stateFile, "utf8"), f.stateBytes);
});

test("a second nonterminal cutover, live process, mount or prune lock prevents archive", async t => {
  const f = await fixture(t);
  const id = randomUUID();
  const run = path.join(f.stateRoot, "linux-cutover-runs", id);
  await mkdir(run);
  await writeFile(path.join(run, "request.json"), JSON.stringify({ schemaVersion: 1, requestId: id, releaseId }));
  await assert.rejects(archiveCandidate(f.root, f.input, f.options));
  await rm(run, { recursive: true });
  await assert.rejects(archiveCandidate(f.root, f.input, { ...f.options, processReferences: async () => true }));
  await assert.rejects(archiveCandidate(f.root, f.input, { ...f.options, mountPoints: async () => [f.releaseRoot] }));
  await writeFile(path.join(f.stateRoot, "release-prune.lock"), "unreconciled");
  await assert.rejects(archiveCandidate(f.root, f.input, f.options));
  assert.equal(await readFile(f.stateFile, "utf8"), f.stateBytes);
});

test("failed state persistence leaves candidate protected and same operation resumes", async t => {
  const f = await fixture(t);
  await assert.rejects(archiveCandidate(f.root, f.input, { ...f.options, persistState: async () => { throw new Error("injected"); } }));
  assert.equal(await readFile(f.stateFile, "utf8"), f.stateBytes);
  const result = await archiveCandidate(f.root, f.input, { ...f.options, resumeFence: true });
  assert.equal(result.status, "archived");
  assert.equal(JSON.parse(await readFile(f.stateFile, "utf8")).candidate, null);
});

test("failure after state persistence reconciles without a second mutation", async t => {
  const f = await fixture(t);
  await assert.rejects(archiveCandidate(f.root, f.input, { ...f.options, persistState: async (file, bytes) => {
    await writeFile(file, bytes);
    throw new Error("injected after state write");
  } }));
  const after = await readFile(f.stateFile, "utf8");
  assert.equal(JSON.parse(after).candidate, null);
  const result = await archiveCandidate(f.root, f.input, { ...f.options, resumeFence: true });
  assert.equal(result.status, "already_archived");
  assert.equal(await readFile(f.stateFile, "utf8"), after);
});

test("interruption after the package move reconciles the exact archived package", async t => {
  const f = await fixture(t);
  await assert.rejects(archiveCandidate(f.root, f.input, { ...f.options, movePackage: async (from, to) => {
    await rename(from, to);
    throw new Error("injected after package move");
  } }));
  assert.equal(JSON.parse(await readFile(f.stateFile, "utf8")).candidate, null);
  await assert.rejects(lstat(f.releaseRoot), { code: "ENOENT" });
  const replay = await archiveCandidate(f.root, f.input, { ...f.options, resumeFence: true });
  assert.equal(replay.status, "already_archived");
  assert.equal(sha(await readFile(path.join(f.archivedReleaseRoot, "linux-release-manifest.json"))), f.input.manifestSha256);
});

test("concurrent archive operations cannot both clear the slot", async t => {
  const f = await fixture(t);
  const other = { ...f.input, operationId: randomUUID() };
  const settled = await Promise.allSettled([
    archiveCandidate(f.root, f.input, f.options),
    archiveCandidate(f.root, other, f.options),
  ]);
  assert.equal(settled.filter(x => x.status === "fulfilled").length, 1);
  assert.equal(JSON.parse(await readFile(f.stateFile, "utf8")).candidate, null);
});

test("completed archive reconciles its exact stale fence, never another operation", async t => {
  const f = await fixture(t);
  await archiveCandidate(f.root, f.input, f.options);
  const fence = path.join(f.stateRoot, "release-prune.lock");
  await writeFile(fence, JSON.stringify({ type: "archive_release_candidate", input: f.input }));
  const replay = await archiveCandidate(f.root, f.input, { ...f.options, resumeFence: true });
  assert.equal(replay.status, "already_archived");
  await assert.rejects(lstat(fence), { code: "ENOENT" });
  await writeFile(fence, "unrelated operation");
  await archiveCandidate(f.root, f.input, { ...f.options, resumeFence: true });
  assert.equal(await readFile(fence, "utf8"), "unrelated operation");
});

test("the real cross-process lifecycle flock excludes a second lifecycle command", { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const helper = new URL("./release-lifecycle-lock.sh", import.meta.url).pathname;
  const holder = spawn("bash", ["-c", 'set -e; fail() { exit 1; }; source "$1"; acquire_release_lifecycle_lock "$2"; printf ready; read -r line', "fixture", helper, f.stateRoot],
    { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => holder.stdin.end());
  const [ready] = await once(holder.stdout, "data");
  assert.equal(ready.toString(), "ready");
  const run = promisify(execFile);
  await assert.rejects(run("flock", ["-n", "-E", "75", path.join(f.stateRoot, "release-lifecycle.lock"), "true"]), { code: 75 });
  const exited = once(holder, "exit");
  holder.stdin.end("\n");
  await exited;
  await run("flock", ["-n", "-E", "75", path.join(f.stateRoot, "release-lifecycle.lock"), "true"]);
});

test("the real CLI archives and replays an isolated fixture under flock", { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const script = new URL("./archive-release-candidate.mjs", import.meta.url).pathname;
  const args = ["-n","-E","75","--close",path.join(f.stateRoot,"release-lifecycle.lock"),process.execPath,script,f.root,JSON.stringify(f.input)];
  const run = promisify(execFile);
  const first = JSON.parse((await run("flock",args)).stdout);
  assert.equal(first.status,"archived");
  const replay = JSON.parse((await run("flock",args)).stdout);
  assert.equal(replay.status,"already_archived");
  assert.equal(replay.receiptSha256,first.receiptSha256);
});

test("legacy active bootstrap pins the new archive script digest", async () => {
  const starter = await readFile(new URL("./Start-McpAccessStackCutover.sh", import.meta.url), "utf8");
  const script = await readFile(new URL("./archive-release-candidate.mjs", import.meta.url));
  assert.ok(starter.includes("# MCP_ARCHIVE_BOOTSTRAP_SHA256=" + sha(script)));
});
