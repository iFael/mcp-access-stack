import { beforeAll, describe, expect, it } from "@jest/globals";
import { SignJWT } from "edge-browser-jose";
import {
  verifyBrowserOnlyProof,
  type BrowserOnlyProofExpectation,
} from "../src/control-plane/browser-only-proof-verifier.js";

const proofType = "mcp-browser-only-proof+jwt";
const issuedAt = 1_750_000_000;
const observedAt = (issuedAt + 5) * 1000;
const expires = issuedAt + 30;
const attemptId = "bca_10000000-2000-4000-8000-100000000003";
let fixtureKey: CryptoKey;
let expectation: BrowserOnlyProofExpectation;
let baseClaims: Record<string, unknown>;

type Header = Parameters<SignJWT["setProtectedHeader"]>[0];

function signProof(
  overrides: Record<string, unknown> = {},
  header: Header = { alg: "Ed25519", typ: proofType },
  key = fixtureKey,
): Promise<string> {
  return new SignJWT({ ...baseClaims, ...overrides }).setProtectedHeader(header).sign(key);
}

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as CryptoKeyPair;
  fixtureKey = pair.privateKey;
  expect(fixtureKey.extractable).toBe(false);
  const publicKeySpkiDer = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", publicKeySpkiDer));
  const keyFingerprint = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  expectation = {
    binding: {
      attemptId,
      ownerUserId: "usr_10000000-2000-4000-8000-100000000001",
      registrationId: "brg_10000000-2000-4000-8000-100000000002",
      runtimeId: "rt_10000000-2000-4000-8000-100000000004",
      browserEpoch: "10000000-2000-4000-8000-100000000005",
      connectionGeneration: 3,
      purpose: "browser-only",
      audience: "https://edge.example.test/browser-proof",
      keyFingerprint,
      keyVersion: 2,
    },
    issuer: "urn:example:fixture-browser-identity",
    subject: "urn:example:fixture-browser-subject",
    windowStartsAtMs: issuedAt * 1000,
    windowExpiresAtMs: (issuedAt + 90) * 1000,
    publicKeySpkiDer,
  };
  const { attemptId: jti, audience: aud, ...bindingClaims } = expectation.binding;
  baseClaims = {
    ...bindingClaims, jti, aud, iss: expectation.issuer, sub: expectation.subject,
    iat: issuedAt, exp: expires,
  };
});

describe("isolated browser-only JOSE proof", () => {
  it("returns only the expected binding and the checked signed deadline", async () => {
    await expect(verifyBrowserOnlyProof(await signProof(), expectation, () => observedAt)).resolves.toEqual({
      attestation: { ...expectation.binding, state: "verified" },
      validUntilMs: expires * 1000,
    });
  });

  it("denies a signature from another key or a mismatched server pin", async () => {
    const otherPair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as CryptoKeyPair;
    expect(otherPair.privateKey.extractable).toBe(false);
    const otherSignature = await signProof({}, { alg: "Ed25519", typ: proofType }, otherPair.privateKey);
    await expect(verifyBrowserOnlyProof(otherSignature, expectation, () => observedAt)).resolves.toBeNull();
    const wrongPin = {
      ...expectation, binding: { ...expectation.binding, keyFingerprint: "0".repeat(64) },
    };
    await expect(verifyBrowserOnlyProof(await signProof(), wrongPin, () => observedAt)).resolves.toBeNull();
  });

  it.each([
    { alg: "EdDSA", typ: proofType },
    { alg: "Ed25519", typ: "application/mcp-browser-only-proof+jwt" },
    { alg: "Ed25519", typ: "MCP-BROWSER-ONLY-PROOF+JWT" },
    { alg: "Ed25519", typ: "JWT" },
    { alg: "Ed25519" },
    { alg: "Ed25519", typ: proofType, kid: "peer-key-label" },
    { alg: "Ed25519", typ: proofType, jku: "https://keys.example.test/" },
    { alg: "Ed25519", typ: proofType, jwk: { kty: "OKP", crv: "Ed25519" } },
  ] satisfies Header[])("denies a disallowed protected header %j", async header => {
    await expect(verifyBrowserOnlyProof(await signProof({}, header), expectation, () => observedAt)).resolves.toBeNull();
  });

  it.each([
    ["iss", "urn:example:different-issuer"],
    ["sub", "urn:example:different-subject"],
    ["aud", "https://edge.example.test/browser-proof/"],
    ["aud", ["https://edge.example.test/browser-proof"]],
    ["ownerUserId", "usr_10000000-2000-4000-8000-100000000011"],
    ["registrationId", "brg_10000000-2000-4000-8000-100000000012"],
    ["jti", "bca_10000000-2000-4000-8000-100000000013"],
    ["runtimeId", "rt_10000000-2000-4000-8000-100000000014"],
    ["browserEpoch", "10000000-2000-4000-8000-100000000015"],
    ["connectionGeneration", 4],
    ["purpose", "primary"],
    ["keyFingerprint", "0".repeat(64)],
    ["keyVersion", 3],
    ["runtimeId", undefined],
    ["exp", undefined],
    ["nbf", issuedAt],
  ] as const)("denies a correctly signed but wrong or missing %s", async (claim, value) => {
    await expect(verifyBrowserOnlyProof(await signProof({ [claim]: value }), expectation, () => observedAt)).resolves.toBeNull();
  });

  it.each([
    { iat: issuedAt - 1 },
    { iat: issuedAt + 6 },
    { iat: issuedAt + 0.5 },
    { exp: expires + 0.5 },
    { exp: issuedAt + 5 },
    { exp: issuedAt + 61 },
  ])("denies a signed but out-of-policy timestamp %j", async timestamps => {
    await expect(verifyBrowserOnlyProof(await signProof(timestamps), expectation, () => observedAt)).resolves.toBeNull();
  });

  it("does not accept a signed expiry outside the trusted window", async () => {
    const earlierDeadline = { ...expectation, windowExpiresAtMs: (issuedAt + 20) * 1000 };
    await expect(verifyBrowserOnlyProof(await signProof(), earlierDeadline, () => observedAt)).resolves.toBeNull();
  });

  it("denies a proof that expires while verification is pending", async () => {
    let reads = 0;
    const clock = () => reads++ === 0 ? observedAt : expires * 1000;
    await expect(verifyBrowserOnlyProof(await signProof(), expectation, clock)).resolves.toBeNull();
    expect(reads).toBe(2);
  });

  it("denies oversized, malformed, and non-string proof input", async () => {
    for (const input of ["x".repeat(4097), "not-a-jwt", undefined]) {
      await expect(verifyBrowserOnlyProof(input, expectation, () => observedAt)).resolves.toBeNull();
    }
  });
});
