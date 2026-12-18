import { describe, expect, it } from "@jest/globals";
import {
  EdgeControlPlaneConfigurationError,
  createEdgeControlPlaneRuntime,
  matchesDurableBrowserOnlySlotAuthority,
  planBrowserOnlySlotAuthorityTransition as transition,
  readBrowserOnlyEnrollmentSlotPolicy,
} from "../src/control-plane/runtime.js";

const offlineExecution = {
  isReady: () => false,
  getGeneration: () => null,
  execute: async () => { throw new Error("offline execution must not run"); },
};

const storage = {
  get: async <T>(_key: string): Promise<T | undefined> => undefined,
  put: async <T>(_key: string, _value: T): Promise<void> => undefined,
  delete: async (_key: string): Promise<boolean> => false,
};

const slotIdentity = {
  ownerUserId: "usr_10000000-2000-4000-8000-100000000001",
  registrationId: "brg_10000000-2000-4000-8000-100000000002",
  runtimeId: "rt_10000000-2000-4000-8000-100000000003",
} as const;
const otherOwner = "usr_10000000-2000-4000-8000-100000000004";
const slotRecord = {
  version: 1, state: "approved", revision: 7, slotId: "auxiliary", purpose: "browser-only",
  audience: "https://edge.example/connector", ...slotIdentity,
} as const;
const noSlot = { kind: "absent" } as const;
function current(record: unknown) { return { kind: "present", record } as const; }

function slotPolicy(revision = 7, identity = { ...slotIdentity } as Record<string, string>) {
  return readBrowserOnlyEnrollmentSlotPolicy({
    MCP_PUBLIC_BASE_URL: "https://edge.example",
    MCP_BROWSER_ONLY_AUX_SLOT: JSON.stringify({ ...identity, version: 1, revision }),
  });
}

type PlanInput = Parameters<typeof transition>[1];
function approve(expectedPrevious = noSlot as PlanInput["expectedPrevious"], policy = slotPolicy(),
  confirmedOwnerUserId: string = slotIdentity.ownerUserId): PlanInput {
  return { action: "approve", expectedPrevious, policy, confirmedOwnerUserId };
}
function revoke(expectedPrevious = current(slotRecord), confirmedOwnerUserId: string = slotIdentity.ownerUserId): PlanInput {
  return { action: "revoke", expectedPrevious, confirmedOwnerUserId };
}

describe("auxiliary browser slot authority lifecycle, no I/O", () => {
  it("plans bootstrap only on explicit absence and protected policy for the confirmed owner, without a grant", () => {
    const plan = transition(undefined, approve());
    expect(plan).toEqual({ effect: "change", next: slotRecord });
    expect(transition(undefined, approve(current(slotRecord)))).toBeNull();
    expect(transition(undefined, approve(noSlot, null))).toBeNull();
    expect(transition(undefined, approve(noSlot, slotPolicy(), otherOwner))).toBeNull();
    expect(transition(undefined, revoke())).toBeNull();
    // An object supplied without the deployment-owned parser is not policy.
    expect(transition(undefined, approve(noSlot, {
      ...slotIdentity, origin: "https://edge.example", audience: "https://edge.example/connector",
      revision: 7, purpose: "browser-only", slotId: "auxiliary",
    } as NonNullable<ReturnType<typeof slotPolicy>>))).toBeNull();
  });

  it("matches the exact previous row and never treats corrupt or replaced state as absent", () => {
    const related = { ...slotRecord, runtimeId: "rt_10000000-2000-4000-8000-100000000009" };
    const obsolete = { ...slotRecord, revision: 6 };
    const corrupt = [{ ...slotRecord, extra: true }, { ...slotRecord, state: "disabled" },
      { ...slotRecord, audience: "https://edge.example/elsewhere" }, null, []];
    for (const value of corrupt) {
      expect(transition(value, approve())).toBeNull();
      expect(transition(value, revoke(current(value)))).toBeNull();
    }
    expect(transition(slotRecord, approve())).toBeNull();
    expect(transition(slotRecord, approve(current(slotRecord)))).toBeNull();
    expect(transition(slotRecord, approve(current(slotRecord), slotPolicy(8))))
      .toEqual({ effect: "change", next: { ...slotRecord, revision: 8 } });
    expect(transition(slotRecord, approve(current(related), slotPolicy(8)))).toBeNull();
    expect(transition(related, revoke())).toBeNull();
    expect(transition(slotRecord, revoke(current({ ...slotRecord, extra: true })))).toBeNull();
    expect(transition(slotRecord, revoke(current(obsolete)))).toBeNull();
    expect(transition(slotRecord, revoke(current(slotRecord), otherOwner))).toBeNull();
  });

  it("preserves a tombstone and requires a strictly newer policy for a deliberate same-slot authorization", async () => {
    const plan = transition(slotRecord, revoke());
    const tombstone = { ...slotRecord, state: "revoked", revision: 8 };
    expect(plan).toEqual({ effect: "change", next: tombstone });
    expect(transition(tombstone, revoke(current(tombstone)))).toEqual({ effect: "unchanged", next: tombstone });
    expect(transition(tombstone, revoke())).toBeNull();
    for (const oldRevision of [6, 7, 8]) {
      expect(transition(tombstone, approve(current(tombstone), slotPolicy(oldRevision)))).toBeNull();
      const stored = { get: async <T>(_key: string) => tombstone as T };
      await expect(matchesDurableBrowserOnlySlotAuthority(stored, slotPolicy(oldRevision))).resolves.toBe(false);
    }
    expect(transition(tombstone, approve(current(tombstone), slotPolicy(9, {
      ...slotIdentity, runtimeId: "rt_10000000-2000-4000-8000-100000000009",
    })))).toBeNull();
    const reauthorized = transition(tombstone, approve(current(tombstone), slotPolicy(9)));
    expect(reauthorized).toEqual({ effect: "change", next: { ...slotRecord, revision: 9 } });
    const reread = { get: async <T>(_key: string) => reauthorized?.next as T };
    await expect(matchesDurableBrowserOnlySlotAuthority(reread, slotPolicy(9))).resolves.toBe(true);
    await expect(matchesDurableBrowserOnlySlotAuthority(reread, slotPolicy(7))).resolves.toBe(false);
  });

  it("reserves a revision for revocation without wrapping the safe-integer boundary", async () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(transition(undefined, approve(noSlot, slotPolicy(max)))).toBeNull();
    const lastApproved = { ...slotRecord, revision: max - 1 };
    const terminal = { ...lastApproved, state: "revoked", revision: max };
    expect(transition(lastApproved, revoke(current(lastApproved)))).toEqual({ effect: "change", next: terminal });
    expect(transition(terminal, approve(current(terminal), slotPolicy(max)))).toBeNull();
    const malformed = { ...slotRecord, revision: max };
    const stored = { get: async <T>(_key: string) => malformed as T };
    await expect(matchesDurableBrowserOnlySlotAuthority(stored, slotPolicy(max))).resolves.toBe(false);
  });
});

describe("Edge control-plane runtime configuration", () => {
  it("fails closed when required Owner auth configuration is missing", () => {
    expect(() => createEdgeControlPlaneRuntime({}, storage, offlineExecution)).toThrow(EdgeControlPlaneConfigurationError);
    expect(() => createEdgeControlPlaneRuntime({
      MCP_PUBLIC_BASE_URL: "https://edge.example/",
    }, storage, offlineExecution)).toThrow(/MCP_OWNER_/u);
  });

  it("creates an Owner runtime whose discovery path stays local while execution is offline", async () => {
    const runtime = createEdgeControlPlaneRuntime({
      MCP_PUBLIC_BASE_URL: "https://edge.example/",
      MCP_OWNER_TOKEN: "x".repeat(32),
      MCP_OWNER_OAUTH_SCOPES: "mcp:tools",
      MCP_OWNER_ACCESS_TOKEN_TTL_SECONDS: "3600",
      MCP_OWNER_REFRESH_TOKEN_TTL_SECONDS: "2592000",
      MCP_OWNER_RESOURCE_NAME: "MCP Access Stack",
    }, storage, offlineExecution);

    const metadata = await runtime.router.route(new Request("https://edge.example/.well-known/oauth-protected-resource/mcp"));
    expect(metadata?.status).toBe(200);
    expect(await metadata!.json()).toMatchObject({
      resource: "https://edge.example/mcp",
      scopes_supported: ["mcp:tools"],
    });
  });
});