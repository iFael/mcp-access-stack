import { describe, expect, it, jest } from "@jest/globals";
import { verifyRegisteredReceiptFence, verifyHeldReceiptSources, readRegisteredReceiptSnapshotPage, isReceiptWriterTool, isReceiptDispatchReply } from "../src/control-plane/receipt-fence-proof.js";
import type { StoredMaterialization } from "../src/control-plane/account-store.js";
import type { AuthenticatedEdgePrincipal } from "@mcp-access-stack/edge-protocol";
import { INTERNAL_RECEIPT_FENCE_PROBE_TOOL, RECEIPT_FENCE_PROBE_SCOPE, INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL, RECEIPT_SNAPSHOT_PAGE_SCOPE } from "@mcp-access-stack/edge-protocol/receipt-fence";

const userId = "usr_11111111-1111-4111-8111-111111111111";
const principal: AuthenticatedEdgePrincipal = { subject: "owner-fixture", userId, ownerScope: "owner", scopes: ["workspaces:read"] };
const source: StoredMaterialization = {
  version: 1, id: "mat_11111111-1111-4111-8111-111111111111", userId, repositoryId: "repo_fixture",
  runtimeId: "rt_11111111-1111-4111-8111-111111111111", workspaceId: "fixture", path: "/srv/fixture",
  platform: "linux", updatedAt: "2026-01-01T00:00:00Z",
};
const request = { repositoryId: source.repositoryId, materializationId: source.id, inventoryRevision: "a".repeat(64), digest: "b".repeat(64) };
const proof = { state: "verified", workspaceId: source.workspaceId, canonicalRepository: "ifael/mcp-access-stack", digest: request.digest, count: 1 };
function fixture() {
  const inventory = { revision: request.inventoryRevision, materializations: [source] };
  const route = { target: {}, hostId: source.runtimeId!, platform: "linux", generation: 1 };
  const readInventory = jest.fn(async (_userId: string, _repositoryId: string) => inventory);
  const selectRoute = jest.fn(async (_userId: string, _item: StoredMaterialization) => route);
  const reply = (body: string, value: unknown = proof, idOverride?: string) => Response.json({
    jsonrpc: "2.0", id: idOverride ?? JSON.parse(body).id, result: { structuredContent: value },
  });
  const relay = jest.fn(async (_target: object, _actor: AuthenticatedEdgePrincipal, body: string) => reply(body));
  return { inventory, route, readInventory, selectRoute, relay, reply };
}

describe("complete held receipt source set", () => {
  const other = { ...source, id: "mat_22222222-2222-4222-8222-222222222222", workspaceId: "other", path: "/srv/other" };
  const input = { repositoryId: request.repositoryId, operationId: "11111111-1111-4111-8111-111111111111",
    inventoryRevision: request.inventoryRevision, sources: [{ materializationId: source.id, digest: request.digest },
      { materializationId: other.id, digest: "c".repeat(64) }] };
  function held() {
    const inventory = { revision: request.inventoryRevision, materializations: [source, other] };
    const readHeldInventory = jest.fn(async () => inventory as typeof inventory | null);
    const observe = jest.fn(async (item: { materializationId: string; digest: string }) =>
      ({ ...item, inventoryRevision: request.inventoryRevision, count: 1 }));
    return { inventory, readHeldInventory, observe };
  }
  it("verifies only the exact complete source set while the hold remains current", async () => {
    const f = held();
    expect(await verifyHeldReceiptSources(principal, input, f)).toEqual(input.sources.map(item => ({ ...item,
      inventoryRevision: input.inventoryRevision, count: 1 })));
    expect(f.observe).toHaveBeenCalledTimes(2);
    expect(f.readHeldInventory).toHaveBeenCalledTimes(2);
  });
  it("refuses omitted, duplicated, foreign, or unheld sources without dispatch", async () => {
    const f = held();
    expect(await verifyHeldReceiptSources(principal, { ...input, sources: [input.sources[0]!] }, f)).toBeNull();
    expect(await verifyHeldReceiptSources(principal, { ...input, sources: [input.sources[0]!, input.sources[0]!] }, f)).toBeNull();
    expect(await verifyHeldReceiptSources(principal, { ...input, sources: [input.sources[0]!, { materializationId: "foreign", digest: request.digest }] }, f)).toBeNull();
    f.readHeldInventory.mockResolvedValueOnce(null);
    expect(await verifyHeldReceiptSources(principal, input, f)).toBeNull();
    expect(f.observe).not.toHaveBeenCalled();
  });
  it("discards partial observations if a later source disagrees or the hold is lost", async () => {
    const f = held();
    f.observe.mockImplementationOnce(async item => ({ ...item, inventoryRevision: "d".repeat(64), count: 1 }));
    expect(await verifyHeldReceiptSources(principal, input, f)).toBeNull();
    f.readHeldInventory.mockResolvedValueOnce(f.inventory).mockResolvedValueOnce(null);
    expect(await verifyHeldReceiptSources(principal, input, f)).toBeNull();
  });
});

describe("receipt dispatch retirement", () => {
  it("classifies receipt writers including facades separately from read-only observations", () => {
    for (const name of ["__mcp_v3_internal_commit_branch","__mcp_v3_internal_validation_ref","git_commit_paths","git_push_branch","github_workflow_operation","github_issue_write","workspace_install_dependencies"]) {
      expect(isReceiptWriterTool(name, {})).toBe(true);
    }
    expect(isReceiptWriterTool("release_orchestrator", { action: "advance_oracle" })).toBe(true);
    expect(isReceiptWriterTool("release_orchestrator", { action: "get_local_state" })).toBe(false);
    for (const name of ["git_receipt_inventory", "github_get_commit_checks", "github_wait_commit_checks_watch",
      INTERNAL_RECEIPT_FENCE_PROBE_TOOL, INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL]) expect(isReceiptWriterTool(name, {})).toBe(false);
  });
  it("only retires a ticket for the correlated terminal host response", () => {
    const valid = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: {} } });
    expect(isReceiptDispatchReply(1, 200, valid)).toBe(true);
    expect(isReceiptDispatchReply("1", 200, valid)).toBe(false);
    expect(isReceiptDispatchReply(1, 504, valid)).toBe(false);
    expect(isReceiptDispatchReply(1, 499, valid)).toBe(false);
    expect(isReceiptDispatchReply(1, 200, JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602 } }))).toBe(true);
    expect(isReceiptDispatchReply(1, 200, "{")).toBe(false);
    expect(isReceiptDispatchReply(1, 200, JSON.stringify({ jsonrpc: "2.0", id: 1 }))).toBe(false);
  });
});

describe("private receipt snapshot relay", () => {
  const input = { ...request, operationId: "11111111-1111-4111-8111-111111111111", layout: "external" as const, offset: 0, recipientKey: "YWJj" };
  const envelope = { state: "encrypted", ciphertext: "YWJj", iv: "YWJj", tag: "YWJj", wrappedKey: "YWJj" };
  it("uses only the dedicated snapshot scope and rejects stale routes and extra fields", async () => {
    const f = fixture();
    f.relay.mockImplementationOnce(async (_target, _actor, body) => f.reply(body, envelope));
    expect(await readRegisteredReceiptSnapshotPage(principal, input, f)).toEqual(envelope);
    const [, actor, body] = f.relay.mock.calls[0]!;
    expect(actor).toEqual({ subject: "receipt-snapshot:" + userId, userId, ownerScope: "owner", scopes: [RECEIPT_SNAPSHOT_PAGE_SCOPE] });
    expect(JSON.parse(body).params).toEqual({ name: INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL, arguments: {
      ...input, workspaceId: source.workspaceId, materializationPath: source.path, canonicalRepository: proof.canonicalRepository } });
    f.relay.mockImplementationOnce(async (_target, _actor, body) => f.reply(body, {...envelope, plaintext: "forbidden"}));
    expect(await readRegisteredReceiptSnapshotPage(principal, input, f)).toBeNull();
    f.relay.mockImplementationOnce(async (_target, _actor, body) => f.reply(body, envelope));
    f.selectRoute.mockResolvedValueOnce(f.route).mockResolvedValueOnce({ ...f.route, generation: 2 });
    expect(await readRegisteredReceiptSnapshotPage(principal, input, f)).toBeNull();
    expect(await readRegisteredReceiptSnapshotPage(principal, { ...input, layout: "unattributed-legacy" }, f)).toBeNull();
    expect(f.relay).toHaveBeenCalledTimes(3);
  });
});

describe("private receipt fence relay observation", () => {
  it("binds the owner, revision, runtime, materialization path and digest without returning private bytes", async () => {
    const f = fixture();
    expect(await verifyRegisteredReceiptFence(principal, request, f)).toEqual({
      materializationId: source.id, inventoryRevision: request.inventoryRevision, digest: request.digest, count: 1,
    });
    expect(f.readInventory).toHaveBeenCalledTimes(3);
    const [target, actor, body] = f.relay.mock.calls[0]!;
    expect(target).toBe(f.route.target);
    expect(actor).toEqual({ subject: "receipt-fence:" + userId, userId, ownerScope: "owner", scopes: [RECEIPT_FENCE_PROBE_SCOPE] });
    expect(JSON.parse(body).params).toEqual({ name: INTERNAL_RECEIPT_FENCE_PROBE_TOOL, arguments: {
      workspaceId: source.workspaceId, canonicalRepository: proof.canonicalRepository, materializationPath: source.path, digest: request.digest,
    } });
  });
  it("never dispatches for a nonowner, wrong revision, wrong materialization or wrong host", async () => {
    const f = fixture();
    expect(await verifyRegisteredReceiptFence({ ...principal, ownerScope: "viewer" }, request, f)).toBeNull();
    expect(await verifyRegisteredReceiptFence(principal, { ...request, inventoryRevision: "c".repeat(64) }, f)).toBeNull();
    expect(await verifyRegisteredReceiptFence(principal, { ...request, materializationId: "wrong" }, f)).toBeNull();
    f.selectRoute.mockResolvedValueOnce({ ...f.route, hostId: "wrong" });
    expect(await verifyRegisteredReceiptFence(principal, request, f)).toBeNull();
    expect(f.relay).not.toHaveBeenCalled();
  });
  it("rejects a changed inventory or replacement socket or generation after dispatch", async () => {
    const f = fixture();
    f.readInventory.mockResolvedValueOnce(f.inventory).mockResolvedValueOnce({ ...f.inventory, revision: "c".repeat(64) });
    expect(await verifyRegisteredReceiptFence(principal, request, f)).toBeNull();
    f.selectRoute.mockResolvedValueOnce(f.route).mockResolvedValueOnce({ ...f.route, target: {} });
    expect(await verifyRegisteredReceiptFence(principal, request, f)).toBeNull();
    f.selectRoute.mockResolvedValueOnce(f.route).mockResolvedValueOnce({ ...f.route, generation: 2 });
    expect(await verifyRegisteredReceiptFence(principal, request, f)).toBeNull();
  });
  it("rejects mismatched replies, extra private fields and cancellation", async () => {
    const f = fixture();
    f.relay.mockImplementationOnce(async (_target, _actor, body) => f.reply(body, { ...proof, digest: "c".repeat(64) }));
    expect(await verifyRegisteredReceiptFence(principal, request, f)).toBeNull();
    f.relay.mockImplementationOnce(async (_target, _actor, body) => f.reply(body, { ...proof, files: [] }));
    expect(await verifyRegisteredReceiptFence(principal, request, f)).toBeNull();
    f.relay.mockImplementationOnce(async (_target, _actor, body) => f.reply(body, proof, "wrong"));
    expect(await verifyRegisteredReceiptFence(principal, request, f)).toBeNull();
    const abort = new AbortController();
    f.relay.mockImplementationOnce(async (_target, _actor, body) => { abort.abort(); return f.reply(body); });
    expect(await verifyRegisteredReceiptFence(principal, request, { ...f, signal: abort.signal })).toBeNull();
  });
});
