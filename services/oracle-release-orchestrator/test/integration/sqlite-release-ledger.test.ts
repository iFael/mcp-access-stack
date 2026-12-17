import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { ReleaseOrchestrator } from "../../src/engine/release-orchestrator.js";
import { SqliteReleaseLedger } from "../../src/storage/sqlite-release-ledger.js";
import { LEDGER_MIGRATIONS } from "../../src/storage/migrations.js";

describe("SQLite release ledger", () => {
  let root: string;
  let releaseRoot: string;
  let databasePath: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "mcp-v3-release-orchestrator-"));
    releaseRoot = path.join(root, "immutable-releases");
    mkdirSync(releaseRoot, { recursive: true });
    databasePath = path.join(root, "state", "orchestrator.sqlite");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("uses WAL/FULL durability and applies checked migrations idempotently across reopen", () => {
    let ledger = SqliteReleaseLedger.open({ databasePath, releaseRoot });
    expect(ledger.get<{ journal_mode: string }>("PRAGMA journal_mode")?.journal_mode).toBe("wal");
    expect(ledger.get<{ synchronous: number }>("PRAGMA synchronous")?.synchronous).toBe(2);
    expect(ledger.all<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version"))
      .toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }]);
    ledger.close();

    ledger = SqliteReleaseLedger.open({ databasePath, releaseRoot });
    expect(ledger.all<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version"))
      .toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }]);
    ledger.close();
  });

  it("adds receipt admission to a populated version-four ledger without changing existing rows", () => {
    mkdirSync(path.dirname(databasePath), { recursive: true });
    const old = new DatabaseSync(databasePath);
    const stamp = "2026-01-01T00:00:00.000Z";
    const digest = "a".repeat(64);
    try {
      old.exec("PRAGMA foreign_keys=ON; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)");
      for (const migration of LEDGER_MIGRATIONS.filter(item => item.version <= 4)) {
        old.exec(migration.sql);
        old.prepare("INSERT INTO schema_migrations VALUES (?, ?, ?)").run(
          migration.version, createHash("sha256").update(migration.sql).digest("hex"), stamp);
      }
      old.prepare("INSERT INTO workflow_blueprints VALUES (?, ?, ?, ?, ?)").run("prior-workflow",1,digest,"{}",stamp);
      old.prepare("INSERT INTO release_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "prior-run","prior-workflow",1,digest,"prior-release","a".repeat(40),"planned","prior-key",digest,stamp,stamp,0);
      old.prepare("INSERT INTO release_run_scopes VALUES (?, ?)").run("prior-run",'["owner","repo","repository"]');
    } finally { old.close(); }
    const upgraded = SqliteReleaseLedger.open({ databasePath, releaseRoot });
    try {
      expect(upgraded.get("SELECT run_id, status, last_seq FROM release_runs")).toEqual({
        run_id:"prior-run",status:"planned",last_seq:0,
      });
      expect(upgraded.get("SELECT scope_json FROM release_run_scopes")).toEqual({scope_json:'["owner","repo","repository"]'});
      expect(upgraded.all("SELECT * FROM mutation_receipt_sources")).toEqual([]);
      expect(upgraded.all("SELECT * FROM mutation_receipt_authorities")).toEqual([]);
      expect(upgraded.all("SELECT * FROM mutation_receipt_activation_operations")).toEqual([]);
      expect(upgraded.get("PRAGMA integrity_check")).toEqual({integrity_check:"ok"});
      expect(upgraded.all("SELECT version FROM schema_migrations ORDER BY version")).toEqual(
        [1,2,3,4,5,6].map(version => ({version})));
    } finally { upgraded.close(); }
  });

  it("restores an offline SQLite snapshot with the same run and event sequence", () => {
    const ledger = SqliteReleaseLedger.open({ databasePath, releaseRoot });
    const orchestrator = new ReleaseOrchestrator(ledger);
    const { run } = orchestrator.createRun({
      blueprintId: "mcp-v3-public-release",
      blueprintVersion: 1,
      targetRelease: "synthetic-beta80-restore-test",
      sourceCommitSha: "0".repeat(40),
      idempotencyKey: "restore-test-run",
      actorId: "test:restore",
    });
    const started = orchestrator.startRun(run.runId, "test:restore");
    orchestrator.close();

    const backupPath = path.join(root, "offline-backup.sqlite");
    const walPath = `${databasePath}-wal`;
    const backupWalPath = `${backupPath}-wal`;
    copyFileSync(databasePath, backupPath);
    if (existsSync(walPath)) copyFileSync(walPath, backupWalPath);

    rmSync(databasePath, { force: true });
    rmSync(walPath, { force: true });
    rmSync(`${databasePath}-shm`, { force: true });
    copyFileSync(backupPath, databasePath);
    if (existsSync(backupWalPath)) copyFileSync(backupWalPath, walPath);

    const restoredLedger = SqliteReleaseLedger.open({ databasePath, releaseRoot });
    const restoredOrchestrator = new ReleaseOrchestrator(restoredLedger);
    expect(restoredOrchestrator.getRun(run.runId)).toMatchObject({
      status: "running",
      lastSeq: started.lastSeq,
    });
    expect(restoredOrchestrator.replayEvents(run.runId).map((event) => event.seq)).toEqual([
      1,
      2,
    ]);
    restoredOrchestrator.close();
  });

  it("fails closed when a ledger schema was written by a newer orchestrator", () => {
    const ledger = SqliteReleaseLedger.open({ databasePath, releaseRoot });
    ledger.run(
      "INSERT INTO schema_migrations (version, checksum, applied_at) VALUES (?, ?, ?)",
      [99, "f".repeat(64), new Date().toISOString()],
    );
    ledger.close();

    expect(() => SqliteReleaseLedger.open({ databasePath, releaseRoot })).toThrow(
      expect.objectContaining({ code: "LEDGER_SCHEMA_INVALID" }),
    );
  });

  it("serializes writes across ledger connections with SQLite's single-writer lock", () => {
    const first = SqliteReleaseLedger.open({
      databasePath,
      releaseRoot,
      busyTimeoutMs: 50,
    });
    const second = SqliteReleaseLedger.open({
      databasePath,
      releaseRoot,
      busyTimeoutMs: 10,
    });
    let secondWriterFailed = false;

    first.transaction(() => {
      try {
        second.transaction(() => undefined);
      } catch {
        secondWriterFailed = true;
      }
    });

    expect(secondWriterFailed).toBe(true);
    first.close();
    second.close();
  });

  it("rejects a ledger inside the immutable release tree", () => {
    expect(() =>
      SqliteReleaseLedger.open({
        databasePath: path.join(releaseRoot, "active", "orchestrator.sqlite"),
        releaseRoot,
      }),
    ).toThrow(expect.objectContaining({ code: "LEDGER_PATH_INVALID" }));
  });

  it("replays unacknowledged events after restart and tracks destinations independently", () => {
    const ledger = SqliteReleaseLedger.open({ databasePath, releaseRoot });
    const orchestrator = new ReleaseOrchestrator(ledger);
    const { run } = orchestrator.createRun({
      blueprintId: "mcp-v3-public-release",
      blueprintVersion: 1,
      targetRelease: "synthetic-delivery",
      sourceCommitSha: "0".repeat(40),
      idempotencyKey: "delivery-test-run",
      actorId: "test:delivery",
    });
    orchestrator.startRun(run.runId, "test:delivery");

    const [created, started] = ledger.pendingRunDeliveries(run.runId, "progress", 2);
    expect(created).toMatchObject({ runId: run.runId, seq: 1, eventType: "run.created" });
    expect(started).toMatchObject({ runId: run.runId, seq: 2, eventType: "run.started" });
    expect(() => ledger.acknowledgeRunDelivery(run.runId, "progress", 2, started!.eventId)).toThrow();
    expect(() => ledger.acknowledgeRunDelivery(run.runId, "progress", 1, started!.eventId)).toThrow();
    ledger.acknowledgeRunDelivery(run.runId, "progress", 1, created!.eventId);
    orchestrator.close();

    const reopened = SqliteReleaseLedger.open({ databasePath, releaseRoot });
    try {
      expect(reopened.pendingRunDeliveries(run.runId, "progress", 2)).toEqual([started]);
      expect(reopened.pendingRunDeliveries(run.runId, "audit", 2)).toEqual([created, started]);
      reopened.acknowledgeRunDelivery(run.runId, "progress", 1, created!.eventId);
      reopened.acknowledgeRunDelivery(run.runId, "progress", 2, started!.eventId);
      expect(reopened.pendingRunDeliveries(run.runId, "progress", 2)).toEqual([]);
      expect(reopened.pendingRunDeliveries(run.runId, "audit", 2)).toEqual([created, started]);
    } finally {
      reopened.close();
    }
  });

  it("prevents event log mutation", () => {
    const ledger = SqliteReleaseLedger.open({ databasePath, releaseRoot });
    const orchestrator = new ReleaseOrchestrator(ledger);
    const { run } = orchestrator.createRun({
      blueprintId: "mcp-v3-public-release",
      blueprintVersion: 1,
      targetRelease: "synthetic-beta80-ledger-test",
      sourceCommitSha: "0".repeat(40),
      idempotencyKey: "ledger-test-run",
      actorId: "test:ledger",
    });
    expect(() =>
      ledger.run("DELETE FROM run_events WHERE run_id = ? AND seq = 1", [run.runId]),
    ).toThrow();
    orchestrator.close();
  });
});
