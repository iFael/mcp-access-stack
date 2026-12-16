import { describe, expect, it, jest } from "@jest/globals";
import { remoteHostEnrollmentInputSchema, relayOperations, relayResultSchemas, remoteHostEnrollmentResultSchema } from "@vs-code-gpt/shared";
import { RemoteHostEnrollmentService, requestEnrollmentConsent, enrollmentMarkers } from "../../src/oracle/remote-host-enrollment.js";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const operationId = "b6ed7ef2-f66a-47d2-832e-e5cd1d50ba48";
const input = remoteHostEnrollmentInputSchema.parse({ workspaceId: "mcp-access-stack-local-e3b4a051", action: "inspect", operationId });
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const primaryKey = "ssh-ed25519 primary-test";
const auxiliaryKey = "ssh-ed25519 auxiliary-test";

describe("recoverable local host consent", () => {
  async function withState(run: (state: string) => Promise<void>) {
    const state = await mkdtemp(join(tmpdir(), "mcp-enrollment-"));
    try { await run(state); } finally { await rm(state, { recursive: true, force: true }); }
  }
  const otherId = "d6b2091e-0c7c-4b8b-88a3-b043c8bcd42e";

  it("reopens the same legacy reservation after denial, interruption or expiration", async () => {
    await withState(async state => {
      const marker = join(state, "remote-host-enrollment-consent-request.json");
      const original = JSON.stringify({ operationId });
      await writeFile(marker, original);
      expect(await requestEnrollmentConsent(state, operationId, async () => 6)).toBe("blocked");
      expect(await requestEnrollmentConsent(state, operationId, async () => { throw new Error("expired"); })).toBe("outcome_unknown");
      expect(await requestEnrollmentConsent(state, operationId, async () => 0)).toBe("authorized");
      expect(await readFile(marker, "utf8")).toBe(original);
      expect(await enrollmentMarkers(state).read("approval")).toBe(operationId);
      const prompt = jest.fn(async () => 0);
      expect(await requestEnrollmentConsent(state, operationId, prompt)).toBe("authorized");
      expect(prompt).not.toHaveBeenCalled();
    });
  });

  it("does not allow simultaneous prompts, a different operation or an unknown exit to grant approval", async () => {
    await withState(async state => {
      let finish!: (code: number) => void;
      let entered!: () => void;
      const ready = new Promise<void>(resolve => { entered = resolve; });
      const prompt = jest.fn(async () => { entered(); return new Promise<number>(resolve => { finish = resolve; }); });
      const pending = requestEnrollmentConsent(state, operationId, prompt);
      await ready;
      expect(await requestEnrollmentConsent(state, operationId, prompt)).toBe("busy");
      finish(8);
      expect(await pending).toBe("busy");
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(await requestEnrollmentConsent(state, otherId, prompt)).toBe("operation_conflict");
      expect(await requestEnrollmentConsent(state, operationId, async () => 7)).toBe("outcome_unknown");
      expect(await enrollmentMarkers(state).read("approval")).toBeUndefined();
    });
  });

  it("does not accept an unbound approval or an aborted prompt", async () => {
    await withState(async state => {
      const store = enrollmentMarkers(state);
      const controller = new AbortController();
      expect(await requestEnrollmentConsent(state, operationId, async () => {
        controller.abort();
        return 0;
      }, controller.signal)).toBe("outcome_unknown");
      expect(await store.read("approval")).toBeUndefined();
      await store.reserve("approval", otherId);
      await expect(store.approval()).rejects.toThrow("unbound_approval");
      const prompt = jest.fn(async () => 0);
      expect(await requestEnrollmentConsent(state, operationId, prompt)).toBe("outcome_unknown");
      expect(prompt).not.toHaveBeenCalled();
    });
  });

  it("fails closed on corrupt approval or reservation and publishes only complete markers", async () => {
    await withState(async state => {
      const store = enrollmentMarkers(state);
      const results = await Promise.all([store.reserve("prepare_primary", operationId), store.reserve("prepare_primary", otherId)]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await store.read("prepare_primary")).toBe(results[0] ? operationId : otherId);
      const prompt = jest.fn(async () => 0);
      await writeFile(join(state, "remote-host-enrollment-consent-request.json"), "");
      expect(await requestEnrollmentConsent(state, operationId, prompt)).toBe("outcome_unknown");
      expect(prompt).not.toHaveBeenCalled();
    });
  });
});

describe("independent runtime maintenance approval", () => {
  const request = {
    workspaceId: "mcp-access-stack-local-e3b4a051", operationId,
    ownerId: "usr_" + operationId, repositoryId: "repo_" + operationId, materializationId: "mat_" + operationId,
    maintenancePlan: { expectedCurrentSha: "1".repeat(40), sourceCommitSha: "2".repeat(40),
      artifactSha256: "a".repeat(64), expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 600, pauseChannel: true },
  } as const;
  it("requires the exact plan and repository scope only for maintenance actions", () => {
    const input = { ...request, action: "authorize_runtime_maintenance" };
    expect(remoteHostEnrollmentInputSchema.safeParse(input).success).toBe(true);
    expect(remoteHostEnrollmentInputSchema.safeParse({ ...input, ownerId: undefined }).success).toBe(false);
    expect(remoteHostEnrollmentInputSchema.safeParse({ ...input, maintenancePlan: undefined }).success).toBe(false);
    expect(remoteHostEnrollmentInputSchema.safeParse({ ...input, maintenancePlan: { ...request.maintenancePlan, pauseChannel: "true" } }).success).toBe(false);
    expect(remoteHostEnrollmentInputSchema.safeParse({ ...input, action: "authorize_receipt_rehearsal" }).success).toBe(false);
  });
  it("binds consent to the entire plan and reconciles an uncertain dispatch without another prompt", async () => {
    let dispatched = false;
    let observed = false;
    const authorize = jest.fn(async (_binding: { operationId: string; plan: string; planSha256: string }, _signal?: AbortSignal) => { dispatched = true; throw new Error("lost response"); });
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => "70cf105c-8bfd-45af-9384-099203f03099", approve: async () => "blocked" as const,
      reserve: async () => true, request: async () => ({ status: "not_found" as const }),
      inspectRuntimeMaintenance: async () => observed ? "authorized" as const : "not_found" as const,
      runtimeMaintenanceDispatched: async () => dispatched, authorizeRuntimeMaintenance: authorize,
    }) });
    const inspect = remoteHostEnrollmentInputSchema.parse({ ...request, action: "inspect_runtime_maintenance_approval" });
    const issue = remoteHostEnrollmentInputSchema.parse({ ...request, action: "authorize_runtime_maintenance" });
    expect((await service.execute(inspect)).status).toBe("not_found");
    expect(authorize).not.toHaveBeenCalled();
    expect((await service.execute(issue)).status).toBe("outcome_unknown");
    expect((await service.execute(issue)).status).toBe("outcome_unknown");
    const plan = JSON.stringify({ operationId, ...request.maintenancePlan });
    observed = true;
    expect(await service.execute(inspect)).toEqual({ workspaceId: request.workspaceId, operationId,
      status: "authorized", planSha256: hash(plan) });
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(authorize).toHaveBeenCalledWith({ operationId, plan, planSha256: hash(plan) }, undefined);
  });
  it("cannot reuse a consent marker for a different plan digest", async () => {
    const state = await mkdtemp(join(tmpdir(), "mcp-maintenance-consent-"));
    try {
      const scope = `runtime-maintenance-${operationId}` as const;
      const prompt = jest.fn(async () => 0);
      expect(await requestEnrollmentConsent(state, operationId, prompt, undefined, scope, "a".repeat(64))).toBe("authorized");
      expect(await requestEnrollmentConsent(state, operationId, prompt, undefined, scope, "b".repeat(64))).toBe("outcome_unknown");
      expect(prompt).toHaveBeenCalledTimes(1);
    } finally { await rm(state, { recursive: true, force: true }); }
  });
});

describe("independent receipt rehearsal approval", () => {
  const request = {
    workspaceId: "mcp-access-stack-local-e3b4a051",
    operationId,
    ownerId: "usr_" + operationId,
    repositoryId: "repo_" + operationId,
    materializationId: "mat_" + operationId,
  } as const;

  it("requires a complete scope for the new operation and rejects that scope on legacy actions", () => {
    const inspect = { ...request, action: "inspect_receipt_rehearsal_approval" };
    expect(remoteHostEnrollmentInputSchema.safeParse(inspect).success).toBe(true);
    expect(remoteHostEnrollmentInputSchema.safeParse({ ...inspect, ownerId: undefined }).success).toBe(false);
    expect(remoteHostEnrollmentInputSchema.safeParse({ ...inspect, stateRoot: "/tmp" }).success).toBe(false);
    expect(remoteHostEnrollmentInputSchema.safeParse({ ...inspect, action: "grant_swap" }).success).toBe(false);
  });

  it("prompts only for explicit authorization and reconciles a lost response through status", async () => {
    let dispatched = false;
    let observed = false;
    const authorizeReceiptRehearsal = jest.fn(async () => {
      dispatched = true;
      throw new Error("response lost");
    });
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => "70cf105c-8bfd-45af-9384-099203f03099", approve: async () => "blocked" as const,
      reserve: async () => true, request: async () => ({ status: "not_found" as const }),
      inspectReceiptRehearsal: async () => observed ? "authorized" as const : "not_found" as const,
      receiptRehearsalDispatched: async () => dispatched,
      authorizeReceiptRehearsal,
    }) });
    const inspect = remoteHostEnrollmentInputSchema.parse({ ...request, action: "inspect_receipt_rehearsal_approval" });
    const authorize = remoteHostEnrollmentInputSchema.parse({ ...request, action: "authorize_receipt_rehearsal" });
    expect((await service.execute(inspect)).status).toBe("not_found");
    expect(authorizeReceiptRehearsal).not.toHaveBeenCalled();
    expect((await service.execute(authorize)).status).toBe("outcome_unknown");
    expect((await service.execute(authorize)).status).toBe("outcome_unknown");
    observed = true;
    expect(await service.execute(inspect)).toEqual({
      workspaceId: request.workspaceId, operationId, status: "authorized",
    });
    expect(authorizeReceiptRehearsal).toHaveBeenCalledTimes(1);
  });
});

describe("independent pending receipt inspection", () => {
  const request = {
    workspaceId: "mcp-access-stack-local-e3b4a051", operationId,
    ownerId: "usr_" + operationId, repositoryId: "repo_" + operationId, materializationId: "mat_" + operationId,
  } as const;
  const report = { status: "inspected", scope: {
    source: "oracle", hostId: "mcp-access-stack", workspaceId: "mcp-access-stack",
    ownerId: request.ownerId, repositoryId: request.repositoryId, materializationId: request.materializationId,
  }, snapshotDigest: "a".repeat(64), count: 2, counts: {
    completed: 1, reserved: 1, executing: 0, reconciliation_required: 0,
  }, pending: [{ slot: 2, operation: "git_push_branch", state: "reserved", evidenceStatus: "not_evaluated",
    locator: { kind: "git_branch", root: ".", branch: "feat/example" } }] } as const;

  it("rejects report leakage, invalid slots and traversal", () => {
    const result = { workspaceId: request.workspaceId, operationId, status: "inspected", report };
    expect(remoteHostEnrollmentResultSchema.safeParse(result).success).toBe(true);
    for (const receiptDiagnostic of ["snapshot_unavailable", "verification_unavailable",
      "staging_unavailable", "restore_unavailable", "assessment_unavailable", "cleanup_unavailable"]) {
      expect(remoteHostEnrollmentResultSchema.safeParse({ workspaceId: request.workspaceId, operationId,
        status: "blocked", receiptDiagnostic }).success).toBe(true);
      expect(remoteHostEnrollmentResultSchema.safeParse({ ...result, receiptDiagnostic }).success).toBe(false);
    }
    const deletion = (scope?: string) => ({ ...result, report: { ...report, pending: [{
      ...report.pending[0], operation: "git_delete_branch", locator: { ...report.pending[0].locator, scope },
    }] } });
    for (const scope of ["local", "remote"]) {
      expect(remoteHostEnrollmentResultSchema.safeParse(deletion(scope)).success).toBe(true);
    }
    const assessment = (evidenceStatus: string, evidenceReason?: string, replayProtection?: string) => ({
      ...result, report: { ...report, pending: [{ ...report.pending[0], evidenceStatus, evidenceReason, replayProtection }] },
    });
    for (const valid of [
      assessment("unknown", "evidence_missing", "preserved"),
      assessment("unknown", "identity_conflict", "preserved"),
      assessment("applied", "verified_terminal_effect", "preserved"),
      assessment("not_applied", "verified_no_target_change", "preserved"),
    ]) expect(remoteHostEnrollmentResultSchema.safeParse(valid).success).toBe(true);
    for (const bad of [
      assessment("unknown"), assessment("applied", "evidence_missing", "preserved"),
      assessment("not_applied", "verified_no_target_change"), assessment("unknown", "verified_terminal_effect", "preserved"),
      assessment("not_evaluated", "evidence_missing", "preserved"),
      deletion(), deletion("unknown"),
      { ...result, report: { ...report, pending: [{ ...report.pending[0], locator: { ...report.pending[0].locator, scope: "local" } }] } },
      { ...result, receiptDiagnostic: "snapshot_unavailable" },
      { workspaceId: request.workspaceId, operationId, status: "blocked", receiptDiagnostic: "arbitrary private error" },
      { ...result, status: "authorized" },
      { ...result, report: { ...report, pending: [{ ...report.pending[0], idempotencyKey: "never-return" }] } },
      { ...result, report: { ...report, pending: [{ ...report.pending[0], slot: 3 }] } },
      { ...result, report: { ...report, pending: [{ ...report.pending[0], locator: { kind: "git_branch", root: "../outside", branch: "main" } }] } },
      { ...result, report: { ...report, counts: { ...report.counts, reserved: 0 } } },
    ]) expect(remoteHostEnrollmentResultSchema.safeParse(bad).success).toBe(false);
    for (const action of ["inspect_receipt_reconciliation", "authorize_receipt_reconciliation"]) {
      expect(remoteHostEnrollmentInputSchema.safeParse({ ...request, action }).success).toBe(true);
      expect(remoteHostEnrollmentInputSchema.safeParse({ ...request, action, repositoryId: undefined }).success).toBe(false);
    }
  });

  it("never uses rehearsal consent for pending inspection, and reconciles lost grants without redispatch", async () => {
    let granted = false;
    let dispatched = false;
    const authorize = jest.fn(async () => { dispatched = true; throw new Error("lost response"); });
    const inspect = jest.fn(async (binding: { purpose?: string }) =>
      binding.purpose === "pending-receipt-reconciliation" && !granted ? "not_found" as const : "authorized" as const);
    const read = jest.fn(async () => remoteHostEnrollmentResultSchema.parse({
      workspaceId: request.workspaceId, operationId, status: "inspected", report,
    }));
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => "70cf105c-8bfd-45af-9384-099203f03099",
      approve: async () => "blocked" as const, reserve: async () => true,
      request: async () => ({ status: "not_found" as const }),
      inspectReceiptRehearsal: inspect, receiptRehearsalDispatched: async () => dispatched,
      authorizeReceiptRehearsal: authorize, readPendingReceiptReport: read,
    }) });
    const call = (action: string) => service.execute(remoteHostEnrollmentInputSchema.parse({ ...request, action }));
    expect((await call("inspect_receipt_rehearsal_approval")).status).toBe("authorized");
    expect((await call("inspect_receipt_reconciliation")).status).toBe("not_found");
    expect(read).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect((await call("authorize_receipt_reconciliation")).status).toBe("outcome_unknown");
    expect((await call("authorize_receipt_reconciliation")).status).toBe("outcome_unknown");
    expect(authorize).toHaveBeenCalledTimes(1);
    granted = true;
    expect((await call("authorize_receipt_reconciliation")).status).toBe("authorized");
    expect(read).not.toHaveBeenCalled();
    expect((await call("inspect_receipt_reconciliation")).report).toEqual(report);
    expect(read).toHaveBeenCalledTimes(1);
    expect(inspect.mock.calls.some(([scope]) => scope.purpose === "pending-receipt-reconciliation")).toBe(true);
  });
});

describe("independent swap grant", () => {
  const inventoryId = "70cf105c-8bfd-45af-9384-099203f03099";
  const swapId = "f66b469e-efcc-4c7b-831a-7c1975c711f3";
  const binding = { ...input, operationId: swapId };
  it("requires separate consent, preserves the existing inventory and never repeats a dispatch", async () => {
    let approved: string | undefined;
    let granted = false;
    let dispatched = false;
    const request = jest.fn(async (target: string) => ({ status: "active" as const,
      publicKey: target === "primary" ? primaryKey : auxiliaryKey,
      peerKeySha256: target === "primary" ? hash(auxiliaryKey) : hash(primaryKey) }));
    const approveSwap = jest.fn(async () => { approved = swapId; return "authorized" as const; });
    const swapRequest = jest.fn(async (phase: "inspect_swap" | "grant_swap") => {
      if (phase === "inspect_swap") return granted ? "granted" as const : "not_found" as const;
      granted = true;
      throw new Error("lost receipt");
    });
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => inventoryId, approve: async () => "blocked" as const,
      reserve: async () => { if (dispatched) return false; dispatched = true; return true; },
      request, swapApproval: async () => approved, swapDispatched: async () => dispatched ? swapId : undefined, approveSwap, swapRequest,
    }) });
    expect((await service.execute({ ...binding, operationId, action: "grant_swap" })).status).toBe("operation_conflict");
    expect(request).not.toHaveBeenCalled();
    expect((await service.execute({ ...binding, action: "grant_swap" })).status).toBe("consent_required");
    expect(approveSwap).not.toHaveBeenCalled();
    expect((await service.execute({ ...binding, action: "authorize_swap" })).status).toBe("authorized");
    expect((await service.execute({ ...binding, action: "grant_swap" })).status).toBe("outcome_unknown");
    granted = false;
    expect((await service.execute({ ...binding, action: "status_swap" })).status).toBe("outcome_unknown");
    expect((await service.execute({ ...binding, action: "grant_swap" })).status).toBe("outcome_unknown");
    granted = true;
    expect((await service.execute({ ...binding, action: "status_swap" })).status).toBe("granted");
    expect((await service.execute({ ...binding, action: "grant_swap" })).status).toBe("granted");
    expect(swapRequest.mock.calls.filter(call => call[0] === "grant_swap")).toHaveLength(1);
    expect((await service.execute({ ...input, operationId: inventoryId, action: "inspect" })).status).toBe("authorized");
  });

  it("does not prompt or grant without active matching peer bindings", async () => {
    const approveSwap = jest.fn(async () => "authorized" as const);
    const swapRequest = jest.fn(async () => "not_found" as const);
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => inventoryId, approve: async () => "blocked" as const, reserve: async () => true,
      request: async () => ({ status: "prepared" as const, publicKey: primaryKey }),
      swapApproval: async () => swapId, swapDispatched: async () => undefined, approveSwap, swapRequest,
    }) });
    expect((await service.execute({ ...binding, action: "authorize_swap" })).status).toBe("blocked");
    expect((await service.execute({ ...binding, action: "grant_swap" })).status).toBe("blocked");
    expect(approveSwap).not.toHaveBeenCalled();
    expect(swapRequest).not.toHaveBeenCalled();
  });
});

describe("independent credential bootstrap", () => {
  const inventoryId = "70cf105c-8bfd-45af-9384-099203f03099";
  it("diagnoses only with the original consent and active peers, without bootstrap dispatch", async () => {
    let consent: string | undefined;
    const request = jest.fn(async (target: string) => ({ status: "active" as const,
      publicKey: target === "primary" ? primaryKey : auxiliaryKey,
      peerKeySha256: target === "primary" ? hash(auxiliaryKey) : hash(primaryKey) }));
    const reserve = jest.fn(async () => false);
    const approveCredentials = jest.fn(async () => "blocked" as const);
    const credentialRequest = jest.fn(async () => "not_found" as const);
    const credentialDiagnosticRequest = jest.fn(async (_operationId: string, _signal?: AbortSignal) => ({ status: "blocked" as const, diagnostic: "node_binary_owner_untrusted" as const }));
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => inventoryId, approve: async () => "blocked" as const, reserve, request,
      credentialApproval: async () => consent, credentialDispatched: async () => undefined,
      approveCredentials, credentialRequest, credentialDiagnosticRequest,
    }) });
    const diagnostic = { ...input, action: "diagnose_credentials" as const };
    expect((await service.execute(diagnostic)).status).toBe("consent_required");
    consent = inventoryId;
    expect((await service.execute(diagnostic)).status).toBe("operation_conflict");
    expect(credentialDiagnosticRequest).not.toHaveBeenCalled();
    consent = operationId;
    expect(await service.execute(diagnostic)).toEqual({ workspaceId: input.workspaceId, operationId,
      status: "blocked", diagnostic: "node_binary_owner_untrusted" });
    expect(credentialDiagnosticRequest).toHaveBeenCalledTimes(1);
    expect(credentialDiagnosticRequest).toHaveBeenCalledWith(operationId, undefined);
    expect(credentialRequest).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(approveCredentials).not.toHaveBeenCalled();
    expect(remoteHostEnrollmentResultSchema.safeParse({ workspaceId: input.workspaceId, operationId,
      status: "blocked", diagnostic: "raw private detail" }).success).toBe(false);
  });

  it("requires separate Node repair consent and never redispatches a lost mutation", async () => {
    let consent: string | undefined;
    let dispatched: string | undefined;
    let repaired = false;
    const request = jest.fn(async (target: string) => ({ status: "active" as const,
      publicKey: target === "primary" ? primaryKey : auxiliaryKey,
      peerKeySha256: target === "primary" ? hash(auxiliaryKey) : hash(primaryKey) }));
    const approveNodeRepair = jest.fn(async (id: string) => { consent = id; return "authorized" as const; });
    const nodeRepairRequest = jest.fn(async (phase: "repair_node_credentials" | "status_node_repair_credentials") => {
      if (phase === "status_node_repair_credentials") return repaired ? "repaired" as const : "not_found" as const;
      throw new Error("lost receipt");
    });
    const reserveNodeRepair = jest.fn(async (id: string) => {
      if (dispatched) return false;
      dispatched = id;
      return true;
    });
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => inventoryId, approve: async () => "blocked" as const, reserve: async () => false,
      request, credentialApproval: async () => operationId, credentialDispatched: async () => operationId,
      approveCredentials: async () => "blocked" as const, credentialRequest: async () => "bootstrap_installed" as const,
      nodeRepairApproval: async () => consent, nodeRepairDispatched: async () => dispatched,
      approveNodeRepair, nodeRepairRequest, reserveNodeRepair,
    }) });
    const repair = { ...input, action: "repair_node_credentials" as const };
    const status = { ...input, action: "status_node_repair_credentials" as const };
    expect((await service.execute(repair)).status).toBe("consent_required");
    expect(nodeRepairRequest).not.toHaveBeenCalled();
    expect((await service.execute({ ...input, action: "authorize_node_repair_credentials" })).status).toBe("authorized");
    expect((await service.execute(repair)).status).toBe("outcome_unknown");
    expect((await service.execute(status)).status).toBe("outcome_unknown");
    expect((await service.execute(repair)).status).toBe("outcome_unknown");
    repaired = true;
    expect((await service.execute(status)).status).toBe("repaired");
    expect(reserveNodeRepair).toHaveBeenCalledTimes(1);
    expect(nodeRepairRequest.mock.calls.filter(call => call[0] === "repair_node_credentials")).toHaveLength(1);
  });

  it("uses independent consent, preserves previous grants and reconciles a lost receipt", async () => {
    let consent: string | undefined;
    let dispatch: string | undefined;
    let installed = false;
    const request = jest.fn(async (target: string) => ({ status: "active" as const,
      publicKey: target === "primary" ? primaryKey : auxiliaryKey,
      peerKeySha256: target === "primary" ? hash(auxiliaryKey) : hash(primaryKey) }));
    const approveCredentials = jest.fn(async (id: string) => { consent = id; return "authorized" as const; });
    const credentialRequest = jest.fn(async (phase: "inspect_credentials" | "bootstrap_credentials") => {
      if (phase === "inspect_credentials") return installed ? "bootstrap_installed" as const : "not_found" as const;
      throw new Error("lost receipt");
    });
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => inventoryId, approve: async () => "blocked" as const,
      reserve: async (name, id) => {
        expect(name).toBe("credentials-dispatch");
        if (dispatch) return false;
        dispatch = id;
        return true;
      },
      request, credentialApproval: async () => consent, credentialDispatched: async () => dispatch,
      approveCredentials, credentialRequest,
    }) });
    expect((await service.execute({ ...input, action: "bootstrap_credentials" })).status).toBe("consent_required");
    expect(approveCredentials).not.toHaveBeenCalled();
    expect((await service.execute({ ...input, action: "authorize_credentials" })).status).toBe("authorized");
    expect((await service.execute({ ...input, action: "bootstrap_credentials" })).status).toBe("outcome_unknown");
    expect((await service.execute({ ...input, action: "status_credentials" })).status).toBe("outcome_unknown");
    expect((await service.execute({ ...input, action: "bootstrap_credentials" })).status).toBe("outcome_unknown");
    expect((await service.execute({ ...input, operationId: inventoryId, action: "bootstrap_credentials" })).status).toBe("operation_conflict");
    installed = true;
    expect((await service.execute({ ...input, action: "status_credentials" })).status).toBe("bootstrap_installed");
    expect(credentialRequest.mock.calls.filter(call => call[0] === "bootstrap_credentials")).toHaveLength(1);
    expect((await service.execute({ ...input, operationId: inventoryId, action: "inspect" })).status).toBe("authorized");
  });

  it("does not authorize a bootstrap without active inventory peer bindings", async () => {
    const approveCredentials = jest.fn(async () => "authorized" as const);
    const credentialRequest = jest.fn(async () => "not_found" as const);
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => inventoryId, approve: async () => "blocked" as const, reserve: async () => true,
      request: async () => ({ status: "prepared" as const, publicKey: primaryKey }),
      credentialApproval: async () => operationId, credentialDispatched: async () => undefined,
      approveCredentials, credentialRequest,
    }) });
    expect((await service.execute({ ...input, action: "authorize_credentials" })).status).toBe("blocked");
    expect((await service.execute({ ...input, action: "bootstrap_credentials" })).status).toBe("blocked");
    expect(approveCredentials).not.toHaveBeenCalled();
    expect(credentialRequest).not.toHaveBeenCalled();
  });
});

describe("remote host enrollment", () => {
  it("rejects arbitrary input and only exposes bound typed operations", () => {
    for (const invalid of [{ ...input, command: "id" }, { ...input, host: "other" }, { ...input, action: "submit" },
      { ...input, workspaceId: "mcp-access-stack" }, { ...input, operationId: "wrong" }])
      expect(remoteHostEnrollmentInputSchema.safeParse(invalid).success).toBe(false);
    expect(relayOperations).toContain("remoteHostEnrollment");
    expect(relayResultSchemas.remoteHostEnrollment).toBe(remoteHostEnrollmentResultSchema);
  });

  it("never dispatches without independent local consent", async () => {
    const request = jest.fn(async () => ({ status: "not_found" as const }));
    const approve = jest.fn(async () => "blocked" as const);
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => undefined, reserve: async () => true, approve, request,
    }) });
    expect((await service.execute(input)).status).toBe("consent_required");
    expect((await service.execute({ ...input, action: "prepare_primary" })).status).toBe("consent_required");
    expect((await service.execute({ ...input, action: "authorize" })).status).toBe("blocked");
    expect(request).not.toHaveBeenCalled();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("does not repeat a mutation after its dispatch marker was reserved", async () => {
    let reserved = false;
    const request = jest.fn(async (_target: string, phase: string) => {
      if (phase !== "inspect") throw new Error("disconnected");
      return { status: "not_found" as const };
    });
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => operationId, reserve: async () => { if (reserved) return false; reserved = true; return true; },
      approve: async () => "blocked" as const, request,
    }) });
    const args = { ...input, action: "prepare_primary" as const };
    expect((await service.execute(args)).status).toBe("outcome_unknown");
    expect((await service.execute(args)).status).toBe("outcome_unknown");
    expect(request.mock.calls.filter(call => call[1] === "prepare")).toHaveLength(1);
  });

  it("enforces activation order and redacts public keys", async () => {
    const request = jest.fn(async (target: string, phase: string, _operationId: string, _peerKey?: string, _signal?: AbortSignal) => {
      if (phase !== "inspect") return { status: "active" as const, publicKey: auxiliaryKey, peerKeySha256: hash(primaryKey) };
      return { status: "prepared" as const, publicKey: target === "primary" ? primaryKey : auxiliaryKey };
    });
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => operationId, reserve: async () => true, approve: async () => "blocked" as const, request,
    }) });
    expect((await service.execute({ ...input, action: "activate_primary" })).status).toBe("blocked");
    const receipt = await service.execute({ ...input, action: "activate_auxiliary" });
    expect(receipt).toMatchObject({ status: "active", auxiliary: "active" });
    expect(JSON.stringify(receipt)).not.toContain("publicKey");
    expect(request).toHaveBeenCalledWith("auxiliary", "activate", operationId, primaryKey, undefined);
  });

  it("rejects an activation receipt bound to a different peer", async () => {
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => operationId, reserve: async () => true, approve: async () => "blocked" as const,
      request: async (target, phase) => phase === "inspect"
        ? { status: "prepared", publicKey: target === "primary" ? primaryKey : auxiliaryKey }
        : { status: "active", publicKey: auxiliaryKey, peerKeySha256: hash(auxiliaryKey) },
    }) });
    expect((await service.execute({ ...input, action: "activate_auxiliary" })).status).toBe("operation_conflict");
  });

  it.each(["busy", "operation_conflict", "outcome_unknown"] as const)("preserves %s before activation", async status => {
    const reserve = jest.fn(async () => true);
    const request = jest.fn(async (target: string, phase: string) => {
      if (phase !== "inspect") throw new Error("unexpected mutation");
      return target === "primary" ? { status: "prepared" as const, publicKey: primaryKey } : { status };
    });
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => operationId, reserve, approve: async () => "blocked" as const, request,
    }) });
    expect((await service.execute({ ...input, action: "activate_auxiliary" })).status).toBe(status);
    expect(reserve).not.toHaveBeenCalled();
    expect(request.mock.calls.every(call => call[1] === "inspect")).toBe(true);
  });

  it("requires matching peer bindings before reporting both hosts active", async () => {
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => operationId, reserve: async () => false, approve: async () => "blocked" as const,
      request: async (target) => ({ status: "active", publicKey: target === "primary" ? primaryKey : auxiliaryKey,
        peerKeySha256: target === "primary" ? hash(auxiliaryKey) : hash(primaryKey) }),
    }) });
    expect(await service.execute({ ...input, action: "status" })).toMatchObject({ status: "active", primary: "active", auxiliary: "active" });
    expect((await new RemoteHostEnrollmentService({ platform: "linux" }).execute(input)).status).toBe("unavailable");
  });
});
