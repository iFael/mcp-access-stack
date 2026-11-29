import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { randomUUID, webcrypto } from "node:crypto";
import { createCredentialQualificationService } from "../../../src/credentials/qualification-service.js";
import { credentialQualificationRelay } from "../../../src/credentials/qualification-relay.js";
import { credentialKeyEnrollmentHandler } from "../../../src/credentials/key-enrollment.js";
import { createGatewayApplication } from "../../../src/app.js";
import { encodeEdgeAuthenticatedPrincipal } from "../../../src/edge/internal-trust.js";
import { createTestExecutor } from "../../support/executors.js";
import { listen, makeGatewayConfig, silentLogger } from "../../support/helpers.js";
import {
  CREDENTIAL_SERVICE_PATH, importCredentialServiceKey, signCredentialServiceFrame,
  verifyCredentialServiceFrame, type CredentialServiceFrame,
} from "@mcp-access-stack/edge-protocol";
import type { CredentialChallenge } from "@vs-code-gpt/local-agent";

const owner = "usr_11111111-1111-4111-8111-111111111111";
const fixtureSecret = "mcp-v3-synthetic-credential-qualification";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function fixture() {
  const key = await importCredentialServiceKey(crypto.getRandomValues(new Uint8Array(32)));
  let clock = Date.now();
  const service = createCredentialQualificationService({ key, ownerUserId: owner, now: () => clock });
  const port = await service.listen(0);
  cleanups.push(service.close);
  const url = "http://127.0.0.1:" + port + CREDENTIAL_SERVICE_PATH;
  const sign = (command: unknown, ownerUserId = owner) =>
    signCredentialServiceFrame(key, "request", JSON.stringify({ ownerUserId, command }), randomUUID(), clock);
  const post = (frame: unknown, suffix = "") => fetch(url + suffix, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(frame),
  });
  async function send(frame: CredentialServiceFrame) {
    const response = await post(frame);
    expect(response.status).toBe(200);
    const receipt = await verifyCredentialServiceFrame(key, "response", await response.json(), clock, frame.nonce);
    if (!receipt) throw Error("receipt_not_authenticated");
    expect(receipt.body).not.toContain(fixtureSecret);
    return JSON.parse(receipt.body);
  }
  const call = async (command: unknown, actor = owner) => send(await sign(command, actor));
  return { key, sign, post, send, call, url, advance: (ms: number) => { clock += ms; }, now: () => clock };
}

async function seal(challenge: CredentialChallenge, secret = fixtureSecret) {
  const subtle = webcrypto.subtle;
  const decode = (value: string) => new Uint8Array(Buffer.from(value, "base64url"));
  const encode = (value: ArrayBuffer | Uint8Array) => Buffer.from(new Uint8Array(value)).toString("base64url");
  const server = await subtle.importKey("spki", decode(challenge.publicKey), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const keys = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const bits = await subtle.deriveBits({ name: "ECDH", public: server }, keys.privateKey, 256);
  const base = await subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  const context = new TextEncoder().encode(challenge.context);
  const aes = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: decode(challenge.salt), info: context },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const bytes = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: context, tagLength: 128 },
    aes, new TextEncoder().encode(secret)));
  return { publicKey: encode(await subtle.exportKey("spki", keys.publicKey)), iv: encode(iv),
    ciphertext: encode(bytes.subarray(0, -16)), tag: encode(bytes.subarray(-16)) };
}

describe("isolated credential qualification service", () => {
  it("accepts only the authenticated enrollment principal, public wrapping key and ready private browser boundary", async () => {
    const assertion = "a".repeat(43);
    let ready = false;
    const provisionCredentialKey = jest.fn(async () => ({ status: "key_provisioned" as const, wrappedKey: "A".repeat(512) }));
    const gateway = createGatewayApplication(makeGatewayConfig(), {
      logger: silentLogger(), workspaceExecutor: createTestExecutor(), sourceControlExecutor: createTestExecutor(),
      edgeTrust: { internalAssertion: assertion },
      credentialKeyEnrollment: credentialKeyEnrollmentHandler({ provisionCredentialKey }, () => ready),
    });
    const http = await listen(gateway.app);
    cleanups.push(async () => { await http.close(); await gateway.close(); });
    const operationId = randomUUID();
    const payload = { phase: "provision_credential_key", operationId, wrappingKey: "A".repeat(563) + "=" };
    const post = (body: unknown, scope = "credentials:enroll", token = assertion) => fetch(new URL("/_credentials/enroll", http.url), {
      method: "POST", headers: { "content-type": "application/json",
        "x-mcp-edge-internal-assertion": token,
        "x-mcp-edge-principal": encodeEdgeAuthenticatedPrincipal({ subject: "credential-enrollment:" + owner,
          scopes: [scope], ownerScope: "owner", userId: owner }) },
      body: JSON.stringify(body),
    });
    expect((await post(payload, "mcp:tools")).status).toBe(403);
    expect((await post(payload, "credentials:enroll", "bad")).status).toBe(401);
    expect((await post({ ...payload, hmac: "fixture" })).status).toBe(400);
    expect(await (await post(payload)).json()).toEqual({ operationId, status: "blocked" });
    expect(provisionCredentialKey).not.toHaveBeenCalled();
    ready = true;
    expect(await (await post(payload)).json()).toEqual({ operationId, status: "key_provisioned", wrappedKey: "A".repeat(512) });
    expect(provisionCredentialKey).toHaveBeenCalledTimes(1);
  });

  it("forwards signed frames through the authenticated Gateway without a signing key", async () => {
    const f = await fixture();
    const assertion = "a".repeat(43);
    let forwarded = 0;
    const transport: typeof fetch = async (target, init) => {
      expect(String(target)).toBe("http://127.0.0.1:9383" + CREDENTIAL_SERVICE_PATH);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      forwarded++;
      return fetch(f.url, init);
    };
    const gateway = createGatewayApplication(makeGatewayConfig(), {
      logger: silentLogger(), workspaceExecutor: createTestExecutor(), sourceControlExecutor: createTestExecutor(),
      edgeTrust: { internalAssertion: assertion }, credentialQualificationRelay: credentialQualificationRelay(transport),
    });
    const http = await listen(gateway.app);
    cleanups.push(async () => { await http.close(); await gateway.close(); });
    const post = (body: unknown, scope = "credentials:input") => fetch(new URL("/_credentials/handoff", http.url), {
      method: "POST", headers: { "content-type": "application/json",
        "x-mcp-edge-internal-assertion": assertion,
        "x-mcp-edge-principal": encodeEdgeAuthenticatedPrincipal({ subject: "credential-owner:" + owner,
          scopes: [scope], ownerScope: "owner", userId: owner }) },
      body: JSON.stringify(body),
    });
    const issue = await f.sign({ action: "issue", operationId: randomUUID() });
    expect((await post(issue, "mcp:tools")).status).toBe(403);
    expect((await post({ action: "inspect", id: randomUUID() })).status).toBe(400);
    expect(forwarded).toBe(0);
    expect((await post({ ...issue, mac: "0".repeat(64) })).status).toBe(503);
    expect(forwarded).toBe(1);
    const response = await post(issue);
    expect(response.status).toBe(200);
    const receipt = await verifyCredentialServiceFrame(f.key, "response", await response.json(), f.now(), issue.nonce);
    expect(receipt).not.toBeNull();
    expect(JSON.parse(receipt!.body)).toMatchObject({ status: 200, result: { id: expect.any(String) } });
    expect(forwarded).toBe(2);
  });
  it("uses authenticated loopback requests and a single-use synthetic consumer", async () => {
    const f = await fixture();
    const operationId = randomUUID();
    const issue = await f.call({ action: "issue", operationId });
    expect(issue.status).toBe(200);
    const id = issue.result.id;
    expect(await f.call({ action: "issue", operationId })).toEqual(issue);
    const view = await f.call({ action: "inspect", id });
    expect(view.result.binding).toEqual({ ownerUserId: owner, workspaceId: "mcp-access-stack",
      provider: "qualification", consumer: "verify-synthetic", operationId });
    expect(view.result.state).toBe("awaiting_input");
    expect(await f.call({ action: "execute", id })).toEqual({ status: 200, result: { state: "awaiting_input" } });
    const envelope = await seal(view.result.challenge);
    expect(await f.call({ action: "submit", id, envelope })).toEqual({ status: 200, result: { state: "ready" } });
    const outcomes = await Promise.all([f.call({ action: "execute", id }), f.call({ action: "execute", id })]);
    expect(outcomes.every(r => r.status === 200 && ["running", "succeeded"].includes(r.result.state))).toBe(true);
    expect((await f.call({ action: "inspect", id })).result.state).toBe("succeeded");
    expect(await f.call({ action: "execute", id })).toEqual({ status: 200, result: { state: "succeeded" } });
    expect((await f.call({ action: "issue", operationId })).status).toBe(409);
  });

  it("rejects tampering, unknown signer, stale requests, reflection and nonce replay", async () => {
    const f = await fixture();
    const frame = await f.sign({ action: "issue", operationId: randomUUID() });
    expect((await f.post({ ...frame, body: frame.body + " " })).status).toBe(401);
    expect((await f.post({ ...frame, mac: "0".repeat(64) })).status).toBe(401);
    const reflected = await signCredentialServiceFrame(f.key, "response", frame.body, randomUUID(), f.now());
    expect((await f.post(reflected)).status).toBe(401);
    const otherKey = await importCredentialServiceKey(crypto.getRandomValues(new Uint8Array(32)));
    expect((await f.post(await signCredentialServiceFrame(otherKey, "request", frame.body, randomUUID(), f.now()))).status).toBe(401);
    const results = await Promise.all([f.post(frame), f.post(frame)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 401]);
    const accepted = results.find(r => r.status === 200)!;
    const receipt = await accepted.json() as CredentialServiceFrame;
    expect(await verifyCredentialServiceFrame(f.key, "response", receipt, f.now(), frame.nonce)).not.toBeNull();
    expect(await verifyCredentialServiceFrame(f.key, "response", { ...receipt, body: receipt.body + " " }, f.now(), frame.nonce)).toBeNull();
    expect(await verifyCredentialServiceFrame(f.key, "response", receipt, f.now(), randomUUID())).toBeNull();
    f.advance(31_000);
    expect((await f.post(frame)).status).toBe(401);
    expect(await verifyCredentialServiceFrame(f.key, "response", receipt, f.now(), frame.nonce)).toBeNull();
  });

  it("rejects alternate owner, arbitrary provider, extra fields and non-qualification paths", async () => {
    const f = await fixture();
    const operationId = randomUUID();
    expect((await f.call({ action: "issue", operationId }, "other")).status).toBe(403);
    expect((await f.call({ action: "issue", operationId, provider: "openai" })).status).toBe(400);
    expect((await f.call({ action: "issue", operationId, command: "echo" })).status).toBe(400);
    const issue = await f.call({ action: "issue", operationId });
    const id = issue.result.id;
    expect((await f.call({ action: "inspect", id }, "other")).status).toBe(403);
    expect((await f.call({ action: "submit", id, secret: "synthetic" })).status).toBe(400);
    expect((await f.call({ action: "cancel", id })).result.state).toBe("cancelled");
    expect((await f.call({ action: "execute", id })).result.state).toBe("cancelled");
    expect((await f.post(await f.sign({ action: "inspect", id }), "?x=1")).status).toBe(404);
    expect((await fetch(f.url)).status).toBe(404);
    expect((await f.post({ ...await f.sign({ action: "inspect", id }), body: "x".repeat(33 * 1024) })).status).toBe(401);
  });

  it("never treats a non-fixture input as success and does not retry a terminal unknown outcome", async () => {
    const f = await fixture();
    const id = (await f.call({ action: "issue", operationId: randomUUID() })).result.id;
    const view = (await f.call({ action: "inspect", id })).result;
    const envelope = await seal(view.challenge, "another-synthetic-value");
    expect((await f.call({ action: "submit", id, envelope })).result.state).toBe("ready");
    expect((await f.call({ action: "execute", id })).result.state).toBe("outcome_unknown");
    expect((await f.call({ action: "execute", id })).result.state).toBe("outcome_unknown");
  });
});
