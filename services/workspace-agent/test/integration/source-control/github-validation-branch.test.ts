import { afterEach, it } from "@jest/globals";
import assert from "node:assert/strict";
import { LocalAgent, type LocalAgentOptions } from "../../../src/local-agent.js";
import { createFixture, makeWorkspacePolicy, writePolicy, type Fixture } from "../../support/helpers.js";

const input = {
  workspaceId: "mcp-access-stack" as const, operationId: "7f0a3f04-09bb-42c0-acfd-641fc93b1809",
  branch: "validation/browser", baseSha: "a".repeat(40), commitSha: "b".repeat(40), treeSha: "c".repeat(40),
};
const context = { ownerScope: "user:fixture" };
const repo = "iFael/mcp-access-stack";
let fixture: Fixture | undefined;
afterEach(async () => { await fixture?.cleanup(); fixture = undefined; });

async function setup(mode = "normal") {
  const f = fixture = await createFixture();
  await writePolicy(f.policyPath, [{
    ...makeWorkspacePolicy(f.workspacePath, { profile: "full-repo-write", confirmationMode: "trusted-workspace" }),
    id: input.workspaceId, sourceControl: {
      capabilities: mode === "disabled" ? [] : ["git.remote.push"], additionalRepositories: [], accountOwners: [],
      protectedBranches: mode === "protected" ? [input.branch] : [],
    },
  }]);
  let posts = 0, claims = 0;
  const target = (branch = input.branch, sha = input.commitSha) => ({
    ref: "refs/heads/" + branch, object: { type: "commit", sha },
  });
  const binding: NonNullable<LocalAgentOptions["validationBranch"]> = {
    ...context,
    authority: { async claim(operationId, active, _target, preflight) {
      claims++;
      assert.equal(active.ownerScope, context.ownerScope);
      assert.equal(operationId, input.operationId);
      const installation = { async getCredential() {
          return { source: "github-app-installation" as const, token: "synthetic", issuance: {
            repositoryId: 42, expiresAt: Date.now() + 60_000,
            permissions: { contents: "write", workflows: mode === "missing" ? "read" : "write" },
          } };
        } };
        await preflight!(42, installation);
        return {
        ...input, ...context, operation: "github_create_validation_branch", repository: repo, repositoryId: 42,
        treeSha: mode === "substitution" ? input.baseSha : input.treeSha,
        async stillApproved() { return mode !== "revoked"; },
        approved: true, mode: "create", expiresAt: Date.now() + 60_000,
        installation,
      };
    } },
    async transport(url, init) {
      if (init?.method === "POST") {
        posts++;
        if (mode === "timeout") throw new Error("lost");
        return Response.json(target(), { status: 201 });
      }
      if (String(url).includes("/installation/repositories")) return Response.json({
        total_count: 1, repositories: [{ id: 42, full_name: repo, fork: false, default_branch: "main" }],
      });
      if (String(url).includes("/git/commits/")) return Response.json({
        sha: input.commitSha, parents: [{ sha: input.baseSha }], tree: { sha: input.treeSha }, message: input.branch,
      });
      if (String(url).endsWith("/main")) return Response.json(target("main", input.baseSha));
      return Response.json(target(), { status: posts && mode !== "timeout" ? 200 : 404 });
    },
  };
  const open = () => LocalAgent.create(f.policyPath, {
    mutationReceiptStateRoot: f.auditPath,
    gitOriginResolver: { async canonicalOriginUrl() {
      return "https://github.com/" + (mode === "other" ? "other/fork" : repo) + ".git";
    } },
    ...(mode === "unenrolled" ? {} : { validationBranch: binding }),
  });
  const agent = await open();
  async function confirm() {
    const result = await agent.githubCreateValidationBranch(input, context);
    assert.equal(result.status, "confirmation_required");
    assert.equal(claims, 0);
    return { ...input, confirmationId: result.confirmationId };
  }
  return { agent, open, confirm, counts: () => [claims, posts] };
}

it("requires typed approval even in trusted workspaces and replays the durable receipt across agents", async () => {
  const s = await setup();
  const approved = await s.confirm();
  await assert.rejects(s.agent.githubCreateValidationBranch({ ...approved, treeSha: input.baseSha }, context));
  const result = await s.agent.githubCreateValidationBranch(await s.confirm(), context);
  assert.equal(result.status, "created");
  const restarted = await s.open();
  assert.deepEqual(await restarted.githubCreateValidationBranch(input, { ...context, idempotencyKey: "other" }), result);
  await assert.rejects(restarted.githubCreateValidationBranch({ ...input, branch: "validation/changed" }, context));
  assert.deepEqual(s.counts(), [1, 1]);
});

it("rejects identity in payload, unauthenticated callers and a different owner", async () => {
  const s = await setup();
  const forged = { ...input, ...context };
  await assert.rejects(s.agent.githubCreateValidationBranch(forged, context));
  await assert.rejects(s.agent.githubCreateValidationBranch(input));
  await assert.rejects(s.agent.githubCreateValidationBranch(input, { ownerScope: "user:other" }));
  assert.deepEqual(s.counts(), [0, 0]);
});

for (const mode of ["disabled", "unenrolled", "protected", "other"]) it("blocks " + mode, async () => {
  const s = await setup(mode);
  await assert.rejects(s.agent.githubCreateValidationBranch(input, context));
  assert.deepEqual(s.counts(), [0, 0]);
});

for (const mode of ["substitution", "revoked", "timeout"]) it("blocks replay after " + mode, async () => {
  const s = await setup(mode);
  await assert.rejects(s.agent.githubCreateValidationBranch(await s.confirm(), context));
  await assert.rejects((await s.open()).githubCreateValidationBranch(input, context),
    { code: "SOURCE_CONTROL_RECONCILIATION_REQUIRED" });
  assert.deepEqual(s.counts(), [1, mode === "timeout" ? 1 : 0]);
});


it("does not persist a pending typed confirmation as owner approval", async () => {
  const s = await setup();
  const pending = await s.confirm();
  await assert.rejects((await s.open()).githubCreateValidationBranch(pending, context));
  assert.deepEqual(s.counts(), [0, 0]);
});

it("requires fresh confirmation after missing permissions and never dispatches", async () => {
  const s = await setup("missing");
  await assert.rejects(s.agent.githubCreateValidationBranch(await s.confirm(), context));
  assert.equal((await (await s.open()).githubCreateValidationBranch(input, context)).status, "confirmation_required");
  assert.deepEqual(s.counts(), [1, 0]);
});
