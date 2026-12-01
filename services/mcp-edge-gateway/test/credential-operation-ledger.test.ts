import { describe, expect, it } from "@jest/globals";
import { CredentialOperationLedger } from "../src/control-plane/credential-operation-ledger.js";
import type { CloudAuditTransaction } from "../src/control-plane/cloud-audit-store.js";

const op = "33333333-3333-4333-8333-333333333333";
const other = "44444444-4444-4444-8444-444444444444";
const ticket = "22222222-2222-4222-8222-222222222222";
const second = "55555555-5555-4555-8555-555555555555";

// Serialized transactions with rollback; use the same backing map across
// ledger recreation to model a Durable Object restart.
function fixture() {
  const records = new Map<string, unknown>();
  let queue: Promise<unknown> = Promise.resolve();
  return { records, storage: {
    get: async <T>(key: string) => records.get(key) as T | undefined,
    transaction<T>(fn: (txn: CloudAuditTransaction) => Promise<T>): Promise<T> {
      const next = queue.then(async () => {
        const copy = new Map(records);
        const result = await fn({
          get: async <V>(key: string) => copy.get(key) as V | undefined,
          put: async (key: string, value: unknown) => { copy.set(key, value); },
          delete: async key => copy.delete(key),
        });
        records.clear();
        for (const [key, value] of copy) records.set(key, value);
        return result;
      });
      queue = next.catch(() => undefined);
      return next;
    },
  } };
}
describe("durable qualification operation ledger", () => {
  it("reserves exactly once under concurrent issue and survives recreation", async () => {
    const { storage } = fixture();
    const a = new CredentialOperationLedger(storage, "owner");
    const b = new CredentialOperationLedger(storage, "owner");
    const results = await Promise.all([a.beginIssue(op), b.beginIssue(op)]);
    expect(results.filter(r => r.dispatch)).toHaveLength(1);
    expect(await b.beginIssue(op)).toEqual({ dispatch: false, ticketId: undefined });
    await a.bind(op, ticket);
    expect(await new CredentialOperationLedger(storage, "owner").beginIssue(op)).toEqual({ dispatch: false, ticketId: ticket });
  });
  it("blocks redispatch after lost execution response; accepts a later signed terminal receipt", async () => {
    const { storage, records } = fixture();
    const a = new CredentialOperationLedger(storage, "owner");
    await a.beginIssue(op);
    await a.bind(op, ticket);
    expect(await a.observe(ticket, "ready")).toBe("ready");
    const b = new CredentialOperationLedger(storage, "owner");
    expect((await Promise.all([a.claim(ticket, "execute"), b.claim(ticket, "cancel")])).filter(Boolean)).toHaveLength(1);
    const restarted = new CredentialOperationLedger(storage, "owner");
    expect(await restarted.observe(ticket, "ready")).toBe("outcome_unknown");
    expect(await restarted.claim(ticket, "execute")).toBe(false);
    expect(await restarted.observe(ticket, "running")).toBe("running");
    expect(await restarted.observe(ticket, "succeeded")).toBe("succeeded");
    expect(await restarted.observe(ticket, "expired")).toBe("succeeded");
    expect(await restarted.inspect(ticket)).toMatchObject({ operationId: op, ticketId: ticket, terminal: "succeeded" });
    expect(JSON.stringify([...records.values()])).not.toMatch(/ciphertext|secret|challenge|publicKey/u);
  });
  it("rejects rebinding and isolates owners", async () => {
    const { storage } = fixture();
    const a = new CredentialOperationLedger(storage, "owner");
    await a.bind(op, ticket, true);
    await expect(a.bind(op, second, true)).rejects.toThrow("qualification_ticket_conflict");
    await expect(a.bind(other, ticket, true)).rejects.toThrow("qualification_operation_conflict");
    const b = new CredentialOperationLedger(storage, "other-owner");
    expect(await b.inspect(ticket)).toBeUndefined();
    expect(await b.claim(ticket, "execute")).toBe(false);
    expect(await b.beginIssue(op)).toEqual({ dispatch: true });
    expect(await a.inspect(ticket)).toMatchObject({ operationId: op });
  });
  it("never reserves another operation at capacity or on corrupt storage", async () => {
    const { storage, records } = fixture();
    const a = new CredentialOperationLedger(storage, "owner");
    await a.bind(op, ticket, true);
    const count = [...records.keys()].find(k => k.endsWith(":count"))!;
    records.set(count, 1024);
    await expect(a.beginIssue(other)).rejects.toThrow("qualification_ledger_capacity");
    expect(await a.beginIssue(op)).toEqual({ dispatch: false, ticketId: ticket });
    const reverse = [...records.keys()].find(k => k.includes(":ticket:"))!;
    records.set(reverse, other);
    await expect(a.inspect(ticket)).rejects.toThrow("invalid_qualification_ledger");
    await expect(a.claim(ticket, "execute")).rejects.toThrow("invalid_qualification_ledger");
  });
});
