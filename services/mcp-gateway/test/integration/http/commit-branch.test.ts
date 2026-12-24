import { it } from "@jest/globals";
import assert from "node:assert/strict";
import { INTERNAL_COMMIT_BRANCH_TOOL as name, COMMIT_BRANCH_SCOPE as scope } from "@mcp-access-stack/edge-protocol/receipt-fence";
import { createGatewayApplication } from "../../../src/app.js";
import { edgeHeaders, listen, makeEdgeGatewayDependencies, makeGatewayConfig } from "../../support/helpers.js";

const userId = "usr_11111111-1111-4111-8111-111111111111";
const principal = { userId, subject: "commit-branch:" + userId, ownerScope: "owner", scopes: [scope] };
const request = { operationId: "eeeeeeee-aaaa-4aaa-8aaa-111111111111", workspaceId: "mcp-access-stack",
  branch: "fix/example", baseSha: "a".repeat(40), treeSha: "b".repeat(40),
  files: [{ path: "docs/test.md", before: null, content: "private-fixture", sha256: "c".repeat(64) }] };

for (const enabled of [false, true]) it("isolates commit branch relay with host enabled=" + enabled, async () => {
  let calls = 0;
  const gateway = createGatewayApplication(makeGatewayConfig(), makeEdgeGatewayDependencies({
    commitBranchPort: enabled ? async (args, context) => {
      calls++;
      assert.equal(context?.ownerScope, "user:" + userId);
      return { operationId: args.operationId, treeSha: args.treeSha, ref: "refs/heads/" + args.branch,
        commitSha: "d".repeat(40), status: "observed" as const };
    } : undefined,
  }));
  const http = await listen(gateway.app);
  const body = (args: unknown = request, tool: string = name) => ({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args },
  });
  const post = (headers: Record<string, string>, payload: unknown = body()) =>
    fetch(new URL("/mcp", http.url), { method: "POST", body: JSON.stringify(payload),
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...headers } });
  try {
    const headers = edgeHeaders(principal);
    assert.equal((await post({})).status, 401);
    assert.equal((await post(edgeHeaders())).status, 403);
    assert.equal((await post(headers, [body()])).status, 403);
    assert.equal((await post(headers, body({}, "list_workspaces"))).status, 403);
    for (const override of [{ subject: "validation-ref:" + userId }, { ownerScope: "member" }, { scopes: [scope, "workspaces:read"] }]) {
      assert.equal((await post(edgeHeaders({ ...principal, ...override }))).status, 403);
    }
    if (!enabled) {
      assert.equal((await post(headers)).status, 403);
      return;
    }
    for (const extra of [{ ownerId: userId }, { workspaceId: "other" }, { repository: "other/repo" },
        { branch: "main" }, { branch: "refs/tags/v1" }, { files: [] }]) {
      const bad = await (await post(headers, body({ ...request, ...extra }))).json() as any;
      assert.ok(bad.error || bad.result?.isError);
    }
    assert.equal(calls, 0);
    const reply = await (await post(headers, body({ ...request, reconcile: true }))).json() as any;
    assert.equal(reply.result?.structuredContent?.status, "observed");
    assert.equal(calls, 1);
    assert.doesNotMatch(JSON.stringify(reply), /private-fixture/u);
  } finally {
    await http.close();
    await gateway.close();
  }
});
