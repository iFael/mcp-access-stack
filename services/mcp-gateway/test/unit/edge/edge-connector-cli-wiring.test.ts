import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@jest/globals";

describe("edge connector CLI wiring", () => {
  it("uses the fast heartbeat only for transient Linux handover connectors", () => {
    const source = readFileSync(fileURLToPath(new URL("../../../src/edge-connector-cli.ts", import.meta.url)), "utf8");
    expect(source).toContain('...(process.env.MCP_CONNECTOR_HANDOVER === "1" ? { heartbeatIntervalMs: 2_000 } : {})');
    expect(source).toContain('event: "edge_connector_process_signal", signal, at: new Date().toISOString()');
  });

  it("does not admit or recover publications on a temporary handover connector", () => {
    const source = readFileSync(fileURLToPath(new URL("../../../src/edge-connector-cli.ts", import.meta.url)), "utf8");
    expect(source).toContain('const mcpUpdates = process.env.MCP_CONNECTOR_HANDOVER === "1" ? undefined : new McpUpdateRunner(');
    expect(source).toContain('...(mcpUpdates ? { mcpUpdates } : {})');
    expect(source).toContain('await mcpUpdates?.recover()');
  });

  it("does not open a second memory authority or monitor during handover", () => {
    const source = readFileSync(fileURLToPath(new URL("../../../src/edge-connector-cli.ts", import.meta.url)), "utf8");
    expect(source).toContain('const memoryStore = process.env.MCP_CONNECTOR_HANDOVER === "1" ? undefined : CentralMemoryStore.open(');
    expect(source).toContain('...(memoryStore === undefined ? {} : { memoryStore })');
    expect(source).toContain("const operationalMonitor = memoryStore === undefined ? undefined : new CentralMemoryOperationalMonitor(memoryStore,");
    expect(source).toContain("operationalMonitor?.start(controller.signal)");
    expect(source).toContain("operationalMonitor?.stop()");
    expect(source).toContain("memoryStore?.close()");
    expect(source).toContain('startupPhase("memory-skipped")');
  });

  it("emits bounded startup phase timings before connector registration", () => {
    const source = readFileSync(fileURLToPath(new URL("../../../src/edge-connector-cli.ts", import.meta.url)), "utf8");
    const phases = ["entry", "memory-open", "local-agent-ready", "browser-probed", "loopback-listening", "update-recovered"];
    let previous = -1;
    for (const phase of phases) {
      const offset = source.indexOf(`startupPhase("${phase}")`);
      expect(offset).toBeGreaterThan(previous);
      expect(offset).toBeLessThan(source.indexOf("await connector.run(controller.signal)"));
      previous = offset;
    }
    expect(source).toContain('event: "edge_connector_startup_phase", phase, elapsedMs:');
  });

  it("reuses repository, workspace and Browser Worker components on the remote runtime", () => {
    const sourcePath = fileURLToPath(new URL("../../../src/edge-connector-cli.ts", import.meta.url));
    const source = readFileSync(sourcePath, "utf8");

    expect(source).toContain("LocalRepositoryManager.create");
    expect(source).toContain("const sourceControlExecutor = reloadable.sourceControlExecutor");
    expect(source).toContain("companionRepositoryBinder: repositories");
    expect(source).toContain("ScopedBrowserWorkerPool.create");
    expect(source).toContain("browser: browserPool");
    expect(source).toContain("await browserPool?.close()");
    expect(source).toContain("assertLoopbackMcpCompatibility(localBaseUrl, internalAssertion)");
    expect(source.indexOf("assertLoopbackMcpCompatibility(localBaseUrl, internalAssertion)"))
      .toBeLessThan(source.indexOf("await connector.run(controller.signal)"));
  });
});
