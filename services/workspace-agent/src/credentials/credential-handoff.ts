import {
  createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync,
  randomBytes, randomUUID, type KeyObject,
} from "node:crypto";

// A process-local, single-use handoff. Only trusted server code registers consumers.
// Identity and workspace must come from the authenticated transport, not model args.
// Never expose submit() or a secret-reading operation through MCP tool schemas.
export type CredentialBinding = Readonly<{
  ownerUserId: string;
  workspaceId: string;
  provider: string;
  consumer: string;
  operationId: string;
}>;

export type CredentialConsumer = Readonly<{
  provider: string;
  consumer: string;
  // The implementation owns external idempotency and must not log or retain secret.
  execute: (binding: CredentialBinding, secret: Buffer) => Promise<void>;
}>;

export type CredentialChallenge = Readonly<{
  id: string;
  publicKey: string;
  salt: string;
  context: string;
  expiresAt: number;
}>;

// All binary fields use canonical unpadded base64url. The client uses P-256 ECDH,
// HKDF-SHA256 (context as info) and AES-256-GCM (context as additional data).
export type CredentialEnvelope = Readonly<{
  publicKey: string;
  iv: string;
  ciphertext: string;
  tag: string;
}>;

export type CredentialHandoffState =
  | "awaiting_input" | "ready" | "running" | "succeeded" | "outcome_unknown"
  | "cancelled" | "expired" | "denied";

type Entry = {
  binding: CredentialBinding;
  challenge: CredentialChallenge;
  state: Exclude<CredentialHandoffState, "denied">;
  key: KeyObject | undefined;
  secret: Buffer | undefined;
  attempts: number;
  retireAt: number | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
};

const TTL_MS = 5 * 60_000;
const RECEIPT_TTL_MS = 24 * 60 * 60_000;
const MAX_ACTIVE = 32;
const MAX_ENTRIES = 1024;
const MAX_SECRET_BYTES = 16_384;
const MAX_ATTEMPTS = 3;
const FIELD = /^[a-zA-Z0-9._:-]{1,200}$/u;
const FIELDS = ["ownerUserId", "workspaceId", "provider", "consumer", "operationId"] as const;

function validBinding(binding: CredentialBinding): boolean {
  return !!binding && FIELDS.every(key => typeof binding[key] === "string" && FIELD.test(binding[key]));
}
function bindingKey(binding: CredentialBinding): string {
  return JSON.stringify(FIELDS.map(key => binding[key]));
}
function operationKey(binding: CredentialBinding): string {
  return JSON.stringify([binding.ownerUserId, binding.workspaceId, binding.operationId]);
}
function consumerKey(provider: string, consumer: string): string {
  return JSON.stringify([provider, consumer]);
}

function decode(value: string, max: number): Buffer {
  if (typeof value !== "string" || value.length === 0 ||
      value.length > Math.ceil(max * 4 / 3) || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error("invalid_envelope");
  }
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length === 0 || bytes.length > max || bytes.toString("base64url") !== value) {
    throw new Error("invalid_envelope");
  }
  return bytes;
}

export class CredentialHandoff {
  private readonly consumers = new Map<string, CredentialConsumer>();
  private readonly entries = new Map<string, Entry>();
  private readonly operations = new Map<string, Entry>();
  private closed = false;

  constructor(consumers: readonly CredentialConsumer[], private readonly now: () => number = Date.now) {
    for (const consumer of consumers) {
      const key = consumerKey(consumer.provider, consumer.consumer);
      if (!FIELD.test(consumer.provider) || !FIELD.test(consumer.consumer) ||
          typeof consumer.execute !== "function" || this.consumers.has(key)) {
        throw new Error("invalid_consumer_registration");
      }
      this.consumers.set(key, Object.freeze({ ...consumer }));
    }
  }

  // A repeat of the same operation returns the same challenge until terminal.
  // Completed/expired operation IDs cannot be re-armed within this runtime.
  request(binding: CredentialBinding): CredentialChallenge | undefined {
    if (this.closed || !validBinding(binding) ||
        !this.consumers.has(consumerKey(binding.provider, binding.consumer))) return;
    this.pruneReceipts();
    const existing = this.operations.get(operationKey(binding));
    if (existing) {
      if (bindingKey(existing.binding) !== bindingKey(binding)) return;
      this.expire(existing);
      return existing.state === "awaiting_input" || existing.state === "ready"
        ? existing.challenge : undefined;
    }
    // Do not silently evict receipts or rotate keys to make space.
    if (this.entries.size >= MAX_ENTRIES ||
        [...this.entries.values()].filter(entry => entry.retireAt === undefined).length >= MAX_ACTIVE) return;
    const safeBinding = Object.freeze({
      ownerUserId: binding.ownerUserId, workspaceId: binding.workspaceId,
      provider: binding.provider, consumer: binding.consumer, operationId: binding.operationId,
    });
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const id = randomUUID();
    const expiresAt = this.now() + TTL_MS;
    const challenge = Object.freeze({
      id,
      publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
      salt: randomBytes(32).toString("base64url"),
      context: JSON.stringify(["mcp-v3-credential-handoff-v1", id, bindingKey(safeBinding), expiresAt]),
      expiresAt,
    });
    const entry: Entry = {
      binding: safeBinding, challenge, key: privateKey, secret: undefined,
      state: "awaiting_input", attempts: 0, retireAt: undefined, timer: undefined,
    };
    entry.timer = setTimeout(() => {
      if (entry.state === "awaiting_input" || entry.state === "ready") this.finish(entry, "expired");
    }, TTL_MS);
    entry.timer.unref();
    this.entries.set(id, entry);
    this.operations.set(operationKey(safeBinding), entry);
    return challenge;
  }

  // The authenticated owner can inspect a pre-issued ticket, but cannot create
  // a consumer, change its binding, or retrieve a credential.
  inspectForOwner(ownerUserId: string, id: string): Readonly<{
    binding: CredentialBinding;
    state: CredentialHandoffState;
    challenge?: CredentialChallenge;
  }> | undefined {
    if (!FIELD.test(ownerUserId)) return;
    const entry = this.entries.get(id);
    if (!entry || entry.binding.ownerUserId !== ownerUserId) return;
    this.expire(entry);
    return {
      binding: entry.binding,
      state: entry.state,
      ...(entry.state === "awaiting_input" ? { challenge: entry.challenge } : {}),
    };
  }

  submitForOwner(ownerUserId: string, id: string, envelope: CredentialEnvelope): CredentialHandoffState {
    const ticket = this.inspectForOwner(ownerUserId, id);
    return ticket ? this.submit(ticket.binding, id, envelope) : "denied";
  }

  status(binding: CredentialBinding, id: string): CredentialHandoffState {
    return this.bound(binding, id)?.state ?? "denied";
  }

  // For the authenticated, owner-only input surface; encrypted data only.
  submit(binding: CredentialBinding, id: string, envelope: CredentialEnvelope): CredentialHandoffState {
    const entry = this.bound(binding, id);
    if (!entry) return "denied";
    if (entry.state !== "awaiting_input" || !entry.key) return entry.state;
    let shared: Buffer | undefined;
    let aesKey: Buffer | undefined;
    let partial: Buffer | undefined;
    let final: Buffer | undefined;
    try {
      if (!envelope || Object.keys(envelope).sort().join(",") !== "ciphertext,iv,publicKey,tag") {
        throw new Error("invalid_envelope");
      }
      const clientKey = createPublicKey({ key: decode(envelope.publicKey, 256), type: "spki", format: "der" });
      if (clientKey.asymmetricKeyType !== "ec" || clientKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
        throw new Error("invalid_envelope");
      }
      const iv = decode(envelope.iv, 12);
      const tag = decode(envelope.tag, 16);
      const ciphertext = decode(envelope.ciphertext, MAX_SECRET_BYTES);
      if (iv.length !== 12 || tag.length !== 16) throw new Error("invalid_envelope");
      shared = diffieHellman({ privateKey: entry.key, publicKey: clientKey });
      const context = Buffer.from(entry.challenge.context, "utf8");
      aesKey = Buffer.from(hkdfSync("sha256", shared, decode(entry.challenge.salt, 32), context, 32));
      const decipher = createDecipheriv("aes-256-gcm", aesKey, iv, { authTagLength: 16 });
      decipher.setAAD(context);
      decipher.setAuthTag(tag);
      partial = decipher.update(ciphertext);
      final = decipher.final();
      entry.secret = Buffer.concat([partial, final]);
      entry.key = undefined;
      entry.state = "ready";
      return entry.state;
    } catch {
      // No exception contents or ciphertext/plaintext in the receipt.
      if (++entry.attempts >= MAX_ATTEMPTS) this.finish(entry, "cancelled");
      return "denied";
    } finally {
      shared?.fill(0); aesKey?.fill(0); partial?.fill(0); final?.fill(0);
    }
  }

  async execute(binding: CredentialBinding, id: string): Promise<CredentialHandoffState> {
    const entry = this.bound(binding, id);
    if (!entry) return "denied";
    if (entry.state !== "ready" || !entry.secret) return entry.state;
    const consumer = this.consumers.get(consumerKey(entry.binding.provider, entry.binding.consumer));
    if (!consumer) {
      this.finish(entry, "cancelled");
      return "denied";
    }
    // Claim before awaiting anything; the second caller cannot dispatch.
    const secret = entry.secret;
    entry.secret = undefined;
    entry.state = "running";
    this.clearTimer(entry);
    try {
      await consumer.execute(entry.binding, secret);
      entry.state = "succeeded";
    } catch {
      // The external operation may have taken effect. Never auto-retry.
      entry.state = "outcome_unknown";
    } finally {
      secret.fill(0);
      entry.retireAt = this.now() + RECEIPT_TTL_MS;
    }
    return entry.state;
  }

  cancel(binding: CredentialBinding, id: string): CredentialHandoffState {
    const entry = this.bound(binding, id);
    if (!entry) return "denied";
    if (entry.state === "awaiting_input" || entry.state === "ready") this.finish(entry, "cancelled");
    return entry.state;
  }

  close(): void {
    this.closed = true;
    for (const entry of this.entries.values()) {
      if (entry.state === "awaiting_input" || entry.state === "ready") this.finish(entry, "cancelled");
    }
  }

  // Retained receipts are process-local, bounded and never contain secret material.
  // Durable external operation IDs must still be reconciled by the consumer.
  private pruneReceipts(): void {
    for (const [id, entry] of this.entries) {
      this.expire(entry);
      if (entry.retireAt !== undefined && entry.retireAt <= this.now()) {
        this.entries.delete(id);
        this.operations.delete(operationKey(entry.binding));
      }
    }
  }

  private bound(binding: CredentialBinding, id: string): Entry | undefined {
    if (!validBinding(binding)) return;
    const entry = this.entries.get(id);
    if (!entry || bindingKey(binding) !== bindingKey(entry.binding)) return;
    this.expire(entry);
    return entry;
  }

  private expire(entry: Entry): void {
    if ((entry.state === "awaiting_input" || entry.state === "ready") &&
        this.now() >= entry.challenge.expiresAt) this.finish(entry, "expired");
  }

  private clearTimer(entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
  }

  private finish(entry: Entry, state: "expired" | "cancelled"): void {
    this.clearTimer(entry);
    entry.key = undefined;
    entry.secret?.fill(0);
    entry.secret = undefined;
    entry.state = state;
    entry.retireAt = this.now() + RECEIPT_TTL_MS;
  }
}
