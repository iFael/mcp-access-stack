import { parseWakeEvent, type WakeEvent } from "@mcp-access-stack/edge-protocol";
import { progressSession, type ProgressStorage } from "./progress-card.js";

const STORAGE_KEY = "completion-events-v1";
const MAX_RECORDS = 500;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

type Origin = { userId: string; session: string };
type Entry = {
  key: string;
  touchedAt: number;
  origin?: Origin;
  event?: WakeEvent;
  eventOwner?: string;
  observedState?: string;
  observedAt?: string;
};

type Operation = {
  key: string;
  state: string;
  created: boolean;
  updatedAt?: string;
};

// Independent of the Fluxo checklist: a change of plan/title never removes an
// operation's origin. A notice is not an acknowledgement of delivery. Keep
// replaying it until the originating session reads the actual native outcome.
export class CompletionEvents {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: Pick<ProgressStorage, "get" | "put">,
    private readonly now: () => number = Date.now,
  ) {}

  async record(event: WakeEvent, ownerUserId?: string): Promise<"stored" | "duplicate" | "rejected"> {
    const parsed = parseWakeEvent(event);
    if (!parsed) return "rejected";
    return this.serial(async () => {
      const entries = await this.load();
      const key = eventKey(parsed);
      const previous = entries.find(item => item.key === key);
      if (ownerUserId && previous?.origin && previous.origin.userId !== ownerUserId) return "rejected";
      if (ownerUserId && previous?.event && previous.eventOwner !== ownerUserId) return "rejected";
      // Update records can transition through confirmation, failure and resume.
      // A versioned older/replayed event must not supersede a newer one.
      if (parsed.kind === "update" && previous?.event?.kind === "update" &&
          previous.event.occurredAt && (!parsed.occurredAt || parsed.occurredAt <= previous.event.occurredAt)) return "duplicate";
      if (previous?.event?.state === parsed.state &&
          (parsed.kind !== "update" || !parsed.occurredAt) &&
          previous.eventOwner === ownerUserId) return "duplicate";
      const entry: Entry = {
        key, touchedAt: this.now(),
        ...(previous?.origin ? { origin: previous.origin } : {}),
        ...(previous?.observedState ? { observedState: previous.observedState } : {}),
        ...(previous?.observedAt ? { observedAt: previous.observedAt } : {}),
        event: parsed, ...(ownerUserId ? { eventOwner: ownerUserId } : {}),
      };
      await this.save(entries, entry);
      return "stored";
    });
  }

  async apply(body: unknown, userId: string | undefined, response: Response): Promise<Response> {
    const session = progressSession(body);
    if (!userId || !session || !isRecord(body) || body.jsonrpc !== "2.0" || body.method !== "tools/call" || !isRecord(body.params)) return response;
    const name = body.params.name;
    const args = isRecord(body.params.arguments) ? body.params.arguments : {};
    if (typeof name !== "string" || name.startsWith("__mcp_v3_internal_") ||
        name.startsWith("browser_progress") || name.startsWith("browser_user_") ||
        (name === "mcp_fluxo" && args.operation !== "update_mcp")) return response;
    if (!response.ok) return response;
    const origin = { userId, session };
    if (!TASK_STARTS.has(name) && !TASK_READS.has(name) && !WATCH_READS.has(name) &&
        name !== "github_start_commit_checks_watch" && name !== "mcp_update" && name !== "mcp_fluxo" &&
        !await this.serial(async () => (await this.load()).some(item => item.origin && sameOrigin(item.origin, origin) && pending(item)))) return response;
    let envelope: unknown;
    try { envelope = await response.clone().json(); } catch { return response; }
    if (!isRecord(envelope) || !isRecord(envelope.result) || envelope.result.isError === true ||
        !Array.isArray(envelope.result.content)) return response;
    const result = envelope.result;
    const content = result.content as unknown[];
    const structured = isRecord(result.structuredContent) ? result.structuredContent : {};
    const notices = await this.serial(async () => {
      let entries = await this.load();
      const operations = observedOperations(name, args, structured);
      let changed = false;
      for (const operation of operations) {
        const previous = entries.find(item => item.key === operation.key);
        if (previous?.origin && !sameOrigin(previous.origin, origin)) continue;
        if (!previous?.origin && !operation.created) continue;
        const ownerMatches = !previous?.eventOwner || previous.eventOwner === userId;
        const entry: Entry = {
          key: operation.key, touchedAt: this.now(), origin,
          ...(previous?.event && ownerMatches ? { event: previous.event } : {}),
          ...(previous?.eventOwner && ownerMatches ? { eventOwner: previous.eventOwner } : {}),
          observedState: operation.state,
          ...(operation.updatedAt ? { observedAt: operation.updatedAt } : {}),
        };
        // A duplicate running result cannot undo an already observed terminal
        // task/watch. Versioned updates may legitimately start another phase.
        if (previous?.observedState && !isActive(previous.observedState) && isActive(operation.state) &&
            (!operation.updatedAt || (previous.observedAt && operation.updatedAt <= previous.observedAt))) continue;
        if (previous?.observedAt && operation.updatedAt && operation.updatedAt < previous.observedAt) continue;
        entries = [...entries.filter(item => item.key !== entry.key), entry];
        changed = true;
      }
      if (changed) await this.storage.put(STORAGE_KEY, entries.slice(-MAX_RECORDS));
      return entries.filter(item => item.origin && sameOrigin(item.origin, origin) && pending(item))
        .slice(0, 5).map(item => notice(item.event!));
    });
    if (notices.length === 0) return response;
    // Only the native model-visible text changes; structured results, resource
    // cards, tool schemas and their operation receipts remain unchanged.
    result.content = [...notices.map(text => ({ type: "text", text })), ...content];
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.set("content-type", "application/json; charset=utf-8");
    headers.set("cache-control", "no-store");
    return new Response(JSON.stringify(envelope), { status: response.status, headers });
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.tail.then(run, run);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async load(): Promise<Entry[]> {
    const entries = await this.storage.get<Entry[]>(STORAGE_KEY) ?? [];
    return entries.filter(item => this.now() - item.touchedAt < RETENTION_MS).slice(-MAX_RECORDS);
  }

  private async save(entries: Entry[], entry: Entry): Promise<void> {
    await this.storage.put(STORAGE_KEY, [...entries.filter(item => item.key !== entry.key), entry].slice(-MAX_RECORDS));
  }
}

function sameOrigin(a: Origin, b: Origin): boolean {
  return a.userId === b.userId && a.session === b.session;
}

function eventKey(event: WakeEvent): string {
  const id = event.kind === "task" ? event.taskId : event.kind === "checks" ? event.watchId : event.updateId;
  return JSON.stringify([event.kind, event.workspaceId, id]);
}

function isActive(state: string): boolean {
  return ["starting", "running", "watching"].includes(state);
}

function pending(entry: Entry): boolean {
  if (!entry.event) return false;
  if (entry.event.kind === "update" && entry.event.occurredAt && entry.observedAt) {
    return entry.event.occurredAt > entry.observedAt;
  }
  if (entry.event.kind !== "update" && entry.observedState && !isActive(entry.observedState)) return false;
  return entry.event.state !== entry.observedState;
}

const TASK_STARTS = new Set(["run_command", "start_background_task", "workspace_install_dependencies", "prepare_release"]);
const TASK_READS = new Set(["get_background_task", "get_background_tasks", "wait_background_task", "wait_background_tasks",
  "list_background_tasks", "read_background_task_output", "cancel_background_task"]);
const WATCH_READS = new Set(["github_get_commit_checks_watches", "github_wait_commit_checks_watch"]);
const TASK_STATES = new Set(["starting", "running", "succeeded", "failed", "cancelled"]);
const WATCH_STATES = new Set(["watching", "passed", "failed", "timed_out", "error"]);
const UPDATE_STATES = new Set(["running", "succeeded", "failed", "needs_confirmation"]);

// Only recognized native start results can establish an origin. Read results
// acknowledge existing origins, never establish a new one using caller IDs.
function observedOperations(name: string, args: Record<string, unknown>, content: Record<string, unknown>): Operation[] {
  const operations: Operation[] = [];
  function add(kind: WakeEvent["kind"], value: unknown, created: boolean) {
    if (!isRecord(value)) return;
    const id = kind === "update" ? value.updateId : value.id;
    const workspace = kind === "update" ? args.workspaceId : value.workspaceId;
    const state = kind === "update" ? value.status : value.state;
    const states = kind === "task" ? TASK_STATES : kind === "checks" ? WATCH_STATES : UPDATE_STATES;
    if (typeof id !== "string" || !(kind === "update" ? id.startsWith("upd_") && UUID.test(id.slice(4)) : UUID.test(id)) ||
        typeof workspace !== "string" || !WORKSPACE.test(workspace) || workspace !== args.workspaceId ||
        typeof state !== "string" || !states.has(state)) return;
    const updatedAt = kind === "update" && typeof value.updatedAt === "string" ? value.updatedAt : undefined;
    operations.push({ key: JSON.stringify([kind, workspace, id]), state, created: created && isActive(state),
      ...(updatedAt ? { updatedAt } : {}) });
  }
  if (content.status === "background_task_started" &&
      TASK_STARTS.has(name)) {
    add("task", content.task, true);
  } else if (TASK_READS.has(name)) {
    add("task", content.task, false);
    for (const task of Array.isArray(content.tasks) ? content.tasks : []) add("task", task, false);
    for (const item of Array.isArray(content.items) ? content.items : []) {
      if (isRecord(item)) add("task", item.task, false);
    }
  } else if (name === "github_start_commit_checks_watch") {
    add("checks", content.watch, content.status === "started");
  } else if (WATCH_READS.has(name)) {
    add("checks", content.watch, false);
    for (const watch of Array.isArray(content.watches) ? content.watches : []) add("checks", watch, false);
  } else if (name === "mcp_update" || (name === "mcp_fluxo" && args.operation === "update_mcp")) {
    add("update", content.update, args.action === "start");
  }
  return operations;
}

function notice(event: WakeEvent): string {
  const target = event.kind === "task"
    ? { tool: "get_background_task", args: { workspaceId: event.workspaceId, id: event.taskId } }
    : event.kind === "checks"
      ? { tool: "github_wait_commit_checks_watch", args: { workspaceId: event.workspaceId, id: event.watchId } }
      : { tool: "mcp_fluxo", args: { operation: "update_mcp", action: "read", workspaceId: event.workspaceId, updateId: event.updateId } };
  return "[MCP V3 — evento de conclusão] Estado observado: " + event.state +
    ". Reconcilie a mesma operação com " + target.tool + " " + JSON.stringify(target.args) +
    ". O evento não autoriza repetir a operação, confirmar, publicar ou avançar outro gate.";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
