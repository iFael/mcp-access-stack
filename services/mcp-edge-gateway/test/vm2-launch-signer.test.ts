import assert from "node:assert/strict";
import { test } from "@jest/globals";
import { canonicalVm2LaunchIntent, readVm2LaunchIntent, vm2LaunchIntentSha256 } from "@vs-code-gpt/shared/browser-only-launch-contract";
import signer from "../src/vm2-launch-signer.js";
import { authorityUrl, makeVm2LaunchRequest, signerUrl } from "../src/control-plane/vm2-launch-authority-protocol.js";

const signerToken = "A".repeat(43), authorityToken = "B".repeat(43);
const uuid = "12345678-1234-4321-9234-123456789012";
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function fixture() {
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign","verify"]);
  const spki = await crypto.subtle.exportKey("spki", keys.publicKey);
  const now = Date.now();
  const binding = {
    slotId: "auxiliary", slotRevision: 4, ownerUserId: "usr_" + uuid, registrationId: "brg_" + uuid,
    runtimeId: "rt_" + uuid, keyFingerprint: "1".repeat(64), mcpClientId: "mcp-" + uuid,
    siteId: "fixture", sitePolicyRevision: 3, originSha256: "2".repeat(64), profileId: "fixture",
    sourceCommit: "3".repeat(40), archiveSha256: "4".repeat(64), launcherSha256: "5".repeat(64),
    unitSha256: "6".repeat(64),
  };
  const intent = readVm2LaunchIntent({ version: 1, operationId: uuid, kind: "start", policyRevision: 5, binding,
    priorGeneration: 0, priorChallengeExpiresAtMs: 0, issuedAtMs: now, expiresAtMs: now + 30_000 });
  assert.ok(intent);
  const intentSha256 = await vm2LaunchIntentSha256(intent);
  assert.ok(intentSha256);
  let reads = 0, revokedAtRead = 0;
  const env = {
    MCP_VM2_LAUNCH_SIGNER_TOKEN: signerToken,
    MCP_VM2_LAUNCH_AUTHORITY_TOKEN: authorityToken,
    MCP_VM2_LAUNCH_SIGNER_PKCS8_HEX: hex(await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
    MCP_VM2_LAUNCH_SIGNER_POLICY: JSON.stringify({
      version: 1, enabled: true, policyRevision: intent.policyRevision, binding, issuerSpkiHex: hex(spki),
      issuerSpkiSha256: hex(await crypto.subtle.digest("SHA-256", spki)),
      notBeforeAtMs: now - 10, expiresAtMs: now + 50_000,
    }),
    MCP_VM2_LAUNCH_AUTHORITY: {
      async readReservedLaunch(payload: unknown, suppliedToken: string) {
        assert.equal(suppliedToken, authorityToken);
        assert.deepEqual(payload, {intent,intentSha256});
        if (++reads === revokedAtRead) return null;
        return {state:"reserved",intentSha256,policyRevision:intent.policyRevision,expiresAtMs:intent.expiresAtMs};
      },
    },
  };
  return {
    keys, intent, intentSha256, env, revokeOn: (n: number) => { revokedAtRead = n; }, reads: () => reads,
    request: () => makeVm2LaunchRequest(signerUrl, signerToken, {intent,intentSha256}, AbortSignal.timeout(1000)),
  };
}

test("signs exact domain-separated reserved intent only after two authority observations", async () => {
  const x = await fixture();
  const reply = await signer.fetch(x.request(), x.env);
  assert.equal(reply.status, 200);
  assert.equal(x.reads(), 2);
  const body = await reply.json() as { signature: string };
  assert.deepEqual(Object.keys(body),["signature"]);
  assert.match(body.signature,/^[a-f0-9]{128}$/);
  assert.equal(await crypto.subtle.verify("Ed25519",x.keys.publicKey,Buffer.from(body.signature,"hex"),
    new TextEncoder().encode(canonicalVm2LaunchIntent(x.intent)!)),true);
});

test("wrong caller or changed digest never reaches the independent reader", async () => {
  const x = await fixture();
  assert.equal((await signer.fetch(makeVm2LaunchRequest(signerUrl,authorityToken,{intent:x.intent,intentSha256:x.intentSha256},
    AbortSignal.timeout(1000)),x.env)).status,404);
  assert.equal((await signer.fetch(makeVm2LaunchRequest(signerUrl,signerToken,{intent:x.intent,intentSha256:"0".repeat(64)},
    AbortSignal.timeout(1000)),x.env)).status,404);
  assert.equal(x.reads(),0);
});

test("revocation between signing and reply or disabled/mismatched independent policy fails closed", async () => {
  const x = await fixture();
  x.revokeOn(2);
  assert.equal((await signer.fetch(x.request(),x.env)).status,404);
  assert.equal(x.reads(),2);
  const policy = JSON.parse(x.env.MCP_VM2_LAUNCH_SIGNER_POLICY);
  policy.binding.archiveSha256 = "a".repeat(64);
  assert.equal((await signer.fetch(x.request(), {...x.env,MCP_VM2_LAUNCH_SIGNER_POLICY:JSON.stringify(policy)})).status,404);
  assert.equal(x.reads(),2);
  assert.equal(new URL(authorityUrl).hostname,"vm2-launch-authority.internal");
});
