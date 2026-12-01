import { describe, expect, it } from "@jest/globals";
import { runInNewContext, Script } from "node:vm";
import { CARD_MCP_APPS_SCRIPT } from "../src/control-plane/card-style.js";
import { ProgressPlans, PROGRESS_CARD_URI, PROGRESS_CARD_HTML } from "../src/control-plane/progress-card.js";
import { PULL_REQUEST_CARD_URI } from "../src/control-plane/pull-request-card.js";
import { USER_MESSAGES_CARD_URI, uiResourcesForManifest } from "../src/control-plane/user-messages-card.js";

function call(name: string, args: Record<string, unknown>, id = 1) {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } };
}

async function result(response: Response | null) {
  expect(response).not.toBeNull();
  return (await response!.json() as { result: { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> } }).result;
}

function memory() {
  const values = new Map<string, unknown>();
  return {
    values,
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async <T>(key: string, value: T) => { values.set(key, value); },
    delete: async (key: string) => values.delete(key),
  };
}

describe("the plan card", () => {
  it("binds a plan to the originating MCP session, not another conversation", async () => {
    const storage = memory();
    let index = 0;
    const plans = new ProgressPlans(storage, () => new Date("2026-11-02T22:00:00.000Z"),
      () => `plan_00000000-0000-4000-8000-00000000000${++index}`);
    const forSession = (session: string) => ({
      ...call("browser_progress", { title: "Test", steps: [{ text: "Work", state: "doing" }] }),
      params: { ...call("browser_progress", { title: "Test", steps: [{ text: "Work", state: "doing" }] }).params, _meta: { "openai/session": session } },
    });
    const first = await result(await plans.handle(forSession("chat-a"), "user_1"));
    const second = await result(await plans.handle(forSession("chat-b"), "user_1"));
    expect(first.structuredContent?.planId).toMatch(/^plan_/);
    expect(second.structuredContent?.planId).toMatch(/^plan_/);
    expect(first.structuredContent?.planId).not.toBe(second.structuredContent?.planId);
    expect(await plans.planForSession("user_1", "chat-a")).toBe(first.structuredContent?.planId);
    expect(await plans.planForSession("user_1", "chat-b")).toBe(second.structuredContent?.planId);
    expect(await plans.planForSession("user_2", "chat-a")).toBeUndefined();
    // A plan already shown in this conversation can be rebound after a reconnection.
    const shownCall = call("browser_progress", { planId: first.structuredContent?.planId });
    const shown = { ...shownCall, params: { ...shownCall.params, _meta: { "openai/session": "chat-reconnected" } } };
    expect((await result(await plans.handle(shown, "user_1"))).isError).not.toBe(true);
    expect(await plans.planForSession("user_1", "chat-reconnected")).toBe(first.structuredContent?.planId);
  });

  const steps = [{ text: "Ler o código", state: "done" }, { text: "Corrigir", state: "doing" }, { text: "Publicar", state: "todo" }];

  it("opens one plan, changes it in place and lets the card read the latest", async () => {
    let ids = 0;
    const plans = new ProgressPlans(memory(), () => new Date("2026-10-29T02:00:00.000Z"),
      () => `plan_00000000-0000-4000-8000-00000000000${++ids}`);
    const opened = await result(await plans.handle(call("browser_progress", { title: "Corrigir o CI", steps, deviceId: "dev_x" }), "user_1"));
    expect(opened.structuredContent).toEqual({ planId: "plan_00000000-0000-4000-8000-000000000001", title: "Corrigir o CI",
      steps: [steps[0], { ...steps[1], startedAt: "2026-10-29T02:00:00.000Z" }, steps[2]],
      updatedAt: "2026-10-29T02:00:00.000Z", shownAt: "2026-10-29T02:00:00.000Z" });
    expect(opened.content[0]!.text).toContain("browser_progress_update");

    const planId = opened.structuredContent!.planId;
    const finished = steps.map((step) => ({ ...step, state: "done" }));
    const updated = await result(await plans.handle(call("browser_progress_update", { planId, steps: finished }), "user_1"));
    expect(updated.structuredContent).toMatchObject({ planId, title: "Corrigir o CI", steps: finished });
    expect(updated.content[0]!.text).toBe("Plan updated: 3/3 done.");

    const read = await result(await plans.handle(call("browser_progress_read", { planId }), "user_1"));
    expect(read.structuredContent).toMatchObject({ steps: finished });
    // Another user does not see it.
    expect((await result(await plans.handle(call("browser_progress_read", { planId }), "user_2"))).isError).toBe(true);
  });

  it("follows a runtime's steps on a plan the agent opened, and nothing else", async () => {
    let ids = 0;
    const storage = memory();
    const plans = new ProgressPlans(storage, () => new Date("2026-10-29T03:00:00.000Z"),
      () => `plan_00000000-0000-4000-8000-0000000000${String(++ids).padStart(2, "0")}`);
    const opened = await result(await plans.handle(call("browser_progress", { title: "Atualizar o MCP", steps }), "user_1"));
    const planId = opened.structuredContent!.planId as string;
    const moved = [{ text: "Catálogo do Edge", state: "skipped" as const }, { text: "Release do conector", state: "failed" as const }];

    expect(await plans.applyUpdate({ planId, steps: moved })).toBe(true);
    expect((await result(await plans.handle(call("browser_progress_read", { planId }), "user_1"))).structuredContent)
      .toEqual({ planId, title: "Atualizar o MCP", steps: moved, updatedAt: "2026-10-29T03:00:00.000Z",
        shownAt: "2026-10-29T03:00:00.000Z" });

    // A companion of another user, or a plan nobody opened, changes nothing.
    expect(await plans.applyUpdate({ planId, steps }, "user_2")).toBe(false);
    expect(await plans.applyUpdate({ planId: "plan_00000000-0000-4000-8000-000000000099", steps })).toBe(false);
    expect(await plans.applyUpdate({ planId, title: "Atualizar", steps }, "user_1")).toBe(true);

    // Plans past the last 20 are forgotten, and so is who owned them.
    for (let index = 0; index < 20; index += 1) {
      await plans.handle(call("browser_progress", { title: `Plano ${index}`, steps }), "user_1");
    }
    expect(storage.values.has(`progress-plan-owner:${planId}`)).toBe(false);
    expect(await plans.applyUpdate({ planId, steps })).toBe(false);
  });

  it("times each step, says why it waits and shows the card again where the answer is", async () => {
    let now = "2026-10-30T10:00:00.000Z";
    const plans = new ProgressPlans(memory(), () => new Date(now), () => "plan_00000000-0000-4000-8000-000000000001");
    const planId = "plan_00000000-0000-4000-8000-000000000001";
    const start = [{ text: "Build", state: "doing" }, { text: "Prepare", state: "todo" }];
    await plans.handle(call("browser_progress", { title: "Atualizar", steps: start }), "user_1");
    now = "2026-10-30T10:07:00.000Z";
    const link = "https://github.com/iFael/mcp-access-stack/actions/runs/41";
    expect(await plans.applyUpdate({ planId, steps: [{ text: "Build", state: "done", link },
      { text: "Prepare", state: "doing", detail: "Instalando no Windows" }] })).toBe(true);
    now = "2026-10-30T10:09:00.000Z";
    const shown = await result(await plans.handle(call("browser_progress", { planId }), "user_1"));
    expect(shown.structuredContent).toMatchObject({
      shownAt: "2026-10-30T10:09:00.000Z",
      steps: [
        { text: "Build", state: "done", link, startedAt: "2026-10-30T10:00:00.000Z", endedAt: "2026-10-30T10:07:00.000Z" },
        { text: "Prepare", state: "doing", detail: "Instalando no Windows", startedAt: "2026-10-30T10:07:00.000Z" },
      ],
    });
    // Showing it again changes nothing else, and takes nothing but the planId.
    expect((await result(await plans.handle(call("browser_progress", { planId, title: "x" }), "user_1"))).isError).toBe(true);
    expect((await result(await plans.handle(call("browser_progress_update", { planId,
      steps: [{ text: "Build", state: "done", link: "https://example.com/x" }] }), "user_1"))).isError).toBe(true);
  });

  it("gives mcp_update action=start its own plan, which the update then moves", async () => {
    const plans = new ProgressPlans(memory(), () => new Date("2026-10-30T20:00:00.000Z"),
      () => "plan_00000000-0000-4000-8000-000000000007");
    const body = call("mcp_update", { action: "start", workspaceId: "mcp-access-stack", expectedMainSha: "a".repeat(40) });
    await plans.startTool(body, "user_1");
    expect(body.params.arguments).toMatchObject({ planId: "plan_00000000-0000-4000-8000-000000000007" });
    expect(await plans.applyUpdate({ planId: "plan_00000000-0000-4000-8000-000000000007",
      steps: [{ text: "Pré-checagem", state: "done" }] }, "user_1")).toBe(true);
    expect((await result(await plans.handle(call("browser_progress_read", { planId: "plan_00000000-0000-4000-8000-000000000007" }), "user_1")))
      .structuredContent).toMatchObject({ title: "Atualizando o MCP", steps: [{ text: "Pré-checagem", state: "done" }] });

    // A foreign or unknown plan cannot be bound to a release.
    await expect(plans.startTool(call("mcp_update", { action: "start", planId: "plan_00000000-0000-4000-8000-000000000001" }), "user_1")).rejects.toThrow("not owned");
    // An owned plan, another action, another tool or no user: nothing changes.
    for (const other of [
      call("mcp_update", { action: "start", planId: "plan_00000000-0000-4000-8000-000000000007" }),
      call("mcp_update", { action: "read" }),
      call("browser_open", { url: "https://example.com" }),
    ]) {
      const before = JSON.stringify(other);
      await plans.startTool(other, "user_1");
      expect(JSON.stringify(other)).toBe(before);
    }
    const anonymous = call("mcp_update", { action: "start" });
    await plans.startTool(anonymous, undefined);
    expect(anonymous.params.arguments).not.toHaveProperty("planId");
  });

  it("refuses what the contract refuses and leaves other tools alone", async () => {
    const plans = new ProgressPlans(memory());
    expect((await result(await plans.handle(call("browser_progress", { title: "", steps }), "user_1"))).isError).toBe(true);
    expect((await result(await plans.handle(call("browser_progress", { title: "x", steps: [{ text: "a", state: "late" }] }), "user_1"))).isError).toBe(true);
    expect((await result(await plans.handle(call("browser_progress_update", { planId: "plan_00000000-0000-4000-8000-000000000009", steps }), "user_1"))).isError).toBe(true);
    expect(await plans.handle(call("browser_open", { url: "https://example.com" }), "user_1")).toBeNull();
  });
});

describe("automatic progress across MCP tools", () => {
  function sessionTool(name: string, session: string) {
    const body = call(name, {});
    return { ...body, params: { ...body.params, _meta: { "openai/session": session } } };
  }
  function response(data: Record<string, unknown>) {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {
      content: [{ type: "text", text: "Original result" }], structuredContent: data,
    } }), { headers: { "content-type": "application/json" } });
  }

  it("opens one session-bound plan for parallel calls, groups activities and keeps tool output unchanged", async () => {
    const storage = memory();
    let ids = 0;
    const plans = new ProgressPlans(storage, () => new Date("2026-11-19T14:00:00.000Z"),
      () => `plan_00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`);
    const first = sessionTool("browser_open", "chat-a");
    const second = sessionTool("browser_snapshot", "chat-a");
    await Promise.all([plans.startTool(first, "user_1"), plans.startTool(second, "user_1")]);
    const card = await result(await plans.handle(sessionTool("browser_progress_read", "chat-a"), "user_1"));
    expect(card.structuredContent).toMatchObject({
      title: "MCP V3 — Pesquisa e navegação",
      steps: [{ text: "Pesquisa e navegação", state: "doing" }],
    });
    const id = card.structuredContent!.planId;
    expect(ids).toBe(1);
    const output = response({ pages: 3 });
    const before = await output.clone().text();
    await plans.finishTool(first, "user_1", output);
    expect(await output.text()).toBe(before);
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-a"), "user_1"))).structuredContent)
      .toMatchObject({ activity: { status: "running" }, steps: [{ state: "doing" }] });
    await plans.finishTool(second, "user_1", response({ pages: 3 }));
    const github = sessionTool("github_get_commit_checks", "chat-a");
    await plans.startTool(github, "user_1");
    await plans.finishTool(github, "user_1", response({ passed: true }));
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-a"), "user_1"))).structuredContent)
      .toMatchObject({ planId: id, title: "MCP V3 — GitHub e CI", steps: [
        { text: "GitHub e CI", state: "done" },
      ] });
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-a"), "user_2"))).isError).toBe(true);
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-b"), "user_1"))).isError).toBe(true);
    expect(storage.values.size).toBeGreaterThan(0);
  });

  it("opens one generic Fluxo and correlates an early CI terminal event without changing manual steps", async () => {
    const storage = memory();
    const plans = new ProgressPlans(storage);
    const open = sessionTool("mcp_fluxo", "fluxo");
    open.params.arguments = { action: "open", title: "Investigar", steps: [{ text: "Investigar", state: "doing" }] };
    const first = await result(await plans.handle(open, "owner"));
    const second = await result(await plans.handle(open, "owner"));
    expect(second.structuredContent?.planId).toBe(first.structuredContent?.planId);
    const watchId = "11111111-1111-4111-8111-111111111111";
    const watch = sessionTool("github_start_commit_checks_watch", "fluxo");
    await plans.startTool(watch, "owner");
    await plans.finishPersistent({ kind: "checks", watchId, workspaceId: "w", repository: "r", commitSha: "a".repeat(40), state: "passed" });
    await plans.finishTool(watch, "owner", response({ status: "started", watch: { id: watchId, workspaceId: "w", state: "watching" } }));
    const read = await result(await plans.handle(call("browser_progress_read", { planId: first.structuredContent?.planId }), "owner"));
    expect(read.structuredContent).toMatchObject({ steps: [{ text: "Investigar", state: "doing" }] });
    expect(read.structuredContent?.observedSteps).toBeUndefined();
    // Early terminal correlation is still retained in the internal plan.
    expect(storage.values.get("progress-plans:owner")).toEqual(expect.arrayContaining([
      expect.objectContaining({ observedSteps: expect.arrayContaining([expect.objectContaining({ text: `CI — ${watchId}`, state: "done" })]) }),
    ]));
    expect((await result(await plans.handle(call("mcp_fluxo", { action: "open", operation: "update_mcp" }), "owner"))).isError).toBe(true);
  });

  it("stamps a generic release card only for its owner and keeps the same plan", async () => {
    let now = "2026-11-19T14:00:00.000Z";
    const plans = new ProgressPlans(memory(), () => new Date(now));
    const open = sessionTool("mcp_fluxo", "release-stamp");
    open.params.arguments = { action: "open" };
    const first = await result(await plans.handle(open, "owner"));
    const planId = first.structuredContent?.planId;
    now = "2026-11-19T14:01:00.000Z";
    const update = response({ update: { planId, status: "running" } });
    expect(await plans.stampReleaseCard(update, "other")).toBe(update);
    const stamped = await result(await plans.stampReleaseCard(update, "owner"));
    expect(stamped.structuredContent).toMatchObject({ update: { planId }, shownAt: now });
    expect((await result(await plans.handle(call("browser_progress_read", { planId }), "owner"))).structuredContent).toMatchObject({ planId, shownAt: now });
  });

  it("does not let a companion terminal event modify another owner plan", async () => {
    const plans = new ProgressPlans(memory());
    const open = sessionTool("mcp_fluxo", "owner-isolation");
    open.params.arguments = { action: "open" };
    const first = await result(await plans.handle(open, "owner"));
    const taskId = "11111111-1111-4111-8111-111111111111";
    const task = sessionTool("start_background_task", "owner-isolation");
    await plans.startTool(task, "owner");
    await plans.finishTool(task, "owner", response({ task: { id: taskId, workspaceId: "w", state: "running" } }));
    await plans.finishPersistent({ kind: "task", taskId, workspaceId: "w", state: "failed" }, "other");
    const current = await result(await plans.handle(call("browser_progress_read", { planId: first.structuredContent?.planId }), "owner"));
    expect(current.structuredContent?.steps).toContainEqual({ text: "Tarefas em segundo plano", state: "doing", detail: "1 em andamento" });
    expect(current.structuredContent?.observedSteps).toBeUndefined();
    expect(JSON.stringify(current.structuredContent)).not.toContain(taskId);
    await plans.finishPersistent({ kind: "task", taskId, workspaceId: "w", state: "succeeded" }, "owner");
    const finished = await result(await plans.handle(call("browser_progress_read", { planId: first.structuredContent?.planId }), "owner"));
    expect(finished.structuredContent?.steps).toContainEqual({ text: "Tarefas em segundo plano", state: "done", detail: "1 concluída" });
  });

  it("groups parallel persistent work without exposing identifiers on automatic cards", async () => {
    const plans = new ProgressPlans(memory());
    const open = sessionTool("mcp_fluxo", "parallel-summary");
    open.params.arguments = { action: "open" };
    const first = await result(await plans.handle(open, "owner"));
    const planId = first.structuredContent!.planId as string;
    const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    for (const id of ids) {
      const task = sessionTool("start_background_task", "parallel-summary");
      await plans.startTool(task, "owner");
      await plans.finishTool(task, "owner", response({ task: { id, workspaceId: "w", state: "running" } }));
    }
    const read = await result(await plans.handle(call("browser_progress_read", { planId }), "owner"));
    expect(read.structuredContent?.steps).toContainEqual({ text: "Tarefas em segundo plano", state: "doing", detail: "2 em andamento" });
    expect(read.structuredContent?.observedSteps).toBeUndefined();
    for (const id of ids) expect(JSON.stringify(read.structuredContent)).not.toContain(id);
    await plans.finishPersistent({ kind: "task", taskId: ids[0]!, workspaceId: "w", state: "succeeded" }, "owner");
    const partial = await result(await plans.handle(call("browser_progress_read", { planId }), "owner"));
    expect(partial.structuredContent?.steps).toContainEqual({ text: "Tarefas em segundo plano", state: "doing", detail: "1 em andamento · 1 concluída" });
    await plans.finishPersistent({ kind: "task", taskId: ids[1]!, workspaceId: "w", state: "failed" }, "owner");
    const next = sessionTool("browser_snapshot", "parallel-summary");
    await plans.startTool(next, "owner");
    await plans.finishTool(next, "owner", response({ ok: true }));
    await plans.finishPersistent({ kind: "task", taskId: ids[1]!, workspaceId: "w", state: "failed" }, "owner");
    const nextRead = await result(await plans.handle(call("browser_progress_read", { planId }), "owner"));
    expect(nextRead.structuredContent).toMatchObject({ planId, title: "MCP V3 — Pesquisa e navegação",
      steps: [{ text: "Pesquisa e navegação", state: "done" }] });
    expect(nextRead.structuredContent?.observedSteps).toBeUndefined();
  });

  it("retains a persistent operation's actual observation across unrelated calls", async () => {
    let now = "2026-11-19T14:00:00.000Z";
    const plans = new ProgressPlans(memory(), () => new Date(now));
    const open = sessionTool("mcp_fluxo", "persistent-spinner");
    open.params.arguments = { action: "open" };
    const planId = (await result(await plans.handle(open, "owner"))).structuredContent!.planId as string;
    const taskId = "11111111-1111-4111-8111-111111111111";
    const task = sessionTool("start_background_task", "persistent-spinner");
    await plans.startTool(task, "owner");
    await plans.finishTool(task, "owner", response({ task: { id: taskId, workspaceId: "w", state: "running" } }));
    const at = now;
    now = "2026-11-19T14:00:20.000Z";
    const read = sessionTool("read_file", "persistent-spinner");
    await plans.startTool(read, "owner");
    await plans.finishTool(read, "owner", response({ ok: true }));
    expect((await result(await plans.handle(call("browser_progress_read", { planId }), "owner"))).structuredContent)
      .toMatchObject({ activity: { status: "running", observedAt: at } });
    await plans.finishPersistent({ kind: "task", taskId, workspaceId: "w", state: "succeeded" }, "owner");
    expect((await result(await plans.handle(call("browser_progress_read", { planId }), "owner"))).structuredContent)
      .toMatchObject({ activity: { status: "idle" } });
  });

  it("keeps historical technical observations out of every explicit card response", async () => {
    const storage = memory();
    const plans = new ProgressPlans(storage);
    const open = sessionTool("mcp_fluxo", "long-conversation");
    open.params.arguments = { action: "open", title: "Primeira tarefa", steps: [{ text: "Validar", state: "doing" }] };
    const first = await result(await plans.handle(open, "owner"));
    const planId = first.structuredContent!.planId as string;
    const watchId = "11111111-1111-4111-8111-111111111111";
    const watch = sessionTool("github_start_commit_checks_watch", "long-conversation");
    await plans.startTool(watch, "owner");
    await plans.finishTool(watch, "owner", response({ watch: { id: watchId, workspaceId: "w", state: "failed" } }));
    const update = sessionTool("browser_progress_update", "long-conversation");
    update.params.arguments = { planId, title: "Segunda tarefa", steps: [{ text: "Publicar", state: "done" }] };
    const changed = await result(await plans.handle(update, "owner"));
    const read = await result(await plans.handle(call("browser_progress_read", { planId }), "owner"));
    const shown = await result(await plans.handle(call("mcp_fluxo", { action: "show", planId }), "owner"));
    for (const output of [changed, read, shown]) {
      expect(output.structuredContent).toMatchObject({ planId, title: "Segunda tarefa", steps: [{ text: "Publicar", state: "done" }] });
      expect(output.structuredContent?.observedSteps ?? []).toEqual([]);
      expect(JSON.stringify(output.structuredContent)).not.toContain(watchId);
    }
    // A late event still reconciles the technical record, not the visible checklist.
    await plans.finishPersistent({ kind: "checks", watchId, workspaceId: "w", repository: "r", commitSha: "a".repeat(40), state: "passed" }, "owner");
    expect(JSON.stringify(storage.values.get("progress-persistent-v1"))).toContain(watchId);
    const after = await result(await plans.handle(call("browser_progress_read", { planId }), "owner"));
    expect(after.structuredContent?.observedSteps ?? []).toEqual([]);
  });

  it("does not let late task events or reused step names inherit old task state", async () => {
    const storage = memory();
    let now = "2026-11-19T14:00:00.000Z";
    const plans = new ProgressPlans(storage, () => new Date(now));
    const open = sessionTool("mcp_fluxo", "new-task");
    open.params.arguments = { action: "open", title: "Primeira tarefa", steps: [{ text: "Validar", state: "doing" }] };
    const first = await result(await plans.handle(open, "owner"));
    const planId = first.structuredContent!.planId as string;
    const taskId = "11111111-1111-4111-8111-111111111111";
    const task = sessionTool("start_background_task", "new-task");
    await plans.startTool(task, "owner");
    await plans.finishTool(task, "owner", response({ task: { id: taskId, workspaceId: "w", state: "running" } }));
    now = "2026-11-19T14:10:00.000Z";
    const changed = await result(await plans.handle(call("browser_progress_update", {
      planId, title: "Segunda tarefa", steps: [{ text: "Validar", state: "doing" }],
    }), "owner"));
    expect(changed.structuredContent?.steps).toEqual([{ text: "Validar", state: "doing", startedAt: now }]);
    now = "2026-11-19T14:11:00.000Z";
    await plans.finishPersistent({ kind: "task", taskId, workspaceId: "w", state: "failed" }, "owner");
    const after = await result(await plans.handle(call("browser_progress_read", { planId }), "owner"));
    expect(after.structuredContent).toEqual(changed.structuredContent);
    expect(JSON.stringify(storage.values.get("progress-persistent-v1"))).toContain(taskId);
  });

  it("turns an automatic card into an explicit checklist when the agent updates it", async () => {
    const plans = new ProgressPlans(memory());
    const open = sessionTool("mcp_fluxo", "auto-update");
    open.params.arguments = { action: "open" };
    const first = await result(await plans.handle(open, "owner"));
    const planId = first.structuredContent!.planId as string;
    await plans.handle(call("browser_progress_update", { planId, title: "Plano atual", steps: [{ text: "Validar", state: "doing" }] }), "owner");
    const tool = sessionTool("read_file", "auto-update");
    await plans.startTool(tool, "owner");
    await plans.finishTool(tool, "owner", response({ ok: true }));
    const read = await result(await plans.handle(call("browser_progress_read", { planId }), "owner"));
    expect(read.structuredContent?.steps).toEqual([expect.objectContaining({ text: "Validar", state: "doing" })]);
    expect(read.structuredContent?.observedSteps ?? []).toEqual([]);
  });

  it("reports live tool activity on an explicit card without rewriting its planned steps", async () => {
    const storage = memory();
    let now = "2026-11-19T14:00:00.000Z";
    const plans = new ProgressPlans(storage, () => new Date(now));
    const body = sessionTool("browser_progress", "chat-explicit");
    body.params.arguments = { title: "MisterT", steps: [
      { text: "Testar anexos", state: "doing" }, { text: "Validar", state: "todo" },
    ] };
    const opened = await result(await plans.handle(body, "owner"));
    const planId = opened.structuredContent!.planId;
    const snapshot = sessionTool("browser_snapshot", "chat-explicit");
    now = "2026-11-19T14:01:00.000Z";
    await plans.startTool(snapshot, "owner");
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-explicit"), "owner"))).structuredContent)
      .toMatchObject({ planId, activity: { status: "running", observedAt: now },
        steps: [{ text: "Testar anexos", state: "doing" }, { text: "Validar", state: "todo" }] });
    now = "2026-11-19T14:02:00.000Z";
    await plans.finishTool(snapshot, "owner", response({ items: 3 }));
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-explicit"), "owner"))).structuredContent)
      .toMatchObject({ planId, activity: { status: "idle", observedAt: now },
        steps: [{ text: "Testar anexos", state: "doing" }, { text: "Validar", state: "todo" }] });
  });

  it("does not mark an automatic phase done while another call is still running", async () => {
    const plans = new ProgressPlans(memory());
    const first = sessionTool("browser_snapshot", "chat-parallel");
    const second = sessionTool("browser_screenshot", "chat-parallel");
    await Promise.all([plans.startTool(first, "owner"), plans.startTool(second, "owner")]);
    await plans.finishTool(first, "owner", response({ ok: true }));
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-parallel"), "owner"))).structuredContent)
      .toMatchObject({ activity: { status: "running" }, steps: [{ state: "doing" }] });
    await plans.finishTool(second, "owner", response({ ok: true }));
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-parallel"), "owner"))).structuredContent)
      .toMatchObject({ activity: { status: "idle" }, steps: [{ state: "done" }] });
  });

  it("does not claim an orphaned old tool is still active after newer calls complete", async () => {
    let now = "2026-11-19T14:00:00.000Z";
    const plans = new ProgressPlans(memory(), () => new Date(now));
    await plans.startTool(sessionTool("browser_snapshot", "chat-reconnect"), "owner");
    now = "2026-11-19T14:03:00.000Z";
    const check = sessionTool("github_get_commit_checks", "chat-reconnect");
    await plans.startTool(check, "owner");
    await plans.finishTool(check, "owner", response({ passed: true }));
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-reconnect"), "owner"))).structuredContent)
      .toMatchObject({ activity: { status: "idle", observedAt: now },
        steps: [{ text: "Pesquisa e navegação", state: "doing" }, { text: "GitHub e CI", state: "done" }] });
  });

  it("shows a persisted runtime update as waiting for further evidence", async () => {
    const plans = new ProgressPlans(memory());
    const body = sessionTool("browser_progress", "chat-background");
    body.params.arguments = { title: "Publicar", steps: [{ text: "Release", state: "doing" }] };
    const opened = await result(await plans.handle(body, "owner"));
    const planId = opened.structuredContent!.planId as string;
    expect(await plans.applyUpdate({ planId, steps: [{ text: "Release", state: "doing" }] }, "owner")).toBe(true);
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-background"), "owner"))).structuredContent)
      .toMatchObject({ planId, activity: { status: "waiting" } });
  });

  it("keeps the updater's confirmed activity across ordinary tool calls and preserves the observation time", async () => {
    let now = "2026-11-19T14:00:00.000Z";
    const plans = new ProgressPlans(memory(), () => new Date(now));
    const open = sessionTool("mcp_fluxo", "spinner");
    open.params.arguments = { action: "open", title: "Atualizando o MCP", steps: [{ text: "Release", state: "doing" }] };
    const planId = (await result(await plans.handle(open, "owner"))).structuredContent!.planId as string;
    const steps = [{ text: "Release", state: "doing" as const }];
    const read = async () => (await result(await plans.handle(call("browser_progress_read", { planId }), "owner"))).structuredContent;
    await plans.applyUpdate({ planId, steps, activity: { status: "running", observedAt: now } }, "owner");
    expect(await read()).toMatchObject({ activity: { status: "running", observedAt: now } });
    const at = now;
    now = "2026-11-19T14:00:20.000Z";
    const tool = sessionTool("read_file", "spinner");
    await plans.startTool(tool, "owner");
    await plans.finishTool(tool, "owner", response({ ok: true }));
    expect(await read()).toMatchObject({ activity: { status: "running", observedAt: at } });
    expect(await read()).not.toHaveProperty("runtimeActivity");
    await plans.applyUpdate({ planId, steps, activity: { status: "running", observedAt: now } }, "owner");
    expect(await read()).toMatchObject({ activity: { status: "running", observedAt: now },
      steps: [{ startedAt: at }] });
    await plans.applyUpdate({ planId, steps, activity: { status: "waiting", observedAt: now } }, "owner");
    expect(await read()).toMatchObject({ activity: { status: "waiting" } });
    await plans.applyUpdate({ planId, steps: [{ text: "Release", state: "done" }], activity: { status: "idle", observedAt: now } }, "owner");
    expect(await read()).toMatchObject({ activity: { status: "idle" }, steps: [{ state: "done" }] });
  });

  it("preserves failures, pending work and authorization without claiming successful completion", async () => {
    const plans = new ProgressPlans(memory());
    const command = sessionTool("run_command", "chat-running");
    await plans.startTool(command, "owner");
    await plans.finishTool(command, "owner", response({ status: "background_task_started" }));
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-running"), "owner"))).structuredContent)
      .toMatchObject({ steps: [{ text: "Execução e diagnóstico", state: "doing" }] });
    await plans.finishTool(command, "owner", response({ status: "confirmation_required" }));
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-running"), "owner"))).structuredContent)
      .toMatchObject({ steps: [{ state: "doing", detail: "Aguardando autorização" }] });
    await plans.finishTool(command, "owner", response({ status: "reconciliation_required" }));
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-running"), "owner"))).structuredContent)
      .toMatchObject({ steps: [{ state: "doing", detail: "Aguardando reconciliação" }] });
    await plans.finishTool(sessionTool("get_background_task", "chat-running"), "owner",
      response({ task: { state: "running" } }));
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-running"), "owner"))).structuredContent)
      .toMatchObject({ steps: [{ state: "doing" }] });
    await plans.finishTool(command, "owner", new Response(JSON.stringify({ jsonrpc: "2.0", id: 1,
      result: { isError: true, content: [{ type: "text", text: "Operation denied" }] },
    }), { headers: { "content-type": "application/json" } }));
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-running"), "owner"))).structuredContent)
      .toMatchObject({ steps: [{ state: "failed" }] });
  });

  it("lets the agent adopt the automatic card without opening another one", async () => {
    const storage = memory();
    const plans = new ProgressPlans(storage);
    await plans.startTool(sessionTool("read_file", "chat-adopted"), "user_1");
    const auto = await result(await plans.handle(sessionTool("browser_progress_read", "chat-adopted"), "user_1"));
    const body = sessionTool("browser_progress", "chat-adopted");
    body.params.arguments = { title: "Analisar fontes", steps: [{ text: "Ler fontes", state: "doing" }] };
    const adopted = await result(await plans.handle(body, "user_1"));
    expect(adopted.structuredContent?.planId).toBe(auto.structuredContent?.planId);
    await plans.startTool(sessionTool("run_command", "chat-adopted"), "user_1");
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-adopted"), "user_1"))).structuredContent)
      .toMatchObject({ title: "Analisar fontes", steps: [{ text: "Ler fontes", state: "doing" }] });
    await plans.startTool(sessionTool("browser_open", "no-session"), undefined);
    expect((storage.values.get("progress-plans:user_1") as unknown[]).length).toBe(1);
  });

  it("passes the existing session plan into the native updater without creating a duplicate", async () => {
    const storage = memory();
    const plans = new ProgressPlans(storage);
    await plans.startTool(sessionTool("read_file", "chat-release"), "owner");
    const original = await result(await plans.handle(sessionTool("browser_progress_read", "chat-release"), "owner"));
    const update = sessionTool("mcp_update", "chat-release");
    update.params.arguments = { action: "start", expectedMainSha: "a".repeat(40), workspaceId: "mcp-access-stack" };
    await plans.startTool(update, "owner");
    expect(update.params.arguments).toMatchObject({ planId: original.structuredContent?.planId });
    expect((storage.values.get("progress-plans:owner") as unknown[]).length).toBe(1);
    expect(await plans.applyUpdate({ planId: original.structuredContent!.planId as string,
      title: "Atualizando o MCP", steps: [{ text: "Publicar", state: "doing" }] }, "owner")).toBe(true);
    expect((await result(await plans.handle(sessionTool("browser_progress_read", "chat-release"), "owner"))).structuredContent)
      .toMatchObject({ title: "Atualizando o MCP", steps: [{ text: "Publicar", state: "doing" }] });
  });
});

describe("the chat cards the Edge serves", () => {
  it("animates active steps only while evidence is fresh, preserving paused and terminal icons", () => {
    const from = PROGRESS_CARD_HTML.indexOf("  function recentActivity(");
    const to = PROGRESS_CARD_HTML.indexOf("  function activityText(", from);
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    let now = Date.parse("2026-12-01T18:00:00.000Z");
    const live = runInNewContext(PROGRESS_CARD_HTML.slice(from, to) + "\n liveStep",
      { Date: { parse: Date.parse, now: () => now }, isFinite }) as
      (value: unknown, step: unknown, state: string) => boolean;
    const value = { activity: { status: "running", observedAt: new Date(now).toISOString() } };
    expect(live(value, {}, "doing")).toBe(true);
    for (const state of ["done", "todo", "failed", "skipped"]) expect(live(value, {}, state)).toBe(false);
    for (const detail of ["Aguardando autorização", "Aguardando reconciliação", "Resultado não verificável"]) {
      expect(live(value, { detail }, "doing")).toBe(false);
    }
    expect(live({ activity: { ...value.activity, status: "waiting" } }, {}, "doing")).toBe(false);
    now += 89_000;
    expect(live(value, {}, "doing")).toBe(true);
    now += 1_000;
    expect(live(value, {}, "doing")).toBe(false);
    expect(live({ activity: { status: "running", observedAt: new Date(now).toISOString() } }, {}, "doing")).toBe(true);
  });

  it("serves the plan and pull request cards when the catalog points at them", () => {
    const resources = uiResourcesForManifest([
      { name: "browser_progress", _meta: { ui: { resourceUri: PROGRESS_CARD_URI } } },
      { name: "github_get_pull_request", _meta: { "openai/outputTemplate": PULL_REQUEST_CARD_URI } },
    ]);
    expect(resources.map((resource) => resource.uri)).toEqual([PROGRESS_CARD_URI, PULL_REQUEST_CARD_URI]);
    expect(resources[0]!.text).toContain("browser_progress_read");
    for (const status of ["Executando —", "Aguardando —", "Sem atividade recente —", "Falhou —"]) {
      expect(resources[0]!.text).toContain(status);
    }
    expect(resources[0]!.text).toContain("activityText(value, failed)");
    expect(resources[0]!.text).toContain("recentActivity(value)");
    expect(resources[0]!.text).toContain("ICONS.waiting");
    expect(resources[0]!.uri).toBe("ui://mcp-v3/progress-v14.html");
    // Polling must preserve existing rows instead of deleting/recreating the list.
    expect(resources[0]!.text).not.toContain('list.textContent = "";');
    expect(resources[0]!.text).toContain("list.replaceChild");
    expect(resources[0]!.text).toContain("refreshInFlight");
    expect(resources[0]!.text).toContain("refreshSequence");
    expect(resources[0]!.text).toContain("renderedRows[index] === signature");
    const scripts = [...resources[0]!.text.matchAll(/<script(?: [^>]*)?>([\s\S]*?)<\/script>/gu)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const match of scripts) expect(() => new Script(match[1]!)).not.toThrow();
    expect(resources[0]!.text).not.toContain('id="talk"');
    expect(resources[0]!.text).not.toContain('<textarea');
    expect(resources[0]!.text).not.toContain('id="send"');
    expect(resources[0]!.text).not.toContain("browser_user_reply");
    expect(resources[0]!.text).toContain("ui/notifications/initialized");
    expect(resources[0]!.text).toContain("veja abaixo");
    expect(resources[0]!.text).not.toContain('id="pin"');
    expect(resources[1]!.text).toContain("Abrir no GitHub");
    for (const resource of resources) {
      expect(resource.text).toContain("requestDisplayMode");
      expect(resource.text).not.toContain("${");
    }
  });

  it("keeps only the newest reply card of a task as the field; the older ones fold into a line", async () => {
    let now = new Date("2026-10-31T03:00:00.000Z");
    const plans = new ProgressPlans(memory(), () => now);
    expect((await result(await plans.handle(call("browser_user_card", { taskId: "t1" }), "user_1"))).structuredContent).toEqual({});
    const first = await plans.noteUserCard("user_1", "t1");
    now = new Date("2026-10-31T03:01:00.000Z");
    const second = await plans.noteUserCard("user_1", "t1");
    await plans.noteUserCard("user_1", "t2");
    await plans.noteUserCard("user_1", undefined);
    expect(first).not.toBe(second);
    expect((await result(await plans.handle(call("browser_user_card", { taskId: "t1" }), "user_1"))).structuredContent)
      .toEqual({ shownAt: second });
    // Another user's cards are theirs.
    expect((await result(await plans.handle(call("browser_user_card", { taskId: "t1" }), "user_2"))).structuredContent).toEqual({});

    const [card] = uiResourcesForManifest([{ name: "browser_user_messages", _meta: { ui: { resourceUri: USER_MESSAGES_CARD_URI } } }]);
    expect(card!.text).toContain("browser_user_card");
    expect(card!.text).toContain("Campo de mensagens mais abaixo");
  });

  it("tells in the reply card whether the agent has each message yet", () => {
    const [card] = uiResourcesForManifest([{ name: "browser_user_messages", _meta: { ui: { resourceUri: USER_MESSAGES_CARD_URI } } }]);
    expect(card!.uri).toBe("ui://mcp-v3/user-messages-v11.html");
    expect(card!.text).toContain("Encaminhada às");
    expect(card!.text).not.toContain("✓ Entregue às");
    expect(card!.text).toContain("aguardando o agente");
    // Clean: no title or task id over the field.
    expect(card!.text).not.toContain("Conversa com a tarefa");
    // It asks again with the same id, which never sends the message twice.
    expect(card!.text).toContain("structured.delivered === true");
    expect(card!.text).not.toContain("${");
  });

  it("sizes every card to its content, and the reply card is only the field", () => {
    const resources = uiResourcesForManifest([
      { name: "browser_progress", _meta: { ui: { resourceUri: PROGRESS_CARD_URI } } },
      { name: "github_get_pull_request", _meta: { "openai/outputTemplate": PULL_REQUEST_CARD_URI } },
      { name: "browser_user_messages", _meta: { ui: { resourceUri: USER_MESSAGES_CARD_URI } } },
    ]);
    for (const resource of resources) expect(resource.text).toContain("notifyIntrinsicHeight");
    expect(resources[2]!._meta).toMatchObject({ ui: { prefersBorder: false }, "openai/widgetPrefersBorder": false });
  });

  it("initializes MCP Apps before using native tool input and result", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const listeners = new Map<string, (event: { source?: object; data?: Record<string, unknown> }) => void>();
    const parent = { postMessage: (message: Record<string, unknown>) => { sent.push(message); } };
    const window = {
      parent,
      openai: { toolOutput: { legacy: true }, toolInput: { legacy: true }, callTool: () => Promise.resolve("legacy") },
      addEventListener: (name: string, listener: (event: { source?: object; data?: Record<string, unknown> }) => void) => {
        listeners.set(name, listener);
      },
      dispatchEvent: () => {},
      setTimeout: () => 0,
    };
    runInNewContext(CARD_MCP_APPS_SCRIPT, { window, Event: class { constructor(public type: string) {} } });
    const bridge = (window as typeof window & { mcpV3Card: {
      toolInput: Record<string, unknown>; toolOutput: Record<string, unknown>; theme: string;
      callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
    } }).mcpV3Card;
    expect(bridge.toolOutput).toEqual({ legacy: true });
    expect(await bridge.callTool("test", {})).toBe("legacy");

    const initialize = sent[0]!;
    expect(initialize).toMatchObject({ jsonrpc: "2.0", method: "ui/initialize", params: {
      protocolVersion: "2026-01-26", appInfo: { name: "mcp-v3-card" }, appCapabilities: {},
    } });
    const onMessage = listeners.get("message")!;
    onMessage({ source: {}, data: { jsonrpc: "2.0", method: "ui/notifications/tool-result",
      params: { structuredContent: { foreign: true } } } });
    expect(bridge.toolOutput).toEqual({ legacy: true });

    onMessage({ source: parent, data: { jsonrpc: "2.0", id: initialize.id, result: {
      hostContext: { theme: "dark" },
    } } });
    await Promise.resolve();
    expect(sent[1]).toMatchObject({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(bridge.theme).toBe("dark");

    onMessage({ source: parent, data: { jsonrpc: "2.0", method: "ui/notifications/tool-input",
      params: { arguments: { taskId: "task-1" } } } });
    onMessage({ source: parent, data: { jsonrpc: "2.0", method: "ui/notifications/tool-result",
      params: { structuredContent: { planId: "plan-1", steps: [] } } } });
    expect(bridge.toolInput).toEqual({ taskId: "task-1" });
    expect(bridge.toolOutput).toEqual({ planId: "plan-1", steps: [] });

    const requested = bridge.callTool("browser_progress_read", { planId: "plan-1" });
    expect(sent[2]).toMatchObject({ method: "tools/call", params: {
      name: "browser_progress_read", arguments: { planId: "plan-1" },
    } });
    onMessage({ source: parent, data: { jsonrpc: "2.0", id: sent[2]!.id, result: {
      structuredContent: { steps: [{ text: "ready" }] },
    } } });
    expect(await requested).toEqual({ structuredContent: { steps: [{ text: "ready" }] } });
  });

  it("recovers when the host begins listening after the iframe sends ui/initialize", async () => {
    const sent: Array<{ method: string; id?: string }> = [];
    const retries: Array<{ callback: () => void; delay: number }> = [];
    let hostListening = false;
    let receive: ((event: { source: object; data: Record<string, unknown> }) => void) | undefined;
    const parent = {
      postMessage(message: { method: string; id?: string }) {
        sent.push(message);
        if (hostListening && message.method === "ui/initialize") {
          receive?.({ source: parent, data: {
            jsonrpc: "2.0", id: message.id, result: { hostContext: { theme: "dark" } },
          } });
        }
      },
    };
    const window = {
      parent,
      openai: {},
      addEventListener: (name: string, handler: typeof receive) => {
        if (name === "message") receive = handler;
      },
      dispatchEvent: () => {},
      setTimeout: (callback: () => void, delay: number) => {
        retries.push({ callback, delay });
        return retries.length;
      },
    };
    runInNewContext(CARD_MCP_APPS_SCRIPT, {
      window, Event: class { constructor(public type: string) {} },
    });
    expect(sent.map((message) => message.method)).toEqual(["ui/initialize"]);
    expect(retries.length).toBeGreaterThan(0);
    expect(retries.length).toBeLessThanOrEqual(5);
    expect(retries[0]!.delay).toBeGreaterThan(0);

    // The initial postMessage was dropped: the parent created its transport later.
    hostListening = true;
    retries[0]!.callback();
    await Promise.resolve();
    expect(sent.map((message) => message.method)).toEqual([
      "ui/initialize", "ui/initialize", "ui/notifications/initialized",
    ]);
    expect(sent[1]!.id).toBe(sent[0]!.id);

    // Once the host acknowledges, outstanding timers may not resend.
    for (const retry of retries.slice(1)) retry.callback();
    expect(sent.filter((message) => message.method === "ui/initialize")).toHaveLength(2);
  });

  it("embeds standalone valid scripts and retains the legacy card appearance", () => {
    const resources = uiResourcesForManifest([
      { name: "browser_progress", _meta: { ui: { resourceUri: PROGRESS_CARD_URI } } },
      { name: "github_get_pull_request", _meta: { ui: { resourceUri: PULL_REQUEST_CARD_URI } } },
      { name: "browser_user_messages", _meta: { ui: { resourceUri: USER_MESSAGES_CARD_URI } } },
    ]);
    for (const resource of resources) {
      expect(resource.text).toContain("ui/initialize");
      expect(resource.text).toContain("ui/notifications/initialized");
      expect(resource.text).toContain("window.openai");
      const scripts = Array.from(resource.text.matchAll(/<script>([\s\S]*?)<\/script>/g), (match) => match[1]!);
      expect(scripts).toHaveLength(3);
      for (const script of scripts) expect(() => new Script(script)).not.toThrow();
    }
  });

  it("serves the current cards under the previous addresses while an update is under way", () => {
    const [card] = uiResourcesForManifest([
      { name: "browser_user_messages", _meta: { ui: { resourceUri: "ui://mcp-v3/user-messages-v5.html" } } },
    ]);
    expect(card!.uri).toBe("ui://mcp-v3/user-messages-v5.html");
    expect(card!.text).toContain("notifyIntrinsicHeight");
    const [legacyPlan] = uiResourcesForManifest([
      { name: "browser_progress", _meta: { ui: { resourceUri: "ui://mcp-v3/progress-v8.html" } } },
    ]);
    expect(legacyPlan!.uri).toBe("ui://mcp-v3/progress-v8.html");
    expect(legacyPlan!.text).toContain("browser_progress_read");
    expect(legacyPlan!.text).not.toContain('<textarea');
  });
});
