import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { webcrypto } from "node:crypto";
import {
  CredentialHandoff, type CredentialBinding, type CredentialChallenge,
  type CredentialConsumer, type CredentialEnvelope,
} from "../../../src/credentials/credential-handoff.js";

const binding: CredentialBinding = {
  ownerUserId: "user-test", workspaceId: "workspace-test",
  provider: "provider-test", consumer: "qualification", operationId: "operation-test",
};
const brokers: CredentialHandoff[] = [];
const synthetic = Buffer.from("synthetic-fixture-not-a-real-credential");
function broker(execute: CredentialConsumer["execute"], now?: () => number) {
  const instance = new CredentialHandoff([{ provider: binding.provider, consumer: binding.consumer, execute }], now);
  brokers.push(instance);
  return instance;
}
afterEach(() => { for (const instance of brokers.splice(0)) instance.close(); });

function bytes(value: string) {
  return new Uint8Array(Buffer.from(value, "base64url"));
}
function encode(value: ArrayBuffer | Uint8Array) {
  return Buffer.from(new Uint8Array(value)).toString("base64url");
}

// Uses the browser-compatible Web Crypto primitives, not the broker's Node
// decrypt implementation. This checks interoperability with an eventual UI.
async function seal(challenge: CredentialChallenge, secret = synthetic): Promise<CredentialEnvelope> {
  const subtle = webcrypto.subtle;
  const serverKey = await subtle.importKey("spki", bytes(challenge.publicKey),
    { name: "ECDH", namedCurve: "P-256" }, false, []);
  const keys = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const shared = await subtle.deriveBits({ name: "ECDH", public: serverKey }, keys.privateKey, 256);
  const base = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const context = new TextEncoder().encode(challenge.context);
  const aes = await subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: bytes(challenge.salt), info: context,
  }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(await subtle.encrypt({
    name: "AES-GCM", iv, additionalData: context, tagLength: 128,
  }, aes, new Uint8Array(secret)));
  return {
    publicKey: encode(await subtle.exportKey("spki", keys.publicKey)),
    iv: encode(iv), ciphertext: encode(encrypted.subarray(0, -16)), tag: encode(encrypted.subarray(-16)),
  };
}

describe("single-use credential handoff", () => {
  it("accepts browser-compatible encryption and wipes the buffer after the registered consumer", async () => {
    let captured: Buffer | undefined;
    const execute = jest.fn(async (actual: CredentialBinding, secret: Buffer) => {
      expect(actual).toEqual(binding);
      expect(secret.equals(synthetic)).toBe(true);
      captured = secret;
    });
    const instance = broker(execute);
    const challenge = instance.request(binding)!;
    expect(instance.request(binding)).toEqual(challenge);
    expect(instance.status(binding, challenge.id)).toBe("awaiting_input");
    expect(await instance.execute(binding, challenge.id)).toBe("awaiting_input");
    expect(instance.submit(binding, challenge.id, await seal(challenge))).toBe("ready");
    expect(await instance.execute(binding, challenge.id)).toBe("succeeded");
    expect(captured?.every(byte => byte === 0)).toBe(true);
    expect(await instance.execute(binding, challenge.id)).toBe("succeeded");
    expect(instance.request(binding)).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("rejects unregistered consumers and different identity, workspace, provider or operation", async () => {
    const execute = jest.fn(async () => {});
    const instance = broker(execute);
    const challenge = instance.request(binding)!;
    const envelope = await seal(challenge);
    for (const field of ["ownerUserId", "workspaceId", "provider", "consumer", "operationId"] as const) {
      const other = { ...binding, [field]: "different" };
      expect(instance.status(other, challenge.id)).toBe("denied");
      expect(instance.submit(other, challenge.id, envelope)).toBe("denied");
      expect(await instance.execute(other, challenge.id)).toBe("denied");
      expect(instance.cancel(other, challenge.id)).toBe("denied");
    }
    expect(instance.request({ ...binding, consumer: "arbitrary-shell" })).toBeUndefined();
    expect(instance.submit(binding, challenge.id, envelope)).toBe("ready");
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects reusing an operation ID for a different registered consumer", () => {
    const execute = async () => {};
    const instance = new CredentialHandoff([
      { provider: binding.provider, consumer: binding.consumer, execute },
      { provider: binding.provider, consumer: "another", execute },
    ]);
    brokers.push(instance);
    expect(instance.request(binding)).toBeDefined();
    expect(instance.request({ ...binding, consumer: "another" })).toBeUndefined();
  });

  it("rejects tampered ciphertext, wrong context and invalid encoding; bounds failed submissions", async () => {
    const instance = broker(async () => {});
    const challenge = instance.request(binding)!;
    const other = instance.request({ ...binding, operationId: "other" })!;
    const envelope = await seal(challenge);
    expect(instance.submit(binding, challenge.id, await seal(other))).toBe("denied");
    const tag = Buffer.from(envelope.tag, "base64url");
    tag[0] = tag[0]! ^ 1;
    expect(instance.submit(binding, challenge.id, { ...envelope, tag: tag.toString("base64url") })).toBe("denied");
    expect(instance.submit(binding, challenge.id, { ...envelope, iv: "bad=" })).toBe("denied");
    expect(instance.status(binding, challenge.id)).toBe("cancelled");
    expect(instance.submit(binding, challenge.id, envelope)).toBe("cancelled");
  });

  it("never replaces an accepted secret and never dispatches twice under concurrency", async () => {
    let release!: () => void;
    const execute = jest.fn(async (_binding: CredentialBinding, secret: Buffer) => {
      expect(secret.equals(synthetic)).toBe(true);
      await new Promise<void>(resolve => { release = resolve; });
    });
    const instance = broker(execute);
    const challenge = instance.request(binding)!;
    expect(instance.submit(binding, challenge.id, await seal(challenge))).toBe("ready");
    expect(instance.submit(binding, challenge.id, await seal(challenge, Buffer.from("replacement")))).toBe("ready");
    const first = instance.execute(binding, challenge.id);
    expect(await instance.execute(binding, challenge.id)).toBe("running");
    expect(instance.cancel(binding, challenge.id)).toBe("running");
    release();
    expect(await first).toBe("succeeded");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("expires before dispatch, supports cancellation and fails closed after shutdown", async () => {
    let now = 1000;
    const execute = jest.fn(async () => {});
    const instance = broker(execute, () => now);
    const challenge = instance.request(binding)!;
    expect(instance.submit(binding, challenge.id, await seal(challenge))).toBe("ready");
    now = challenge.expiresAt;
    expect(await instance.execute(binding, challenge.id)).toBe("expired");
    expect(instance.request(binding)).toBeUndefined();
    const next = { ...binding, operationId: "next" };
    const second = instance.request(next)!;
    expect(instance.cancel(next, second.id)).toBe("cancelled");
    const last = { ...binding, operationId: "last" };
    const third = instance.request(last)!;
    instance.close();
    expect(instance.status(last, third.id)).toBe("cancelled");
    expect(instance.request({ ...binding, operationId: "closed" })).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });

  it("retains an unknown outcome without leaking consumer errors or retrying", async () => {
    let captured: Buffer | undefined;
    const execute = jest.fn(async (_binding: CredentialBinding, secret: Buffer) => {
      captured = secret;
      throw new Error(secret.toString("utf8"));
    });
    const instance = broker(execute);
    const challenge = instance.request(binding)!;
    instance.submit(binding, challenge.id, await seal(challenge));
    expect(await instance.execute(binding, challenge.id)).toBe("outcome_unknown");
    expect(captured?.every(byte => byte === 0)).toBe(true);
    expect(await instance.execute(binding, challenge.id)).toBe("outcome_unknown");
    expect(instance.request(binding)).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("bounds active requests without evicting live challenges", () => {
    const instance = broker(async () => {});
    const first = instance.request(binding)!;
    for (let i = 1; i < 32; i++) {
      expect(instance.request({ ...binding, operationId: "op-" + i })).toBeDefined();
    }
    const overflow = { ...binding, operationId: "overflow" };
    expect(instance.request(overflow)).toBeUndefined();
    expect(instance.status(binding, first.id)).toBe("awaiting_input");
    instance.cancel(binding, first.id);
    expect(instance.request(overflow)).toBeDefined();
  });
});
