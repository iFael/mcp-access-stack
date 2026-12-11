import { describe, expect, it } from "@jest/globals";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLocalAgentMcpUpdatePort, createLocalAgentReleasePort } from "../../../src/mcp-update/local-agent-port.js";
import { LocalAgent } from "../../../src/local-agent.js";

const TAG = "v1.1.0-beta.149-connector.1";
const OLD_SHA = "9".repeat(40);

function portWithRefs(result: unknown, observed?: unknown[]) {
  const agent = { githubRead: async (input: unknown) => {
    observed?.push(input);
    if (result instanceof Error) throw result;
    return result;
  } } as unknown as LocalAgent;
  return createLocalAgentMcpUpdatePort(() => agent, { requestCompanionUpdate: () => undefined });
}

describe("native prepare failure diagnostic", () => {
  it("reports only a fixed classification from the exact failed prepare task and owner", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    let task: unknown = { id, operation: "prepare_release", state: "failed",
      result: { status: "executed", exitCode: 1, timedOut: false,
        stderr: "Get-FileHash: Access to the path private diagnostic fixture is denied." } };
    const observed: unknown[] = [];
    const agent = { getBackgroundTask: async (...args: unknown[]) => { observed.push(args); return { task }; } } as unknown as LocalAgent;
    const port = createLocalAgentReleasePort(() => agent, "local-companion", "win32");
    const diagnostic = await port.prepareFailureSummary!(id, "user:fixture");
    expect(diagnostic).toBe("exitCode=1; failureCode=HASH_READ_ACCESS_DENIED");
    expect(diagnostic).not.toContain("private diagnostic fixture");
    expect(observed).toEqual([[{ workspaceId: "local-companion", id }, { ownerScope: "user:fixture" }]]);
    for (const [stderr, timedOut, expected] of [
      ["MCP_HASH_DIAGNOSTIC code=HASH_READ_ACCESS_DENIED phase=distribution private fixture", false, "HASH_READ_ACCESS_DENIED; phase=distribution"],
      ["MCP_HASH_DIAGNOSTIC code=HASH_READ_FAILED phase=archive private fixture", false, "HASH_READ_FAILED; phase=archive"],
      ["MCP_HASH_DIAGNOSTIC code=arbitrary phase=distribution", false, "unknown"],
      ["MCP_HASH_DIAGNOSTIC code=HASH_READ_FAILED phase=arbitrary", false, "unknown"],
      ["MCP_HASH_DIAGNOSTIC code=HASH_READ_FAILED phase=archive", true, "PREPARE_TIMEOUT"],
    ] as const) {
      task = { id, operation: "prepare_release", state: "failed",
        result: { status: "executed", exitCode: 1, timedOut, stderr } };
      await expect(port.prepareFailureSummary!(id, "user:fixture"))
        .resolves.toBe("exitCode=1; failureCode=" + expected);
    }
    task = { id, operation: "other", state: "failed" };
    await expect(port.prepareFailureSummary!(id, "user:fixture")).resolves.toBeNull();
    task = null;
    await expect(port.prepareFailureSummary!(id, "user:fixture")).resolves.toBeNull();
  });
});

describe("native update rollout mode preflight", () => {
  const origin = "https://mcp-access-stack.rafaeldamasio77.workers.dev";
  const previousRevision = "1".repeat(64);
  const targetRevision = "2".repeat(64);
  const catalog = { origin, previousRevision, targetRevision, previousToolCount: 148, targetToolCount: 148 };
  async function read(rollout: unknown) {
    const agent = {
      getGitHubWorkflowApiClient: async () => ({
        readRepositoryResource: async (_owner: string, _repo: string, _path: string[], options: { ref: string }) => {
          expect(options.ref).toBe(OLD_SHA);
          return { encoding: "base64", content: Buffer.from(JSON.stringify(rollout)).toString("base64") };
        },
      }),
    } as unknown as LocalAgent;
    return LocalAgent.prototype.readEdgeCatalogRollout.call(agent, OLD_SHA);
  }
  it("accepts catalog changes and code-only preservation of the same contract", async () => {
    await expect(read({ ...catalog, mode: "catalog" })).resolves.toMatchObject({ previousRevision, targetRevision });
    await expect(read({ ...catalog, mode: "code-only", previousRevision: targetRevision }))
      .resolves.toMatchObject({ previousRevision: targetRevision, targetRevision });
  });
  it("rejects contradictory modes, equal-count schema changes, and invalid tool counts", async () => {
    for (const rollout of [
      { ...catalog, mode: "code-only" },
      { ...catalog, mode: "catalog", previousRevision: targetRevision },
      { ...catalog, mode: "code-only", previousRevision: targetRevision, previousToolCount: 147 },
      { ...catalog, mode: "bypass" },
      { ...catalog, previousToolCount: 0 },
      { ...catalog, targetToolCount: 0 },
    ]) await expect(read(rollout)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });
});

describe("native update tag reference preflight", () => {
  it("selects an exact immutable ref and ignores longer prefix matches", async () => {
    const requests: unknown[] = [];
    const port = portWithRefs({
      kind: "refs", page: 1,
      items: [
        { ref: "refs/tags/" + TAG + "0", sha: "a".repeat(40), type: "commit" },
        { ref: "refs/tags/" + TAG, sha: OLD_SHA, type: "commit" },
      ],
    }, requests);
    await expect(port.tagCommit(TAG)).resolves.toBe(OLD_SHA);
    expect(requests).toEqual([{
      workspaceId: "mcp-access-stack", owner: "iFael", repository: "mcp-access-stack",
      kind: "refs", refType: "tags", prefix: TAG, page: 1, perPage: 100,
    }]);
  });

  it("reports a truly absent tag, but not an incomplete inventory", async () => {
    await expect(portWithRefs({ kind: "refs", page: 1, items: [] }).tagCommit(TAG))
      .resolves.toBeNull();
    await expect(portWithRefs({ kind: "refs", page: 1, items: [], nextPage: 2 }).tagCommit(TAG))
      .rejects.toThrow();
  });

  it("fails closed on malformed refs or a GitHub read error", async () => {
    for (const items of [
      [{ ref: "refs/tags/" + TAG, type: "tag", sha: OLD_SHA }],
      [{ ref: "refs/tags/" + TAG, type: "commit", sha: "invalid" }],
      [
        { ref: "refs/tags/" + TAG, type: "commit", sha: OLD_SHA },
        { ref: "refs/tags/" + TAG, type: "commit", sha: OLD_SHA },
      ],
    ]) {
      await expect(portWithRefs({ kind: "refs", page: 1, items }).tagCommit(TAG))
        .rejects.toThrow();
    }
    await expect(portWithRefs(new Error("github-unavailable")).tagCommit(TAG))
      .rejects.toThrow("github-unavailable");
  });
});

describe("native update CI selection", () => {
  it("finds the latest verified canonical push CI without a provider status filter", async () => {
    const valid = { headSha: OLD_SHA, headBranch: "main", event: "push",
      workflowPath: ".github/workflows/ci.yml", status: "completed", conclusion: "success" };
    const requests: unknown[] = [];
    const port = portWithRefs({ items: [{ ...valid, id: 40 }, { ...valid, id: 42 },
      { ...valid, id: 99, conclusion: "failure" }, { ...valid, id: 100, status: "in_progress" },
      { ...valid, id: 101, headSha: "a".repeat(40) }, { ...valid, id: 102, event: "pull_request" },
      { ...valid, id: 103, headBranch: "dev" }, { ...valid, id: 104, workflowPath: ".github/workflows/other.yml" }] }, requests);
    await expect(port.ciRun(OLD_SHA)).resolves.toBe(42);
    expect(requests).toEqual([{ workspaceId: "mcp-access-stack", owner: "iFael", repository: "mcp-access-stack",
      kind: "workflow_runs", workflow: "ci.yml", headSha: OLD_SHA, branch: "main", event: "push", page: 1, perPage: 100 }]);
    await expect(portWithRefs({ items: [{ ...valid, id: 42, conclusion: "failure" }] }).ciRun(OLD_SHA)).resolves.toBeNull();
    await expect(portWithRefs({ items: [] }).ciRun(OLD_SHA)).resolves.toBeNull();
  });
});

describe("native Edge recovery preflight", () => {
  const preflight = { name: "preflight", status: "completed", conclusion: "success" };
  const publish = { name: "publish", status: "completed", conclusion: "failure",
    failedSteps: ["ONE authenticated candidate preparation after verified deployment"] };

  it("accepts only the exact preparation failure on a complete job inventory", async () => {
    const requests: unknown[] = [];
    const port = portWithRefs({ kind: "run_jobs", page: 1, items: [preflight, publish] }, requests);
    await expect(port.canRecoverEdgeActivation!(42)).resolves.toBe(true);
    expect(requests).toEqual([{ workspaceId: "mcp-access-stack", owner: "iFael", repository: "mcp-access-stack",
      kind: "run_jobs", runId: 42, page: 1, perPage: 100 }]);
    for (const items of [[publish], [preflight, publish, publish],
      [preflight, { ...publish, failedSteps: ["deployment failed"] }],
      [preflight, { ...publish, failedSteps: [...publish.failedSteps, "other failure"] }]]) {
      await expect(portWithRefs({ kind: "run_jobs", page: 1, items }).canRecoverEdgeActivation!(42)).resolves.toBe(false);
    }
    await expect(portWithRefs({ kind: "run_jobs", page: 1, nextPage: 2, items: [preflight, publish] })
      .canRecoverEdgeActivation!(42)).resolves.toBe(false);
  });
});

describe("Oracle cutover broker terminal receipts", () => {
  it("follows the original handoff identity through unknown, passed and failed outcomes", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "mcp-cutover-status-"));
    const requestId = "00000000-0000-4000-8000-000000000321";
    const releaseId = "1.1.0-beta.151-connector.1";
    const resultPath = path.join(directory, "state", "linux-cutover-runs", requestId, "result.json");
    let installedRoot = directory;
    const agent = {
      getReleaseState: async () => ({ installationRoot: installedRoot, state: {} }),
      promoteRelease: async () => ({
        status: "handover_started", requestId, releaseId, resultPath, installationRoot: directory,
        brokerTaskName: "systemd-user:broker", projectRoot: directory,
      }),
    } as unknown as LocalAgent;
    const port = createLocalAgentReleasePort(() => agent, "mcp-access-stack", "linux");
    try {
      const started = await port.promote(releaseId);
      expect(started.status).toBe("handover_started");
      if (started.status !== "handover_started" || !started.cutoverReceipt || !port.cutoverStatus) {
        throw new Error("Oracle promotion did not retain its receipt identity.");
      }
      const receipt = started.cutoverReceipt;
      expect(receipt.requestId).toBe(requestId);
      await expect(port.cutoverStatus(receipt)).resolves.toBeNull();
      await mkdir(path.dirname(resultPath), { recursive: true });
      await writeFile(resultPath, JSON.stringify({ schemaVersion: 1, requestId, releaseId, status: "passed" }));
      await expect(port.cutoverStatus(receipt)).resolves.toBe("passed");
      await writeFile(resultPath, JSON.stringify({ schemaVersion: 1, requestId, releaseId, status: "failed" }));
      await expect(port.cutoverStatus(receipt)).resolves.toBe("failed");
      await writeFile(resultPath, JSON.stringify({ schemaVersion: 1, requestId, releaseId, status: "unknown" }));
      await expect(port.cutoverStatus(receipt)).rejects.toMatchObject({ code: "EXECUTION_OUTCOME_UNKNOWN" });
      await writeFile(resultPath, JSON.stringify({ schemaVersion: 1, requestId: "another", releaseId, status: "passed" }));
      await expect(port.cutoverStatus(receipt)).rejects.toMatchObject({ code: "EXECUTION_OUTCOME_UNKNOWN" });
      await writeFile(resultPath, "not-json");
      await expect(port.cutoverStatus(receipt)).rejects.toMatchObject({ code: "EXECUTION_OUTCOME_UNKNOWN" });
      await expect(port.cutoverStatus({ ...receipt, resultPath: path.join(directory, "another.json") }))
        .rejects.toMatchObject({ code: "EXECUTION_OUTCOME_UNKNOWN" });
      installedRoot = path.dirname(directory);
      await expect(port.cutoverStatus(receipt)).rejects.toMatchObject({ code: "EXECUTION_OUTCOME_UNKNOWN" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("verified cutover recovery", () => {
  it.each(["linux", "win32"] as const)("requires a terminal bound receipt and unchanged state on %s", async (platform) => {
    const directory = await mkdtemp(path.join(tmpdir(), "mcp-cutover-retry-"));
    const oldRoot = process.env.MCP_V3_STATE_ROOT;
    process.env.MCP_V3_STATE_ROOT = directory;
    const local = platform === "win32";
    const installationRoot = local ? path.join(directory, "App") : directory;
    const requestId = "00000000-0000-4000-8000-000000000322";
    const operationId = requestId.replaceAll("-", "");
    const releaseId = local ? "1.1.0-companion.4242" : "1.1.0-beta.151-connector.1";
    const activeBefore = local ? "1.1.0-companion.40000" : "1.1.0-beta.150-connector.1";
    const stateSha256 = "a".repeat(64);
    const manifestSha256 = "b".repeat(64);
    const runRoot = local ? path.join(directory, "updates") : path.join(directory, "state", "linux-cutover-runs", requestId);
    const resultPath = path.join(runRoot, local ? `result-${operationId}.json` : "result.json");
    const receipt = { requestId, releaseId, installationRoot, resultPath };
    const state = { active: { releaseId: activeBefore }, candidate: { releaseId, manifestSha256 } };
    const installed = { installationRoot, state, stateSha256 };
    const agent = { getReleaseState: async () => installed, promoteRelease: async () => ({ status: "handover_started", ...receipt }) } as unknown as LocalAgent;
    const port = createLocalAgentReleasePort(() => agent, local ? "local-companion" : "mcp-access-stack", platform);
    const result = { schemaVersion: 1, version: 1, requestId, operationId, releaseId, tag: `v${releaseId}`,
      status: "failed", recoveryVerified: true, beforeStateSha256: stateSha256, activeBefore,
      candidateManifestSha256: manifestSha256, completedAt: "2026-12-05T00:00:00Z" };
    try {
      await expect(port.promote(releaseId)).resolves.toMatchObject({ cutoverReceipt: receipt });
      await expect(port.cutoverStatus!(receipt)).resolves.toBeNull();
      await mkdir(runRoot, { recursive: true });
      await writeFile(resultPath, JSON.stringify(result));
      if (local) {
        const pending = path.join(directory, "update-request.v1.json");
        await writeFile(pending, JSON.stringify({ operationId }));
        await expect(port.cutoverStatus!(receipt)).resolves.toBeNull();
        await expect(port.canRetryCutover!(receipt, activeBefore)).resolves.toBe(false);
        await rm(pending);
      } else {
        await expect(port.canRetryCutover!(receipt, activeBefore)).resolves.toBe(false);
        await writeFile(path.join(runRoot, "request.json"), JSON.stringify({ schemaVersion: 1, requestId, releaseId,
          installationRoot, expectedStateSha256: stateSha256, candidateManifestSha256: manifestSha256 }));
      }
      await expect(port.cutoverStatus!(receipt)).resolves.toBe("failed");
      await expect(port.canRetryCutover!(receipt, activeBefore)).resolves.toBe(true);
      const diagnostic = local
        ? { failureStage: "local-cutover", failureCode: "LOCAL_CUTOVER_FAILED" }
        : { failureStage: "post-cutover-health", failureCode: "CUTOVER_POST_HEALTH_FAILED",
            contractRollback: { status: "rolled-back" } };
      await writeFile(resultPath, JSON.stringify({ ...result, ...diagnostic, error: "private diagnostic fixture" }));
      const summary = await port.cutoverFailureSummary!(receipt);
      expect(summary).toContain(`stage=${diagnostic.failureStage}`);
      expect(summary).toContain(`failureCode=${diagnostic.failureCode}`);
      expect(summary).toContain("recovery=verified");
      expect(summary).not.toContain("private diagnostic fixture");
      if (!local) expect(summary).toContain("contractRollback=rolled-back");
      await writeFile(resultPath, JSON.stringify({ ...result, failureStage: "private diagnostic fixture",
        failureCode: "PRIVATE_DIAGNOSTIC_FIXTURE", recoveryVerified: false, error: "private diagnostic fixture" }));
      expect(await port.cutoverFailureSummary!(receipt)).toBe("stage=unknown; failureCode=unknown; recovery=unverified");
      await writeFile(resultPath, JSON.stringify(result));
      installed.stateSha256 = "c".repeat(64);
      await expect(port.canRetryCutover!(receipt, activeBefore)).resolves.toBe(false);
      installed.stateSha256 = stateSha256;
      state.candidate.manifestSha256 = "d".repeat(64);
      await expect(port.canRetryCutover!(receipt, activeBefore)).resolves.toBe(false);
      state.candidate.manifestSha256 = manifestSha256;
      await writeFile(resultPath, JSON.stringify({ ...result, recoveryVerified: false }));
      await expect(port.canRetryCutover!(receipt, activeBefore)).resolves.toBe(false);
      await writeFile(resultPath, JSON.stringify({ ...result, status: local ? "succeeded" : "passed" }));
      await expect(port.cutoverStatus!(receipt)).resolves.toBe("passed");
      await expect(port.canRetryCutover!(receipt, activeBefore)).resolves.toBe(false);
    } finally {
      if (oldRoot === undefined) delete process.env.MCP_V3_STATE_ROOT;
      else process.env.MCP_V3_STATE_ROOT = oldRoot;
      await rm(directory, { recursive: true, force: true });
    }
  });
});
