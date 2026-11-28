import { afterEach, describe, expect, it } from "@jest/globals";
import { webcrypto } from "node:crypto";
import { CredentialHandoff, type CredentialChallenge } from "@vs-code-gpt/local-agent";
import { createGatewayApplication } from "../../../src/app.js";
import { encodeEdgeAuthenticatedPrincipal } from "../../../src/edge/internal-trust.js";
import { createTestExecutor } from "../../support/executors.js";
import { listen, makeGatewayConfig, silentLogger } from "../../support/helpers.js";

const owner = "usr_11111111-1111-4111-8111-111111111111";
const other = "usr_22222222-2222-4222-8222-222222222222";
const assertion = "a".repeat(43);
const binding = {
  ownerUserId: owner, workspaceId: "mcp-access-stack",
  provider: "fixture", consumer: "fixture", operationId: "fixture-operation",
};
const secret = "synthetic-credential-fixture";
const disposals: Array<() => Promise<void>> = [];
afterEach(async () => { while (disposals.length) await disposals.pop()!(); });

async function seal(challenge: CredentialChallenge) {
  const subtle = webcrypto.subtle;
  const decode = (value: string) => new Uint8Array(Buffer.from(value, "base64url"));
  const encode = (value: ArrayBuffer | Uint8Array) => Buffer.from(new Uint8Array(value)).toString("base64url");
  const server = await subtle.importKey("spki", decode(challenge.publicKey),
    { name: "ECDH", namedCurve: "P-256" }, false, []);
  const keys = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const bits = await subtle.deriveBits({ name: "ECDH", public: server }, keys.privateKey, 256);
  const base = await subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  const context = new TextEncoder().encode(challenge.context);
  const aes = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256",
    salt: decode(challenge.salt), info: context }, base,
    { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const bytes = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv,
    additionalData: context, tagLength: 128 }, aes, new TextEncoder().encode(secret)));
  return { publicKey: encode(await subtle.exportKey("spki", keys.publicKey)),
    iv: encode(iv), ciphertext: encode(bytes.subarray(0, -16)), tag: encode(bytes.subarray(-16)) };
}

async function fixture(enabled = true) {
  let runs = 0;
  const broker = new CredentialHandoff([{ provider: "fixture", consumer: "fixture",
    execute: async (_binding, value) => { expect(value.toString()).toBe(secret); runs++; } }]);
  const challenge = broker.request(binding)!;
  const gateway = createGatewayApplication(makeGatewayConfig(), {
    logger: silentLogger(), workspaceExecutor: createTestExecutor(),
    sourceControlExecutor: createTestExecutor(), edgeTrust: { internalAssertion: assertion },
    ...(enabled ? { credentialHandoff: broker } : {}),
  });
  const http = await listen(gateway.app);
  disposals.push(async () => { await http.close(); await gateway.close(); broker.close(); });
  const send = (body: unknown, userId = owner, trusted = true, scope = "credentials:input",
      subject = "credential-owner:" + userId) =>
    fetch(new URL("/_credentials/handoff", http.url), {
      method: "POST",
      headers: { "content-type": "application/json",
        ...(trusted ? { "x-mcp-edge-internal-assertion": assertion } : {}),
        "x-mcp-edge-principal": encodeEdgeAuthenticatedPrincipal({
          subject, scopes: [scope], ownerScope: "owner", userId,
        }) },
      body: JSON.stringify(body),
    });
  return { broker, challenge, send, runs: () => runs };
}

describe("private credential input boundary", () => {
  it("is absent by default and rejects ordinary MCP principals and other owners", async () => {
    const off = await fixture(false);
    expect((await off.send({ action: "inspect", id: off.challenge.id })).status).toBe(404);
    const f = await fixture();
    const input = { action: "inspect", id: f.challenge.id };
    expect((await f.send(input, owner, false)).status).toBe(401);
    expect((await f.send(input, owner, true, "mcp:tools")).status).toBe(403);
    expect((await f.send(input, owner, true, "credentials:input", "owner:" + owner)).status).toBe(403);
    expect((await f.send(input, other)).status).toBe(404);
    expect((await f.send({ ...input, ownerUserId: owner })).status).toBe(400);
  });

  it("accepts only an encrypted envelope for an existing bound ticket, without executing the consumer", async () => {
    const f = await fixture();
    const input = { action: "inspect", id: f.challenge.id };
    const view = await f.send(input);
    expect(view.status).toBe(200);
    expect(await view.json()).toEqual({ binding, state: "awaiting_input", challenge: f.challenge });
    const envelope = await seal(f.challenge);
    expect((await f.send({ action: "submit", id: f.challenge.id, envelope, secret })).status).toBe(400);
    expect((await f.send({ action: "submit", id: f.challenge.id, envelope }, other)).status).toBe(404);
    expect((await f.send({ action: "execute", id: f.challenge.id })).status).toBe(400);
    const result = await f.send({ action: "submit", id: f.challenge.id, envelope });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ state: "ready" });
    expect(f.runs()).toBe(0);
    expect(await (await f.send(input)).json()).toEqual({ binding, state: "ready" });
    expect(await f.broker.execute(binding, f.challenge.id)).toBe("succeeded");
    expect(await f.broker.execute(binding, f.challenge.id)).toBe("succeeded");
    expect(f.runs()).toBe(1);
    expect(await (await f.send(input)).json()).toEqual({ binding, state: "succeeded" });
  });
});
