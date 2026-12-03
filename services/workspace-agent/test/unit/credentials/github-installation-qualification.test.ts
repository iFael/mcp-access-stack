import { describe, expect, it, jest } from "@jest/globals";
import { qualifyGitHubInstallation } from "../../../src/credentials/github-installation-qualification.js";

const operationId = "11111111-2222-4333-8444-555555555555";
const expectedMainSha = "a".repeat(40);
const fixture = () => Buffer.from("synthetic_test_fixture_not_a_real_token");
const scope = { total_count: 1, repositories: [{ full_name: "iFael/mcp-access-stack" }] };
const ref = { ref: "refs/heads/main", object: { type: "commit", sha: expectedMainSha } };

describe("fixed GitHub installation credential consumer", () => {
  it("uses the encrypted broker handoff, only fixed GETs and one dispatch; wipes caller buffer", async () => {
    const credential = fixture();
    const fetchImpl = jest.fn(async (_url: string, _init?: RequestInit) => Response.json(scope));
    fetchImpl.mockResolvedValueOnce(Response.json(scope)).mockResolvedValueOnce(Response.json(ref));
    expect(await qualifyGitHubInstallation({ operationId, expectedMainSha, credential, fetchImpl: fetchImpl as typeof fetch })).toBe("succeeded");
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "https://api.github.com/installation/repositories?per_page=2",
      "https://api.github.com/repos/iFael/mcp-access-stack/git/ref/heads/main",
    ]);
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init?.method).toBe("GET");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + fixture().toString());
    }
    expect(credential.every(byte => byte === 0)).toBe(true);
  });
  it.each([
    { total_count: 2, repositories: scope.repositories },
    { total_count: 1, repositories: [{ full_name: "other/project" }] },
    { total_count: 1, repositories: [] },
  ])("rejects scope mismatch before the second provider call: %j", async value => {
    const credential = fixture();
    const fetchImpl = jest.fn(async () => Response.json(value));
    expect(await qualifyGitHubInstallation({ operationId, expectedMainSha, credential, fetchImpl })).toBe("outcome_unknown");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(credential.every(byte => byte === 0)).toBe(true);
  });
  it("fails closed on auth rejection, network error or oversized response, without retry", async () => {
    for (const response of [() => new Response(null, { status: 401 }), () => { throw Error("private provider detail"); },
      () => new Response("x".repeat(129 * 1024))]) {
      const credential = fixture();
      const fetchImpl = jest.fn(async () => response());
      expect(await qualifyGitHubInstallation({ operationId, expectedMainSha, credential, fetchImpl })).toBe("outcome_unknown");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(credential.every(byte => byte === 0)).toBe(true);
    }
  });
  it("rejects stale main and malformed operation without leaking or retrying", async () => {
    const credential = fixture();
    const fetchImpl = jest.fn(async () => Response.json(scope));
    fetchImpl.mockResolvedValueOnce(Response.json(scope))
      .mockResolvedValueOnce(Response.json({ ...ref, object: { ...ref.object, sha: "b".repeat(40) } }));
    expect(await qualifyGitHubInstallation({ operationId, expectedMainSha, credential, fetchImpl })).toBe("outcome_unknown");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const invalid = fixture();
    expect(await qualifyGitHubInstallation({ operationId: "invalid", expectedMainSha, credential: invalid, fetchImpl })).toBe("denied");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(invalid.every(byte => byte === 0)).toBe(true);
  });
});
