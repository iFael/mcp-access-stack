import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "@jest/globals";
import { MCP_FULL_TOOL_CATALOG_NAMES, type BrowserExecutor } from "@vs-code-gpt/shared";
import { createMcpServer } from "../../../src/mcp/server.js";
import { createTestExecutor } from "../../support/executors.js";

const advancedToolNames = [
  "browser_console",
  "browser_network",
  "browser_trace",
  "browser_video",
  "browser_pdf",
  "browser_diagnostics",
] as const;

describe("advanced browser tools list", () => {
  it("publishes ChatGPT-compatible object schemas for all advanced tools", async () => {
    const server = createMcpServer({
      workspaceExecutor: createTestExecutor(),
      sourceControlExecutor: createTestExecutor(),
      browser: {} as BrowserExecutor,
    });
    const client = new Client(
      { name: "browser-tools-list-test", version: "0.0.0" },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const listed = await client.listTools();
      const advanced = listed.tools.filter((tool) =>
        (advancedToolNames as readonly string[]).includes(tool.name),
      );

      expect(advanced.map((tool) => tool.name)).toEqual(advancedToolNames);
      for (const tool of advanced) {
        expect(tool.inputSchema).toMatchObject({ type: "object" });
        expect(tool.outputSchema).toMatchObject({ type: "object" });
        expect(tool.annotations).toEqual({
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: true,
          idempotentHint: false,
        });
        // Its next step aside, which ends its description too.
        const { "io.github.ifael/next-step": _next, ...meta } = (tool._meta ?? {}) as Record<string, unknown>;
        // Ordinary tools must not instantiate another progress app per call.
        expect(meta).toEqual({ securitySchemes: [{ type: "noauth" }] });
      }

      const progress = listed.tools.find((tool) => tool.name === "browser_progress");
      expect(progress?._meta?.["openai/outputTemplate"]).toBe("ui://mcp-v3/progress-v14.html");
      expect(progress?.description).not.toContain("end every answer of the job with browser_progress");
      const snapshot = listed.tools.find((tool) => tool.name === "browser_snapshot");
      expect(snapshot?._meta).not.toHaveProperty("openai/outputTemplate");

      const network = advanced.find((tool) => tool.name === "browser_network");
      expect(network?.inputSchema).toMatchObject({
        required: ["action", "tabId"],
        properties: {
          action: { enum: ["list", "inspect"] },
          tabId: { type: "string" },
          index: { type: "integer" },
        },
      });

      const trace = advanced.find((tool) => tool.name === "browser_trace");
      expect(trace?.inputSchema).toMatchObject({
        required: ["action", "tabId"],
        properties: {
          action: { enum: ["start", "stop"] },
          tabId: { type: "string" },
        },
      });

      const video = advanced.find((tool) => tool.name === "browser_video");
      expect(video?.inputSchema).toMatchObject({
        required: ["action", "tabId"],
        properties: {
          action: { enum: ["start", "stop"] },
          filename: { type: "string" },
          width: { type: "integer" },
          height: { type: "integer" },
        },
      });
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });
  it("publishes the complete browser and workspace tool catalog", async () => {
    const server = createMcpServer({
      workspaceExecutor: createTestExecutor(),
      sourceControlExecutor: createTestExecutor(),
      browser: {} as BrowserExecutor,
    });
    const client = new Client(
      { name: "complete-tools-list-test", version: "0.0.0" },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name);

      expect(names).toHaveLength(MCP_FULL_TOOL_CATALOG_NAMES.length);
      expect(names).toEqual(expect.arrayContaining([
        "patch_file",
        "patch_files",
        "run_workspace_validations",
        "git_commit_paths",
        "git_sync_branch",
        "get_release_state",
        "prepare_release",
        "promote_release",
        "read_files",
        "inspect_workspace_batch",
        "search_files_batch",
        "browser_open_authorized_site",
        "browser_profile_page",
        "browser_dom_index",
        "browser_frame_sequence",
        "browser_navigate_path",
        "start_background_task",
        "get_background_task",
        "get_background_tasks",
        "wait_background_task",
        "wait_background_tasks",
        "list_background_tasks",
        "cancel_background_task",
        "read_background_task_logs",
        "write_background_task_stdin",
        "read_background_task_output",
        "git_create_branch",
        "git_delete_branch",
        "git_push_branch",
        "git_publish_tag",
        "github_get_repository",
        "github_get_commit_checks",
        "github_start_commit_checks_watch",
        "github_get_commit_checks_watches",
        "github_wait_commit_checks_watch",
        "github_merge_pull_request",
      ]));

      const authorizedSite = listed.tools.find(
        (tool) => tool.name === "browser_open_authorized_site",
      );
      expect(authorizedSite?.outputSchema).toMatchObject({
        type: "object",
        required: ["status", "taskId", "siteId"],
        properties: {
          status: { enum: ["confirmation_required", "opened"] },
          confirmationId: { type: "string" },
          tabId: { type: "string" },
          authentication: { type: "object" },
        },
      });
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  it("rejects invalid browser arguments before invoking the executor", async () => {
    let navigateCalls = 0;
    const browser = {
      navigate: async () => {
        navigateCalls += 1;
        throw new Error("Executor must not receive invalid input.");
      },
    } as unknown as BrowserExecutor;
    const server = createMcpServer({
      workspaceExecutor: createTestExecutor(),
      sourceControlExecutor: createTestExecutor(),
      browser,
    });
    const client = new Client(
      { name: "browser-input-validation-test", version: "0.0.0" },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const result = await client.callTool({
        name: "browser_navigate",
        arguments: {},
      });

      expect(result.isError).toBe(true);
      expect(navigateCalls).toBe(0);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });
  it("rejects invalid browser structured content after executor completion", async () => {
    const browser = {
      status: async () => ({}),
    } as unknown as BrowserExecutor;
    const server = createMcpServer({
      workspaceExecutor: createTestExecutor(),
      sourceControlExecutor: createTestExecutor(),
      browser,
    });
    const client = new Client(
      { name: "browser-output-validation-test", version: "0.0.0" },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);

      const result = await client.callTool({
        name: "browser_status",
        arguments: {},
      });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: "text",
          text: expect.stringMatching(/Output validation error/u),
        }),
      ]));
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });
});

describe("workspace command output schemas", () => {
  it("publishes the canonical run_command schema and validates command results", async () => {
    const executor = createTestExecutor({
      runCommand: async () => ({
        status: "executed",
        shell: "powershell",
        cwd: ".",
        exitCode: 0,
        stdout: "command-ok\n",
        stderr: "",
        timedOut: false,
      }),
    });
    const server = createMcpServer({
      workspaceExecutor: executor,
      sourceControlExecutor: executor,
    });
    const client = new Client(
      { name: "workspace-command-schema-test", version: "0.0.0" },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const listed = await client.listTools();
      const runCommand = listed.tools.find((entry) => entry.name === "run_command");
      const runCommandInputSchema = JSON.stringify(runCommand?.inputSchema);
      for (const field of [
        "workspaceId",
        "command",
        "shell",
        "cwd",
        "timeoutMs",
        "confirmationId",
      ]) {
        expect(runCommandInputSchema).toContain(`"${field}"`);
      }
      for (const legacyField of [
        "objective",
        "executionMode",
        "autoCorrection",
        "preferredShell",
        "expectedOutcome",
      ]) {
        expect(runCommandInputSchema).not.toContain(`"${legacyField}"`);
      }
      expect(runCommand?.inputSchema).toMatchObject({
        type: "object",
        required: ["workspaceId", "command", "shell"],
      });

      const qualifiedResult = await client.callTool({
        name: "run_command",
        arguments: {
          workspaceId: "test",
          executionMode: "qualified",
          objective: "Read the current workspace state.",
          autoCorrection: "off",
        },
      });
      expect(qualifiedResult.isError).toBe(true);

      const tool = listed.tools.find((entry) => entry.name === "run_command");
      expect(tool?.outputSchema).toMatchObject({ type: "object" });

      const result = await client.callTool({
        name: "run_command",
        arguments: {
          workspaceId: "test",
          shell: "powershell",
          command: "Write-Output command-ok",
        },
      });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        status: "executed",
        shell: "powershell",
        exitCode: 0,
        timedOut: false,
      });
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });
});
