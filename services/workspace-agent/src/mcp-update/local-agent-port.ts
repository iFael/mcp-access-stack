import { AppError } from "@vs-code-gpt/shared";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type { LocalAgent } from "../local-agent.js";
import { activationWorkflow, assertPreservation, matchesSnapshot, snapshotOf, stageWorkflow, withinPreservationDeadline,
  type PreservationContext, type PreservationRoute } from "../source-control/github-preservation.js";
import type { McpUpdatePort, McpUpdateRecord, McpUpdateWorkflowCall } from "./mcp-update-runner.js";
import type { CutoverReceipt, ReleaseInstallPort } from "./release-install.js";

const WORKSPACE_ID = "mcp-access-stack";
const REPOSITORY = { owner: "iFael", repository: "mcp-access-stack" } as const;

export interface LocalAgentMcpUpdateCallbacks {
  /** Resolve the current trusted host binding on every call, including after policy reloads. */
  preservation?: (mainSha: string) => PreservationRoute | undefined;
  progress?: McpUpdatePort["progress"];
  finished?: (record: McpUpdateRecord) => void;
  requestCompanionUpdate: McpUpdatePort["requestCompanionUpdate"];
}

/**
 * Each step of an update is the typed operation an agent would call on the
 * execution node, through whichever LocalAgent the current policy built:
 * never a stale one, so a policy reload does not keep an old generation alive.
 */
export function createLocalAgentMcpUpdatePort(agent: () => LocalAgent, callbacks: LocalAgentMcpUpdateCallbacks): McpUpdatePort {
  const workspaceId = WORKSPACE_ID;
  const routeFor = (sha: string) => {
    const route = callbacks.preservation?.(sha);
    return route?.target.expectedMainSha === sha ? route : undefined;
  };
  const workflow = (mode: "dispatch" | "reconcile") => async (request: McpUpdateWorkflowCall) => {
    const { ownerScope, vm2RolloutLane, stageOperationId, enrollmentDigest, beforeReserve, verifyHealth, ...call } = request;
    const current = agent();
    const edge = call.workflow === stageWorkflow || call.workflow === activationWorkflow;
    const route = edge ? routeFor(call.expectedMainSha) : undefined;
    const args = { ...call, workspaceId, ...REPOSITORY, mode };
    const context = ownerScope === undefined ? {} : { ownerScope };
    let result;
    if (route || vm2RolloutLane !== undefined || stageOperationId !== undefined || enrollmentDigest !== undefined || beforeReserve || verifyHealth ||
        call.expectedActiveVersionId !== undefined || call.expectedActiveDeploymentId !== undefined ||
        call.expectedContractRevision !== undefined) {
      if (!route?.authority || vm2RolloutLane !== "recovery-preserve" || !ownerScope) {
        throw new AppError("CAPABILITY_UNSUPPORTED", "Edge preservation authority unavailable.");
      }
      const snapshot = snapshotOf(route);
      if (snapshot.enrollmentDigest !== enrollmentDigest) {
        throw new AppError("CAPABILITY_UNSUPPORTED", "Edge preservation enrollment changed.");
      }
      const { authority } = route;
      let writing: Promise<void> | undefined;
      try {
        result = await withinPreservationDeadline(context, async (active, deadlineMs) => {
          const bound: PreservationContext = {
            authority, snapshot, deadlineMs,
            ...(beforeReserve === undefined ? {} : { beforeReserve: () => writing = beforeReserve() }),
            ...(verifyHealth === undefined ? {} : { verifyHealth }),
            ...(stageOperationId === undefined ? {} : { stageOperationId }),
            live: () => {
              const latest = routeFor(call.expectedMainSha);
              return !active.signal?.aborted && Date.now() < deadlineMs && agent() === current &&
                latest?.authority === authority && matchesSnapshot(snapshotOf(latest), snapshot);
            },
          };
          const guarded = { ...args, vm2RolloutLane } as const;
          assertPreservation(guarded, bound);
          return current.githubWorkflowOperation(guarded, active, bound);
        });
      } finally {
        // A deadline cancels admission, never a durable write already begun.
        // Let it settle before the runner can persist a terminal failure.
        if (writing) await writing;
      }
    } else {
      if (edge && (await current.readEdgeCatalogRollout(call.expectedMainSha)).requiresGuardedEdge) {
        throw new AppError("CAPABILITY_UNSUPPORTED", "Guarded Edge update cannot use ordinary dispatch.");
      }
      result = await current.githubWorkflowOperation(args, context);
    }
    return result.status === "observed"
      ? { status: "observed" as const, runId: result.runId, state: result.state, conclusion: result.conclusion }
      : { status: result.status };
  };
  return {
    preservation(sha) {
      const host = routeFor(sha);
      return host?.authority ? snapshotOf(host) : undefined;
    },
    mainHead: () => agent().releaseReadGitHubMainHead({ workspaceId, ...REPOSITORY }),
    tagCommit: async (tag) => {
      const refs = await agent().githubRead({ workspaceId, ...REPOSITORY, kind: "refs",
        refType: "tags", prefix: tag, page: 1, perPage: 100 });
      if (refs.nextPage !== undefined) {
        throw new AppError("INTERNAL_ERROR", "GitHub tag inventory is incomplete.");
      }
      const exact = refs.items.filter((entry) => entry.ref === `refs/tags/${tag}`);
      if (exact.length === 0) return null;
      if (exact.length !== 1 || exact[0]?.type !== "commit" || typeof exact[0]?.sha !== "string" ||
          !/^[a-f0-9]{40}$/u.test(exact[0].sha)) {
        throw new AppError("INTERNAL_ERROR", "GitHub tag ref is not a verified commit.");
      }
      return exact[0].sha;
    },
    checks: async (commitSha) => {
      const checks = await agent().githubGetCommitChecks({ workspaceId, ...REPOSITORY, commitSha });
      if (checks.failingCount > 0) return "failed";
      return checks.allCompleted && checks.passed && !checks.truncated ? "passed" : "pending";
    },
    rolloutTarget: (sha) => agent().readEdgeCatalogRollout(sha),
    health: async (origin) => {
      const response = await agent().httpGet({ workspaceId, url: `${origin}/health` });
      const text = response.bodyEncoding === "base64" ? Buffer.from(response.body, "base64").toString("utf8") : response.body;
      const body = JSON.parse(text) as {
        activeContractRevision?: unknown;
        expectedContractRevision?: unknown;
        candidateContractRevision?: unknown;
        service?: unknown;
        status?: unknown;
        controlPlaneReady?: unknown;
        executionPlaneReady?: unknown;
        connectorReady?: unknown;
        contractCompatible?: unknown;
        runtime?: { toolCount?: unknown; connectorInstanceId?: unknown; catalogContractRevision?: unknown };
      };
      if (response.status !== 200 || typeof body.activeContractRevision !== "string" ||
          (body.candidateContractRevision != null && typeof body.candidateContractRevision !== "string")) {
        throw new AppError("INTERNAL_ERROR", `The Edge /health answered ${response.status}.`);
      }
      return {
        activeContractRevision: body.activeContractRevision,
        ...(typeof body.expectedContractRevision === "string" ? { expectedContractRevision: body.expectedContractRevision } : {}),
        ...(typeof body.runtime?.catalogContractRevision === "string" ? { runtimeContractRevision: body.runtime.catalogContractRevision } : {}),
        ready: body.service === "mcp-edge-gateway" && body.status === "ok" && body.candidateContractRevision !== null &&
          body.controlPlaneReady === true && body.executionPlaneReady === true &&
          body.connectorReady === true && body.contractCompatible === true,
        candidateContractRevision: typeof body.candidateContractRevision === "string" ? body.candidateContractRevision : null,
        toolCount: typeof body.runtime?.toolCount === "number" ? body.runtime.toolCount : null,
        connectorInstanceId: typeof body.runtime?.connectorInstanceId === "string" ? body.runtime.connectorInstanceId : null,
      };
    },
    canRecoverEdgeActivation: async (runId) => {
      const jobs = await agent().githubRead({ workspaceId, ...REPOSITORY, kind: "run_jobs", runId, page: 1, perPage: 100 });
      if (jobs.nextPage !== undefined) return false;
      const preflight = jobs.items.filter(job => job.name === "preflight");
      const publish = jobs.items.filter(job => job.name === "publish");
      // The recovery workflow independently verifies the successful deployment
      // step, exact version and deployment IDs, SHA, and Cloudflare CAS.
      return preflight.length === 1 && preflight[0]?.status === "completed" &&
        preflight[0]?.conclusion === "success" && publish.length === 1 &&
        publish[0]?.status === "completed" && publish[0]?.conclusion === "failure" &&
        Array.isArray(publish[0]?.failedSteps) && publish[0].failedSteps.length === 1 &&
        publish[0].failedSteps[0] === "ONE authenticated candidate preparation after verified deployment";
    },
    ...createLocalAgentReleasePort(agent, workspaceId),
    dispatch: workflow("dispatch"),
    reconcile: workflow("reconcile"),
    ciRun: async (headSha) => {
      const runs = await agent().githubRead({ workspaceId, ...REPOSITORY, kind: "workflow_runs", workflow: "ci.yml",
        headSha, branch: "main", event: "push", page: 1, perPage: 100 });
      const ids = runs.items.filter(run => run.headSha === headSha && run.headBranch === "main" &&
        run.event === "push" && run.workflowPath === ".github/workflows/ci.yml" &&
        run.status === "completed" && run.conclusion === "success")
        .map(run => run.id).filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0);
      return ids.length === 0 ? null : Math.max(...ids);
    },
    companionReleased: async (tag) => {
      const releases = await agent().githubRead({ workspaceId, ...REPOSITORY, kind: "releases", page: 1, perPage: 100 });
      const release = releases.items.find((item) => item.tag === tag && item.draft === false);
      const assets = Array.isArray(release?.assets) ? release.assets : [];
      const archive = `${tag}-windows-x64.zip`;
      return [archive, `${archive}.sha256`].every((name) => assets.some((asset) => asset.startsWith(`${name} (`)));
    },
    requestCompanionUpdate: callbacks.requestCompanionUpdate,
    ...(callbacks.progress === undefined ? {} : { progress: callbacks.progress }),
    ...(callbacks.finished === undefined ? {} : { finished: callbacks.finished }),
  };
}

/** prepare_release and promote_release in one workspace of the current LocalAgent, as an agent would call them. */
export function createLocalAgentReleasePort(agent: () => LocalAgent, workspaceId: string, platform = process.platform): ReleaseInstallPort {
  const local = platform === "win32";
  const unknown = (message: string) => new AppError("EXECUTION_OUTCOME_UNKNOWN", message);
  const boundedJson = async (file: string): Promise<Record<string, unknown> | null> => {
    let info;
    try { info = await lstat(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (!info.isFile() || info.size > 65_536) throw unknown("Cutover evidence is not a bounded regular file.");
    let value: unknown;
    try { value = JSON.parse(await readFile(file, "utf8")); }
    catch { throw unknown("Cutover evidence is not readable JSON."); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw unknown("Cutover evidence is invalid.");
    return value as Record<string, unknown>;
  };
  const observe = async (receipt: CutoverReceipt) => {
    if ((!local && workspaceId !== WORKSPACE_ID) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(receipt.requestId)) {
      throw unknown("Invalid cutover receipt identity.");
    }
    const installed = await agent().getReleaseState({ workspaceId });
    if (path.resolve(installed.installationRoot) !== path.resolve(receipt.installationRoot)) {
      throw unknown("Cutover installation root changed since handoff.");
    }
    const stateRoot = local
      ? path.resolve(process.env.MCP_V3_STATE_ROOT?.trim() || path.dirname(installed.installationRoot))
      : path.resolve(installed.installationRoot, "state");
    const operationId = receipt.requestId.replaceAll("-", "");
    const expectedPath = local
      ? path.join(stateRoot, "updates", `result-${operationId}.json`)
      : path.join(stateRoot, "linux-cutover-runs", receipt.requestId, "result.json");
    if (path.resolve(receipt.resultPath) !== expectedPath) throw unknown("Cutover result path does not match its handoff.");
    const result = await boundedJson(expectedPath);
    if (result === null) return null;
    if (local) {
      if (result.version !== 1 || result.operationId !== operationId || result.tag !== `v${receipt.releaseId}` ||
          !["running", "succeeded", "failed"].includes(String(result.status))) throw unknown("Windows cutover receipt is invalid.");
      if (result.status === "running") return null;
      // The request remains the ownership fence until the updater has finished.
      const pending = await boundedJson(path.join(stateRoot, "update-request.v1.json"));
      if (pending?.operationId === operationId) return null;
      return { installed, result, status: result.status === "succeeded" ? "passed" as const : "failed" as const,
        request: null, pending: pending !== null };
    }
    if (result.schemaVersion !== 1 || result.requestId !== receipt.requestId || result.releaseId !== receipt.releaseId ||
        (result.status !== "passed" && result.status !== "failed")) throw unknown("Oracle cutover terminal receipt is invalid.");
    return { installed, result, status: result.status === "passed" ? "passed" as const : "failed" as const,
      request: path.join(path.dirname(expectedPath), "request.json"), pending: false };
  };

  const cutoverFailureSummary = async (receipt: CutoverReceipt): Promise<string | null> => {
    const observed = await observe(receipt);
    if (!observed || observed.status !== "failed") return null;
    const result = observed.result;
    // Only known native pairs may cross the update reporting boundary. Never
    // forward raw exception text, stdout, paths or arbitrary receipt fields.
    const stages: ReadonlyArray<readonly [string, string]> = local ? [
      ["updater-bootstrap", "UPDATER_BOOTSTRAP_FAILED"],
      ["local-update-preflight", "LOCAL_UPDATE_PREFLIGHT_FAILED"],
      ["local-prepare", "LOCAL_PREPARE_FAILED"],
      ["local-cutover", "LOCAL_CUTOVER_FAILED"],
    ] : [
      ["preflight-health", "EDGE_HEALTH_FAILED"],
      ["handover-health", "HANDOVER_HEALTH_FAILED"],
      ["contract-promotion", "CONTRACT_PROMOTION_FAILED"],
      ["local-cutover", "LOCAL_CUTOVER_FAILED"],
      ["post-cutover-health", "CUTOVER_POST_HEALTH_FAILED"],
    ];
    const pair = stages.find(([stage, code]) => stage === result.failureStage && code === result.failureCode);
    const recovery = result.recoveryVerified === true ? "verified" : result.recoveryVerified === false ? "unverified" : "unknown";
    const fields = [`stage=${pair?.[0] ?? "unknown"}`, `failureCode=${pair?.[1] ?? "unknown"}`, `recovery=${recovery}`];
    if (!local && result.contractRollback && typeof result.contractRollback === "object") {
      const status = (result.contractRollback as Record<string, unknown>).status;
      if (typeof status === "string" && ["not-attempted", "rolled-back", "reconciled", "failed"].includes(status)) {
        fields.push(`contractRollback=${status}`);
      }
    }
    return fields.join("; ");
  };

  const confirmation = (value: { confirmationId?: string | undefined; reasons?: string[] | undefined; expiresAt?: string | undefined }) => {
    if (value.confirmationId === undefined) throw new AppError("INTERNAL_ERROR", "A confirmation without a confirmationId.");
    return { status: "confirmation_required" as const, confirmationId: value.confirmationId, reasons: value.reasons ?? [], expiresAt: value.expiresAt ?? "" };
  };
  return {
    releaseState: async () => {
      const { state } = await agent().getReleaseState({ workspaceId });
      return { active: state.active?.releaseId ?? null, candidate: state.candidate?.releaseId ?? null };
    },
    // As the user who asked for the update, so they can read the task it starts (and are woken about) themselves.
    prepare: async (tag, confirmationId, ownerScope) => {
      const result = await agent().prepareRelease({ workspaceId, tag, ...(confirmationId === undefined ? {} : { confirmationId }) },
        ownerScope === undefined ? {} : { ownerScope });
      if (result.status === "confirmation_required") return confirmation(result);
      if (result.task === undefined) throw new AppError("INTERNAL_ERROR", "prepare_release started no task.");
      return { status: "started", taskId: result.task.id };
    },
    task: async (taskId, ownerScope) => {
      const { task } = await agent().getBackgroundTask({ workspaceId, id: taskId }, ownerScope === undefined ? {} : { ownerScope });
      if (task === null) throw new AppError("TASK_NOT_FOUND", `Background task ${taskId} is gone.`);
      return task.state === "succeeded" ? "succeeded" : task.state === "starting" || task.state === "running" ? "running" : "failed";
    },
    prepareFailureSummary: async (taskId, ownerScope) => {
      const { task } = await agent().getBackgroundTask({ workspaceId, id: taskId },
        ownerScope === undefined ? {} : { ownerScope });
      if (!task || task.id !== taskId || task.operation !== "prepare_release" || task.state !== "failed" ||
          task.result?.status !== "executed") return null;
      const { exitCode, timedOut, stderr } = task.result;
      // Report a fixed symptom classification, not an inferred security
      // vendor or raw stderr/paths/credentials from the private task.
      const nativeHash = local ? /MCP_HASH_DIAGNOSTIC code=(HASH_READ_ACCESS_DENIED|HASH_READ_FAILED) phase=(archive|distribution|release|attestation)(?![\w-])/u.exec(stderr) : null;
      const failureCode = timedOut ? "PREPARE_TIMEOUT" : nativeHash?.[1] ??
        (/Get-FileHash/iu.test(stderr) && /Access to the path/iu.test(stderr) && /is denied/iu.test(stderr)
          ? "HASH_READ_ACCESS_DENIED" : "unknown");
      const phase = !timedOut && nativeHash ? `; phase=${nativeHash[2]}` : "";
      return `exitCode=${Number.isSafeInteger(exitCode) ? exitCode : "unknown"}; failureCode=${failureCode}${phase}`;
    },
    promote: async (releaseId, confirmationId) => {
      const result = await agent().promoteRelease({ workspaceId, releaseId, ...(confirmationId === undefined ? {} : { confirmationId }) });
      if (result.status === "confirmation_required") return confirmation(result);
      const cutoverReceipt: CutoverReceipt = {
        releaseId: result.releaseId, requestId: result.requestId,
        installationRoot: result.installationRoot, resultPath: result.resultPath,
      };
      return { status: "handover_started", ...(workspaceId === WORKSPACE_ID || local ? { cutoverReceipt } : {}) };
    },
    requiresCutoverReceipt: workspaceId === WORKSPACE_ID || local,
    cutoverStatus: async (receipt) => (await observe(receipt))?.status ?? null,
    cutoverFailureSummary,
    canRetryCutover: async (receipt, activeBefore) => {
      const observed = await observe(receipt);
      if (!observed || observed.status !== "failed" || observed.pending || observed.result.recoveryVerified !== true ||
          typeof observed.result.completedAt !== "string" || !Number.isFinite(Date.parse(observed.result.completedAt))) return false;
      const { state, stateSha256 } = observed.installed;
      if (!stateSha256 || !/^[a-f0-9]{64}$/u.test(stateSha256) || state.active?.releaseId !== activeBefore ||
          state.candidate?.releaseId !== receipt.releaseId) return false;
      if (local) return observed.result.beforeStateSha256 === stateSha256 &&
        observed.result.activeBefore === activeBefore && observed.result.candidateManifestSha256 === state.candidate.manifestSha256;
      const request = await boundedJson(observed.request!);
      return request !== null && request.schemaVersion === 1 && request.requestId === receipt.requestId &&
        request.releaseId === receipt.releaseId && request.installationRoot === receipt.installationRoot &&
        request.expectedStateSha256 === stateSha256 && request.candidateManifestSha256 === state.candidate.manifestSha256;
    },
  };
}
