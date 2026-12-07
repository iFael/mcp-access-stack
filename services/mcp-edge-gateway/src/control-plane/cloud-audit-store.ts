import { parseCompanionAuditEntry, type CompanionAuditBatchMessage, type CompanionAuditEntry } from "@mcp-access-stack/edge-protocol";

const MAX_BATCHES_PER_USER = 512;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
const INDEX_PREFIX = "cloud-audit-index:v1:";
const BATCH_PREFIX = "cloud-audit:v1:";

export interface CloudAuditStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  transaction<T>(callback: (txn: CloudAuditTransaction) => Promise<T>): Promise<T>;
}
export type CloudAuditTransaction = Pick<CloudAuditStorage, "get" | "put" | "delete">;

export type CloudAuditRecord = {
  deviceId: string;
  receivedAt: string;
  dropped: number;
  entries: CompanionAuditEntry[];
};

type IndexItem = { key: string; time: number };

export type ReceiptOriginCandidate = {
  state: "candidate";
  workspaceDigest: string;
  operationTargetDigest: string;
  canonicalRepository: string;
  repositoryTarget: "matching" | "divergent" | "unproven";
};
export type ReceiptOriginProbe = ReceiptOriginCandidate |
  { state: "no_eligible_receipt" | "scope_unresolved" | "unavailable" };
export type ReceiptOriginEvidence =
  | { status: "verified"; reason: "historical_scope_match" }
  | { status: "ambiguous"; reason: "conflicting_evidence" }
  | { status: "unavailable"; reason: "unsupported_or_unavailable" }
  | { status: "insufficient"; reason: "no_eligible_receipt" | "scope_unresolved" |
      "device_mismatch" | "repository_mismatch" | "repository_binding_unproven" |
      "history_missing_or_expired" | "audit_incomplete" };

const digestPattern = /^[a-f0-9]{64}$/u;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

/** The internal relay is untrusted until this exact bounded projection parses. */
export function parseReceiptOriginProbe(value: unknown): ReceiptOriginProbe | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const probe = value as Record<string, unknown>;
  const keys = Object.keys(probe).sort().join(",");
  if (probe.state === "no_eligible_receipt" || probe.state === "scope_unresolved" || probe.state === "unavailable") {
    return keys === "state" ? { state: probe.state } : null;
  }
  if (probe.state !== "candidate" ||
      keys !== "canonicalRepository,operationTargetDigest,repositoryTarget,state,workspaceDigest" ||
      typeof probe.workspaceDigest !== "string" || !digestPattern.test(probe.workspaceDigest) ||
      typeof probe.operationTargetDigest !== "string" || !digestPattern.test(probe.operationTargetDigest) ||
      typeof probe.canonicalRepository !== "string" || probe.canonicalRepository.length > 200 ||
      !repositoryPattern.test(probe.canonicalRepository) ||
      (probe.repositoryTarget !== "matching" && probe.repositoryTarget !== "divergent" &&
       probe.repositoryTarget !== "unproven")) return null;
  return {
    state: "candidate", workspaceDigest: probe.workspaceDigest,
    operationTargetDigest: probe.operationTargetDigest,
    canonicalRepository: probe.canonicalRepository, repositoryTarget: probe.repositoryTarget,
  };
}

async function originDigest(parts: string[]): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts)));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

function auditRepository(entry: CompanionAuditEntry): string | undefined {
  if (!entry.sourceControlCapability?.startsWith("github.") ||
      (entry.idempotencyOutcome !== undefined &&
       entry.idempotencyOutcome !== "executed" && entry.idempotencyOutcome !== "completed_replay")) return undefined;
  return /^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?=:|$)/u
    .exec(entry.targetResource ?? "")?.[1]?.toLowerCase();
}

export function receiptOriginRepositoryMatches(remoteUrls: readonly string[] | undefined, canonical: string): boolean {
  // Older repository records can have no stored remotes. The authenticated
  // current materialization's canonical Git origin supplies the current scope.
  // A recorded remote must agree; never infer identity from a display name.
  if (!remoteUrls?.length) return true;
  const repositories = new Set<string>();
  for (const remote of remoteUrls) {
    const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/iu.exec(remote);
    // Every recorded remote must agree; an unparseable or non-GitHub remote
    // cannot silently disappear from the identity check.
    if (!match) return false;
    repositories.add((match[1] + "/" + match[2]).toLowerCase());
  }
  return repositories.size === 1 && repositories.has(canonical.toLowerCase());
}

/** Only the authenticated WebSocket attachment supplies the user and device IDs. */
export class CloudAuditStore {
  constructor(private readonly storage: CloudAuditStorage) {}

  async append(
    userId: string,
    deviceId: string,
    batch: CompanionAuditBatchMessage,
  ): Promise<void> {
    const key = `${BATCH_PREFIX}${userId}:${deviceId}:${batch.batchId}`;
    const indexKey = INDEX_PREFIX + userId;
    await this.storage.transaction(async (txn) => {
      const previous = await txn.get<CloudAuditRecord>(key);
      if (previous !== undefined) return; // ACK may have been lost; exactly one cloud record per batch.
      const now = Date.now();
      const old = (await txn.get<IndexItem[]>(indexKey)) ?? [];
      const retained: IndexItem[] = [];
      for (const item of old) {
        if (now - item.time >= MAX_AGE_MS) {
          await txn.delete(item.key);
        } else {
          retained.push(item);
        }
      }
      retained.push({ key, time: now });
      while (retained.length > MAX_BATCHES_PER_USER) {
        const expired = retained.shift()!;
        await txn.delete(expired.key);
      }
      await txn.put(key, {
        deviceId,
        receivedAt: new Date(now).toISOString(),
        dropped: batch.dropped,
        entries: batch.entries,
      } satisfies CloudAuditRecord);
      await txn.put(indexKey, retained);
    });
  }

  /**
   * Scope evidence, not a receipt replay proof. Never returns raw audit rows
   * or the private projection. Scan the bounded retained owner index rather
   * than the dashboard's latest-100 view; do not mutate retention or receipts.
   */
  async verifyLegacyReceiptOrigin(
    userId: string,
    deviceId: string,
    candidate: ReceiptOriginCandidate,
    now = Date.now(),
  ): Promise<ReceiptOriginEvidence> {
    if (candidate.repositoryTarget === "divergent") {
      return { status: "insufficient", reason: "repository_mismatch" };
    }
    const indexKey = INDEX_PREFIX + userId;
    const index = await this.storage.get<IndexItem[]>(indexKey) ?? [];
    if (!Array.isArray(index) || index.length > MAX_BATCHES_PER_USER) {
      return { status: "insufficient", reason: "audit_incomplete" };
    }
    let matchingScope = false, exactOperation = false, otherDevice = false, otherRepository = false;
    let incomplete = false;
    const workspaceDigests = new Map<string, string>();
    const expectedRepository = candidate.canonicalRepository.toLowerCase();
    for (const item of index) {
      if (!item || typeof item.key !== "string" || !item.key.startsWith(BATCH_PREFIX + userId + ":") ||
          !Number.isFinite(item.time) || item.time > now) { incomplete = true; continue; }
      if (now - item.time >= MAX_AGE_MS) continue;
      const record = await this.storage.get<CloudAuditRecord>(item.key);
      if (!record || typeof record.deviceId !== "string" ||
          !item.key.startsWith(BATCH_PREFIX + userId + ":" + record.deviceId + ":") ||
          !Array.isArray(record.entries) || record.entries.length < 1 || record.entries.length > 16 ||
          Date.parse(record.receivedAt) !== item.time ||
          !Number.isSafeInteger(record.dropped) || record.dropped < 0) { incomplete = true; continue; }
      if (record.dropped > 0) incomplete = true;
      for (const raw of record.entries) {
        const entry = parseCompanionAuditEntry(raw);
        if (!entry) { incomplete = true; continue; }
        const time = Date.parse(entry.timestamp);
        if (time > now || now - time >= MAX_AGE_MS || entry.status !== "allowed") continue;
        let digest = workspaceDigests.get(entry.workspaceId);
        if (digest === undefined) {
          digest = await originDigest(["receipt-origin-workspace-v1", entry.workspaceId]);
          workspaceDigests.set(entry.workspaceId, digest);
        }
        if (digest !== candidate.workspaceDigest) continue;
        if (record.deviceId !== deviceId) otherDevice = true;
        const repository = auditRepository(entry);
        if (repository === undefined) continue;
        if (repository !== expectedRepository) { otherRepository = true; continue; }
        if (record.deviceId !== deviceId) continue;
        matchingScope = true;
        if (candidate.repositoryTarget === "matching" && entry.idempotencyOutcome === "executed" &&
            entry.targetResource !== undefined &&
            await originDigest(["receipt-origin-operation-target-v1", entry.operation, entry.targetResource]) ===
              candidate.operationTargetDigest) exactOperation = true;
      }
    }
    // A concurrent append can change which retained evidence is complete.
    if (JSON.stringify(index) !== JSON.stringify(await this.storage.get<IndexItem[]>(indexKey) ?? [])) {
      incomplete = true;
    }
    if ((matchingScope && (otherDevice || otherRepository)) || (otherDevice && otherRepository)) {
      return { status: "ambiguous", reason: "conflicting_evidence" };
    }
    if (otherDevice) return { status: "insufficient", reason: "device_mismatch" };
    if (otherRepository) return { status: "insufficient", reason: "repository_mismatch" };
    if (incomplete) return { status: "insufficient", reason: "audit_incomplete" };
    if (exactOperation) return { status: "verified", reason: "historical_scope_match" };
    // A separate GitHub read may be for an additional authorized repository.
    // It is not proof that a local Git receipt originated in that repository.
    return matchingScope
      ? { status: "insufficient", reason: "repository_binding_unproven" }
      : { status: "insufficient", reason: "history_missing_or_expired" };
  }

  async latest(userId: string, limit = 50): Promise<Array<{
    deviceId: string; receivedAt: string; entry: CompanionAuditEntry; dropped: number;
  }>> {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 100);
    const index = (await this.storage.get<IndexItem[]>(INDEX_PREFIX + userId)) ?? [];
    const results: Array<{
      deviceId: string; receivedAt: string; entry: CompanionAuditEntry; dropped: number;
    }> = [];
    for (const item of index.slice().reverse()) {
      const batch = await this.storage.get<CloudAuditRecord>(item.key);
      if (!batch) continue;
      for (const entry of batch.entries.slice().reverse()) {
        results.push({ deviceId: batch.deviceId, receivedAt: batch.receivedAt, entry, dropped: batch.dropped });
        if (results.length >= safeLimit) return results;
      }
    }
    return results;
  }

}
