// Prepare and promote for the execution node and Windows companion. Intent
// is persisted before each request; a lost reply is never replayed. Only a
// terminal failed cutover with verified recovery can admit one new attempt.

import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Replaces an update's record in one step. Each save has its own temporary
 * file, and on Windows the rename is retried while a concurrent read of the
 * record still holds it open.
 */
export async function saveRecord(target: string, text: string): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { mode: 0o600 });
    for (let attempt = 1; ; attempt += 1) {
      try {
        await rename(temporary, target);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if ((code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") || attempt >= 20) throw error;
        await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

export class StopUpdate extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly confirmation?: { confirmationId: string; reasons: string[]; expiresAt: string },
  ) {
    super(message);
  }
}

export type ReleaseConfirmation = {
  status: "confirmation_required";
  confirmationId: string;
  reasons: string[];
  expiresAt: string;
};

export interface CutoverReceipt {
  requestId: string;
  releaseId: string;
  installationRoot: string;
  resultPath: string;
}

export interface ReleaseInstallPort {
  releaseState(): Promise<{ active: string | null; candidate: string | null }>;
  /** ownerScope: the user who asked for the update, so the task is theirs to read like one they started. */
  prepare(tag: string, confirmationId?: string, ownerScope?: string): Promise<ReleaseConfirmation | { status: "started"; taskId: string }>;
  task(taskId: string, ownerScope?: string): Promise<"running" | "succeeded" | "failed">;
  /** Sanitized diagnostic from the exact failed prepare task, under the same owner scope. */
  prepareFailureSummary?(taskId: string, ownerScope?: string): Promise<string | null>;
  promote(releaseId: string, confirmationId?: string): Promise<ReleaseConfirmation | { status: "handover_started"; cutoverReceipt?: CutoverReceipt }>;
  /** New native handoffs must retain their exact receipt; legacy records may lack it. */
  requiresCutoverReceipt?: boolean;
  /** Read-only terminal result for the same cutover, when its receipt is known. */
  cutoverStatus?(receipt: CutoverReceipt): Promise<"passed" | "failed" | null>;
  /** Sanitized native terminal diagnostic for the exact same receipt. */
  cutoverFailureSummary?(receipt: CutoverReceipt): Promise<string | null>;
  /** Native proof that the terminal failed attempt restored the exact staged state. */
  canRetryCutover?(receipt: CutoverReceipt, activeBefore: string): Promise<boolean>;
}

export interface ReleaseInstallData {
  activeBefore?: string;
  /** Set before the call: a crash in between leaves an outcome nobody may guess. */
  prepareRequested?: boolean;
  prepareTaskId?: string;
  /** Completed failed prepare task IDs retained after explicit, verified retries. */
  failedPrepareTaskIds?: string[];
  promoteRequested?: boolean;
  promoteStartedAt?: string;
  cutoverReceipt?: CutoverReceipt | null;
  failedCutoverReceipts?: CutoverReceipt[];
}

export interface ReleaseInstallContext {
  port: ReleaseInstallPort;
  /** Persists the data before the effect it announces. */
  save(data: ReleaseInstallData): Promise<void>;
  until(code: string, what: string, done: () => Promise<boolean>, since?: string): Promise<void>;
  now(): Date;
  /** The confirmation the user approved for this step, if it asked for one. */
  confirmationId?: string | undefined;
  /** Who asked for the update; the prepare task is theirs. */
  ownerScope?: string | undefined;
}

/** v1.1.0-beta.103-connector.1 → 1.1.0-beta.103-connector.1 */
export function releaseIdOf(tag: string): string {
  return tag.slice(1);
}

export async function prepareOnce(context: ReleaseInstallContext, tag: string, data: ReleaseInstallData): Promise<ReleaseInstallData> {
  const { port, confirmationId, ownerScope } = context;
  let taskId = data.prepareTaskId;
  if (taskId === undefined) {
    if (data.prepareRequested && confirmationId === undefined) {
      throw new StopUpdate("PREPARE_OUTCOME_UNKNOWN", "prepare_release was requested but its answer was lost; read get_release_state, never prepare again.");
    }
    await context.save({ ...data, prepareRequested: true });
    const prepared = await port.prepare(tag, confirmationId, ownerScope);
    if (prepared.status === "confirmation_required") {
      throw new StopUpdate("CONFIRMATION_REQUIRED", "prepare_release asks for confirmation.", {
        confirmationId: prepared.confirmationId, reasons: prepared.reasons, expiresAt: prepared.expiresAt,
      });
    }
    taskId = prepared.taskId;
    await context.save({ ...data, prepareRequested: true, prepareTaskId: taskId });
  }
  await context.until("PREPARE_TIMEOUT", "prepare_release", async () => {
    const state = await port.task(taskId!, ownerScope);
    if (state === "failed") {
      const summary = await port.prepareFailureSummary?.(taskId!, ownerScope).catch(() => null);
      throw new StopUpdate("PREPARE_FAILED", `The prepare_release task ${taskId} failed.${summary ? " " + summary : ""}`);
    }
    return state === "succeeded";
  });
  const state = await port.releaseState();
  if (state.candidate !== releaseIdOf(tag)) throw new StopUpdate("CANDIDATE_MISSING", `prepare_release ended without candidate ${releaseIdOf(tag)}.`);
  return { ...data, prepareRequested: true, prepareTaskId: taskId };
}

/** Waits for the same handoff across process replacement; retries only one proven terminal failure. */
export async function promoteOnce(context: ReleaseInstallContext, releaseId: string, data: ReleaseInstallData): Promise<ReleaseInstallData> {
  const { port } = context;
  let confirmationId = context.confirmationId;
  let promoted = data;
  for (;;) {
    if (!promoted.promoteRequested || confirmationId !== undefined) {
      const previous = promoted.failedCutoverReceipts?.at(-1);
      if (previous && (!promoted.activeBefore || !port.canRetryCutover ||
          !await port.canRetryCutover(previous, promoted.activeBefore))) {
        throw new StopUpdate("PROMOTE_RECONCILIATION_REQUIRED", "The failed cutover recovery evidence no longer matches the release state.");
      }
      // Persist intent before the effect. A lost reply is never grounds for another dispatch.
      promoted = { ...promoted, promoteRequested: true, promoteStartedAt: context.now().toISOString(), cutoverReceipt: null };
      await context.save(promoted);
      const result = await port.promote(releaseId, confirmationId);
      confirmationId = undefined;
      if (result.status === "confirmation_required") {
        throw new StopUpdate("CONFIRMATION_REQUIRED", "promote_release asks for confirmation.", {
          confirmationId: result.confirmationId, reasons: result.reasons, expiresAt: result.expiresAt,
        });
      }
      if (result.cutoverReceipt) {
        if (result.cutoverReceipt.releaseId !== releaseId ||
            promoted.failedCutoverReceipts?.some((receipt) => receipt.requestId === result.cutoverReceipt!.requestId)) {
          throw new StopUpdate("CUTOVER_IDENTITY_MISMATCH", "The cutover handoff returned a different release or reused a failed request.");
        }
        promoted = { ...promoted, cutoverReceipt: result.cutoverReceipt };
        await context.save(promoted);
      } else if (port.requiresCutoverReceipt) {
        throw new StopUpdate("PROMOTE_OUTCOME_UNKNOWN", "The native handoff returned no receipt; do not dispatch another promotion.");
      }
    }
    let retry = false;
    await context.until("PROMOTE_TIMEOUT", "the promote", async () => {
      const state = await port.releaseState();
      const receipt = promoted.cutoverReceipt;
      const status = receipt && port.cutoverStatus ? await port.cutoverStatus(receipt) : null;
      if (status === "failed" && receipt) {
        if (!promoted.failedCutoverReceipts?.length && promoted.activeBefore &&
            state.active === promoted.activeBefore && state.candidate === releaseId &&
            port.canRetryCutover && await port.canRetryCutover(receipt, promoted.activeBefore)) {
          retry = true;
          return true;
        }
        // Supplemental diagnostics cannot replace an already known terminal result.
        const summary = await port.cutoverFailureSummary?.(receipt).catch(() => null);
        throw new StopUpdate("CUTOVER_FAILED", `Cutover broker ${receipt.requestId} reported failed.${summary ? ` ${summary}` : ""}`);
      }
      // An active pointer can appear before the broker's final health gate.
      // Legacy handoffs without receipts still use the original state reconciliation.
      const awaitingReceipt = receipt === null && port.requiresCutoverReceipt;
      if (state.active === releaseId) return state.candidate === null && !awaitingReceipt && (!receipt || !port.cutoverStatus || status === "passed");
      if (!receipt && !awaitingReceipt && state.active === promoted.activeBefore && state.candidate === null) {
        throw new StopUpdate("ROLLED_BACK", `The runtime went back to ${state.active}.`);
      }
      return false;
    }, promoted.promoteStartedAt);
    if (!retry) return promoted;
    promoted = { ...promoted, promoteRequested: false, cutoverReceipt: null,
      failedCutoverReceipts: [promoted.cutoverReceipt!] };
    await context.save(promoted);
  }
}
