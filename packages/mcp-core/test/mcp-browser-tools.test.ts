import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, jest } from "@jest/globals";
import type { BrowserExecutor } from "../src/browser-executor.js";
import type { WorkspaceExecutor } from "../src/workspace-executor.js";
import {
  browserFinishTaskInputSchema,
  browserTabActionInputSchema,
  browserTabsResultSchema,
  browserDialogInputSchema,
  browserViewportInputSchema,
  browserWaitInputSchema,
  browserSequenceInputSchema,
  browserSequenceResultSchema,
  browserHoverInputSchema,
  browserFindInputSchema,
  browserFindResultSchema,
  browserScrollInputSchema,
  browserClickInputSchema,
  browserPressInputSchema,
  browserTypeInputSchema,
  browserFormInputInputSchema,
  browserDragInputSchema,
  browserEvaluateInputSchema,
  browserSnapshotInputSchema,
  browserScreenshotInputSchema,
  browserConsoleInputSchema,
  browserNetworkListInputSchema,
  browserSnapshotResultSchema,
  browserNavigateInputSchema,
  browserOpenInputSchema,
  browserUploadFileSchema,
  browserUploadInputSchema,
} from "../src/browser-contracts.js";
import {
  BROWSER_TOOL_NAMES,
  type BrowserToolName,
  registerBrowserTools,
} from "../src/mcp-browser-tools.js";

const collectedAt = "2026-07-02T00:00:00.000Z";

describe("advanced browser sequence parity", () => {
  it("accepts all trusted advanced steps and optional final screenshot", () => {
    const input = {
      tabId: "personal:7",
      steps: [
        { action: "hover", x: 150, y: 220 },
        { action: "scroll", direction: "down", amount: 300, x: 150, y: 220 },
        { action: "drag", from: { ref: "p-1" }, to: { ref: "p-2" }, steps: 10 },
        { action: "formInput", ref: "p-3", value: true },
        { action: "type", text: "Hello", slowly: true },
      ],
      finalScreenshot: true,
      finalSnapshot: true,
    };
    expect(browserSequenceInputSchema.safeParse(input).success).toBe(true);
    expect(browserSequenceInputSchema.safeParse({ tabId: "personal:7",
      steps: [{ action: "hover" }] }).success).toBe(false);
    expect(browserSequenceInputSchema.safeParse({ tabId: "personal:7",
      steps: [{ action: "scroll", direction: "down", amount: 100, x: 10 }] }).success).toBe(false);
    expect(browserSequenceInputSchema.safeParse({ tabId: "personal:7",
      steps: [{ action: "type", text: "a".repeat(100_001) }] }).success).toBe(false);
    expect(browserSequenceResultSchema.safeParse({
      tabId: "personal:7", completed: true,
      steps: [{ index: 0, action: "hover", completed: true, durationMs: 5 }],
      actionSummary: [{ index: 0, action: "hover", durationMs: 5 }],
      screenshot: { tabId: "personal:7", path: "/private/frame.png", sizeBytes: 22 },
    }).success).toBe(true);
  });
});

describe("browser viewport contracts", () => {
  it("requires owned tab and coherent emulation settings", () => {
    expect(browserViewportInputSchema.safeParse({ tabId: "personal:7", preset: "mobile", colorScheme: "dark" }).success).toBe(true);
    expect(browserViewportInputSchema.safeParse({ tabId: "personal:7", preset: "tablet", touch: false }).success).toBe(true);
    expect(browserViewportInputSchema.safeParse({ tabId: "personal:7", preset: "custom", width: 900, height: 700, deviceScaleFactor: 2 }).success).toBe(true);
    expect(browserViewportInputSchema.safeParse({ tabId: "personal:7", preset: "custom", width: 900 }).success).toBe(false);
    expect(browserViewportInputSchema.safeParse({ tabId: "personal:7", preset: "reset", width: 600, height: 800 }).success).toBe(false);
    expect(browserViewportInputSchema.safeParse({ tabId: "personal:7", preset: "mobile", colorScheme: "wrong" }).success).toBe(false);
    expect(browserViewportInputSchema.safeParse({ tabId: "personal:7", preset: "desktop", deviceScaleFactor: 6 }).success).toBe(false);
    expect(browserViewportInputSchema.safeParse({ tabId: "personal:7", preset: "mobile", userAgent: "My browser 1.0" }).success).toBe(true);
    expect(browserViewportInputSchema.safeParse({ tabId: "personal:7", preset: "reset", userAgent: "bad" }).success).toBe(false);
    expect(browserViewportInputSchema.safeParse({ tabId: "personal:7", preset: "window", width: 900, height: 700 }).success).toBe(true);
    expect(browserViewportInputSchema.safeParse({ tabId: "personal:7", preset: "window", width: 900 }).success).toBe(false);
    expect(browserViewportInputSchema.safeParse({ tabId: "personal:7", preset: "window", width: 900, height: 700, touch: true }).success).toBe(false);
  });
});

describe("browser dialogue lifecycle contracts", () => {
  it("requires exact messages for responses and bounds prompt input", () => {
    expect(browserDialogInputSchema.safeParse({ tabId: "personal:7", action: "arm" }).success).toBe(true);
    expect(browserDialogInputSchema.safeParse({ tabId: "personal:7", action: "inspect" }).success).toBe(true);
    expect(browserDialogInputSchema.safeParse({ tabId: "personal:7", action: "cancel" }).success).toBe(true);
    expect(browserDialogInputSchema.safeParse({ tabId: "personal:7", action: "respond",
      response: "dismiss", expectedMessage: "Are you sure?" }).success).toBe(true);
    expect(browserDialogInputSchema.safeParse({ tabId: "personal:7", action: "respond",
      response: "accept" }).success).toBe(false);
    expect(browserDialogInputSchema.safeParse({ tabId: "personal:7", action: "arm",
      response: "accept" }).success).toBe(false);
    expect(browserDialogInputSchema.safeParse({ tabId: "personal:7", action: "respond",
      response: "accept", expectedMessage: "Name?", promptText: "a".repeat(2001) }).success).toBe(false);
  });
});

describe("browser mode contract", () => {
  it("accepts only an explicit owned tab reference for tab selection", () => {
    expect(browserTabActionInputSchema.safeParse({ tabId: "personal:7" }).success).toBe(true);
    expect(browserTabActionInputSchema.safeParse({ tabId: "personal:7", openNewTab: true }).success).toBe(false);
    expect(browserTabActionInputSchema.safeParse({}).success).toBe(false);
  });
  it("exposes browserMode only on browser_open", () => {
    expect(browserOpenInputSchema.safeParse({
      url: "https://chatgpt.com/",
      browserMode: "personal",
    }).success).toBe(true);
    expect(browserOpenInputSchema.safeParse({
      url: "https://chatgpt.com/",
      browserMode: "managed",
    }).success).toBe(true);
    expect(browserNavigateInputSchema.safeParse({
      tabId: "tab-1",
      url: "https://chatgpt.com/",
      browserMode: "personal",
    }).success).toBe(false);
    expect(browserFinishTaskInputSchema.safeParse({
      taskId: "task-1",
      keepOpen: true,
    }).success).toBe(true);
    expect(browserFinishTaskInputSchema.safeParse({
      keepOpen: true,
    }).success).toBe(false);
  });
});

describe("browser snapshot filter contract", () => {
  it("bounds filter depth, maxChars and reference selectors", () => {
    expect(browserSnapshotInputSchema.safeParse({
      tabId: "personal:7", filter: "interactive", depth: 4, refId: "p-1", maxChars: 300,
    }).success).toBe(true);
    expect(browserSnapshotInputSchema.safeParse({ tabId: "personal:7", filter: "unknown" }).success).toBe(false);
    expect(browserSnapshotInputSchema.safeParse({ tabId: "personal:7", depth: 41 }).success).toBe(false);
    expect(browserSnapshotInputSchema.safeParse({ tabId: "personal:7", maxChars: 2_000_000 }).success).toBe(false);
    expect(browserSnapshotResultSchema.safeParse({
      tabId: "personal:7", url: "https://example.com/", content: "",
      pageInstanceId: "private-page-id", truncated: true, refs: [],
    }).success).toBe(true);
  });
});

describe("browser targeted screenshot and console contracts", () => {
  it("bounds viewport crops, scale and excludes fullPage with region", () => {
    const region = { x: 120, y: 90, width: 360, height: 200 };
    expect(browserScreenshotInputSchema.safeParse({ tabId: "personal:7", region, scale: "device" }).success).toBe(true);
    expect(browserScreenshotInputSchema.safeParse({ tabId: "personal:7", region, fullPage: true }).success).toBe(false);
    expect(browserScreenshotInputSchema.safeParse({ tabId: "personal:7", region: { ...region, width: 0 } }).success).toBe(false);
    expect(browserScreenshotInputSchema.safeParse({ tabId: "personal:7", region: { ...region, height: 10_000, width: 10_000 } }).success).toBe(false);
    expect(browserScreenshotInputSchema.safeParse({ tabId: "personal:7", scale: "3x" }).success).toBe(false);
  });

  it("validates console regex, errors-only and bounded result limit", () => {
    expect(browserConsoleInputSchema.safeParse({
      tabId: "personal:7", pattern: "TypeError|warning", onlyErrors: true, limit: 50,
    }).success).toBe(true);
    expect(browserConsoleInputSchema.safeParse({ tabId: "personal:7", pattern: "(" }).success).toBe(false);
    expect(browserConsoleInputSchema.safeParse({ tabId: "personal:7", pattern: "x".repeat(501) }).success).toBe(false);
    expect(browserConsoleInputSchema.safeParse({ tabId: "personal:7", limit: 1001 }).success).toBe(false);
  });
});

describe("browser network capture contract", () => {
  it("supports explicit continuous capture with bounded detail permissions", () => {
    expect(browserNetworkListInputSchema.safeParse({
      tabId: "personal:7", capture: "start", captureHeaders: true, captureBodies: true,
    }).success).toBe(true);
    expect(browserNetworkListInputSchema.safeParse({
      tabId: "personal:7", capture: "read", filter: "api[.]example",
    }).success).toBe(true);
    expect(browserNetworkListInputSchema.safeParse({ tabId: "personal:7", capture: "stop" }).success).toBe(true);
    expect(browserNetworkListInputSchema.safeParse({ tabId: "personal:7", capture: "forever" }).success).toBe(false);
    expect(browserNetworkListInputSchema.safeParse({ tabId: "personal:7", captureBodies: "yes" }).success).toBe(false);
  });
});

describe("browser interaction parity contracts", () => {
  it("accepts bounded fresh-reference search and rejects unbounded inputs", () => {
    expect(browserFindInputSchema.safeParse({ tabId: "personal:7", query: "Enviar", role: "button", limit: 5 }).success).toBe(true);
    expect(browserFindInputSchema.safeParse({ tabId: "personal:7", query: " " }).success).toBe(false);
    expect(browserFindInputSchema.safeParse({ tabId: "personal:7", query: "Enviar", limit: 21 }).success).toBe(false);
    expect(browserFindResultSchema.safeParse({ tabId: "personal:7", url: "https://example.com", matches: [
      { ref: "fresh-1", role: "button", name: "Enviar", score: 100 },
    ] }).success).toBe(true);
  });

  it("bounds JavaScript evaluation and forbids unknown arguments", () => {
    expect(browserEvaluateInputSchema.safeParse({ tabId: "personal:7", function: "() => document.title" }).success).toBe(true);
    expect(browserEvaluateInputSchema.safeParse({ tabId: "personal:7", function: " " }).success).toBe(false);
    expect(browserEvaluateInputSchema.safeParse({ tabId: "personal:7", function: "() => 1", unsafe: true }).success).toBe(false);
  });

  it("validates drag references and viewport coordinates with bounded movement", () => {
    expect(browserDragInputSchema.safeParse({
      tabId: "personal:7", from: { ref: "a" }, to: { x: 30, y: 40 }, steps: 12,
    }).success).toBe(true);
    expect(browserDragInputSchema.safeParse({
      tabId: "personal:7", from: { x: 20, y: 30 }, to: { x: 60, y: 70 }, steps: 41,
    }).success).toBe(false);
    expect(browserDragInputSchema.safeParse({
      tabId: "personal:7", from: { ref: "a", x: 30, y: 40 }, to: { ref: "b" },
    }).success).toBe(false);
  });

  it("validates native form controls with bounded options and no unknown input", () => {
    for (const value of ["Brazil", 42, true, false, ["A", "B"]]) {
      expect(browserFormInputInputSchema.safeParse({ tabId: "personal:7", ref: "p-2", value }).success).toBe(true);
    }
    expect(browserFormInputInputSchema.safeParse({ tabId: "personal:7", ref: "p-2", value: [] }).success).toBe(false);
    expect(browserFormInputInputSchema.safeParse({ tabId: "personal:7", ref: "p-2", value: ["x".repeat(501)] }).success).toBe(false);
    expect(browserFormInputInputSchema.safeParse({ tabId: "personal:7", ref: "p-2", value: true, custom: "bad" }).success).toBe(false);
  });

  it("bounds autonomous typing and submission", () => {
    expect(browserTypeInputSchema.safeParse({ tabId: "personal:7", text: "hello", slowly: true, submit: true }).success).toBe(true);
    expect(browserTypeInputSchema.safeParse({ tabId: "personal:7", text: "x".repeat(100001) }).success).toBe(false);
    expect(browserTypeInputSchema.safeParse({ tabId: "personal:7", text: "a", unknown: true }).success).toBe(false);
  });

  it("validates bounded hover, scroll, click and repeat keyboard arguments", () => {
    expect(browserHoverInputSchema.safeParse({ tabId: "personal:1", ref: "p-1" }).success).toBe(true);
    expect(browserHoverInputSchema.safeParse({ tabId: "personal:1", x: 120, y: 30 }).success).toBe(true);
    expect(browserHoverInputSchema.safeParse({ tabId: "personal:1", ref: "p-1", x: 120, y: 30 }).success).toBe(false);
    expect(browserHoverInputSchema.safeParse({ tabId: "personal:1", x: 120 }).success).toBe(false);
    expect(browserClickInputSchema.safeParse({ tabId: "personal:1", x: 20, y: 40 }).success).toBe(true);
    expect(browserClickInputSchema.safeParse({ tabId: "personal:1", ref: "p-1", x: 20, y: 40 }).success).toBe(false);
    expect(browserClickInputSchema.safeParse({ tabId: "personal:1", y: 20 }).success).toBe(false);
    const click = { tabId: "personal:1", ref: "p-1" };
    for (const expectCondition of [{ text: "Saved" }, { absentText: "Saving" },
      { url: "https://example.test/done", timeoutMs: 1000 }]) {
      expect(browserClickInputSchema.safeParse({ ...click, expect: expectCondition }).success).toBe(true);
    }
    for (const expectCondition of [{}, { text: "" }, { text: "A", absentText: "B" },
      { url: "not-a-url" }, { text: "Saved", timeoutMs: 10001 }]) {
      expect(browserClickInputSchema.safeParse({ ...click, expect: expectCondition }).success).toBe(false);
    }
    expect(browserHoverInputSchema.safeParse({ tabId: "personal:1" }).success).toBe(false);
    expect(browserScrollInputSchema.safeParse({ tabId: "personal:1", direction: "down", amount: 450 }).success).toBe(true);
    expect(browserScrollInputSchema.safeParse({ tabId: "personal:1", direction: "down", amount: 450, x: 50, y: 90 }).success).toBe(true);
    expect(browserScrollInputSchema.safeParse({ tabId: "personal:1", direction: "down", amount: 450, x: 50 }).success).toBe(false);
    expect(browserScrollInputSchema.safeParse({ tabId: "personal:1", direction: "down", amount: 450, ref: "p-1", x: 50, y: 90 }).success).toBe(false);
    expect(browserScrollInputSchema.safeParse({ tabId: "personal:1", direction: "down", amount: -1 }).success).toBe(false);
    expect(browserScrollInputSchema.safeParse({ tabId: "personal:1", direction: "diagonal", amount: 5 }).success).toBe(false);
    expect(browserClickInputSchema.safeParse({
      tabId: "personal:1", ref: "p-1", button: "right", clickCount: 3, modifiers: ["Control"],
    }).success).toBe(true);
    expect(browserClickInputSchema.safeParse({ tabId: "personal:1", ref: "p-1", clickCount: 4 }).success).toBe(false);
    expect(browserPressInputSchema.safeParse({ tabId: "personal:1", key: "Ctrl+A", repeat: 100 }).success).toBe(true);
    expect(browserPressInputSchema.safeParse({ tabId: "personal:1", key: "Tab", repeat: 101 }).success).toBe(false);
  });
});

describe("browser upload file contract", () => {
  it("rejects path separators and NUL in client-provided filenames", () => {
    const file = { contentBase64: "aGVsbG8=" };
    expect(browserUploadFileSchema.safeParse({ ...file, name: "../secret" }).success).toBe(false);
    expect(browserUploadFileSchema.safeParse({ ...file, name: "folder\\secret" }).success).toBe(false);
    expect(browserUploadFileSchema.safeParse({ ...file, name: "secret\0.txt" }).success).toBe(false);
    expect(browserUploadFileSchema.safeParse({ ...file, name: "playbook.md" }).success).toBe(true);
  });

  it("accepts a user handoff wait only on its own", () => {
    expect(browserWaitInputSchema.safeParse({ tabId: "personal:1", forUser: "Faça login" }).success).toBe(true);
    expect(browserWaitInputSchema.safeParse({ tabId: "personal:1", forUser: "Faça login", timeoutMs: 50_000 }).success).toBe(true);
    expect(browserWaitInputSchema.safeParse({ tabId: "personal:1", forUser: "Faça login", text: "Bem-vindo" }).success).toBe(false);
    expect(browserWaitInputSchema.safeParse({ tabId: "personal:1", url: "https://example.test/app" }).success).toBe(true);
    expect(browserWaitInputSchema.safeParse({ tabId: "personal:1", absentText: "Loading" }).success).toBe(true);
    expect(browserWaitInputSchema.safeParse({ tabId: "personal:1", url: "not-a-url" }).success).toBe(false);
    expect(browserWaitInputSchema.safeParse({ tabId: "personal:1", forUser: "Faça login", absentText: "Loading" }).success).toBe(false);
    expect(browserWaitInputSchema.safeParse({ tabId: "personal:1", forUser: " " }).success).toBe(false);
    expect(browserWaitInputSchema.safeParse({ tabId: "personal:1", forUser: "x".repeat(201) }).success).toBe(false);
  });

  it("accepts screenshot zoom only for a clipped region", () => {
    const region = { x: 0, y: 0, width: 100, height: 40 };
    expect(browserScreenshotInputSchema.safeParse({ tabId: "tab-1", region, zoom: 4 }).success).toBe(true);
    expect(browserScreenshotInputSchema.safeParse({ tabId: "tab-1", zoom: 2 }).success).toBe(false);
    expect(browserScreenshotInputSchema.safeParse({ tabId: "tab-1", region, zoom: 9 }).success).toBe(false);
  });

  it("accepts a drop zone ref only as the sole upload target", () => {
    const files = [{ name: "nota.txt", contentBase64: "aGVsbG8=" }];
    expect(browserUploadInputSchema.safeParse({ tabId: "tab-1", files, dropRef: "p-3" }).success).toBe(true);
    for (const target of [{ inputRef: "p-1" }, { triggerRef: "p-2" }, { selector: "input[type=file]" }]) {
      expect(browserUploadInputSchema.safeParse({ tabId: "tab-1", files, dropRef: "p-3", ...target }).success)
        .toBe(false);
    }
  });
});

interface RegisteredTool {
  annotations?: Record<string, unknown>;
  inputSchema?: unknown;
  outputSchema?: unknown;
  handler(
    input: unknown,
    extra: { authInfo?: AuthInfo },
  ): Promise<CallToolResult>;
}

function mockExecutor(): BrowserExecutor {
  const disconnected = jest.fn(async () => {
    throw new Error("not executed in registration test");
  });
  return {
    status: jest.fn(async () => ({
      state: "disconnected",
      ready: false,
      browser: "chrome",
      profile: "default",
      autoLaunch: true,
      tabGroup: "MCP",
      edgeFallback: "technical-necessity-only",
      tabCount: 0,
    })),
    connect: disconnected,
    tabs: jest.fn(async () => ({ tabs: [] })),
    open: disconnected,
    openAuthorizedSite: jest.fn(async () => ({
      status: "confirmation_required" as const,
      taskId: "task-1",
      siteId: "private-site",
      confirmationId: "site-confirm-1",
      expiresAt: collectedAt,
      reasons: ["Authorize private site access."],
    })),
    navigate: disconnected,
    snapshot: disconnected,
    click: disconnected,
    fill: disconnected,
    press: disconnected,
    wait: disconnected,
    extract: disconnected,
    sequence: disconnected,
    screenshot: disconnected,
    goBack: disconnected,
    goForward: disconnected,
    closeTab: disconnected,
    finishTask: jest.fn(async () => ({
      completed: true as const,
      closedTabs: 0,
      browserClosed: true,
    })),
    download: disconnected,
    upload: jest.fn(async ({ tabId, files }: Parameters<BrowserExecutor["upload"]>[0]) => ({
      tabId,
      completed: true as const,
      fileCount: files.length,
      totalBytes: files.reduce(
        (total, file) => total + Buffer.from(file.contentBase64 ?? "", "base64").byteLength,
        0,
      ),
    })),
    console: jest.fn(async ({ tabId }) => ({
      tabId,
      text: "console output",
      truncated: false,
      collectedAt,
    })),
    networkList: jest.fn(async ({ tabId }) => ({
      tabId,
      text: "1 GET https://example.test/api",
      truncated: false,
      collectedAt,
    })),
    networkInspect: jest.fn(async ({ tabId }) => ({
      tabId,
      text: "content-type: application/json",
      truncated: false,
      collectedAt,
    })),
    traceStart: jest.fn(async ({ tabId }) => ({ tabId, active: true })),
    traceStop: jest.fn(async ({ tabId }) => ({
      tabId,
      kind: "trace",
      files: [{
        kind: "trace",
        path: "C:/private/trace.zip",
        sizeBytes: 100,
        createdAt: collectedAt,
      }],
      totalBytes: 100,
      createdAt: collectedAt,
    })),
    videoStart: jest.fn(async ({ tabId }) => ({
      tabId,
      path: "C:/private/video.webm",
      active: true,
    })),
    videoStop: jest.fn(async ({ tabId }) => ({
      tabId,
      kind: "video",
      path: "C:/private/video.webm",
      sizeBytes: 200,
      createdAt: collectedAt,
    })),
    pdf: jest.fn(async ({ tabId }) => ({
      tabId,
      kind: "pdf",
      path: "C:/private/page.pdf",
      sizeBytes: 300,
      createdAt: collectedAt,
    })),
    diagnostics: jest.fn(async ({ tabId }) => ({
      tabId,
      console: {
        text: "console output",
        truncated: false,
        collectedAt,
      },
      network: {
        text: "network output",
        truncated: false,
        collectedAt,
      },
      traceActive: false,
      videoActive: false,
      collectedAt,
    })),
  } as unknown as BrowserExecutor;
}

function registeredTools(server: McpServer): Record<string, RegisteredTool> {
  return (server as unknown as {
    _registeredTools: Record<string, RegisteredTool>;
  })._registeredTools;
}

async function callTool(
  server: McpServer,
  name: BrowserToolName,
  input: unknown,
): Promise<CallToolResult> {
  const tool = registeredTools(server)[name];
  if (!tool) throw new Error(`Tool ${name} is not registered.`);
  return tool.handler(input, {});
}

const vm2OpenRequest = {
  browserMode: "browser-only",
  siteId: "allowed-site",
  operationId: "12345678-1234-4234-8234-123456789abc",
};

describe("explicit VM2 browser_open catalog and execution boundary", () => {
  it("publishes the strict VM2 input branch through the actual MCP tools/list response", async () => {
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    const client = new Client({ name: "catalog-test", version: "0.0.0" });
    registerBrowserTools(server, mockExecutor(), { includeTools: ["browser_open"] });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const [tool] = (await client.listTools()).tools;
      if (!tool) throw new Error("Expected browser_open in the actual tools/list response");
      expect(tool.name).toBe("browser_open");
      expect(tool.inputSchema.type).toBe("object");
      const branches = (tool.inputSchema.anyOf ?? []) as Array<{
        properties?: Record<string, { const?: string }>;
        required?: string[];
        additionalProperties?: boolean;
      }>;
      const explicit = branches.find((branch) => {
        const mode = branch.properties?.browserMode;
        return mode !== undefined && mode.const === "browser-only";
      });
      expect(Object.keys(explicit?.properties ?? {}).sort()).toEqual(["browserMode", "operationId", "siteId"]);
      expect([...(explicit?.required ?? [])].sort()).toEqual(["browserMode", "operationId", "siteId"]);
      expect(explicit?.additionalProperties).toBe(false);
      const legacy = branches.find((branch) => branch.properties?.url !== undefined);
      expect(Object.keys(legacy?.properties ?? {})).toEqual(expect.arrayContaining(["deviceId", "runtimeId", "taskId", "url"]));
      expect(legacy?.properties?.siteId).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("never passes an explicit VM2 request to the managed or personal browser executor", async () => {
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    const browser = mockExecutor();
    registerBrowserTools(server, browser, { includeTools: ["browser_open"] });
    const denied = await callTool(server, "browser_open", vm2OpenRequest);
    expect(denied.isError).toBe(true);
    expect(denied.content).toEqual([expect.objectContaining({ type: "text", text: expect.stringContaining("BROWSER_OPERATION_MODE_UNSUPPORTED") })]);

    for (const input of [
      { ...vm2OpenRequest, url: "https://example.test/" },
      { ...vm2OpenRequest, taskId: "task-local" },
      { ...vm2OpenRequest, sessionId: "owned-session" },
      { ...vm2OpenRequest, ownerUserId: "another-owner" },
      { ...vm2OpenRequest, deviceId: "other-device" },
      { ...vm2OpenRequest, runtimeId: "10000000-0000-4000-8000-000000000011" },
      { ...vm2OpenRequest, siteId: "../outside" },
      { ...vm2OpenRequest, siteId: "allowed-site\n" },
      { ...vm2OpenRequest, operationId: "12345678-1234-1234-8234-123456789abc" },
      { ...vm2OpenRequest, operationId: vm2OpenRequest.operationId.toUpperCase() },
      { browserMode: "browser-only", siteId: "allowed-site" },
      { browserMode: "personal", siteId: "allowed-site" },
    ]) {
      const invalid = await callTool(server, "browser_open", input);
      expect(invalid.isError).toBe(true);
      expect(invalid.content).toEqual([expect.objectContaining({ type: "text", text: expect.stringContaining("INVALID_ARGUMENT") })]);
    }
    expect(browser.open).not.toHaveBeenCalled();

    await callTool(server, "browser_open", { browserMode: "personal", url: "https://example.test/" });
    await callTool(server, "browser_open", { browserMode: "managed", url: "https://example.test/" });
    expect(browser.open).toHaveBeenNthCalledWith(1, { browserMode: "personal", url: "https://example.test/" });
    expect(browser.open).toHaveBeenNthCalledWith(2, { browserMode: "managed", url: "https://example.test/" });
  });
});

describe("registerBrowserTools", () => {
  it("advertises authorized deletions and their one-use confirmation in browser_click", () => {
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerBrowserTools(server, mockExecutor());
    const click = registeredTools(server).browser_click as RegisteredTool & { description?: string };
    expect(click.description).toContain("Supports authorized deletions");
    expect(click.description).toContain("confirmationId");
  });

  it("does not probe managed-browser ownership sessions after open or wait", async () => {
    const executor = mockExecutor();
    executor.open = jest.fn(async () => ({ tab: {
      tabId: "tab-1", taskId: "task-tab-1", lifecycle: "task-scoped" as const,
      ownership: "mcp" as const, purpose: "session-continuity",
      reusable: true, protected: false, sticky: false,
      createdAt: collectedAt, lastUsedAt: collectedAt,
      url: "https://example.test/report",
    } })) as BrowserExecutor["open"];
    executor.wait = jest.fn(async () => ({ tabId: "tab-1", completed: true as const })) as BrowserExecutor["wait"];
    executor.snapshot = jest.fn(async () => { throw new Error("Managed worker must not receive an implicit snapshot"); }) as BrowserExecutor["snapshot"];
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerBrowserTools(server, executor);
    const opened = await callTool(server, "browser_open", { url: "https://example.test/report" });
    const waited = await callTool(server, "browser_wait", { tabId: "tab-1", text: "Report ready" });
    expect(opened.isError).not.toBe(true);
    expect(waited.isError).not.toBe(true);
    expect(opened.structuredContent).not.toHaveProperty("state");
    expect(waited.structuredContent).not.toHaveProperty("state");
    expect(executor.snapshot).not.toHaveBeenCalled();
  });

  it("returns compact authenticated state after a native mutation without an extra model call", async () => {
    const executor = mockExecutor();
    executor.click = jest.fn(async ({ tabId }) => ({ tabId, completed: true as const })) as BrowserExecutor["click"];
    executor.snapshot = jest.fn(async ({ tabId }) => ({
      tabId, url: "https://example.test/", pageInstanceId: "doc1",
      content: '- button "Continue" [ref=p-1]',
      refs: [{ ref: "p-1", role: "button", name: "Continue" }],
      state: { documentId: "doc1", revision: 4, kind: "full" as const,
        snapshot: '- button "Continue" [ref=p-1]', refsValid: true },
    })) as BrowserExecutor["snapshot"];
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerBrowserTools(server, executor);
    const result = await callTool(server, "browser_click", { tabId: "personal:7", ref: "p-1" });
    expect(result.structuredContent).toMatchObject({
      completed: true, state: { documentId: "doc1", revision: 4, kind: "full", refsValid: true },
    });
    expect(executor.snapshot).toHaveBeenCalledWith({
      tabId: "personal:7", filter: "interactive", maxChars: 3500,
    }, undefined);
  });

  it("observes navigation state in the same call without changing the browser tab contract", async () => {
    const executor = mockExecutor();
    executor.navigate = jest.fn(async ({ tabId }: Parameters<BrowserExecutor["navigate"]>[0]) => ({ tab: {
      tabId, taskId: "task-7", lifecycle: "task-scoped" as const, ownership: "mcp" as const,
      purpose: "test", reusable: true, protected: false, sticky: false,
      createdAt: collectedAt, lastUsedAt: collectedAt,
      url: "https://example.test/next",
    } })) as BrowserExecutor["navigate"];
    executor.snapshot = jest.fn(async ({ tabId }) => ({
      tabId, url: "https://example.test/next", pageInstanceId: "doc-next",
      content: '- link "Next" [ref=p-1]', refs: [{ ref: "p-1", role: "link", name: "Next" }],
      state: { documentId: "doc-next", revision: 2, kind: "full" as const,
        snapshot: '- link "Next" [ref=p-1]', refsValid: true },
    })) as BrowserExecutor["snapshot"];
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerBrowserTools(server, executor);
    const result = await callTool(server, "browser_navigate", {
      tabId: "personal:7", url: "https://example.test/next",
    });
    expect(result.structuredContent).toMatchObject({
      tab: { tabId: "personal:7", url: "https://example.test/next" },
      state: { documentId: "doc-next", revision: 2, refsValid: true },
    });
    expect(executor.snapshot).toHaveBeenCalledTimes(1);
  });

  it("observes ordinary waits but never reads a user-handback tab", async () => {
    const executor = mockExecutor();
    executor.wait = jest.fn(async ({ tabId }) => ({ tabId, completed: true as const })) as BrowserExecutor["wait"];
    executor.snapshot = jest.fn(async ({ tabId }) => ({
      tabId, url: "https://example.test/", pageInstanceId: "ready",
      content: '- button "Ready" [ref=p-1]',
      refs: [{ ref: "p-1", role: "button", name: "Ready" }],
      state: { documentId: "ready", revision: 5, kind: "full" as const,
        snapshot: '- button "Ready" [ref=p-1]', refsValid: true },
    })) as BrowserExecutor["snapshot"];
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerBrowserTools(server, executor);
    const ordinary = await callTool(server, "browser_wait", { tabId: "personal:7", text: "Ready" });
    expect(ordinary.structuredContent).toMatchObject({
      state: { revision: 5, kind: "full" },
    });
    expect(executor.snapshot).toHaveBeenCalledTimes(1);
    const handback = await callTool(server, "browser_wait", {
      tabId: "personal:7", forUser: "Faça login",
    });
    expect(handback.structuredContent).toEqual({ tabId: "personal:7", completed: true });
    expect(executor.snapshot).toHaveBeenCalledTimes(1);
  });

  it("does not falsely certify refs from a legacy snapshot without page identity", async () => {
    const executor = mockExecutor();
    executor.click = jest.fn(async ({ tabId }) => ({ tabId, completed: true as const })) as BrowserExecutor["click"];
    executor.snapshot = jest.fn(async ({ tabId }) => ({
      tabId, url: "https://example.test/", content: '- button "Next" [ref=legacy-1]',
      refs: [{ ref: "legacy-1", role: "button", name: "Next" }],
    })) as BrowserExecutor["snapshot"];
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerBrowserTools(server, executor);
    const result = await callTool(server, "browser_click", { tabId: "personal:7", ref: "legacy-1" });
    expect(result.structuredContent).toMatchObject({
      completed: true, state: { kind: "unavailable", refsValid: false },
    });
  });

  it("reports unavailable observation rather than an ambiguous mutation failure", async () => {
    const executor = mockExecutor();
    executor.fill = jest.fn(async ({ tabId }: Parameters<BrowserExecutor["fill"]>[0]) => ({ tabId, completed: true as const })) as BrowserExecutor["fill"];
    executor.snapshot = jest.fn(async () => { throw new Error("Page closed after input"); }) as BrowserExecutor["snapshot"];
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerBrowserTools(server, executor);
    const result = await callTool(server, "browser_fill", { tabId: "personal:7", ref: "p-2", value: "private" });
    expect(result.structuredContent).toMatchObject({
      completed: true, state: { kind: "unavailable", refsValid: false },
    });
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("forwards the network start/read/stop and detail options through the public browser_network tool", async () => {
    const executor = mockExecutor();
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerBrowserTools(server, executor);
    await callTool(server, "browser_network", {
      action: "list", tabId: "personal:7", capture: "start", captureHeaders: true, captureBodies: true,
    });
    expect(executor.networkList).toHaveBeenCalledWith({
      tabId: "personal:7", capture: "start", captureHeaders: true, captureBodies: true,
    });
    await callTool(server, "browser_network", {
      action: "inspect", tabId: "personal:7", index: 1, detail: "response-body",
    });
    expect(executor.networkInspect).toHaveBeenCalledWith({
      tabId: "personal:7", index: 1, detail: "response-body",
    });
    const countBefore = (executor.networkInspect as jest.Mock).mock.calls.length;
    await callTool(server, "browser_network", {
      action: "inspect", tabId: "personal:7", index: 1, captureBodies: true,
    });
    expect((executor.networkInspect as jest.Mock).mock.calls).toHaveLength(countBefore);
  });

  it("registers the complete explicit browser tool surface", () => {
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerBrowserTools(server, mockExecutor(), {
      securitySchemes: [{ type: "noauth" }],
    });
    expect(Object.keys(registeredTools(server)).sort()).toEqual(
      [...BROWSER_TOOL_NAMES].sort(),
    );
  });

  it("preserves sanitized sharing diagnostics even when there are zero registered tabs", async () => {
    const result = { tabs: [], sharing: { groups: [], unregisteredGroupCount: 1, detachedTabCount: 0,
      lastRefusal: { code: "LOCAL_FILE_ACCESS_REQUIRED" as const, at: collectedAt } } };
    expect(browserTabsResultSchema.parse(result)).toEqual(result);
    expect(browserTabsResultSchema.safeParse({ ...result, sharing: {
      ...result.sharing, lastRefusal: { ...result.sharing.lastRefusal, privatePath: "file:///private.html" },
    } }).success).toBe(false);
    const executor = mockExecutor();
    executor.tabs = jest.fn(async () => result);
    const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
    registerBrowserTools(server, executor);
    const response = await callTool(server, "browser_tabs", {});
    expect(response.structuredContent).toEqual(result);
    expect(response.content).toEqual(expect.arrayContaining([expect.objectContaining({
      text: expect.stringContaining("Last share refusal: LOCAL_FILE_ACCESS_REQUIRED"),
    })]));
  });

  it("keeps device/runtime routing selectors outside the Browser executor contract", async () => {
    const executor = mockExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerBrowserTools(server, executor);

    await callTool(server, "browser_tabs", {
      runtimeId: "rt_11111111-1111-4111-8111-111111111111",
    });
    await callTool(server, "browser_tabs", {
      deviceId: "dev_22222222-2222-4222-8222-222222222222",
    });

    expect(executor.tabs).toHaveBeenNthCalledWith(1, {});
    expect(executor.tabs).toHaveBeenNthCalledWith(2, {});
  });

  it("returns screenshot bytes as native MCP image content and structured imageContent", async () => {
    const executor = mockExecutor();
    executor.screenshot = jest.fn(async ({ tabId }) => ({
      tabId,
      path: "C:/private/personal-screenshot.jpg",
      sizeBytes: 3,
      mimeType: "image/jpeg",
      contentBase64: "YWJj",
    })) as unknown as BrowserExecutor["screenshot"];
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerBrowserTools(server, executor);

    expect(typeof registeredTools(server).browser_screenshot?.outputSchema).toBe("object");

    const result = await callTool(server, "browser_screenshot", {
      tabId: "personal:42",
    });

    expect(result.structuredContent).toEqual({
      tabId: "personal:42",
      path: "C:/private/personal-screenshot.jpg",
      sizeBytes: 3,
      imageContent: { type: "image", data: "YWJj", mimeType: "image/jpeg" },
    });
    expect(result.structuredContent).not.toHaveProperty("contentBase64");
    expect(result.structuredContent).not.toHaveProperty("mimeType");
    expect(result.content).toEqual(expect.arrayContaining([
      { type: "image", data: "YWJj", mimeType: "image/jpeg" },
    ]));
  });

  it("routes private-site confirmation through the typed executor", async () => {
    const executor = mockExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerBrowserTools(server, executor);

    await expect(callTool(server, "browser_open_authorized_site", {
      siteId: "private-site",
      purpose: "read-report",
    })).resolves.toMatchObject({
      structuredContent: {
        status: "confirmation_required",
        taskId: "task-1",
        siteId: "private-site",
        confirmationId: "site-confirm-1",
      },
    });
    expect(executor.openAuthorizedSite).toHaveBeenCalledWith({
      siteId: "private-site",
      purpose: "read-report",
    });
  });

  it("keeps canonical authorized-site output validation behind the published object schema", async () => {
    const executor = mockExecutor();
    executor.openAuthorizedSite = jest.fn(async () => ({
      status: "opened",
      taskId: "task-1",
      siteId: "private-site",
    })) as unknown as BrowserExecutor["openAuthorizedSite"];
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerBrowserTools(server, executor);

    const result = await callTool(server, "browser_open_authorized_site", {
      siteId: "private-site",
      purpose: "read-report",
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "text",
        text: expect.stringMatching(/Output validation error/u),
      }),
    ]));
  });

  it("can expose a safe subset", () => {
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerBrowserTools(server, mockExecutor(), {
      includeTools: ["browser_status", "browser_tabs"],
    });
    expect(Object.keys(registeredTools(server)).sort()).toEqual([
      "browser_status",
      "browser_tabs",
    ]);
  });

  it("publishes advanced tools with explicit mutating annotations", () => {
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerBrowserTools(server, mockExecutor());

    for (const name of [
      "browser_console",
      "browser_network",
      "browser_trace",
      "browser_video",
      "browser_pdf",
      "browser_diagnostics",
    ] as const) {
      const tool = registeredTools(server)[name];
      expect(typeof tool?.inputSchema).toBe("object");
      expect(typeof tool?.outputSchema).toBe("object");
      expect(tool?.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
        idempotentHint: false,
      });
    }
  });

  it("routes the public advanced tool actions to the typed executor", async () => {
    const executor = mockExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerBrowserTools(server, executor);

    await expect(callTool(server, "browser_console", {
      tabId: "tab-1",
      level: "debug",
      clear: true,
    })).resolves.toMatchObject({
      structuredContent: { tabId: "tab-1", text: "console output" },
    });
    expect(executor.console).toHaveBeenCalledWith({
      tabId: "tab-1",
      level: "debug",
      clear: true,
    });

    await callTool(server, "browser_network", {
      action: "list",
      tabId: "tab-1",
      includeStatic: true,
      filter: "api",
      clear: true,
    });
    expect(executor.networkList).toHaveBeenCalledWith({
      tabId: "tab-1",
      includeStatic: true,
      filter: "api",
      clear: true,
    });

    await callTool(server, "browser_network", {
      action: "inspect",
      tabId: "tab-1",
      index: 2,
      detail: "response-headers",
    });
    expect(executor.networkInspect).toHaveBeenCalledWith({
      tabId: "tab-1",
      index: 2,
      detail: "response-headers",
    });

    await expect(callTool(server, "browser_trace", {
      action: "start",
      tabId: "tab-1",
    })).resolves.toMatchObject({
      structuredContent: { action: "start", tabId: "tab-1", active: true },
    });
    await expect(callTool(server, "browser_trace", {
      action: "stop",
      tabId: "tab-1",
    })).resolves.toMatchObject({
      structuredContent: {
        action: "stop",
        tabId: "tab-1",
        kind: "trace",
        totalBytes: 100,
      },
    });

    await expect(callTool(server, "browser_video", {
      action: "start",
      tabId: "tab-1",
      filename: "video.webm",
      width: 800,
      height: 600,
    })).resolves.toMatchObject({
      structuredContent: {
        action: "start",
        tabId: "tab-1",
        active: true,
      },
    });
    expect(executor.videoStart).toHaveBeenCalledWith({
      tabId: "tab-1",
      filename: "video.webm",
      width: 800,
      height: 600,
    });

    await expect(callTool(server, "browser_video", {
      action: "stop",
      tabId: "tab-1",
    })).resolves.toMatchObject({
      structuredContent: {
        action: "stop",
        tabId: "tab-1",
        kind: "video",
        sizeBytes: 200,
      },
    });

    await callTool(server, "browser_pdf", {
      tabId: "tab-1",
      filename: "page.pdf",
    });
    expect(executor.pdf).toHaveBeenCalledWith({
      tabId: "tab-1",
      filename: "page.pdf",
    });

    await callTool(server, "browser_diagnostics", {
      tabId: "tab-1",
      consoleLevel: "warning",
      includeStaticRequests: true,
      clearAfterRead: true,
    });
    expect(executor.diagnostics).toHaveBeenCalledWith({
      tabId: "tab-1",
      consoleLevel: "warning",
      includeStaticRequests: true,
      clearAfterRead: true,
    });
  });

  it("loads authorized workspace bytes and routes browser_upload", async () => {
    const executor = mockExecutor();
    const workspaceExecutor = {
      readBinaryFile: jest.fn(async () => ({
        path: "docs/playbook.md",
        contentBase64: "aGVsbG8=",
        sizeBytes: 5,
        sha256: "0".repeat(64),
      })),
    } as unknown as WorkspaceExecutor;
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerBrowserTools(server, executor, { workspaceExecutor });

    await expect(callTool(server, "browser_upload", {
      tabId: "tab-1",
      workspaceId: "workspace",
      paths: ["docs/playbook.md"],
      selector: "input[type=file]",
      confirmationId: "confirmation",
    })).resolves.toMatchObject({
      structuredContent: {
        tabId: "tab-1",
        completed: true,
        fileCount: 1,
        totalBytes: 5,
      },
    });
    expect(workspaceExecutor.readBinaryFile).toHaveBeenCalledWith({
      workspaceId: "workspace",
      path: "docs/playbook.md",
    });
    expect(executor.upload).toHaveBeenCalledWith(expect.objectContaining({
      tabId: "tab-1",
      files: [{
        name: "playbook.md",
        contentBase64: "aGVsbG8=",
        mimeType: "text/markdown",
      }],
    }));
  });

  it("routes earlier screenshots to browser_upload by path without a workspace", async () => {
    const executor = mockExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerBrowserTools(server, executor, {});
    const screenshotPath = "C:\\state\\browser\\personal-artifacts\\screenshots\\0f1e.jpg";
    await expect(callTool(server, "browser_upload", {
      tabId: "personal:1",
      screenshotPaths: [screenshotPath],
      dropRef: "p-9",
    })).resolves.toMatchObject({ structuredContent: { completed: true, fileCount: 1 } });
    expect(executor.upload).toHaveBeenCalledWith(expect.objectContaining({
      tabId: "personal:1",
      dropRef: "p-9",
      files: [{ name: "0f1e.jpg", screenshotPath }],
    }));
    await expect(callTool(server, "browser_upload", { tabId: "personal:1", workspaceId: "workspace" }))
      .resolves.toMatchObject({ isError: true });
    expect(browserUploadFileSchema.safeParse({ name: "a.jpg", contentBase64: "aGVsbG8=", screenshotPath }).success).toBe(false);
    expect(browserUploadFileSchema.safeParse({ name: "a.jpg" }).success).toBe(false);
  });

  it("rejects fields that do not belong to the selected advanced action", async () => {
    const executor = mockExecutor();
    const server = new McpServer(
      { name: "test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    registerBrowserTools(server, executor);

    const invalidNetwork = await callTool(server, "browser_network", {
      action: "inspect",
      tabId: "tab-1",
      includeStatic: true,
    });
    expect(invalidNetwork.isError).toBe(true);
    expect(executor.networkInspect).not.toHaveBeenCalled();

    const invalidVideo = await callTool(server, "browser_video", {
      action: "stop",
      tabId: "tab-1",
      filename: "unexpected.webm",
    });
    expect(invalidVideo.isError).toBe(true);
    expect(executor.videoStop).not.toHaveBeenCalled();
  });
});
