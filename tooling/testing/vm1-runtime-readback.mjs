import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const dist = "../../services/oracle-release-orchestrator/dist/";
const { createOracleReleaseReadApi } = await import(dist + "read-api.js");
const token = randomBytes(32).toString("hex");
const challenge = randomBytes(32).toString("hex");
const hash = value => createHash("sha256").update(value).digest("hex");
const invocationId = "a1".repeat(16);
const sourceCommit = "0123456789".repeat(4);
const root = "/opt/mcp-access-stack/update-control/releases/" + sourceCommit;
const relative = "services/oracle-release-orchestrator/dist/server.js";
const entry = root + "/" + relative;
const manifest = root + "/manifest.json";
const body = Buffer.from("fixture entry");
const identity = { invocationId, sourceCommit, manifestSha256: "7".repeat(64) };

function request(readback, { auth = token, nonce = challenge, suffix = "", method = "GET" } = {}) {
  const handler = createOracleReleaseReadApi({ bearerToken: token, runtimeReadback: readback });
  return handler(new Request("http://127.0.0.1/internal/v1/runtime-health" + suffix, {
    method, headers: { authorization: "Bearer " + auth, ...(nonce ? { "x-mcp-challenge": nonce } : {}) },
  }));
}

test("only a private GET with a fresh challenge can ask for pinned reader health", async () => {
  let calls = 0;
  const read = () => { calls++; return { ...identity, extra: "never returned" }; };
  for (const [options, code] of [
    [{ auth: "wrong" }, 401], [{ method: "POST" }, 405], [{ suffix: "?challenge=1" }, 400],
    [{ nonce: "" }, 400], [{ nonce: challenge + "a" }, 400], [{ nonce: "g".repeat(64) }, 400],
    [{ nonce: challenge + ", " + challenge }, 400], [{ suffix: "/" }, 404],
  ]) assert.equal((await request(read, options)).status, code);
  assert.equal(calls, 0);
  assert.equal((await request(undefined)).status, 404);
  const response = await request(read);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    ...identity, challenge, schema: 5, planning: "off", control: "off", trustedExecution: "off",
    workerReservation: "absent",
  });
  assert.equal(calls, 1);
  const unavailable = await request(() => { throw Error("/private/path"); });
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: "orchestrator_unavailable" });
});

test("the reader rechecks v5 and outstanding work without reopening or writing the ledger", async t => {
  const { LEDGER_MIGRATIONS } = await import(dist + "storage/migrations.js");
  const { SqliteReleaseLedger } = await import(dist + "storage/sqlite-release-ledger.js");
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vm1-health-")));
  const databasePath = path.join(home, "state.sqlite");
  const db = new DatabaseSync(databasePath);
  t.after(() => { db.close(); fs.rmSync(home, { recursive: true, force: true }); });
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (\n        version INTEGER PRIMARY KEY,\n        checksum TEXT NOT NULL,\n        applied_at TEXT NOT NULL\n      );");
  for (const m of LEDGER_MIGRATIONS.slice(0, 5)) {
    db.exec(m.sql);
    db.prepare("INSERT INTO schema_migrations VALUES(?,?,?)").run(m.version, hash(m.sql), "today");
  }
  const releaseRoot = path.join(home, "artifacts");
  fs.mkdirSync(releaseRoot);
  const ledger = SqliteReleaseLedger.open({ databasePath, releaseRoot, existingSchema: 5 });
  try {
    const version = () => db.prepare("PRAGMA data_version").get().data_version;
    const before = version();
    ledger.assertReaderSettled();
    assert.equal(version(), before);
    if (process.platform === "linux") {
      fs.linkSync(databasePath, databasePath + ".alias");
      try { assert.throws(() => ledger.assertReaderSettled()); }
      finally { fs.unlinkSync(databasePath + ".alias"); }
      fs.renameSync(databasePath, databasePath + ".original");
      try {
        fs.copyFileSync(databasePath + ".original", databasePath);
        assert.throws(() => ledger.assertReaderSettled());
      } finally {
        fs.renameSync(databasePath + ".original", databasePath);
      }
    }
    ledger.assertReaderSettled();
    const key = hash("test");
    for (const kind of ["uc-worker-reservation", "edge-code-only", "other"]) {
      db.prepare("INSERT INTO workflow_blueprints VALUES(?,1,?,'{}','before')").run(kind, key);
      db.prepare("INSERT INTO release_runs VALUES('a',?,1,?,'test',?,'planned','one',?,'a','b',1)")
        .run(kind, key, sourceCommit, key);
      for (const status of ["planned", "running", "paused_outcome_unknown", "failed", "succeeded"]) {
        db.prepare("UPDATE release_runs SET status=?").run(status);
        const stamp = version();
        if (status === "failed" || status === "succeeded") ledger.assertReaderSettled();
        else assert.throws(() => ledger.assertReaderSettled(), { code: "RECONCILIATION_REQUIRED" }, kind + "/" + status);
        assert.equal(version(), stamp);
      }
      db.exec("DELETE FROM release_runs");
    }
    ledger.assertReaderSettled();
    db.exec("UPDATE schema_migrations SET checksum='bad' WHERE version=5");
    assert.throws(() => ledger.assertReaderSettled());
    db.prepare("UPDATE schema_migrations SET checksum=? WHERE version=5").run(hash(LEDGER_MIGRATIONS[4].sql));
    db.exec("CREATE TABLE drift(id INTEGER)");
    assert.throws(() => ledger.assertReaderSettled());
  } finally { ledger.close(); }
  assert.throws(() => ledger.assertReaderSettled());
});

test("VM1 evidence binds the loaded entry to its original root-owned manifest", { skip: process.platform !== "linux" }, async t => {
  const raw = Buffer.from(JSON.stringify({
    schemaVersion: 1, product: "mcp-v3-update-control-oracle-runtime", minimumNodeMajor: 26, sourceCommit,
    files: [{ path: relative, sha256: hash(body), sizeBytes: body.length }],
  }));
  const bytes = new Map([[entry, body], [manifest, raw]]);
  const stamp = new Map();
  const reads = [];
  globalThis.__vm1HealthFixture = {
    lstatSync(file) {
      const isFile = bytes.has(file);
      if (!isFile && !entry.startsWith(file === "/" ? "/" : file + "/")) throw Error("untrusted path");
      return { uid: 0n, gid: 0n, mode: isFile ? 0o100644n : 0o40755n, nlink: 1n,
        size: BigInt(bytes.get(file)?.length ?? 0), isFile: () => isFile, isDirectory: () => !isFile,
        dev: 1n, ino: 2n, mtimeNs: 3n, ctimeNs: 4n, ...stamp.get(file) };
    },
    readFileSync(file) { reads.push(file); return bytes.get(file); },
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "node:fs" && context.parentURL?.includes("/runtime-readback.js"))
        return { url: "fixture:reader", shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url !== "fixture:reader") return next(url, context);
      return { format: "module", shortCircuit: true,
        source: "export const {lstatSync,readFileSync}=globalThis.__vm1HealthFixture;" };
    },
  });
  t.after(() => { hooks.deregister(); delete globalThis.__vm1HealthFixture; });
  const { captureRuntimeReadback } = await import(dist + "runtime-readback.js?fixture");
  let hits = 0;
  const ledger = { assertReaderSettled() { hits++; } };
  const capture = () => captureRuntimeReadback(entry, invocationId, ledger);
  assert.equal(captureRuntimeReadback(entry.replace("releases/" + sourceCommit, "current"), invocationId, ledger), undefined);
  for (const id of ["", undefined, "a".repeat(31), "0".repeat(32), "x".repeat(32)])
    assert.equal(captureRuntimeReadback(entry, id, ledger), undefined);
  const read = capture();
  assert.equal(typeof read, "function");
  assert.deepEqual(read(), { sourceCommit, manifestSha256: hash(raw), invocationId });
  assert.equal(hits, 1);
  for (const [file, change] of [
    [manifest, { nlink: 2n }], [entry, { uid: 700n }], [root, { mode: 0o40775n }],
    ["/opt", { isDirectory: () => false }], [entry, { mode: 0o100666n }],
    [manifest, { size: 2 ** 21 }], [manifest, { isFile: () => false }],
  ]) {
    stamp.set(file, change);
    assert.equal(capture(), undefined);
    assert.throws(read);
    stamp.clear();
  }
  stamp.set(manifest, { ino: 20 });
  assert.throws(read);
  stamp.clear();
  bytes.set(entry, Buffer.alloc(body.length));
  assert.equal(capture(), undefined);
  assert.throws(read);
  bytes.set(entry, body);
  bytes.set(manifest, Buffer.from(raw.toString().replace(sourceCommit, "1".repeat(40))));
  assert.equal(capture(), undefined);
  assert.throws(read);
  bytes.set(manifest, Buffer.concat([raw, Buffer.from("\n")]));
  assert.throws(read);
  assert.ok(reads.every(p => p === manifest || p === entry));
});
