import { createHash, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import type { MutationReceiptSnapshotFile, MutationReceiptSnapshotManifest, ReceiptSnapshotPageInput } from "@vs-code-gpt/shared";
import { fail } from "./errors.js";
import { validateReceiptQuiescenceEvidence, type ReceiptQuiescenceReader, type ReceiptQuiescenceRequest, type ReceiptQuiescenceSource, type ReceiptEffectObservation } from "./receipt-quiescence.js";
import type { SqliteReleaseLedger } from "./storage/sqlite-release-ledger.js";
import { SqliteMutationReceiptStore, receiptSnapshotMatchesBinding, type NativeReceiptContract, type ReceiptSourceBinding } from "./storage/sqlite-mutation-receipt-store.js";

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
  readonly withActivationGate: (operationId: string, activate: () => Promise<ActivationResult>, recheck: () => Promise<void>) => Promise<ActivationResult>;
  readonly readQuiescence: ReceiptQuiescenceReader;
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
  if (!UUID.test(operationId) || !scope.authenticatedActorId || typeof authority.withActivationGate !== "function" ||
      typeof authority.readQuiescence !== "function") blocked();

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
        canonicalRepository: binding.canonicalRepository.toLowerCase(),
        ...(binding.historicalWorkspaceDigest === undefined ? {} : { historicalWorkspaceDigest: binding.historicalWorkspaceDigest }) }, digest: source.digest };
    }).sort((left: ApprovedSource,right: ApprovedSource) => left.binding.materializationId.localeCompare(right.binding.materializationId));
    return { ...scope, operationId, inventoryRevision:value.inventoryRevision,
      expiresAtMs:value.expiresAtMs, effectsQuiescent:true, sources };
  }

  const approval = await approved();
  const verified: { source: ApprovedSource; snapshot: FencedSnapshot; count: number }[] = [];
  let budget = 32 * 1024 * 1024;
  const quiescenceSources: ReceiptQuiescenceSource[] = [];
  for (const source of approval.sources) {
    let snapshot: FencedSnapshot | undefined;
    try { snapshot = await authority.readFencedSnapshot({...source.binding},source.digest); }
    catch { return blocked(); }
    if (!snapshot || snapshot.layout !== "external" || !receiptSnapshotMatchesBinding(source.binding, snapshot.workspaceId) ||
        (source.binding.historicalWorkspaceDigest !== undefined && snapshot.files?.length === 0) ||
        snapshot.digest !== source.digest || !Array.isArray(snapshot.files) || snapshot.files.length > 10_000) blocked();
    const files = snapshot.files.map((file: MutationReceiptSnapshotFile) => {
      if (!Buffer.isBuffer(file.content) || file.content.length > budget) blocked();
      budget -= file.content.length;
      return { name:file.name, content:Buffer.from(file.content) };
    });
    const exact = { workspaceId:snapshot.workspaceId, layout:snapshot.layout, namespace:snapshot.namespace,
      digest:snapshot.digest, files };
    const count = files.length;
    const effects: ReceiptEffectObservation[] = [];
    const summary = native.verifyMutationReceiptSnapshot(files,{...exact,count}, (receipt,_slot,file) => {
      // Completed dispatches may still have asynchronous downstream effects.
      // Give the independent verifier coverage of every receipt, not just pending entries.
      effects.push({receiptSha:createHash("sha256").update(file.content).digest("hex"),
        operation:receipt.identity.operation,state:receipt.state});
    });
    if (summary.counts.executing !== 0 || effects.length !== count) blocked();
    quiescenceSources.push({materializationId:source.binding.materializationId,hostId:source.binding.hostId,
      workspaceId:source.binding.workspaceId,digest:source.digest,count,effects});
    verified.push({ source,snapshot:exact,count });
  }
  const request: ReceiptQuiescenceRequest = {
    operationId, ownerScope:scope.ownerScope,repositoryId:scope.repositoryId,inventoryRevision:approval.inventoryRevision,
    approvalSha:createHash("sha256").update(JSON.stringify(approval)).digest("hex"),
    approvalExpiresAtMs:approval.expiresAtMs,sources:quiescenceSources,
  };
  async function readProof() {
    try {
      const value=await authority.readQuiescence(structuredClone(request));
      const proof=validateReceiptQuiescenceEvidence(value,request,now());
      if (!proof) return blocked();
      return proof;
    } catch { return blocked(); }
  }
  const proof=await readProof();
  async function recheck() {
    if (JSON.stringify(await approved()) !== JSON.stringify(approval) ||
        JSON.stringify(await readProof()) !== JSON.stringify(proof) ||
        approval.expiresAtMs <= now() || proof.expiresAtMs <= now()) blocked();
  }
  return authority.withActivationGate(operationId, async () => {
    await recheck();

    // Imports remain inert; the activation transaction must still check time after this synchronous work.
    for (const {source,snapshot,count} of verified) {
      new SqliteMutationReceiptStore(ledger,native,source.binding)
        .importSnapshot(snapshot,{count,digest:source.digest});
    }
    return new SqliteMutationReceiptStore(ledger,native,approval.sources[0]!.binding)
      .activateVerifiedSources(approval.sources, {
        operationId,
        approvalSha: createHash("sha256").update(JSON.stringify([approval,proof])).digest("hex"),
        expiresAtMs: Math.min(approval.expiresAtMs, proof.expiresAtMs),
        now,
      });
  }, recheck);
}

type Admission = { repositoryId: string; operationId: string; inventoryRevision: string;
  sources: readonly { materializationId: string; digest: string }[] };
type Materialization = { id: string; userId: string; repositoryId: string; deviceId?: string;
  runtimeId?: string; workspaceId: string; path: string; platform: string };
type Observation = { materializationId: string; inventoryRevision: string; digest: string; count: number };
type PageRequest = Omit<ReceiptSnapshotPageInput, "workspaceId" | "materializationPath" | "canonicalRepository">;
type Hold = { phase: "held" | "activation_started" | "cancelled";
  inventory: { revision: string; materializations: readonly Materialization[] } | null };
type PrivateNative = NativeReceiptContract & Pick<typeof import("@vs-code-gpt/shared"), "receiveReceiptSnapshot">;

/** Private enrolled ports, never public MCP arguments or release delivery scopes. */
export interface PrivateReceiptMigrationPorts {
  readApproval(operationId: string): Promise<ReceiptMigrationApproval | undefined>;
  readQuiescence: ReceiptQuiescenceReader;
  inspectHold(input: Admission): Promise<Hold | null>;
  verifySources(input: Admission): Promise<readonly Observation[] | null>;
  readPage(input: PageRequest): Promise<unknown>;
  beginActivation(input: Admission): Promise<boolean>;
  now?: () => number;
}

/** Connect the complete held inventory to the recipient-bound encrypted reader.
 * No enrollment or network route is granted by this composition. Once intent
 * is uncertain, observe the SQLite operation instead of retrying this call. */
export async function activatePrivateReceiptMigration(ledger: SqliteReleaseLedger, native: PrivateNative,
  principal: ReceiptMigrationPrincipal, operationId: string, ports: PrivateReceiptMigrationPorts, enrolledRecipient?: KeyObject) {
  const ownerId = principal.ownerScope.slice(5);
  if (!principal.ownerScope.startsWith("user:") || !ownerId) blocked();
  let approval: ReceiptMigrationApproval | undefined;
  let admission: Admission | undefined;
  let inventory: readonly Materialization[] | undefined;
  let counts: Map<string, number> | undefined;
  let phase: Hold["phase"] = "held";
  const privateKey = enrolledRecipient ?? generateKeyPairSync("rsa", { modulusLength: 3072 }).privateKey;
  if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "rsa" ||
      privateKey.asymmetricKeyDetails?.modulusLength !== 3072 ||
      privateKey.asymmetricKeyDetails.publicExponent !== 65537n) blocked();
  const recipientKey = createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64");
  const now = ports.now ?? Date.now;

  async function checkHold() {
    if (!admission || !approval) return blocked();
    const state = await ports.inspectHold(admission);
    if (state?.phase !== phase || state.inventory?.revision !== admission.inventoryRevision ||
        state.inventory.materializations.length !== approval.sources.length) blocked();
    const items = state.inventory.materializations.map(item => ({ ...item })).sort((a,b) => a.id.localeCompare(b.id));
    if (new Set(items.map(item => item.id)).size !== items.length) blocked();
    for (const { binding } of approval.sources) {
      const item = items.find(row => row.id === binding.materializationId);
      // Windows and historical aliases have no durable attributed proof today.
      if (!item || item.userId !== ownerId || item.repositoryId !== principal.repositoryId ||
          (item.deviceId ?? item.runtimeId) !== binding.hostId || item.workspaceId !== binding.workspaceId ||
          item.platform !== "linux" || binding.source !== "oracle" || binding.historicalWorkspaceDigest !== undefined ||
          !item.path || binding.ownerScope !== principal.ownerScope || binding.repositoryId !== principal.repositoryId) blocked();
    }
    if (inventory && JSON.stringify(items) !== JSON.stringify(inventory)) blocked();
    inventory = items;
  }
  async function verifyAll() {
    if (!admission) return blocked();
    const observations = await ports.verifySources(admission);
    if (!observations || observations.length !== admission.sources.length) blocked();
    const current = new Map<string, number>();
    for (const observed of observations) {
      const expected = admission.sources.find(source => source.materializationId === observed.materializationId);
      if (!expected || current.has(observed.materializationId) || observed.digest !== expected.digest ||
          observed.inventoryRevision !== admission.inventoryRevision ||
          !Number.isSafeInteger(observed.count) || observed.count < 0 || observed.count > 10_000 ||
          (counts && counts.get(observed.materializationId) !== observed.count)) blocked();
      current.set(observed.materializationId, observed.count);
    }
    counts = current;
    await checkHold();
  }

  return activateAuthenticatedReceiptSources(ledger, native, principal, operationId, {
    now,
    readQuiescence: request => ports.readQuiescence(request),
    readApproval: async id => {
      const current = await ports.readApproval(id);
      if (!current || current.operationId !== operationId || current.ownerScope !== principal.ownerScope ||
          current.repositoryId !== principal.repositoryId || current.authenticatedActorId !== principal.authenticatedActorId ||
          !SHA.test(current.inventoryRevision) || current.effectsQuiescent !== true ||
          current.expiresAtMs <= now() || !Array.isArray(current.sources) ||
          current.sources.length === 0 || current.sources.length > 100) return blocked();
      const copy = structuredClone(current);
      if (!approval) {
        approval = copy;
        admission = { repositoryId: principal.repositoryId, operationId, inventoryRevision: copy.inventoryRevision,
          sources: copy.sources.map(source => ({ materializationId: source.binding.materializationId, digest: source.digest })) };
        if (new Set(admission.sources.map(source => source.materializationId)).size !== admission.sources.length ||
            admission.sources.some(source => !SHA.test(source.digest))) return blocked();
        await checkHold();
        await verifyAll();
      } else if (JSON.stringify(copy) !== JSON.stringify(approval)) return blocked();
      else await checkHold();
      return copy;
    },
    readFencedSnapshot: async (binding, digest) => {
      if (!admission || !inventory || phase !== "held") return blocked();
      const item = inventory.find(row => row.id === binding.materializationId);
      if (!item || !admission.sources.some(source => source.materializationId === item.id && source.digest === digest)) return blocked();
      const snapshot = await native.receiveReceiptSnapshot({
        operationId, repositoryId: admission.repositoryId, inventoryRevision: admission.inventoryRevision,
        materializationId: item.id, workspaceId: item.workspaceId, materializationPath: item.path,
        canonicalRepository: binding.canonicalRepository, digest, layout: "external", recipientKey,
      }, ownerId, privateKey, async input => {
        const { workspaceId: _workspace, materializationPath: _path, canonicalRepository: _repo, ...request } = input;
        return ports.readPage(request);
      });
      if (snapshot.layout !== "external" || snapshot.files.length !== counts?.get(item.id)) return blocked();
      return snapshot;
    },
    withActivationGate: async (id, activate, recheck) => {
      if (!admission || !approval || id !== operationId) return blocked();
      await verifyAll();
      const fresh = await ports.readApproval(id);
      if (!fresh || JSON.stringify(fresh) !== JSON.stringify(approval) || fresh.expiresAtMs <= now()) return blocked();
      await recheck();
      if (!await ports.beginActivation(admission)) return blocked();
      phase = "activation_started";
      await checkHold();
      return activate();
    },
  });
}
