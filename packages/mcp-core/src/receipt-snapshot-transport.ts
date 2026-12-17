import { createCipheriv, createDecipheriv, createPublicKey, privateDecrypt, publicEncrypt, randomBytes, constants, type KeyObject, createHash } from "node:crypto";
import { z } from "zod";
import { verifyMutationReceiptSnapshot, type MutationReceiptSnapshotFile } from "./mutation-receipt-snapshot.js";
import { parseMutationReceipt } from "./mutation-receipts.js";

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const identifier = z.string().min(1).max(256);
const base64 = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9+/]+={0,2}$/u);
const MAX_PAGE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * MAX_PAGE_BYTES;
export const receiptSnapshotPageInputSchema = z.strictObject({
  operationId: z.string().uuid(), repositoryId: identifier, materializationId: identifier,
  inventoryRevision: sha, workspaceId: identifier, materializationPath: z.string().min(1).max(4096),
  canonicalRepository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u).max(201),
  digest: sha, layout: z.enum(["external", "unattributed-legacy"]),
  offset: z.number().int().min(0).max(10_000), recipientKey: base64(1024),
});
export type ReceiptSnapshotPageInput = z.infer<typeof receiptSnapshotPageInputSchema>;
const envelopeSchema = z.strictObject({
  state: z.literal("encrypted"), wrappedKey: base64(512), iv: base64(16),
  tag: base64(24), ciphertext: base64(2 * MAX_PAGE_BYTES),
});
// The MCP SDK normalizes an object output schema, not a discriminated union.
export const receiptSnapshotPageResultSchema = z.strictObject({
  state: z.enum(["unavailable", "encrypted"]),
  wrappedKey: envelopeSchema.shape.wrappedKey.optional(), iv: envelopeSchema.shape.iv.optional(),
  tag: envelopeSchema.shape.tag.optional(), ciphertext: envelopeSchema.shape.ciphertext.optional(),
}).refine(value => value.state === "encrypted"
  ? envelopeSchema.safeParse(value).success
  : Object.keys(value).length === 1, "Only an encrypted page can carry an envelope.");
export type ReceiptSnapshotPageResult = { state: "unavailable" } | z.infer<typeof envelopeSchema>;
const pageSchema = z.strictObject({
  namespace: sha, count: z.number().int().min(0).max(10_000),
  files: z.array(z.strictObject({ name: z.string().regex(/^[a-f0-9]{64}\.json$/u), bytes: base64(700_000) })).max(10_000),
});
type Snapshot = { namespace: string; digest: string; layout: ReceiptSnapshotPageInput["layout"]; files: readonly MutationReceiptSnapshotFile[] };
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
function invalid(): never { throw new Error("RECEIPT_SNAPSHOT_TRANSPORT_INVALID"); }
function decode(value: string): Buffer {
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) invalid();
  return bytes;
}
function context(input: ReceiptSnapshotPageInput, ownerId: string): Buffer {
  return Buffer.from(JSON.stringify(["receipt-snapshot-v1", ownerId, input.operationId, input.repositoryId,
    input.materializationId, input.inventoryRevision, input.workspaceId, input.materializationPath,
    input.canonicalRepository, input.digest, input.layout, input.offset, input.recipientKey]));
}

/** Encrypt only a bounded page. The recipient key is supplied by the trusted
 * private admission reader, never a public tool argument. */
export function sealReceiptSnapshotPage(input: ReceiptSnapshotPageInput, ownerId: string, snapshot: Snapshot): ReceiptSnapshotPageResult {
  input = receiptSnapshotPageInputSchema.parse(input);
  if (!ownerId || snapshot.digest !== input.digest || snapshot.layout !== input.layout ||
      snapshot.files.length > 10_000 || input.offset > snapshot.files.length ||
      (input.offset === snapshot.files.length && input.offset !== 0)) invalid();
  const recipient = createPublicKey({ key: decode(input.recipientKey), format: "der", type: "spki" });
  if (recipient.asymmetricKeyType !== "rsa" || recipient.asymmetricKeyDetails?.modulusLength !== 3072 ||
      recipient.asymmetricKeyDetails.publicExponent !== 65537n) invalid();
  const files: { name: string; bytes: string }[] = [];
  let remaining = MAX_PAGE_BYTES;
  for (const file of snapshot.files.slice(input.offset)) {
    if (!Buffer.isBuffer(file.content) || file.content.length === 0 || file.content.length > 512 * 1024) invalid();
    if (file.content.length > remaining || files.length >= 1000) break;
    remaining -= file.content.length;
    files.push({ name: file.name, bytes: file.content.toString("base64") });
  }
  const plain = Buffer.from(JSON.stringify(pageSchema.parse({ namespace: snapshot.namespace, count: snapshot.files.length, files })));
  const key = randomBytes(32), iv = randomBytes(12);
  try {
    const aes = createCipheriv("aes-256-gcm", key, iv);
    aes.setAAD(context(input, ownerId));
    const ciphertext = Buffer.concat([aes.update(plain), aes.final()]);
    return envelopeSchema.parse({ state: "encrypted",
      wrappedKey: publicEncrypt({ key: recipient, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, key).toString("base64"),
      iv: iv.toString("base64"), tag: aes.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") });
  } finally { key.fill(0); plain.fill(0); }
}

export function openReceiptSnapshotPage(input: ReceiptSnapshotPageInput, ownerId: string, privateKey: KeyObject, result: unknown) {
  input = receiptSnapshotPageInputSchema.parse(input);
  const envelope = envelopeSchema.parse(result);
  const iv = decode(envelope.iv), tag = decode(envelope.tag);
  if (!ownerId || iv.length !== 12 || tag.length !== 16 || decode(envelope.wrappedKey).length !== 384) invalid();
  const key = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, decode(envelope.wrappedKey));
  try {
    if (key.length !== 32) invalid();
    const aes = createDecipheriv("aes-256-gcm", key, iv);
    aes.setAAD(context(input, ownerId));
    aes.setAuthTag(tag);
    const plain = Buffer.concat([aes.update(decode(envelope.ciphertext)), aes.final()]);
    try {
      const page = pageSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain)));
      const files = page.files.map(file => ({ name: file.name, content: decode(file.bytes) }));
      if (files.length > 1000 || input.offset + files.length > page.count ||
          (files.length === 0 && (page.count !== 0 || input.offset !== 0)) ||
          files.some(file => file.content.length === 0 || file.content.length > 512 * 1024) ||
          files.reduce((n, file) => n + file.content.length, 0) > MAX_PAGE_BYTES) invalid();
      return { namespace: page.namespace, count: page.count, files };
    } finally { plain.fill(0); }
  } finally { key.fill(0); }
}

/** Collect an exact snapshot or fail closed. Quarantine is deliberately a
 * different shape and cannot be passed as an attributed migration snapshot. */
export async function receiveReceiptSnapshot(
  input: Omit<ReceiptSnapshotPageInput, "offset">, ownerId: string, privateKey: KeyObject,
  read: (request: ReceiptSnapshotPageInput) => Promise<unknown>,
) {
  const files: { name: string; content: Buffer }[] = [];
  let count: number | undefined, namespace: string | undefined, remaining = MAX_TOTAL_BYTES;
  do {
    const request = { ...input, offset: files.length };
    const page = openReceiptSnapshotPage(request, ownerId, privateKey, await read(request));
    if ((count !== undefined && count !== page.count) || (namespace !== undefined && namespace !== page.namespace)) invalid();
    count = page.count; namespace = page.namespace;
    for (const file of page.files) {
      if (file.name <= (files.at(-1)?.name ?? "") || file.content.length > remaining) invalid();
      remaining -= file.content.length;
      files.push(file);
    }
  } while (files.length < count);
  if (input.layout === "external") {
    const summary = verifyMutationReceiptSnapshot(files, { workspaceId: input.workspaceId, namespace, count, digest: input.digest });
    if (summary.counts.executing !== 0) invalid();
    return { layout: "external" as const, workspaceId: input.workspaceId, namespace, digest: input.digest, files };
  }
  let mismatch = false;
  const hashes = files.map(file => {
    const receipt = parseMutationReceipt(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.content)));
    if (file.name !== hash(receipt.identity.idempotencyKey) + ".json" || receipt.state === "executing") invalid();
    mismatch ||= receipt.identity.workspaceId !== input.workspaceId;
    return file.name + ":" + hash(file.content);
  });
  if (!mismatch || hash(JSON.stringify([namespace, hashes])) !== input.digest) invalid();
  return { layout: "unattributed-legacy" as const, observedWorkspaceId: input.workspaceId, namespace, digest: input.digest, files };
}
