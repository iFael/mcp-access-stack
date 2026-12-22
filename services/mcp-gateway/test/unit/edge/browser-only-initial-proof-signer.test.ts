import { describe, expect, it } from "@jest/globals";

import {
  prepareBrowserOnlyInitialProof,
  prepareBrowserOnlyChallengeRequest,
  signBrowserOnlyInitialProof,
  type BrowserOnlySignerBinding,
} from "../../../src/edge/browser-only-initial-proof-signer.js";

const issuedAt = 1_950_000_000_000;
const now = issuedAt + 2_125;
const expires = issuedAt + 17_999;
const audience = "https://edge.example.test/connector";
const ownerUserId = "usr_10000000-2000-4000-8000-100000000001";
const registrationId = "brg_10000000-2000-4000-8000-100000000002";
const runtimeId = "rt_10000000-2000-4000-8000-100000000003";
const operationId = "10000000-2000-4000-8000-100000000004";
const attemptId = "bca_10000000-2000-4000-8000-100000000005";
const nonce = "bcn_10000000-2000-4000-8000-100000000006";
const browserEpoch = "10000000-2000-4000-8000-100000000007";
const keyFingerprint = "a".repeat(64);
const binding = {
  audience, ownerUserId, registrationId, runtimeId, slotRevision: 5,
  purpose: "browser-only", keyVersion: 1, keyFingerprint, grantExpiresAtMs: issuedAt + 31_000,
} satisfies BrowserOnlySignerBinding;
const challenge = {
  version: 2, state: "pending-proof", enrollmentOperationId: operationId,
  audience, ownerUserId, registrationId, runtimeId, slotRevision: 5,
  purpose: "browser-only", keyVersion: 1, keyFingerprint,
  attemptId, nonce, browserEpoch, connectionGeneration: 2, issuedAtMs: issuedAt, expiresAtMs: expires,
};
const claims = {
  iss: registrationId, sub: runtimeId, aud: audience, jti: attemptId, iat: 1_950_000_002, exp: 1_950_000_017,
  ownerUserId, registrationId, runtimeId, browserEpoch, connectionGeneration: 2,
  purpose: "browser-only", keyFingerprint, keyVersion: 1, slotRevision: 5, nonce,
};

describe("VM2 initial proof claim admission", () => {
  it("v2 root-pinned binding signs only a short fresh Edge challenge after historical enrollment expiry", () => {
    const later = binding.grantExpiresAtMs + 1000;
    const next = {...challenge,issuedAtMs:later-1,expiresAtMs:later+17_999};
    expect(prepareBrowserOnlyInitialProof(next,binding,later)).toBeNull();
    expect(prepareBrowserOnlyChallengeRequest(binding,"bcr_"+operationId,later)).toBeNull();
    expect(prepareBrowserOnlyInitialProof(next,{...binding,schemaVersion:2},later)).not.toBeNull();
    expect(prepareBrowserOnlyChallengeRequest({...binding,schemaVersion:2},"bcr_"+operationId,later)).not.toBeNull();
    expect(prepareBrowserOnlyInitialProof({...next,expiresAtMs:later+60_001},{...binding,schemaVersion:2},later)).toBeNull();
  });
  it("constructs only the exact claims accepted by Edge and never rounds expiration up", async () => {
    expect(prepareBrowserOnlyInitialProof(challenge, binding, now)).toEqual({
      payload: claims, expiresAtMs: 1_950_000_017_000,
    });
  });

  it("accepts a configured non-v4 runtime while applying the Edge ID rules", () => {
    const runtimeId = "rt_10000000-2000-7000-8000-100000000003";
    expect(prepareBrowserOnlyInitialProof({ ...challenge, runtimeId }, { ...binding, runtimeId }, now)?.payload)
      .toMatchObject({ runtimeId, sub: runtimeId });
    const malformed = "rt_10000000-2000-9000-8000-100000000003";
    expect(prepareBrowserOnlyInitialProof({ ...challenge, runtimeId: malformed }, { ...binding, runtimeId: malformed }, now))
      .toBeNull();
    expect(prepareBrowserOnlyInitialProof({
      ...challenge, runtimeId, nonce: "bcn_10000000-2000-7000-8000-100000000006",
    }, { ...binding, runtimeId }, now)).toBeNull();
  });

  it("rejects altered or noncanonical challenges rather than signing peer-controlled claims", async () => {
    const variants = [
      null, [], { ...challenge, version: 1 }, { ...challenge, state: "bound-inactive" },
      { ...challenge, ownerUserId: "usr_10000000-2000-4000-8000-100000000008" },
      { ...challenge, registrationId: "brg_10000000-2000-4000-8000-100000000008" },
      { ...challenge, runtimeId: "rt_10000000-2000-4000-8000-100000000008" },
      { ...challenge, audience: "https://other.example.test/connector" },
      { ...challenge, audience: [audience] }, { ...challenge, purpose: "primary" }, { ...challenge, slotRevision: 4 },
      { ...challenge, keyVersion: 2 }, { ...challenge, keyFingerprint: "b".repeat(64) }, { ...challenge, keyFingerprint: "A".repeat(64) },
      { ...challenge, attemptId: "old-proof" }, { ...challenge, nonce: attemptId },
      { ...challenge, nonce: "bcn_10000000-2000-4000-8000-100000000005" },
      { ...challenge, browserEpoch: "invalid" }, { ...challenge, connectionGeneration: 0 },
      { ...challenge, connectionGeneration: 1.5 }, { ...challenge, enrollmentOperationId: "invalid" },
      { ...challenge, issuedAtMs: now + 1 }, { ...challenge, expiresAtMs: issuedAt + 60_001 },
      { ...challenge, expiresAtMs: binding.grantExpiresAtMs + 1 }, { ...challenge, spare: true },
    ];
    for (const input of variants) {
      expect(prepareBrowserOnlyInitialProof(input, binding, now)).toBeNull();
    }
    const getter = { ...challenge };
    let reads = 0;
    Object.defineProperty(getter, "nonce", { enumerable: true, get() { reads += 1; return nonce; } });
    expect(prepareBrowserOnlyInitialProof(getter, binding, now)).toBeNull();
    expect(reads).toBe(0);
  });

  it("rejects a noncanonical pin audience, a clock outside the window and no remaining whole JWT second", async () => {
    for (const outside of [issuedAt - 1, 1_950_000_017_000, expires, NaN]) {
      expect(prepareBrowserOnlyInitialProof(challenge, binding, outside)).toBeNull();
    }
    for (const url of [
      "http://edge.example.test/connector", "https://edge.example.test/connector?x=1",
      "https://edge.example.test/connector#anchor", "https://x@edge.example.test/connector",
      "https://EDGE.example.test/connector", "https://edge.example.test/mcp",
    ]) {
      expect(prepareBrowserOnlyInitialProof({ ...challenge, audience: url }, { ...binding, audience: url }, now)).toBeNull();
    }
  });
});

async function ed25519FixturePair(extractable = false) {
  const pair = await crypto.subtle.generateKey("Ed25519", extractable, ["sign", "verify"]);
  if (!("privateKey" in pair) || !("publicKey" in pair) ||
      pair.privateKey.type !== "private" || pair.publicKey.type !== "public" ||
      pair.privateKey.algorithm.name !== "Ed25519" || pair.publicKey.algorithm.name !== "Ed25519" ||
      pair.privateKey.extractable !== extractable ||
      !pair.privateKey.usages.includes("sign") || !pair.publicKey.usages.includes("verify")) {
    throw new Error("Expected a usable Ed25519 fixture key pair");
  }
  return pair;
}

describe("VM2 initial proof with genuine JOSE", () => {
  it("emits a JWT only the enrolled public key verifies, with the exact configured context", async () => {
    const { jwtVerify } = await import("edge-browser-jose");
    const pair = await ed25519FixturePair();
    const wrong = await ed25519FixturePair();
    const publicSpki = await crypto.subtle.exportKey("spki", pair.publicKey);
    const fingerprint = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", publicSpki)), byte =>
      byte.toString(16).padStart(2, "0")).join("");
    const token = await signBrowserOnlyInitialProof(
      { ...challenge, keyFingerprint: fingerprint }, { ...binding, keyFingerprint: fingerprint }, pair.privateKey, () => now,
    );
    expect(typeof token).toBe("string");
    if (!token) throw new Error("No signed proof was returned");
    const options = { algorithms: ["Ed25519"], typ: "mcp-browser-only-initial-proof-v2+jwt",
      issuer: registrationId, subject: runtimeId, audience, currentDate: new Date(now) };
    const verified = await jwtVerify(token, pair.publicKey, options);
    expect(verified.protectedHeader).toEqual({ alg: "Ed25519", typ: "mcp-browser-only-initial-proof-v2+jwt" });
    expect(verified.payload).toEqual({ ...claims, keyFingerprint: fingerprint });
    await expect(jwtVerify(token, wrong.publicKey, options)).rejects.toThrow();
  });

  it("does not return a signature for a non-signing key, a retreating clock or a late acknowledgement", async () => {
    const pair = await ed25519FixturePair();
    const exportable = await ed25519FixturePair(true);
    for (const wrongKey of [pair.publicKey, exportable.privateKey]) {
      await expect(signBrowserOnlyInitialProof(challenge, binding, wrongKey, () => now)).resolves.toBeNull();
    }
    for (const finalClock of [now - 1, 1_950_000_017_000]) {
      const times = [now, finalClock];
      await expect(signBrowserOnlyInitialProof(challenge, binding, pair.privateKey, () =>
        times.shift() ?? finalClock)).resolves.toBeNull();
      expect(times).toHaveLength(0);
    }
  });
});
