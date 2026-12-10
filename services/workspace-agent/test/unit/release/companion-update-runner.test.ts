import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { CompanionUpdateRunner, type CompanionUpdateStatus } from "../../../src/mcp-update/companion-update-runner.js";
import type { ReleaseInstallPort } from "../../../src/mcp-update/release-install.js";

const UPDATE = "upd_00000000-0000-4000-8000-000000000001";
const OTHER = "upd_00000000-0000-4000-8000-000000000002";
const TAG = "v1.1.0-companion.4242";

function device() {
  const calls: string[] = [];
  const state = { active: "1.1.0-companion.40000" as string | null, candidate: null as string | null };
  const port: ReleaseInstallPort = {
    releaseState: async () => ({ ...state }),
    prepare: async (tag) => {
      calls.push(`prepare ${tag}`);
      state.candidate = tag.slice(1);
      return { status: "started", taskId: "task_1" };
    },
    task: async () => "succeeded",
    promote: async (releaseId) => {
      calls.push(`promote ${releaseId}`);
      return { status: "handover_started" };
    },
  };
  return { calls, state, port };
}

describe("the Windows half of an MCP update on the companion", () => {
  let directory: string;
  const statuses: CompanionUpdateStatus[] = [];
  const companion = (port: ReleaseInstallPort | null,
    sleep = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))) =>
    new CompanionUpdateRunner({ stateDirectory: directory, port: () => port, report: (status) => statuses.push(status),
      sleep, pollMs: 1, stepTimeoutMs: 60_000 });

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "companion-update-"));
    statuses.length = 0;
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it("prepares and promotes once, and the companion its promote starts finishes the wait", async () => {
    const env = device();
    // The companion is replaced while it waits for the swap: it never wakes again.
    const first = companion(env.port, () => new Promise(() => undefined));
    await first.handle({ updateId: UPDATE, tag: TAG });
    await first.handle({ updateId: UPDATE, tag: TAG });
    for (let tries = 0; tries < 1_000 && !env.calls.includes("promote 1.1.0-companion.4242"); tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(statuses.at(-1)).toEqual({ updateId: UPDATE, phase: "promote", state: "running" });
    // The updater task swaps the release and starts the new companion.
    Object.assign(env.state, { active: "1.1.0-companion.4242", candidate: null });

    const second = companion(env.port);
    await second.recover();
    expect(await second.settled(UPDATE)).toMatchObject({ state: "succeeded", phase: "promote" });
    await second.handle({ updateId: UPDATE, tag: TAG });
    expect(statuses.at(-1)).toEqual({ updateId: UPDATE, phase: "promote", state: "succeeded" });
    expect(env.calls).toEqual(["prepare v1.1.0-companion.4242", "promote 1.1.0-companion.4242"]);
  });

  it("never repeats preparation after losing its response", async () => {
    const env = device();
    let requests = 0;
    env.port.prepare = async () => { requests++; throw new Error("lost response"); };
    const runner = companion(env.port);
    await runner.handle({ updateId: UPDATE, tag: TAG });
    expect(await runner.settled(UPDATE)).toMatchObject({ state: "failed", data: { prepareRequested: true } });
    await runner.handle({ updateId: UPDATE, tag: TAG, attempt: 1 });
    expect(await runner.settled(UPDATE)).toMatchObject({ state: "failed", error: { code: "PREPARE_OUTCOME_UNKNOWN" } });
    expect(requests).toBe(1);
  });

  it("reconciles the same task after a temporary read failure", async () => {
    const env = device();
    let unavailable = true;
    env.port.task = async () => { if (unavailable) throw new Error("unavailable"); return "succeeded"; };
    env.port.promote = async releaseId => {
      Object.assign(env.state, { active: releaseId, candidate: null });
      return { status: "handover_started" };
    };
    const runner = companion(env.port);
    await runner.handle({ updateId: UPDATE, tag: TAG });
    expect(await runner.settled(UPDATE)).toMatchObject({ state: "failed", data: { prepareTaskId: "task_1" } });
    unavailable = false;
    await runner.handle({ updateId: UPDATE, tag: TAG, attempt: 1 });
    expect(await runner.settled(UPDATE)).toMatchObject({ state: "succeeded", data: { prepareTaskId: "task_1" } });
    expect(env.calls).toEqual(["prepare " + TAG]);
  });

  it("retries a verified terminal preparation failure, retaining the old task", async () => {
    const env = device();
    let attempts = 0;
    env.port.prepare = async tag => {
      if (++attempts === 1) return { status: "started", taskId: "failed_task" };
      env.state.candidate = tag.slice(1);
      return { status: "started", taskId: "new_task" };
    };
    env.port.task = async task => task === "failed_task" ? "failed" : "succeeded";
    env.port.promote = async releaseId => {
      Object.assign(env.state, { active: releaseId, candidate: null });
      return { status: "handover_started" };
    };
    const runner = companion(env.port);
    await runner.handle({ updateId: UPDATE, tag: TAG });
    expect(await runner.settled(UPDATE)).toMatchObject({ state: "failed", error: { code: "PREPARE_FAILED" } });
    env.state.candidate = "unexpected";
    await runner.handle({ updateId: UPDATE, tag: TAG, attempt: 1 });
    expect(await runner.settled(UPDATE)).toMatchObject({ state: "failed", data: { prepareTaskId: "failed_task" } });
    expect(attempts).toBe(1);
    env.state.candidate = null;
    await runner.handle({ updateId: UPDATE, tag: TAG, attempt: 2 });
    expect(await runner.settled(UPDATE)).toMatchObject({ state: "succeeded", data: {
      failedPrepareTaskIds: ["failed_task"], prepareTaskId: "new_task",
    } });
    expect(attempts).toBe(2);
  });

  it("reports a verified retry's terminal error and never starts without its original ledger", async () => {
    const env = device();
    let attempts = 0;
    env.port.prepare = async () => ({ status: "started", taskId: "task_" + ++attempts });
    env.port.task = async () => "failed";
    const runner = companion(env.port);
    await runner.handle({ updateId: OTHER, tag: TAG, attempt: 1 });
    expect(await runner.read(OTHER)).toBeNull();
    expect(statuses.at(-1)).toMatchObject({ updateId: OTHER, attempt: 1, state: "failed", error: { code: "PREPARE_RECONCILIATION_REQUIRED" } });
    expect(attempts).toBe(0);
    await runner.handle({ updateId: UPDATE, tag: TAG });
    expect(await runner.settled(UPDATE)).toMatchObject({ state: "failed", data: { prepareTaskId: "task_1" } });
    await runner.handle({ updateId: UPDATE, tag: TAG, attempt: 1 });
    expect(await runner.settled(UPDATE)).toMatchObject({ state: "failed", attempt: 1,
      data: { failedPrepareTaskIds: ["task_1"], prepareTaskId: "task_2" } });
    expect(statuses.at(-1)).toMatchObject({ updateId: UPDATE, attempt: 1, state: "failed", error: { code: "PREPARE_FAILED" } });
    expect(attempts).toBe(2);
  });

  it("reports refusal of a retry when terminal task evidence cannot be read", async () => {
    const env = device();
    let attempts = 0;
    env.port.prepare = async () => { attempts++; return { status: "started", taskId: "task_1" }; };
    env.port.task = async () => "failed";
    const runner = companion(env.port);
    await runner.handle({ updateId: UPDATE, tag: TAG });
    await runner.settled(UPDATE);
    env.port.task = async () => { throw new Error("private diagnostic fixture"); };
    await runner.handle({ updateId: UPDATE, tag: TAG, attempt: 1 });
    expect(statuses.at(-1)).toMatchObject({ updateId: UPDATE, attempt: 1, state: "failed",
      error: { code: "PREPARE_RECONCILIATION_REQUIRED" } });
    expect(JSON.stringify(statuses.at(-1))).not.toContain("private diagnostic fixture");
    expect(await runner.read(UPDATE)).toMatchObject({ state: "failed", data: { prepareTaskId: "task_1" } });
    expect(attempts).toBe(1);
  });

  it("calls a return to the old release a rollback", async () => {
    const env = device();
    env.port.promote = async () => {
      env.state.candidate = null;
      return { status: "handover_started" };
    };
    const runner = companion(env.port);
    await runner.handle({ updateId: UPDATE, tag: TAG });
    expect(await runner.settled(UPDATE)).toMatchObject({ state: "failed", phase: "promote", error: { code: "ROLLED_BACK" } });
  });

  it("retries a terminal verified Windows rollback within the same install", async () => {
    const env = device();
    const receipt = { requestId: "00000000-0000-4000-8000-000000000331", releaseId: TAG.slice(1),
      installationRoot: "/runtime", resultPath: "/runtime/first.json" };
    const recovered = { ...receipt, requestId: "00000000-0000-4000-8000-000000000332", resultPath: "/runtime/second.json" };
    let attempts = 0;
    env.port.promote = async (releaseId) => {
      attempts += 1;
      if (attempts === 1) return { status: "handover_started", cutoverReceipt: receipt };
      Object.assign(env.state, { active: releaseId, candidate: null });
      return { status: "handover_started", cutoverReceipt: recovered };
    };
    env.port.cutoverStatus = async (value) => value.requestId === receipt.requestId ? "failed" : "passed";
    Object.assign(env.port, { canRetryCutover: async () => true });
    const runner = companion(env.port);
    await runner.handle({ updateId: UPDATE, tag: TAG });
    expect(await runner.settled(UPDATE)).toMatchObject({ state: "succeeded", data: {
      cutoverReceipt: recovered, failedCutoverReceipts: [receipt],
    } });
    await runner.handle({ updateId: UPDATE, tag: TAG, attempt: 1 });
    expect(statuses.at(-1)).toMatchObject({ state: "succeeded", attempt: 1 });
    env.state.active = "1.1.0-companion.40000";
    await runner.handle({ updateId: UPDATE, tag: TAG, attempt: 2 });
    expect(statuses.at(-1)).toMatchObject({ state: "failed", attempt: 2,
      error: { code: "PREPARE_RECONCILIATION_REQUIRED" } });
    expect(attempts).toBe(2);
  });

  it("is done at once when the release is already active, and installs one update at a time", async () => {
    const env = device();
    env.state.active = "1.1.0-companion.4242";
    const runner = companion(env.port);
    await runner.handle({ updateId: UPDATE, tag: TAG });
    expect(await runner.settled(UPDATE)).toMatchObject({ state: "succeeded" });
    expect(env.calls).toEqual([]);

    const busy = device();
    busy.port.task = async () => "running";
    const slow = new CompanionUpdateRunner({ stateDirectory: path.join(directory, "busy"), port: () => busy.port,
      report: (status) => statuses.push(status), sleep: () => new Promise(() => undefined), pollMs: 1 });
    await slow.handle({ updateId: UPDATE, tag: TAG });
    while ((await slow.read(UPDATE))?.data.prepareTaskId === undefined) await new Promise((resolve) => setTimeout(resolve, 1));
    await slow.handle({ updateId: OTHER, tag: "v1.1.0-companion.4243" });
    expect(statuses.at(-1)).toMatchObject({ updateId: OTHER, state: "failed", error: { code: "UPDATE_IN_PROGRESS" } });
  });

  it("never replaces a corrupt ledger or admits another update while it is unreadable", async () => {
    const env = device();
    const runner = companion(env.port);
    const filename = path.join(directory, UPDATE + ".json");
    await writeFile(filename, "{ broken");
    await expect(runner.handle({ updateId: UPDATE, tag: TAG })).rejects.toMatchObject({ code: "UPDATE_LEDGER_UNAVAILABLE" });
    await expect(runner.handle({ updateId: OTHER, tag: TAG })).rejects.toMatchObject({ code: "UPDATE_LEDGER_UNAVAILABLE" });
    expect(statuses.at(-1)).toMatchObject({ updateId: OTHER, state: "failed", error: { code: "UPDATE_LEDGER_UNAVAILABLE" } });
    await expect(runner.recover()).rejects.toMatchObject({ code: "UPDATE_LEDGER_UNAVAILABLE" });
    expect(await readFile(filename, "utf8")).toBe("{ broken");
    expect(env.calls).toEqual([]);
  });

  it("does not recover two concurrent active ledger records", async () => {
    const env = device();
    const runner = companion(env.port);
    for (const updateId of [UPDATE, OTHER]) {
      const at = new Date().toISOString();
      await writeFile(path.join(directory, updateId + ".json"), JSON.stringify({
        version: 1, updateId, tag: TAG, phase: "prepare", state: "running",
        createdAt: at, updatedAt: at, data: {},
      }));
    }
    await expect(runner.recover()).rejects.toMatchObject({ code: "UPDATE_LEDGER_UNAVAILABLE" });
    await expect(runner.handle({ updateId: UPDATE, tag: TAG })).rejects.toMatchObject({ code: "UPDATE_LEDGER_UNAVAILABLE" });
    expect(env.calls).toEqual([]);
  });

  it("ignores what is not a companion release, and says when it has no stack workspace", async () => {
    const runner = companion(null);
    await runner.handle({ updateId: UPDATE, tag: "v1.1.0-beta.103-connector.1" });
    expect(statuses).toEqual([]);
    await runner.handle({ updateId: UPDATE, tag: TAG });
    expect(await runner.settled(UPDATE)).toMatchObject({ state: "failed", error: { code: "WORKSPACE_MISSING" } });
  });
});
