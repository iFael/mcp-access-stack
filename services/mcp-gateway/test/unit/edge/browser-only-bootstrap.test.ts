import { describe, expect, it } from "@jest/globals";
import {
  prepareBrowserOnlyChallengeRequest,
  type BrowserOnlySignerBinding,
} from "../../../src/edge/browser-only-initial-proof-signer.js";
import { connectBrowserOnlyVm2Once as connect } from "../../../src/edge/browser-only-bootstrap.js";

const start = 1_950_000_000_000;
const now = start + 2_125;
const audience = "https://edge.example.test/connector";
const ownerUserId = "usr_10000000-2000-4000-8000-100000000001";
const registrationId = "brg_10000000-2000-4000-8000-100000000002";
const runtimeId = "rt_10000000-2000-7000-8000-100000000003";
const requestId = "bcr_10000000-2000-4000-8000-100000000005";
const attemptId = "bca_10000000-2000-4000-8000-100000000006";
const nonce = "bcn_10000000-2000-4000-8000-100000000007";
const browserEpoch = "10000000-2000-4000-8000-100000000008";
const keyFingerprint = "a".repeat(64);
const binding = {
  audience, ownerUserId, registrationId, runtimeId, purpose: "browser-only",
  slotRevision: 5, keyVersion: 1, keyFingerprint, grantExpiresAtMs: start + 20_999,
} satisfies BrowserOnlySignerBinding;
const expected = {
  iss: registrationId, sub: runtimeId, aud: audience, jti: requestId, iat: 1_950_000_002, exp: 1_950_000_020,
  ownerUserId, registrationId, runtimeId, purpose: "browser-only-challenge-request", slotRevision: 5, keyVersion: 1,
  keyFingerprint,
};
const challenge = {
  ownerUserId, registrationId, runtimeId, audience, purpose: "browser-only", slotRevision: 5, keyVersion: 1, keyFingerprint,
  version: 2, state: "pending-proof", enrollmentOperationId: "10000000-2000-4000-8000-100000000004",
  attemptId, nonce, browserEpoch, connectionGeneration: 2, issuedAtMs: start, expiresAtMs: start + 16_999,
};

describe("VM2 bootstrap request claims", () => {
  it("emits only the distinct request claims and floors the earlier enrollment deadline", async () => {
    expect(prepareBrowserOnlyChallengeRequest(binding, requestId, now)).toEqual({
      payload: expected, expiresAtMs: 1_950_000_020_000,
    });
  });

  it("caps a request at 30 seconds and never lets another proof ID or audience become a request", async () => {
    const plan = prepareBrowserOnlyChallengeRequest;
    expect(plan({ ...binding, grantExpiresAtMs: start + 100_000 }, requestId, now)).toMatchObject({
      payload: { exp: 1_950_000_032 }, expiresAtMs: 1_950_000_032_000,
    });
    for (const id of [attemptId, requestId.toUpperCase(), "bcr_10000000-2000-7000-8000-100000000005"]) {
      expect(plan(binding, id, now)).toBeNull();
    }
    expect(plan(binding, requestId, 1_950_000_020_000)).toBeNull();
    expect(plan({ ...binding, audience: audience + "?x=1" }, requestId, now)).toBeNull();
  });
});

async function enrolled() {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  if (!("privateKey" in pair) || !("publicKey" in pair) ||
      pair.privateKey.type !== "private" || pair.publicKey.type !== "public" ||
      pair.privateKey.algorithm.name !== "Ed25519" || pair.publicKey.algorithm.name !== "Ed25519" ||
      pair.privateKey.extractable !== false ||
      !pair.privateKey.usages.includes("sign") || !pair.publicKey.usages.includes("verify")) {
    throw new Error("Expected a usable Ed25519 fixture key pair");
  }
  const spki = await crypto.subtle.exportKey("spki", pair.publicKey);
  const fingerprint = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", spki)), value =>
    value.toString(16).padStart(2, "0")).join("");
  return { pair, binding: { ...binding, keyFingerprint: fingerprint }, challenge: { ...challenge, keyFingerprint: fingerprint } };
}

describe("VM2 bootstrap exchange using genuine JOSE and fake transport", () => {
  it("makes one credential-free POST and one distinct proof presentation to the same endpoint", async () => {
    const { jwtVerify } = await import("edge-browser-jose");
    const f = await enrolled();
    const calls: string[] = [];
    const common = { algorithms: ["Ed25519"], issuer: registrationId, subject: runtimeId, audience, currentDate: new Date(now) };
    const result = await connect(f.binding, f.pair.privateKey, {
      async requestChallenge(request) {
        calls.push("request");
        expect(request.url).toBe(audience + "?protocol=3");
        expect(request.method).toBe("POST");
        expect(request.redirect).toBe("error");
        expect(request.credentials).toBe("omit");
        expect(request.headers.get("x-mcp-connector-role")).toBe("browser-only");
        expect(request.headers.get("content-type")).toBe("application/jwt");
        expect(request.headers.has("authorization")).toBe(false);
        expect(request.headers.has("cookie")).toBe(false);
        const verified = await jwtVerify(await request.text(), f.pair.publicKey, {
          ...common, typ: "mcp-browser-only-challenge-request-v2+jwt",
        });
        expect(verified.protectedHeader).toEqual({ alg: "Ed25519", typ: "mcp-browser-only-challenge-request-v2+jwt" });
        const jti = expect.stringMatching(/^bcr_[0-9a-f-]{36}$/u);
        expect(verified.payload).toEqual({ ...expected, jti, keyFingerprint: f.binding.keyFingerprint });
        return { kind: "issued", challenge: f.challenge };
      },
      async attach(input) {
        calls.push("attach");
        const { proof, ...data } = input;
        expect(data).toEqual({ endpoint: "wss://edge.example.test/connector?protocol=3",
          role: "browser-only", attemptId, expiresAtMs: 1_950_000_016_000 });
        const verified = await jwtVerify(proof, f.pair.publicKey, { ...common, typ: "mcp-browser-only-initial-proof-v2+jwt" });
        expect(verified.payload).toEqual({
          ...expected, jti: attemptId, exp: 1_950_000_016, keyFingerprint: f.binding.keyFingerprint,
          purpose: "browser-only", nonce, browserEpoch, connectionGeneration: 2,
        });
        return "attached";
      },
    }, () => now);
    expect(result).toEqual({ kind: "attached", receipt: {
      ownerUserId: binding.ownerUserId, registrationId: binding.registrationId, runtimeId: binding.runtimeId,
      audience: binding.audience, slotRevision: binding.slotRevision, keyVersion: binding.keyVersion,
      keyFingerprint: f.binding.keyFingerprint, attemptId, browserEpoch, connectionGeneration: 2,
      leaseCeilingAtMs: Math.floor(challenge.expiresAtMs / 1000) * 1000,
    } });
    expect(calls).toEqual(["request", "attach"]);
  });

  it("never presents an ambiguous, changed or expired challenge and never retries side effects", async () => {
    // Fail explicitly without the approved package; no mock passes this gate.
    await import("edge-browser-jose");
    const f = await enrolled();
    for (const variant of ["lost request", "unconfirmed", "changed", "expired", "lost attach", "late attach"] as const) {
      let clock = now;
      let requested = 0;
      let attached = 0;
      const result = await connect(f.binding, f.pair.privateKey, {
        async requestChallenge() {
          requested += 1;
          if (variant === "lost request") throw new Error("fixture request ACK lost");
          if (variant === "unconfirmed") return { kind: "unconfirmed" };
          if (variant === "changed") return { kind: "issued", challenge: { ...f.challenge, slotRevision: 6 } };
          if (variant === "expired") clock = 1_950_000_016_000;
          return { kind: "issued", challenge: f.challenge };
        },
        async attach() {
          attached += 1;
          if (variant === "late attach") {
            clock = 1_950_000_016_000;
            return "attached";
          }
          throw new Error("fixture attach ACK lost");
        },
      }, () => clock);
      expect(requested).toBe(1);
      const attemptedAttach = variant === "lost attach" || variant === "late attach";
      expect(attached).toBe(attemptedAttach ? 1 : 0);
      expect(result).toEqual(variant === "changed" || variant === "expired"
        ? { kind: "denied" } : { kind: "unconfirmed", phase: attemptedAttach ? "attach" : "request" });
    }
  });
});
