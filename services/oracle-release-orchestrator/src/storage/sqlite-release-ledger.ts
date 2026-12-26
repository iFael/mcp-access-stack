import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fail } from "../errors.js";
import { LEDGER_MIGRATIONS } from "./migrations.js";

export interface SqliteReleaseLedgerOptions {
  readonly databasePath: string;
  readonly releaseRoot: string;
  readonly busyTimeoutMs?: number;
  /** Only the isolated read service with an enrolled plan host may pin v5. */
  readonly existingSchema?: 5;
  readonly preserveInstalledV5?: boolean;
}

export type RunDeliveryDestination = "progress" | "audit";

export interface PendingRunDelivery {
  readonly runId: string;
  readonly seq: number;
  readonly eventId: string;
  readonly eventType: string;
  readonly occurredAt: string;
}

export class SqliteReleaseLedger {
  private readonly database: DatabaseSync;
  private closed = false;

  private constructor(
    database: DatabaseSync,
    public readonly databasePath: string,
    public readonly isPinnedV5: boolean,
    private readonly initialFile: string | undefined,
  ) {
    this.database = database;
  }

  public static open(options: SqliteReleaseLedgerOptions): SqliteReleaseLedger {
    const databasePath = resolveLedgerPath(options.databasePath, options.releaseRoot);
    if(options.existingSchema!==undefined && (options.existingSchema!==5||!existsSync(databasePath)))
      fail("LEDGER_SCHEMA_INVALID","Existing v5 database required.");
    const initialFile = options.existingSchema === 5 ? fileIdentity(databasePath) : undefined;
    const protect=options.preserveInstalledV5===true && existsSync(databasePath);
    const database = new DatabaseSync(databasePath);
    try {
      // The installed read service has no schema flag. Preserve its v5 ledger
      // without changing the normal migration path for older, valid histories.
      let pinned=options.existingSchema===5;
      if(protect){
        const data=database.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
        if(data.length){
          if(!data.some(row=>row.name==="schema_migrations"))fail("LEDGER_SCHEMA_INVALID","Missing history.");
          const current=database.prepare("SELECT max(version) AS v FROM schema_migrations").get();
          if(current?.v===5)pinned=true;
          if(current?.v!==5 && current?.v!==6 && data.some(row=>row.name==="mutation_receipt_sources"))
            fail("LEDGER_SCHEMA_INVALID","Incomplete receipt migration history.");
          if(pinned && lstatSync(databasePath).nlink!==1)fail("LEDGER_SCHEMA_INVALID","Unsafe link.");
        }
      }
      if (initialFile && initialFile !== fileIdentity(databasePath))
        fail("LEDGER_SCHEMA_INVALID", "Ledger replaced during open.");
      const ledger = new SqliteReleaseLedger(database, databasePath, pinned, initialFile);
      database.exec("PRAGMA foreign_keys = ON");
      database.exec(`PRAGMA busy_timeout = ${boundedBusyTimeout(options.busyTimeoutMs)}`);
      if(ledger.isPinnedV5) ledger.verifyV5();
      const journal = database.prepare("PRAGMA journal_mode = WAL").get() as
        | { journal_mode?: string }
        | undefined;
      if (String(journal?.journal_mode).toLowerCase() !== "wal") {
        fail("LEDGER_SCHEMA_INVALID", "SQLite did not enable WAL journal mode.");
      }
      database.exec("PRAGMA synchronous = FULL");
      const synchronous = database.prepare("PRAGMA synchronous").get() as
        | { synchronous?: number }
        | undefined;
      if (Number(synchronous?.synchronous) !== 2) {
        fail("LEDGER_SCHEMA_INVALID", "SQLite did not enable FULL synchronous mode.");
      }
      if(ledger.isPinnedV5) ledger.verifyV5();
      else ledger.migrate();
      if (process.platform !== "win32") chmodSync(databasePath, 0o600);
      return ledger;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  public transaction<T>(work: () => T): T {
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const value = work();
      if (
        typeof value === "object" &&
        value !== null &&
        "then" in value &&
        typeof value.then === "function"
      ) {
        throw new TypeError("SQLite ledger transactions must be synchronous.");
      }
      this.database.exec("COMMIT");
      return value;
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the operation error; SQLite may already have rolled back.
      }
      throw error;
    }
  }

  public run(sql: string, parameters: readonly SQLInputValue[] = []): void {
    this.assertOpen();
    this.database.prepare(sql).run(...parameters);
  }

  public get<T extends object>(
    sql: string,
    parameters: readonly SQLInputValue[] = [],
  ): T | undefined {
    this.assertOpen();
    return this.database.prepare(sql).get(...parameters) as T | undefined;
  }

  public all<T extends object>(
    sql: string,
    parameters: readonly SQLInputValue[] = [],
  ): T[] {
    this.assertOpen();
    return this.database.prepare(sql).all(...parameters) as T[];
  }

  // The immutable events already commit with the state change. Consumers only
  // persist a checkpoint after the destination durably accepts the event ID.
  public pendingRunDeliveries(
    runId: string,
    destination: RunDeliveryDestination,
    limit: number,
  ): readonly PendingRunDelivery[] {
    validateDestination(destination);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      fail("INVALID_ARGUMENT", "Delivery limit must be between 1 and 100.");
    }
    if (!this.get("SELECT 1 FROM release_runs WHERE run_id = ?", [runId])) {
      fail("RUN_NOT_FOUND", "Release run not found.");
    }
    return this.all<PendingRunDelivery>(
      `SELECT e.run_id AS runId, e.seq, e.event_id AS eventId,
              e.event_type AS eventType, e.occurred_at AS occurredAt
       FROM run_events e
       LEFT JOIN run_delivery_checkpoints c ON c.run_id = e.run_id AND c.destination = ?
       WHERE e.run_id = ? AND e.seq > COALESCE(c.ack_seq, 0)
       ORDER BY e.seq LIMIT ?`,
      [destination, runId, limit],
    );
  }

  public acknowledgeRunDelivery(
    runId: string,
    destination: RunDeliveryDestination,
    seq: number,
    eventId: string,
  ): void {
    validateDestination(destination);
    if (!Number.isSafeInteger(seq) || seq < 1) {
      fail("INVALID_ARGUMENT", "Delivery acknowledgement sequence must be positive.");
    }
    this.transaction(() => {
      const event = this.get<{ event_id: string }>(
        "SELECT event_id FROM run_events WHERE run_id = ? AND seq = ?",
        [runId, seq],
      );
      if (!event || event.event_id !== eventId) {
        fail("INVALID_ARGUMENT", "Delivery acknowledgement does not match the event.");
      }
      const checkpoint = this.get<{ ack_seq: number }>(
        "SELECT ack_seq FROM run_delivery_checkpoints WHERE run_id = ? AND destination = ?",
        [runId, destination],
      );
      const acknowledged = checkpoint?.ack_seq ?? 0;
      if (seq <= acknowledged) return;
      if (seq !== acknowledged + 1) {
        fail("INVALID_TRANSITION", "Delivery acknowledgement cannot skip events.");
      }
      this.run(
        `INSERT INTO run_delivery_checkpoints (run_id, destination, ack_seq) VALUES (?, ?, ?)
         ON CONFLICT (run_id, destination) DO UPDATE SET ack_seq = excluded.ack_seq`,
        [runId, destination, seq],
      );
    });
  }

  public close(): void {
    if (this.closed) return;
    this.database.close();
    this.closed = true;
  }

  /** One deferred, read-only snapshot of the same ledger the process serves. */
  public assertReaderSettled(): void {
    this.assertOpen();
    if (!this.isPinnedV5 || !this.initialFile || fileIdentity(this.databasePath) !== this.initialFile)
      fail("LEDGER_SCHEMA_INVALID", "Expected the installed v5 ledger.");
    this.database.exec("BEGIN DEFERRED");
    try {
      this.verifyV5();
      if (this.get(`
        SELECT 1 FROM release_runs WHERE status IN ('running','paused_outcome_unknown')
          OR (status='planned' AND blueprint_id='uc-worker-reservation')
        UNION ALL SELECT 1 FROM step_attempts WHERE status IN ('intent_recorded','outcome_unknown')
        UNION ALL SELECT 1 FROM run_steps WHERE status IN ('in_progress','outcome_unknown')
        UNION ALL SELECT 1 FROM run_health_gates WHERE status='outcome_unknown'
        UNION ALL SELECT 1 FROM mutation_receipts WHERE state!='completed' LIMIT 1
      `)) fail("RECONCILIATION_REQUIRED", "Unsettled reader.");
    } finally {
      this.database.exec("ROLLBACK");
    }
    if (fileIdentity(this.databasePath) !== this.initialFile)
      fail("LEDGER_SCHEMA_INVALID", "Ledger replaced during read.");
  }

  private verifyV5(): void {
    // Hash of ordered DDL created by 1e9cf46a with the verified v5 migrations.
    const ddl=this.all("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name");
    if(createHash("sha256").update(JSON.stringify(ddl)).digest("hex")!=="ae335bc134c99fc64ca3618dd5daf56ee7bcf49413a3ff197a6313ecba442c68")
      fail("LEDGER_SCHEMA_INVALID","Different ledger structure.");
    const rows=this.all<{version:number;checksum:string}>("SELECT version,checksum FROM schema_migrations ORDER BY version");
    if(rows.length!==5||rows.some((row,i)=>{
      const expected=LEDGER_MIGRATIONS[i];
      return !expected||row.version!==i+1||expected.version!==row.version||
        row.checksum!==createHash("sha256").update(expected.sql).digest("hex");
    }))fail("LEDGER_SCHEMA_INVALID","Different ledger history.");
  }

  private migrate(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    const applied = this.database
      .prepare("SELECT version, checksum FROM schema_migrations ORDER BY version")
      .all() as Array<{ version: number; checksum: string }>;
    const knownVersions = new Set(LEDGER_MIGRATIONS.map((migration) => migration.version));
    const unsupportedVersion = applied.find((item) => !knownVersions.has(item.version));
    if (unsupportedVersion) {
      fail(
        "LEDGER_SCHEMA_INVALID",
        `Ledger migration ${unsupportedVersion.version} is newer than this orchestrator.`,
      );
    }

    for (const migration of LEDGER_MIGRATIONS) {
      const checksum = createHash("sha256").update(migration.sql).digest("hex");
      const existing = applied.find((item) => item.version === migration.version);
      if (existing) {
        if (existing.checksum !== checksum) {
          fail(
            "LEDGER_SCHEMA_INVALID",
            `Migration ${migration.version} checksum differs from the applied ledger.`,
          );
        }
        continue;
      }

      this.transaction(() => {
        this.database.exec(migration.sql);
        this.database
          .prepare(
            "INSERT INTO schema_migrations (version, checksum, applied_at) VALUES (?, ?, ?)",
          )
          .run(migration.version, checksum, new Date().toISOString());
      });
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      fail("LEDGER_SCHEMA_INVALID", "SQLite release ledger is closed.");
    }
  }
}

function fileIdentity(file: string): string {
  const s = lstatSync(file, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n) fail("LEDGER_SCHEMA_INVALID", "Unsafe ledger link.");
  return [s.dev, s.ino].join(":");
}

function resolveLedgerPath(databasePath: string, releaseRoot: string): string {
  if (!path.isAbsolute(databasePath) || !path.isAbsolute(releaseRoot)) {
    fail("LEDGER_PATH_INVALID", "Ledger and release root paths must be absolute.");
  }

  const lexicalDatabase = path.resolve(databasePath);
  const lexicalReleaseRoot = path.resolve(releaseRoot);
  assertOutside(lexicalDatabase, lexicalReleaseRoot);

  if (!existsSync(lexicalReleaseRoot)) {
    fail("LEDGER_PATH_INVALID", "Release root must exist before opening the ledger.");
  }
  if (!lstatSync(lexicalReleaseRoot).isDirectory()) {
    fail("LEDGER_PATH_INVALID", "Release root must be a directory.");
  }

  const lexicalParent = path.dirname(lexicalDatabase);
  mkdirSync(lexicalParent, { recursive: true });
  const realReleaseRoot = realpathSync(lexicalReleaseRoot);
  const realParent = realpathSync(lexicalParent);
  const resolvedDatabase = path.join(realParent, path.basename(lexicalDatabase));
  assertOutside(resolvedDatabase, realReleaseRoot);

  try {
    const databaseEntry = lstatSync(resolvedDatabase);
    if (databaseEntry.isSymbolicLink()) {
      fail("LEDGER_PATH_INVALID", "Ledger database cannot be a symbolic link.");
    }
    assertOutside(realpathSync(resolvedDatabase), realReleaseRoot);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      // A new database file will be created here by SQLite.
    } else {
      throw error;
    }
  }
  return resolvedDatabase;
}

function assertOutside(candidate: string, root: string): void {
  const relative = path.relative(root, candidate);
  const inside =
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative));
  if (inside) {
    fail(
      "LEDGER_PATH_INVALID",
      "SQLite ledger must be stored outside the immutable release tree.",
    );
  }
}

function validateDestination(destination: RunDeliveryDestination): void {
  if (destination !== "progress" && destination !== "audit") {
    fail("INVALID_ARGUMENT", "Unknown delivery destination.");
  }
}

function boundedBusyTimeout(value: number | undefined): number {
  if (value === undefined) return 5_000;
  if (!Number.isInteger(value) || value < 0 || value > 60_000) {
    fail("INVALID_ARGUMENT", "SQLite busyTimeoutMs must be between 0 and 60000.");
  }
  return value;
}
