import { it } from "@jest/globals";
import assert from "node:assert/strict";
import { policyFileSchema } from "@vs-code-gpt/shared";
import { INTERNAL_VALIDATION_REF_TOOL as name, VALIDATION_REF_SCOPE as scope } from "@mcp-access-stack/edge-protocol/receipt-fence";
import { createGatewayApplication } from "../../../src/app.js";
import { ReloadableLocalAgent } from "../../../src/companion/reloadable-local-agent.js";
import { edgeHeaders, listen, makeEdgeGatewayDependencies, makeGatewayConfig } from "../../support/helpers.js";
import { createFixture, makeWorkspacePolicy } from "../../../../workspace-agent/test/support/helpers.js";

const userId = "usr_11111111-1111-4111-8111-111111111111";
const ownerScope = "user:" + userId;
const principal = { userId, subject: "validation-ref:" + userId, ownerScope: "owner", scopes: [scope] };
const input = { workspaceId: "mcp-access-stack", branch: "validation/fixture", baseSha: "a".repeat(40),
  treeSha: "b".repeat(40), commitSha: "c".repeat(40), operationId: "eeeeeeee-aaaa-4aaa-8aaa-111111111111" };
const repo = "iFael/mcp-access-stack";

for (const mode of ["normal", "disabled", "reload"]) it("authenticated validation relay: " + mode, async () => {
  const f = await createFixture();
  let posts = 0;
  let claims = 0;
  const runtime = new ReloadableLocalAgent({
    mutationReceiptStateRoot: f.auditPath,
    gitOriginResolver: { async canonicalOriginUrl() { return "https://github.com/" + repo + ".git"; } },
    ...(mode === "disabled" ? {} : { validationBranch: {
      ownerScope,
      authority: { async claim(id, context, _target, preflight) {
        claims++;
        assert.equal(context.ownerScope, ownerScope);
        assert.equal(id, input.operationId);
        const installation = { async getCredential() {
            return { source: "github-app-installation" as const, token: "synthetic-only",
              issuance: { repositoryId: 42, expiresAt: Date.now() + 60_000, permissions: { contents: "write", workflows: "write" } } };
          } };
        await preflight!(42, installation);
        return {
          ...input, operation: "github_create_validation_branch", ownerScope, repository: repo, repositoryId: 42,
          approved: true, mode: "create", expiresAt: Date.now() + 60_000,
          async stillApproved() {
            if (mode === "reload") await runtime.reload(null);
            return true;
          },
          installation,
        };
      } },
      async transport(url, init) {
        const target = { ref: "refs/heads/" + input.branch, object: { type: "commit", sha: input.commitSha } };
        if (init?.method === "POST") {
          assert.equal(url, "https://api.github.com/repos/" + repo + "/git/refs");
          posts++;
          return Response.json(target, { status: 201 });
        }
        if (String(url).includes("/installation/repositories")) return Response.json({ total_count: 1,
          repositories: [{ id: 42, full_name: repo, default_branch: "main", fork: false }] });
        if (String(url).includes("/git/commits/")) return Response.json({ sha: input.commitSha, tree: { sha: input.treeSha },
          parents: [{ sha: input.baseSha }], message: input.branch });
        if (String(url).endsWith("/heads/main")) return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: input.baseSha } });
        return Response.json(target, { status: posts ? 200 : 404 });
      },
    } }),
  });
  await runtime.reload(policyFileSchema.parse({ version: 1, workspaces: [{
    ...makeWorkspacePolicy(f.workspacePath, { profile: "full-repo-write" }), id: input.workspaceId,
    sourceControl: { capabilities: ["git.remote.push"], additionalRepositories: [], accountOwners: [] },
  }] }));
  const gateway = createGatewayApplication(makeGatewayConfig(), makeEdgeGatewayDependencies({
    workspaceExecutor: runtime.workspaceExecutor, sourceControlExecutor: runtime.sourceControlExecutor,
    validationRefPort: runtime.validationRefPort(),
  }));
  const http = await listen(gateway.app);
  let seq = 0;
  const post = (headers: Record<string,string>, args: unknown = input, tool = name as string) =>
    fetch(new URL("/mcp", http.url), { method: "POST",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name: tool, arguments: args } }),
    });
  try {
    const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } };
    for (const body of [cancel, [cancel, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } }]]) {
      const response = await fetch(new URL("/mcp", http.url), { method: "POST",
        headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...edgeHeaders(principal) },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 403);
    }
    assert.equal((await post({})).status, 401);
    assert.equal((await post(edgeHeaders())).status, 403);
    assert.equal((await post(edgeHeaders(principal), {}, "list_workspaces")).status, 403);
    for (const override of [{ subject: "viewer:" + userId }, { ownerScope: "member" }, { scopes: [scope, "workspaces:read"] }]) {
      assert.equal((await post(edgeHeaders({ ...principal, ...override }))).status, 403);
    }
    const call = (args: unknown) => post(edgeHeaders(principal), args);
    if (mode === "disabled") {
      assert.equal((await call(input)).status, 403);
      return;
    }
    const other = "usr_22222222-2222-4222-8222-222222222222";
    const wrongOwner = await post(edgeHeaders({ ...principal, userId: other, subject: "validation-ref:" + other }));
    assert.equal((await wrongOwner.json() as any).result?.isError, true);
    const forged = await (await call({ ...input, ownerScope })).json() as any;
    assert.ok(forged.error || forged.result?.isError);
    const pending = await (await call(input)).json() as any;
    assert.equal(pending.result?.structuredContent?.status, "confirmation_required");
    assert.equal(claims, 0);
    const result = await (await call({ ...input, confirmationId: pending.result.structuredContent.confirmationId })).json() as any;
    assert.equal(claims, 1);
    if (mode === "reload") assert.equal(result.result.isError, true);
    else {
      assert.equal(result.result.structuredContent.commitSha, input.commitSha);
      const replay = await (await call(input)).json() as any;
      assert.deepEqual(replay.result.structuredContent, result.result.structuredContent);
      assert.equal(claims, 1);
    }
    assert.equal(posts, mode === "reload" ? 0 : 1);
    assert.equal(JSON.stringify(result).includes("synthetic-only"), false);
  } finally {
    await http.close();
    await gateway.close();
    await f.cleanup();
  }
});
