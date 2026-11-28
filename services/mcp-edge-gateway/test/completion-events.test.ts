import { describe, expect, it } from "@jest/globals";
import { CompletionEvents } from "../src/control-plane/completion-events.js";

const taskId = "11111111-1111-4111-8111-111111111111";
const watchId = "22222222-2222-4222-8222-222222222222";
const updateId = "upd_33333333-3333-4333-8333-333333333333";
const workspaceId = "mcp-access-stack";
const task = { kind: "task", workspaceId, taskId, state: "succeeded", exitCode: 0 } as const;
const checks = { kind: "checks", workspaceId, watchId, state: "passed", repository: "iFael/mcp-access-stack", commitSha: "a".repeat(40) } as const;
const update = { kind: "update", workspaceId, updateId, state: "succeeded" } as const;

function storage() {
  const values = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => structuredClone(values.get(key)) as T | undefined,
    put: async <T>(key: string, value: T) => { values.set(key, structuredClone(value)); },
  };
}
function call(name: string, args: Record<string, unknown> = {}, session = "v1/opaque-a") {
  return { jsonrpc: "2.0", method: "tools/call", id: 1,
    params: { name, arguments: args, _meta: { "openai/session": session } } };
}
function response(structuredContent: Record<string, unknown> = {}, isError = false) {
  return Response.json({ jsonrpc: "2.0", id: 1, result: {
    content: [{ type: "text", text: "native result" }], structuredContent, ...(isError ? { isError: true } : {}),
  } });
}
async function contents(res: Response) {
  return await res.json() as { result: { content: { text: string }[]; structuredContent: Record<string, unknown> } };
}
const start = (session = "v1/opaque-a") => call("run_command", { workspaceId }, session);
const running = () => response({ status: "background_task_started", task: { id: taskId, workspaceId, state: "running" } });
const read = () => call("get_background_task", { workspaceId, id: taskId });
const ended = () => response({ task: { id: taskId, workspaceId, state: "succeeded" } });
const next = (session = "v1/opaque-a") => call("get_workspace_context", { workspaceId }, session);

describe("durable completion events", () => {
  it("replays an early terminal event after restart to the exact initiating session only", async () => {
    const store = storage();
    await new CompletionEvents(store).record(task);
    const inbox = new CompletionEvents(store);
    await inbox.apply(start(), "owner", running());
    const restarted = new CompletionEvents(store);
    expect((await contents(await restarted.apply(next("v1/opaque-b"), "owner", response()))).result.content).toHaveLength(1);
    expect((await contents(await restarted.apply(next(), "other", response()))).result.content).toHaveLength(1);
    const result = (await contents(await restarted.apply(next(), "owner", response({ stable: true })))).result;
    expect(result.structuredContent).toEqual({ stable: true });
    expect(result.content[0]?.text).toContain(taskId);
    expect(result.content[0]?.text).toContain("get_background_task");
    expect(result.content[1]?.text).toBe("native result");
  });

  it("retains the notice until the same session observes the terminal native result", async () => {
    const store = storage();
    const inbox = new CompletionEvents(store);
    await inbox.apply(start(), "owner", running());
    await inbox.record(task);
    await inbox.record(task);
    expect((await contents(await inbox.apply(next(), "owner", response()))).result.content).toHaveLength(2);
    await inbox.apply(read(), "other", ended());
    await inbox.apply(call("get_background_task", { workspaceId, id: taskId }, "v1/opaque-b"), "owner", ended());
    // A poll or a repeated start in a different conversation cannot steal ownership.
    await inbox.apply(start("v1/opaque-b"), "owner", running());
    expect((await contents(await inbox.apply(next("v1/opaque-b"), "owner", response()))).result.content).toHaveLength(1);
    expect((await contents(await inbox.apply(next(), "owner", response()))).result.content).toHaveLength(2);
    await inbox.apply(read(), "owner", ended());
    await new CompletionEvents(store).record(task);
    expect((await contents(await new CompletionEvents(store).apply(next(), "owner", response()))).result.content).toHaveLength(1);
  });

  it("does not accept a terminal event from a different companion owner, even before binding", async () => {
    const inbox = new CompletionEvents(storage());
    await inbox.record(task, "other");
    await inbox.apply(start(), "owner", running());
    expect((await contents(await inbox.apply(next(), "owner", response()))).result.content).toHaveLength(1);
    await inbox.record(task, "other");
    expect((await contents(await inbox.apply(next(), "owner", response()))).result.content).toHaveLength(1);
    await inbox.record(task, "owner");
    expect((await contents(await inbox.apply(next(), "owner", response()))).result.content).toHaveLength(2);
  });

  it("ignores UI polling, unbound events, failed starts and caller-supplied IDs", async () => {
    const inbox = new CompletionEvents(storage());
    await inbox.record(task);
    await inbox.apply(start(), "owner", response({ status: "background_task_started", task: { id: taskId, workspaceId, state: "running" } }, true));
    await inbox.apply(call("get_workspace_context", { workspaceId, taskId }), "owner", response());
    expect((await contents(await inbox.apply(next(), "owner", response()))).result.content).toHaveLength(1);
    await inbox.apply(start(), "owner", running());
    for (const name of ["browser_progress_read", "browser_progress_update", "browser_progress", "browser_user_messages", "mcp_fluxo"]) {
      expect((await contents(await inbox.apply(call(name, { action: "show" }), "owner", response()))).result.content).toHaveLength(1);
    }
    expect((await contents(await inbox.apply(next(), "owner", response()))).result.content).toHaveLength(2);
  });

  it("supports watches and native update start results without treating a reused watch as a new origin", async () => {
    const inbox = new CompletionEvents(storage());
    const watch = { id: watchId, workspaceId, state: "watching" };
    await inbox.apply(call("github_start_commit_checks_watch", { workspaceId }), "owner", response({ status: "existing", watch }));
    await inbox.record(checks);
    expect((await contents(await inbox.apply(next(), "owner", response()))).result.content).toHaveLength(1);
    await inbox.apply(call("github_start_commit_checks_watch", { workspaceId }), "owner", response({ status: "started", watch }));
    await inbox.apply(call("mcp_update", { action: "start", workspaceId }), "owner", response({ update: { updateId, status: "running" } }));
    await inbox.record(update);
    const notices = (await contents(await inbox.apply(next(), "owner", response()))).result.content.map(item => item.text).join("\n");
    expect(notices).toContain(watchId);
    expect(notices).toContain("github_wait_commit_checks_watch");
    expect(notices).toContain(updateId);
    expect(notices).toContain("mcp_fluxo");
    await inbox.apply(call("mcp_update", { action: "read", workspaceId, updateId }), "owner", response({ update: { updateId, status: "succeeded" } }));
    expect((await contents(await inbox.apply(next(), "owner", response()))).result.content.map(item => item.text).join("\n")).not.toContain(updateId);
  });

  it("orders versioned update events across resume of the same update", async () => {
    const inbox = new CompletionEvents(storage());
    const ts = (second: number) => new Date(second * 1000).toISOString();
    const observe = (action: string, status: string, second: number) => inbox.apply(
      call("mcp_update", { action, workspaceId, updateId }), "owner",
      response({ update: { updateId, status, updatedAt: ts(second) } }));
    await observe("start", "running", 1);
    const failure = { ...update, state: "failed" as const, occurredAt: ts(2) };
    await inbox.record(failure);
    expect((await contents(await inbox.apply(next(), "owner", response()))).result.content).toHaveLength(2);
    await observe("read", "failed", 2);
    await observe("resume", "running", 3);
    await inbox.record(failure);
    expect((await contents(await inbox.apply(next(), "owner", response()))).result.content).toHaveLength(1);
    await inbox.record({ ...failure, occurredAt: ts(4) });
    await inbox.record(failure);
    expect((await contents(await inbox.apply(next(), "owner", response()))).result.content).toHaveLength(2);
    await observe("read", "failed", 4);
    expect((await contents(await inbox.apply(next(), "owner", response()))).result.content).toHaveLength(1);
  });

  it("does not resurrect a notice if the terminal result was read before the event arrived", async () => {
    const inbox = new CompletionEvents(storage());
    await inbox.apply(start(), "owner", running());
    await inbox.apply(read(), "owner", ended());
    await inbox.record(task);
    await inbox.record({ ...task, state: "failed", exitCode: 1 });
    expect((await contents(await inbox.apply(next(), "owner", response()))).result.content).toHaveLength(1);
  });
});
