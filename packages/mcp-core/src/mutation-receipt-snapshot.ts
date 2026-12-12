import { createHash } from "node:crypto";
import { parseMutationReceipt, type MutationReceipt } from "./mutation-receipts.js";

export interface MutationReceiptSnapshotFile {
  readonly name: string;
  readonly content: Uint8Array;
}
export interface MutationReceiptSnapshotManifest {
  readonly workspaceId: string;
  readonly namespace: string;
  readonly count: number;
  readonly digest: string;
}

const hash = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const SHA = /^[a-f0-9]{64}$/u;

/** Shared private snapshot verifier. It never changes receipt state or grants writer authority. */
export function verifyMutationReceiptSnapshot(
  files: Iterable<MutationReceiptSnapshotFile>,
  manifest: MutationReceiptSnapshotManifest,
  visit: (receipt: MutationReceipt, slot: number, file: MutationReceiptSnapshotFile) => void = () => {},
) {
  if (!manifest.workspaceId || !SHA.test(manifest.namespace) || !SHA.test(manifest.digest) ||
      !Number.isSafeInteger(manifest.count) || manifest.count < 0 || manifest.count > 10_000) {
    throw new Error("GIT_RECEIPT_MANIFEST_MISMATCH");
  }
  const hashes: string[] = [];
  const counts = { reserved: 0, executing: 0, completed: 0, reconciliation_required: 0 };
  let previous = "";
  let budget = 32 * 1024 * 1024;
  for (const file of files) {
    const { name, content } = file;
    if (typeof name !== "string" || name <= previous || !/^[a-f0-9]{64}\.json$/u.test(name) ||
        !Buffer.isBuffer(content) || content.length === 0 || content.length > Math.min(512 * 1024, budget) ||
        hashes.length >= manifest.count) throw new Error("GIT_RECEIPT_INVALID_SNAPSHOT");
    let receipt: MutationReceipt;
    try {
      receipt = parseMutationReceipt(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content)));
    } catch {
      throw new Error("GIT_RECEIPT_INVALID_SNAPSHOT");
    }
    if (receipt.identity.workspaceId !== manifest.workspaceId || name !== hash(receipt.identity.idempotencyKey) + ".json") {
      throw new Error("GIT_RECEIPT_INVALID_SNAPSHOT");
    }
    budget -= content.length;
    previous = name;
    counts[receipt.state]++;
    hashes.push(name + ":" + hash(content));
    visit(receipt, hashes.length, file);
  }
  if (hashes.length !== manifest.count || hash(JSON.stringify([manifest.namespace, hashes])) !== manifest.digest) {
    throw new Error("GIT_RECEIPT_MANIFEST_MISMATCH");
  }
  return { count: manifest.count, digest: manifest.digest, counts };
}
