import { describe, expect, it, jest } from "@jest/globals";
import { remoteHostAdminInputSchema, remoteHostAdminResultSchema, relayOperations, relayResultSchemas } from "@vs-code-gpt/shared";
import { RemoteHostAdminService } from "../../src/oracle/remote-host-admin.js";
import { ProtectedSocketError, requestProtectedUnixSocket } from "../../src/oracle/protected-unix-socket.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const input = remoteHostAdminInputSchema.parse({ workspaceId: "mcp-access-stack", target: "auxiliary",
  operation: "ensure_swap_4g", operationId: "f66b469e-efcc-4c7b-831a-7c1975c711f3", action: "submit" });
const { action: _action, ...binding } = input;
const success = { ...binding, status: "succeeded", swapBytes: 4294967296 };

describe("Remote host administration", () => {
  it("accepts only fixed operations and registered host aliases", () => {
    for (const invalid of [{ ...input, command: "id" }, { ...input, target: "primary" },
      { ...input, operation: "shell" }, { ...input, host: "localhost" },
      { ...input, operationId: "../escape" }, { ...input, operation: "inventory" }]) {
      expect(remoteHostAdminInputSchema.safeParse(invalid).success).toBe(false);
    }
    expect(relayOperations).toContain("remoteHostAdmin");
    expect(relayResultSchemas.remoteHostAdmin).toBe(remoteHostAdminResultSchema);
  });
  it("requires the primary and the inspected digest for runtime maintenance",async()=>{
    const req = {workspaceId:"mcp-access-stack",target:"primary",operation:"maintain_oracle_runtime",
      operationId:"33333333-3333-4333-8333-333333333333",action:"submit",planSha256:"a".repeat(64)};
    const request = remoteHostAdminInputSchema.parse(req);
    const binding = {workspaceId:req.workspaceId,target:req.target,operation:req.operation,operationId:req.operationId};
    const valid = { ...binding,status:"succeeded",maintenance:{
      planSha256:req.planSha256,artifactSha256:"b".repeat(64),sourceCommitSha:"c".repeat(40),
      expectedCurrentSha:"d".repeat(40),expiresAtUnixSeconds:1800,phase:"prepared",
    }};
    const run=jest.fn(async()=>JSON.stringify(valid));
    expect(await new RemoteHostAdminService({platform:"linux",run}).execute(request)).toEqual(valid);
    expect(run).toHaveBeenCalledTimes(1);
    for(const bad of [
      {...req,target:"auxiliary"},{...req,planSha256:undefined},{...req,action:"inspect"},{...req,path:"/tmp/archive"},
    ]) expect(remoteHostAdminInputSchema.safeParse(bad).success).toBe(false);
    for(const bad of [
      {...valid,maintenance:{...valid.maintenance,planSha256:"e".repeat(64)}},
      {...valid,maintenance:{...valid.maintenance,phase:"paused"}},
      {...valid,maintenance:undefined},
    ]){
      const service=new RemoteHostAdminService({platform:"linux",run:async()=>JSON.stringify(bad)});
      expect(await service.execute(request))
        .toEqual({...binding,status:"outcome_unknown",diagnostic:"invalid_receipt"});
    }
  });

  it("does not retry uncertain submission or route to another transport", async () => {
    const run = jest.fn(async () => { throw new Error("transport lost"); });
    const service = new RemoteHostAdminService({ platform: "linux", run });
    expect(await service.execute(input)).toEqual({ ...binding, status: "outcome_unknown", diagnostic: "transport_unknown" });
    expect(run).toHaveBeenCalledTimes(1);
  });
  it("requires exact receipt binding and desired-state proof", async () => {
    for (const bad of [{ ...success, target: "primary" }, { ...success, operationId: "d6b2091e-0c7c-4b8b-88a3-b043c8bcd42e" },
      { ...success, swapBytes: undefined }, { ...success, stdout: "secret" },
      { ...success, status: "ready" }, { ...success, status: "not_found", swapBytes: undefined },
      { ...success, diagnostic: "broker_reported" }]) {
      const service = new RemoteHostAdminService({ platform: "linux", run: async () => JSON.stringify(bad) });
      expect(await service.execute(input)).toEqual({ ...binding, status: "outcome_unknown", diagnostic: "invalid_receipt" });
    }
    const service = new RemoteHostAdminService({ platform: "linux", run: async () => JSON.stringify(success) });
    expect(await service.execute(remoteHostAdminInputSchema.parse({ ...input, action: "status" }))).toEqual(success);
  });
  it("binds read-only inventory to the expected host", async () => {
    const req = remoteHostAdminInputSchema.parse({ ...input, operation: "inventory", target: "primary", action: "inspect" });
    const { action: _inspect, ...readBinding } = req;
    const inventory = { hostname: "mcp-access-stack", memoryBytes: 1024, swapBytes: 0, rootTotalBytes: 8192, rootAvailableBytes: 4096 };
    const result = { ...readBinding, status: "ready", inventory };
    const service = new RemoteHostAdminService({ platform: "linux", run: async () => JSON.stringify(result) });
    expect(await service.execute(req)).toEqual(result);
    for (const bad of [{ ...result, inventory: { ...inventory, hostname: "mcp-access-stack-free-2" } },
      { ...result, inventory: { ...inventory, rootAvailableBytes: 9000 } }, { ...result, inventory: undefined }]) {
      expect((await new RemoteHostAdminService({ platform: "linux", run: async () => JSON.stringify(bad) }).execute(req)).status).toBe("unavailable");
    }
  });
  it("returns bounded diagnostics without confusing socket readiness and uncertain submission", async () => {
    const cases = [
      [new ProtectedSocketError("private", "socket_missing", "ISSUER_NOT_ENROLLED"), "enrollment_required", "socket_missing"],
      [new ProtectedSocketError("private", "socket_untrusted", "EACCES"), "blocked", "socket_untrusted"],
      [Object.assign(new Error("private"), { code: "EACCES" }), "blocked", "socket_access_denied"],
      [new ProtectedSocketError("private", "socket_unreachable", "ISSUER_NOT_ENROLLED"), "unavailable", "socket_unreachable"],
      [new ProtectedSocketError("private", "socket_timeout"), "outcome_unknown", "socket_timeout"],
      [new ProtectedSocketError("private", "connection_lost", "EXECUTION_OUTCOME_UNKNOWN"), "outcome_unknown", "connection_lost"],
      [new ProtectedSocketError("private", "response_too_large"), "outcome_unknown", "response_too_large"],
      [new ProtectedSocketError("private", "cancelled"), "outcome_unknown", "cancelled"],
    ] as const;
    for (const [error, status, diagnostic] of cases) {
      const run = jest.fn(async () => { throw error; });
      expect(await new RemoteHostAdminService({ platform: "linux", run }).execute(input)).toEqual({ ...binding, status, diagnostic });
      expect(run).toHaveBeenCalledTimes(1);
    }
    const service = new RemoteHostAdminService({ platform: "linux", run: async () => "private malformed response" });
    expect(await service.execute(input)).toEqual({ ...binding, status: "outcome_unknown", diagnostic: "invalid_receipt" });
    expect(await service.execute({ ...input, action: "inspect" })).toEqual({ ...binding, status: "unavailable", diagnostic: "invalid_receipt" });
    const broker = new RemoteHostAdminService({ platform: "linux", run: async () => JSON.stringify({ ...binding, status: "outcome_unknown" }) });
    expect(await broker.execute(input)).toEqual({ ...binding, status: "outcome_unknown", diagnostic: "broker_reported" });
    expect(remoteHostAdminResultSchema.safeParse({ ...success, diagnostic: "private" }).success).toBe(false);
  });
  it("does not dispatch a pre-cancelled request and preserves the socket transport code", async () => {
    const controller = new AbortController();
    controller.abort();
    const run = jest.fn(async () => JSON.stringify(success));
    expect(await new RemoteHostAdminService({ platform: "linux", run }).execute(input, controller.signal)).toEqual({ ...binding, status: "unavailable", diagnostic: "cancelled_before_dispatch" });
    expect(run).not.toHaveBeenCalled();
    if (process.platform === "win32") return;
    const dir = await mkdtemp(join(tmpdir(), "mcp-host-admin-"));
    try {
      await expect(requestProtectedUnixSocket(join(dir, "absent.sock"), "{}")).rejects.toMatchObject({ code: "ISSUER_NOT_ENROLLED", diagnostic: "socket_missing" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("fails closed before enrollment or on unsupported platform", async () => {
    const run = jest.fn(async () => { throw Object.assign(new Error("not enrolled"), { code: "ISSUER_NOT_ENROLLED" }); });
    expect((await new RemoteHostAdminService({ platform: "linux", run }).execute(input)).status).toBe("enrollment_required");
    expect((await new RemoteHostAdminService({ platform: "win32", run }).execute(input)).status).toBe("unavailable");
    expect(run).toHaveBeenCalledTimes(1);
  });
});
