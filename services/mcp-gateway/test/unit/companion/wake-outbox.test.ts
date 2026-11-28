import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@jest/globals";
import { WakeOutbox } from "../../../src/edge/wake-outbox.js";

const event = { kind: "task", taskId: "11111111-1111-4111-8111-111111111111", workspaceId: "workspace", state: "succeeded", exitCode: 0 } as const;
function fixture(run: (directory: string) => void) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wake-outbox-"));
  try { run(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
}

describe("durable wake outbox", () => {
  it("persists before send, replays after recreation and removes only after matching receipt", () => fixture(directory => {
    const first = new WakeOutbox(directory);
    first.enqueue(event);
    first.enqueue(event);
    expect(readdirSync(directory)).toHaveLength(1);
    const sent: string[] = [];
    first.flush(true, (value, id) => { expect(value).toEqual(event); sent.push(id!); return true; });
    expect(sent).toHaveLength(1);
    expect(readdirSync(directory)).toHaveLength(1);
    const restarted = new WakeOutbox(directory);
    restarted.acknowledge("f".repeat(64));
    restarted.flush(true, (value, id) => { expect(value).toEqual(event); sent.push(id!); return true; });
    expect(sent).toEqual([sent[0], sent[0]]);
    restarted.acknowledge(sent[0]!);
    expect(readdirSync(directory)).toEqual([]);
    new WakeOutbox(directory).flush(true, () => { throw new Error("already acknowledged"); });
  }));

  it("reconciles late predecessor events and receipts during overlapping runtime handover", () => fixture(directory => {
    const predecessor = new WakeOutbox(directory);
    const successor = new WakeOutbox(directory);
    predecessor.enqueue(event);
    let receipt = "";
    successor.flush(true, (value, id) => { expect(value).toEqual(event); receipt = id!; return true; });
    expect(receipt).toMatch(/^[a-f0-9]{64}$/);
    successor.acknowledge(receipt);
    predecessor.flush(true, () => { throw new Error("already acknowledged by successor"); });
    expect(readdirSync(directory)).toEqual([]);
  }));

  it("retains unsent or unacknowledged legacy events until a negotiated receipt", () => fixture(directory => {
    const queue = new WakeOutbox(directory);
    queue.enqueue(event);
    const sent: Array<string | undefined> = [];
    queue.flush(false, () => false);
    queue.flush(false, (_value, id) => { sent.push(id); return true; });
    queue.flush(false, () => { throw new Error("legacy duplicate in same connection"); });
    queue.resetConnection();
    queue.flush(false, (_value, id) => { sent.push(id); return true; });
    expect(sent).toEqual([undefined, undefined]);
    expect(readdirSync(directory)).toHaveLength(1);
    queue.flush(true, (_value, id) => { sent.push(id); return true; });
    expect(sent[2]).toMatch(/^[a-f0-9]{64}$/);
    queue.acknowledge(sent[2]!);
    expect(readdirSync(directory)).toEqual([]);
  }));

  it("retains distinct outcomes for repeated attempts of the same update", () => fixture(directory => {
    const queue = new WakeOutbox(directory);
    const update = { kind: "update", updateId: "upd_33333333-3333-4333-8333-333333333333", workspaceId: "workspace", state: "failed" } as const;
    queue.enqueue({ ...update, occurredAt: "2026-11-28T12:00:00.000Z" });
    queue.enqueue({ ...update, occurredAt: "2026-11-28T12:01:00.000Z" });
    const ids = new Set<string>();
    new WakeOutbox(directory).flush(true, (_value, id) => { ids.add(id!); return true; });
    expect(ids.size).toBe(2);
  }));

  it("does not send a corrupt on-disk event under a valid-looking receipt id", () => fixture(directory => {
    writeFileSync(path.join(directory, "a".repeat(64) + ".json"), JSON.stringify(event));
    const logs: Record<string, unknown>[] = [];
    const queue = new WakeOutbox(directory, entry => logs.push(entry));
    queue.flush(true, () => { throw new Error("invalid record"); });
    expect(logs).toContainEqual(expect.objectContaining({ reason: "load_failed" }));
  }));
});
