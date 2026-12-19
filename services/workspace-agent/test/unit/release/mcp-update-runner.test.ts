import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { AppError } from "@vs-code-gpt/shared";
import { CompanionUpdateRunner, type CompanionUpdateRequest } from "../../../src/mcp-update/companion-update-runner.js";
import type { ReleaseInstallPort } from "../../../src/mcp-update/release-install.js";
import {
  McpUpdateRunner,
  nextConnectorRelease,
  type McpUpdatePort,
  type McpUpdateRecord,
  type McpUpdateWorkflowCall,
} from "../../../src/mcp-update/mcp-update-runner.js";

const MAIN = "a".repeat(40);
const PLAN = "plan_00000000-0000-4000-8000-000000000001";
const OLD = "9".repeat(64);
const NEW = "1".repeat(64);

let directory: string;
/** The runner the companion answers, as the Edge would relay it. */
let answering: McpUpdateRunner | undefined;
const closeWorlds: Array<() => Promise<void>> = [];
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** An execution node, GitHub, Edge and Windows companion that behave, with knobs to make them not. */
function world(overrides: Partial<McpUpdatePort> = {}) {
  const calls: string[] = [];
  const dispatched: McpUpdateWorkflowCall[] = [];
  const progress: Array<{ title: string; steps: Array<{ text: string; state: string; detail?: string; link?: string }>; activity?: Parameters<NonNullable<McpUpdatePort["progress"]>>[3] }> = [];
  const finished: McpUpdateRecord[] = [];
  const state = { active: "1.1.0-beta.102-connector.1" as string | null, candidate: null as string | null };
  const edge = { active: OLD, candidate: null as string | null, toolCount: 119, instance: "before" };
  const windows = { active: "1.1.0-companion.40000" as string | null, candidate: null as string | null };
  const requests: CompanionUpdateRequest[] = [];
  const owners: Array<string | undefined> = [];
  const windowsPort: ReleaseInstallPort = {
    releaseState: async () => ({ ...windows }),
    prepare: async (tag) => {
      calls.push(`windows prepare ${tag}`);
      windows.candidate = tag.slice(1);
      return { status: "started", taskId: "task_w" };
    },
    task: async () => "succeeded",
    promote: async (releaseId) => {
      calls.push(`windows promote ${releaseId}`);
      windows.active = releaseId;
      windows.candidate = null;
      return { status: "handover_started" };
    },
  };
  const companion = new CompanionUpdateRunner({
    stateDirectory: path.join(directory, "companion"), port: () => windowsPort,
    report: (status) => answering?.observeCompanionUpdate(status), sleep: tick, pollMs: 1,
  });
  let closed = false;
  let lastRequest = Promise.resolve();
  closeWorlds.push(async () => {
    closed = true;
    await lastRequest;
    for (const updateId of new Set(requests.map(request => request.updateId))) await companion.settled(updateId);
  });
  let runId = 100;
  const runs = new Map<string, number>();
  const port: McpUpdatePort = {
    mainHead: async () => MAIN,
    tagCommit: async () => null,
    checks: async () => "passed",
    rolloutTarget: async () => ({ origin: "https://edge.example", previousRevision: OLD, targetRevision: NEW, targetToolCount: 120 }),
    health: async () => ({ activeContractRevision: edge.active, candidateContractRevision: edge.candidate,
      toolCount: edge.toolCount, connectorInstanceId: edge.instance, expectedContractRevision: NEW,
      runtimeContractRevision: edge.active, ready: true }),
    releaseState: async () => ({ ...state }),
    dispatch: async (call) => {
      calls.push(`dispatch ${call.workflow}`);
      dispatched.push(call);
      runs.set(call.workflow + ":" + call.operationId, ++runId);
      if (call.workflow === "edge-catalog-activate.yml") edge.candidate = NEW;
      return { status: "submitted" };
    },
    reconcile: async (call) => {
      const id = runs.get(call.workflow + ":" + call.operationId);
      return id === undefined ? { status: "outcome_unknown" }
        : { status: "observed", runId: id, state: "completed", conclusion: "success" };
    },
    prepare: async (tag, _confirmationId, ownerScope) => {
      calls.push(`prepare ${tag}`);
      owners.push(ownerScope);
      state.candidate = tag.slice(1);
      return { status: "started", taskId: "task_1" };
    },
    task: async (_taskId, ownerScope) => {
      owners.push(ownerScope);
      return "succeeded";
    },
    promote: async (releaseId) => {
      calls.push(`promote ${releaseId}`);
      state.active = releaseId;
      state.candidate = null;
      edge.active = NEW;
      edge.candidate = null;
      edge.toolCount = 120;
      edge.instance = "after";
      return { status: "handover_started" };
    },
    ciRun: async () => 4242,
    companionReleased: async () => false,
    requestCompanionUpdate: (request) => {
      if (closed) return;
      requests.push(request);
      lastRequest = companion.handle(request);
    },
    progress: (_planId, title, steps, activity) => progress.push({ title, steps, activity }),
    finished: (record) => finished.push(record),
    ...overrides,
  };
  return { port, calls, dispatched, progress, finished, state, edge, windows, windowsPort, requests, owners };
}

describe("the autonomous MCP update on the execution node", () => {
  let ids = 0;
  const runner = (port: McpUpdatePort, sleep = tick, companionAnswerMs = 60_000) => {
    answering = new McpUpdateRunner({
      stateDirectory: path.join(directory, "node"), workspaceId: "mcp-access-stack", port,
      newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
      sleep, pollMs: 1, stepTimeoutMs: 60_000, companionAnswerMs,
    });
    return answering;
  };

  beforeEach(async () => { directory = await mkdtemp(path.join(os.tmpdir(), "mcp-update-")); });
  afterEach(async () => {
    // Drain the companion's serialized receive queue before removing its ledger.
    await Promise.all(closeWorlds.splice(0).map((close) => close()));
    answering = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  it("publishes MAIN step by step, moves the plan card and wakes the agent once at the end", async () => {
    const env = world();
    const updates = runner(env.port);
    const started = await updates.start({ mainSha: MAIN, planId: PLAN, ownerScope: "user:rafael" });
    const done = await updates.settled(started.updateId);

    expect(done.status).toBe("succeeded");
    // Every workflow is dispatched as the user who started the update, as if they had called it.
    expect(env.dispatched.every((call) => call.ownerScope === "user:rafael")).toBe(true);
    // So is the prepare task: the agent can read the task it is woken about.
    expect(env.owners.length).toBeGreaterThan(0);
    expect(env.owners.every((owner) => owner === "user:rafael")).toBe(true);
    expect(env.calls).toEqual([
      "dispatch edge-cas-candidate-stage.yml",
      "dispatch edge-catalog-activate.yml",
      "dispatch release-tag-bootstrap.yml",
      "dispatch release.yml",
      "prepare v1.1.0-beta.103-connector.1",
      "promote 1.1.0-beta.103-connector.1",
      "dispatch companion-only-distribution.yml",
      "windows prepare v1.1.0-companion.4242",
      "windows promote 1.1.0-companion.4242",
    ]);
    // The activation names the stage's run; the release names the bootstrap's operation.
    expect(env.dispatched[1]).toMatchObject({ stageRunId: done.data.stage!.runId });
    expect(env.dispatched[3]).toMatchObject({ tag: "v1.1.0-beta.103-connector.1", bootstrapOperationId: done.data.bootstrap!.operationId });
    expect(env.dispatched[4]).toMatchObject({ ciRunId: 4242 });
    expect(done).toMatchObject({ data: { companionTag: "v1.1.0-companion.4242" } });
    expect(env.windows).toEqual({ active: "1.1.0-companion.4242", candidate: null });
    expect(new Set(env.dispatched.map((call) => call.operationId)).size).toBe(5);
    expect(env.dispatched.every((call) => call.expectedMainSha === MAIN)).toBe(true);
    expect(env.progress.at(-1)).toMatchObject({ title: "MCP atualizado" });
    expect(env.progress.at(-1)!.steps.every((step) => step.state === "done")).toBe(true);
    expect(env.finished.map((record) => record.status)).toEqual(["succeeded"]);
    expect(env.finished[0]?.updatedAt).toBe(done.updatedAt);
    expect(done.updatedAt > started.updatedAt).toBe(true);
  });

  it("says on the card what the step waits for and links each workflow to its run", async () => {
    const env = world();
    const seen = new Map<string, number>();
    const reconcile = env.port.reconcile;
    // Each run is queued once, then in progress once, before it completes.
    env.port.reconcile = async (call) => {
      const observed = await reconcile(call);
      const count = (seen.get(call.operationId) ?? 0) + 1;
      seen.set(call.operationId, count);
      if (observed.status !== "observed" || count > 4) return observed;
      return { ...observed, state: count === 1 ? "queued" : "in_progress", conclusion: null };
    };
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN, planId: PLAN })).updateId);
    expect(done.status).toBe("succeeded");
    const stage = env.progress.map((entry) => entry.steps[1]!).filter((step) => step.state === "doing");
    expect(stage.map((step) => step.detail)).toEqual(expect.arrayContaining(["Na fila do GitHub", "Rodando no GitHub"]));
    const active = env.progress.filter(entry => entry.steps[1]?.detail === "Rodando no GitHub");
    expect(active.length).toBeGreaterThanOrEqual(3);
    expect(active.every(entry => entry.activity?.status === "running")).toBe(true);
    expect(env.progress.at(-1)?.activity?.status).toBe("idle");
    expect(stage.at(-1)!.link).toBe(`https://github.com/iFael/mcp-access-stack/actions/runs/${done.data.stage!.runId}`);
    const last = env.progress.at(-1)!.steps;
    expect(last[4]!.link).toBe(`https://github.com/iFael/mcp-access-stack/actions/runs/${done.data.release!.runId}`);
    expect(last[2]!.detail).toContain("Atualize as ferramentas no ChatGPT");
    expect(last.filter((_, index) => index !== 2).every((step) => step.detail === undefined)).toBe(true);
    expect(env.progress.some((entry) => entry.steps[9]!.detail === "Instalando no Windows; costuma levar uns 16 min" ||
      entry.steps[9]!.detail === "Esperando o companion do Windows responder")).toBe(true);
  });

  it("skips the Edge catalog when MAIN does not change the contract", async () => {
    const env = world();
    env.edge.active = NEW;
    env.port.rolloutTarget = async () => ({ origin: "https://edge.example", previousRevision: OLD, targetRevision: NEW, targetToolCount: 120 });
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN, planId: PLAN })).updateId);
    expect(done.status).toBe("succeeded");
    expect(env.calls[0]).toBe("dispatch release-tag-bootstrap.yml");
    expect(env.progress.at(-1)!.steps.slice(1, 3).map((step) => step.state)).toEqual(["skipped", "skipped"]);
    expect(env.progress.at(-1)!.steps[2]!.detail).toBeUndefined();
  });

  it("publishes an Oracle-only release with pinned CI, without any Windows operations", async () => {
    const seen: string[] = [];
    const env = world({ tagCommit: async (tag) => {
      seen.push(tag);
      return tag === "v1.1.0-oracle.9" ? "b".repeat(40) : null;
    } });
    env.state.active = "1.1.0-oracle.8";
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN, planId: PLAN })).updateId);
    expect(done).toMatchObject({ status: "succeeded", step: "oracle_verify",
      data: { tag: "v1.1.0-oracle.10", oracleCiRunId: 4242 },
      skipped: ["companion_release", "windows_prepare", "windows_promote"] });
    expect(seen).toEqual(["v1.1.0-oracle.8", "v1.1.0-oracle.9", "v1.1.0-oracle.10"]);
    expect(env.calls).toEqual([
      "dispatch edge-cas-candidate-stage.yml", "dispatch edge-catalog-activate.yml",
      "dispatch release-tag-bootstrap.yml", "dispatch oracle-linux-only-distribution.yml",
      "prepare v1.1.0-oracle.10", "promote 1.1.0-oracle.10",
    ]);
    expect(env.dispatched[3]).toMatchObject({ tag: "v1.1.0-oracle.10", ciRunId: 4242,
      expectedMainSha: MAIN, bootstrapOperationId: done.data.bootstrap!.operationId });
    expect(env.requests).toHaveLength(0);
    expect(env.progress.at(-1)!.steps.slice(-3).every(step => step.state === "skipped")).toBe(true);
  });

  it("preserves the prerelease prefix of a valid Oracle-only tag", async () => {
    const env = world();
    env.state.active = "1.1.0-beta.7-oracle.8";
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(done).toMatchObject({ status: "succeeded", data: { tag: "v1.1.0-beta.7-oracle.9" } });
    expect(env.dispatched.find(call => call.workflow === "oracle-linux-only-distribution.yml"))
      .toMatchObject({ tag: "v1.1.0-beta.7-oracle.9", ciRunId: 4242 });
    expect(env.requests).toHaveLength(0);
  });

  it("rejects Oracle tags outside the shared release contract before any effect", async () => {
    for (const active of ["1.1.0-oracle.0", "1.1.0-companion.1-oracle.8", "1.1.0-oracle.1-oracle.8",
      `1.1.0-${"a".repeat(64)}-oracle.8`]) {
      const env = world();
      env.state.active = active;
      const updates = runner(env.port);
      const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
      expect(done).toMatchObject({ status: "failed", step: "precheck", error: { code: "UNEXPECTED_ACTIVE_RELEASE" } });
      expect(env.dispatched).toHaveLength(0);
    }
  });

  it("fails closed before dispatch if Oracle's source CI is missing or MAIN is already active", async () => {
    for (const overrides of [{ ciRun: async () => null }, { tagCommit: async () => MAIN }]) {
      const env = world(overrides);
      env.state.active = "1.1.0-oracle.8";
      const updates = runner(env.port);
      const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
      expect(done.status).toBe("failed");
      expect(done.step).toBe("precheck");
      expect(env.dispatched).toHaveLength(0);
    }
  });

  it("executes a code-only Edge rollout without a candidate or reload prompt", async () => {
    const env = world({ rolloutTarget: async () => ({ origin: "https://edge.example", mode: "code-only",
      previousRevision: NEW, targetRevision: NEW, targetToolCount: 120 }) });
    env.state.active = "1.1.0-oracle.8";
    env.edge.active = NEW;
    env.edge.toolCount = 120;
    const dispatch = env.port.dispatch;
    env.port.dispatch = async call => {
      const result = await dispatch(call);
      if (call.workflow === "edge-catalog-activate.yml") env.edge.candidate = null;
      return result;
    };
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN, planId: PLAN })).updateId);
    expect(done.status).toBe("succeeded");
    expect(env.dispatched.slice(0, 2).map(call => call.workflow)).toEqual(["edge-cas-candidate-stage.yml", "edge-catalog-activate.yml"]);
    expect(env.progress.at(-1)!.steps[2]!.detail).toBeUndefined();
    expect(env.requests).toHaveLength(0);
  });

  it("keeps Oracle topology and pinned CI when resuming a failed prepare", async () => {
    const env = world();
    env.state.active = "1.1.0-oracle.8";
    const prepare = env.port.prepare;
    let attempts = 0;
    env.port.prepare = async (...args) => ++attempts === 1
      ? { status: "started", taskId: "failed" } : prepare(...args);
    env.port.task = async taskId => taskId === "failed" ? "failed" : "succeeded";
    const updates = runner(env.port);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(failed).toMatchObject({ status: "failed", step: "oracle_prepare",
      data: { activeBefore: "1.1.0-oracle.8", oracleCiRunId: 4242 } });
    env.port.ciRun = async () => { throw new Error("CI must not be reselected"); };
    const restarted = runner(env.port);
    await restarted.resume(failed.updateId);
    const done = await restarted.settled(failed.updateId);
    expect(done.status).toBe("succeeded");
    expect(done.data.release).toEqual(failed.data.release);
    expect(env.dispatched.filter(call => call.workflow === "oracle-linux-only-distribution.yml")).toHaveLength(1);
    expect(env.requests).toHaveLength(0);
  });

  it("never invokes candidate recovery for a failed code-only Edge activation", async () => {
    const env = world({ rolloutTarget: async () => ({ origin: "https://edge.example", mode: "code-only",
      previousRevision: NEW, targetRevision: NEW, targetToolCount: 120 }),
      canRecoverEdgeActivation: async () => { throw new Error("must not attempt candidate recovery"); } });
    env.state.active = "1.1.0-oracle.8";
    env.edge.active = NEW;
    env.edge.toolCount = 120;
    const reconcile = env.port.reconcile;
    env.port.reconcile = async call => call.workflow === "edge-catalog-activate.yml"
      ? { status: "observed", runId: 8, state: "completed", conclusion: "failure" } : reconcile(call);
    const updates = runner(env.port);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(failed).toMatchObject({ status: "failed", step: "edge_activate",
      error: { code: "EDGE_ACTIVATION_RECONCILIATION_REQUIRED" } });
    await updates.resume(failed.updateId);
    const again = await updates.settled(failed.updateId);
    expect(again.error?.code).toBe("EDGE_ACTIVATION_RECONCILIATION_REQUIRED");
    expect(env.dispatched.map(call => call.workflow)).toEqual(["edge-cas-candidate-stage.yml", "edge-catalog-activate.yml"]);
    expect(again.data.activate).toEqual(failed.data.activate);
  });

  it("skips an occupied connector tag without rewriting the existing GitHub ref", async () => {
    const seen: string[] = [];
    const env = world({ tagCommit: async (tag) => {
      seen.push(tag);
      return tag === "v1.1.0-beta.103-connector.1" ? "b".repeat(40) : null;
    } });
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(done).toMatchObject({ status: "succeeded", data: { tag: "v1.1.0-beta.104-connector.1" } });
    expect(seen).toEqual(["v1.1.0-beta.103-connector.1", "v1.1.0-beta.104-connector.1"]);
    expect(env.dispatched.find((call) => call.workflow === "release-tag-bootstrap.yml"))
      .toMatchObject({ tag: "v1.1.0-beta.104-connector.1" });
  });

  it("refuses a tag already published for the same main and fails closed on unknown lookup", async () => {
    for (const tagCommit of [async () => MAIN, async () => { throw new Error("github-read-unavailable"); }]) {
      const env = world({ tagCommit });
      const updates = runner(env.port);
      const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
      expect(done.status).toBe("failed");
      expect(done.step).toBe("precheck");
      expect(env.dispatched).toHaveLength(0);
    }
  });

  it("does not redispatch a failed Edge stage without reconciling the uploaded version", async () => {
    const env = world();
    const previous = env.port.reconcile;
    env.port.reconcile = async (call) => call.workflow === "edge-cas-candidate-stage.yml"
      ? { status: "observed", runId: 55, state: "completed", conclusion: "failure" }
      : previous(call);
    const updates = runner(env.port);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(failed).toMatchObject({ status: "failed", step: "edge_stage", error: { code: "WORKFLOW_FAILED" } });
    await expect(updates.resume(failed.updateId)).rejects.toMatchObject({
      code: "EDGE_STAGE_RECONCILIATION_REQUIRED",
    });
    expect(env.dispatched.filter((call) => call.workflow === "edge-cas-candidate-stage.yml")).toHaveLength(1);
    expect(await updates.read(failed.updateId)).toMatchObject({ status: "failed", step: "edge_stage" });
  });

  it("stops before any effect when the state is not the expected one", async () => {
    const cases: Array<[Partial<McpUpdatePort>, string]> = [
      [{ mainHead: async () => "b".repeat(40) }, "MAIN_MOVED"],
      [{ checks: async () => "failed" }, "CI_FAILED"],
      [{ releaseState: async () => ({ active: "1.1.0-unknown.8", candidate: null }) }, "UNEXPECTED_ACTIVE_RELEASE"],
      [{ releaseState: async () => ({ active: "1.1.0-beta.102-connector.1", candidate: "1.1.0-beta.103-connector.1" }) }, "CANDIDATE_PENDING"],
      [{ health: async () => ({ activeContractRevision: "2".repeat(64), candidateContractRevision: null, toolCount: 119, connectorInstanceId: "x" }) },
        "EDGE_CONTRACT_MISMATCH"],
    ];
    for (const [override, code] of cases) {
      const env = world(override);
      const updates = runner(env.port);
      const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
      expect(done).toMatchObject({ status: "failed", step: "precheck", error: { code } });
      expect(env.calls).toEqual([]);
      expect(env.finished).toHaveLength(1);
    }
  });

  it("stops on a failed workflow and never dispatches it again", async () => {
    const env = world();
    env.port.reconcile = async (call) => call.workflow === "release.yml"
      ? { status: "observed", runId: 7, state: "completed", conclusion: "failure" }
      : { status: "observed", runId: 5, state: "completed", conclusion: "success" };
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN, planId: PLAN })).updateId);
    expect(done).toMatchObject({ status: "failed", step: "connector_release", error: { code: "WORKFLOW_FAILED" } });
    expect(env.calls.filter((call) => call === "dispatch release.yml")).toHaveLength(1);
    expect(env.progress.at(-1)!.title).toBe("Atualização do MCP parou");
    expect(env.progress.at(-1)!.steps[4]!.state).toBe("failed");
  });

  it("preserves a failed immutable public release and requires a corrected MAIN", async () => {
    const env = world();
    const reconcile = env.port.reconcile;
    env.port.reconcile = async (call) => call.workflow === "release.yml"
      ? { status: "observed", runId: 7, state: "completed", conclusion: "failure" }
      : reconcile(call);
    const updates = runner(env.port);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN, planId: PLAN })).updateId);
    expect(failed).toMatchObject({ status: "failed", step: "connector_release", error: { code: "WORKFLOW_FAILED" } });
    await expect(updates.resume("upd_00000000-0000-4000-8000-000000000999")).rejects.toThrow();
    await expect(updates.resume(failed.updateId)).rejects.toMatchObject({ code: "PUBLIC_RELEASE_REQUIRES_NEW_MAIN" });
    expect(await updates.read(failed.updateId)).toEqual(failed);
    expect(env.calls.filter((call) => call === "dispatch release.yml")).toHaveLength(1);
    expect(env.calls.filter((call) => call === "dispatch release-tag-bootstrap.yml")).toHaveLength(1);
  });

  it("adopts a verified recovery of the original Edge activation without a second stage or deployment", async () => {
    const env = world();
    let recovered = false;
    const reconcile = env.port.reconcile;
    env.port.reconcile = async (call) => {
      if (call.workflow === "edge-catalog-activate.yml") {
        if (!recovered) env.edge.candidate = null;
        return { status: "observed", runId: 8, state: "completed", conclusion: "failure" };
      }
      if (String(call.workflow) === "edge-catalog-recover-prepare.yml") {
        expect(call.operationId).toBe(env.dispatched.find(c => c.workflow === "edge-catalog-activate.yml")!.operationId);
        expect(call.expectedMainSha).toBe(MAIN);
        expect(call.ownerScope).toBe("owner:test");
        return recovered ? { status: "observed", runId: 9, state: "completed", conclusion: "success" }
          : { status: "outcome_unknown" };
      }
      return reconcile(call);
    };
    const updates = runner(env.port);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN, planId: PLAN, ownerScope: "owner:test" })).updateId);
    expect(failed).toMatchObject({ status: "failed", step: "edge_activate" });
    recovered = true;
    env.edge.candidate = NEW;
    await updates.resume(failed.updateId, "owner:test");
    const done = await updates.settled(failed.updateId);
    expect(done.status).toBe("succeeded");
    expect(done.data.stage).toEqual(failed.data.stage);
    expect(done.data.activate?.operationId).toBe(failed.data.activate?.operationId);
    expect(env.calls.filter((call) => call === "dispatch edge-cas-candidate-stage.yml")).toHaveLength(1);
    expect(env.calls.filter((call) => call === "dispatch edge-catalog-activate.yml")).toHaveLength(1);
    expect(env.calls.filter((call) => call === "dispatch edge-catalog-recover-prepare.yml")).toHaveLength(0);
  });

  it("runs only the no-deployment recovery after a proven preparation failure", async () => {
    const env = world({ canRecoverEdgeActivation: async runId => runId === 8 });
    const reconcile = env.port.reconcile;
    const dispatch = env.port.dispatch;
    env.port.reconcile = async call => call.workflow === "edge-catalog-activate.yml"
      ? { status: "observed", runId: 8, state: "completed", conclusion: "failure" }
      : reconcile(call);
    env.port.dispatch = async call => {
      const result = await dispatch(call);
      if (call.workflow === "edge-catalog-activate.yml") env.edge.candidate = null;
      if (call.workflow === "edge-catalog-recover-prepare.yml") env.edge.candidate = NEW;
      return result;
    };
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(done.status).toBe("succeeded");
    expect(done.data.edgeRecovery?.operationId).toBe(done.data.activate?.operationId);
    expect(done.data.edgeRecovery?.runId).not.toBe(done.data.activate?.runId);
    expect(env.dispatched.filter(call => call.workflow === "edge-cas-candidate-stage.yml")).toHaveLength(1);
    expect(env.dispatched.filter(call => call.workflow === "edge-catalog-activate.yml")).toHaveLength(1);
    expect(env.dispatched.filter(call => call.workflow === "edge-catalog-recover-prepare.yml")).toHaveLength(1);
  });

  it("does not restage or redeploy after an activation failure with no verified recovery", async () => {
    const env = world();
    const reconcile = env.port.reconcile;
    env.port.reconcile = async (call) => call.workflow === "edge-catalog-activate.yml"
      ? { status: "observed", runId: 8, state: "completed", conclusion: "failure" }
      : String(call.workflow) === "edge-catalog-recover-prepare.yml"
        ? { status: "outcome_unknown" } : reconcile(call);
    const updates = runner(env.port);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(failed).toMatchObject({ status: "failed", step: "edge_activate" });
    // Matching health alone is not evidence that this activation was recovered.
    env.edge.candidate = NEW;
    await updates.resume(failed.updateId);
    const after = await updates.settled(failed.updateId);
    expect(after).toMatchObject({ status: "failed", step: "edge_activate" });
    expect(after.data.stage).toEqual(failed.data.stage);
    expect(after.data.activate?.operationId).toBe(failed.data.activate?.operationId);
    expect(env.calls.filter((call) => call === "dispatch edge-cas-candidate-stage.yml")).toHaveLength(1);
    expect(env.calls.filter((call) => call === "dispatch edge-catalog-activate.yml")).toHaveLength(1);
    expect(env.calls).not.toContain("dispatch release-tag-bootstrap.yml");
  });

  it("retries a completed failed Oracle prepare on explicit resume, keeping the same update and successful workflows", async () => {
    const env = world();
    let attempts = 0;
    env.port.prepare = async (tag) => {
      attempts += 1;
      env.calls.push(`prepare ${tag}`);
      if (attempts === 1) return { status: "started", taskId: "failed_oracle_prepare" };
      env.state.candidate = tag.slice(1);
      return { status: "started", taskId: "successful_oracle_prepare" };
    };
    env.port.task = async (taskId) => taskId === "failed_oracle_prepare" ? "failed" : "succeeded";
    const updates = runner(env.port);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN, planId: PLAN })).updateId);
    expect(failed).toMatchObject({
      status: "failed", step: "oracle_prepare", error: { code: "PREPARE_FAILED" },
      data: { prepareTaskId: "failed_oracle_prepare", prepareRequested: true },
    });
    expect(attempts).toBe(1);

    const resumed = await updates.resume(failed.updateId);
    expect(resumed).toMatchObject({
      updateId: failed.updateId, status: "running", step: "oracle_prepare",
      data: { failedPrepareTaskIds: ["failed_oracle_prepare"] },
    });
    expect(resumed.updatedAt > failed.updatedAt).toBe(true);
    expect(resumed.data.prepareTaskId).toBeUndefined();
    expect(resumed.data.prepareRequested).toBeUndefined();
    const done = await updates.settled(failed.updateId);
    expect(done).toMatchObject({
      updateId: failed.updateId, status: "succeeded",
      data: { failedPrepareTaskIds: ["failed_oracle_prepare"], prepareTaskId: "successful_oracle_prepare" },
    });
    expect(done.updatedAt > resumed.updatedAt).toBe(true);
    expect(env.finished.map((record) => record.updatedAt)).toEqual([failed.updatedAt, done.updatedAt]);
    expect(attempts).toBe(2);
    expect(env.calls.filter((call) => call.startsWith("dispatch "))).toHaveLength(5);
    expect(env.calls.filter((call) => call === "dispatch release.yml")).toHaveLength(1);
    expect(env.calls.filter((call) => call.startsWith("promote "))).toHaveLength(1);
  });

  it("fails closed when the prior Oracle task is no longer in failed state", async () => {
    const env = world();
    env.port.prepare = async () => ({ status: "started", taskId: "old_oracle_task" });
    let observed: "failed" | "running" | "succeeded" = "failed";
    env.port.task = async () => observed;
    const updates = runner(env.port);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(failed.error?.code).toBe("PREPARE_FAILED");
    observed = "running";
    await expect(updates.resume(failed.updateId)).rejects.toMatchObject({ code: "PREPARE_RECONCILIATION_REQUIRED" });
    observed = "succeeded";
    await expect(updates.resume(failed.updateId)).rejects.toMatchObject({ code: "PREPARE_RECONCILIATION_REQUIRED" });
    expect(await updates.read(failed.updateId)).toMatchObject({
      status: "failed", data: { prepareTaskId: "old_oracle_task" },
    });
    expect(env.calls.filter((call) => call.startsWith("promote "))).toHaveLength(0);
  });

  it("does not retry a failed task if the candidate or active Oracle release changed", async () => {
    const env = world();
    env.port.prepare = async () => ({ status: "started", taskId: "failed_oracle_task" });
    env.port.task = async () => "failed";
    const updates = runner(env.port);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(failed.error?.code).toBe("PREPARE_FAILED");
    env.state.candidate = "unexpected-candidate";
    await expect(updates.resume(failed.updateId)).rejects.toMatchObject({ code: "PREPARE_RECONCILIATION_REQUIRED" });
    env.state.candidate = null;
    env.state.active = "1.1.0-beta.999-connector.1";
    await expect(updates.resume(failed.updateId)).rejects.toMatchObject({ code: "PREPARE_RECONCILIATION_REQUIRED" });
    expect(await updates.read(failed.updateId)).toMatchObject({
      status: "failed", data: { prepareTaskId: "failed_oracle_task" },
    });
  });

  it("does not retry a prepare whose original outcome is unknown", async () => {
    const env = world();
    let attempts = 0;
    env.port.prepare = async () => {
      attempts += 1;
      throw new Error("lost prepare response");
    };
    const updates = runner(env.port);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(failed).toMatchObject({ status: "failed", step: "oracle_prepare", data: { prepareRequested: true } });
    expect(failed.data.prepareTaskId).toBeUndefined();
    expect(await updates.resume(failed.updateId)).toMatchObject({ status: "running" });
    const retried = await updates.settled(failed.updateId);
    expect(retried).toMatchObject({ status: "failed", error: { code: "PREPARE_OUTCOME_UNKNOWN" } });
    expect(attempts).toBe(1);
  });

  it("goes on with a companion release published before the update", async () => {
    const before = world({ companionReleased: async () => true });
    const updates = runner(before.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN, planId: PLAN })).updateId);
    expect({ status: done.status, step: done.step, errorCode: done.error?.code ?? null })
      .toEqual({ status: "succeeded", step: "windows_promote", errorCode: null });
    expect(before.calls).not.toContain("dispatch companion-only-distribution.yml");
    expect(before.calls).toContain("windows promote 1.1.0-companion.4242");
  });

  it("goes on when its own companion run refuses to republish an existing release", async () => {
    let published = false;
    const refused = world({ companionReleased: async () => published });
    const reconcile = refused.port.reconcile;
    refused.port.reconcile = async (call) => {
      if (call.workflow !== "companion-only-distribution.yml") return reconcile(call);
      published = true;
      return { status: "observed", runId: 9, state: "completed", conclusion: "failure" };
    };
    const updates = runner(refused.port);
    const after = await updates.settled((await updates.start({ mainSha: MAIN, planId: PLAN })).updateId);
    expect({ status: after.status, step: after.step, errorCode: after.error?.code ?? null })
      .toEqual({ status: "succeeded", step: "windows_promote", errorCode: null });
    expect(after.data.companion?.runId).toBe(9);
    expect(refused.calls.filter(call => call === "dispatch companion-only-distribution.yml")).toHaveLength(1);
    expect(refused.windows.active).toBe("1.1.0-companion.4242");
  });

  it("recovers a companion dispatch blocked before receipt reservation, with the original identity", async () => {
    const env = world();
    const dispatch = env.port.dispatch;
    let blocked: McpUpdateWorkflowCall | undefined;
    env.port.dispatch = async (call) => {
      if (call.workflow === "companion-only-distribution.yml" && blocked === undefined) {
        blocked = call;
        throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED", "Receipt lease unavailable",
          { details: { reason: "receipt_lease_unavailable", retryable: true } });
      }
      return dispatch(call);
    };
    const updates = runner(env.port);
    const started = await updates.start({ mainSha: MAIN, planId: PLAN, ownerScope: "owner:test" });
    const done = await updates.settled(started.updateId);
    expect(done.status).toBe("succeeded");
    expect(env.dispatched.filter(call => call.workflow === "companion-only-distribution.yml")).toEqual([blocked]);
    expect(done.data.companion?.operationId).toBe(blocked?.operationId);
    expect(env.dispatched).toHaveLength(5);
  });

  it("reconciles a response lost after dispatch without submitting a second POST", async () => {
    const env = world();
    const dispatch = env.port.dispatch;
    env.port.dispatch = async (call) => {
      const result = await dispatch(call);
      if (call.workflow === "companion-only-distribution.yml") {
        throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED", "Receipt lease unavailable after submission",
          { details: { reason: "receipt_lease_unavailable", retryable: true } });
      }
      return result;
    };
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(done.status).toBe("succeeded");
    expect(env.dispatched.filter(call => call.workflow === "companion-only-distribution.yml")).toHaveLength(1);
  });

  it("bounds lease recovery and resumes the same saved workflow after contention clears", async () => {
    const env = world();
    const dispatch = env.port.dispatch;
    let blocked = true;
    const attempts: McpUpdateWorkflowCall[] = [];
    env.port.dispatch = async (call) => {
      if (call.workflow === "companion-only-distribution.yml") {
        attempts.push(call);
        if (blocked) throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED", "Receipt lease unavailable",
          { details: { reason: "receipt_lease_unavailable", retryable: true } });
      }
      return dispatch(call);
    };
    const updates = runner(env.port);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(failed).toMatchObject({ status: "failed", step: "companion_release",
      error: { code: "SOURCE_CONTROL_RECONCILIATION_REQUIRED" } });
    expect(attempts).toHaveLength(7);
    expect(new Set(attempts.map(call => call.operationId))).toEqual(new Set([failed.data.companion?.operationId]));
    blocked = false;
    await updates.resume(failed.updateId);
    const done = await updates.settled(failed.updateId);
    expect(done.status).toBe("succeeded");
    expect(attempts).toHaveLength(8);
    expect(env.dispatched).toHaveLength(5);
    expect(done.data.companion?.operationId).toBe(failed.data.companion?.operationId);
  });

  it("does not automatically retry a receipt migration conflict", async () => {
    const env = world();
    let calls = 0;
    env.port.dispatch = async () => {
      calls++;
      throw new AppError("SOURCE_CONTROL_RECONCILIATION_REQUIRED", "Receipt conflict",
        { details: { reason: "receipt_store_conflict", retryable: false } });
    };
    const updates = runner(env.port);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(failed.status).toBe("failed");
    expect(calls).toBe(1);
  });

  it("waits for the user's confirmation and goes on with it, without a second unconfirmed prepare", async () => {
    const env = world();
    const prepare = env.port.prepare;
    let asked = 0;
    env.port.prepare = async (tag, confirmationId) => {
      if (confirmationId === undefined) {
        asked += 1;
        return { status: "confirmation_required", confirmationId: "cnf_1", reasons: ["new major"], expiresAt: "2026-10-29T04:00:00.000Z" };
      }
      expect(confirmationId).toBe("cnf_1");
      return prepare(tag);
    };
    const updates = runner(env.port);
    const waiting = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(waiting).toMatchObject({ status: "needs_confirmation", step: "oracle_prepare", confirmation: { confirmationId: "cnf_1", reasons: ["new major"] } });
    expect(env.finished.map((record) => record.status)).toEqual(["needs_confirmation"]);
    await expect(updates.confirm(waiting.updateId, "cnf_other")).rejects.toThrow("does not wait");

    await updates.confirm(waiting.updateId, "cnf_1");
    const done = await updates.settled(waiting.updateId);
    expect(done.status).toBe("succeeded");
    expect(asked).toBe(1);
    expect(env.calls.filter((call) => call.startsWith("dispatch"))).toHaveLength(5);
  });

  it("is resumed by the next process after its own promote, and only waits", async () => {
    const env = world();
    let promotes = 0;
    env.port.promote = async () => {
      promotes += 1;
      return { status: "handover_started" };
    };
    // The old process is replaced while it waits: it never wakes again.
    const first = runner(env.port, () => new Promise(() => undefined));
    const started = await first.start({ mainSha: MAIN });
    for (let tries = 0; tries < 1_000; tries += 1) {
      const record = await first.read(started.updateId);
      if (record?.step === "oracle_promote" && record.data.promoteRequested) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    env.state.active = "1.1.0-beta.103-connector.1";
    env.state.candidate = null;
    Object.assign(env.edge, { active: NEW, candidate: null, toolCount: 120, instance: "after" });

    const second = runner(env.port);
    await second.recover();
    const done = await second.settled(started.updateId);
    expect(done.status).toBe("succeeded");
    expect(promotes).toBe(1);
  });

  it("calls a return to the old release a rollback", async () => {
    const env = world();
    env.port.promote = async () => {
      env.state.candidate = null;
      return { status: "handover_started" };
    };
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(done).toMatchObject({ status: "failed", step: "oracle_promote", error: { code: "ROLLED_BACK" } });
  });

  it("keeps the Oracle preflight health timeout and retry budget bounded", async () => {
    const source = await readFile(path.join(process.cwd(), "deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1"), "utf8");
    const begin = source.indexOf("function Health(");
    const end = source.indexOf("\nfunction Wait-Selected(", begin);
    expect(begin).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(begin);
    const health = source.slice(begin, end);
    expect(health).toContain("for ($attempt=1; $attempt -le $Attempts; $attempt++)");
    expect(health).toContain("-TimeoutSec 5");
    expect(health).toContain("if ($attempt -eq $Attempts) { throw }");
    expect(health).toContain("Start-Sleep -Milliseconds (500*$attempt)");
    expect(source).toContain("$failureStage='preflight-health';$failureCode='EDGE_HEALTH_FAILED'");
    expect(source).toContain("$before=Health $edgeBaseUrl 3");
  });

  it("stops at the broker's terminal failure without reissuing promotion", async () => {
    const env = world();
    const receipt = {
      requestId: "00000000-0000-4000-8000-000000000123",
      releaseId: "1.1.0-beta.103-connector.1",
      installationRoot: "/runtime",
      resultPath: "/runtime/state/linux-cutover-runs/00000000-0000-4000-8000-000000000123/result.json",
    };
    let promotes = 0;
    env.port.promote = async () => {
      promotes += 1;
      return { status: "handover_started", cutoverReceipt: receipt };
    };
    env.port.cutoverStatus = async (value) => {
      expect(value).toEqual(receipt);
      return "failed";
    };
    Object.assign(env.port, { cutoverFailureSummary: async () => "stage=post-cutover-health; failureCode=CUTOVER_POST_HEALTH_FAILED; recovery=unverified" });
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(done).toMatchObject({
      status: "failed", step: "oracle_promote", error: { code: "CUTOVER_FAILED",
        message: expect.stringContaining("failureCode=CUTOVER_POST_HEALTH_FAILED") },
      data: { cutoverReceipt: receipt },
    });
    expect(promotes).toBe(1);
    expect(env.state).toEqual({
      active: "1.1.0-beta.102-connector.1", candidate: "1.1.0-beta.103-connector.1",
    });
  });

  it("retains the known terminal failure when its supplementary diagnostic cannot be read", async () => {
    const env = world();
    const receipt = { requestId: "00000000-0000-4000-8000-000000000136",
      releaseId: "1.1.0-beta.103-connector.1", installationRoot: "/runtime", resultPath: "/runtime/result.json" };
    env.port.promote = async () => ({ status: "handover_started", cutoverReceipt: receipt });
    env.port.cutoverStatus = async () => "failed";
    env.port.cutoverFailureSummary = async () => { throw new Error("private diagnostic fixture"); };
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(done).toMatchObject({ status: "failed", error: { code: "CUTOVER_FAILED" }, data: { cutoverReceipt: receipt } });
    expect(done.error?.message).not.toContain("private diagnostic fixture");
  });

  it("retries one verified failed cutover within the same update and retains the original receipt", async () => {
    const env = world();
    const promote = env.port.promote;
    const failedReceipt = {
      requestId: "00000000-0000-4000-8000-000000000130",
      releaseId: "1.1.0-beta.103-connector.1",
      installationRoot: "/runtime",
      resultPath: "/runtime/state/linux-cutover-runs/00000000-0000-4000-8000-000000000130/result.json",
    };
    const recoveredReceipt = { ...failedReceipt, requestId: "00000000-0000-4000-8000-000000000131",
      resultPath: "/runtime/state/linux-cutover-runs/00000000-0000-4000-8000-000000000131/result.json" };
    let attempts = 0;
    env.port.promote = async (releaseId) => {
      attempts += 1;
      if (attempts === 1) return { status: "handover_started", cutoverReceipt: failedReceipt };
      return { ...(await promote(releaseId)), cutoverReceipt: recoveredReceipt };
    };
    env.port.cutoverStatus = async (receipt) => receipt.requestId === failedReceipt.requestId ? "failed" : "passed";
    Object.assign(env.port, { canRetryCutover: async (receipt: typeof failedReceipt, activeBefore: string) =>
      receipt.requestId === failedReceipt.requestId && activeBefore === "1.1.0-beta.102-connector.1" });
    const updates = runner(env.port);
    const started = await updates.start({ mainSha: MAIN, planId: PLAN });
    const done = await updates.settled(started.updateId);
    expect(done).toMatchObject({ updateId: started.updateId, status: "succeeded",
      data: { cutoverReceipt: recoveredReceipt, failedCutoverReceipts: [failedReceipt] } });
    expect(attempts).toBe(2);
    expect(env.dispatched).toHaveLength(5);
  });

  it("does not retry a second terminal cutover failure even with verified recovery", async () => {
    const env = world();
    const receipts = [130, 131].map((suffix) => {
      const requestId = `00000000-0000-4000-8000-000000000${suffix}`;
      return { requestId, releaseId: "1.1.0-beta.103-connector.1", installationRoot: "/runtime",
        resultPath: `/runtime/state/linux-cutover-runs/${requestId}/result.json` };
    });
    let attempts = 0;
    env.port.promote = async () => ({ status: "handover_started", cutoverReceipt: receipts[attempts++]! });
    env.port.cutoverStatus = async () => "failed";
    Object.assign(env.port, { canRetryCutover: async () => true });
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(done).toMatchObject({ status: "failed", step: "oracle_promote", error: { code: "CUTOVER_FAILED" },
      data: { cutoverReceipt: receipts[1], failedCutoverReceipts: [receipts[0]] } });
    expect(attempts).toBe(2);
    await updates.resume(done.updateId);
    expect(await updates.settled(done.updateId)).toMatchObject({ status: "failed", error: { code: "CUTOVER_FAILED" } });
    expect(attempts).toBe(2);
  });

  it("does not dispatch again when the recovery proof changes after admission", async () => {
    const env = world();
    const receipt = { requestId: "00000000-0000-4000-8000-000000000132",
      releaseId: "1.1.0-beta.103-connector.1", installationRoot: "/runtime", resultPath: "/runtime/result.json" };
    let attempts = 0;
    env.port.promote = async () => { attempts += 1; return { status: "handover_started", cutoverReceipt: receipt }; };
    env.port.cutoverStatus = async () => "failed";
    let checks = 0;
    Object.assign(env.port, { canRetryCutover: async () => ++checks === 1 });
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(done).toMatchObject({ status: "failed", error: { code: "PROMOTE_RECONCILIATION_REQUIRED" },
      data: { promoteRequested: false, failedCutoverReceipts: [receipt] } });
    expect(attempts).toBe(1);
  });

  it("does not accept a new native handoff without its receipt even when the pointer changed", async () => {
    const env = world();
    Object.assign(env.port, { requiresCutoverReceipt: true });
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(done).toMatchObject({ status: "failed", error: { code: "PROMOTE_OUTCOME_UNKNOWN" },
      data: { promoteRequested: true, cutoverReceipt: null } });
    expect(env.calls.filter((call) => call.startsWith("promote "))).toHaveLength(1);
  });

  it("accepts a successful broker receipt only when the release is active", async () => {
    const env = world();
    const receipt = {
      requestId: "00000000-0000-4000-8000-000000000124",
      releaseId: "1.1.0-beta.103-connector.1",
      installationRoot: "/runtime",
      resultPath: "/runtime/state/linux-cutover-runs/00000000-0000-4000-8000-000000000124/result.json",
    };
    const promote = env.port.promote;
    env.port.promote = async (releaseId) => ({
      ...(await promote(releaseId)), cutoverReceipt: receipt,
    });
    env.port.cutoverStatus = async () => "passed";
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(done).toMatchObject({ status: "succeeded", data: { cutoverReceipt: receipt } });
    expect(env.calls.filter((call) => call.startsWith("promote "))).toHaveLength(1);
  });

  it("does not invent failure or retry when the broker result is still unknown", async () => {
    const env = world();
    const receipt = {
      requestId: "00000000-0000-4000-8000-000000000125",
      releaseId: "1.1.0-beta.103-connector.1",
      installationRoot: "/runtime",
      resultPath: "/runtime/state/linux-cutover-runs/00000000-0000-4000-8000-000000000125/result.json",
    };
    const promote = env.port.promote;
    env.port.promote = async (releaseId) => ({
      ...(await promote(releaseId)), cutoverReceipt: receipt,
    });
    let observations = 0;
    env.port.cutoverStatus = async () => {
      observations += 1;
      return observations === 1 ? null : "passed";
    };
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(done.status).toBe("succeeded");
    expect(observations).toBeGreaterThanOrEqual(2); // The active pointer alone precedes the final broker gate.
    expect(env.calls.filter((call) => call.startsWith("promote "))).toHaveLength(1);
  });

  it("checks /health after the promote", async () => {
    const env = world();
    const promote = env.port.promote;
    env.port.promote = async (releaseId) => {
      const result = await promote(releaseId);
      env.edge.toolCount = 119;
      return result;
    };
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(done).toMatchObject({ status: "failed", step: "oracle_verify", error: { code: "HEALTH_MISMATCH" } });
    expect(done.error!.message).toContain("toolCount 119");
  });

  it.each(["ready", "expectedContractRevision", "runtimeContractRevision", "connectorInstanceId"] as const)(
    "refuses success when final health has an invalid %s", async field => {
      const env = world();
      const health = env.port.health;
      env.port.health = async origin => {
        const value = await health(origin);
        return env.edge.active === NEW ? { ...value, [field]: field === "ready" ? false : null } : value;
      };
      const updates = runner(env.port);
      const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
      expect(done).toMatchObject({ status: "failed", step: "oracle_verify", error: { code: "HEALTH_MISMATCH" } });
      expect(env.calls).not.toContain("dispatch companion-only-distribution.yml");
    });

  it("admits only one concurrent start and reuses its exact SHA and owner without changing its plan", async () => {
    const env = world({ checks: async () => "pending" });
    const updates = runner(env.port, () => new Promise(() => undefined));
    const otherPlan = "plan_00000000-0000-4000-8000-000000000002";
    const requests = await Promise.allSettled([
      updates.start({ mainSha: MAIN, planId: PLAN, ownerScope: "owner:a" }),
      updates.start({ mainSha: MAIN, planId: otherPlan, ownerScope: "owner:a" }),
      updates.start({ mainSha: "b".repeat(40), ownerScope: "owner:a" }),
      updates.start({ mainSha: MAIN, ownerScope: "owner:b" }),
    ]);
    expect(requests[0].status).toBe("fulfilled");
    expect(requests[1]).toEqual(requests[0]);
    expect(requests[2]).toMatchObject({ status: "rejected", reason: { code: "UPDATE_IN_PROGRESS" } });
    expect(requests[3]).toMatchObject({ status: "rejected", reason: { code: "UPDATE_IN_PROGRESS" } });
    const active = await updates.read(undefined, "owner:a");
    expect(active).toMatchObject({ mainSha: MAIN, planId: PLAN, ownerScope: "owner:a" });
    expect(await updates.read(active!.updateId, "owner:b")).toBeNull();
    expect(await updates.read(undefined, "owner:b")).toBeNull();
    await expect(updates.resume(active!.updateId, "owner:b")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(updates.confirm(active!.updateId, "confirmation", "owner:b")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(env.dispatched).toHaveLength(0);
  });

  it("refuses admission when an existing ledger record is unreadable or invalid", async () => {
    const env = world({ checks: async () => "pending" });
    const updates = runner(env.port, () => new Promise(() => undefined));
    const root = path.join(directory, "node");
    await mkdir(root);
    const file = path.join(root, "upd_00000000-0000-4000-8000-000000000999.json");
    for (const value of ["{", "{}", JSON.stringify({ status: "succeeded" })]) {
      await writeFile(file, value);
      await expect(updates.start({ mainSha: MAIN })).rejects.toMatchObject({ code: "UPDATE_LEDGER_UNAVAILABLE" });
      expect(await readFile(file, "utf8")).toBe(value);
    }
    expect(env.dispatched).toHaveLength(0);
  });

  it("serializes concurrent resume and start against the same ledger", async () => {
    const env = world({ checks: async () => "failed" });
    const updates = runner(env.port);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN, ownerScope: "owner:a" })).updateId);
    expect(failed.status).toBe("failed");
    env.port.checks = async () => "pending";
    const results = await Promise.allSettled([
      updates.resume(failed.updateId, "owner:a"),
      updates.start({ mainSha: "b".repeat(40), ownerScope: "owner:a" }),
      updates.resume(failed.updateId, "owner:a"),
    ]);
    expect(results[0]).toMatchObject({ status: "fulfilled", value: { updateId: failed.updateId, status: "running" } });
    expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "UPDATE_IN_PROGRESS" } });
    expect(results[2]).toMatchObject({ status: "rejected", reason: { code: "UPDATE_NOT_FAILED" } });
    env.port.checks = async () => "passed";
    expect((await updates.settled(failed.updateId)).status).toBe("succeeded");
    expect(env.dispatched.filter(call => call.workflow === "release.yml")).toHaveLength(1);
  });

  it("reuses a scoped exact-SHA failed or completed update rather than dispatching a new one", async () => {
    const env = world({ checks: async () => "failed" });
    const updates = runner(env.port);
    const input = { mainSha: MAIN, ownerScope: "owner:a" };
    const failed = await updates.settled((await updates.start(input)).updateId);
    expect(failed.status).toBe("failed");
    expect(await updates.start(input)).toEqual(failed);
    await expect(updates.start({ ...input, ownerScope: "owner:b" })).rejects.toMatchObject({ code: "UPDATE_ALREADY_EXISTS" });
    env.port.checks = async () => "passed";
    await updates.resume(failed.updateId, input.ownerScope);
    const done = await updates.settled(failed.updateId);
    expect(done.status).toBe("succeeded");
    expect(await updates.start(input)).toEqual(done);
    expect(env.dispatched.filter(call => call.workflow === "release.yml")).toHaveLength(1);
  });

  it("fails closed on recovery when the ledger has multiple active publications", async () => {
    const env = world({ checks: async () => "pending" });
    const updates = runner(env.port);
    const root = path.join(directory, "node");
    await mkdir(root);
    for (const suffix of ["001", "002"]) {
      const updateId = "upd_00000000-0000-4000-8000-000000000" + suffix;
      await writeFile(path.join(root, updateId + ".json"), JSON.stringify({
        version: 1, updateId, workspaceId: "mcp-access-stack", mainSha: MAIN,
        ownerScope: "owner:a", status: "running", step: "precheck", skipped: [], data: {},
        createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
      }));
    }
    await expect(updates.recover()).rejects.toMatchObject({ code: "UPDATE_LEDGER_UNAVAILABLE" });
    await expect(updates.start({ mainSha: MAIN, ownerScope: "owner:a" })).rejects.toMatchObject({ code: "UPDATE_LEDGER_UNAVAILABLE" });
    expect(env.dispatched).toHaveLength(0);
  });

  it("keeps one update at a time and names the next connector release", async () => {
    const env = world({ checks: async () => "pending" });
    const updates = new McpUpdateRunner({ stateDirectory: path.join(directory, "node"), workspaceId: "mcp-access-stack", port: env.port,
      sleep: () => new Promise(() => undefined), pollMs: 1 });
    await updates.start({ mainSha: MAIN });
    await expect(updates.start({ mainSha: MAIN })).rejects.toThrow(/is running/u);
    expect(nextConnectorRelease("1.1.0-beta.102-connector.1")).toBe("1.1.0-beta.103-connector.1");
    expect(() => nextConnectorRelease("1.1.0-companion.4")).toThrow();
  });

  it("asks the Windows companion for the user's confirmation and passes it on, without a second unconfirmed prepare", async () => {
    const env = world();
    const prepare = env.windowsPort.prepare;
    const asked: Array<string | undefined> = [];
    env.windowsPort.prepare = async (tag, confirmationId) => {
      asked.push(confirmationId);
      return confirmationId === undefined
        ? { status: "confirmation_required", confirmationId: "cnf_w", reasons: ["companion"], expiresAt: "2026-10-29T04:00:00.000Z" }
        : prepare(tag);
    };
    const updates = runner(env.port);
    const waiting = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(waiting).toMatchObject({ status: "needs_confirmation", step: "windows_prepare",
      confirmation: { step: "windows_prepare", confirmationId: "cnf_w", reasons: ["companion"] } });
    expect(env.finished.map((record) => record.status)).toEqual(["needs_confirmation"]);

    await updates.confirm(waiting.updateId, "cnf_w");
    const done = await updates.settled(waiting.updateId);
    expect(done.status).toBe("succeeded");
    expect(asked).toEqual([undefined, "cnf_w"]);
    expect(env.calls.filter((call) => call.startsWith("windows promote"))).toHaveLength(1);
  });

  it("replaces a candidate an earlier prepare left on Windows", async () => {
    const env = world();
    env.windows.candidate = "1.1.0-companion.39999";
    const updates = runner(env.port);
    const done = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(done.status).toBe("succeeded");
    expect(env.windows).toEqual({ active: "1.1.0-companion.4242", candidate: null });
  });

  it("reports the exact resumed attempt's failed prepare with a safe terminal diagnostic", async () => {
    const env = world();
    let attempts = 0;
    env.windowsPort.prepare = async () => ({ status: "started", taskId: "failed_" + ++attempts });
    env.windowsPort.task = async () => "failed";
    Object.assign(env.windowsPort, { prepareFailureSummary: async () => "exitCode=1; failureCode=HASH_READ_ACCESS_DENIED" });
    const updates = runner(env.port, tick, 500);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(failed.error).toMatchObject({ code: "PREPARE_FAILED" });
    await updates.resume(failed.updateId);
    const resumed = await updates.settled(failed.updateId);
    expect(resumed).toMatchObject({ status: "failed", step: "windows_prepare", error: { code: "PREPARE_FAILED" } });
    expect(resumed.error?.message).toContain("failed_2");
    expect(resumed.error?.message).toContain("HASH_READ_ACCESS_DENIED");
    expect(attempts).toBe(2);
  });

  it("never accepts a different attempt's success as the resumed install", async () => {
    const env = world();
    env.windowsPort.prepare = async () => ({ status: "started", taskId: "failed_task" });
    env.windowsPort.task = async () => "failed";
    const updates = runner(env.port, tick, 500);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(failed.error?.code).toBe("PREPARE_FAILED");
    env.port.requestCompanionUpdate = input => {
      updates.observeCompanionUpdate({ updateId: input.updateId, phase: "promote", state: "succeeded", attempt: 2 });
    };
    await updates.resume(failed.updateId);
    expect(await updates.settled(failed.updateId)).toMatchObject({
      status: "failed", step: "windows_prepare", error: { code: "COMPANION_ATTEMPT_UNVERIFIED" },
    });
    expect(env.windows.active).toBe("1.1.0-companion.40000");
  });

  it("stops with the companion's own error, tries again once resumed, and stops when no companion answers", async () => {
    const pending = world();
    let fail = true;
    const prepare = pending.windowsPort.prepare;
    pending.windowsPort.prepare = async (tag, confirmationId) => {
      if (fail) return { status: "started", taskId: "failed_windows_prepare" };
      return prepare(tag, confirmationId);
    };
    pending.windowsPort.task = async taskId => taskId === "failed_windows_prepare" ? "failed" : "succeeded";
    const updates = runner(pending.port);
    const failed = await updates.settled((await updates.start({ mainSha: MAIN })).updateId);
    expect(failed).toMatchObject({ status: "failed", step: "windows_prepare", error: { code: "PREPARE_FAILED" } });
    fail = false;
    const request = pending.port.requestCompanionUpdate;
    let deliveredOldStatus = false;
    pending.port.requestCompanionUpdate = (input) => {
      if (input.attempt === 1 && !deliveredOldStatus) {
        deliveredOldStatus = true;
        updates.observeCompanionUpdate({ updateId: input.updateId, phase: "prepare", state: "failed",
          error: { code: "PREPARE_FAILED", message: "Delayed reply from the previous attempt" } });
      }
      request(input);
    };
    await updates.resume(failed.updateId);
    const done = await updates.settled(failed.updateId);
    expect(deliveredOldStatus).toBe(true);
    expect(done.status).toBe("succeeded");
    expect(pending.requests.at(-1)).toMatchObject({ attempt: 1 });
    expect(pending.windows.active).toBe("1.1.0-companion.4242");

    const silent = world({ requestCompanionUpdate: () => undefined });
    const quiet = runner(silent.port, tick, 20);
    const unanswered = await quiet.settled((await quiet.start({ mainSha: MAIN })).updateId);
    expect(unanswered).toMatchObject({ status: "failed", step: "windows_prepare", error: { code: "COMPANION_NOT_ANSWERING" } });
  });
});
