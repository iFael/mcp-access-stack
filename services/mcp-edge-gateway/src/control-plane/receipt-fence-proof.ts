import { parseAuthenticatedEdgePrincipal, type AuthenticatedEdgePrincipal } from "@mcp-access-stack/edge-protocol";
import { INTERNAL_COMMIT_BRANCH_TOOL, INTERNAL_VALIDATION_REF_TOOL, INTERNAL_RECEIPT_FENCE_PROBE_TOOL, RECEIPT_FENCE_PROBE_SCOPE, INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL, RECEIPT_SNAPSHOT_PAGE_SCOPE } from "@mcp-access-stack/edge-protocol/receipt-fence";
import type { StoredMaterialization } from "./account-store.js";

type Inventory = { revision: string; materializations: StoredMaterialization[] };
type Route<T> = { target: T; hostId: string; platform: string; generation?: number };
export type ReceiptFenceObservation = { materializationId: string; inventoryRevision: string; digest: string; count: number };
const SHA = /^[a-f0-9]{64}$/u;
const CANONICAL = "ifael/mcp-access-stack";

// Explicit receipt-writing surface. Read-only inventories, proof/snapshot
// reads and CI watches remain available during the hold.
const RECEIPT_WRITER_TOOLS = new Set([
  INTERNAL_COMMIT_BRANCH_TOOL,
  INTERNAL_VALIDATION_REF_TOOL,
  "git_create_branch", "git_delete_branch", "git_create_worktree", "git_remove_worktree",
  "git_detach_worktree", "git_stash_paths", "git_stage_paths", "git_unstage_paths", "git_commit",
  "git_commit_paths", "git_merge_branch", "git_sync_branch", "git_push_branch", "git_publish_tag",
  "github_materialize_actions_artifact", "github_workflow_operation", "github_rerun_failed_jobs",
  "github_create_repository", "github_create_pull_request", "github_close_pull_request",
  "github_mark_pull_request_ready", "github_merge_pull_request", "github_issue_write", "workspace_install_dependencies",
]);
export function isReceiptWriterTool(name: string, args: Record<string, unknown>): boolean {
  return RECEIPT_WRITER_TOOLS.has(name) ||
    (name === "release_orchestrator" && args.action !== "get_local_state");
}

/** A locally synthesized timeout/cancellation is not a host response. Only a
 * correlated JSON-RPC response from the original WebSocket retires a ticket. */
export function receiptDispatchReplyId(status: number, body: string): string | number | undefined {
  if (!Number.isInteger(status) || status < 200 || status >= 300) return undefined;
  try {
    const value: unknown = JSON.parse(body);
    if (!record(value) || value.jsonrpc !== "2.0" ||
        !(typeof value.id === "string" || (typeof value.id === "number" && Number.isFinite(value.id))) ||
        !((record(value.result) && value.error === undefined) ||
          (record(value.error) && value.result === undefined))) return undefined;
    return value.id;
  } catch { return undefined; }
}
export function isReceiptDispatchReply(rpcId: string | number, status: number, body: string): boolean {
  return receiptDispatchReplyId(status, body) === rpcId;
}
/** Persist only a type-sensitive digest; caller-controlled RPC IDs are not
 * durable metadata and must never be echoed to a reconciliation operator. */
export async function receiptDispatchRpcDigest(id: string | number): Promise<string> {
  if (!(typeof id === "string" || (typeof id === "number" && Number.isFinite(id)))) throw Error("Invalid receipt RPC ID");
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([typeof id,id])));
  return Array.from(new Uint8Array(bytes),byte=>byte.toString(16).padStart(2,"0")).join("");
}
export type ReceiptAdmissionSources = { repositoryId: string; operationId: string; inventoryRevision: string;
  sources: readonly { materializationId: string; digest: string }[] };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Observes the complete approved set under one existing durable hold.
 * No partial proof can authorize activation. This is still metadata only;
 * external effect quiescence and snapshot transfer remain independent. */
export async function verifyHeldReceiptSources(
  principal: AuthenticatedEdgePrincipal,
  input: ReceiptAdmissionSources,
  ports: {
    readHeldInventory: (userId: string, input: ReceiptAdmissionSources) => Promise<Inventory | null>;
    observe: (source: { materializationId: string; digest: string }, expected: ReceiptAdmissionSources) => Promise<ReceiptFenceObservation | null>;
    signal?: AbortSignal;
  },
): Promise<ReceiptFenceObservation[] | null> {
  const actor = parseAuthenticatedEdgePrincipal(principal);
  if (!actor?.userId || actor.ownerScope !== "owner" || !SHA.test(input.inventoryRevision) ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(input.operationId) ||
      !Array.isArray(input.sources) || input.sources.length === 0 || input.sources.length > 100 ||
      input.sources.some(source => !record(source) || typeof source.materializationId !== "string" || typeof source.digest !== "string")) return null;
  const expected = { ...input, sources: input.sources.map(source => ({ ...source })) };
  const expectedIds = new Set(expected.sources.map(source => source.materializationId));
  if (expectedIds.size !== expected.sources.length || expected.sources.some(source => !SHA.test(source.digest))) return null;
  const read = async () => {
    const inventory = await ports.readHeldInventory(actor.userId!, expected);
    if (!inventory || inventory.revision !== expected.inventoryRevision || ports.signal?.aborted ||
        inventory.materializations.length !== expectedIds.size ||
        new Set(inventory.materializations.map(item => item.id)).size !== expectedIds.size ||
        inventory.materializations.some(item => !expectedIds.has(item.id) ||
          item.userId !== actor.userId || item.repositoryId !== expected.repositoryId)) return null;
    return inventory;
  };
  try {
    if (!await read()) return null;
    const observations: ReceiptFenceObservation[] = [];
    for (const source of expected.sources) {
      if (ports.signal?.aborted) return null;
      const observation = await ports.observe(source, expected);
      if (!observation || observation.materializationId !== source.materializationId ||
          observation.digest !== source.digest || observation.inventoryRevision !== expected.inventoryRevision ||
          !Number.isSafeInteger(observation.count) || observation.count < 0 || observation.count > 10_000) return null;
      observations.push(observation);
    }
    return await read() ? observations : null;
  } catch { return null; }
}

/** Internal-only read port. The caller supplies the revision of its approved
 * inventory, not public tool arguments. This observation does not lock
 * admission, prove quiescence, or carry any receipt bytes. */
type ReceiptFenceRequest = { repositoryId: string; materializationId: string; inventoryRevision: string; digest: string };
type ReceiptRoutePorts<T> = {
  readInventory: (userId: string, repositoryId: string) => Promise<Inventory | null>;
  selectRoute: (userId: string, materialization: StoredMaterialization) => Promise<Route<T> | null>;
  relay: (target: T, principal: AuthenticatedEdgePrincipal, body: string) => Promise<Response>;
  signal?: AbortSignal;
};
async function relayRegisteredReceiptRead<T, R>(
  principal: AuthenticatedEdgePrincipal, input: ReceiptFenceRequest, ports: ReceiptRoutePorts<T>,
  call: (target: T, userId: string, item: StoredMaterialization) => Promise<R | null>,
): Promise<R | null> {
  const actor = parseAuthenticatedEdgePrincipal(principal);
  const userId = actor?.userId;
  if (!userId || actor.ownerScope !== "owner" || !SHA.test(input.inventoryRevision) || !SHA.test(input.digest)) return null;
  const expected = { ...input };
  const aborted = () => ports.signal?.aborted === true;
  const read = async () => {
    if (aborted()) return null;
    const inventory = await ports.readInventory(userId, expected.repositoryId);
    if (!inventory || inventory.revision !== expected.inventoryRevision) return null;
    const matching = inventory.materializations.filter(item => item.id === expected.materializationId);
    const item = matching[0];
    if (matching.length !== 1 || !item || item.userId !== userId || item.repositoryId !== expected.repositoryId) return null;
    const hostId = item.deviceId ?? item.runtimeId;
    if (!hostId) return null;
    const route = await ports.selectRoute(userId, item);
    if (!route || route.hostId !== hostId || route.platform !== item.platform || aborted()) return null;
    return { item, route };
  };
  try {
    const before = await read();
    if (!before) return null;
    const result = await call(before.route.target, userId, before.item);
    if (!result || aborted()) return null;
    const after = await read();
    if (!after || after.route.target !== before.route.target || after.route.generation !== before.route.generation ||
        JSON.stringify(after.item) !== JSON.stringify(before.item)) return null;
    // The second route resolution is asynchronous: recheck the inventory after it.
    const latest = await ports.readInventory(userId, expected.repositoryId);
    if (latest?.revision !== expected.inventoryRevision || aborted()) return null;
    return result;
  } catch { return null; }
}
async function relayReceiptContent<T>(ports: ReceiptRoutePorts<T>, target: T, userId: string,
  subject: string, scope: string, name: string, args: object) {
  const id = "edge-receipt-" + crypto.randomUUID();
  const response = await ports.relay(target, { subject: subject + userId, scopes: [scope], ownerScope: "owner", userId },
    JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
  if (!response.ok || ports.signal?.aborted) return null;
  const envelope: unknown = await response.json();
  if (!record(envelope) || envelope.jsonrpc !== "2.0" || envelope.id !== id || envelope.error !== undefined ||
      !record(envelope.result) || envelope.result.isError === true || !record(envelope.result.structuredContent)) return null;
  return envelope.result.structuredContent;
}

export async function verifyRegisteredReceiptFence<T>(principal: AuthenticatedEdgePrincipal,
  input: ReceiptFenceRequest, ports: ReceiptRoutePorts<T>): Promise<ReceiptFenceObservation | null> {
  const expected = { ...input };
  return relayRegisteredReceiptRead(principal, expected, ports, async (target, userId, item) => {
    const args = { workspaceId: item.workspaceId, canonicalRepository: CANONICAL, materializationPath: item.path, digest: expected.digest };
    const proof = await relayReceiptContent(ports, target, userId, "receipt-fence:", RECEIPT_FENCE_PROBE_SCOPE, INTERNAL_RECEIPT_FENCE_PROBE_TOOL, args);
    if (!proof || Object.keys(proof).sort().join(",") !== "canonicalRepository,count,digest,state,workspaceId" ||
        proof.state !== "verified" || proof.workspaceId !== args.workspaceId || proof.canonicalRepository !== CANONICAL ||
        proof.digest !== args.digest || typeof proof.count !== "number" || !Number.isSafeInteger(proof.count) || proof.count < 0 || proof.count > 10_000) return null;
    return { materializationId: expected.materializationId, inventoryRevision: expected.inventoryRevision, digest: expected.digest, count: proof.count };
  });
}

export type ReceiptSnapshotPageRequest = ReceiptFenceRequest & { operationId: string; layout: "external" | "unattributed-legacy"; offset: number; recipientKey: string };
/** Only the independent admission authority can call this private port under
 * an exact hold. The relay sees an opaque envelope, never receipt bytes. */
export async function readRegisteredReceiptSnapshotPage<T>(principal: AuthenticatedEdgePrincipal,
  input: ReceiptSnapshotPageRequest, ports: ReceiptRoutePorts<T>) {
  const expected = { ...input };
  const b64 = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 &&
    value.length <= max && /^[A-Za-z0-9+/]+={0,2}$/u.test(value);
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(expected.operationId) ||
      !Number.isSafeInteger(expected.offset) || expected.offset < 0 || expected.offset > 10_000 ||
      !b64(expected.recipientKey, 1024) || !["external","unattributed-legacy"].includes(expected.layout)) return null;
  return relayRegisteredReceiptRead(principal, expected, ports, async (target, userId, item) => {
    if (expected.layout === "unattributed-legacy" && item.platform !== "windows") return null;
    const args = { ...expected, workspaceId: item.workspaceId, materializationPath: item.path, canonicalRepository: CANONICAL };
    const page = await relayReceiptContent(ports, target, userId, "receipt-snapshot:", RECEIPT_SNAPSHOT_PAGE_SCOPE, INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL, args);
    if (!page || Object.keys(page).sort().join(",") !== "ciphertext,iv,state,tag,wrappedKey" || page.state !== "encrypted" ||
        !b64(page.wrappedKey, 512) || !b64(page.iv, 16) || !b64(page.tag, 24) || !b64(page.ciphertext, 2 * 1024 * 1024)) return null;
    return { state: "encrypted" as const, wrappedKey: page.wrappedKey, iv: page.iv, tag: page.tag, ciphertext: page.ciphertext };
  });
}
