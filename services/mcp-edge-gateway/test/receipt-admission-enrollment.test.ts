import { describe, expect, it } from "@jest/globals";
import { EdgeAccountStore, type AccountStorage } from "../src/control-plane/account-store.js";

const enrollmentKey = "account:receipt-admission-enrolled:v1";
const runtimeId = "rt_11111111-1111-4111-8111-111111111111";
const operationId = "22222222-2222-4222-8222-222222222222";

// In-memory fixture only. The transaction stages a copy and commits on
// success. These tests call it serially and neither use a relay nor a host.
class AdmissionMemory implements AccountStorage {
  private data = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    return structuredClone(this.data.get(key)) as T | undefined;
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.data.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }

  async transaction<T>(run: (storage: AccountStorage) => Promise<T>): Promise<T> {
    const staged = new AdmissionMemory();
    staged.data = structuredClone(this.data);
    const result = await run(staged);
    this.data = staged.data;
    return result;
  }
}

describe("pre-enrollment writer safety", () => {
  it("keeps normal untracked admission unchanged while private activation is unavailable", async () => {
    const storage = new AdmissionMemory();
    const store = new EdgeAccountStore(storage);

    expect(await store.receiptAdmissionTrackingMode()).toBe("untracked");
    expect(await storage.get(enrollmentKey)).toBeUndefined();
  });

  it("keeps a drained tracked hold unchanged without trusted pre-enrollment termination evidence", async () => {
    const storage = new AdmissionMemory();
    await storage.put(enrollmentKey, true); // Tracking marker only, not proof.
    const store = new EdgeAccountStore(storage);
    const owner = await store.createSingleUserIdentity("Synthetic Owner");
    // The in-memory inventory matches the canonical repository by name only.
    const repo = await store.createRepository(owner.id, "mcp-access-stack", ["https://github.com/iFael/mcp-access-stack.git"]);
    await store.adoptPrimaryMaterialization(owner.id, runtimeId, repo.id, "/synthetic/checkout");
    const inventory = await store.readReceiptFenceInventory(owner.id, repo.id);
    if (!inventory) throw new Error("Synthetic inventory unavailable");

    const args = [owner.id, repo.id, operationId, inventory.revision] as const;
    expect(await store.receiptAdmissionTrackingMode(owner.id)).toBe("tracked");
    expect(await store.acquireReceiptAdmission(...args)).toBe(true);
    expect(await store.inspectReceiptAdmission(...args)).toEqual({ phase: "held", inventory });

    const resumed = new EdgeAccountStore(storage);
    expect(await resumed.beginReceiptAdmissionActivation(...args)).toBe(false);
    expect(await resumed.beginReceiptAdmissionActivation(...args)).toBe(false);
    expect(await resumed.inspectReceiptAdmission(...args)).toEqual({ phase: "held", inventory });
  });
});
