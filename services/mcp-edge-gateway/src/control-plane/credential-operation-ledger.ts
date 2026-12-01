import { isCredentialTicketId } from "@mcp-access-stack/edge-protocol";
import type { CloudAuditStorage, CloudAuditTransaction } from "./cloud-audit-store.js";

type Storage = Pick<CloudAuditStorage, "get" | "transaction">;
type Claim = "execute" | "cancel";
type Terminal = "succeeded" | "outcome_unknown" | "cancelled" | "expired";
type Entry = { operationId: string; ticketId?: string; claim?: Claim; terminal?: Terminal };
const PREFIX = "credential-qualification:operation:v1:";
const LIMIT = 1024; // Fail closed; never silently forget a dispatched operation.

function terminal(value: unknown): value is Terminal {
  return value === "succeeded" || value === "outcome_unknown" || value === "cancelled" || value === "expired";
}
function checked(value: unknown, operationId: string): Entry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw Error("invalid_qualification_ledger");
  const entry = value as Entry;
  if (entry.operationId !== operationId || !isCredentialTicketId(entry.operationId) ||
      (entry.ticketId !== undefined && !isCredentialTicketId(entry.ticketId)) ||
      (entry.claim !== undefined && entry.claim !== "execute" && entry.claim !== "cancel") ||
      (entry.terminal !== undefined && !terminal(entry.terminal)) ||
      ((entry.claim !== undefined || entry.terminal !== undefined) && !entry.ticketId) ||
      Object.keys(entry).some(key => !["operationId", "ticketId", "claim", "terminal"].includes(key)))
    throw Error("invalid_qualification_ledger");
  return entry;
}

// Store only authenticated operation/ticket identifiers, dispatch intent and
// terminal state. Never store credentials, envelopes, challenge keys or bodies.
// The isolated service remains the authority for live, nonterminal tickets.
export class CredentialOperationLedger {
  constructor(private readonly storage: Storage, private readonly owner: string) {}
  private key(operationId: string) { return PREFIX + this.owner + ":op:" + operationId; }
  private ticket(ticketId: string) { return PREFIX + this.owner + ":ticket:" + ticketId; }
  private async read(txn: CloudAuditTransaction, operationId: string): Promise<Entry | undefined> {
    const value = await txn.get<unknown>(this.key(operationId));
    return value === undefined ? undefined : checked(value, operationId);
  }
  private async byTicket(txn: CloudAuditTransaction, ticketId: string): Promise<Entry | undefined> {
    const operationId = await txn.get<unknown>(this.ticket(ticketId));
    if (operationId === undefined) return;
    if (!isCredentialTicketId(operationId)) throw Error("invalid_qualification_ledger");
    const entry = await this.read(txn, operationId);
    if (!entry || entry.ticketId !== ticketId) throw Error("invalid_qualification_ledger");
    return entry;
  }
  private async reserve(txn: CloudAuditTransaction, operationId: string): Promise<Entry> {
    const countKey = PREFIX + this.owner + ":count";
    const count = (await txn.get<unknown>(countKey)) ?? 0;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count >= LIMIT)
      throw Error("qualification_ledger_capacity");
    const entry = { operationId };
    await txn.put(this.key(operationId), entry);
    await txn.put(countKey, count + 1);
    return entry;
  }
  async beginIssue(operationId: string): Promise<{ dispatch: boolean; ticketId?: string }> {
    return this.storage.transaction(async txn => {
      const existing = await this.read(txn, operationId);
      if (existing) {
        if (existing.ticketId && !(await this.byTicket(txn, existing.ticketId))) throw Error("invalid_qualification_ledger");
        return { dispatch: false, ...(existing.ticketId ? { ticketId: existing.ticketId } : {}) };
      }
      await this.reserve(txn, operationId);
      return { dispatch: true };
    });
  }
  // Only call after a verified signed issue receipt or a verified signed
  // inspection. The latter also adopts an in-flight pre-upgrade ticket.
  async bind(operationId: string, ticketId: string, adopt = false): Promise<void> {
    await this.storage.transaction(async txn => {
      let entry = await this.read(txn, operationId);
      if (!entry) {
        if (!adopt) throw Error("qualification_operation_unreserved");
        entry = await this.reserve(txn, operationId);
      }
      if (entry.ticketId && entry.ticketId !== ticketId) throw Error("qualification_ticket_conflict");
      const existing = await this.byTicket(txn, ticketId);
      if (existing && existing.operationId !== operationId) throw Error("qualification_operation_conflict");
      if (entry.ticketId && !existing) throw Error("invalid_qualification_ledger");
      if (!entry.ticketId) {
        await txn.put(this.key(operationId), { ...entry, ticketId });
        await txn.put(this.ticket(ticketId), operationId);
      }
    });
  }
  async inspect(ticketId: string): Promise<Entry | undefined> {
    return this.storage.transaction(txn => this.byTicket(txn, ticketId));
  }
  async claim(ticketId: string, claim: Claim): Promise<boolean> {
    return this.storage.transaction(async txn => {
      const entry = await this.byTicket(txn, ticketId);
      if (!entry || entry.claim || entry.terminal) return false;
      await txn.put(this.key(entry.operationId), { ...entry, claim });
      return true;
    });
  }
  async observe(ticketId: string, state: string): Promise<string> {
    return this.storage.transaction(async txn => {
      const entry = await this.byTicket(txn, ticketId);
      if (!entry) throw Error("qualification_ticket_unbound");
      if (entry.terminal) return entry.terminal;
      if (terminal(state)) {
        await txn.put(this.key(entry.operationId), { ...entry, terminal: state });
        return state;
      }
      if (state === "running") {
        if (!entry.claim) await txn.put(this.key(entry.operationId), { ...entry, claim: "execute" });
        return state;
      }
      // A claimed operation with no terminal receipt cannot be redispatched,
      // even if an inspection reports that it is still awaiting input/ready.
      return entry.claim ? "outcome_unknown" : state;
    });
  }
}
