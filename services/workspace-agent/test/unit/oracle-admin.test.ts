import { describe, expect, it, jest } from "@jest/globals";
import { oracleAdminInputSchema, oracleAdminResultSchema, relayOperations, relayResultSchemas } from "@vs-code-gpt/shared";
import { OracleAdminService, requestOracleAdminSocket } from "../../src/oracle/oracle-admin.js";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const input = oracleAdminInputSchema.parse({ workspaceId: "mcp-access-stack", target: "auxiliary",
  operation: "ensure_swap_4g", operationId: "b6ed7ef2-f66a-47d2-832e-e5cd1d50ba48", action: "submit" });
const { action: _action, ...binding } = input;
const commandId = "ocid1.instanceagentcommand.oc1..test";
const result = { ...binding, status: "submitted", commandId };

describe("Oracle native administration", () => {
  it("rejects arbitrary targets and commands and registers the relay contract", () => {
    for (const value of [{ ...input, target: "primary" }, { ...input, command: "id" },
      { ...input, operation: "shell" }, { ...input, operationId: "../escape" }]) {
      expect(oracleAdminInputSchema.safeParse(value).success).toBe(false);
    }
    expect(oracleAdminResultSchema.safeParse({ ...result, stdout: "private output" }).success).toBe(false);
    expect(relayOperations).toContain("oracleAdmin");
    expect(relayResultSchemas.oracleAdmin).toBe(oracleAdminResultSchema);
  });
  it("submits the strict binding once and returns the provider identifier", async () => {
    const run = jest.fn(async (_request: typeof input, _signal?: AbortSignal) => JSON.stringify(result));
    const service = new OracleAdminService({ platform: "linux", run });
    expect(await service.execute(input)).toEqual(result);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(input, undefined);
  });
  it("reports read readiness only for inspection, never as a submitted operation", async () => {
    const inspect = oracleAdminInputSchema.parse({ ...input, action: "inspect" });
    const ready = { ...binding, status: "issuer_read_ready" };
    const run = jest.fn(async (_request: typeof input, _signal?: AbortSignal) => JSON.stringify(ready));
    const service = new OracleAdminService({ platform: "linux", run });
    expect(await service.execute(inspect)).toEqual(ready);
    expect(run).toHaveBeenCalledWith(inspect, undefined);
    expect((await service.execute(input)).status).toBe("outcome_unknown");
    expect((await service.execute({ ...input, action: "status" })).status).toBe("outcome_unknown");
  });
  it("never retries after a disconnect", async () => {
    const run = jest.fn(async () => { throw new Error("unknown outcome"); });
    const service = new OracleAdminService({ platform: "linux", run });
    expect(await service.execute(input)).toEqual({ ...binding, status: "outcome_unknown" });
    expect(run).toHaveBeenCalledTimes(1);
  });
  it("requires a matching receipt and exact swap size", async () => {
    for (const value of [
      { ...result, operationId: "a6ed7ef2-f66a-47d2-832e-e5cd1d50ba48" },
      { ...result, status: "succeeded" },
      { ...result, commandId: undefined },
      { ...result, stdout: "not allowed" },
    ]) {
      const service = new OracleAdminService({ platform: "linux", run: async () => JSON.stringify(value) });
      expect((await service.execute(input)).status).toBe("outcome_unknown");
    }
    const service = new OracleAdminService({ platform: "linux",
      run: async () => JSON.stringify({ ...result, status: "succeeded", swapBytes: 4294967296 }) });
    expect((await service.execute({ ...input, action: "status" })).status).toBe("succeeded");
  });
  it("exchanges one request and receipt over a Unix socket", async () => {
    if (process.platform === "win32") return;
    const dir = await mkdtemp(join(tmpdir(), "mcp-admin-"));
    const path = join(dir, "issuer.sock");
    let received = "";
    const server = createServer({ allowHalfOpen: true }, socket => {
      socket.setEncoding("utf8");
      socket.on("data", chunk => { received += chunk; });
      socket.on("end", () => socket.end(JSON.stringify(result)));
    });
    try {
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
      expect(JSON.parse(await requestOracleAdminSocket(path, input))).toEqual(result);
      expect(JSON.parse(received)).toEqual(input);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("fails closed without a dedicated issuer and on non-Linux", async () => {
    const run = jest.fn(async () => { throw Object.assign(new Error("denied"), { code: "ISSUER_NOT_ENROLLED" }); });
    expect((await new OracleAdminService({ platform: "linux", run }).execute(input)).status).toBe("permission_required");
    expect((await new OracleAdminService({ platform: "win32", run }).execute(input)).status).toBe("unavailable");
    expect(run).toHaveBeenCalledTimes(1);
  });
});
