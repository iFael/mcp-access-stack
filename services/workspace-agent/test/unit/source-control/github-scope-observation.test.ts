import { it } from "@jest/globals";
import assert from "node:assert/strict";
import { GitHubHttpClient } from "../../../src/source-control/github-http-client.js";
import type { GitHubCredential } from "../../../src/source-control/github-credential-provider.js";

const noEvidence = { login: null, source: null, repository: null, scopes: null, push: null };
const full_name = "iFael/mcp-access-stack";
const repo = { full_name, owner: { login: "iFael" }, fork: false, permissions: { push: true } };
function setup(options: {
  source?: GitHubCredential["source"]; scope?: string | null; status?: number;
  repoScope?: string | null; onRepo?: () => void; login?: string; repository?: object; fail?: boolean;
} = {}) {
  let resolutions = 0;
  const paths: string[] = [];
  const client = new GitHubHttpClient({
    credentialProvider: { async getCredential() {
      if (++resolutions > 1) throw Error("unexpected credential switch");
      return { source: options.source ?? "gh-cli-user", token: "fixture-only" };
    } },
    async fetchImpl(url, init) {
      paths.push(String(url));
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      assert.equal(init?.cache, "no-store");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture-only");
      if (options.fail) throw Error("fixture-only");
      if (String(url).endsWith("/user")) {
        const headers = new Headers({ "x-accepted-oauth-scopes": "repo, workflow" });
        if (options.scope !== null) headers.set("x-oauth-scopes", options.scope ?? "workflow, repo, read:org");
        return Response.json({ login: options.login ?? "iFael", extra: "fixture-only" },
          { status: options.status ?? 200, headers });
      }
      options.onRepo?.();
      const headers = new Headers();
      if (options.repoScope !== null) headers.set("x-oauth-scopes", options.repoScope ?? options.scope ?? "repo, workflow");
      return Response.json(options.repository ?? repo, { headers });
    },
  });
  return { client, paths, resolutions: () => resolutions };
}

for (const source of ["gh-cli-user", "git-credential-user"] as const) {
  it("observes only requested reads for a pinned " + source, async () => {
    const s = setup({ source });
    const handle = s.client.beginUserScopeObservation({});
    assert.equal(s.resolutions(), 0);
    assert.deepEqual(s.paths, []);
    const user = await handle.getCurrentUser();
    assert.deepEqual(user, { ...noEvidence, login: "iFael", source, scopes: ["repo", "workflow"] });
    assert.equal(s.paths.length, 1);
    Object.assign(user, { login: null });
    const result = await handle.getRepository();
    assert.deepEqual(result, { login: "iFael", source, scopes: ["repo", "workflow"], repository: full_name, push: true });
    assert.deepEqual(await handle.getRepository(), noEvidence);
    assert.deepEqual(await handle.getCurrentUser(), noEvidence);
    assert.equal(s.resolutions(), 1);
    assert.deepEqual(s.paths, ["https://api.github.com/user", "https://api.github.com/repos/" + full_name]);
    assert.equal(JSON.stringify([handle, user, result]).includes("fixture-only"), false);
  });
}
for (const scope of [null, "", "repo,repo,workflow", "repo workflow", "repo,,workflow", "repo, WORKFLOW"]) {
  it("does not infer grants from accepted scopes or ambiguous values " + JSON.stringify(scope), async () => {
    const s = setup({ scope });
    const handle = s.client.beginUserScopeObservation({});
    assert.equal((await handle.getCurrentUser()).scopes, null);
    assert.deepEqual(await handle.getRepository(), noEvidence);
    assert.equal(s.paths.length, 1);
  });
}
it("never infers workflow access from push or admin", async () => {
  const handle = setup({ scope: "repo, admin:org", repository: { ...repo, permissions: { admin: true, push: true } } })
    .client.beginUserScopeObservation({});
  await handle.getCurrentUser();
  assert.deepEqual((await handle.getRepository()).scopes, ["repo"]);
});
for (const options of [
  { source: "github-app-installation" as const }, { source: "account-provisioning" as const },
  { login: "other" }, { status: 403 }, { fail: true },
  { repository: { ...repo, full_name: "iFael/other" } }, { repository: { ...repo, permissions: { admin: true } } },
]) it("returns no combined evidence for " + JSON.stringify(options), async () => {
  const handle = setup(options).client.beginUserScopeObservation({});
  await handle.getCurrentUser();
  assert.deepEqual(await handle.getRepository(), noEvidence);
});
it("discards a pending observation on close", async () => {
  const s = setup();
  const handle = s.client.beginUserScopeObservation({});
  const pending = handle.getCurrentUser();
  handle.close();
  assert.deepEqual(await pending, noEvidence);
  assert.deepEqual(await handle.getRepository(), noEvidence);
  assert.equal(s.paths.length, 0);
});
it("drops the pinned identity when the operation is aborted", async () => {
  const s = setup();
  const controller = new AbortController();
  const handle = s.client.beginUserScopeObservation({ signal: controller.signal });
  await handle.getCurrentUser();
  controller.abort();
  assert.deepEqual(await handle.getRepository(), noEvidence);
  assert.equal(s.paths.length, 1);
});

for (const repoScope of [null, "repo", "workflow", "repo, workflow, workflow"]) {
  it("discards inconsistent repository evidence " + JSON.stringify(repoScope), async () => {
    const s = setup({ repoScope });
    const handle = s.client.beginUserScopeObservation({});
    await handle.getCurrentUser();
    assert.deepEqual(await handle.getRepository(), noEvidence);
    assert.equal(s.paths.length, 2);
  });
}

it("discards a repository response when the caller closes in flight", async () => {
  const s = setup({ onRepo: () => handle.close() });
  const handle = s.client.beginUserScopeObservation({});
  await handle.getCurrentUser();
  assert.deepEqual(await handle.getRepository(), noEvidence);
  assert.equal(s.paths.length, 2);
});
