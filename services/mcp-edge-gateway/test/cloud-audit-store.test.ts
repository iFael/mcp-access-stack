import { describe, expect, it } from "@jest/globals";
import { createHash } from "node:crypto";
import type { CompanionAuditBatchMessage } from "@mcp-access-stack/edge-protocol";
import { CloudAuditStore, parseReceiptOriginProbe, receiptOriginRepositoryMatches, type ReceiptOriginCandidate } from "../src/control-plane/cloud-audit-store.js";

class MemoryStorage {
  readonly values = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> { this.values.set(key, value); }
  async delete(key: string): Promise<boolean> { return this.values.delete(key); }
  async transaction<T>(callback: (txn: MemoryStorage) => Promise<T>): Promise<T> { return callback(this); }
}

const U1 = "usr_11111111-1111-4111-8111-111111111111";
const U2 = "usr_22222222-2222-4222-8222-222222222222";
const DEVICE = "dev_33333333-3333-4333-8333-333333333333";
const batch = (batchId: string): CompanionAuditBatchMessage => ({
  type: "companion-audit-batch",
  protocolVersion: 1,
  batchId,
  dropped: 0,
  entries: [{
    timestamp: "2026-11-04T22:00:00.000Z",
    operation: "runCommand",
    workspaceId: "computer",
    durationMs: 20,
    status: "allowed",
    correlationId: "c1",
  }],
});

const legacyWorkspace = "fixture-legacy-private";
const repository = "fixture-owner/fixture-repository";
const targetResource = "github:" + repository + ":pulls:feature->main";
const fingerprint = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const candidate: ReceiptOriginCandidate = {
  state: "candidate",
  workspaceDigest: fingerprint(["receipt-origin-workspace-v1", legacyWorkspace]),
  operationTargetDigest: fingerprint(["receipt-origin-operation-target-v1", "githubCreatePullRequest", targetResource]),
  canonicalRepository: repository,
  repositoryTarget: "matching",
};
const originBatch = (batchId: string, options: Partial<CompanionAuditBatchMessage["entries"][number]> = {}) => ({
  ...batch(batchId),
  entries: [{
    timestamp: new Date().toISOString(), operation: "githubCreatePullRequest",
    workspaceId: legacyWorkspace, durationMs: 10, status: "allowed" as const,
    sourceControlCapability: "github.pull_request.create", targetResource,
    idempotencyOutcome: "executed", ...options,
  }],
});
const OTHER_DEVICE = "dev_44444444-4444-4444-8444-444444444444";

describe("legacy Git receipt origin evidence", () => {
  it("verifies only the exact historical scope and does not modify or expose audit rows", async () => {
    const storage = new MemoryStorage();
    const store = new CloudAuditStore(storage);
    await store.append(U1, DEVICE, originBatch("match"));
    const before = JSON.stringify([...storage.values]);
    const result = await store.verifyLegacyReceiptOrigin(U1, DEVICE, candidate);
    expect(result).toEqual({ status: "verified", reason: "historical_scope_match" });
    expect(JSON.stringify([...storage.values])).toBe(before);
    expect(await store.verifyLegacyReceiptOrigin(U2, DEVICE, candidate)).toEqual({
      status: "insufficient", reason: "history_missing_or_expired",
    });
  });

  it("rejects historical evidence on another device or another repository", async () => {
    const wrongDevice = new CloudAuditStore(new MemoryStorage());
    await wrongDevice.append(U1, OTHER_DEVICE, originBatch("device"));
    expect(await wrongDevice.verifyLegacyReceiptOrigin(U1, DEVICE, candidate)).toEqual({
      status: "insufficient", reason: "device_mismatch",
    });
    const wrongRepository = new CloudAuditStore(new MemoryStorage());
    await wrongRepository.append(U1, DEVICE, originBatch("repo", {
      targetResource: "github:fixture-owner/another-repo:pulls:feature->main",
    }));
    expect(await wrongRepository.verifyLegacyReceiptOrigin(U1, DEVICE, candidate)).toEqual({
      status: "insufficient", reason: "repository_mismatch",
    });
  });

  it("refuses ambiguous scope and does not promote a separate GitHub read to receipt proof", async () => {
    const store = new CloudAuditStore(new MemoryStorage());
    await store.append(U1, DEVICE, originBatch("read", {
      operation: "githubRead", sourceControlCapability: "github.repository.read",
      targetResource: "github:" + repository + ":refs", idempotencyOutcome: "completed_replay",
    }));
    expect(await store.verifyLegacyReceiptOrigin(U1, DEVICE, candidate)).toEqual({
      status: "insufficient", reason: "repository_binding_unproven",
    });
    await store.append(U1, DEVICE, originBatch("match"));
    expect(await store.verifyLegacyReceiptOrigin(U1, DEVICE, { ...candidate, repositoryTarget: "unproven" })).toEqual({
      status: "insufficient", reason: "repository_binding_unproven",
    });
    await store.append(U1, OTHER_DEVICE, originBatch("conflict"));
    expect(await store.verifyLegacyReceiptOrigin(U1, DEVICE, candidate)).toEqual({
      status: "ambiguous", reason: "conflicting_evidence",
    });
  });

  it("distinguishes missing/expired history and incomplete audit from a positive observation", async () => {
    const store = new CloudAuditStore(new MemoryStorage());
    expect(await store.verifyLegacyReceiptOrigin(U1, DEVICE, candidate)).toEqual({
      status: "insufficient", reason: "history_missing_or_expired",
    });
    await store.append(U1, DEVICE, originBatch("expired", {
      timestamp: new Date(Date.now() - 31 * 86_400_000).toISOString(),
    }));
    expect(await store.verifyLegacyReceiptOrigin(U1, DEVICE, candidate)).toEqual({
      status: "insufficient", reason: "history_missing_or_expired",
    });
    await store.append(U1, DEVICE, { ...originBatch("dropped"), dropped: 1 });
    expect(await store.verifyLegacyReceiptOrigin(U1, DEVICE, candidate)).toEqual({
      status: "insufficient", reason: "audit_incomplete",
    });
  });

  it("validates the private projection and the current remote without leaking extra data", () => {
    expect(parseReceiptOriginProbe(candidate)).toEqual(candidate);
    expect(parseReceiptOriginProbe({ ...candidate, idempotencyKey: "fixture-private" })).toBeNull();
    expect(parseReceiptOriginProbe({ state: "unavailable", workspaceDigest: candidate.workspaceDigest })).toBeNull();
    expect(receiptOriginRepositoryMatches(["https://github.com/" + repository + ".git"], repository)).toBe(true);
    expect(receiptOriginRepositoryMatches(["https://github.com/fixture-owner/another-repo.git"], repository)).toBe(false);
    expect(receiptOriginRepositoryMatches(["git@github.com:" + repository, "https://github.com/other/repo"], repository)).toBe(false);
    expect(receiptOriginRepositoryMatches(["git@github.com:" + repository, "https://git.example/other/repo"], repository)).toBe(false);
    expect(receiptOriginRepositoryMatches(["git@github.com:" + repository, "not-a-remote"], repository)).toBe(false);
    expect(receiptOriginRepositoryMatches(["git@github.com:" + repository, "https://github.com/" + repository + ".git"], repository)).toBe(true);
  });
});

describe("CloudAuditStore", () => {
  it("bounds cloud retention and keeps the newest events under repeated deliveries", async () => {
    const storage = new MemoryStorage();
    const store = new CloudAuditStore(storage);
    for (let i = 0; i < 515; i++) {
      await store.append(U1, DEVICE, batch("batch-" + i));
    }
    const index = await storage.get<Array<{ key: string }>>("cloud-audit-index:v1:" + U1);
    expect(index).toHaveLength(512);
    expect([...storage.values.keys()].filter((key) => key.startsWith("cloud-audit:v1:" + U1))).toHaveLength(512);
    expect((await store.latest(U1, 2)).map((x) => x.entry.operation)).toEqual([
      "runCommand", "runCommand",
    ]);
    await store.append(U1, DEVICE, batch("batch-514")); // replay must not duplicate.
    expect(await storage.get("cloud-audit-index:v1:" + U1)).toHaveLength(512);
  });


  it("persists once and scopes every listing to its authenticated owner", async () => {
    const store = new CloudAuditStore(new MemoryStorage());
    await store.append(U1, DEVICE, batch("batch-1"));
    await store.append(U1, DEVICE, batch("batch-1"));
    expect(await store.latest(U1)).toHaveLength(1);
    expect(await store.latest(U2)).toEqual([]);
    await store.append(U2, DEVICE, batch("batch-1"));
    expect(await store.latest(U2)).toHaveLength(1);
    expect(await store.latest(U1)).toHaveLength(1);
  });

  it("records loss counts without blocking an unrelated user", async () => {
    const store = new CloudAuditStore(new MemoryStorage());
    await store.append(U1, DEVICE, { ...batch("batch-2"), dropped: 42 });
    expect((await store.latest(U1))[0]).toMatchObject({
      deviceId: DEVICE, dropped: 42, entry: { operation: "runCommand" },
    });
    expect(await store.latest(U2)).toEqual([]);
  });
});
