import type { MutationReceiptSnapshotFile, MutationReceiptSnapshotManifest } from "@vs-code-gpt/shared";
import { fail } from "./errors.js";
import type { SqliteReleaseLedger } from "./storage/sqlite-release-ledger.js";
import { SqliteMutationReceiptStore, type NativeReceiptContract, type ReceiptSourceBinding } from "./storage/sqlite-mutation-receipt-store.js";

interface ReceiptMigrationPrincipal {
  readonly ownerScope: string;
  readonly repositoryId: string;
  readonly authenticatedActorId: string;
}
interface ApprovedSource {
  readonly binding: ReceiptSourceBinding;
  readonly digest: string;
}
interface ReceiptMigrationApproval extends ReceiptMigrationPrincipal {
  readonly operationId: string;
  readonly inventoryRevision: string;
  readonly expiresAtMs: number;
  readonly effectsQuiescent: boolean;
  readonly sources: readonly ApprovedSource[];
}
interface FencedSnapshot extends Omit<MutationReceiptSnapshotManifest, "count"> {
  readonly layout: "legacy" | "external";
  readonly files: readonly MutationReceiptSnapshotFile[];
}
/** Trusted host ports, NOT arguments to a remote/public tool. The approval
 * reader must independently authenticate the caller, verify the complete
 * registered materialization set at its revision and prove quiescence of
 * external effects. The snapshot reader must observe the durable fence on
 * that exact authenticated host (not create it, or substitute a plain snapshot).
 * Until those ports are enrolled, no production activation is wired. */
type ActivationResult = { activated: boolean; sourceSetSha: string };
interface ReceiptMigrationAuthority {
  /** Hold the independent inventory/admission fence throughout the callback.
   * A fresh read by itself cannot prevent a materialization from joining or
   * resuming an old writer concurrently. Refuse if exclusivity is unavailable. */
  readonly withActivationGate: (operationId: string, activate: () => Promise<ActivationResult>) => Promise<ActivationResult>;
  readonly readApproval: (operationId: string) => Promise<ReceiptMigrationApproval | undefined>;
  readonly readFencedSnapshot: (binding: ReceiptSourceBinding, digest: string) => Promise<FencedSnapshot | undefined>;
  readonly now?: () => number;
}

const SHA = /^[a-f0-9]{64}$/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
function blocked(): never {
  return fail("RECONCILIATION_REQUIRED", "Receipt migration authority or fence is unavailable or changed.");
}

/** One-way activation for an already independently fenced source set.
 * No retirement, effect execution, fallback store or permission elevation.
 * The authenticated principal comes from the trusted host, not request JSON.
 * Re-read the exact approval after all asynchronous reads; imports remain
 * inert until the existing ledger CAS activates the complete verified set. */
export async function activateAuthenticatedReceiptSources(
  ledger: SqliteReleaseLedger,
  native: NativeReceiptContract,
  principal: ReceiptMigrationPrincipal,
  operationId: string,
  authority: ReceiptMigrationAuthority,
): Promise<{ activated: boolean; sourceSetSha: string }> {
  const scope = { ...principal };
  const now = authority.now ?? Date.now;
  if (!UUID.test(operationId) || !scope.authenticatedActorId || typeof authority.withActivationGate !== "function") blocked();

  async function approved(): Promise<ReceiptMigrationApproval> {
    let value: ReceiptMigrationApproval | undefined;
    try { value = await authority.readApproval(operationId); } catch { return blocked(); }
    const time = now();
    if (!value || value.operationId !== operationId ||
        value.authenticatedActorId !== scope.authenticatedActorId ||
        value.ownerScope !== scope.ownerScope || value.repositoryId !== scope.repositoryId ||
        typeof value.inventoryRevision !== "string" || !value.inventoryRevision ||
        !Number.isSafeInteger(value.expiresAtMs) || !Number.isSafeInteger(time) ||
        value.expiresAtMs <= time || value.effectsQuiescent !== true ||
        !Array.isArray(value.sources) || value.sources.length === 0 || value.sources.length > 100) blocked();
    const seen = new Set<string>();
    const hosts = new Set<string>();
    const canonical = value.sources[0]?.binding?.canonicalRepository?.toLowerCase();
    const sources = value.sources.map((source: ApprovedSource) => {
      const binding = source?.binding;
      if (!binding || binding.ownerScope !== scope.ownerScope || binding.repositoryId !== scope.repositoryId ||
          typeof binding.canonicalRepository !== "string" || binding.canonicalRepository.toLowerCase() !== canonical ||
          !SHA.test(source.digest) || seen.has(binding.materializationId) ||
          hosts.has(JSON.stringify([binding.hostId,binding.workspaceId]))) blocked();
      seen.add(binding.materializationId);
      hosts.add(JSON.stringify([binding.hostId,binding.workspaceId]));
      new SqliteMutationReceiptStore(ledger,native,binding);
      return { binding: { ownerScope: binding.ownerScope, repositoryId: binding.repositoryId,
        materializationId: binding.materializationId, hostId: binding.hostId,
        workspaceId: binding.workspaceId, source: binding.source,
        canonicalRepository: binding.canonicalRepository.toLowerCase() }, digest: source.digest };
    }).sort((left: ApprovedSource,right: ApprovedSource) => left.binding.materializationId.localeCompare(right.binding.materializationId));
    return { ...scope, operationId, inventoryRevision:value.inventoryRevision,
      expiresAtMs:value.expiresAtMs, effectsQuiescent:true, sources };
  }

  const approval = await approved();
  const verified: { source: ApprovedSource; snapshot: FencedSnapshot; count: number }[] = [];
  let budget = 32 * 1024 * 1024;
  for (const source of approval.sources) {
    let snapshot: FencedSnapshot | undefined;
    try { snapshot = await authority.readFencedSnapshot({...source.binding},source.digest); }
    catch { return blocked(); }
    if (!snapshot || snapshot.layout !== "external" || snapshot.workspaceId !== source.binding.workspaceId ||
        snapshot.digest !== source.digest || !Array.isArray(snapshot.files) || snapshot.files.length > 10_000) blocked();
    const files = snapshot.files.map((file: MutationReceiptSnapshotFile) => {
      if (!Buffer.isBuffer(file.content) || file.content.length > budget) blocked();
      budget -= file.content.length;
      return { name:file.name, content:Buffer.from(file.content) };
    });
    const exact = { workspaceId:snapshot.workspaceId, layout:snapshot.layout, namespace:snapshot.namespace,
      digest:snapshot.digest, files };
    const count = files.length;
    const summary = native.verifyMutationReceiptSnapshot(files,{...exact,count});
    if (summary.counts.executing !== 0) blocked();
    verified.push({ source,snapshot:exact,count });
  }
  return authority.withActivationGate(operationId, async () => {
    if (JSON.stringify(await approved()) !== JSON.stringify(approval)) blocked();

    // No await between the final authority check and synchronous SQLite writes.
    for (const {source,snapshot,count} of verified) {
      new SqliteMutationReceiptStore(ledger,native,source.binding)
        .importSnapshot(snapshot,{count,digest:source.digest});
    }
    return new SqliteMutationReceiptStore(ledger,native,approval.sources[0]!.binding)
      .activateVerifiedSources(approval.sources);
  });
}
