import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, jest } from "@jest/globals";
import * as native from "@vs-code-gpt/shared";
import { activateAuthenticatedReceiptSources } from "../../src/receipt-migration-coordinator.js";
import { receiptQuiescenceScopeSha } from "../../src/receipt-quiescence.js";
import { SqliteMutationReceiptStore, type ReceiptSourceBinding } from "../../src/storage/sqlite-mutation-receipt-store.js";
import { SqliteReleaseLedger } from "../../src/storage/sqlite-release-ledger.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const operationId = "00000000-0000-4000-8000-000000000003";
const binding: ReceiptSourceBinding = {
  ownerScope: "user:usr_00000000-0000-4000-8000-000000000001",
  repositoryId: "repo_00000000-0000-4000-8000-000000000001",
  materializationId: "mat_00000000-0000-4000-8000-000000000001",
  hostId: "oracle-fixture", workspaceId: "oracle-fixture", source: "oracle",
  canonicalRepository: "fixture/repo",
};
const approvalSha = hash("fixture approval and proof");
const deadline = 100;
const namespace = hash(binding.materializationId);
const digest = hash(JSON.stringify([namespace, []]));
const snapshot = { workspaceId: binding.workspaceId, layout: "external" as const, namespace, digest, files: [] };

async function withFixture(work: (ledger: SqliteReleaseLedger, store: SqliteMutationReceiptStore) => void | Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "mcp-receipt-deadline-"));
  const releaseRoot = join(root, "release");
  mkdirSync(releaseRoot);
  const ledger = SqliteReleaseLedger.open({ databasePath: join(root, "state", "ledger.sqlite"), releaseRoot });
  try {
    const store = new SqliteMutationReceiptStore(ledger, native, binding);
    await work(ledger, store);
  } finally {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function withStagedSource(work: (ledger: SqliteReleaseLedger, store: SqliteMutationReceiptStore, digest: string) => void) {
  return withFixture((ledger, store) => {
    store.importSnapshot(snapshot, { count: 0, digest });
    work(ledger, store, digest);
  });
}

it("consults the trusted clock before committing a valid timed activation", () => {
  return withStagedSource((_ledger, store, digest) => {
    let reads = 0;
    const authorized = { operationId, approvalSha, expiresAtMs: deadline, now: () => { reads++; return deadline - 1; } };
    const result = store.activateVerifiedSources([{ binding, digest }], authorized);
    expect(result.activated).toBe(true);
    expect(reads).toBeGreaterThan(0);
    expect(store.observeActivation(operationId)).toEqual({ state: "committed", sourceSetSha: result.sourceSetSha, approvalSha });
  });
});

it.each([deadline, Number.NaN])("leaves the staged source inert when the activation clock yields %p", time => {
  return withStagedSource((ledger, store, digest) => {
    const authorized = { operationId, approvalSha, expiresAtMs: deadline, now: () => time };
    expect(() => store.activateVerifiedSources([{ binding, digest }], authorized))
      .toThrow(expect.objectContaining({ code: "RECONCILIATION_REQUIRED" }));
    expect(store.observeActivation(operationId)).toEqual({ state: "absent" });
    expect(ledger.all("SELECT * FROM mutation_receipt_sources")).toHaveLength(1);
  });
});

it("rolls back both activation records if validity expires before commit", () => {
  return withStagedSource((ledger, store, digest) => {
    let reads = 0;
    const authorized = { operationId, approvalSha, expiresAtMs: deadline, now: () => reads++ === 0 ? deadline - 1 : deadline };
    expect(() => store.activateVerifiedSources([{ binding, digest }], authorized))
      .toThrow(expect.objectContaining({ code: "RECONCILIATION_REQUIRED" }));
    expect(store.observeActivation(operationId)).toEqual({ state: "absent" });
    expect(ledger.all("SELECT * FROM mutation_receipt_authorities")).toHaveLength(0);
    expect(ledger.all("SELECT * FROM mutation_receipt_activation_operations")).toHaveLength(0);
  });
});

it("reads the exact committed operation without renewing an expired approval", () => {
  return withStagedSource((_ledger, store, digest) => {
    let time = deadline - 1;
    const authorized = { operationId, approvalSha, expiresAtMs: deadline, now: () => time };
    const result = store.activateVerifiedSources([{ binding, digest }], authorized);
    time = deadline;
    expect(store.observeActivation(operationId)).toEqual({ state: "committed", sourceSetSha: result.sourceSetSha, approvalSha });
  });
});

it.each([deadline, deadline + 20])("uses the earliest deadline after preparing the source (approval expiry %i)", expiresAtMs => {
  return withFixture(async (ledger, store) => {
    const principal = { ownerScope: binding.ownerScope, repositoryId: binding.repositoryId, authenticatedActorId: "owner-fixture" };
    const approval = { ...principal, operationId, expiresAtMs, effectsQuiescent: true, inventoryRevision: "fixture", sources: [{ binding, digest }] };
    let time = deadline - 1;
    const importSnapshot = SqliteMutationReceiptStore.prototype.importSnapshot;
    const staged = jest.spyOn(SqliteMutationReceiptStore.prototype, "importSnapshot").mockImplementation(function (
      this: SqliteMutationReceiptStore, ...args: Parameters<typeof importSnapshot>
    ) {
      const imported = importSnapshot.apply(this, args);
      time = deadline;
      return imported;
    });
    try {
      await expect(activateAuthenticatedReceiptSources(ledger, native, principal, operationId, {
        now: () => time,
        readApproval: async () => approval,
        readFencedSnapshot: async () => snapshot,
        readQuiescence: async request => ({
          version: 1, purpose: "receipt-writer-quiescence", operationId,
          scopeSha: receiptQuiescenceScopeSha(request),
          externalEffectsEvidenceSha: hash("fixture external evidence"),
          retirementEvidenceSha: hash("fixture retirement evidence"),
          observedAtMs: 50, expiresAtMs: deadline,
        }),
        withActivationGate: async (_id, activate) => activate(),
      })).rejects.toMatchObject({ code: "RECONCILIATION_REQUIRED" });
      expect(staged).toHaveBeenCalledTimes(1);
      expect(store.observeActivation(operationId)).toEqual({ state: "absent" });
      expect(ledger.all("SELECT * FROM mutation_receipt_sources")).toHaveLength(1);
    } finally {
      staged.mockRestore();
    }
  });
});
