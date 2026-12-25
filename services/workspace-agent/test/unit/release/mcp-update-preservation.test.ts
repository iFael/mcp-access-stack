import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import {
  AppError, githubWorkflowOperationInputSchema, InMemoryMutationReceiptStore, mcpUpdateInputSchema,
  type MutationReceipt, type OperationContext,
} from "@vs-code-gpt/shared";
import { LocalAgent } from "../../../src/local-agent.js";
import { createLocalAgentMcpUpdatePort } from "../../../src/mcp-update/local-agent-port.js";
import { McpUpdateRunner, type McpUpdateRecord } from "../../../src/mcp-update/mcp-update-runner.js";
import { bindScopedInstallation, recoveryPurpose } from "../../../src/source-control/github-credential-provider.js";
import { commitRepo, commitRepoId, commitWorkspace } from "../../../src/source-control/commit-branch-plan.js";
import { FileMutationReceiptStore } from "../../../src/source-control/file-mutation-receipt-store.js";
import { preparePreservation } from "../../../src/source-control/github-http-client.js";
import {
  activationWorkflow, preservationIdentity, snapshotOf, stageWorkflow,
  type PreservationContext, type PreservationRequest, type PreservationRoute,
} from "../../../src/source-control/github-preservation.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const mainSha = "a".repeat(40);
const revision = "b".repeat(64);
const ownerId = "usr_" + id(10);
const ownerScope = "user:" + ownerId;
const workspaceId = commitWorkspace;
const target = {
  vm2RolloutLane: recoveryPurpose, expectedMainSha: mainSha, expectedActiveDeploymentId: id(20),
  expectedActiveVersionId: id(21), expectedContractRevision: revision,
} as const;
const repo = { id: commitRepoId, full_name: commitRepo };
const dirs: string[] = [];
afterEach(async () => {
  jest.restoreAllMocks();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

type Mutable = Record<string, unknown>;
type Change = (input: Mutable) => void;
const alter = (data: object, change?: Change) => { if (change) change(data as Mutable); };

async function fixture() {
  const stateDirectory = await mkdtemp(path.join(os.tmpdir(), "edge-preservation-"));
  dirs.push(stateDirectory);
  const now = Date.now();
  const enrollment = {
    ownerId, workspaceId, enrollmentId: id(30), revision: id(31), appId: 40, installationId: 50,
    repository: commitRepo, repositoryId: commitRepoId, state: "active", expiresAt: now + 600_000, purpose: recoveryPurpose,
  };
  const issuance = {
    ...enrollment, issuanceId: id(32), enrollmentRevision: enrollment.revision, repositoryIds: [commitRepoId],
    permissions: { metadata: "read", contents: "read", actions: "write" }, token: "ghs_" + "test".repeat(6),
  };
  const witness = {
    appId: 40, installationId: 50, actorId: "60", allowedActors: ["60"], observedAtMs: now, policySha256: "c".repeat(64),
  };
  const allowed = new Map<string, ReturnType<typeof approval>>();
  const decisions = new Map<string, number>();
  const receipts = new InMemoryMutationReceiptStore();
  const posts: { workflow: string; inputs: Record<string, string> }[] = [];
  const methods: string[] = [];
  const runs = new Map<string, Mutable>();
  const state = {
    ordinary: 0, dispatchCalls: 0, lost: false, denied: false, revoked: false, offline: false,
    afterDecision: undefined as (() => void) | undefined,
    beforeIssue: undefined as (() => void) | undefined,
    wire: undefined as Change | undefined, entry: undefined as Change | undefined,
    health: {} as Mutable, count: 151, head: mainSha,
  };
  const binding = await bindScopedInstallation(recoveryPurpose, enrollment.enrollmentId,
    async () => enrollment, async () => { state.beforeIssue?.(); return issuance; }, issuance.issuanceId);

  const transport: typeof fetch = async (url, init) => {
    const path = String(url).slice("https://api.github.com".length);
    methods.push(init!.method!);
    if (init?.redirect !== "error" || init.cache !== "no-store" ||
        new Headers(init.headers).get("authorization") !== "Bearer " + issuance.token) throw Error("unbound request");
    const root = "/repos/" + commitRepo;
    if (path === "/installation/repositories?per_page=2") return Response.json({
      total_count: 1, repositories: [{ ...repo, default_branch: "main", fork: false, archived: false, disabled: false }],
    });
    if (path === root + "/git/ref/heads/main") return Response.json({ ref: "refs/heads/main",
      object: { type: "commit", sha: state.head } });
    if (path === root + "/actions/runs/10101") return Response.json(runs.get(stageWorkflow));
    for (const [workflow, workflowId] of [[stageWorkflow, 71], [activationWorkflow, 72]] as const) {
      const base = root + "/actions/workflows/" + workflow;
      if (path === base) return Response.json({ id: workflowId, path: ".github/workflows/" + workflow, state: "active" });
      if (path === base + "/runs?event=workflow_dispatch&branch=main&head_sha=" + mainSha + "&per_page=100") {
        const run = runs.get(workflow);
        return Response.json({ total_count: run ? 1 : 0, workflow_runs: run ? [run] : [] });
      }
      if (path === base + "/dispatches" && init.method === "POST") {
        const { ref, inputs } = JSON.parse(String(init.body));
        if (ref !== "main") throw Error("wrong ref");
        posts.push({ workflow, inputs });
        runs.set(workflow, {
          id: workflow === stageWorkflow ? 10101 : 10102, workflow_id: workflowId, path: ".github/workflows/" + workflow,
          head_repository: repo, repository: repo, actor: { id: 60 }, triggering_actor: { id: 50 },
          head_branch: "main", event: "workflow_dispatch", head_sha: mainSha, run_attempt: 1,
          display_title: (workflow === stageWorkflow ? "mcp-edge-stage-" : "mcp-edge-catalog-") + inputs.operation_id,
          status: "completed", conclusion: "success",
        });
        if (state.lost) throw Error("lost ACK");
        return new Response(null, { status: 204 });
      }
    }
    throw Error("unexpected request");
  };

  function approval(operationId: string, canonicalArgumentsDigest: string, revision: string) {
    return {
      operationId, revision, canonicalArgumentsDigest, decision: "approved", purpose: recoveryPurpose,
      authenticatedActorId: ownerId, ownerScope, workspaceId, repository: commitRepo, repositoryId: commitRepoId,
      enrollmentId: enrollment.enrollmentId, enrollmentRevision: enrollment.revision,
      actorId: witness.actorId, policySha256: witness.policySha256, issuedAtMs: now, expiresAtMs: now + 60_000,
    };
  }
  const route: PreservationRoute = { target: { ...target }, authority: {
    binding, policySha256: witness.policySha256, actor: async () => witness, transport,
    read: async operationId => {
      const n = (decisions.get(operationId) ?? 0) + 1;
      decisions.set(operationId, n);
      const row = allowed.get(operationId);
      if (n === 2) state.afterDecision?.();
      return row && { ...row };
    },
    current: (op, decision, digest) => !state.revoked && allowed.get(op)?.revision === decision &&
      allowed.get(op)?.canonicalArgumentsDigest === digest,
  } };
  const snapshot = snapshotOf(route);
  const base = { owner: "iFael", repository: commitWorkspace, workspaceId, expectedMainSha: mainSha,
    vm2RolloutLane: recoveryPurpose, expectedActiveDeploymentId: id(20), expectedActiveVersionId: id(21) } as const;
  const stageRequest = { ...base, workflow: stageWorkflow, operationId: id(2), expectedContractRevision: revision } as const;
  const activationRequest = { ...base, workflow: activationWorkflow, operationId: id(3), stageRunId: 10101 } as const;
  const first = preservationIdentity(stageRequest, ownerScope, { snapshot });
  const second = preservationIdentity(activationRequest, ownerScope, { snapshot, stageOperationId: id(2) });
  allowed.set(id(2), approval(id(2), first.canonicalArgumentsDigest, id(41)));
  allowed.set(id(3), approval(id(3), second.canonicalArgumentsDigest, id(42)));

  const release = { active: "1.1.0-oracle.18", candidate: null as string | null };
  const catalog = { origin: "https://edge.example", mode: "code-only", previousRevision: revision,
    targetRevision: revision, previousToolCount: 151, targetToolCount: 151, requiredTools: ["browser_open"] };
  const workflow: (input: PreservationRequest, context: OperationContext, bound: PreservationContext) =>
    ReturnType<LocalAgent["githubWorkflowOperation"]> = LocalAgent.prototype.githubWorkflowOperation;
  const agent: LocalAgent = Object.assign(Object.create(LocalAgent.prototype), {
    registry: { get: () => ({ id: workspaceId, permissionProfile: "full-repo-write", confirmationMode: "trusted-workspace" }) },
    audit: { write: async () => undefined }, injectedMutationReceiptStore: receipts,
    assertGitHubRepositoryCapability: async () => {
      if (state.denied) throw new AppError("CAPABILITY_UNSUPPORTED", "denied");
    },
    getGitHubWorkflowApiClient: async () => ({
      readRepositoryResource: async (_owner: string, _repo: string, _path: string[], options: { ref: string }) => {
        if (options.ref !== mainSha) throw Error("manifest retargeted");
        return { encoding: "base64", content: Buffer.from(JSON.stringify(catalog)).toString("base64") };
      },
      getMainRef: async () => { state.ordinary++; throw Error("ordinary dispatch"); },
      getWorkflowRuns: async () => { state.ordinary++; throw Error("ordinary reconciliation"); },
      dispatchWorkflow: async () => { state.ordinary++; throw Error("ordinary POST"); },
    }),
    httpGet: async () => ({ status: 200, body: JSON.stringify({
      activeContractRevision: revision, expectedContractRevision: revision, service: "mcp-edge-gateway", status: "ok",
      controlPlaneReady: true, executionPlaneReady: true, connectorReady: true, contractCompatible: true,
      runtime: { catalogContractRevision: revision, toolCount: state.count, connectorInstanceId: release.active },
      ...state.health,
    }) }),
    githubWorkflowOperation: async (request: PreservationRequest, context: OperationContext, bound: PreservationContext) => {
      if (!bound) state.ordinary++;
      alter(request, state.entry);
      return workflow.call(agent, request, context, bound);
    },
  });
  const port = createLocalAgentMcpUpdatePort(() => agent, {
    requestCompanionUpdate: () => { throw Error("unexpected Windows update"); },
    preservation: () => state.offline ? undefined : route,
  });
  const dispatch = port.dispatch;
  port.dispatch = async call => {
    if (call.workflow !== stageWorkflow && call.workflow !== activationWorkflow) {
      return { status: "observed", state: "completed", conclusion: "success", runId: 501 };
    }
    state.dispatchCalls++;
    alter(call, state.wire);
    return dispatch(call);
  };
  port.mainHead = async () => mainSha;
  port.tagCommit = async () => null;
  port.checks = async () => "passed";
  port.ciRun = async () => 111;
  port.releaseState = async () => ({ ...release });
  port.prepare = async tag => { release.candidate = tag.slice(1); return { status: "started", taskId: "task" }; };
  port.task = async () => "succeeded";
  port.promote = async releaseId => {
    release.active = releaseId;
    release.candidate = null;
    return { status: "handover_started",
      cutoverReceipt: { releaseId, requestId: id(70), installationRoot: stateDirectory, resultPath: path.join(stateDirectory, "result") } };
  };
  port.cutoverStatus = async receipt => receipt.requestId === id(70) && receipt.releaseId === release.active ? "passed" : "failed";
  let next = 0;
  const runner = () => new McpUpdateRunner({ stateDirectory, workspaceId, port,
    newId: () => id(++next), pollMs: 1, stepTimeoutMs: 1, sleep: async () => undefined });
  const updates = runner();
  Object.assign(agent, { mcpUpdates: updates });
  const updateId = "upd_" + id(1);
  async function start() {
    await agent.mcpUpdate({ action: "start", expectedMainSha: mainSha, workspaceId }, { ownerScope });
    return updates.settled(updateId);
  }
  async function before(activate: boolean) {
    const record: McpUpdateRecord = { version: 1, workspaceId, mainSha, ownerScope, updateId, skipped: [], data: {},
      step: "precheck", status: "running", createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() };
    next = 1;
    const ready = await updates["runStep"](record, undefined);
    ready.step = "edge_stage";
    if (!activate) return structuredClone(ready);
    const staged = await updates["runStep"](ready, undefined);
    staged.step = "edge_activate";
    return structuredClone(staged);
  }
  async function recover(record: McpUpdateRecord) {
    await writeFile(path.join(stateDirectory, updateId + ".json"), JSON.stringify(record));
    const restarted = runner();
    await restarted.recover();
    return restarted.settled(updateId);
  }
  return { state, agent, updates, before, start, recover, updateId, route, enrollment, issuance, witness,
    receipts, decisions, allowed, posts, runs, methods, first, second, stageRequest, catalog, port };
}

describe("private Edge preservation through mcp_update", () => {
  it.each([false, true])("keeps both workflows and one receipt store, lost ACK %s", async lost => {
    const f = await fixture();
    f.state.lost = lost;
    const result = await f.start();
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ status: "succeeded", data: {
      stage: { operationId: id(2), runId: 10101 }, activate: { operationId: id(3), runId: 10102 },
    } });
    expect(f.state.ordinary).toBe(0);
    const common = { vm2_rollout_lane: recoveryPurpose, expected_main_sha: mainSha,
      expected_active_deployment_id: id(20), expected_active_version_id: id(21) };
    expect(f.posts).toEqual([
      { workflow: stageWorkflow, inputs: { ...common, operation_id: id(2), expected_contract_revision: revision } },
      { workflow: activationWorkflow, inputs: { ...common, operation_id: id(3), stage_run_id: "10101" } },
    ]);
    expect(f.methods.filter(method => method === "POST")).toHaveLength(2);
    for (const identity of [f.first, f.second]) {
      expect(await f.receipts.get(identity.idempotencyKey)).toMatchObject({ state: "completed", identity });
    }
    const read = await f.agent.mcpUpdate({ action: "read", workspaceId, updateId: f.updateId }, { ownerScope });
    expect(read.update?.workflows.stage).toEqual(result.data.stage);
    expect(JSON.stringify(read)).not.toMatch(/enrollment|preservation|vm2RolloutLane|actorId|ghs_/);
    expect(githubWorkflowOperationInputSchema.safeParse({ ...f.stageRequest, mode: "dispatch" }).success).toBe(false);
    expect(mcpUpdateInputSchema.safeParse({ action: "start", workspaceId, ...target }).success).toBe(false);
  });

  it("refuses the active browser contract without an enrolled host on the public entry point", async () => {
    const f = await fixture();
    f.state.offline = true;
    expect(await f.start()).toMatchObject({ step: "precheck", status: "failed",
      error: { code: "EDGE_PRESERVATION_MISMATCH" } });
    expect(f.methods).toEqual([]);
    expect(f.state.ordinary).toBe(0);
  });
});

const changes: Record<string, Change> = {
  omitted: x => { delete x.vm2RolloutLane; },
  native: x => { x.vm2RolloutLane = "native"; },
  launch: x => { x.vm2RolloutLane = "launch"; },
  unknown: x => { x.vm2RolloutLane = "other"; },
  empty: x => {
    for (const key of ["vm2RolloutLane", "expectedActiveDeploymentId", "expectedActiveVersionId",
        "expectedContractRevision", "stageOperationId", "enrollmentDigest"]) delete x[key];
  },
  deployment: x => { x.expectedActiveDeploymentId = id(80); },
  version: x => { x.expectedActiveVersionId = id(81); },
  revision: x => { x.expectedContractRevision = "c".repeat(64); },
  main: x => { x.expectedMainSha = "d".repeat(40); },
};

for (const [name, change] of Object.entries(changes)) {
  it("precheck refuses " + name + " before dispatch", async () => {
    const f = await fixture();
    alter(f.route.target, change);
    // Valid new pins still require their own approval at the operation boundary.
    const result = await f.start();
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe(["deployment", "version"].includes(name) ? "UPDATE_STEP_ERROR" : "EDGE_PRESERVATION_MISMATCH");
    expect([f.state.ordinary, f.posts.length]).toEqual([0, 0]);
  });
}

for (const activate of [false, true]) {
  const step = activate ? "edge_activate" : "edge_stage";
  const baseline = Number(activate);
  describe(step + " private admission", () => {
    for (const layer of ["record", "wire", "entry"] as const) {
      for (const [name, change] of Object.entries(changes)) {
        it("rejects " + name + " at " + layer, async () => {
          const f = await fixture();
          const record = await f.before(activate);
          if (layer === "record") alter(record.data.preservation!, change);
          else f.state[layer] = change;
          const result = await f.recover(record);
          expect(result).toMatchObject({ status: "failed", step, error: {
            code: layer === "record" ? "EDGE_PRESERVATION_MISMATCH" : "UPDATE_STEP_ERROR",
          } });
          expect([f.state.ordinary, f.posts.length]).toEqual([0, baseline]);
          expect(f.methods.filter(method => method === "POST")).toHaveLength(baseline);
        });
      }
    }

    it.each(["host", "snapshot", "lost-all", "skipped", "authority", "acl", "witness", "enrollment",
      "rotation", "acquire", "scope", "policy", "decision", "expired", "revocation", "reload", "issuance", "main"])(
      "fails closed on %s", async fault => {
        const f = await fixture();
        const record = await f.before(activate);
        const op = id(2 + baseline);
        const row = f.allowed.get(op)!;
        switch (fault) {
          case "host": f.state.offline = true; break;
          case "snapshot": delete record.data.preservation; break;
          case "lost-all":
            f.state.offline = true;
            delete record.data.preservation;
            delete record.data.catalog!.requiresGuardedEdge;
            break;
          case "skipped": record.skipped.push(step); break;
          case "authority": f.allowed.delete(op); break;
          case "acl": f.state.denied = true; break;
          case "witness": f.witness.observedAtMs -= 90_000; break;
          case "enrollment": f.enrollment.revision = id(90); break;
          case "rotation": f.state.entry = x => { x.vm2NativeRotation = true; }; break;
          case "acquire": f.state.entry = x => { x.vm2AcquireOnly = true; }; break;
          case "scope": f.issuance.permissions.contents = "write"; break;
          case "policy": f.witness.allowedActors = ["61"]; break;
          case "decision": row.canonicalArgumentsDigest = "e".repeat(64); break;
          case "expired": row.issuedAtMs -= 120_000; row.expiresAtMs -= 120_000; break;
          case "revocation": f.state.afterDecision = () => { f.state.beforeIssue = () => { f.state.revoked = true; }; }; break;
          case "reload": f.state.afterDecision = () => { f.state.offline = true; }; break;
          case "issuance": f.state.afterDecision = () => { f.issuance.token += "x"; }; break;
          case "main": f.state.head = "e".repeat(40); break;
        }
        const result = await f.recover(record);
        expect(result).toMatchObject({ status: "failed", step });
        const expected = ["host", "snapshot", "lost-all", "skipped"].includes(fault) ? "EDGE_PRESERVATION_MISMATCH"
          : ["revocation", "issuance"].includes(fault) ? "WORKFLOW_TIMEOUT" : "UPDATE_STEP_ERROR";
        expect(result.error?.code).toBe(expected);
        if (fault === "reload") expect(result.error?.message).toBe("Edge preservation authority unavailable.");
        expect([f.state.ordinary, f.posts.length]).toEqual([0, baseline]);
        expect(f.methods.filter(method => method === "POST")).toHaveLength(baseline);
      });

    it.each(["active", "expected", "runtime", "ready", "count", "candidate", "null", "service"])("rechecks %s before any POST", async field => {
      const f = await fixture();
      const record = await f.before(activate);
      switch (field) {
        case "active": f.state.health.activeContractRevision = "a".repeat(64); break;
        case "expected": f.state.health.expectedContractRevision = "a".repeat(64); break;
        case "runtime": f.state.health.runtime = { catalogContractRevision: "a".repeat(64), toolCount: 151 }; break;
        case "ready": f.state.health.connectorReady = false; break;
        case "count": f.state.count = 150; break;
        case "candidate": f.state.health.candidateContractRevision = revision; break;
        case "null": f.state.health.candidateContractRevision = null; break;
        case "service": f.state.health.service = "other"; break;
      }
      expect(await f.recover(record)).toMatchObject({ status: "failed", step, error: { code: "EDGE_HEALTH_MISMATCH" } });
      expect([f.state.ordinary, f.posts.length]).toEqual([0, baseline]);
    });
  });
}

const runChanges: Record<string, Change> = {
  trigger: run => { run.actor = { id: 61 }; run.triggering_actor = { id: 60 }; },
  installation: run => { run.actor = { id: 50 }; },
  rerun: run => { run.run_attempt = 2; },
  "actor string": run => { run.actor = { id: "60" }; },
  "actor array": run => { run.actor = { id: [60] }; },
  "actor missing": run => { delete run.actor; },
  "different stage": run => { run.display_title = "mcp-edge-stage-" + id(99); },
  "wrong workflow": run => { run.workflow_id = 72; },
  "wrong path": run => { run.path = ".github/workflows/" + activationWorkflow; },
  "failed stage": run => { run.conclusion = "failure"; },
  "wrong run": run => { run.id = 99; },
  "attempt string": run => { run.run_attempt = "1"; },
  "wrong repository": run => { run.repository = { ...repo, id: 137 }; },
  "wrong head": run => { run.head_repository = { ...repo, full_name: "fork/mcp-access-stack" }; },
  branch: run => { run.head_branch = "other"; },
  sha: run => { run.head_sha = "d".repeat(40); },
  event: run => { run.event = "push"; },
  pending: run => { run.status = "in_progress"; },
};
for (const [name, change] of Object.entries(runChanges)) {
  it("rejects original stage provenance mismatch: " + name, async () => {
    const f = await fixture();
    const record = await f.before(true);
    change(f.runs.get(stageWorkflow)!);
    const result = await f.recover(record);
    expect(result).toMatchObject({ step: "edge_activate", status: "failed",
      error: { message: "Protected workflow admission unavailable." } });
    expect(await f.receipts.get(f.second.idempotencyKey)).toBeUndefined();
    expect([f.state.ordinary, f.posts.length]).toEqual([0, 1]);
  });
}

it.each(["missing", "unfinished", "target", "key", "workspace", "digest", "operation", "result", "status"])(
  "activation requires the completed stage receipt in the same store: %s", async mismatch => {
    const f = await fixture();
    const record = await f.before(true);
    const get = f.receipts.get.bind(f.receipts);
    f.receipts.get = async (key: string): Promise<MutationReceipt | undefined> => {
      const receipt = await get(key);
      if (!receipt || key !== f.first.idempotencyKey) return receipt;
      switch (mismatch) {
        case "missing": return undefined;
        case "unfinished": receipt.state = "reconciliation_required"; break;
        case "target": receipt.identity.targetResource += "other"; break;
        case "key": receipt.identity.idempotencyKey = f.second.idempotencyKey; break;
        case "workspace": receipt.identity.workspaceId = "other"; break;
        case "digest": receipt.identity.canonicalArgumentsDigest = f.second.canonicalArgumentsDigest; break;
        case "operation": receipt.identity.operation = "github_create_validation_branch"; break;
        case "result": receipt.result = { status: "submitted", operationId: id(99) }; break;
        case "status": receipt.result = { status: "confirmed", operationId: id(2) }; break;
      }
      return receipt;
    };
    expect(await f.recover(record)).toMatchObject({ step: "edge_activate", status: "failed",
      error: { message: "Protected workflow admission unavailable." } });
    expect([f.state.ordinary, f.posts.length]).toEqual([0, 1]);
    expect(await get(f.second.idempotencyKey)).toBeUndefined();
  });

it("does not accept an approval for an activation tied to a different stage identity", async () => {
  const f = await fixture();
  const record = await f.before(true);
  record.data.stage!.operationId = id(80);
  f.runs.get(stageWorkflow)!.display_title = "mcp-edge-stage-" + id(80);
  expect(await f.recover(record)).toMatchObject({ step: "edge_activate", status: "failed" });
  expect([f.state.ordinary, f.posts.length]).toEqual([0, 1]);
});

it.each([false, true])("only observes the interrupted operation after a lost reply, activate %s", async activate => {
  const f = await fixture();
  const record = await f.before(activate);
  f.state.lost = true;
  const beforeReconcile = f.port.reconcile;
  // Stop after the transport has accepted the request but before any GET.
  f.port.reconcile = async () => { throw Error("interrupted"); };
  await expect(f.updates["runStep"](record, undefined)).rejects.toThrow("interrupted");
  const interrupted = (await f.updates.read(f.updateId, ownerScope))!;
  const identity = activate ? f.second : f.first;
  expect(await f.receipts.get(identity.idempotencyKey)).toMatchObject({ state: "reconciliation_required", identity });
  const count = f.state.dispatchCalls;
  const start = f.methods.length;
  f.port.reconcile = beforeReconcile;
  if (!activate) f.allowed.delete(id(3));
  f.state.head = "d".repeat(40);
  const restored = await f.recover(interrupted);
  expect(restored.data[activate ? "activate" : "stage"]).toEqual({
    operationId: id(activate ? 3 : 2), runId: activate ? 10102 : 10101,
  });
  expect(f.methods.slice(start).length).toBeGreaterThan(0);
  expect(f.methods.slice(start).every(m => m === "GET")).toBe(true);
  expect(f.state.dispatchCalls).toBe(count + Number(!activate));
  expect(f.posts).toHaveLength(count);
  expect(await f.receipts.get(identity.idempotencyKey)).toMatchObject({ state: "completed", identity });
});

it("never re-admits a saved protected intent when its receipt is unavailable", async () => {
  const f = await fixture();
  const record = await f.before(false);
  record.data.stage = { operationId: id(2) };
  expect(await f.recover(record)).toMatchObject({ step: "edge_stage", status: "failed",
    error: { code: "WORKFLOW_TIMEOUT" } });
  expect([f.state.dispatchCalls, f.state.ordinary, f.posts.length]).toEqual([0, 0, 0]);
});

it.each([stageWorkflow, activationWorkflow])("blocks downgraded public dispatch of %s with a partial tools list", async workflow => {
  const f = await fixture();
  f.catalog.requiredTools = ["http_get"];
  const input = { workspaceId, owner: "ifael", repository: "MCP-ACCESS-STACK", workflow,
    expectedMainSha: mainSha, operationId: id(9), mode: "dispatch" as const,
    ...(workflow === activationWorkflow ? { stageRunId: 10101 } : {}) };
  expect(githubWorkflowOperationInputSchema.safeParse(input).success).toBe(true);
  await expect(LocalAgent.prototype.githubWorkflowOperation.call(f.agent, githubWorkflowOperationInputSchema.parse(input), { ownerScope }))
    .rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED", message: "Guarded Edge update cannot use ordinary dispatch." });
  expect([f.state.ordinary, f.posts.length]).toEqual([0, 0]);
  expect(await f.receipts.get("release-workflow:" + workspaceId + ":" + workflow + ":" + id(9))).toBeUndefined();
});

it("keeps the ordinary Edge catalog transition on the shared client", async () => {
  const f = await fixture();
  f.catalog.mode = "catalog";
  f.catalog.targetRevision = "f".repeat(64);
  const input = { workspaceId, owner: "iFael", repository: workspaceId, workflow: stageWorkflow,
    expectedMainSha: mainSha, operationId: id(9), mode: "dispatch" as const };
  const result = await LocalAgent.prototype.githubWorkflowOperation.call(f.agent, githubWorkflowOperationInputSchema.parse(input), { ownerScope });
  expect(result.status).toBe("outcome_unknown"); // Ordinary main-ref sentinel stops the simulated request.
  expect([f.state.ordinary, f.posts.length]).toEqual([1, 0]);
});

it.each(["id", "token", "policy", "principal", "reload"])("rejects a changed %s between stage and activation", async fault => {
  const f = await fixture();
  const record = await f.before(true);
  if (fault === "id") f.issuance.issuanceId = id(83);
  if (fault === "token") f.issuance.token += "x";
  if (fault === "policy") f.witness.policySha256 = f.allowed.get(id(3))!.policySha256 = "e".repeat(64);
  if (fault === "principal") f.witness.actorId = "61";
  if (fault === "reload") {
    const replacement = await bindScopedInstallation(recoveryPurpose, f.enrollment.enrollmentId,
      async () => f.enrollment, async () => f.issuance, f.issuance.issuanceId = id(83));
    Object.assign(f.route.authority, { binding: replacement });
  }
  expect(await f.recover(record)).toMatchObject({ step: "edge_activate", status: "failed" });
  expect(f.methods.filter(m => m === "POST")).toHaveLength(1);
  expect([f.state.ordinary, f.posts.length]).toEqual([0, 1]);
});

it.each([false, true])("resumes a proven pre-reservation rejection on the same identity, activate %s", async activate => {
  const f = await fixture();
  const key = activate ? "activate" : "stage";
  const op = id(activate ? 3 : 2);
  const approval = f.allowed.get(op)!;
  f.allowed.delete(op);
  const first = await f.start();
  expect(first.status).toBe("failed");
  expect(first.data[key]).toEqual({ operationId: op, pendingAdmission: true });
  expect(await f.receipts.get((activate ? f.second : f.first).idempotencyKey)).toBeUndefined();
  const read = await f.agent.mcpUpdate({ action: "read", workspaceId, updateId: f.updateId }, { ownerScope });
  expect(read.update?.workflows[key]).toEqual({ operationId: op });
  expect(JSON.stringify(read)).not.toMatch(/pendingAdmission|issuanceId|policySha256/);
  f.allowed.set(op, approval);
  await f.agent.mcpUpdate({ action: "resume", workspaceId, updateId: f.updateId }, { ownerScope });
  const resumed = await f.updates.settled(f.updateId);
  expect(resumed.status).toBe("succeeded");
  expect(f.posts.map(x => x.inputs.operation_id)).toEqual([id(2), id(3)]);
  expect(f.state.ordinary).toBe(0);
});

it("never promotes a reserved protected receipt on the strength of a matching run", async () => {
  const f = await fixture();
  const staged = await f.before(true);
  staged.step = "edge_stage";
  const get = f.receipts.get.bind(f.receipts);
  jest.spyOn(f.receipts, "get").mockImplementation(async key => {
    const receipt = await get(key);
    return receipt && { ...receipt, state: "reserved" as const };
  });
  const executing = jest.spyOn(f.receipts, "markExecuting");
  const completed = jest.spyOn(f.receipts, "markCompleted");
  const start = f.methods.length;
  expect(await f.recover(staged)).toMatchObject({ status: "failed", step: "edge_stage",
    error: { code: "WORKFLOW_TIMEOUT" } });
  expect(executing).not.toHaveBeenCalled();
  expect(completed).not.toHaveBeenCalled();
  expect(f.methods.slice(start)).toEqual([]);
});

it("rechecks the stage run after activation admission and before transport", async () => {
  const f = await fixture();
  const record = await f.before(true);
  const executing = f.receipts.markExecuting.bind(f.receipts);
  jest.spyOn(f.receipts, "markExecuting").mockImplementation(async identity => {
    const receipt = await executing(identity);
    f.runs.get(stageWorkflow)!.run_attempt = 2;
    return receipt;
  });
  expect(await f.recover(record)).toMatchObject({ step: "edge_activate", status: "failed" });
  expect(f.methods.filter(m => m === "POST")).toHaveLength(1);
  expect([f.state.ordinary, f.posts.length]).toEqual([0, 1]);
});

it.each(["reader", "actor", "issuance"])("bounds a stalled %s and prevents late dispatch", async stalled => {
  const f = await fixture();
  const record = await f.before(false);
  const authority = f.route.authority;
  let unblock!: () => void;
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  if (stalled === "reader") {
    const read = authority.read;
    jest.spyOn(authority, "read").mockImplementation(async op => { await blocked; return read(op); });
  } else if (stalled === "actor") {
    jest.spyOn(authority, "actor").mockImplementation(async () => { await blocked; return f.witness; });
  } else {
    const get = authority.binding.installation.getCredential;
    jest.spyOn(authority.binding.installation, "getCredential")
      .mockImplementation(async context => { await blocked; return get(context); });
  }
  const beforeReserve = jest.fn(async () => undefined);
  jest.useFakeTimers();
  try {
    const pending = f.port.dispatch({ ...record.data.preservation!, workflow: stageWorkflow, ownerScope,
      operationId: id(2), beforeReserve });
    const failed = expect(pending).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });
    await jest.advanceTimersByTimeAsync(30_001);
    await failed;
    unblock();
    await jest.advanceTimersByTimeAsync(1);
    expect(beforeReserve).not.toHaveBeenCalled();
    expect(f.methods.filter(m => m === "POST")).toEqual([]);
    expect(f.state.ordinary).toBe(0);
  } finally {
    unblock();
    jest.useRealTimers();
  }
});

it.each(["elapsed", "revoked", "authority"])("checks %s after the last credential read", async fault => {
  const f = await fixture();
  const record = await f.before(false);
  const authority = f.route.authority;
  const get = authority.binding.installation.getCredential;
  f.state.afterDecision = () => {
    jest.spyOn(authority.binding.installation, "getCredential").mockImplementationOnce(async context => {
      const selected = await get(context);
      queueMicrotask(() => {
        if (fault === "elapsed") jest.spyOn(Date, "now").mockReturnValue(Date.now() + 30_001);
        if (fault === "revoked") f.state.revoked = true;
        if (fault === "authority") Object.assign(f.route, { authority: { ...authority } });
      });
      return selected;
    });
  };
  expect(await f.recover(record)).toMatchObject({ status: "failed", step: "edge_stage" });
  expect(f.methods.filter(m => m === "POST")).toEqual([]);
  expect(f.state.ordinary).toBe(0);
});

// Feed the actual captured dispatch inputs into the two publisher parsers.
// Only the external metadata transport is synthetic. No secret values.
it.each(["observe", "placement"])("preserves the complete %s binding profile at both publisher entries", async profile => {
  const f = await fixture();
  expect((await f.start()).status).toBe("succeeded");
  const root = new URL("../../../../../", import.meta.url);
  const publisher = (name: string) => import(new URL("tooling/release/" + name + ".mjs", root).href);
  const stage = await publisher("stage-edge-cas-candidate");
  const activate = await publisher("activate-edge-catalog");
  const rollout = await publisher("edge-vm2-launch-rollout");
  const { inspectPublisherReadOnly } = await publisher("inspect-cloudflare-publisher-policy");
  const file = new URL("services/mcp-edge-gateway/wrangler.jsonc", root);
  const config = JSON.parse(await readFile(file, "utf8"));
  const env = (inputs: Record<string, string>) => ({
    EDGE_VM2_ROLLOUT_LANE: inputs.vm2_rollout_lane, EXPECTED_ACTIVE_VERSION_ID: inputs.expected_active_version_id,
    EXPECTED_ACTIVE_DEPLOYMENT_ID: inputs.expected_active_deployment_id,
    MCP_VM2_AUTOMATION_BOOTSTRAP_ENABLED: "true", MCP_VM2_NATIVE_ROTATION_OIDC_ACTOR_IDS: "60",
    MCP_VM2_NATIVE_ROTATION_OIDC_SUBJECT: "repo:iFael/mcp-access-stack:environment:public-release",
    MCP_VM2_NATIVE_ROTATION_ENV_NODE_ID: "EN_fixture", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    CLOUDFLARE_API_TOKEN: "synthetic-only",
  });
  const first = f.posts[0]!.inputs;
  const second = f.posts[1]!.inputs;
  const input = stage.parseInput("before", { ...env(first), EXPECTED_CONTRACT_REVISION: first.expected_contract_revision,
    RUNNER_TEMP: os.tmpdir() });
  const deployment = activate.parseInput({ ...env(second), STAGED_VERSION_ID: id(22),
    EDGE_CATALOG_OPERATION_ID: second.operation_id, EDGE_CATALOG_STAGE_OPERATION_ID: first.operation_id,
    EDGE_CATALOG_STAGE_RUN_ID: second.stage_run_id, GITHUB_RUN_ID: "10102", GITHUB_RUN_ATTEMPT: "1",
    VM2_STAGE_AUTOMATION_SHA256: rollout.vm2AutomationCommitment(input.vm2Automation) }, "deploy");
  expect(input).toMatchObject({ vm2Lane: recoveryPurpose, vm2Rotation: false, expectedRevision: revision });
  expect(deployment).toMatchObject({ vm2Lane: recoveryPurpose, vm2Rotation: false, stageOperationId: id(2),
    operationId: id(3), stageRunId: "10101", deployment: input.expectedDeployment,
    activeVersion: input.expectedVersion, vm2Automation: input.vm2Automation });
  const source = rollout.guardedVm2LaunchConfig(config, fileURLToPath(file), "recovery-" + profile,
    false, input.vm2Automation);
  const preserved = stage.stagePublisherConfig(config, input, { recoveryPreserveState: profile });
  expect(preserved).toEqual(source);
  expect(Object.keys(preserved.vars)).toHaveLength(21);
  expect(preserved.services).toEqual([{ binding: "MCP_VM2_LAUNCH_SIGNER", service: "mcp-vm2-launch-signer" }]);
  expect(preserved.secrets.required).toHaveLength(profile === "observe" ? 11 : 12);
  const bindings: Record<string, Mutable> = {
    MCP_SESSION: { type: "durable_object_namespace", class_name: "McpSession", namespace_id: "a".repeat(32) },
  };
  for (const [name, text] of Object.entries(source.vars)) bindings[name] = { type: "plain_text", text };
  for (const name of source.secrets.required) bindings[name] = { type: "secret_text" };
  for (const { binding, service } of source.services) bindings[binding] = { type: "service", service };
  const args = [deployment.vm2Lane, deployment.vm2Rotation, deployment.vm2Automation];
  expect(rollout.observeVm2LaunchSourceBindings(bindings, ...args)).toBe("ready");
  expect(rollout.observeVm2LaunchBindingDelta(bindings, structuredClone(bindings), ...args)).toBe("unchanged");
  const missing = { ...bindings };
  delete missing.MCP_VM2_LAUNCH_SIGNER;
  expect(rollout.observeVm2LaunchSourceBindings(missing, ...args)).not.toBe("ready");
  expect(rollout.observeVm2LaunchBindingDelta(bindings, missing, ...args)).not.toBe("unchanged");

  const inspect = () => inspectPublisherReadOnly({ accountId: input.accountId, token: input.token,
    deploymentId: input.expectedDeployment, versionId: input.expectedVersion, vars: preserved.vars,
    requiredSecrets: preserved.secrets.required }, async (url: string, init: RequestInit) => {
    expect(init.method).toBe("GET");
    const ok = (result: object) => Response.json({ success: true, result });
    if (url.endsWith("/deployments")) return ok({ deployments: [{ id: input.expectedDeployment,
      versions: [{ version_id: input.expectedVersion, percentage: 100 }] }] });
    if (url.endsWith("/user/tokens/verify")) return new Response(null, { status: 403 });
    if (url.endsWith("/tokens/verify")) return ok({ id: "e".repeat(32), status: "active" });
    if (url.endsWith("/tokens/" + "e".repeat(32))) return new Response(null, { status: 403 });
    if (url.endsWith("/services/mcp-access-stack")) return ok({ default_environment: { script: { migration_tag: "v1" } } });
    if (url.endsWith("/settings")) return ok({ bindings: Object.entries(bindings).map(([name, item]) => ({ name, ...item })) });
    throw Error("Unexpected publisher read");
  });
  const requirePublisher = (report: unknown) =>
    stage.requirePublisherPrerequisites(report, input.expectedDeployment, input.expectedVersion);
  expect(requirePublisher(await inspect())).toBe(true);
  delete bindings[source.secrets.required.at(-1)];
  const incomplete = await inspect();
  expect(() => requirePublisher(incomplete)).toThrow("PUBLISHER_PRECONDITION_UNVERIFIED");
  expect(() => stage.stagePublisherConfig(config, input, {})).toThrow("VM2_BASELINE_UNVERIFIED");
});

for (const activate of [false, true]) {
  it.each(["main", "health"])("rechecks %s after the last decision, activate " + activate, async fault => {
    const f = await fixture();
    const record = await f.before(activate);
    f.state.afterDecision = () => {
      if (fault === "main") f.state.head = "d".repeat(40);
      else f.state.health.connectorReady = false;
    };
    expect(await f.recover(record)).toMatchObject({ status: "failed", step: activate ? "edge_activate" : "edge_stage" });
    expect(f.methods.filter(m => m === "POST")).toHaveLength(Number(activate));
    expect([f.state.ordinary, f.posts.length]).toEqual([0, Number(activate)]);
  });
}

it("settles an in-flight admission write before persisting the timeout", async () => {
  const f = await fixture();
  const order: string[] = [];
  let reached!: () => void;
  let unblock!: () => void;
  let finish!: () => void;
  let saved!: () => void;
  const writing = new Promise<void>(resolve => { reached = resolve; });
  const delayed = new Promise<void>(resolve => { unblock = resolve; });
  const stopped = new Promise<void>(resolve => { finish = resolve; });
  const persisted = new Promise<void>(resolve => { saved = resolve; });
  f.port.finished = () => { order.push("terminal"); finish(); };
  const dispatch = f.port.dispatch;
  f.port.dispatch = async call => {
    jest.useFakeTimers();
    try {
      return await dispatch({ ...call, beforeReserve: async () => {
        reached();
        await delayed;
        await call.beforeReserve!();
        order.push("written");
        saved();
      } });
    } finally { order.push("returned"); }
  };
  try {
    await f.agent.mcpUpdate({ action: "start", workspaceId, expectedMainSha: mainSha }, { ownerScope });
    await writing;
    await jest.advanceTimersByTimeAsync(30_001);
  } finally {
    jest.useRealTimers();
    unblock();
  }
  await Promise.all([persisted, stopped]);
  expect(order).toEqual(["written", "returned", "terminal"]);
  expect(await f.updates.settled(f.updateId)).toMatchObject({ status: "failed", step: "edge_stage" });
  expect(await f.receipts.get(f.first.idempotencyKey)).toBeUndefined();
  expect(f.methods.filter(m => m === "POST")).toEqual([]);
});

it("uses the same durable receipt namespace across a restart between the two steps", async () => {
  const f = await fixture();
  const workspace = await mkdtemp(path.join(os.tmpdir(), "edge-workspace-"));
  dirs.push(workspace);
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), "edge-receipts-"));
  dirs.push(stateRoot);
  const reopen = () => new FileMutationReceiptStore(workspace, { workspaceId, stateRoot });
  Object.assign(f.agent, { injectedMutationReceiptStore: reopen() });
  f.state.lost = true;
  const record = await f.before(true);
  const reopened = reopen();
  expect(await reopened.get(f.first.idempotencyKey)).toMatchObject({ identity: f.first, state: "completed" });
  Object.assign(f.agent, { injectedMutationReceiptStore: reopened });
  expect(await f.recover(record)).toMatchObject({ status: "succeeded" });
  const persisted = reopen();
  for (const identity of [f.first, f.second]) {
    expect(await persisted.get(identity.idempotencyKey)).toMatchObject({ identity, state: "completed" });
  }
  expect(f.posts.map(x => x.inputs.operation_id)).toEqual([id(2), id(3)]);
  expect(f.state.ordinary).toBe(0);
});

it.each(["omitted", "native", "launch", "acquire", "pin", "sha", "operation"])(
  "rejects dispatch adapter drift before transport: %s", async fault => {
    const f = await fixture();
    const client = await preparePreservation({ authority: f.route.authority, snapshot: snapshotOf(f.route),
      live: () => true, deadlineMs: Date.now() + 30_000, verifyHealth: async () => undefined },
      f.stageRequest, "dispatch", { ownerScope }, f.receipts);
    await f.receipts.reserve(f.first);
    await f.receipts.markExecuting(f.first);
    const wire: Record<string, string> = { operation_id: id(2), vm2_rollout_lane: recoveryPurpose,
      expected_active_deployment_id: id(20), expected_active_version_id: id(21), expected_contract_revision: revision };
    if (fault === "omitted") delete wire.vm2_rollout_lane;
    if (fault === "native" || fault === "launch") wire.vm2_rollout_lane = fault;
    if (fault === "acquire") wire.vm2_acquire_only = "true";
    if (fault === "pin") wire.expected_active_version_id = id(92);
    if (fault === "operation") wire.operation_id = id(91);
    await expect(client.dispatchWorkflow("iFael", workspaceId, stageWorkflow,
      fault === "sha" ? "d".repeat(40) : mainSha, wire, { ownerScope })).rejects.toThrow();
    expect(f.methods.filter(m => m === "POST")).toEqual([]);
  });

it("keeps an unrelated host target out of a normal catalog update through mcp_update", async () => {
  const f = await fixture();
  f.catalog.mode = "catalog";
  f.catalog.targetRevision = "f".repeat(64);
  Object.assign(f.route.target, { expectedMainSha: "d".repeat(40) });
  const sent = new Map<string, string>();
  const ordinary = await (f.agent as unknown as {
    getGitHubWorkflowApiClient(): Promise<object>;
  }).getGitHubWorkflowApiClient();
  Object.assign(f.agent, { getGitHubWorkflowApiClient: async () => ({
    ...ordinary,
    getMainRef: async () => ({ ref: "refs/heads/main", object: { type: "commit", sha: mainSha } }),
    dispatchWorkflow: async (_owner: string, _repo: string, workflow: string, sha: string, inputs: Record<string, string>) => {
      expect(sha).toBe(mainSha);
      expect(inputs).toEqual(workflow === stageWorkflow ? { operation_id: id(2) } :
        { operation_id: id(3), stage_run_id: "10101" });
      sent.set(workflow, inputs.operation_id!);
      if (workflow === activationWorkflow) f.state.health.candidateContractRevision = f.catalog.targetRevision;
    },
    getWorkflowRuns: async (_owner: string, _repo: string, workflow: string) => {
      if (!sent.has(workflow)) return { total_count: 0, workflow_runs: [] };
      const stage = workflow === stageWorkflow;
      return { total_count: 1, workflow_runs: [{ id: stage ? 10101 : 10102, workflow_id: stage ? 71 : 72,
        display_title: (stage ? "mcp-edge-stage-" : "mcp-edge-catalog-") + sent.get(workflow),
        head_sha: mainSha, event: "workflow_dispatch", run_attempt: 1, status: "completed", conclusion: "success" }] };
    },
  }) });
  const promote = f.port.promote;
  f.port.promote = async (...args) => {
    const next = f.catalog.targetRevision;
    f.state.health = { expectedContractRevision: next, activeContractRevision: next,
      runtime: { toolCount: 151, catalogContractRevision: next, connectorInstanceId: "updated" } };
    return promote(...args);
  };
  const result = await f.start();
  expect(result).toMatchObject({ status: "succeeded" });
  expect(result.data.preservation).toBeUndefined();
  expect([...sent]).toEqual([[stageWorkflow, id(2)], [activationWorkflow, id(3)]]);
  expect(f.methods).toEqual([]);
});
