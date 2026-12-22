import { describe, expect, it } from "@jest/globals";
import {
  MCP_FULL_TOOL_CATALOG_NAMES,
  MCP_REPOSITORY_TOOL_NAMES,
  createMcpServerVersion,
  createMcpToolCatalogMetadata,
  createMcpToolContractRevision,
  createMcpToolSetRevision,
} from "../src/mcp-tool-catalog.js";

describe("MCP tool catalog identity", () => {
  it("keeps the public tool-name set complete and unique", () => {
    // Preserve the exact 149-name lane A identity from main. Only the two
    // explicit VM2 tools may add names to this rollout.
    const vm2Names = ["browser_vm2_close", "browser_vm2_read"] as const;
    const vm2Set: ReadonlySet<string> = new Set(vm2Names);
    const laneA = MCP_FULL_TOOL_CATALOG_NAMES.filter((name) => !vm2Set.has(name));
    const laneB = MCP_FULL_TOOL_CATALOG_NAMES.filter((name) => vm2Set.has(name));
    expect(MCP_FULL_TOOL_CATALOG_NAMES).toHaveLength(151);
    expect(new Set(MCP_FULL_TOOL_CATALOG_NAMES).size).toBe(151);
    expect(laneB.sort()).toEqual(vm2Names);
    expect(laneA).toHaveLength(149);
    expect(createMcpToolSetRevision(laneA)).toBe(
      "eff6645bb33d21a050d79ad3a442500344cb979983e437a8a066c34ba4784643",
    );
    expect(MCP_FULL_TOOL_CATALOG_NAMES).not.toContain("browser_plan");
    expect(MCP_FULL_TOOL_CATALOG_NAMES).toEqual(
      expect.arrayContaining([
        ...MCP_REPOSITORY_TOOL_NAMES,
        "mcp_fluxo",
        "memory_context",
        "memory_update",
        "memory_recovery_export",
        "credential_qualification",
        "oracle_list_instances",
        "oracle_disk_audit",
        "oracle_disk_audit_provision",
        "oracle_credential_service_provision",
        "oracle_admin",
        "remote_host_admin",
        "remote_host_enrollment",
        "oracle_apt_maintenance",
        "workspace_install_dependencies",
        "service_get_status",
        "service_start",
        "archive_release_candidate",
        "prune_releases",
        "git_publish_tag",
        "git_delete_branch",
        "git_remove_worktree",
        "git_detach_worktree",
        "git_stash_paths",
        "github_materialize_actions_artifact",
        "github_rerun_failed_jobs",
        "delete_file",
        "get_operation_guide",
        "github_read",
        "github_issue_write",
        "oracle_grant_github_ready_permission",
        "oracle_grant_worktree_permission",
        "oracle_grant_dependency_install_permission",
        "http_get",
      ]),
    );
  });

  it("changes diagnostic tool-set identity when a tool name disappears", () => {
    const complete = createMcpToolSetRevision(MCP_FULL_TOOL_CATALOG_NAMES);
    const reduced = createMcpToolSetRevision(
      MCP_FULL_TOOL_CATALOG_NAMES.filter((name) => name !== "list_workspace_roots"),
    );

    expect(reduced).not.toBe(complete);
  });

  it("changes contract revision for UI resource routing, not incidental display text", () => {
    const resource = (uri: string, invoking = "Working") => [{
      name: "browser_progress",
      inputSchema: { type: "object" },
      _meta: {
        ui: { resourceUri: uri },
        "openai/outputTemplate": uri,
        "openai/toolInvocation/invoking": invoking,
      },
    }];
    const original = createMcpToolContractRevision(resource("ui://mcp-v3/progress-v8.html"));
    const updated = createMcpToolContractRevision(resource("ui://mcp-v3/progress-v9.html"));
    expect(updated).not.toBe(original);
    expect(createMcpToolContractRevision(resource("ui://mcp-v3/progress-v9.html", "Doing work"))).toBe(updated);
  });

  it("keeps descriptor-derived metadata deterministic regardless of registration order", () => {
    const descriptors = [
      { name: "tool-c", inputSchema: { type: "object" } },
      { name: "tool-a", inputSchema: { type: "object", properties: { value: { type: "string" } } } },
      { name: "tool-b", outputSchema: { type: "object" } },
    ];

    expect(createMcpToolCatalogMetadata(descriptors)).toEqual(
      createMcpToolCatalogMetadata([...descriptors].reverse()),
    );
    expect(createMcpServerVersion(descriptors)).toBe(
      createMcpServerVersion([...descriptors].reverse()),
    );
  });
});
