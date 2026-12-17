import { describe, expect, it } from "@jest/globals";
import { createHash, generateKeyPairSync } from "node:crypto";
import { InMemoryMutationReceiptStore } from "../src/mutation-receipts.js";
import { receiveReceiptSnapshot, sealReceiptSnapshotPage, openReceiptSnapshotPage } from "../src/receipt-snapshot-transport.js";

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
const recipientKey = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const owner = "fixture-owner";
const namespace = "a".repeat(64);
async function fixture(count: number, workspaceId = "fixture") {
  const store = new InMemoryMutationReceiptStore();
  const files = [];
  for (let i = 0; i < count; i++) {
    const idempotencyKey = "fixture-key-" + i;
    const { receipt } = await store.reserve({ workspaceId, operation: "git_commit", idempotencyKey,
      canonicalArgumentsDigest: "b".repeat(64), targetResource: "fixture-private-target" });
    files.push({ name: hash(idempotencyKey) + ".json", content: Buffer.from(JSON.stringify(receipt)) });
  }
  files.sort((a,b) => a.name.localeCompare(b.name));
  const digest = hash(JSON.stringify([namespace, files.map(file => file.name + ":" + hash(file.content))]));
  const layout = workspaceId === "fixture" ? "external" as const : "unattributed-legacy" as const;
  const input = { operationId: "11111111-1111-4111-8111-111111111111", repositoryId: "repo_fixture",
    materializationId: "mat_fixture", workspaceId: "fixture", materializationPath: "/fixture",
    canonicalRepository: "owner/repo", inventoryRevision: "c".repeat(64), digest, layout, recipientKey };
  return { input, snapshot: { namespace, digest, layout, files } };
}
describe("private encrypted snapshot pages", () => {
  it("preserves exact bytes over multiple bounded pages and verifies the final manifest", async () => {
    const { input, snapshot } = await fixture(1001);
    const offsets: number[] = [];
    const received = await receiveReceiptSnapshot(input, owner, privateKey, async request => {
      offsets.push(request.offset);
      const envelope = sealReceiptSnapshotPage(request, owner, snapshot);
      expect(JSON.stringify(envelope)).not.toContain("fixture-private-target");
      return envelope;
    });
    expect(offsets).toEqual([0, 1000]);
    expect(received).toEqual({ ...snapshot, workspaceId: input.workspaceId });
  });
  it("rejects altered ciphertext, replay at another offset, owner, revision or recipient", async () => {
    const { input, snapshot } = await fixture(2);
    const request = { ...input, offset: 0 };
    const envelope = sealReceiptSnapshotPage(request, owner, snapshot);
    if (envelope.state !== "encrypted") throw new Error("fixture");
    const open = (value: unknown = envelope) => openReceiptSnapshotPage(request, owner, privateKey, value);
    expect(open().files).toEqual(snapshot.files);
    const ciphertext = Buffer.from(envelope.ciphertext, "base64"); ciphertext[0]! ^= 1;
    expect(() => open({ ...envelope, ciphertext: ciphertext.toString("base64") })).toThrow();
    expect(() => openReceiptSnapshotPage({ ...request, offset: 1 }, owner, privateKey, envelope)).toThrow();
    expect(() => openReceiptSnapshotPage({ ...request, inventoryRevision: "d".repeat(64) }, owner, privateKey, envelope)).toThrow();
    expect(() => openReceiptSnapshotPage(request, "foreign", privateKey, envelope)).toThrow();
    const wrong = generateKeyPairSync("rsa", { modulusLength: 3072 }).privateKey;
    expect(() => openReceiptSnapshotPage(request, owner, wrong, envelope)).toThrow();
    await expect(receiveReceiptSnapshot(input, owner, privateKey, async req =>
      sealReceiptSnapshotPage(req, owner, { ...snapshot, files: snapshot.files.slice(0,1) }))).rejects.toThrow();
  });
  it("keeps quarantine separate from attributed migration and refuses an empty or relabeled set", async () => {
    const { input, snapshot } = await fixture(2, "old-fixture");
    const received = await receiveReceiptSnapshot(input, owner, privateKey, async req => sealReceiptSnapshotPage(req, owner, snapshot));
    expect(received).toEqual({ ...snapshot, observedWorkspaceId: input.workspaceId });
    expect(received).not.toHaveProperty("workspaceId");
    const relabeled = { ...input, layout: "external" as const };
    await expect(receiveReceiptSnapshot(relabeled, owner, privateKey, async req =>
      sealReceiptSnapshotPage(req, owner, { ...snapshot, layout: "external" }))).rejects.toThrow();
    const empty = await fixture(0);
    await expect(receiveReceiptSnapshot(empty.input, owner, privateKey, async req =>
      sealReceiptSnapshotPage(req, owner, empty.snapshot))).resolves.toMatchObject({ files: [] });
  });
});
