import { createHash } from "node:crypto";
import { BROWSER_TOOL_NAMES } from "./mcp-browser-tools.js";
import {
  MCP_SERVER_BASE_VERSION,
  WORKSPACE_TOOL_NAMES,
} from "./mcp-workspace-tools.js";

export const MCP_TOOL_CATALOG_META_KEY = "io.github.ifael/mcp-tool-catalog";

export const MCP_REPOSITORY_TOOL_NAMES = [
  "get_current_user",
  "get_onboarding_state",
  "list_repositories",
  "get_repository",
  "create_repository",
  "rename_repository",
  "discover_local_repositories",
  "import_repositories",
  "materialize_repository",
  "relocate_repository_materialization",
  "sync_repository",
  "list_devices",
  "revoke_device",
] as const;

export const MCP_FULL_TOOL_CATALOG_NAMES = [
  "memory_context",
  "memory_update",
  "memory_recovery_export",
  "credential_qualification",
  ...WORKSPACE_TOOL_NAMES,
  ...BROWSER_TOOL_NAMES,
  ...MCP_REPOSITORY_TOOL_NAMES,
] as const;

export interface McpToolCatalogMetadata {
  contractRevision: string;
  toolSetRevision: string;
  toolCount: number;
  serverVersion: string;
}

export interface McpToolDescriptorFingerprintInput {
  name: string;
  title?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
  execution?: unknown;
  _meta?: unknown;
}

export function createMcpToolSetRevision(names: readonly string[]): string {
  const canonicalNames = [...new Set(names)].sort(compareText).join("\n");
  return createHash("sha256")
    .update("mcp-tool-set-v1\0", "utf8")
    .update(canonicalNames, "utf8")
    .digest("hex");
}

export function createMcpToolContractRevision(
  tools: readonly McpToolDescriptorFingerprintInput[],
): string {
  const projected = tools
    .map((tool) => {
      const ui = uiContractMetadata(tool._meta);
      return {
        name: tool.name,
        ...(tool.title === undefined ? {} : { title: tool.title }),
        ...(tool.description === undefined ? {} : { description: tool.description }),
        ...(tool.inputSchema === undefined ? {} : { inputSchema: tool.inputSchema }),
        ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
        ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
        ...(tool.execution === undefined ? {} : { execution: tool.execution }),
        ...(ui === undefined ? {} : { ui }),
      };
    })
    .sort((left, right) => compareText(left.name, right.name));
  const canonical = JSON.stringify(canonicalize(projected));
  return createHash("sha256")
    .update("mcp-tool-contract-v2\0", "utf8")
    .update(canonical, "utf8")
    .digest("hex");
}

export function createMcpServerVersion(
  tools: readonly McpToolDescriptorFingerprintInput[],
): string {
  const contractRevision = createMcpToolContractRevision(tools);
  const toolSetRevision = createMcpToolSetRevision(tools.map((tool) => tool.name));
  return `${MCP_SERVER_BASE_VERSION}-catalog.c${contractRevision.slice(0, 12)}.s${toolSetRevision.slice(0, 12)}`;
}

export function createMcpToolCatalogMetadata(
  tools: readonly McpToolDescriptorFingerprintInput[],
): McpToolCatalogMetadata {
  const contractRevision = createMcpToolContractRevision(tools);
  const names = tools.map((tool) => tool.name);
  return {
    contractRevision,
    toolSetRevision: createMcpToolSetRevision(names),
    toolCount: new Set(names).size,
    serverVersion: createMcpServerVersion(tools),
  };
}

// UI resource routing is a public tool contract: changing a card must trigger
// the same guarded Edge publication as a schema change.
function uiContractMetadata(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const meta = value as Record<string, unknown>;
  if (meta.ui === undefined && meta["openai/outputTemplate"] === undefined) return undefined;
  return {
    ...(meta.ui === undefined ? {} : { ui: meta.ui }),
    ...(meta["openai/outputTemplate"] === undefined ? {} : { outputTemplate: meta["openai/outputTemplate"] }),
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => compareText(left, right))
      .map(([key, nested]) => [key, canonicalize(nested)]),
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
