import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createOracleProtectedApprovalReader, type OracleApprovalFileIO, type OperationContext } from "@vs-code-gpt/shared";

const purpose = "create-only-validation-ref";
const repository = "iFael/mcp-access-stack";
const workspaceId = "mcp-access-stack";
const id = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const sha = /^(?!0{40}$)[a-f0-9]{40}$/u;
const fields = ["purpose", "operationId", "revision", "decision", "ownerScope", "authenticatedActorId",
  "workspaceId", "repository", "repositoryId", "ref", "baseSha", "commitSha", "treeSha", "issuedAtMs", "expiresAtMs"] as const;

interface Host<T> {
  // Trusted enrollment only. Never construct from a request or a release grant.
  readonly authenticatedOwnerId: string;
  readonly repositoryId: number;
  readonly installation: T;
  // Protected host database, already provisioned by the independent
  // issuer. No CREATE/INSERT fallback if the database or admission is lost.
  readonly database: DatabaseSync;
  readonly assertEnrollmentCurrent?: () => Promise<void>;
}

function requireApproval(ok: unknown): asserts ok {
  if (!ok) throw Error("VALIDATION_REF_APPROVAL_DENIED");
}

function fileIdentity(path: string | null) {
  requireApproval(path && realpathSync(path) === path);
  const stat = lstatSync(path, { bigint: true });
  requireApproval(stat.isFile() && stat.nlink === 1n && (stat.mode & 0o077n) === 0n &&
    (stat.uid === 0n || stat.uid === BigInt(process.geteuid!())));
  return [stat.dev, stat.ino].join(":");
}

function databaseIdentity(db: DatabaseSync) {
  return fileIdentity(db.location());
}

function durable(db: DatabaseSync, identity: string) {
  requireApproval(databaseIdentity(db) === identity && db.isTransaction === false &&
    Number(db.prepare("PRAGMA synchronous").get()?.synchronous) >= 2 &&
    ["delete", "truncate", "persist", "wal"].includes(String(db.prepare("PRAGMA journal_mode").get()?.journal_mode)));
}

// One pre-provisioned file. Each purpose owns a distinct decision format and
// conditional UPDATE. Never create a file, migrate an old slot or guess its state.
export async function openBranchApprovalStore(root: string, kind: "validation" | "commit") {
  const dir = join(root, "validation-ref");
  const path = join(dir, "approvals.sqlite");
  const uid = BigInt(process.geteuid!());
  const directory = () => {
    if (kind === "commit") {
      // An old independent database needs an explicit reconciliation first.
      requireApproval(!lstatSync(join(root, "commit-branch"), { throwIfNoEntry: false }));
    }
    const stat = lstatSync(dir, { bigint: true });
    requireApproval(realpathSync(dir) === dir && stat.isDirectory() &&
      stat.uid === uid && !(stat.mode & 0o077n));
    return [stat.dev, stat.ino].join(":");
  };
  const dirId = directory();
  const identity = fileIdentity(path);
  requireApproval(lstatSync(path, { bigint: true }).uid === uid);
  // Resolve lazily on enrolled Linux hosts, through Node's built-in registry only.
  const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
  requireApproval(sqlite);
  const db = new sqlite.DatabaseSync(pathToFileURL(path).href + "?mode=rw");
  try {
    const assertDurable = () => {
      requireApproval(db.location() === path && directory() === dirId &&
        lstatSync(path, { bigint: true }).uid === uid);
      durable(db, identity);
    };
    assertDurable();
    function schema(pragma: string, fields: string[]) {
      const columns = db.prepare(pragma).all();
      const key = columns.filter(column => Number(column.pk) > 0);
      requireApproval(key.length === 1 && key[0]?.name === "operation_id" &&
        fields.every(name => columns.some(column => column.name === name)));
    }
    schema("PRAGMA main.table_info(validation_ref_approvals)", ["binding", "state"]);
    if (kind === "commit") {
      schema("PRAGMA main.table_info(commit_branch_approvals)", ["binding_sha256", "state", "commit_sha"]);
    }
    return { database: db, assertDurable };
  } catch (error) {
    db.close();
    throw error;
  }
}

// The only writer of approval files and new admission rows is outside this
// adapter. Both records must identify the same immutable revision. Revoke by
// marking the slot revoked or removing the protected file. Never reuse an ID.
export function createValidationRefAuthority<T>(host: Host<T>, testIO?: OracleApprovalFileIO) {
  const read = createOracleProtectedApprovalReader("/etc/mcp-access-stack/create-only-validation-ref", testIO);
  const { authenticatedOwnerId, repositoryId, installation, database: db } = host;
  requireApproval(authenticatedOwnerId.startsWith("usr_") && id.test(authenticatedOwnerId.slice(4)) &&
    Number.isSafeInteger(repositoryId) && repositoryId > 0);
  const ownerScope = "user:" + authenticatedOwnerId;
  const identity = databaseIdentity(db);
  durable(db, identity);

  // Snapshot only, never a grant. Bind confirmations and receipts to the
  // immutable protected revision, even if an operation ID is mistakenly reused.
  const digest = (binding: string) => createHash("sha256").update(binding).digest("hex");
  function inspect(operationId: string, context: OperationContext) {
    requireApproval(context.ownerScope === ownerScope && id.test(operationId) && !context.signal?.aborted);
    durable(db, identity);
    const rows = db.prepare("SELECT binding, state FROM main.validation_ref_approvals WHERE operation_id=? LIMIT 2")
      .all(operationId);
    const row = rows[0];
    requireApproval(rows.length === 1 && row && typeof row.binding === "string" &&
      (row.state === "approved" || row.state === "consumed"));
    return { approvalDigest: digest(row.binding), unconsumed: row.state === "approved" };
  }

  const authorize = (readOnly: boolean) => async (operationId: string, context: OperationContext,
    expected?: { branch: string; baseSha: string; commitSha: string; treeSha: string; approvalDigest?: string },
    preflight?: (repositoryId: number, installation: T) => Promise<void>) => {
    const { signal } = context;
    requireApproval(context.ownerScope === ownerScope && id.test(operationId) && !signal?.aborted);
    async function current() {
      const value = await read(operationId);
      await host.assertEnrollmentCurrent?.();
      requireApproval(value && typeof value === "object" && !Array.isArray(value) &&
        Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)));
      const row = value as Record<string, unknown>;
      const { ref, baseSha, commitSha, treeSha, issuedAtMs, expiresAtMs } = row;
      const now = Date.now();
      requireApproval(row.purpose === purpose && row.decision === "approved" && row.operationId === operationId &&
        typeof row.revision === "string" && id.test(row.revision) && row.ownerScope === ownerScope &&
        row.authenticatedActorId === authenticatedOwnerId && row.workspaceId === workspaceId &&
        row.repository === repository && row.repositoryId === repositoryId && !signal?.aborted &&
        typeof issuedAtMs === "number" && Number.isSafeInteger(issuedAtMs) && issuedAtMs <= now &&
        typeof expiresAtMs === "number" && Number.isSafeInteger(expiresAtMs) && expiresAtMs > now &&
        expiresAtMs - issuedAtMs <= 30 * 60_000 &&
        typeof ref === "string" && ref.length <= 111 && /^refs\/heads\/validation\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(ref) &&
        !/(?:^|[-/])(?:19|20)\d{2}(?:-?\d{2}){2}(?=$|-)/u.test(ref) &&
        typeof baseSha === "string" && sha.test(baseSha) &&
        typeof commitSha === "string" && sha.test(commitSha) && commitSha !== baseSha &&
        typeof treeSha === "string" && sha.test(treeSha));
      return { branch: ref.slice("refs/heads/".length), baseSha, commitSha, treeSha,
        expiresAt: expiresAtMs, binding: JSON.stringify(fields.map(key => row[key])) };
    }

    const { binding, ...target } = await current();
    requireApproval(expected && (expected.approvalDigest === undefined || expected.approvalDigest === digest(binding)) &&
      target.branch === expected.branch && target.baseSha === expected.baseSha &&
      target.commitSha === expected.commitSha && target.treeSha === expected.treeSha);
    const consumed = () => {
      durable(db, identity);
      return db.prepare("SELECT state FROM main.validation_ref_approvals WHERE operation_id=? AND binding=?")
        .get(operationId, binding)?.state === "consumed";
    };
    durable(db, identity);
    if (!readOnly && !consumed()) {
      requireApproval(db.prepare("SELECT state FROM main.validation_ref_approvals WHERE operation_id=? AND binding=?")
        .get(operationId, binding)?.state === "approved");
      requireApproval(preflight);
      await preflight(repositoryId, installation);
      requireApproval((await current()).binding === binding);
      durable(db, identity);
    }
    // One autocommitted compare-and-set. A crash after this statement can
    // only yield readback, including when the POST never left the process.
    const result = readOnly ? { changes: 0 } : db.prepare("UPDATE main.validation_ref_approvals SET state='consumed' " +
      "WHERE operation_id=? AND binding=? AND state='approved'").run(operationId, binding);
    requireApproval(consumed() && (result.changes === 0 || result.changes === 1));
    const mode: "create" | "readback" = result.changes === 1 ? "create" : "readback";
    let checked = false;
    return {
      operation: "github_create_validation_branch" as const, operationId, ownerScope, workspaceId,
      repository, repositoryId, ...target, installation, approved: true, mode,
      async stillApproved() {
        if (checked || mode !== "create") return false;
        checked = true;
        try { return (await current()).binding === binding && consumed() && Date.now() < target.expiresAt; }
        catch { return false; }
      },
    };
  };
  return { inspect, claim: authorize(false), readback: authorize(true) };
}
