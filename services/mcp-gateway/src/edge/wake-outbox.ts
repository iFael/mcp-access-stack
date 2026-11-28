import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseWakeEvent, isWakeDeliveryId, type WakeEvent } from "@mcp-access-stack/edge-protocol";

const MAX_PENDING = 500;
type Pending = { event: WakeEvent; persisted: boolean };

/** One atomic file per event; a successful socket send is not a receipt. */
export class WakeOutbox {
  private readonly pending = new Map<string, Pending>();
  private readonly legacySent = new Set<string>();

  constructor(private readonly directory?: string, private readonly log?: (entry: Record<string, unknown>) => void) {
    this.refresh();
  }

  // A predecessor can publish its last events after the successor has started.
  // Reconcile shared files at send time, not only at process initialization.
  private refresh(): void {
    const directory = this.directory;
    if (!directory) return;
    try {
      mkdirSync(directory, { recursive: true });
      const files = new Set(readdirSync(directory));
      for (const [id, entry] of this.pending) {
        if (entry.persisted && !files.has(id + ".json")) {
          this.pending.delete(id);
          this.legacySent.delete(id);
        }
      }
      for (const file of files) {
        const id = file.slice(0, -5);
        if (!file.endsWith(".json") || !isWakeDeliveryId(id) || this.pending.has(id)) continue;
        try {
          const event = parseWakeEvent(JSON.parse(readFileSync(path.join(directory, file), "utf8")));
          if (!event || eventId(event) !== id) throw new Error("invalid record");
          this.pending.set(id, { event, persisted: true });
        } catch (error) {
          // Another process may have consumed the matching receipt meanwhile.
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.warn("load_failed");
        }
      }
    } catch {
      this.warn("load_failed");
    }
  }

  enqueue(value: WakeEvent): void {
    const event = parseWakeEvent(value);
    if (!event) { this.warn("invalid_event"); return; }
    const id = eventId(event);
    this.refresh();
    if (this.pending.has(id)) return;
    if (this.pending.size >= MAX_PENDING) { this.warn("capacity_exceeded"); return; }
    const entry = { event, persisted: !this.directory };
    this.pending.set(id, entry);
    this.persist(id, entry);
  }

  resetConnection(): void { this.legacySent.clear(); }

  flush(acknowledged: boolean, send: (event: WakeEvent, deliveryId?: string) => boolean): void {
    this.refresh();
    for (const [id, entry] of this.pending) {
      if (!this.persist(id, entry)) continue;
      if (!acknowledged && this.legacySent.has(id)) continue;
      if (send(entry.event, acknowledged ? id : undefined) && !acknowledged) this.legacySent.add(id);
    }
  }

  acknowledge(id: string): void {
    if (!this.pending.has(id)) return;
    try {
      if (this.directory) rmSync(this.file(id), { force: true });
      this.pending.delete(id);
      this.legacySent.delete(id);
    } catch {
      // Keep the record and retry; duplicate receipts are harmless.
      this.warn("ack_delete_failed");
    }
  }

  private persist(id: string, entry: Pending): boolean {
    if (entry.persisted) return true;
    const temporary = this.file(id) + "." + randomUUID() + ".tmp";
    try {
      mkdirSync(this.directory!, { recursive: true });
      writeFileSync(temporary, JSON.stringify(entry.event), { mode: 0o600, flush: true });
      renameSync(temporary, this.file(id));
      entry.persisted = true;
      return true;
    } catch {
      this.warn("persist_failed");
      return false;
    } finally {
      try { rmSync(temporary, { force: true }); } catch { this.warn("temp_cleanup_failed"); }
    }
  }

  private file(id: string): string { return path.join(this.directory!, id + ".json"); }
  private warn(reason: string): void { this.log?.({ event: "mcp_wake_outbox_error", reason, pending: this.pending.size }); }
}

function eventId(event: WakeEvent): string {
  return createHash("sha256").update(JSON.stringify(event)).digest("hex");
}
