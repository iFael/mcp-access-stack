import { describe, expect, it, jest } from "@jest/globals";
import type { GitHubCredentialProvider } from "../../../src/source-control/github-credential-provider.js";
import { GitHubHttpClient } from "../../../src/source-control/github-http-client.js";

const credentialProvider: GitHubCredentialProvider = {
  async getCredential() {
    return { token: "unit-test-token", source: "gh-cli-user" };
  },
};

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function requestOf(fetchImpl: ReturnType<typeof jest.fn>, index = 0): {
  url: string;
  init: RequestInit;
} {
  const [url, init] = fetchImpl.mock.calls[index]! as [string, RequestInit];
  return { url, init };
}

describe("GitHubHttpClient fixed transport", () => {
  it("reads the exact protected branch, including a non-main branch", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ full_name: "octo/repo" }));
    fetchImpl.mockResolvedValueOnce(jsonResponse({ full_name: "octo/repo" }))
      .mockResolvedValueOnce(jsonResponse({ name: "dev", protected: true }));
    const client = new GitHubHttpClient({ credentialProvider, fetchImpl: fetchImpl as typeof fetch });
    await expect(client.getBranchProtection("octo", "repo", "dev")).resolves.toEqual({ exists: true, protected: true });
    expect(requestOf(fetchImpl, 1).url).toBe("https://api.github.com/repos/octo/repo/branches/dev");
    expect(requestOf(fetchImpl, 1).init.method).toBe("GET");
  });

  it("checks active rules for an absent branch without treating an unavailable API as unprotected", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ full_name: "octo/repo" }));
    const client = new GitHubHttpClient({ credentialProvider, fetchImpl: fetchImpl as typeof fetch });
    fetchImpl.mockResolvedValueOnce(jsonResponse({ full_name: "octo/repo" }))
      .mockResolvedValueOnce(jsonResponse({}, 404))
      .mockResolvedValueOnce(jsonResponse([{ type: "pull_request" }]));
    await expect(client.getBranchProtection("octo", "repo", "release/candidate")).resolves.toEqual({ exists: false, protected: true });
    expect(requestOf(fetchImpl, 2).url).toBe("https://api.github.com/repos/octo/repo/rules/branches/release%2Fcandidate");
    fetchImpl.mockResolvedValueOnce(jsonResponse({ full_name: "octo/repo" }))
      .mockResolvedValueOnce(jsonResponse({}, 404))
      .mockResolvedValueOnce(jsonResponse({}, 403));
    await expect(client.getBranchProtection("octo", "repo", "feature/task")).rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });
  });

  const planMessage = "Upgrade to GitHub Pro or make this repository public to enable this feature.";
  const privateRepository = { full_name: "octo/repo", visibility: "private", private: true, fork: false };

  it("recognizes explicit ruleset plan unavailability for a new branch in a private non-fork repository", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({}));
    fetchImpl.mockResolvedValueOnce(jsonResponse(privateRepository))
      .mockResolvedValueOnce(jsonResponse({}, 404))
      .mockResolvedValueOnce(jsonResponse({ message: planMessage }, 403));
    const client = new GitHubHttpClient({ credentialProvider, fetchImpl: fetchImpl as typeof fetch });
    await expect(client.getBranchProtection("octo", "repo", "chore/add-ci"))
      .resolves.toEqual({ exists: false, protected: false, rulesUnavailableOnPlan: true });
    expect(requestOf(fetchImpl, 2).url).toBe("https://api.github.com/repos/octo/repo/rules/branches/chore%2Fadd-ci");
  });

  it.each([
    ["ordinary permission denial", privateRepository, { message: "Resource not accessible by integration" }, 403],
    ["non-exact message", privateRepository, { message: planMessage + " Extra text" }, 403],
    ["malformed response", privateRepository, { error: planMessage }, 403],
    ["authentication failure", privateRepository, { message: planMessage }, 401],
    ["public repository", { ...privateRepository, visibility: "public", private: false }, { message: planMessage }, 403],
    ["internal repository", { ...privateRepository, visibility: "internal" }, { message: planMessage }, 403],
    ["fork", { ...privateRepository, fork: true }, { message: planMessage }, 403],
    ["unknown fork status", { full_name: "octo/repo", visibility: "private", private: true }, { message: planMessage }, 403],
  ] as const)("fails closed for %s", async (_scenario, repo, body, status) => {
    const fetchImpl = jest.fn(async () => jsonResponse({}));
    fetchImpl.mockResolvedValueOnce(jsonResponse(repo))
      .mockResolvedValueOnce(jsonResponse({}, 404))
      .mockResolvedValueOnce(jsonResponse(body, status));
    const client = new GitHubHttpClient({ credentialProvider, fetchImpl: fetchImpl as typeof fetch });
    await expect(client.getBranchProtection("octo", "repo", "feature/task"))
      .rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });
  });

  it("does not apply the plan exception to branch detail or unrelated repository resources", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({}));
    fetchImpl.mockResolvedValueOnce(jsonResponse(privateRepository))
      .mockResolvedValueOnce(jsonResponse({ message: planMessage }, 403));
    const client = new GitHubHttpClient({ credentialProvider, fetchImpl: fetchImpl as typeof fetch });
    await expect(client.getBranchProtection("octo", "repo", "feature/task"))
      .rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    fetchImpl.mockResolvedValueOnce(jsonResponse({ message: planMessage }, 403));
    await expect(client.readRepositoryResource("octo", "repo", ["rules", "branches", "feature/task"], {}))
      .rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });
  });

  it("rejects mismatched repository and malformed branch protection evidence", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ full_name: "octo/other" }));
    const client = new GitHubHttpClient({ credentialProvider, fetchImpl: fetchImpl as typeof fetch });
    await expect(client.getBranchProtection("octo", "repo", "dev")).rejects.toMatchObject({ code: "GIT_REMOTE_CHANGED" });
    fetchImpl.mockResolvedValueOnce(jsonResponse({ full_name: "octo/repo" }))
      .mockResolvedValueOnce(jsonResponse({ name: "dev", protected: null }));
    await expect(client.getBranchProtection("octo", "repo", "dev")).rejects.toMatchObject({ code: "GIT_REMOTE_CHANGED" });
  });

  it("POSTs only the native failed-job endpoint and requires HTTP 201", async () => {
    const fetchImpl = jest.fn(async () => new Response(null, {status: 201}));
    const client = new GitHubHttpClient({credentialProvider, fetchImpl: fetchImpl as typeof fetch});
    await client.rerunFailedJobs("iFael", "mcp-access-stack", 123);
    expect(requestOf(fetchImpl).url).toBe("https://api.github.com/repos/iFael/mcp-access-stack/actions/runs/123/rerun-failed-jobs");
    expect(requestOf(fetchImpl).init.method).toBe("POST");
    expect(requestOf(fetchImpl).init.body).toBeUndefined();
    fetchImpl.mockResolvedValueOnce(new Response(null, {status: 204}));
    await expect(client.rerunFailedJobs("iFael", "mcp-access-stack", 123)).rejects.toMatchObject({code: "AGENT_UNAVAILABLE"});
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it("looks up one immutable lightweight tag through the fixed GitHub tag-ref endpoint",async()=>{
    const fetchImpl=jest.fn(async()=>jsonResponse({
      ref:"refs/tags/v1.1.0-beta.90",object:{sha:"a".repeat(40),type:"commit"},
    }));
    const client=new GitHubHttpClient({credentialProvider,fetchImpl:fetchImpl as typeof fetch});
    const observed=await client.getTagRef("octo","repo","v1.1.0-beta.90");
    expect(observed.object.sha).toBe("a".repeat(40));
    expect(requestOf(fetchImpl).url).toBe(
      "https://api.github.com/repos/octo/repo/git/ref/tags/v1.1.0-beta.90");
  });

  it("queries tag-push release runs without an implicit dispatch",async()=>{
    const fetchImpl=jest.fn(async()=>jsonResponse({total_count:0,workflow_runs:[]}));
    const client=new GitHubHttpClient({credentialProvider,fetchImpl:fetchImpl as typeof fetch});
    const observed=await client.getTagPushRuns("octo","repo","a".repeat(40));
    expect(observed.total_count).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(requestOf(fetchImpl).url).toBe(
      `https://api.github.com/repos/octo/repo/actions/workflows/release.yml/runs?event=push&head_sha=${"a".repeat(40)}&per_page=100`);
    expect(requestOf(fetchImpl).init.method).toBe("GET");
  });

  it("dispatches the existing release-tag bootstrap with only tag, expected_sha and operation_id",async()=>{
    const fetchImpl=jest.fn(async()=>new Response(null,{status:204}));
    const client=new GitHubHttpClient({credentialProvider,fetchImpl:fetchImpl as typeof fetch});
    await client.dispatchWorkflow("octo","repo","release-tag-bootstrap.yml","a".repeat(40),{
      operation_id:"11111111-2222-4333-8444-555555555555",
      tag:"v1.1.0-beta.90",
      unrelated:"must-not-forward",
    });
    expect(requestOf(fetchImpl).url).toBe(
      "https://api.github.com/repos/octo/repo/actions/workflows/release-tag-bootstrap.yml/dispatches");
    expect(JSON.parse(String(requestOf(fetchImpl).init.body))).toEqual({
      ref:"main",inputs:{operation_id:"11111111-2222-4333-8444-555555555555",
        tag:"v1.1.0-beta.90",expected_sha:"a".repeat(40)},
    });
    await client.dispatchWorkflow("octo","repo","release.yml","a".repeat(40),{
      operation_id:"11111111-2222-4333-8444-555555555555",
      tag:"v1.1.0-beta.90",unrelated:"must-not-forward",
    });
    expect(requestOf(fetchImpl,1).url).toBe(
      "https://api.github.com/repos/octo/repo/actions/workflows/release.yml/dispatches");
    expect(JSON.parse(String(requestOf(fetchImpl,1).init.body))).toEqual({
      ref:"main",inputs:{operation_id:"11111111-2222-4333-8444-555555555555",
        tag:"v1.1.0-beta.90",expected_main_sha:"a".repeat(40),release_mode:"build_publish"},
    });
    await expect(client.dispatchWorkflow("octo","repo","unsafe-workflow.yml","a".repeat(40),{}))
      .rejects.toThrow("not allowlisted");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("uses fixed workflow endpoints and sends only pinned main/operation inputs", async () => {
    const fetchImpl=jest.fn(async (_url:string, init:RequestInit) =>
      init.method==="POST" ? new Response(null,{status:204})
        : jsonResponse({ref:"refs/heads/main",object:{sha:"a".repeat(40),type:"commit"}}));
    const client=new GitHubHttpClient({credentialProvider,fetchImpl:fetchImpl as typeof fetch});
    await client.getMainRef("octo","app");
    await client.getWorkflowRuns("octo","app","edge-f09-guarded-rollout.yml","a".repeat(40));
    await client.dispatchWorkflow("octo","app","edge-f09-guarded-rollout.yml",
      "a".repeat(40),{operation_id:"11111111-2222-4333-8444-555555555555"});
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(requestOf(fetchImpl,0).url).toBe("https://api.github.com/repos/octo/app/git/ref/heads/main");
    expect(requestOf(fetchImpl,1).url).toBe(
      `https://api.github.com/repos/octo/app/actions/workflows/edge-f09-guarded-rollout.yml/runs?event=workflow_dispatch&branch=main&head_sha=${"a".repeat(40)}&per_page=100`);
    expect(requestOf(fetchImpl,2).url).toBe(
      "https://api.github.com/repos/octo/app/actions/workflows/edge-f09-guarded-rollout.yml/dispatches");
    expect(JSON.parse(String(requestOf(fetchImpl,2).init.body))).toEqual({
      ref:"main",inputs:{operation_id:"11111111-2222-4333-8444-555555555555",
        expected_main_sha:"a".repeat(40)},
    });
  });

  it("dispatches the Edge catalog workflows with only main, operation and stage run inputs", async () => {
    const fetchImpl=jest.fn(async()=>new Response(null,{status:204}));
    const client=new GitHubHttpClient({credentialProvider,fetchImpl:fetchImpl as typeof fetch});
    const op="11111111-2222-4333-8444-555555555555";
    await client.dispatchWorkflow("octo","app","edge-cas-candidate-stage.yml","a".repeat(40),
      {operation_id:op,stage_run_id:"123",expected_active_deployment_id:"must-not-forward"});
    await client.dispatchWorkflow("octo","app","edge-catalog-activate.yml","a".repeat(40),
      {operation_id:op,stage_run_id:"40033066092",expected_active_version_id:"must-not-forward"});
    await client.dispatchWorkflow("octo","app","edge-catalog-recover-prepare.yml","a".repeat(40),{operation_id:op});
    expect(requestOf(fetchImpl,0).url).toBe(
      "https://api.github.com/repos/octo/app/actions/workflows/edge-cas-candidate-stage.yml/dispatches");
    expect(JSON.parse(String(requestOf(fetchImpl,0).init.body)).inputs).toEqual({
      operation_id:op,expected_main_sha:"a".repeat(40)});
    expect(JSON.parse(String(requestOf(fetchImpl,1).init.body)).inputs).toEqual({
      operation_id:op,expected_main_sha:"a".repeat(40),stage_run_id:"40033066092"});
    expect(JSON.parse(String(requestOf(fetchImpl,2).init.body)).inputs).toEqual({
      operation_id:op,expected_main_sha:"a".repeat(40)});
  });

  it("forwards only exact canonical VM2 rotation fields to existing stage and activation workflows",async()=>{
    const fetchImpl=jest.fn(async()=>new Response(null,{status:204}));
    const client=new GitHubHttpClient({credentialProvider,fetchImpl:fetchImpl as typeof fetch});
    const op="11111111-2222-4333-8444-555555555555";
    const pins={operation_id:op,vm2_rollout_lane:"native",vm2_native_rotation:"true",
      expected_active_deployment_id:"11111111-2222-4333-8444-555555555556",
      expected_active_version_id:"11111111-2222-4333-8444-555555555557"};
    await expect(client.dispatchWorkflow("octo","app","edge-cas-candidate-stage.yml","a".repeat(40),
      {...pins,expected_contract_revision:"b".repeat(64)})).rejects.toMatchObject({code:"INVALID_ARGUMENT"});
    await expect(client.dispatchWorkflow("iFael","mcp-access-stack","edge-cas-candidate-stage.yml","a".repeat(40),
      {...pins,expected_contract_revision:"b".repeat(64),vm2_rollout_lane:"launch"})).rejects.toMatchObject({code:"INVALID_ARGUMENT"});
    await client.dispatchWorkflow("iFael","mcp-access-stack","edge-cas-candidate-stage.yml","a".repeat(40),
      {...pins,expected_contract_revision:"b".repeat(64),token:"not forwarded"});
    expect(JSON.parse(String(requestOf(fetchImpl,0).init.body)).inputs).toEqual({
      ...pins,vm2_native_rotation:true,expected_main_sha:"a".repeat(40),expected_contract_revision:"b".repeat(64)});
    await client.dispatchWorkflow("iFael","mcp-access-stack","edge-catalog-activate.yml","a".repeat(40),
      {...pins,stage_run_id:"123"});
    expect(JSON.parse(String(requestOf(fetchImpl,1).init.body)).inputs).toEqual({
      ...pins,vm2_native_rotation:true,expected_main_sha:"a".repeat(40),stage_run_id:"123"});
    await expect(client.dispatchWorkflow("iFael","mcp-access-stack","edge-catalog-activate.yml","a".repeat(40),
      {...pins,stage_run_id:"123",vm2_acquire_only:"true"})).rejects.toMatchObject({code:"INVALID_ARGUMENT"});
    await client.dispatchWorkflow("iFael","mcp-access-stack","edge-cas-candidate-stage.yml","a".repeat(40),
      {...pins,expected_contract_revision:"b".repeat(64),vm2_acquire_only:"true"});
    expect(JSON.parse(String(requestOf(fetchImpl,2).init.body)).inputs).toEqual({
      ...pins,vm2_native_rotation:true,vm2_acquire_only:true,expected_main_sha:"a".repeat(40),expected_contract_revision:"b".repeat(64)});
  });

  it("dispatches Cloudflare inventory with only pinned main SHA and operation ID",async()=>{
    const fetchImpl=jest.fn(async()=>new Response(null,{status:204}));
    const client=new GitHubHttpClient({credentialProvider,fetchImpl:fetchImpl as typeof fetch});
    const op="11111111-2222-4333-8444-555555555555";
    await client.dispatchWorkflow("octo","app","cloudflare-version-inventory.yml","a".repeat(40),
      {operation_id:op,tag:"forbidden",stage_run_id:"7",ci_run_id:"9"});
    expect(requestOf(fetchImpl).url).toBe(
      "https://api.github.com/repos/octo/app/actions/workflows/cloudflare-version-inventory.yml/dispatches");
    expect(JSON.parse(String(requestOf(fetchImpl).init.body))).toEqual({
      ref:"main",inputs:{operation_id:op,expected_main_sha:"a".repeat(40)},
    });
  });

  it("dispatches credential qualification only for the fixed repository, without credential inputs",async()=>{
    const fetchImpl=jest.fn(async()=>new Response(null,{status:204}));
    const client=new GitHubHttpClient({credentialProvider,fetchImpl:fetchImpl as typeof fetch});
    const op="11111111-2222-4333-8444-555555555555";
    await expect(client.dispatchWorkflow("octo","app","github-credential-qualification.yml","a".repeat(40),{operation_id:op})).rejects.toMatchObject({code:"INVALID_ARGUMENT"});
    await client.dispatchWorkflow("iFael","mcp-access-stack","github-credential-qualification.yml","a".repeat(40),
      {operation_id:op,token:"synthetic-fixture"});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(requestOf(fetchImpl).url).toBe("https://api.github.com/repos/iFael/mcp-access-stack/actions/workflows/github-credential-qualification.yml/dispatches");
    expect(JSON.parse(String(requestOf(fetchImpl).init.body))).toEqual({
      ref:"main",inputs:{operation_id:op,expected_main_sha:"a".repeat(40)}});
  });
  it("dispatches Oracle-only only for the canonical repository with exact typed inputs",async()=>{
    const fetchImpl=jest.fn(async()=>new Response(null,{status:204}));
    const client=new GitHubHttpClient({credentialProvider,fetchImpl:fetchImpl as typeof fetch});
    const op="11111111-2222-4333-8444-555555555555";
    const inputs={operation_id:op,tag:"v1.1.0-oracle.1",ci_run_id:"123",stage_run_id:"must-not-forward"};
    await expect(client.dispatchWorkflow("octo","app","oracle-linux-only-distribution.yml","a".repeat(40),inputs)).rejects.toMatchObject({code:"INVALID_ARGUMENT"});
    await client.dispatchWorkflow("iFael","mcp-access-stack","oracle-linux-only-distribution.yml","a".repeat(40),inputs);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(requestOf(fetchImpl).url).toBe("https://api.github.com/repos/iFael/mcp-access-stack/actions/workflows/oracle-linux-only-distribution.yml/dispatches");
    expect(JSON.parse(String(requestOf(fetchImpl).init.body))).toEqual({
      ref:"main",inputs:{operation_id:op,tag:"v1.1.0-oracle.1",expected_sha:"a".repeat(40),ci_run_id:"123"}});
  });
  it("dispatches the companion publication with only the operation, main SHA and CI run inputs", async () => {
    const fetchImpl=jest.fn(async()=>new Response(null,{status:204}));
    const client=new GitHubHttpClient({credentialProvider,fetchImpl:fetchImpl as typeof fetch});
    const op="11111111-2222-4333-8444-555555555555";
    await client.dispatchWorkflow("octo","app","companion-only-distribution.yml","a".repeat(40),
      {operation_id:op,ci_run_id:"40612230756",tag:"must-not-forward"});
    expect(requestOf(fetchImpl,0).url).toBe(
      "https://api.github.com/repos/octo/app/actions/workflows/companion-only-distribution.yml/dispatches");
    expect(JSON.parse(String(requestOf(fetchImpl,0).init.body)).inputs).toEqual({
      operation_id:op,expected_sha:"a".repeat(40),ci_run_id:"40612230756"});
  });

  it("reads fixed GraphQL merge metadata without a mutation or arbitrary query", async () => {
    const pullRequest = { number: 7, mergeStateStatus: "BEHIND" };
    const fetchImpl = jest.fn(async () => jsonResponse({ data: { repository: { pullRequest } } }));
    const client = new GitHubHttpClient({ credentialProvider, fetchImpl: fetchImpl as typeof fetch });
    await expect(client.getPullRequestMergeState("octo", "repo", 7)).resolves.toEqual(pullRequest);
    const { url, init } = requestOf(fetchImpl);
    expect(url).toBe("https://api.github.com/graphql");
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body));
    expect(body.variables).toEqual({ owner: "octo", repository: "repo", number: 7 });
    expect(body.query).toMatch(/^query/);
    expect(body.query).not.toContain("mutation");
    expect(body.query).toContain("baseRef { name target { oid } }");
    expect(body.query).toContain("headRef { name target { oid } }");
    fetchImpl.mockResolvedValueOnce(jsonResponse({ errors: [{ message: "private detail" }], data: { repository: { pullRequest } } }));
    await expect(client.getPullRequestMergeState("octo", "repo", 7)).rejects.toThrow("GitHub pull request merge state unavailable.");
  });

  it("marks a PR ready using authenticated bounded GraphQL", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({
      data: { markPullRequestReadyForReview: { pullRequest: { id: "PR_kwTyped7", number: 7, isDraft: false } } },
    }));
    const client = new GitHubHttpClient({ credentialProvider, fetchImpl: fetchImpl as typeof fetch });
    await client.markPullRequestReadyForReview("PR_kwTyped7", 7);
    const { url, init } = requestOf(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(url).toBe("https://api.github.com/graphql");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer unit-test-token",
      "Content-Type": "application/json",
    });
    const body = JSON.parse(String(init.body));
    expect(body.variables).toEqual({ id: "PR_kwTyped7" });
    expect(body.query).toContain("markPullRequestReadyForReview");
    expect(body.query).not.toContain("octo");
  });

  it("rejects GraphQL errors without exposing untrusted error text", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({
      errors: [{ message: "do-not-echo-secret" }],
    }));
    const client = new GitHubHttpClient({ credentialProvider, fetchImpl: fetchImpl as typeof fetch });
    await expect(client.markPullRequestReadyForReview("PR_kwTyped7", 7))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(client.markPullRequestReadyForReview("PR_kwTyped7", 7))
      .rejects.not.toThrow("do-not-echo-secret");
  });

  it("treats malformed or mismatched GraphQL mutation results as uncertain", async () => {
    for (const reply of [
      { data: { markPullRequestReadyForReview: { pullRequest: { id: "PR_other", number: 7, isDraft: false } } } },
      { data: { markPullRequestReadyForReview: { pullRequest: null } } },
      {},
    ]) {
      const client = new GitHubHttpClient({ credentialProvider,
        fetchImpl: jest.fn(async () => jsonResponse(reply)) as typeof fetch });
      await expect(client.markPullRequestReadyForReview("PR_kwTyped7", 7))
        .rejects.toMatchObject({ details: { outcome: "unknown" } });
    }
  });

  it("builds only the fixed GitHub API endpoints, methods and headers", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ ok: true }));
    const client = new GitHubHttpClient({ credentialProvider, fetchImpl: fetchImpl as typeof fetch });

    await client.getCurrentUser();
    await client.getRepository("octo", "repo");
    await client.getCommitCheckRuns("octo", "repo", "a".repeat(40));
    await client.createUserRepository({ name: "repo", private: true });
    await client.createOrganizationRepository("octo-org", { name: "repo", private: false });
    await client.getPullRequest("octo", "repo", 7);
    await client.createPullRequest("octo", "repo", {
      title: "Title",
      head: "octo:feature/task5",
      base: "main",
      body: "body",
      draft: false,
    });
    await client.closePullRequest("octo", "repo", 7);
    await client.mergePullRequest("octo", "repo", 7, {
      sha: "a".repeat(40),
      merge_method: "squash",
    });
    await client.findPullRequests("octo", "repo", "octo:feature/task5", "main");

    const expected = [
      ["https://api.github.com/user", "GET"],
      ["https://api.github.com/repos/octo/repo", "GET"],
      [`https://api.github.com/repos/octo/repo/commits/${"a".repeat(40)}/check-runs?per_page=100`, "GET"],
      ["https://api.github.com/user/repos", "POST"],
      ["https://api.github.com/orgs/octo-org/repos", "POST"],
      ["https://api.github.com/repos/octo/repo/pulls/7", "GET"],
      ["https://api.github.com/repos/octo/repo/pulls", "POST"],
      ["https://api.github.com/repos/octo/repo/pulls/7", "PATCH"],
      ["https://api.github.com/repos/octo/repo/pulls/7/merge", "PUT"],
      [
        "https://api.github.com/repos/octo/repo/pulls?state=open&head=octo%3Afeature%2Ftask5&base=main",
        "GET",
      ],
    ] as const;

    expect(fetchImpl).toHaveBeenCalledTimes(expected.length);
    expected.forEach(([url, method], index) => {
      const request = requestOf(fetchImpl, index);
      expect(request.url).toBe(url);
      expect(request.init.method).toBe(method);
      expect(request.init.headers).toMatchObject({
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        Authorization: "Bearer unit-test-token",
      });
    });
    expect("request" in client).toBe(false);
    expect("fetch" in client).toBe(false);
  });

  it.each(["merge", "squash", "rebase"] as const)("sends exact fixed JSON bodies for repository, PR close and %s mutations", async (mergeMethod) => {
    const fetchImpl = jest.fn(async () => jsonResponse({ ok: true }));
    const client = new GitHubHttpClient({ credentialProvider, fetchImpl: fetchImpl as typeof fetch });

    await client.createUserRepository({
      name: "repo",
      private: true,
      description: "description",
    });
    await client.createPullRequest("octo", "repo", {
      title: "Title",
      head: "octo:feature/task5",
      base: "main",
      body: "body",
      draft: true,
    });
    await client.closePullRequest("octo", "repo", 7);
    await client.mergePullRequest("octo", "repo", 7, {
      sha: "b".repeat(40),
      merge_method: mergeMethod,
    });

    expect(JSON.parse(String(requestOf(fetchImpl, 0).init.body))).toEqual({
      name: "repo",
      private: true,
      description: "description",
    });
    expect(JSON.parse(String(requestOf(fetchImpl, 1).init.body))).toEqual({
      title: "Title",
      head: "octo:feature/task5",
      base: "main",
      body: "body",
      draft: true,
    });
    expect(JSON.parse(String(requestOf(fetchImpl, 2).init.body))).toEqual({ state: "closed" });
    expect(JSON.parse(String(requestOf(fetchImpl, 3).init.body))).toEqual({
      sha: "b".repeat(40),
      merge_method: mergeMethod,
    });
  });

  it("classifies deterministic 4xx without retryable ambiguity and hides raw response bodies", async () => {
    const fetchImpl = jest.fn(async () =>
      new Response("raw validation body unit-test-token", { status: 422 }),
    );
    const client = new GitHubHttpClient({ credentialProvider, fetchImpl: fetchImpl as typeof fetch });

    let captured: unknown;
    try {
      await client.createPullRequest("octo", "repo", {
        title: "Title",
        head: "feature/task5",
        base: "main",
        draft: false,
      });
    } catch (error) {
      captured = error;
    }

    expect(captured).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect((captured as { details?: unknown }).details).toBeUndefined();
    expect((captured as Error).message).toContain("HTTP 422");
    expect((captured as Error).message).toContain("validation_failed");
    expect(JSON.stringify(captured)).not.toContain("raw validation body");
    expect(JSON.stringify(captured)).not.toContain("unit-test-token");
  });

  it.each([
    [400, "bad_request", "INVALID_ARGUMENT"],
    [401, "unauthorized", "AUTHENTICATION_FAILED"],
    [403, "forbidden", "AUTHENTICATION_FAILED"],
    [404, "not_found", "INVALID_ARGUMENT"],
    [405, "method_not_allowed", "INVALID_ARGUMENT"],
    [409, "conflict", "INVALID_ARGUMENT"],
    [422, "validation_failed", "INVALID_ARGUMENT"],
    [429, "rate_limited", "INVALID_ARGUMENT"],
    [418, "other_client_error", "INVALID_ARGUMENT"],
  ] as const)("reports only bounded HTTP %i category %s", async (status, category, code) => {
    const fetchImpl = jest.fn(async () => new Response("secret raw body unit-test-token", {
      status,
      headers: { "x-github-request-id": "AB12:CD34:EF56:1234" },
    }));
    const client = new GitHubHttpClient({ credentialProvider, fetchImpl: fetchImpl as typeof fetch });
    let captured: unknown;
    try { await client.mergePullRequest("octo", "repo", 7, {
      sha: "a".repeat(40), merge_method: "rebase",
    }); } catch (error) { captured = error; }
    expect(captured).toMatchObject({ code });
    const diagnostic = JSON.stringify(captured);
    expect(diagnostic).toContain(`HTTP ${status}`);
    expect(diagnostic).toContain(category);
    expect(diagnostic).toContain("AB12:CD34:EF56:1234");
    expect(diagnostic).not.toContain("unit-test-token");
    expect(diagnostic).not.toContain("secret raw body");
    expect(diagnostic).not.toContain("Bearer");
    expect((captured as Error & { cause?: unknown }).cause).toBeUndefined();
  });

  it.each([
    "Bearer unit-test-token",
    "AB12:CD34:SECRET-BEARER",
    "AB12:CD34\\r\\nInjected:unit-test-token",
    "AB12:CD34:EF56:1234".repeat(8),
  ])("omits malformed or suspicious GitHub request identifiers", async requestId => {
    const fetchImpl = jest.fn(async () => new Response("hidden unit-test-token", {
      status: 422,
      headers: { "x-github-request-id": requestId },
    }));
    const client = new GitHubHttpClient({ credentialProvider, fetchImpl: fetchImpl as typeof fetch });
    let captured: unknown;
    try { await client.getRepository("octo", "repo"); } catch (error) { captured = error; }
    const diagnostic = JSON.stringify(captured);
    expect(diagnostic).toContain("HTTP 422");
    expect(diagnostic).not.toContain("requestId=");
    expect(diagnostic).not.toContain("unit-test-token");
    expect(diagnostic).not.toContain("hidden");
  });

  it("marks transport/5xx mutation failures as ambiguous and hides raw causes/bodies", async () => {
    const thrownFetch = jest.fn(async () => {
      throw new Error("raw fetch failure unit-test-token");
    });
    const transportClient = new GitHubHttpClient({
      credentialProvider,
      fetchImpl: thrownFetch as typeof fetch,
    });

    await expect(
      transportClient.createUserRepository({ name: "repo", private: true }),
    ).rejects.toMatchObject({
      code: "AGENT_UNAVAILABLE",
      details: { outcome: "unknown" },
    });

    const serverFetch = jest.fn(async () =>
      new Response("raw server body unit-test-token", { status: 503 }),
    );
    const serverClient = new GitHubHttpClient({
      credentialProvider,
      fetchImpl: serverFetch as typeof fetch,
    });
    let captured: unknown;
    try {
      await serverClient.mergePullRequest("octo", "repo", 7, {
        sha: "a".repeat(40),
        merge_method: "squash",
      });
    } catch (error) {
      captured = error;
    }
    expect(captured).toMatchObject({
      code: "AGENT_UNAVAILABLE",
      details: { outcome: "unknown" },
    });
    expect(JSON.stringify(captured)).not.toContain("raw server body");
    expect(JSON.stringify(captured)).not.toContain("unit-test-token");
    expect((captured as Error & { cause?: unknown }).cause).toBeUndefined();
  });
});
