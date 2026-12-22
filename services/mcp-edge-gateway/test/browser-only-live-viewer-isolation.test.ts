import { describe, expect, it, jest } from "@jest/globals";
import { EXPECTED_MCP_CONTRACT_REVISION, MCP_CONTRACT_ROLLOUT_STORAGE_KEY } from "../src/contract-compatibility.js";
import { persistMcpCatalogSnapshot } from "../src/control-plane/active-catalog.js";
import { AUXILIARY_SLOT_AUTHORITY_KEY, EDGE_BUILD_MCP_CATALOG } from "../src/control-plane/runtime.js";

jest.unstable_mockModule("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
  DurableObject: class { constructor(protected readonly ctx: unknown) {} },
}), { virtual: true });

const origin = "https://edge.example.test";
const b = "rt_22222222-2222-4222-8222-222222222222";
const a = "rt_11111111-1111-4111-8111-111111111111";
const epoch = "33333333-3333-4333-8333-333333333333";
const binding = {
  version: 1, revision: 4,
  ownerUserId: "usr_11111111-1111-4111-8111-111111111112",
  registrationId: "brg_11111111-1111-4111-8111-111111111113",
  runtimeId: b,
};
const page = (runtime: string) => origin + "/viewer/runtime/" + runtime + "/" + epoch + "/task-1/tab-1";

async function fixture(mode: "configured" | "revoked" | "corrupt" | "unreadable") {
  const rows = new Map<string, unknown>();
  const writes: string[] = [];
  const storage = {
    get: async <T>(key: string) => {
      if (mode === "unreadable" && key === AUXILIARY_SLOT_AUTHORITY_KEY) throw new Error("fixture slot unavailable");
      return rows.get(key) as T | undefined;
    },
    put: async <T>(key: string, value: T) => { rows.set(key, value); writes.push(key); },
    delete: async (key: string) => rows.delete(key),
  };
  await persistMcpCatalogSnapshot(storage, EDGE_BUILD_MCP_CATALOG);
  await storage.put(MCP_CONTRACT_ROLLOUT_STORAGE_KEY, {
    version: 1, activeContractRevision: EXPECTED_MCP_CONTRACT_REVISION,
  });
  if (mode === "revoked") {
    await storage.put(AUXILIARY_SLOT_AUTHORITY_KEY, {
      ...binding, state: "revoked", purpose: "browser-only", slotId: "auxiliary", audience: origin + "/connector",
    });
  }
  const uncertain = mode === "corrupt" || mode === "unreadable";
  if (mode === "corrupt") await storage.put(AUXILIARY_SLOT_AUTHORITY_KEY, { ...binding, state: "invalid" });
  if (uncertain) await storage.put("runtime:primary-id:v1", a);
  writes.length = 0;
  const primary = {
    readyState: 1,
    send: jest.fn(),
    close: jest.fn(),
    deserializeAttachment: () => ({
      role: "connector", ready: true, protocolVersion: 3, contractCompatible: true,
      runtime: {
        version: 1, connectorInstanceId: "44444444-4444-4444-8444-444444444444",
        connectionGeneration: 1, browserEpoch: epoch, processStartedAt: "2026-12-18T00:00:00.000Z",
        catalogContractRevision: EXPECTED_MCP_CONTRACT_REVISION, toolSetRevision: "a".repeat(64),
        toolCount: 1, serverVersion: "1.0.0", nodePid: 1, hostPid: 1,
      },
    }),
  };
  const ctx = {
    storage,
    blockConcurrencyWhile: jest.fn((work: () => Promise<void>) => work()),
    getWebSockets: jest.fn((tag: string) => tag === "connector" && uncertain ? [primary] : []),
    waitUntil: jest.fn(),
  };
  const { McpSession } = await import("../src/mcp-session.js");
  const session = new McpSession(ctx as never, {
    MCP_EDGE_ENABLED: "true", MCP_PUBLIC_BASE_URL: origin,
    MCP_OWNER_OAUTH_SCOPES: "workspaces:read", MCP_OWNER_ACCESS_TOKEN_TTL_SECONDS: "60",
    MCP_OWNER_REFRESH_TOKEN_TTL_SECONDS: "600", MCP_OWNER_RESOURCE_NAME: "Local viewer fixture",
    ...(mode === "configured" ? { MCP_BROWSER_ONLY_AUX_SLOT: JSON.stringify(binding) } : {}),
  } as never);
  await ctx.blockConcurrencyWhile.mock.results[0]?.value;
  return { session, writes, ctx, primary };
}

describe("reserved browser-only Viewer source in the existing in-process DO", () => {
  it.each(["configured", "revoked"] as const)(
    "does not enter legacy Viewer for a %s B slot, even without the B frame transport", async mode => {
      const f = await fixture(mode);
      const passwordForm = new Request(page(b), {
        method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" },
        body: "owner_password=synthetic-password",
      });
      const control = new Request(page(b) + "/control", {
        method: "POST", headers: { origin, "content-type": "application/json" }, body: '{"action":"take"}',
      });
      for (const request of [
        new Request(page(b)), new Request(page(b) + "/frame?afterSeq=0"), passwordForm, control,
      ]) {
        const denied = await f.session.fetch(request);
        expect(denied.status).toBe(404);
        expect(denied.headers.get("cache-control")).toBe("no-store");
        expect(denied.headers.get("referrer-policy")).toBe("no-referrer");
        expect(await denied.text()).toBe("");
      }
      expect(passwordForm.bodyUsed).toBe(false);
      expect(control.bodyUsed).toBe(false);
      expect(f.ctx.getWebSockets).not.toHaveBeenCalled();
      expect(f.ctx.waitUntil).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);

      // The existing unauthenticated primary Viewer still behaves as before.
      expect((await f.session.fetch(new Request(page(a)))).status).toBe(200);
      expect((await f.session.fetch(new Request(page(a) + "/frame?afterSeq=0"))).status).toBe(401);
    },
  );

  it.each(["corrupt", "unreadable"] as const)(
    "keeps only a positively identified primary source when the B slot is %s", async mode => {
      const f = await fixture(mode);
      expect((await f.session.fetch(new Request(page(b) + "/frame"))).status).toBe(404);
      expect(f.ctx.getWebSockets).not.toHaveBeenCalled();
      expect((await f.session.fetch(new Request(page(a)))).status).toBe(200);
      const wrongEpoch = page(a).replace(epoch, "55555555-5555-4555-8555-555555555555");
      expect((await f.session.fetch(new Request(wrongEpoch))).status).toBe(404);
      expect(f.primary.send).not.toHaveBeenCalled();
      expect(f.primary.close).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
    },
  );
});
