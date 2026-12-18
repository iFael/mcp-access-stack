import { createHash } from "node:crypto";
import type {
  MutationReceipt, MutationReceiptIdentity, MutationReceiptReservation, MutationReceiptStore,
  MutationReceiptSnapshotFile, MutationReceiptSnapshotManifest,
} from "@vs-code-gpt/shared";
import type { SqliteReleaseLedger } from "./sqlite-release-ledger.js";
import { fail } from "../errors.js";

// The trusted composition supplies the existing native state machine. The
// separately packaged read-only Oracle runtime does not acquire a new runtime
// dependency or any admission capability simply by loading this module.
export type NativeReceiptContract = Pick<typeof import("@vs-code-gpt/shared"),
  "mutationReceiptIdentitySchema" | "parseMutationReceipt" | "reserveMutationReceipt" |
  "markMutationReceiptExecuting" | "markMutationReceiptCompleted" |
  "markMutationReceiptReconciliationRequired" | "verifyMutationReceiptSnapshot">;

export interface ReceiptSourceBinding {
  readonly ownerScope: string;
  readonly repositoryId: string;
  readonly materializationId: string;
  readonly hostId: string;
  readonly workspaceId: string;
  readonly source: "oracle" | "windows";
  readonly canonicalRepository: string;
  /** Independently approved old identity, not a replacement for workspaceId. */
  readonly historicalWorkspaceDigest?: string;
}

interface SourceRow {
  materialization_id: string;
  binding_json: string;
  namespace: string;
  digest: string;
  receipt_count: number;
}
interface ReceiptRow {
  materialization_id: string;
  key_sha: string;
  payload: Uint8Array;
  payload_sha: string;
  state: MutationReceipt["state"];
  historical: number;
}
interface ExpectedSource {
  readonly binding: ReceiptSourceBinding;
  readonly digest: string;
}
interface TimedActivationOperation {
  readonly operationId: string;
  readonly approvalSha: string;
  readonly expiresAtMs: number;
  readonly now: () => number;
}
interface Snapshot extends Omit<MutationReceiptSnapshotManifest, "count"> {
  readonly layout: "legacy" | "external";
  readonly files: readonly MutationReceiptSnapshotFile[];
}

const hash = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const SHA = /^[a-f0-9]{64}$/u;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const OWNER = new RegExp("^user:usr_" + UUID + "$", "u");
const REPOSITORY = new RegExp("^repo_" + UUID + "$", "u");
const MATERIALIZATION = new RegExp("^mat_" + UUID + "$", "u");
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const historicalDigest = (workspaceId: string) => hash(JSON.stringify(["receipt-origin-workspace-v1", workspaceId]));

/** The approved digest names the historical identity, never the active writer. */
export function receiptSnapshotMatchesBinding(binding: ReceiptSourceBinding, workspaceId: string): boolean {
  if (typeof workspaceId !== "string" || !workspaceId) return false;
  return binding.historicalWorkspaceDigest === undefined ? workspaceId === binding.workspaceId :
    binding.source === "windows" && workspaceId !== binding.workspaceId && historicalDigest(workspaceId) === binding.historicalWorkspaceDigest;
}

function blocked(): never {
  return fail("RECONCILIATION_REQUIRED", "Mutation receipt authority or target requires reconciliation.");
}

function normalizedBinding(b: ReceiptSourceBinding): ReceiptSourceBinding {
  if (!b || !OWNER.test(b.ownerScope) || !REPOSITORY.test(b.repositoryId) ||
      !MATERIALIZATION.test(b.materializationId) || typeof b.hostId !== "string" || !ID.test(b.hostId) ||
      typeof b.workspaceId !== "string" || !ID.test(b.workspaceId) ||
      (b.source !== "oracle" && b.source !== "windows") ||
      typeof b.canonicalRepository !== "string" || !REPO_NAME.test(b.canonicalRepository) ||
      b.canonicalRepository.length > 201 || (b.historicalWorkspaceDigest !== undefined &&
        (b.source !== "windows" || typeof b.historicalWorkspaceDigest !== "string" || !SHA.test(b.historicalWorkspaceDigest) || b.historicalWorkspaceDigest === historicalDigest(b.workspaceId)))) {
    return fail("INVALID_ARGUMENT", "Receipt source requires a trusted, concrete repository/materialization binding.");
  }
  return {
    ownerScope: b.ownerScope, repositoryId: b.repositoryId, materializationId: b.materializationId,
    hostId: b.hostId, workspaceId: b.workspaceId, source: b.source,
    canonicalRepository: b.canonicalRepository.toLowerCase(),
    ...(b.historicalWorkspaceDigest === undefined ? {} : { historicalWorkspaceDigest: b.historicalWorkspaceDigest }),
  };
}

type Domain = "local" | "refs" | "pulls" | "issues" | "remote" | "all";
function domains(identity: MutationReceiptIdentity, binding: ReceiptSourceBinding): readonly Domain[] {
  const { operation, targetResource } = identity;
  // Never infer remote identity from a workspace name or a local path. A
  // legacy target we cannot bind conservatively blocks the repository scope.
  if (operation.startsWith("git_") && !targetResource.startsWith("git:" + binding.workspaceId + ":")) return ["all"];
  if (operation.startsWith("github_")) {
    const repository = /^github:([^:]+)(?=:|$)/u.exec(targetResource)?.[1];
    if (repository?.toLowerCase() !== binding.canonicalRepository) return ["all"];
  }
  switch (operation) {
    case "git_create_branch": case "git_create_worktree": case "git_remove_worktree":
    case "git_detach_worktree": case "git_stash_paths": case "git_stage_paths":
    case "git_unstage_paths": case "git_commit": case "git_merge_branch": case "git_sync_branch":
    case "github_materialize_actions_artifact": case "workspace_install_dependencies":
      return ["local"];
    case "git_push_branch": case "git_publish_tag": case "git_delete_branch":
      // Rebase/push can also mutate the local checkout; old remote names are
      // aliases, so we cannot prove a different ref from a different alias.
      return ["local", "refs"];
    case "github_create_pull_request": case "github_close_pull_request":
    case "github_mark_pull_request_ready":
      return ["pulls"];
    case "github_merge_pull_request":
      return ["refs", "pulls"];
    case "github_issue_write":
      return ["issues"];
    case "github_workflow_operation": case "github_rerun_failed_jobs":
      // A workflow target contains its operation UUID, not all effects or the
      // tag. A fresh UUID cannot prove independence. Some workflows also write refs.
      return ["remote"];
    default:
      return ["all"];
  }
}

function conflicts(
  old: MutationReceiptIdentity, oldBinding: ReceiptSourceBinding,
  next: MutationReceiptIdentity, nextBinding: ReceiptSourceBinding,
): boolean {
  const left = domains(old, oldBinding);
  const right = domains(next, nextBinding);
  if (left.includes("all") || right.includes("all")) return true;
  return left.some(a => right.some(b => {
    if (a === "local" || b === "local") {
      return a === b && oldBinding.materializationId === nextBinding.materializationId;
    }
    return a === "remote" || b === "remote" || a === b;
  }));
}

/**
 * Receipt admission backed by the existing, canonical SQLite ledger. This
 * class is internal; no MCP route, transport, fallback, or writer is started.
 * The trusted migration coordinator must authenticate every binding, prove
 * the old writer fenced and outstanding effects quiescent, and inventory the
 * complete source set BEFORE calling activateVerifiedSources. A digest proves
 * bytes, not a remote fence or permission. Restore of an older database still
 * requires the existing external-effects reconciliation gate.
 */
export class SqliteMutationReceiptStore implements MutationReceiptStore {
  private readonly binding: ReceiptSourceBinding;
  private verifiedAuthority: string | undefined;

  constructor(
    private readonly ledger: SqliteReleaseLedger,
    private readonly native: NativeReceiptContract,
    binding: ReceiptSourceBinding,
  ) {
    this.binding = normalizedBinding(binding);
  }

  /** Import exact historical bytes atomically. This NEVER activates admission. */
  importSnapshot(snapshot: Snapshot, manifest: { readonly count: number; readonly digest: string }) {
    if (!snapshot || snapshot.layout !== "external" || !receiptSnapshotMatchesBinding(this.binding, snapshot.workspaceId) ||
        (this.binding.historicalWorkspaceDigest !== undefined && manifest.count === 0) || snapshot.digest !== manifest.digest) blocked();
    return this.ledger.transaction(() => {
      const existing = this.source();
      if (existing && (existing.binding_json !== JSON.stringify(this.binding) ||
          existing.namespace !== snapshot.namespace || existing.digest !== manifest.digest ||
          existing.receipt_count !== manifest.count)) blocked();
      if (!existing) {
        if (this.authority()) blocked();
        this.ledger.run(
          "INSERT INTO mutation_receipt_sources VALUES (?, ?, ?, ?, ?, ?, ?)",
          [...this.scope(), JSON.stringify(this.binding), snapshot.namespace, manifest.digest, manifest.count],
        );
      }
      const summary = this.native.verifyMutationReceiptSnapshot(snapshot.files, {
        workspaceId: snapshot.workspaceId, namespace: snapshot.namespace, count: manifest.count, digest: manifest.digest,
      }, (receipt, _slot, file) => {
        if (receipt.state === "executing" || !this.matchesReceiptWorkspace(receipt, this.binding, true)) blocked();
        if (!existing) this.insert(receipt, file.content, true);
      });
      // Repeated import is safe only if all stored historical bytes still agree.
      this.verifySource(this.source()!);
      return { ...summary, inserted: existing ? 0 : summary.count, repeated: existing ? summary.count : 0 };
    });
  }

  /** Internal CAS, not an authorization API. Expected sources come exclusively
   * from independently authenticated, fenced materializations. An incomplete
   * or changed set (including a missing Windows source) cannot activate.
   */
  activateVerifiedSources(expected: readonly ExpectedSource[], operation?: TimedActivationOperation) {
    if (operation && (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(operation.operationId) ||
        !SHA.test(operation.approvalSha) || !Number.isSafeInteger(operation.expiresAtMs) ||
        typeof operation.now !== "function")) blocked();
    function assertFresh() {
      if (!operation) return;
      const time = operation.now();
      if (!Number.isSafeInteger(time) || time < 0 || time >= operation.expiresAtMs) blocked();
    }
    return this.ledger.transaction(() => {
      const sources = this.sources();
      if (!Array.isArray(expected) || expected.length === 0 || expected.length !== sources.length ||
          expected.length > 100) blocked();
      const bindings = new Map<string, ExpectedSource>();
      for (const item of expected) {
        const binding = normalizedBinding(item.binding);
        if (binding.ownerScope !== this.binding.ownerScope || binding.repositoryId !== this.binding.repositoryId ||
            binding.canonicalRepository !== this.binding.canonicalRepository || !SHA.test(item.digest) ||
            bindings.has(binding.materializationId)) blocked();
        bindings.set(binding.materializationId, { binding, digest: item.digest });
      }
      for (const source of sources) {
        const item = bindings.get(source.materialization_id);
        if (!item || JSON.stringify(item.binding) !== source.binding_json || item.digest !== source.digest) blocked();
        this.verifySource(source);
      }
      if (this.source()?.binding_json !== JSON.stringify(this.binding)) blocked();
      const sourceSetSha = this.sourceSetSha(sources);
      const current = this.authority();
      if (current !== undefined) {
        const recorded = this.activationOperation();
        if (current !== sourceSetSha || (recorded && !operation) ||
            (operation && (!recorded || recorded.operation_id !== operation.operationId ||
              recorded.approval_sha !== operation.approvalSha || recorded.source_set_sha !== sourceSetSha))) blocked();
        return { activated: false, sourceSetSha };
      }
      if (this.activationOperation()) blocked();
      assertFresh();
      this.ledger.run("INSERT INTO mutation_receipt_authorities VALUES (?, ?, ?)", [...this.repository(), sourceSetSha]);
      if (operation) this.ledger.run("INSERT INTO mutation_receipt_activation_operations VALUES (?, ?, ?, ?, ?)",
        [...this.repository(), operation.operationId, operation.approvalSha, sourceSetSha]);
      // A deadline crossed by the writes must roll back both rows before commit.
      assertFresh();
      return { activated: true, sourceSetSha };
    });
  }

  /** Read-only reconciliation of an uncertain activation. Absence is not
   * permission to release the admission hold or to retry activation. */
  observeActivation(operationId: string) {
    return this.ledger.transaction(() => {
      const recorded = this.activationOperation();
      const current = this.authority();
      if (!recorded && !current) return { state: "absent" as const };
      if (!recorded || recorded.operation_id !== operationId || current !== recorded.source_set_sha) blocked();
      const sources = this.sources();
      if (this.sourceSetSha(sources) !== current) blocked();
      for (const source of sources) this.verifySource(source);
      return { state: "committed" as const, sourceSetSha: current, approvalSha: recorded.approval_sha };
    });
  }

  private activationOperation() {
    return this.ledger.get<{ operation_id: string; approval_sha: string; source_set_sha: string }>(
      "SELECT * FROM mutation_receipt_activation_operations WHERE owner_scope = ? AND repository_id = ?", this.repository());
  }

  async get(idempotencyKey: string): Promise<MutationReceipt | undefined> {
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.length > 512) blocked();
    return this.ledger.transaction(() => {
      this.assertActive();
      const row = this.receipt(hash(idempotencyKey));
      if (!row) return undefined;
      const receipt = this.decode(row, this.binding);
      if (receipt.identity.idempotencyKey !== idempotencyKey || receipt.identity.workspaceId !== this.binding.workspaceId) blocked();
      return receipt;
    });
  }

  async reserve(identity: MutationReceiptIdentity): Promise<MutationReceiptReservation> {
    const parsed = this.checkIdentity(identity);
    return this.ledger.transaction(() => {
      this.assertActive();
      const keySha = hash(parsed.idempotencyKey);
      const existing = this.receipt(keySha);
      if (existing) {
        const receipt = this.decode(existing, this.binding);
        if (receipt.identity.workspaceId !== this.binding.workspaceId) blocked();
        return this.native.reserveMutationReceipt(receipt, parsed);
      }
      // This query, conflict check and durable reservation share BEGIN IMMEDIATE.
      // Include matching keys in other materializations, even completed ones,
      // without disclosing or reassigning another materialization's receipt.
      const pending = this.ledger.all<ReceiptRow & { binding_json: string }>(
        `SELECT r.*, s.binding_json FROM mutation_receipts r
         JOIN mutation_receipt_sources s USING (owner_scope, repository_id, materialization_id)
         WHERE r.owner_scope = ? AND r.repository_id = ? AND (r.state != 'completed' OR r.key_sha = ?)`,
        [...this.repository(), keySha],
      );
      for (const row of pending) {
        const source = this.parseBinding(row.binding_json, row.materialization_id);
        const receipt = this.decode(row, source);
        if (conflicts(receipt.identity, source, parsed, this.binding)) blocked();
      }
      const reservation = this.native.reserveMutationReceipt(undefined, parsed);
      this.insert(reservation.receipt, this.encode(reservation.receipt), false);
      return reservation;
    });
  }

  async markExecuting(identity: MutationReceiptIdentity): Promise<MutationReceipt> {
    return this.transition(identity, (previous, parsed) => this.native.markMutationReceiptExecuting(previous, parsed));
  }
  async markReconciliationRequired(identity: MutationReceiptIdentity): Promise<MutationReceipt> {
    return this.transition(identity, (previous, parsed) => this.native.markMutationReceiptReconciliationRequired(previous, parsed));
  }
  async markCompleted(identity: MutationReceiptIdentity, result: unknown): Promise<MutationReceipt> {
    return this.transition(identity, (previous, parsed) => this.native.markMutationReceiptCompleted(previous, parsed, result));
  }

  private transition(identity: MutationReceiptIdentity, apply: (previous: MutationReceipt, parsed: MutationReceiptIdentity) => MutationReceipt): MutationReceipt {
    const parsed = this.checkIdentity(identity);
    return this.ledger.transaction(() => {
      this.assertActive();
      const key = hash(parsed.idempotencyKey);
      const row = this.receipt(key);
      if (!row || row.historical !== 0) blocked();
      const before = this.decode(row, this.binding);
      const receipt = apply(before, parsed);
      if (receipt.state !== before.state) {
        const payload = this.encode(receipt);
        this.ledger.run(
          `UPDATE mutation_receipts SET payload = ?, payload_sha = ?, state = ?
           WHERE owner_scope = ? AND repository_id = ? AND materialization_id = ? AND key_sha = ?`,
          [payload, hash(payload), receipt.state, ...this.scope(), key],
        );
        this.event(key, receipt.state);
      }
      return receipt;
    });
  }

  private checkIdentity(identity: MutationReceiptIdentity): MutationReceiptIdentity {
    const parsed = this.native.mutationReceiptIdentitySchema.parse(identity);
    if (parsed.workspaceId !== this.binding.workspaceId) blocked();
    if (parsed.operation.startsWith("github_") &&
        /^github:([^:]+)(?=:|$)/u.exec(parsed.targetResource)?.[1]?.toLowerCase() !== this.binding.canonicalRepository) blocked();
    if (parsed.operation.startsWith("git_") &&
        !parsed.targetResource.startsWith("git:" + this.binding.workspaceId + ":")) blocked();
    return parsed;
  }

  private encode(receipt: MutationReceipt): Buffer {
    const payload = Buffer.from(JSON.stringify(this.native.parseMutationReceipt(receipt)) + "\n");
    if (payload.length > 512 * 1024) blocked();
    return payload;
  }

  private matchesReceiptWorkspace(receipt: MutationReceipt, binding: ReceiptSourceBinding, historical: boolean): boolean {
    const identity = receipt.identity;
    if (!historical || binding.historicalWorkspaceDigest === undefined) return identity.workspaceId === binding.workspaceId;
    if (!receiptSnapshotMatchesBinding(binding, identity.workspaceId)) return false;
    if (identity.operation.startsWith("github_") &&
        /^github:([^:]+)(?=:|$)/u.exec(identity.targetResource)?.[1]?.toLowerCase() !== binding.canonicalRepository) return false;
    return !(identity.operation.startsWith("git_") && identity.targetResource.startsWith("git:") &&
      !identity.targetResource.startsWith("git:" + identity.workspaceId + ":"));
  }

  private decode(row: ReceiptRow, binding: ReceiptSourceBinding): MutationReceipt {
    if (!(row.payload instanceof Uint8Array) || row.payload.length > 512 * 1024 ||
        hash(row.payload) !== row.payload_sha || (row.historical !== 0 && row.historical !== 1)) blocked();
    let receipt: MutationReceipt;
    try {
      receipt = this.native.parseMutationReceipt(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(row.payload)));
    } catch { return blocked(); }
    if (!this.matchesReceiptWorkspace(receipt, binding, row.historical === 1) || hash(receipt.identity.idempotencyKey) !== row.key_sha ||
        receipt.state !== row.state || (row.historical === 1 && receipt.state === "executing")) blocked();
    return receipt;
  }

  private insert(receipt: MutationReceipt, payload: Uint8Array, historical: boolean): void {
    const key = hash(receipt.identity.idempotencyKey);
    this.ledger.run(
      "INSERT INTO mutation_receipts VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [...this.scope(), key, payload, hash(payload), receipt.state, historical ? 1 : 0],
    );
    if (!historical) this.event(key, receipt.state);
  }

  private event(key: string, state: MutationReceipt["state"]): void {
    this.ledger.run(
      `INSERT INTO mutation_receipt_events (owner_scope, repository_id, materialization_id, key_sha, state, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?)`, [...this.scope(), key, state, new Date().toISOString()],
    );
  }

  private repository(): [string, string] {
    return [this.binding.ownerScope, this.binding.repositoryId];
  }
  private scope(): [string, string, string] {
    return [...this.repository(), this.binding.materializationId];
  }
  private source(): SourceRow | undefined {
    return this.ledger.get<SourceRow>(
      "SELECT * FROM mutation_receipt_sources WHERE owner_scope = ? AND repository_id = ? AND materialization_id = ?", this.scope());
  }
  private sources(): SourceRow[] {
    return this.ledger.all<SourceRow>(
      "SELECT * FROM mutation_receipt_sources WHERE owner_scope = ? AND repository_id = ? ORDER BY materialization_id", this.repository());
  }
  private authority(): string | undefined {
    return this.ledger.get<{ source_set_sha: string }>(
      "SELECT source_set_sha FROM mutation_receipt_authorities WHERE owner_scope = ? AND repository_id = ?", this.repository())?.source_set_sha;
  }
  private receipt(key: string): ReceiptRow | undefined {
    return this.ledger.get<ReceiptRow>(
      "SELECT * FROM mutation_receipts WHERE owner_scope = ? AND repository_id = ? AND materialization_id = ? AND key_sha = ?",
      [...this.scope(), key]);
  }

  private parseBinding(json: string, materialization: string): ReceiptSourceBinding {
    const binding = normalizedBinding(JSON.parse(json) as ReceiptSourceBinding);
    if (JSON.stringify(binding) !== json || binding.ownerScope !== this.binding.ownerScope ||
        binding.repositoryId !== this.binding.repositoryId || binding.materializationId !== materialization ||
        binding.canonicalRepository !== this.binding.canonicalRepository) blocked();
    return binding;
  }

  private sourceSetSha(sources: readonly SourceRow[]): string {
    return hash(JSON.stringify(sources.map(s => [s.binding_json, s.namespace, s.digest, s.receipt_count])));
  }

  private verifySource(source: SourceRow): void {
    const binding = this.parseBinding(source.binding_json, source.materialization_id);
    const rows = this.ledger.all<ReceiptRow>(
      `SELECT * FROM mutation_receipts WHERE owner_scope = ? AND repository_id = ? AND materialization_id = ?
       AND historical = 1 ORDER BY key_sha`, [...this.repository(), source.materialization_id]);
    let historicalWorkspaceId: string | undefined;
    const files = rows.map(row => {
      const receipt = this.decode(row, binding);
      if (historicalWorkspaceId !== undefined && receipt.identity.workspaceId !== historicalWorkspaceId) blocked();
      historicalWorkspaceId = receipt.identity.workspaceId;
      return { name: row.key_sha + ".json", content: Buffer.from(row.payload) };
    });
    if (binding.historicalWorkspaceDigest !== undefined && historicalWorkspaceId === undefined) blocked();
    this.native.verifyMutationReceiptSnapshot(files, {
      workspaceId: historicalWorkspaceId ?? binding.workspaceId, namespace: source.namespace, count: source.receipt_count, digest: source.digest,
    });
  }

  private assertActive(): void {
    const current = this.authority();
    const source = this.source();
    if (!current || !source || source.binding_json !== JSON.stringify(this.binding)) blocked();
    const sources = this.sources();
    if (this.sourceSetSha(sources) !== current) blocked();
    // Immutable source/receipt rows and activation guards prevent later changes.
    // Revalidate all imported bytes on opening a fresh admission adapter.
    if (this.verifiedAuthority !== current) {
      for (const source of sources) this.verifySource(source);
      this.verifiedAuthority = current;
    }
  }
}
