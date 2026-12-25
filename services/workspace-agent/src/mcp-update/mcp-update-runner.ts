import { randomUUID } from "node:crypto";
import { AppError, isOracleOnlyReleaseTag } from "@vs-code-gpt/shared";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { matchesSnapshot, type PreservationSnapshot } from "../source-control/github-preservation.js";
import type { CompanionUpdateRequest, CompanionUpdateStatus } from "./companion-update-runner.js";
import {
  prepareOnce,
  promoteOnce,
  releaseIdOf,
  saveRecord,
  StopUpdate,
  type ReleaseConfirmation,
  type ReleaseInstallContext,
  type ReleaseInstallData,
  type ReleaseInstallPort,
} from "./release-install.js";

// Publishes MAIN to the execution node: the Edge rollout when required,
// the tag and distribution for the admitted release topology, then Oracle
// prepare and promote. Only legacy Connector topology publishes and installs
// the Windows companion via the Edge. Each
// step is the same typed operation an agent would call, in a fixed order,
// with the same one-shot rules: a POST is never repeated for an uncertain
// receipt; interrupted dispatch admission is reconciled with the same identity,
// and prepare is retried only after a verified terminal
// failure on explicit resume. Any surprise stops the update for the agent.
// The record is written before each effect so a new process can resume it.

export const MCP_UPDATE_STEPS = [
  "precheck",
  "edge_stage",
  "edge_activate",
  "connector_tag",
  "connector_release",
  "oracle_prepare",
  "oracle_promote",
  "oracle_verify",
  "companion_release",
  "windows_prepare",
  "windows_promote",
] as const;
export type McpUpdateStep = (typeof MCP_UPDATE_STEPS)[number];

const STEP_TEXT: Record<McpUpdateStep, string> = {
  precheck: "Pré-checagem: CI da MAIN, estado da Oracle e do Edge",
  edge_stage: "Catálogo do Edge: stage",
  edge_activate: "Catálogo do Edge: activate",
  connector_tag: "Tag do conector",
  connector_release: "Build e release assinada do conector",
  oracle_prepare: "Prepare na Oracle",
  oracle_promote: "Promote na Oracle",
  oracle_verify: "Conferência da Oracle e do /health",
  companion_release: "Build e release do companion Windows",
  windows_prepare: "Prepare no Windows",
  windows_promote: "Promote no Windows (a tarefa de 5 minutos aplica a troca)",
};

// The workflow each step runs, whose GitHub page the card links to.
const STEP_RUN: Partial<Record<McpUpdateStep, "stage" | "activate" | "bootstrap" | "release" | "companion">> = {
  edge_stage: "stage",
  edge_activate: "activate",
  connector_tag: "bootstrap",
  connector_release: "release",
  companion_release: "companion",
};
const RUN_URL = "https://github.com/iFael/mcp-access-stack/actions/runs/";

const CONFIRMABLE_STEPS = ["oracle_prepare", "oracle_promote", "windows_prepare", "windows_promote"] as const;

export type McpUpdateStatus = "running" | "succeeded" | "failed" | "needs_confirmation";

export interface McpUpdateWorkflowRun {
  operationId: string;
  /** Cleared durably before receipt reservation. Absence never permits a retry. */
  pendingAdmission?: true;
  runId?: number;
}

export interface McpUpdateRecord {
  version: 1;
  updateId: string;
  workspaceId: string;
  mainSha: string;
  planId?: string;
  /** Who started it: the workflows it dispatches are theirs, as if they had called them. */
  ownerScope?: string;
  createdAt: string;
  updatedAt: string;
  status: McpUpdateStatus;
  step: McpUpdateStep;
  skipped: McpUpdateStep[];
  error?: { code: string; message: string };
  confirmation?: {
    step: (typeof CONFIRMABLE_STEPS)[number];
    confirmationId: string;
    reasons: string[];
    expiresAt: string;
  };
  data: ReleaseInstallData & {
    connectorInstanceBefore?: string;
    catalog?: EdgeRolloutTarget;
    preservation?: PreservationSnapshot;
    /** Successful push CI pinned before an Oracle-only release is dispatched. */
    oracleCiRunId?: number;
    stage?: McpUpdateWorkflowRun;
    activate?: McpUpdateWorkflowRun;
    /** The failed activation is preserved; recovery never deploys a Worker. */
    edgeActivationFailed?: boolean;
    edgeRecovery?: McpUpdateWorkflowRun;
    tag?: string;
    bootstrap?: McpUpdateWorkflowRun;
    release?: McpUpdateWorkflowRun;
    /** The successful push CI of MAIN that built the companion. */
    companionCiRunId?: number;
    companion?: McpUpdateWorkflowRun;
    companionTag?: string;
    /** Raised by each resume at a Windows step. */
    windowsAttempt?: number;
  };
}

export type McpUpdateWorkflow =
  | "edge-cas-candidate-stage.yml"
  | "edge-catalog-activate.yml"
  | "edge-catalog-recover-prepare.yml"
  | "release-tag-bootstrap.yml"
  | "release.yml"
  | "oracle-linux-only-distribution.yml"
  | "companion-only-distribution.yml";

export interface McpUpdateWorkflowCall {
  beforeReserve?: () => Promise<void>;
  verifyHealth?: () => Promise<void>;
  vm2RolloutLane?: "recovery-preserve";
  expectedActiveDeploymentId?: string;
  expectedActiveVersionId?: string;
  expectedContractRevision?: string;
  stageOperationId?: string;
  enrollmentDigest?: string;
  workflow: McpUpdateWorkflow;
  expectedMainSha: string;
  operationId: string;
  tag?: string;
  bootstrapOperationId?: string;
  stageRunId?: number;
  ciRunId?: number;
  ownerScope?: string;
}

export type McpUpdateWorkflowObservation =
  | { status: "submitted" | "outcome_unknown" }
  | { status: "observed"; runId: number; state: "queued" | "in_progress" | "completed"; conclusion: string | null };

export type McpUpdateConfirmation = ReleaseConfirmation;

export interface EdgeRolloutTarget {
  requiresGuardedEdge?: true;
  origin: string;
  previousRevision: string;
  targetRevision: string;
  targetToolCount: number;
  mode?: "catalog" | "code-only";
}

export interface McpUpdatePort extends ReleaseInstallPort {
  preservation?(mainSha: string): PreservationSnapshot | undefined;
  mainHead(): Promise<string>;
  checks(sha: string): Promise<"passed" | "pending" | "failed">;
  /** Exact immutable GitHub tag ref, or null when absent. Read failures must reject. */
  tagCommit(tag: string): Promise<string | null>;
  /** tooling/release/edge-catalog-rollout.json at that commit. */
  rolloutTarget(sha: string): Promise<EdgeRolloutTarget>;
  health(origin: string): Promise<{
    activeContractRevision: string;
    candidateContractRevision: string | null;
    toolCount: number | null;
    connectorInstanceId: string | null;
    expectedContractRevision?: string;
    runtimeContractRevision?: string;
    ready?: boolean;
  }>;
  /** Read-only preflight for the fixed no-deployment recovery workflow. */
  canRecoverEdgeActivation?(runId: number): Promise<boolean>;
  dispatch(call: McpUpdateWorkflowCall): Promise<McpUpdateWorkflowObservation>;
  reconcile(call: McpUpdateWorkflowCall): Promise<McpUpdateWorkflowObservation>;
  /** The successful push run of the CI workflow on that main commit, or null. */
  ciRun(sha: string): Promise<number | null>;
  /** That companion release is on GitHub with its archive and checksum. */
  companionReleased(tag: string): Promise<boolean>;
  /** Asks the user's companions, through the Edge, to install the Windows release; repeated while waiting. */
  requestCompanionUpdate(request: CompanionUpdateRequest): void;
  /** The plan card the agent opened, moved to the update's steps. */
  progress?(planId: string, title: string, steps: Array<{
    text: string;
    state: "done" | "doing" | "todo" | "failed" | "skipped";
    detail?: string;
    link?: string;
  }>, activity?: { status: "running" | "waiting" | "idle"; observedAt: string }): void;
  /** The update stopped: it succeeded, failed or waits for a confirmation. */
  finished?(record: McpUpdateRecord): void;
}

export interface McpUpdateRunnerOptions {
  stateDirectory: string;
  workspaceId: string;
  port: McpUpdatePort;
  now?: () => Date;
  newId?: () => string;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  /** How long a workflow, the CI or the promote may take before the update stops. */
  stepTimeoutMs?: number;
  /** How long the companions may stay silent before the update says none can install it. */
  companionAnswerMs?: number;
}

const SHA = /^[0-9a-f]{40}$/u;
const PLAN_ID = /^plan_[0-9a-f-]{36}$/u;
const UPDATE_FILE = /^upd_[0-9a-f-]{36}\.json$/u;
const CONNECTOR_RELEASE = /^(\d+)\.(\d+)\.(\d+)-beta\.(\d+)-connector\.(\d+)$/u;
const WINDOWS_STEPS = ["companion_release", "windows_prepare", "windows_promote"] as const;

function sameCodeOnlyHealth(health: Awaited<ReturnType<McpUpdatePort["health"]>>, catalog: EdgeRolloutTarget) {
  return health.ready === true && health.activeContractRevision === catalog.targetRevision &&
    health.expectedContractRevision === catalog.targetRevision && health.runtimeContractRevision === catalog.targetRevision &&
    health.candidateContractRevision === null && health.toolCount === catalog.targetToolCount;
}

function invalidPreservation(): never {
  throw new StopUpdate("EDGE_PRESERVATION_MISMATCH", "The approved Edge preservation intent changed.");
}

// A resumed update may predate the persisted guard or lose its host binding.
// Reclassify from the exact commit before honoring even a skipped Edge step.
async function edgePins(record: McpUpdateRecord, port: McpUpdatePort, stage: boolean) {
  const catalog = record.data.catalog;
  const original = await port.rolloutTarget(record.mainSha);
  const stored = record.data.preservation;
  const trusted = port.preservation?.(record.mainSha);
  if (!original.requiresGuardedEdge && !catalog?.requiresGuardedEdge &&
      trusted === undefined && stored === undefined) return {};
  if (!trusted || !stored || !matchesSnapshot(stored, trusted) || !record.ownerScope ||
      stored.expectedMainSha !== record.mainSha || catalog?.mode !== "code-only" ||
      original.mode !== catalog.mode || original.origin !== catalog.origin ||
      original.requiresGuardedEdge !== catalog.requiresGuardedEdge ||
      original.targetToolCount !== catalog.targetToolCount || original.targetRevision !== catalog.targetRevision ||
      original.previousRevision !== catalog.previousRevision || catalog.previousRevision !== catalog.targetRevision ||
      stored.expectedContractRevision !== catalog.targetRevision ||
      record.skipped.includes("edge_stage") || record.skipped.includes("edge_activate") ||
      (!stage && (!record.data.stage?.operationId || !record.data.stage.runId))) invalidPreservation();
  return {
    vm2RolloutLane: stored.vm2RolloutLane, enrollmentDigest: stored.enrollmentDigest,
    expectedActiveDeploymentId: stored.expectedActiveDeploymentId,
    expectedActiveVersionId: stored.expectedActiveVersionId,
    ...(stage ? { expectedContractRevision: stored.expectedContractRevision }
      : { stageOperationId: record.data.stage!.operationId }),
  };
}

function topology(release: string | null | undefined): "oracle" | "connector" {
  if (release && isOracleOnlyReleaseTag(`v${release}`)) return "oracle";
  if (release && CONNECTOR_RELEASE.test(release)) return "connector";
  throw new StopUpdate("UNEXPECTED_ACTIVE_RELEASE", `The active release ${release ?? "(none)"} has an unsupported topology.`);
}

export class McpUpdateRunner {
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollMs: number;
  private readonly stepTimeoutMs: number;
  private readonly companionAnswerMs: number;
  private readonly driving = new Set<string>();
  // The persistent connector has one runner shared by every policy generation.
  // Serialize the ledger check and admission, not the long-running rollout.
  private admission: Promise<void> = Promise.resolve();

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.admission.then(operation);
    this.admission = next.then(() => undefined, () => undefined);
    return next;
  }

  private async openUpdate(records?: McpUpdateRecord[]): Promise<McpUpdateRecord | undefined> {
    const open = (records ?? await this.list()).filter((record) => record.status === "running" || record.status === "needs_confirmation");
    if (open.length > 1) throw new StopUpdate("UPDATE_LEDGER_UNAVAILABLE", "Multiple active publications require reconciliation.");
    return open[0];
  }

  private busy(open: McpUpdateRecord, ownerScope?: string): never {
    const message = open.ownerScope === ownerScope
      ? `Update ${open.updateId} is ${open.status}; read the same update instead of starting another.`
      : "A publication is already active; reconcile before starting another.";
    throw new StopUpdate("UPDATE_IN_PROGRESS", message);
  }
  /** The latest answer of the companion for each update; it answers again whenever asked. */
  private readonly companionStatus = new Map<string, { status: CompanionUpdateStatus; observedAt: number }>();
  /** What the step in progress waits for, shown under it on the card; not kept across restarts. */
  private readonly waiting = new Map<string, { step: McpUpdateStep; detail: string; runId?: number; confirmed: boolean }>();

  constructor(private readonly options: McpUpdateRunnerOptions) {
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? randomUUID;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()));
    this.pollMs = options.pollMs ?? 20_000;
    this.stepTimeoutMs = options.stepTimeoutMs ?? 45 * 60_000;
    this.companionAnswerMs = options.companionAnswerMs ?? 10 * 60_000;
  }

  /** A companion's answer, relayed by the Edge. */
  observeCompanionUpdate(status: CompanionUpdateStatus): void {
    this.companionStatus.set(status.updateId, { status, observedAt: this.now().getTime() });
  }

  /** Picks up an update the previous process left running, usually across its own promote. */
  recover(): Promise<void> {
    return this.serialize(async () => {
      const open = await this.openUpdate();
      if (open?.status === "running") this.drive(open.updateId);
    });
  }

  start(input: { mainSha: string; planId?: string; ownerScope?: string }): Promise<McpUpdateRecord> {
    return this.serialize(() => this.admitStart(input));
  }

  private async admitStart(input: { mainSha: string; planId?: string; ownerScope?: string }): Promise<McpUpdateRecord> {
    if (!SHA.test(input.mainSha)) throw new StopUpdate("INVALID_ARGUMENT", "expectedMainSha must be a full commit SHA.");
    if (input.planId !== undefined && !PLAN_ID.test(input.planId)) throw new StopUpdate("INVALID_ARGUMENT", "planId must come from browser_progress.");
    const records = await this.list();
    const open = await this.openUpdate(records);
    if (open) {
      if (input.ownerScope !== undefined && open.ownerScope === input.ownerScope && open.mainSha === input.mainSha) return open;
      this.busy(open, input.ownerScope);
    }
    // A scoped retry of start is a lookup, even after the original operation
    // stopped. Failed updates retain their native resume/reconciliation rules.
    const prior = records.filter(record => record.mainSha === input.mainSha)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    if (prior && input.ownerScope !== undefined) {
      if (prior.ownerScope === input.ownerScope) return prior;
      throw new StopUpdate("UPDATE_ALREADY_EXISTS", "A publication for this exact MAIN already exists; reconcile with its owner.");
    }
    const at = this.now().toISOString();
    const record: McpUpdateRecord = {
      version: 1,
      updateId: `upd_${this.newId()}`,
      workspaceId: this.options.workspaceId,
      mainSha: input.mainSha,
      ...(input.planId === undefined ? {} : { planId: input.planId }),
      ...(input.ownerScope === undefined ? {} : { ownerScope: input.ownerScope }),
      createdAt: at,
      updatedAt: at,
      status: "running",
      step: "precheck",
      skipped: [],
      data: {},
    };
    await this.save(record);
    this.drive(record.updateId);
    return record;
  }

  /** Continues an update that waits for a confirmation, with the confirmationId the user approved. */
  confirm(updateId: string, confirmationId: string, ownerScope?: string): Promise<McpUpdateRecord> {
    return this.serialize(() => this.admitConfirm(updateId, confirmationId, ownerScope));
  }

  private async admitConfirm(updateId: string, confirmationId: string, ownerScope?: string): Promise<McpUpdateRecord> {
    const record = await this.requireOwned(updateId, ownerScope);
    const open = await this.openUpdate();
    if (open && open.updateId !== updateId) this.busy(open, ownerScope);
    if (this.driving.has(updateId)) throw new StopUpdate("UPDATE_IN_PROGRESS", "The previous update step is still settling.");
    if (record.status !== "needs_confirmation" || record.confirmation?.confirmationId !== confirmationId) {
      throw new StopUpdate("CONFIRMATION_MISMATCH", "This update does not wait for that confirmationId.");
    }
    const resumed: McpUpdateRecord = { ...record, status: "running" };
    await this.save(resumed);
    this.drive(updateId);
    return resumed;
  }

  /**
   * Continues a failed update from the step that failed, once the agent fixed
   * its cause. Preserve workflow identities and reconcile existing effects;
   * a failed prepare retries only after confirming its task and unchanged release state.
   * All preceding successful steps stay intact.
   */
  resume(updateId: string, ownerScope?: string): Promise<McpUpdateRecord> {
    return this.serialize(() => this.admitResume(updateId, ownerScope));
  }

  private async admitResume(updateId: string, ownerScope?: string): Promise<McpUpdateRecord> {
    const record = await this.requireOwned(updateId, ownerScope);
    if (record.status !== "failed") throw new StopUpdate("UPDATE_NOT_FAILED", `Update ${updateId} is ${record.status}; only a failed update resumes.`);
    const open = await this.openUpdate();
    if (open) this.busy(open, ownerScope);
    if (this.driving.has(updateId)) throw new StopUpdate("UPDATE_IN_PROGRESS", "The previous update step is still settling.");
    // Edge stage may have uploaded an immutable Worker version before its
    // verification failed. The terminal workflow status cannot prove no upload.
    // A second stage is prohibited until inventory reconciliation exists.
    if (record.step === "edge_stage" && record.error?.code === "WORKFLOW_FAILED") {
      throw new StopUpdate("EDGE_STAGE_RECONCILIATION_REQUIRED",
        "The failed Edge stage may have uploaded a version. Reconcile Cloudflare inventory; do not dispatch again.");
    }
    // Public release dispatch is immutable and tag-scoped. A terminal failed
    // release requires a corrected MAIN and a new tag, not a new operation ID.
    if (record.step === "connector_release" && record.error?.code === "WORKFLOW_FAILED") {
      throw new StopUpdate("PUBLIC_RELEASE_REQUIRES_NEW_MAIN",
        "The public release failed. Publish a corrected MAIN with a new tag; the original release identity is preserved.");
    }
    const { error, ...rest } = record;
    const data = { ...rest.data };
    // Legacy failed activation records may not yet have the observed runId.
    // Recover it read-only by the original operationId; never admit a new stage.
    if (record.step === "edge_activate" && error?.code === "WORKFLOW_FAILED") {
      data.edgeActivationFailed = true;
    }
    if (record.step === "oracle_prepare" && error?.code === "PREPARE_FAILED") {
      const previousTaskId = data.prepareTaskId;
      if (!data.prepareRequested || !previousTaskId || !data.activeBefore || !data.tag ||
          data.failedPrepareTaskIds?.includes(previousTaskId)) {
        throw new StopUpdate("PREPARE_RECONCILIATION_REQUIRED", "The failed Oracle prepare has no recoverable task identity.");
      }
      const [taskState, releaseState] = await Promise.all([
        this.options.port.task(previousTaskId, record.ownerScope),
        this.options.port.releaseState(),
      ]);
      if (taskState !== "failed" || releaseState.active !== data.activeBefore || releaseState.candidate !== null) {
        throw new StopUpdate("PREPARE_RECONCILIATION_REQUIRED",
          "Oracle prepare can retry only after the previous task failed and the release state stayed unchanged.");
      }
      // Explicit resume authorizes a new attempt only for a verified terminal failure.
      // Retain the old task ID as evidence; a lost or running outcome remains fail-closed.
      data.failedPrepareTaskIds = [...(data.failedPrepareTaskIds ?? []), previousTaskId];
      delete data.prepareRequested;
      delete data.prepareTaskId;
    }
    const step = record.step;
    // The companion tries a failed install again only for a higher attempt.
    if (record.step === "windows_prepare" || record.step === "windows_promote") data.windowsAttempt = (data.windowsAttempt ?? 0) + 1;
    this.companionStatus.delete(updateId);
    const resumed: McpUpdateRecord = { ...rest, step, status: "running", data };
    await this.save(resumed);
    this.drive(updateId);
    return resumed;
  }

  async read(updateId?: string, ownerScope?: string): Promise<McpUpdateRecord | null> {
    if (updateId !== undefined) {
      const record = await this.load(updateId);
      return record && record.ownerScope === ownerScope ? record : null;
    }
    const all = await this.list();
    const open = await this.openUpdate(all);
    if (open && open.ownerScope === ownerScope) return open;
    const records = all.filter(record => record.ownerScope === ownerScope);
    return records.sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0] ?? null;
  }

  private async requireOwned(updateId: string, ownerScope?: string): Promise<McpUpdateRecord> {
    const record = await this.read(updateId, ownerScope);
    if (!record) throw new StopUpdate("NOT_FOUND", "No update for this owner.");
    return record;
  }

  /** Resolves when the update stops driving; for tests and shutdown. */
  async settled(updateId: string): Promise<McpUpdateRecord> {
    while (this.driving.has(updateId)) await new Promise((resolve) => setTimeout(resolve, 1));
    return this.require(updateId);
  }

  private drive(updateId: string): void {
    if (this.driving.has(updateId)) return;
    this.driving.add(updateId);
    void this.run(updateId).finally(() => {
      this.driving.delete(updateId);
      this.waiting.delete(updateId);
    });
  }

  private async run(updateId: string): Promise<void> {
    let record = await this.require(updateId);
    this.report(record);
    try {
      while (record.status === "running") {
        record = await this.advance(record);
        this.report(record);
      }
    } catch (error) {
      const stop = error instanceof StopUpdate
        ? error
        : new StopUpdate("UPDATE_STEP_ERROR", error instanceof Error ? error.message : String(error));
      // The step may have saved what it requested before it stopped.
      const { confirmation: _confirmation, error: _error, ...latest } = (await this.load(updateId)) ?? record;
      const step = latest.step as (typeof CONFIRMABLE_STEPS)[number];
      const confirmation = stop.confirmation && CONFIRMABLE_STEPS.includes(step) ? { step, ...stop.confirmation } : undefined;
      record = {
        ...latest,
        status: confirmation ? "needs_confirmation" : "failed",
        ...(confirmation ? { confirmation } : { error: { code: stop.code, message: stop.message } }),
      };
      await this.save(record);
      this.report(record);
    }
    if (record.status !== "running") this.options.port.finished?.(record);
  }

  private async advance(record: McpUpdateRecord): Promise<McpUpdateRecord> {
    const { confirmation: _confirmation, ...current } = record;
    const next = await this.runStep(current, record.confirmation?.step === record.step ? record.confirmation.confirmationId : undefined);
    const index = MCP_UPDATE_STEPS.indexOf(next.step);
    const done = index === MCP_UPDATE_STEPS.length - 1 ||
      (next.step === "oracle_verify" && topology(next.data.activeBefore) === "oracle");
    const advanced: McpUpdateRecord = done
      ? { ...next, status: "succeeded" }
      : { ...next, step: MCP_UPDATE_STEPS[index + 1]! };
    await this.save(advanced);
    return advanced;
  }

  private async runStep(record: McpUpdateRecord, confirmationId: string | undefined): Promise<McpUpdateRecord> {
    const port = this.options.port;
    // The original active release is persisted before any effect; never reselect
    // the pipeline using the live release after a restart or promotion.
    if (record.step !== "precheck") {
      const selected = topology(record.data.activeBefore);
      if (!record.data.tag?.startsWith("v") || topology(record.data.tag.slice(1)) !== selected ||
          (selected === "oracle" && WINDOWS_STEPS.some(step => step === record.step))) {
        throw new StopUpdate("UPDATE_TOPOLOGY_MISMATCH", "The recorded tag or step does not match the admitted topology.");
      }
    }
    switch (record.step) {
      case "precheck": {
        if ((await port.mainHead()) !== record.mainSha) throw new StopUpdate("MAIN_MOVED", "main is no longer the MAIN this update was asked for.");
        this.wait(record, "Esperando o CI da MAIN");
        await this.until(record, "CI_NOT_GREEN", "MAIN's CI", async () => {
          const checks = await port.checks(record.mainSha);
          if (checks === "failed") throw new StopUpdate("CI_FAILED", "A check failed on MAIN.");
          return checks === "passed";
        });
        const release = await port.releaseState();
        if (release.candidate !== null) throw new StopUpdate("CANDIDATE_PENDING", `The execution node already has candidate ${release.candidate}.`);
        const selected = topology(release.active);
        const active = release.active!;
        const oracleCiRunId = selected === "oracle" ? await port.ciRun(record.mainSha) : undefined;
        if (selected === "oracle" && (!Number.isSafeInteger(oracleCiRunId) || oracleCiRunId! <= 0)) {
          throw new StopUpdate("CI_RUN_MISSING", "MAIN has no successful push CI run to publish Oracle from.");
        }
        const catalog = await port.rolloutTarget(record.mainSha);
        const health = await port.health(catalog.origin);
        if (health.candidateContractRevision !== null) {
          throw new StopUpdate("EDGE_CANDIDATE_PENDING", `The Edge already has candidate ${health.candidateContractRevision}.`);
        }
        const unchanged = health.activeContractRevision === catalog.targetRevision;
        if (catalog.mode === "code-only" && (!unchanged || catalog.previousRevision !== catalog.targetRevision)) {
          throw new StopUpdate("EDGE_CONTRACT_MISMATCH", "A code-only rollout must preserve the live contract.");
        }
        if (!unchanged && health.activeContractRevision !== catalog.previousRevision) {
          throw new StopUpdate("EDGE_CONTRACT_MISMATCH",
            `The Edge runs ${health.activeContractRevision}; MAIN's rollout expects ${catalog.previousRevision} before ${catalog.targetRevision}.`);
        }
        const target = port.preservation?.(record.mainSha);
        if (catalog.requiresGuardedEdge || target !== undefined || record.data.preservation !== undefined) {
          if (!target || !record.ownerScope || !matchesSnapshot(target, target) ||
              (record.data.preservation && !matchesSnapshot(record.data.preservation, target)) ||
              target.expectedMainSha !== record.mainSha || catalog.mode !== "code-only" ||
              target.expectedContractRevision !== catalog.targetRevision || !sameCodeOnlyHealth(health, catalog)) {
            invalidPreservation();
          }
        }
        // Do not derive a release tag exclusively from the active installation:
        // an unsuccessful previous update may already own that immutable tag.
        const tag = selected === "oracle"
          ? await nextFreeOracleTag(active, record.mainSha, port.tagCommit)
          : await nextFreeConnectorTag(active, record.mainSha, port.tagCommit);
        return {
          ...record,
          skipped: [
            ...(unchanged && catalog.mode !== "code-only" ? ["edge_stage", "edge_activate"] as const : []),
            ...(selected === "oracle" ? WINDOWS_STEPS : []),
          ],
          data: {
            ...record.data,
            activeBefore: active,
            ...(typeof oracleCiRunId === "number" ? { oracleCiRunId } : {}),
            ...(health.connectorInstanceId === null ? {} : { connectorInstanceBefore: health.connectorInstanceId }),
            catalog,
            ...(target === undefined ? {} : { preservation: target }),
            tag,
          },
        };
      }
      case "edge_stage": {
        const pins = await edgePins(record, port, true);
        if (record.skipped.includes("edge_stage")) return record;
        const stage = await this.workflow(record, "stage", { workflow: "edge-cas-candidate-stage.yml", ...pins });
        return { ...record, data: { ...record.data, stage } };
      }
      case "edge_activate": {
        const pins = await edgePins(record, port, false);
        if (record.skipped.includes("edge_activate")) return record;
        if (record.data.edgeActivationFailed) {
          if (record.data.catalog?.mode === "code-only") {
            throw new StopUpdate("EDGE_ACTIVATION_RECONCILIATION_REQUIRED", "Reconcile the original code-only deployment; do not dispatch or prepare a candidate.");
          }
          return this.recoverEdgeActivation(record);
        }
        let activate: McpUpdateWorkflowRun;
        try {
          activate = await this.workflow(record, "activate", {
            workflow: "edge-catalog-activate.yml",
            ...pins,
            stageRunId: record.data.stage!.runId!,
          });
        } catch (error) {
          if (!(error instanceof StopUpdate) || error.code !== "WORKFLOW_FAILED") throw error;
          const latest = await this.require(record.updateId);
          const failed = { ...latest, data: { ...latest.data, edgeActivationFailed: true } };
          await this.save(failed);
          if (failed.data.catalog?.mode === "code-only") {
            throw new StopUpdate("EDGE_ACTIVATION_RECONCILIATION_REQUIRED", "Reconcile the original code-only deployment; do not dispatch or prepare a candidate.");
          }
          return this.recoverEdgeActivation(failed);
        }
        const catalog = record.data.catalog!;
        if (catalog.mode === "code-only") {
          await this.until(record, "EDGE_HEALTH_MISMATCH", "the preserved Edge contract", async () => {
            return sameCodeOnlyHealth(await port.health(catalog.origin), catalog);
          });
        } else {
          await this.until(record, "EDGE_CANDIDATE_MISSING", "the Edge candidate", async () =>
            (await port.health(catalog.origin)).candidateContractRevision === catalog.targetRevision);
        }
        return { ...record, data: { ...record.data, activate } };
      }
      case "connector_tag": {
        const bootstrap = await this.workflow(record, "bootstrap", { workflow: "release-tag-bootstrap.yml", tag: record.data.tag! });
        return { ...record, data: { ...record.data, bootstrap } };
      }
      case "connector_release": {
        const oracle = topology(record.data.activeBefore) === "oracle";
        const ciRunId = record.data.oracleCiRunId;
        if (oracle && (!Number.isSafeInteger(ciRunId) || ciRunId! <= 0)) {
          throw new StopUpdate("CI_RUN_MISSING", "The admitted Oracle push CI run is missing.");
        }
        const release = await this.workflow(record, "release", {
          workflow: oracle ? "oracle-linux-only-distribution.yml" : "release.yml",
          tag: record.data.tag!,
          bootstrapOperationId: record.data.bootstrap!.operationId,
          ...(oracle ? { ciRunId: ciRunId! } : {}),
        });
        return { ...record, data: { ...record.data, release } };
      }
      case "oracle_prepare": {
        const data = await prepareOnce(this.install(record, confirmationId), record.data.tag!, record.data);
        return { ...record, data: { ...record.data, ...data } };
      }
      case "oracle_promote": {
        // This process is usually replaced here; its successor resumes the wait.
        const data = await promoteOnce(this.install(record, confirmationId), releaseIdOf(record.data.tag!), record.data);
        return { ...record, data: { ...record.data, ...data } };
      }
      case "oracle_verify": {
        const catalog = record.data.catalog!;
        const health = await port.health(catalog.origin);
        const problems = [
          health.ready !== true ? "runtime not ready or incompatible" : null,
          health.expectedContractRevision !== catalog.targetRevision ? "unexpected expectedContractRevision" : null,
          health.runtimeContractRevision !== catalog.targetRevision ? "unexpected runtimeContractRevision" : null,
          health.connectorInstanceId === null ? "missing connectorInstanceId" : null,
          health.activeContractRevision !== catalog.targetRevision ? `activeContractRevision ${health.activeContractRevision}` : null,
          health.candidateContractRevision !== null ? `candidateContractRevision ${health.candidateContractRevision}` : null,
          health.toolCount !== catalog.targetToolCount ? `toolCount ${health.toolCount ?? "(none)"}` : null,
          health.connectorInstanceId !== null && health.connectorInstanceId === record.data.connectorInstanceBefore
            ? "the same connectorInstanceId" : null,
        ].filter((problem): problem is string => problem !== null);
        if (problems.length > 0) throw new StopUpdate("HEALTH_MISMATCH", `/health after the promote shows ${problems.join(", ")}.`);
        return record;
      }
      case "companion_release": {
        let current = record;
        if (current.data.companionCiRunId === undefined) {
          const ciRunId = await port.ciRun(current.mainSha);
          if (ciRunId === null) throw new StopUpdate("CI_RUN_MISSING", "MAIN has no successful push CI run to publish the companion from.");
          // Its release id: the version of the connector tag just made on MAIN, then the CI run.
          const version = releaseIdOf(current.data.tag!).split("-")[0]!;
          current = { ...current, data: { ...current.data, companionCiRunId: ciRunId, companionTag: `v${version}-companion.${ciRunId}` } };
          await this.save(current);
        }
        // Published before, by hand or by an earlier run: the workflow refuses to publish it twice.
        const tag = current.data.companionTag!;
        if (current.data.companion === undefined && await port.companionReleased(tag)) return current;
        try {
          const companion = await this.workflow(current, "companion", {
            workflow: "companion-only-distribution.yml",
            ciRunId: current.data.companionCiRunId!,
          });
          return { ...current, data: { ...current.data, companion } };
        } catch (error) {
          if (error instanceof StopUpdate && error.code === "WORKFLOW_FAILED" && await port.companionReleased(tag)) {
            return this.require(current.updateId);
          }
          throw error;
        }
      }
      case "windows_prepare":
        await this.windows(record, confirmationId, (status) => status.phase === "promote" || status.state === "succeeded");
        return record;
      case "windows_promote":
        await this.windows(record, confirmationId, (status) => status.state === "succeeded");
        return record;
    }
  }

  /** The fixed recovery workflow proves the original deployment and prepares
   * its candidate without uploading or deploying another Worker. */
  private async recoverEdgeActivation(record: McpUpdateRecord): Promise<McpUpdateRecord> {
    const port = this.options.port;
    const { activate, stage, catalog, activeBefore } = record.data;
    const blocked = () => new StopUpdate("EDGE_ACTIVATION_RECONCILIATION_REQUIRED",
      "The original Edge activation requires verified recovery; do not stage or deploy again.");
    if (!activate || !stage?.runId || !catalog || !activeBefore || await port.mainHead() !== record.mainSha) throw blocked();
    const state = await port.releaseState();
    if (state.active !== activeBefore || state.candidate !== null) throw blocked();
    const identity = { expectedMainSha: record.mainSha, operationId: activate.operationId,
      ...(record.ownerScope === undefined ? {} : { ownerScope: record.ownerScope }) };
    const original = await port.reconcile({ ...identity, workflow: "edge-catalog-activate.yml", stageRunId: stage.runId });
    if (original.status !== "observed" || original.state !== "completed" || original.conclusion !== "failure" ||
        (activate.runId !== undefined && activate.runId !== original.runId)) throw blocked();
    const call = { ...identity, workflow: "edge-catalog-recover-prepare.yml" as const };
    const observed = await port.reconcile(call);
    const existing = record.data.edgeRecovery;
    if (existing && existing.operationId !== activate.operationId) throw blocked();
    if (observed.status === "observed" && existing?.runId !== undefined && existing.runId !== observed.runId) throw blocked();
    // An unproven failure must not even consume the one-shot recovery admission.
    // The workflow independently rechecks the deployment's pinned provenance.
    if (observed.status !== "observed" && existing?.runId === undefined &&
        (!port.canRecoverEdgeActivation || !await port.canRecoverEdgeActivation(original.runId))) throw blocked();
    const recovery = { operationId: activate.operationId,
      ...(observed.status === "observed" ? { runId: observed.runId } : existing?.runId === undefined ? {} : { runId: existing.runId }) };
    const current: McpUpdateRecord = { ...record, data: { ...record.data,
      activate: { operationId: activate.operationId, runId: original.runId }, edgeRecovery: recovery } };
    await this.save(current);
    const recovered = await this.workflow(current, "edgeRecovery", { workflow: call.workflow });
    await this.until(current, "EDGE_CANDIDATE_MISSING", "the recovered Edge candidate", async () => {
      const health = await port.health(catalog.origin);
      return health.ready === true && health.activeContractRevision === catalog.previousRevision &&
        health.expectedContractRevision === catalog.targetRevision && health.runtimeContractRevision === catalog.previousRevision &&
        health.candidateContractRevision === catalog.targetRevision;
    });
    if (await port.mainHead() !== record.mainSha) throw blocked();
    return { ...current, data: { ...current.data, edgeRecovery: recovered } };
  }

  private install(record: McpUpdateRecord, confirmationId: string | undefined): ReleaseInstallContext {
    return {
      port: this.options.port,
      save: (data) => this.save({ ...record, data: { ...record.data, ...data } }),
      until: (code, what, done, since) => this.until(record, code, what, done, since),
      now: this.now,
      confirmationId,
      ownerScope: record.ownerScope,
    };
  }

  /** Asks the companions again on every poll and follows the answer of the one that installs it. */
  private async windows(record: McpUpdateRecord, confirmationId: string | undefined,
    done: (status: CompanionUpdateStatus) => boolean): Promise<void> {
    const request: CompanionUpdateRequest = {
      updateId: record.updateId,
      tag: record.data.companionTag!,
      ...(confirmationId === undefined ? {} : { confirmationId }),
      ...(record.data.windowsAttempt === undefined ? {} : { attempt: record.data.windowsAttempt }),
    };
    const askedSince = this.now().getTime();
    await this.until(record, "WINDOWS_TIMEOUT", "the Windows companion", async () => {
      this.options.port.requestCompanionUpdate(request);
      const observation = this.companionStatus.get(record.updateId);
      const status = observation?.status;
      const recent = observation !== undefined && this.now().getTime() - observation.observedAt < 90_000;
      this.wait(record, status === undefined ? "Esperando o companion do Windows responder"
        : status.phase === "promote" ? "Esperando a tarefa de 5 minutos aplicar a troca"
          : "Instalando no Windows; costuma levar uns 16 min", undefined, recent && status?.state === "running");
      if (status === undefined) {
        if (this.now().getTime() - askedSince >= this.companionAnswerMs) {
          throw new StopUpdate("COMPANION_NOT_ANSWERING",
            "No Windows companion that installs updates answered; install it by hand (get_operation_guide topic=companion).");
        }
        return false;
      }
      // An explicitly identified status must belong to this request. Old
      // peers may omit the attempt; preserve the existing conservative
      // fallback only for their unverified failure responses.
      if (status.attempt !== undefined && status.attempt !== request.attempt) {
        if (this.now().getTime() - askedSince < this.companionAnswerMs) return false;
        throw new StopUpdate("COMPANION_ATTEMPT_UNVERIFIED",
          "Windows reported a different attempt; reconcile the existing installation.");
      }
      if (status.state === "failed") {
        if ((request.attempt ?? 0) > 0 && status.attempt === undefined) {
          if (this.now().getTime() - askedSince < this.companionAnswerMs) return false;
          throw new StopUpdate("COMPANION_ATTEMPT_UNVERIFIED",
            "Windows reported a failure without an attempt identity; reconcile the existing installation.");
        }
        throw new StopUpdate(status.error?.code ?? "WINDOWS_FAILED", `Windows: ${status.error?.message ?? "the install failed."}`);
      }
      if (done(status)) return true;
      // A confirmation the user already approved is still in the last answer until the companion answers again.
      if (status.state === "needs_confirmation" && status.confirmation !== undefined &&
          status.confirmation.confirmationId !== confirmationId) {
        throw new StopUpdate("CONFIRMATION_REQUIRED", `Windows: ${status.phase}_release asks for confirmation.`, status.confirmation);
      }
      return false;
    });
  }

  /** Saves the identity first; the typed receipt guard is the sole authority for submitting a POST. */
  private async workflow(
    record: McpUpdateRecord,
    key: "stage" | "activate" | "edgeRecovery" | "bootstrap" | "release" | "companion",
    call: Omit<McpUpdateWorkflowCall, "expectedMainSha" | "operationId">,
  ): Promise<McpUpdateWorkflowRun> {
    const port = this.options.port;
    let run = record.data[key];
    const full = (operationId: string): McpUpdateWorkflowCall => ({ ...call, expectedMainSha: record.mainSha, operationId,
      ...(record.ownerScope === undefined ? {} : { ownerScope: record.ownerScope }) });
    let reconcileFirst = run !== undefined;
    if (run === undefined) {
      run = { operationId: this.newId(), ...(call.vm2RolloutLane ? { pendingAdmission: true as const } : {}) };
      await this.save({ ...record, data: { ...record.data, [key]: run } });
    }
    const operationId = run.operationId;
    // A crash or failed receipt acquisition can leave a saved operationId
    // without a remote dispatch. Reconcile first, then admit the SAME identity
    // via the native receipt guard. Existing receipts prohibit a second POST.
    // Only a positive pre-reservation marker allows a protected admission.
    // Missing receipts or legacy records are never evidence of non-submission.
    let admissionPending = run.runId === undefined && (!call.vm2RolloutLane || run.pendingAdmission === true);
    const beforeReserve = async () => {
      if (!admissionPending) invalidPreservation();
      admissionPending = false;
      await this.save({ ...record, data: { ...record.data, [key]: { operationId } } });
    };
    const verifyHealth = async () => {
      const catalog = record.data.catalog!;
      const live = port.preservation?.(record.mainSha);
      if (!live || !record.data.preservation || !matchesSnapshot(record.data.preservation, live)) invalidPreservation();
      if (!sameCodeOnlyHealth(await port.health(catalog.origin), catalog)) {
        throw new StopUpdate("EDGE_HEALTH_MISMATCH", "Edge health changed before preservation dispatch.");
      }
    };
    let leaseFailures = 0;
    let runId: number | undefined = run.runId;
    await this.until(record, "WORKFLOW_TIMEOUT", call.workflow, async () => {
      let observed: McpUpdateWorkflowObservation;
      try {
        observed = reconcileFirst
          ? await port.reconcile(full(operationId))
          : { status: "outcome_unknown" };
        reconcileFirst = true;
        if (observed.status === "observed") admissionPending = false;
        if (admissionPending) {
          if (call.vm2RolloutLane) await verifyHealth();
          const dispatched = await port.dispatch({ ...full(operationId),
            ...(call.vm2RolloutLane ? { beforeReserve, verifyHealth } : {}) });
          admissionPending = false;
          observed = dispatched.status === "observed" ? dispatched : await port.reconcile(full(operationId));
        }
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "SOURCE_CONTROL_RECONCILIATION_REQUIRED" ||
            error.details?.reason !== "receipt_lease_unavailable" || error.details.retryable !== true) throw error;
        // Bounded wait spans the previous process's 90-second lease after
        // handover. Reacquire normally; never steal or delete a lease.
        if (++leaseFailures >= 7) throw new StopUpdate(error.code, error.message);
        this.wait(record, "Esperando a liberação segura do recibo", runId, false);
        return false;
      }
      leaseFailures = 0;
      if (observed.status !== "observed") {
        this.wait(record, "Esperando o GitHub mostrar o run", undefined, false);
        return false;
      }
      if (runId !== undefined && runId !== observed.runId) {
        throw new StopUpdate("WORKFLOW_IDENTITY_MISMATCH", "The observed workflow run changed for the same operation.");
      }
      if (runId === undefined) {
        runId = observed.runId;
        await this.save({ ...record, data: { ...record.data, [key]: { operationId, runId } } });
      }
      if (observed.state !== "completed") {
        this.wait(record, observed.state === "queued" ? "Na fila do GitHub" : "Rodando no GitHub", observed.runId);
        return false;
      }
      if (observed.conclusion !== "success") {
        throw new StopUpdate("WORKFLOW_FAILED", `${call.workflow} run ${observed.runId} ended ${observed.conclusion}.`);
      }
      return true;
    });
    return { operationId, runId: runId! };
  }

  private async until(record: McpUpdateRecord, code: string, what: string, done: () => Promise<boolean>, since?: string): Promise<void> {
    const deadline = (since === undefined ? this.now().getTime() : Date.parse(since)) + this.stepTimeoutMs;
    for (;;) {
      if (await done()) return;
      if (this.now().getTime() >= deadline) throw new StopUpdate(code, `Gave up waiting for ${what}.`);
      // Refresh only after a completed observation, not on a blind timer.
      this.report(record);
      await this.sleep(this.pollMs);
    }
  }

  /** Says on the card what the step in progress waits for, when that changes. */
  private wait(record: McpUpdateRecord, detail: string, runId?: number, confirmed = true): void {
    const before = this.waiting.get(record.updateId);
    if (before?.step === record.step && before.detail === detail && before.runId === runId && before.confirmed === confirmed) return;
    this.waiting.set(record.updateId, { step: record.step, detail, confirmed, ...(runId === undefined ? {} : { runId }) });
    this.report(record);
  }

  private report(record: McpUpdateRecord): void {
    if (record.planId === undefined || !this.options.port.progress) return;
    const at = MCP_UPDATE_STEPS.indexOf(record.step);
    const waiting = this.waiting.get(record.updateId);
    const steps = MCP_UPDATE_STEPS.map((step, index) => {
      const state = record.skipped.includes(step) ? "skipped" as const
        : index < at || record.status === "succeeded" ? "done" as const
          : index > at ? "todo" as const
            : record.status === "failed" ? "failed" as const
              : "doing" as const;
      const run = STEP_RUN[step];
      const runId = (step === "edge_activate" ? record.data.edgeRecovery?.runId : undefined) ??
        (run === undefined ? undefined : record.data[run]?.runId) ??
        (waiting?.step === step ? waiting.runId : undefined);
      const detail = state === "failed" ? record.error?.message.slice(0, 160)
        : state === "doing" && waiting?.step === step ? waiting.detail
          : record.status === "succeeded" && step === "edge_activate" && state === "done" && record.data.catalog?.mode !== "code-only"
            ? "Catálogo alterado. Atualize as ferramentas no ChatGPT e verifique a descoberta real."
            : undefined;
      return {
        text: record.data.activeBefore && isOracleOnlyReleaseTag(`v${record.data.activeBefore}`)
          ? step === "connector_tag" ? "Tag Oracle-only"
            : step === "connector_release" ? "Build e release Oracle-only" : STEP_TEXT[step]
          : STEP_TEXT[step],
        state,
        ...(detail === undefined ? {} : { detail }),
        ...(runId === undefined ? {} : { link: `${RUN_URL}${runId}` }),
      };
    });
    const title = record.status === "succeeded" ? "MCP atualizado"
      : record.status === "failed" ? "Atualização do MCP parou"
        : record.status === "needs_confirmation" ? "Atualização do MCP: falta uma confirmação"
          : "Atualizando o MCP";
    this.options.port.progress(record.planId, title, steps, {
      status: record.status === "running"
        ? waiting?.step === record.step && !waiting.confirmed ? "waiting" : "running"
        : record.status === "needs_confirmation" ? "waiting" : "idle",
      observedAt: this.now().toISOString(),
    });
  }

  private file(updateId: string): string {
    return path.join(this.options.stateDirectory, `${updateId}.json`);
  }

  private async save(record: McpUpdateRecord): Promise<void> {
    const previous = await this.load(record.updateId);
    const updatedAt = new Date(Math.max(this.now().getTime(), Date.parse(previous?.updatedAt ?? record.updatedAt) + 1)).toISOString();
    const saved = { ...record, updatedAt };
    await saveRecord(this.file(record.updateId), `${JSON.stringify(saved, null, 2)}\n`);
    record.updatedAt = updatedAt;
  }

  private async load(updateId: string): Promise<McpUpdateRecord | null> {
    if (!UPDATE_FILE.test(`${updateId}.json`)) return null;
    try {
      const record = JSON.parse(await readFile(this.file(updateId), "utf8")) as McpUpdateRecord;
      if (!record || record.version !== 1 || record.updateId !== updateId ||
          record.workspaceId !== this.options.workspaceId || typeof record.mainSha !== "string" || !SHA.test(record.mainSha) ||
          !["running", "succeeded", "failed", "needs_confirmation"].includes(record.status) ||
          !MCP_UPDATE_STEPS.includes(record.step) || !Array.isArray(record.skipped) ||
          !record.skipped.every(step => MCP_UPDATE_STEPS.includes(step)) ||
          !Number.isFinite(Date.parse(record.createdAt)) || !Number.isFinite(Date.parse(record.updatedAt)) ||
          (record.ownerScope !== undefined && (typeof record.ownerScope !== "string" || !record.ownerScope)) ||
          (record.planId !== undefined && (typeof record.planId !== "string" || !PLAN_ID.test(record.planId))) ||
          !record.data || typeof record.data !== "object" || Array.isArray(record.data)) {
        throw new Error("Invalid update record");
      }
      return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new StopUpdate("UPDATE_LEDGER_UNAVAILABLE", "An update record could not be read or validated; reconcile the ledger.");
    }
  }

  private async require(updateId: string): Promise<McpUpdateRecord> {
    const record = await this.load(updateId);
    if (!record) throw new StopUpdate("NOT_FOUND", `No update ${updateId}.`);
    return record;
  }

  private async list(): Promise<McpUpdateRecord[]> {
    let names: string[];
    try {
      names = await readdir(this.options.stateDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new StopUpdate("UPDATE_LEDGER_UNAVAILABLE", "The update ledger could not be listed; reconcile before publication.");
    }
    const records: McpUpdateRecord[] = [];
    for (const name of names.filter((entry) => UPDATE_FILE.test(entry))) {
      const record = await this.load(name.slice(0, -".json".length));
      if (!record) throw new StopUpdate("UPDATE_LEDGER_UNAVAILABLE", "An update record disappeared while listing the ledger.");
      records.push(record);
    }
    return records;
  }
}

/** 1.1.0-beta.102-connector.1 → 1.1.0-beta.103-connector.1 */
export function nextConnectorRelease(active: string): string {
  const match = CONNECTOR_RELEASE.exec(active);
  if (!match) throw new StopUpdate("UNEXPECTED_ACTIVE_RELEASE", `Cannot derive the next tag from ${active}.`);
  return `${match[1]}.${match[2]}.${match[3]}-beta.${Number(match[4]) + 1}-connector.1`;
}

/** Bounded, exact GitHub ref inspection before any release side effect. */
export async function nextFreeConnectorTag(
  active: string, mainSha: string, tagCommit: (tag: string) => Promise<string | null>,
): Promise<string> {
  const initial = nextConnectorRelease(active);
  const match = CONNECTOR_RELEASE.exec(initial);
  if (!match || !SHA.test(mainSha)) throw new StopUpdate("TAG_INPUT_INVALID", "Invalid release identity.");
  const baseNumber = Number(match[4]);
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const number = baseNumber + attempt;
    if (!Number.isSafeInteger(number)) break;
    const tag = `v${match[1]}.${match[2]}.${match[3]}-beta.${number}-connector.${match[5]}`;
    const commit = await tagCommit(tag);
    if (commit === null) return tag;
    if (!SHA.test(commit)) throw new StopUpdate("TAG_REF_INVALID", "GitHub returned an unverified tag ref.");
    if (commit === mainSha) {
      throw new StopUpdate("MAIN_ALREADY_TAGGED", "This MAIN already owns a connector release tag.");
    }
  }
  throw new StopUpdate("RELEASE_TAG_EXHAUSTED", "No free release tag in the bounded version range.");
}

/** Allocate a new immutable Oracle-only tag without touching the Connector series. */
export async function nextFreeOracleTag(
  active: string, mainSha: string, tagCommit: (tag: string) => Promise<string | null>,
): Promise<string> {
  if (!isOracleOnlyReleaseTag(`v${active}`) || !SHA.test(mainSha)) {
    throw new StopUpdate("TAG_INPUT_INVALID", "Invalid Oracle release identity.");
  }
  const suffix = active.lastIndexOf("-oracle.") + "-oracle.".length;
  const prefix = active.slice(0, suffix);
  const baseNumber = Number(active.slice(suffix));
  const activeCommit = await tagCommit(`v${active}`);
  if (activeCommit !== null && !SHA.test(activeCommit)) throw new StopUpdate("TAG_REF_INVALID", "GitHub returned an unverified tag ref.");
  if (activeCommit === mainSha) throw new StopUpdate("MAIN_ALREADY_TAGGED", "This MAIN is already the active Oracle release.");
  for (let attempt = 1; attempt <= 32; attempt += 1) {
    const number = baseNumber + attempt;
    if (!Number.isSafeInteger(number)) break;
    const tag = `v${prefix}${number}`;
    if (!isOracleOnlyReleaseTag(tag)) break;
    const commit = await tagCommit(tag);
    if (commit === null) return tag;
    if (!SHA.test(commit)) throw new StopUpdate("TAG_REF_INVALID", "GitHub returned an unverified tag ref.");
    if (commit === mainSha) throw new StopUpdate("MAIN_ALREADY_TAGGED", "This MAIN already owns an Oracle release tag.");
  }
  throw new StopUpdate("RELEASE_TAG_EXHAUSTED", "No free Oracle release tag in the bounded version range.");
}

export { StopUpdate as McpUpdateError };
