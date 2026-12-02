import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@jest/globals";
import { ChatWake, chatWakeText, type ChatWakeOutcome, type ChatWakeStatus, type ChatWakeTarget } from "../../../src/companion/chat-wake.js";
import { ConversationBook, type OpenConversation } from "../../../src/companion/conversation-book.js";
import {
  createDesktopChatAppTarget,
  DESKTOP_CHAT_APP_SCRIPT,
  parseDesktopChatAppInspect,
  parseDesktopChatAppResult,
} from "../../../src/companion/desktop-chat-app.js";

function target(name: ChatWakeTarget["name"], outcomes: ChatWakeOutcome[]): ChatWakeTarget & { texts: string[] } {
  const texts: string[] = [];
  return {
    name,
    texts,
    deliver: async (text) => {
      texts.push(text);
      return { outcome: outcomes.length > 1 ? outcomes.shift()! : outcomes[0]! };
    },
  };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Condition not reached.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("ChatWake per conversation", () => {
  it("writes each notice only in its own conversation, holds the others and notifies each one once", async () => {
    const delivered: Array<{ text: string; conversationId?: string }> = [];
    let shown = "conversation-b";
    const app: ChatWakeTarget = { name: "app", deliver: async (text, conversationId) => {
      delivered.push({ text, ...(conversationId === undefined ? {} : { conversationId }) });
      return { outcome: conversationId === shown ? "sent" : "elsewhere" };
    } };
    const notices: Array<{ title: string; body: string }> = [];
    const owners: Record<string, string> = { "task-a": "conversation-a", "task-b": "conversation-b" };
    const wake = new ChatWake({ targets: () => [app], spacingMs: 1, retryMs: 10,
      notify: (notice) => { notices.push(notice); },
      conversationOf: (event) => (event.kind === "task" ? owners[event.taskId] : undefined) });
    wake.queue({ kind: "task", taskId: "task-a", state: "succeeded" });
    wake.queue({ kind: "task", taskId: "task-b", state: "failed" });
    wake.queue({ kind: "message", messageId: "msg_cccccccc", text: "de onde?" });
    await until(() => wake.status().recent.length === 1);
    expect(delivered.find((entry) => entry.text.includes("task-b"))).toEqual(
      { text: expect.stringContaining("task-b"), conversationId: "conversation-b" });
    expect(delivered.some((entry) => entry.text.includes("task-a") && entry.text.includes("task-b"))).toBe(false);
    // Conversation A is not open: retried, never written elsewhere, notified once.
    await until(() => delivered.filter((entry) => entry.conversationId === "conversation-a").length >= 3);
    expect(notices).toEqual([{ title: "O agente tem novidade no ChatGPT", body: expect.stringContaining("task-a") }]);
    // Nobody knows the message's conversation: it is never written anywhere, and the user is not told about their own words.
    expect(delivered.some((entry) => entry.text.includes("de onde?"))).toBe(false);
    expect(wake.status()).toMatchObject({ waiting: 2 });
    // The user opens conversation A: the notice goes in there.
    shown = "conversation-a";
    await until(() => wake.status().recent.length === 2);
    expect(delivered.at(-1)).toEqual({ text: expect.stringContaining("task-a"), conversationId: "conversation-a" });
    expect(notices).toHaveLength(1);
    wake.close();
  });

  it.each(["succeeded", "failed"] as const)("notifies the user immediately of update %s even without an exact conversation", async (state) => {
    const notices: Array<{ title: string; body: string }> = [];
    const app = target("app", ["busy"]);
    const wake = new ChatWake({ targets: () => [app], spacingMs: 1, retryMs: 10,
      notify: notice => notices.push(notice), conversationOf: () => undefined });
    try {
      const event = { kind: "update", updateId: "upd-1", workspaceId: "w", state } as const;
      wake.queue(event);
      expect(notices).toEqual([{
        title: state === "succeeded" ? "MCP V3 — atualização concluída" : "MCP V3 — atualização interrompida",
        body: expect.stringContaining("upd-1"),
      }]);
      expect(notices[0]!.body).not.toContain("eu escrevo lá");
      if (state === "succeeded") expect(notices[0]!.body).toContain("recarregar");
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(notices).toHaveLength(1);
      expect(app.texts).toHaveLength(0);
    } finally { wake.close(); }
  });

  it("notifies an update that waits for confirmation at once, and keeps the user's words with no time limit", async () => {
    let now = 0;
    const notices: Array<{ title: string; body: string }> = [];
    const app = target("app", ["elsewhere"]);
    const wake = new ChatWake({ targets: () => [app], now: () => now, spacingMs: 1, retryMs: 60_000, ttlMs: 1_000,
      notify: (notice) => { notices.push(notice); }, conversationOf: () => "conversation-a" });
    wake.queue({ kind: "update", updateId: "upd-1", workspaceId: "w", state: "needs_confirmation" });
    expect(notices).toEqual([{ title: "O agente espera sua confirmação", body: expect.stringContaining("upd-1") }]);
    wake.queue({ kind: "message", messageId: "msg_dddddddd", text: "Escolho A) Manter" });
    await until(() => app.texts.length === 1);
    await wake.settled();
    expect(notices).toHaveLength(1);
    now = 10_000;
    (wake as unknown as { start(): void }).start();
    await until(() => app.texts.length === 2);
    await wake.settled();
    expect(app.texts[1]).toBe("Escolho A) Manter");
    wake.close();
  });
});

describe("ConversationBook", () => {
  it("remembers an exact host chat ID across companion restarts", async () => {
    const file = path.join(await mkdtemp(path.join(os.tmpdir(), "book-")), "state", "conversation-book.json");
    const id = "6720f1c2-0a1b-4c5d-8e9f-123456789abc";
    const open = async () => [{ conversationId: "id:" + id, answering: true }];
    const before = new ConversationBook({ openConversations: open, file });
    before.noteCall({ session: "id:" + id, ids: ["upd_1"] });
    const update = { kind: "update", updateId: "upd_1", workspaceId: "w", state: "succeeded" } as const;
    expect(before.conversationOf(update)).toBe("id:" + id);
    const after = new ConversationBook({ openConversations: open, file });
    expect(after.conversationOf(update)).toBe("id:" + id);
  });

  it("files a card message under the one conversation the app shows, with nothing learned yet", async () => {
    let open: OpenConversation[] = [{ conversationId: "title:Homologar cartão", answering: false }];
    const book = new ConversationBook({ openConversations: async () => open });
    await book.noteCardMessage("msg_1");
    expect(book.conversationOf({ kind: "message", messageId: "msg_1", text: "oi", taskId: "t1" })).toBe("title:Homologar cartão");

    // Two conversations shown: it waits for what the looks learn.
    open = [...open, { conversationId: "title:Outra", answering: false }];
    await book.noteCardMessage("msg_2");
    expect(book.conversationOf({ kind: "message", messageId: "msg_2", text: "oi", taskId: "t1" })).toBeUndefined();
  });

  it("never learns Chat B as the origin of Chat A's task from the foreground window", async () => {
    let looks = 0;
    const book = new ConversationBook({
      openConversations: async () => { looks++; return [{ conversationId: "title:Chat B", answering: true }]; },
    });
    const task = { kind: "task", taskId: "task-A", workspaceId: "project-A", state: "succeeded" } as const;
    book.noteCall({ session: "v1/opaque-session-of-A", ids: ["task-A"] });
    book.noteCall({ session: "v1/opaque-session-of-A", ids: [] });
    book.noteCall({ session: "v1/opaque-session-of-A", ids: [] });
    expect(book.conversationOf(task)).toBeUndefined();
    expect(looks).toBe(0);
    expect(book.conversationOf({ kind: "task", taskId: "unrelated", state: "succeeded" })).toBeUndefined();
  });

  it("does not trust a legacy persisted title binding from another chat", async () => {
    const file = path.join(await mkdtemp(path.join(os.tmpdir(), "book-legacy-")), "conversation-book.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, JSON.stringify({
      sessionOfId: [["task-A", "v1/opaque-session-of-A"]],
      conversationOfSession: [["v1/opaque-session-of-A", "title:Chat B"]],
      lastSeen: [["v1/opaque-session-of-A", "title:Chat B"]],
    }));
    const book = new ConversationBook({ file, openConversations: async () => [{ conversationId: "title:Chat B", answering: false }] });
    expect(book.conversationOf({ kind: "task", taskId: "task-A", state: "succeeded" })).toBeUndefined();
  });

  it("keeps a task in the queue rather than sending to a different active project", async () => {
    const delivered: string[] = [];
    const book = new ConversationBook({ openConversations: async () => [{ conversationId: "title:Chat B", answering: true }] });
    book.noteCall({ session: "v1/opaque-session-of-A", ids: ["task-A"] });
    const app: ChatWakeTarget = { name: "app", deliver: async (_text, id) => {
      if (id === "title:Chat B") delivered.push("Chat B");
      return { outcome: id === "title:Chat B" ? "sent" : "elsewhere" };
    } };
    const wake = new ChatWake({ targets: () => [app], conversationOf: (event) => book.conversationOf(event),
      spacingMs: 1, retryMs: 60_000 });
    try {
      wake.queue({ kind: "task", taskId: "task-A", workspaceId: "project-A", state: "succeeded" });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(delivered).toHaveLength(0);
      expect(wake.status().recent).toHaveLength(0);
    } finally { wake.close(); }
  });

  it("parses what the app shows without writing", () => {
    expect(parseDesktopChatAppInspect('{"outcome":"inspect","conversationId":"title:Teste funcional inconclusivo","answering":true}'))
      .toEqual([{ conversationId: "title:Teste funcional inconclusivo", answering: true }]);
    expect(parseDesktopChatAppInspect('{"outcome":"inspect","conversationId":"id:6720f1c2-0a1b","answering":false}'))
      .toEqual([{ conversationId: "id:6720f1c2-0a1b", answering: false }]);
    expect(parseDesktopChatAppInspect('{"outcome":"inspect","conversationId":"","answering":true}')).toEqual([]);
    expect(parseDesktopChatAppInspect('{"outcome":"inspect","conversationId":"Conversa","answering":true}')).toEqual([]);
    expect(parseDesktopChatAppResult('{"outcome":"elsewhere","detail":"other-conversation"}'))
      .toEqual({ outcome: "elsewhere", detail: "other-conversation" });
    expect(DESKTOP_CHAT_APP_SCRIPT).toContain("MCP_V3_WAKE_CONVERSATION");
    expect(DESKTOP_CHAT_APP_SCRIPT).toContain("'switched'");
  });

  it("reads a title with accents the way the script escapes it", () => {
    expect(DESKTOP_CHAT_APP_SCRIPT).toContain("[^\\x00-\\x7F]");
    expect(parseDesktopChatAppInspect('{"outcome":"inspect","conversationId":"title:Homologa\\u00e7\\u00e3o MCP V3","answering":true}'))
      .toEqual([{ conversationId: "title:Homologação MCP V3", answering: true }]);
  });
});

describe("ChatWake", () => {
  it("does not repeat a completed task queued twice before the first send", async () => {
    const app = target("app", ["sent"]);
    const wake = new ChatWake({ targets: () => [app], spacingMs: 1, retryMs: 10 });
    const task = { kind: "task", taskId: "task-dup", workspaceId: "w", state: "succeeded" } as const;
    wake.queue(task);
    wake.queue({ ...task });
    await until(() => wake.status().recent.length === 1);
    expect(app.texts).toHaveLength(1);
    expect(app.texts[0]!.match(/A tarefa em segundo plano/g)).toHaveLength(1);
    wake.close();
  });

  it("does not requeue the same task during a delivery already in progress", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const texts: string[] = [];
    const app: ChatWakeTarget = { name: "app", deliver: async (text) => {
      texts.push(text);
      await gate;
      return { outcome: "sent" };
    } };
    const wake = new ChatWake({ targets: () => [app], spacingMs: 1, retryMs: 10 });
    const task = { kind: "task", taskId: "task-inflight", workspaceId: "w", state: "succeeded" } as const;
    wake.queue(task);
    await until(() => texts.length === 1);
    wake.queue({ ...task });
    release();
    await until(() => wake.status().waiting === 0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(texts).toHaveLength(1);
    wake.close();
  });

  it("remembers a sent task across replays and companion restarts", async () => {
    const file = path.join(await mkdtemp(path.join(os.tmpdir(), "wake-receipts-")), "state", "wake-receipts.json");
    const app = target("app", ["sent"]);
    const task = { kind: "task", taskId: "task-restart", workspaceId: "w", state: "succeeded" } as const;
    const first = new ChatWake({ targets: () => [app], receiptFile: file, spacingMs: 1 });
    first.queue(task);
    await until(() => first.status().recent.length === 1);
    first.queue({ ...task });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(app.texts).toHaveLength(1);
    first.close();
    const afterRestart = new ChatWake({ targets: () => [app], receiptFile: file, spacingMs: 1 });
    afterRestart.queue({ ...task });
    expect(afterRestart.status().waiting).toBe(0);
    expect(app.texts).toHaveLength(1);
    afterRestart.close();
  });

  it("does not record a declined send as delivered across a restart", async () => {
    const file = path.join(await mkdtemp(path.join(os.tmpdir(), "wake-retry-")), "wake-receipts.json");
    const task = { kind: "task", taskId: "task-retry", workspaceId: "w", state: "succeeded" } as const;
    const busy = target("app", ["busy"]);
    const first = new ChatWake({ targets: () => [busy], receiptFile: file, spacingMs: 1, retryMs: 60_000 });
    first.queue(task);
    await until(() => busy.texts.length === 1);
    await first.settled();
    first.close();

    const available = target("app", ["sent"]);
    const restarted = new ChatWake({ targets: () => [available], receiptFile: file, spacingMs: 1 });
    restarted.queue({ ...task });
    await until(() => restarted.status().recent.length === 1);
    expect(available.texts).toHaveLength(1);
    restarted.close();
  });

  it("only acknowledges notices actually rendered, sending the remainder in later bounded batches", async () => {
    const app = target("app", ["sent"]);
    const sent: string[] = [];
    const wake = new ChatWake({ targets: () => [app], spacingMs: 1, retryMs: 10,
      onSent: events => {
        for (const event of events) if (event.kind === "task") sent.push(event.taskId);
      } });
    try {
      const ids = Array.from({ length: 7 }, (_, i) => `task-batch-${i}-end`);
      for (const taskId of ids) wake.queue({ kind: "task", taskId, workspaceId: "w", state: "succeeded" });
      await until(() => wake.status().waiting === 0);
      expect(app.texts).toHaveLength(2);
      expect(sent).toEqual(ids);
      for (const id of ids) expect(app.texts.filter(text => text.includes(id))).toHaveLength(1);
    } finally { wake.close(); }
  });

  it("retries busy sends without treating them as delivered and distinguishes workspaces", async () => {
    const app = target("app", ["busy", "sent", "sent"]);
    const wake = new ChatWake({ targets: () => [app], spacingMs: 1, retryMs: 10 });
    const task = { kind: "task", taskId: "task-across", workspaceId: "first", state: "succeeded" } as const;
    wake.queue(task);
    wake.queue({ ...task });
    await until(() => wake.status().recent.length === 1);
    expect(app.texts).toHaveLength(2); // Busy was retried, never lost.
    wake.queue({ ...task, workspaceId: "second" });
    await until(() => wake.status().recent.length === 2);
    expect(app.texts).toHaveLength(3);
    wake.close();
  });

  it("writes what the user wrote in the ChatGPT app as they wrote it, with short notes for the rest", async () => {
    const app = target("app", ["sent"]);
    const statuses: ChatWakeStatus[] = [];
    const sent: unknown[] = [];
    const wake = new ChatWake({ targets: () => [app], onStatus: (status) => statuses.push(status),
      onSent: (events) => sent.push(...events), spacingMs: 10, retryMs: 10 });
    wake.queue({ kind: "message", messageId: "msg_aaaaaaaa", text: "Use o CPF do titular" });
    wake.queue({ kind: "task", taskId: "0f8fad5b-d9cb-469f-a165-70867728950e", state: "failed", exitCode: 1 });
    await until(() => wake.status().recent.length === 1);
    expect(app.texts).toEqual([chatWakeText([
      { kind: "message", messageId: "msg_aaaaaaaa", text: "Use o CPF do titular" },
      { kind: "task", taskId: "0f8fad5b-d9cb-469f-a165-70867728950e", state: "failed", exitCode: 1 },
    ])]);
    expect(app.texts[0]).toBe("Use o CPF do titular\n\n" +
      "[MCP V3] A tarefa em segundo plano 0f8fad5b-d9cb-469f-a165-70867728950e terminou: failed, código 1. Veja com get_background_task.");
    expect(sent).toEqual([expect.objectContaining({ messageId: "msg_aaaaaaaa" }), expect.objectContaining({ kind: "task" })]);
    expect(chatWakeText([{ kind: "message", messageId: "msg_bbbbbbbb", text: "  só isso  " }])).toBe("só isso");
    expect(chatWakeText([{ kind: "checks", watchId: "w-1", workspaceId: "mcp-access-stack", repository: "iFael/mcp-access-stack",
      commitSha: "abcdef1234567890abcdef1234567890abcdef12", state: "failed" }])).toBe(
      "[MCP V3] O CI de iFael/mcp-access-stack em abcdef1 terminou: falhou (acompanhamento w-1, workspace mcp-access-stack). " +
      "Veja com github_wait_commit_checks_watch.");
    expect(chatWakeText([{ kind: "update", updateId: "upd_00000000-0000-4000-8000-000000000001", workspaceId: "mcp-access-stack",
      state: "needs_confirmation" }])).toBe("[MCP V3] A atualização do MCP upd_00000000-0000-4000-8000-000000000001 espera uma " +
      "confirmação (workspace mcp-access-stack). Veja com mcp_fluxo " +
      '{"operation":"update_mcp","action":"read","workspaceId":"mcp-access-stack","updateId":"upd_00000000-0000-4000-8000-000000000001"}.');
    expect(wake.status()).toEqual({ enabled: true, waiting: 0,
      recent: [{ at: expect.any(Number), kinds: ["message", "task"], target: "app" }] });
    expect(statuses.at(-1)).toEqual(wake.status());
    wake.close();
  });

  it("waits while ChatGPT answers and writes once it stops", async () => {
    const app = target("app", ["unavailable", "busy", "sent"]);
    const wake = new ChatWake({ targets: () => [app], spacingMs: 1, retryMs: 20 });
    wake.queue({ kind: "handback", tabId: "personal:7", reason: "Faça login" });
    await until(() => wake.status().recent.length === 1);
    expect(app.texts).toHaveLength(3);
    expect(wake.status().recent[0]).toMatchObject({ kinds: ["handback"], target: "app" });
    wake.close();
  });

  it("drops what the agent already got, and a handback the agent took with browser_wait", async () => {
    const app = target("app", ["sent"]);
    let open = true;
    const wake = new ChatWake({ targets: () => [app], isOpen: () => open, spacingMs: 1, retryMs: 1 });
    open = false;
    wake.queue({ kind: "message", messageId: "msg_aaaaaaaa", text: "Use o CPF do titular" });
    await wake.settled();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(app.texts).toEqual([]);
    expect(wake.status().waiting).toBe(0);

    const later = new ChatWake({ targets: () => [target("app", ["busy"])], retryMs: 60_000 });
    later.queue({ kind: "handback", tabId: "personal:7" });
    later.resolveHandback("personal:7");
    expect(later.status().waiting).toBe(0);
    later.close();
    wake.close();
  });

  it("never writes again a message that went with a call's result", async () => {
    const app = target("app", ["busy", "sent"]);
    let taken = false;
    const wake = new ChatWake({ targets: () => [app], isOpen: () => !taken, spacingMs: 1, retryMs: 10 });
    wake.queue({ kind: "message", messageId: "msg_aaaaaaaa", text: "Atualize a .codex" });
    // The agent is answering; meanwhile its next call carries the message.
    await until(() => app.texts.length === 1);
    taken = true;
    await until(() => wake.status().waiting === 0);
    expect(app.texts).toEqual(["Atualize a .codex"]);
    expect(wake.status().recent).toEqual([]);
    wake.close();
  });

  it("does nothing while off, and says why it could not write", async () => {
    const app = target("app", ["failed"]);
    const wake = new ChatWake({ targets: () => [app], spacingMs: 1, retryMs: 60_000 });
    wake.setEnabled(false);
    wake.queue({ kind: "message", messageId: "msg_aaaaaaaa", text: "Use o CPF do titular" });
    expect(wake.status()).toEqual({ enabled: false, waiting: 0, recent: [] });
    wake.setEnabled(true);
    wake.queue({ kind: "message", messageId: "msg_aaaaaaaa", text: "Use o CPF do titular" });
    await until(() => wake.status().lastError !== undefined);
    expect(wake.status()).toMatchObject({ waiting: 1, lastError: "Não consegui escrever no app do ChatGPT." });
    wake.close();
  });
});

describe("the ChatGPT app for Windows", () => {
  it("runs the UI Automation script hidden, with the notice in the environment and not on the command line", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "mcp-v3-chat-wake-"));
    const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
    const app = createDesktopChatAppTarget({
      scriptDirectory: directory,
      powershellPath: "powershell.exe",
      spawnProcess: ((command: string, args: string[], options: Record<string, unknown>) => {
        calls.push({ command, args, options });
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: () => true });
        (child.stdout as EventEmitter & { setEncoding(): void }).setEncoding = () => undefined;
        setImmediate(() => {
          child.stdout.emit("data", "{\"outcome\":\"sent\"}\r\n");
          child.emit("close", 0);
        });
        return child;
      }) as never,
    })!;
    await expect(app.deliver("[MCP V3, aviso]", "id:6720f1c2-0a1b-4c5d-8e9f-123456789abc")).resolves.toEqual({ outcome: "sent" });
    const [call] = calls;
    expect(call!.args).toEqual(["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File",
      path.join(directory, "chat-wake-app.ps1")]);
    expect(call!.args.join(" ")).not.toContain("aviso");
    expect(call!.options).toMatchObject({ windowsHide: true, env: expect.objectContaining({ MCP_V3_WAKE_TEXT: "[MCP V3, aviso]", MCP_V3_WAKE_CONVERSATION: "id:6720f1c2-0a1b-4c5d-8e9f-123456789abc" }) });
    const script = await readFile(path.join(directory, "chat-wake-app.ps1"), "utf8");
    expect(script).toContain("$env:MCP_V3_WAKE_TEXT");
    expect(script).not.toMatch(/SendKeys|Clipboard/u);
  });

  it("refuses to send when only a title or no verified chat ID is supplied", async () => {
    let spawned = 0;
    const app = createDesktopChatAppTarget({
      scriptDirectory: path.join(os.tmpdir(), "unused-wake-script"),
      spawnProcess: (() => { spawned++; throw new Error("must not spawn"); }) as never,
    })!;
    await expect(app.deliver("notice")).resolves.toEqual({ outcome: "elsewhere", detail: "unverified-conversation-id" });
    await expect(app.deliver("notice", "title:Chat B")).resolves.toEqual({ outcome: "elsewhere", detail: "unverified-conversation-id" });
    await expect(app.deliver("notice", "id:invalid")).resolves.toEqual({ outcome: "elsewhere", detail: "unverified-conversation-id" });
    expect(spawned).toBe(0);
    expect(DESKTOP_CHAT_APP_SCRIPT).toContain("unverified-conversation-id");
  });

  (process.platform === "win32" ? it : it.skip)("is a script Windows PowerShell parses", () => {
    const errors = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$e = $null; [void][System.Management.Automation.Language.Parser]::ParseInput($env:SCRIPT_UNDER_TEST, [ref]$null, [ref]$e); $e.Count"],
    { env: { ...process.env, SCRIPT_UNDER_TEST: DESKTOP_CHAT_APP_SCRIPT }, encoding: "utf8" });
    expect(errors.trim()).toBe("0");
  });

  it("reads only the outcomes it knows", () => {
    expect(parseDesktopChatAppResult("{\"outcome\":\"busy\"}")).toEqual({ outcome: "busy" });
    expect(parseDesktopChatAppResult("{\"outcome\":\"typing\",\"detail\":\"x\"}")).toEqual({ outcome: "typing", detail: "x" });
    expect(parseDesktopChatAppResult("{\"outcome\":\"launch\"}")).toMatchObject({ outcome: "failed" });
    expect(parseDesktopChatAppResult("")).toMatchObject({ outcome: "failed" });
    expect(parseDesktopChatAppResult("{\"outcome\":\"sent\",\"front\":\"restored\"}")).toEqual({ outcome: "sent", front: "restored" });
    expect(parseDesktopChatAppResult("{\"outcome\":\"sent\",\"front\":\"x\"}")).toEqual({ outcome: "sent" });
  });

  it("waits for an idle app and takes a refused send as busy, never as sent", () => {
    expect(DESKTOP_CHAT_APP_SCRIPT).toContain("detail = 'just-answered'");
    expect(DESKTOP_CHAT_APP_SCRIPT).toContain("steering requires|compatible turn");
    expect(DESKTOP_CHAT_APP_SCRIPT).toContain("outcome = 'busy'; detail = 'steering-refused'");
  });

  it("gives the front back to the window the user had there", () => {
    expect(DESKTOP_CHAT_APP_SCRIPT).toContain("$before = [McpV3Front]::GetForegroundWindow()");
    expect(DESKTOP_CHAT_APP_SCRIPT).toContain("[McpV3Front]::GiveBack($script:front)");
  });
});
