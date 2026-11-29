import { describe, expect, it, jest } from "@jest/globals";
import { remoteHostEnrollmentInputSchema, relayOperations, relayResultSchemas, remoteHostEnrollmentResultSchema } from "@vs-code-gpt/shared";
import { RemoteHostEnrollmentService } from "../../src/oracle/remote-host-enrollment.js";
import { createHash } from "node:crypto";

const operationId = "b6ed7ef2-f66a-47d2-832e-e5cd1d50ba48";
const input = remoteHostEnrollmentInputSchema.parse({ workspaceId: "mcp-access-stack-local-e3b4a051", action: "inspect", operationId });
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const primaryKey = "ssh-ed25519 primary-test";
const auxiliaryKey = "ssh-ed25519 auxiliary-test";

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
    const approve = jest.fn(async () => false);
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
      approve: async () => false, request,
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
      approval: async () => operationId, reserve: async () => true, approve: async () => false, request,
    }) });
    expect((await service.execute({ ...input, action: "activate_primary" })).status).toBe("blocked");
    const receipt = await service.execute({ ...input, action: "activate_auxiliary" });
    expect(receipt).toMatchObject({ status: "active", auxiliary: "active" });
    expect(JSON.stringify(receipt)).not.toContain("publicKey");
    expect(request).toHaveBeenCalledWith("auxiliary", "activate", operationId, primaryKey, undefined);
  });

  it("rejects an activation receipt bound to a different peer", async () => {
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => operationId, reserve: async () => true, approve: async () => false,
      request: async (target, phase) => phase === "inspect"
        ? { status: "prepared", publicKey: target === "primary" ? primaryKey : auxiliaryKey }
        : { status: "active", publicKey: auxiliaryKey, peerKeySha256: hash(auxiliaryKey) },
    }) });
    expect((await service.execute({ ...input, action: "activate_auxiliary" })).status).toBe("operation_conflict");
  });

  it("requires matching peer bindings before reporting both hosts active", async () => {
    const service = new RemoteHostEnrollmentService({ platform: "win32", context: async () => ({
      approval: async () => operationId, reserve: async () => false, approve: async () => false,
      request: async (target) => ({ status: "active", publicKey: target === "primary" ? primaryKey : auxiliaryKey,
        peerKeySha256: target === "primary" ? hash(auxiliaryKey) : hash(primaryKey) }),
    }) });
    expect(await service.execute({ ...input, action: "status" })).toMatchObject({ status: "active", primary: "active", auxiliary: "active" });
    expect((await new RemoteHostEnrollmentService({ platform: "linux" }).execute(input)).status).toBe("unavailable");
  });
});
