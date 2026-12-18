import { describe, expect, it, jest } from "@jest/globals";
import * as protocol from "../src/protocol.js";

jest.unstable_mockModule("cloudflare:workers", () => ({
  DurableObject: class {},
}), { virtual: true });
import { EDGE_PROTOCOL_VERSION, resolveConnectorProtocol } from "../src/protocol.js";

describe("connector protocol", () => {
  it("requires the explicit current protocol version", () => {
    expect(resolveConnectorProtocol(new URL("https://edge.example/connector?protocol=3"))).toBe(
      EDGE_PROTOCOL_VERSION,
    );
    expect(resolveConnectorProtocol(new URL("https://edge.example/connector"))).toBeNull();
    expect(resolveConnectorProtocol(new URL("https://edge.example/connector?protocol=2"))).toBeNull();
  });

  it("rejects ambiguous or malformed connector URLs", () => {
    expect(
      resolveConnectorProtocol(
        new URL("https://edge.example/connector?protocol=3&extra=1"),
      ),
    ).toBeNull();
    expect(
      resolveConnectorProtocol(
        new URL("https://edge.example/connector?protocol=3#fragment"),
      ),
    ).toBeNull();
    expect(resolveConnectorProtocol(new URL("https://edge.example/other?protocol=3"))).toBeNull();
  });
});

const fixtureConnectorToken = "in-memory-primary-connector-fixture";
const endpoint = "https://edge.example/connector?protocol=3";
const boundAuxiliary = {
  registrationId: "brg_b9749b49-d0a4-467b-8969-ef17594ba67e",
  ownerId: "usr_6c51d9d5-4b6a-447b-b98f-55403e964c47",
  runtimeId: "rt_376370f1-03df-4177-b4b2-a96cfc673c9e",
} as const;
const verifiedAuxiliary = {
  ...boundAuxiliary, state: "verified", scope: "browser-only",
  expiresAtMs: Date.UTC(2099, 0, 1),
} as const;

function loadAdmissionPolicy() {
  expect(typeof protocol.decideConnectorAdmission).toBe("function");
  return protocol.decideConnectorAdmission;
}

describe("connector admission on the existing address", () => {
  it("preserves the legacy Worker response and delegation for the primary connector", async () => {
    const { default: worker } = await import("../src/index.js");
    const relay = jest.fn(async (_request: Request) => new Response(null, { status: 204 }));
    const env = {
      MCP_SESSION: { idFromName: () => "fixture", get: () => ({ fetch: relay }) },
    };
    const request = (token?: string) => new Request(endpoint, {
      headers: { upgrade: "websocket", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    });

    const unconfigured = await worker.fetch(request(), env as never);
    expect(unconfigured.status).toBe(503);
    expect(await unconfigured.json()).toEqual({ error: "connector_auth_not_configured" });
    const configured = { ...env, MCP_CONNECTOR_TOKEN: fixtureConnectorToken };
    for (const token of [undefined, "wrong-fixture-value"]) {
      const denied = await worker.fetch(request(token), configured as never);
      expect(denied.status).toBe(401);
      expect(denied.headers.get("www-authenticate")).toBe("Bearer");
      expect(denied.headers.get("cache-control")).toBe("no-store");
      expect(await denied.text()).toBe("");
    }
    expect(relay).not.toHaveBeenCalled();

    const primaryRequest = request(fixtureConnectorToken);
    const delegated = await worker.fetch(primaryRequest, configured as never);
    expect(delegated.status).toBe(204); // Actual Worker, in-memory DO stub; no socket upgrade.
    expect(relay).toHaveBeenCalledTimes(1);
    expect(relay).toHaveBeenCalledWith(primaryRequest);
  });

  it("only authorizes the legacy lane through its existing bearer verification", async () => {
    const decide = loadAdmissionPolicy();
    await expect(decide({
      role: "primary", authorization: `Bearer ${fixtureConnectorToken}`, expectedToken: fixtureConnectorToken,
    })).resolves.toEqual({ kind: "primary" });
    await expect(decide({
      role: "primary", authorization: null, expectedToken: fixtureConnectorToken,
    })).resolves.toMatchObject({ kind: "denied", response: { status: 401 } });
  });

  it("qualifies a matching verified auxiliary only as disabled, never as an accepted connector", async () => {
    const decide = loadAdmissionPolicy();
    const result = await decide({ role: "browser-only", binding: boundAuxiliary, proof: verifiedAuxiliary });
    expect(result).toEqual({ kind: "denied", reason: "browser-only-disabled", response: expect.any(Response) });
    if (result.kind === "denied") expect(result.response.status).toBe(403);
  });

  it("does not fall back to the primary lane for an unrecognized internal role", async () => {
    const decide = loadAdmissionPolicy();
    await expect(decide({
      role: "unknown", authorization: `Bearer ${fixtureConnectorToken}`, expectedToken: fixtureConnectorToken,
    } as never)).resolves.toMatchObject({ kind: "denied", reason: "browser-only-proof-unavailable" });
  });

  it.each([
    ["absent", undefined],
    ["unverified", { state: "unknown" }],
    ["revoked", { state: "revoked" }],
    ["expired", { ...verifiedAuxiliary, expiresAtMs: 1 }],
    ["registration mismatch", { ...verifiedAuxiliary, registrationId: "another-registration" }],
    ["wrong scope", { ...verifiedAuxiliary, scope: "primary" }],
    ["owner mismatch", { ...verifiedAuxiliary, ownerId: "another-owner" }],
    ["runtime mismatch", { ...verifiedAuxiliary, runtimeId: "another-runtime" }],
  ] as const)("denies auxiliary evidence when %s instead of trying the primary lane", async (_label, proof) => {
    const decide = loadAdmissionPolicy();
    const attempted = {
      role: "browser-only" as const, binding: boundAuxiliary, ...(proof === undefined ? {} : { proof }),
      authorization: `Bearer ${fixtureConnectorToken}`, expectedToken: fixtureConnectorToken,
    };
    const result = await decide(attempted);
    expect(result).toEqual({ kind: "denied", reason: "browser-only-proof-unavailable", response: expect.any(Response) });
    if (result.kind === "denied") expect(result.response.status).toBe(403);
  });
});
