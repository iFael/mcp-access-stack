import { describe, expect, it, jest } from "@jest/globals";
import { remoteHostAdminInputSchema, remoteHostAdminResultSchema, relayOperations, relayResultSchemas } from "@vs-code-gpt/shared";
import { RemoteHostAdminService } from "../../src/oracle/remote-host-admin.js";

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
  it("does not retry uncertain submission or route to another transport", async () => {
    const run = jest.fn(async () => { throw new Error("transport lost"); });
    const service = new RemoteHostAdminService({ platform: "linux", run });
    expect(await service.execute(input)).toEqual({ ...binding, status: "outcome_unknown" });
    expect(run).toHaveBeenCalledTimes(1);
  });
  it("requires exact receipt binding and desired-state proof", async () => {
    for (const bad of [{ ...success, target: "primary" }, { ...success, operationId: "d6b2091e-0c7c-4b8b-88a3-b043c8bcd42e" },
      { ...success, swapBytes: undefined }, { ...success, stdout: "secret" },
      { ...success, status: "ready" }, { ...success, status: "not_found", swapBytes: undefined }]) {
      const service = new RemoteHostAdminService({ platform: "linux", run: async () => JSON.stringify(bad) });
      expect((await service.execute(input)).status).toBe("outcome_unknown");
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
  it("fails closed before enrollment or on unsupported platform", async () => {
    const run = jest.fn(async () => { throw Object.assign(new Error("not enrolled"), { code: "ISSUER_NOT_ENROLLED" }); });
    expect((await new RemoteHostAdminService({ platform: "linux", run }).execute(input)).status).toBe("enrollment_required");
    expect((await new RemoteHostAdminService({ platform: "win32", run }).execute(input)).status).toBe("unavailable");
    expect(run).toHaveBeenCalledTimes(1);
  });
});
