import { describe, expect, it, jest } from "@jest/globals";
import { MCP_FULL_TOOL_CATALOG_NAMES } from "@vs-code-gpt/shared";
import { COMPANION_INTERNAL_RECEIPT_ORIGIN_TOOL, COMPANION_RECEIPT_ORIGIN_SCOPE } from "@mcp-access-stack/edge-protocol/receipt-origin";
import { INTERNAL_RECEIPT_FENCE_PROBE_TOOL, RECEIPT_FENCE_PROBE_SCOPE, INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL, RECEIPT_SNAPSHOT_PAGE_SCOPE } from "@mcp-access-stack/edge-protocol/receipt-fence";
import { createGatewayApplication } from "../../../src/app.js";
import type { GatewayConfig } from "../../../src/config.js";
import {
  edgeHeaders,
  listen,
  makeEdgeGatewayDependencies,
  makeGatewayConfig,
} from "../../support/helpers.js";

jest.setTimeout(15_000);

describe("embedded gateway HTTP surface", () => {
  it("rejects an untrusted Origin", async () => {
    const fixture = await createHttpFixture();
    try {
      const response = await fetch(new URL("/health/live", fixture.url), {
        headers: { origin: "https://evil.example" },
      });
      expect(response.status).toBe(403);
    } finally {
      await fixture.close();
    }
  });

  it("rejects MCP requests without the connector-owned Edge assertion", async () => {
    const fixture = await createHttpFixture();
    try {
      const missing = await postMcp(
        fixture.url,
        toolsListRequest(),
        {},
      );
      expect(missing.status).toBe(401);
      await expect(missing.json()).resolves.toEqual({
        error: "edge_trust_invalid",
      });

      const wrong = await postMcp(
        fixture.url,
        toolsListRequest(),
        {
          ...edgeHeaders(),
          "x-mcp-edge-internal-assertion": "b".repeat(43),
        },
      );
      expect(wrong.status).toBe(401);
      await expect(wrong.json()).resolves.toEqual({
        error: "edge_trust_invalid",
      });
    } finally {
      await fixture.close();
    }
  });

  it("publishes the complete internal MCP catalog through edge-trusted auth", async () => {
    const fixture = await createHttpFixture();
    try {
      const response = await postMcp(
        fixture.url,
        toolsListRequest(),
        edgeHeaders(),
      );
      const body = await response.json() as {
        result: { tools: Array<Record<string, unknown>> };
      };

      expect(response.status).toBe(200);
      expect(body.result.tools.map((tool) => tool.name).sort()).toEqual(
        [...MCP_FULL_TOOL_CATALOG_NAMES].sort(),
      );

      for (const tool of body.result.tools) {
        expect(typeof tool.inputSchema).toBe("object");
        expect({name:tool.name, outputSchemaType:typeof tool.outputSchema}).toEqual({
          name:tool.name, outputSchemaType:"object",
        });
        expect(tool.securitySchemes).toEqual([{ type: "noauth" }]);
        // Besides its security scheme, a tool carries its next step, and a chat card's tools their card.
        const { "io.github.ifael/next-step": next, ...meta } = (tool._meta ?? {}) as Record<string, unknown>;
        if (next !== undefined) expect(String(tool.description)).toContain(`Next: ${String(next)}`);
        tool._meta = meta;
        if (["browser_user_messages", "browser_user_reply", "browser_progress_read", "browser_user_card"].includes(String(tool.name))) {
          expect(tool._meta).toMatchObject({ securitySchemes: [{ type: "noauth" }], "openai/widgetAccessible": true });
        } else if (["browser_progress", "mcp_update", "mcp_fluxo"].includes(String(tool.name))) {
          expect(tool._meta).toMatchObject({ securitySchemes: [{ type: "noauth" }],
            "openai/outputTemplate": expect.stringMatching(/^ui:\/\/mcp-v3\//u) });
        } else if (tool.name === "browser_progress_update") {
          // Internal progress mutations do not create their own visible cards.
          expect(tool._meta).toEqual({ securitySchemes: [{ type: "noauth" }] });
        } else {
          // Ordinary tools, including github_get_pull_request, must not mount cards.
          expect(tool._meta).toEqual({ securitySchemes: [{ type: "noauth" }] });
        }
      }

      expect(
        body.result.tools.find((tool) => tool.name === "write_file")?.annotations,
      ).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
        idempotentHint: true,
      });
      expect(
        body.result.tools.find((tool) => tool.name === "inspect_workspace_batch")
          ?.annotations,
      ).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
        idempotentHint: true,
      });
    } finally {
      await fixture.close();
    }
  });

  it("allows the receipt projection only under the dedicated internal principal", async () => {
    const deps = makeEdgeGatewayDependencies();
    const probe = jest.fn(async () => ({ state: "no_eligible_receipt" as const }));
    const gateway = createGatewayApplication(makeGatewayConfig(), {
      ...deps,
      workspaceExecutor: Object.assign(deps.workspaceExecutor!, { gitReceiptOriginProbe: probe }),
      companionRepositoryBinder: {} as NonNullable<typeof deps.companionRepositoryBinder>,
    });
    const http = await listen(gateway.app);
    try {
      const request = {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: COMPANION_INTERNAL_RECEIPT_ORIGIN_TOOL, arguments: { workspaceId: "fixture" } },
      };
      const ordinary = await postMcp(http.url, request, edgeHeaders());
      const body = await ordinary.json() as { result?: { isError?: boolean }; error?: unknown };
      expect(Boolean(body.result?.isError || body.error)).toBe(true);
      expect(probe).not.toHaveBeenCalled();
      const userId = "usr_11111111-1111-4111-8111-111111111111";
      const principal = { subject: "receipt-origin:" + userId,
        scopes: [COMPANION_RECEIPT_ORIGIN_SCOPE], ownerScope: "owner", userId };
      const wrong = await postMcp(http.url, toolsListRequest(), edgeHeaders(principal));
      expect(wrong.status).toBe(403);
      const internal = await postMcp(http.url, request, edgeHeaders(principal));
      expect(await internal.json()).toMatchObject({ result: { structuredContent: { state: "no_eligible_receipt" } } });
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      await gateway.close();
      await http.close();
    }
  });

  it("restricts fence proofs to a single dedicated owner relay scope", async () => {
    const deps = makeEdgeGatewayDependencies();
    const input = { workspaceId: "fixture", materializationPath: "/fixture", canonicalRepository: "owner/repo", digest: "a".repeat(64) };
    const proof = { state: "verified" as const, workspaceId: input.workspaceId, canonicalRepository: input.canonicalRepository, digest: input.digest, count: 3 };
    const probe = jest.fn(async (_input: typeof input, _context: unknown) => proof);
    const gateway = createGatewayApplication(makeGatewayConfig(), {
      ...deps,
      workspaceExecutor: Object.assign(deps.workspaceExecutor!, { gitReceiptFenceProbe: probe }),
    });
    const http = await listen(gateway.app);
    try {
      const request = { jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: INTERNAL_RECEIPT_FENCE_PROBE_TOOL, arguments: input } };
      const userId = "usr_11111111-1111-4111-8111-111111111111";
      const principal = { subject: "receipt-fence:" + userId, scopes: [RECEIPT_FENCE_PROBE_SCOPE],
        ownerScope: "owner" as const, userId };
      const ordinary = await postMcp(http.url, request, edgeHeaders());
      const body = await ordinary.json() as { result?: { isError?: boolean }; error?: unknown };
      expect(Boolean(body.result?.isError || body.error)).toBe(true);
      const wrongSubject = await postMcp(http.url, request, edgeHeaders({ ...principal, subject: userId }));
      expect(wrongSubject.status).toBe(403);
      const extraScope = await postMcp(http.url, request, edgeHeaders({ ...principal, scopes: [...principal.scopes, "workspaces:read"] }));
      expect(extraScope.status).toBe(403);
      const wrongOperation = await postMcp(http.url, toolsListRequest(), edgeHeaders(principal));
      expect(wrongOperation.status).toBe(403);
      expect(probe).not.toHaveBeenCalled();
      const result = await postMcp(http.url, request, edgeHeaders(principal));
      expect(await result.json()).toMatchObject({ result: { structuredContent: proof } });
      expect(probe).toHaveBeenCalledWith(input, expect.objectContaining({ ownerScope: "user:" + userId }));
      probe.mockResolvedValueOnce({ ...proof, digest: "b".repeat(64) });
      const mismatch = await postMcp(http.url, request, edgeHeaders(principal));
      expect(await mismatch.json()).toMatchObject({ result: { structuredContent: { state: "unavailable" } } });
    } finally {
      await gateway.close();
      await http.close();
    }
  });

  it("keeps encrypted snapshot reads out of ordinary and fence credentials", async () => {
    const deps = makeEdgeGatewayDependencies();
    const probe = jest.fn(async () => ({ state: "unavailable" as const }));
    const gateway = createGatewayApplication(makeGatewayConfig(), { ...deps,
      workspaceExecutor: Object.assign(deps.workspaceExecutor!, { receiptSnapshotPage: probe }) });
    const http = await listen(gateway.app);
    try {
      const userId = "usr_11111111-1111-4111-8111-111111111111";
      const principal = { subject: "receipt-snapshot:" + userId, scopes: [RECEIPT_SNAPSHOT_PAGE_SCOPE], ownerScope: "owner" as const, userId };
      const args = { operationId: "11111111-1111-4111-8111-111111111111", repositoryId: "repo_fixture", materializationId: "mat_fixture",
        inventoryRevision: "a".repeat(64), workspaceId: "fixture", materializationPath: "/fixture", canonicalRepository: "owner/repo",
        digest: "b".repeat(64), layout: "external", offset: 0, recipientKey: "YWJj" };
      const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL, arguments: args } };
      const ordinary = await postMcp(http.url, request, edgeHeaders());
      const body = await ordinary.json() as { result?: { isError?: boolean }; error?: unknown };
      expect(Boolean(body.result?.isError || body.error)).toBe(true);
      for (const actor of [{ ...principal, subject: userId }, { ...principal, scopes: [...principal.scopes, "workspaces:read"] },
        { ...principal, subject: "receipt-fence:" + userId, scopes: [RECEIPT_FENCE_PROBE_SCOPE] }]) {
        expect((await postMcp(http.url, request, edgeHeaders(actor))).status).toBe(403);
      }
      expect((await postMcp(http.url, toolsListRequest(), edgeHeaders(principal))).status).toBe(403);
      expect(probe).not.toHaveBeenCalled();
      const allowed = await postMcp(http.url, request, edgeHeaders(principal));
      expect(await allowed.json()).toMatchObject({ result: { structuredContent: { state: "unavailable" } } });
      expect(probe).toHaveBeenCalledTimes(1);
    } finally { await gateway.close(); await http.close(); }
  });

  it("limits repeated MCP requests per ip", async () => {
    const fixture = await createHttpFixture({
      rateLimit: { windowMs: 60_000, max: 2 },
    });
    try {
      await postMcp(fixture.url, toolsListRequest(), edgeHeaders());
      await postMcp(fixture.url, toolsListRequest(), edgeHeaders());
      const limited = await postMcp(
        fixture.url,
        toolsListRequest(),
        edgeHeaders(),
      );

      expect(limited.status).toBe(429);
      await expect(limited.json()).resolves.toEqual({
        error: "rate_limit_exceeded",
      });
    } finally {
      await fixture.close();
    }
  });

  it("serves only the configured internal MCP path", async () => {
    const fixture = await createHttpFixture({ mcpPath: "/mcp-a8f3k2x9" });
    try {
      const configured = await postMcp(
        fixture.url,
        toolsListRequest(),
        edgeHeaders(),
        "/mcp-a8f3k2x9",
      );
      expect(configured.status).toBe(200);

      const defaultPath = await postMcp(
        fixture.url,
        toolsListRequest(),
        edgeHeaders(),
      );
      expect(defaultPath.status).toBe(404);
    } finally {
      await fixture.close();
    }
  });
});

async function createHttpFixture(
  overrides: Partial<GatewayConfig> = {},
) {
  const gateway = createGatewayApplication(
    makeGatewayConfig(overrides),
    makeEdgeGatewayDependencies(),
  );
  const http = await listen(gateway.app);
  return {
    ...http,
    close: async () => {
      await gateway.close();
      await http.close();
    },
  };
}

function toolsListRequest() {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  };
}

function postMcp(
  url: URL,
  body: unknown,
  headers: Record<string, string>,
  path = "/mcp",
): Promise<Response> {
  return fetch(new URL(path, url), {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}
