import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, jest } from "@jest/globals";
import {
  COMPANION_INTERNAL_BIND_REPOSITORIES_TOOL,
  COMPANION_INTERNAL_MATERIALIZE_REPOSITORY_TOOL,
  COMPANION_INTERNAL_RELOCATE_REPOSITORY_TOOL,
} from "@mcp-access-stack/edge-protocol";
import {
  MCP_TOOL_CATALOG_META_KEY,
  CREDENTIAL_QUALIFICATION_UNIT_SHA256,
  type OracleAdminInput,
  type OracleAdminResult,
  type RemoteHostAdminInput,
  type RemoteHostAdminResult,
  type RemoteHostEnrollmentInput,
  type RemoteHostEnrollmentResult,
  type CredentialServiceProvisionInput,
  type CredentialServiceProvisionResult,
  createMcpToolContractRevision,
} from "@vs-code-gpt/shared";
import { LocalRepositoryManager } from "../../../src/companion/local-repository-manager.js";
import { ReloadableLocalAgent } from "../../../src/companion/reloadable-local-agent.js";
import { createTestExecutor } from "../../support/executors.js";
import {
  createMcpServer,
  getMcpServerCatalogMetadata,
} from "../../../src/mcp/server.js";

const execFileAsync = promisify(execFile);
const PUBLIC_TOOL_COUNT = 151;

describe("MCP public catalog stability", () => {
  it("publishes the complete catalog and advertises catalog changes even when browser execution is unavailable", async () => {
    const executor = createTestExecutor();
    const server = createMcpServer({
      workspaceExecutor: executor,
      sourceControlExecutor: executor,
    });
    const client = new Client(
      { name: "catalog-surface-stability", version: "0.0.0" },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const listed = await client.listTools();
      const metadata = listed._meta?.[MCP_TOOL_CATALOG_META_KEY] as
        | Record<string, unknown>
        | undefined;
      const names = listed.tools.map((tool) => tool.name);

      expect(listed.tools).toHaveLength(PUBLIC_TOOL_COUNT);
      expect(names).not.toContain("browser_plan");
      expect(names).toEqual(
        expect.arrayContaining(["browser_vm2_read", "browser_vm2_close"]),
      );
      expect(names).toEqual(
        expect.arrayContaining(["remote_host_enrollment", "remote_host_admin", "oracle_admin", "oracle_credential_service_provision", "credential_qualification", "memory_context", "memory_update", "memory_recovery_export", "patch_file", "patch_files", "delete_file", "run_workspace_validations", "wait_background_tasks", "git_commit_paths", "git_create_worktree", "git_remove_worktree", "git_detach_worktree", "git_stash_paths", "git_sync_branch", "git_publish_tag", "github_get_commit_checks", "github_rerun_failed_jobs", "github_materialize_actions_artifact", "github_start_commit_checks_watch", "github_get_commit_checks_watches", "github_wait_commit_checks_watch", "github_close_pull_request", "github_mark_pull_request_ready", "oracle_grant_github_ready_permission", "oracle_grant_worktree_permission", "oracle_grant_dependency_install_permission", "oracle_list_instances", "oracle_disk_audit", "oracle_disk_audit_provision", "oracle_apt_maintenance", "workspace_install_dependencies", "archive_release_candidate", "prune_releases", "browser_status", "get_current_user", "get_onboarding_state", "list_repositories", "create_repository", "rename_repository", "discover_local_repositories", "import_repositories", "materialize_repository", "relocate_repository_materialization", "sync_repository", "list_devices", "revoke_device"]),
      );
      expect(listed.tools.find(tool => tool.name === "oracle_credential_service_provision")?.inputSchema).toMatchObject({
        properties: {
          workspaceId: { const: "mcp-access-stack" },
          action: { enum: ["inspect", "install", "start"] },
          operationId: { type: "string" },
          expectedUnitSha256: { type: "string" },
        },
        required: expect.arrayContaining(["workspaceId", "action"]),
      });
      expect(metadata).toMatchObject({
        toolCount: PUBLIC_TOOL_COUNT,
        contractRevision: createMcpToolContractRevision(listed.tools),
      });
      expect(getMcpServerCatalogMetadata(server)).toEqual(metadata);
      expect(client.getServerVersion()?.version).toBe(metadata?.serverVersion);
      expect(client.getServerCapabilities()).toMatchObject({
        tools: { listChanged: true },
      });
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  it.each([false, true])("credential service provisioning requires the trusted owner principal (owner=%s)", async (owner) => {
    const provision = jest.fn(async (_input: CredentialServiceProvisionInput): Promise<CredentialServiceProvisionResult> => ({
      status: "bootstrap_required", bootstrapPresent: false, unitPresent: false,
      unitSha256: CREDENTIAL_QUALIFICATION_UNIT_SHA256, activeState: "unknown",
    }));
    const executor = createTestExecutor({ credentialServiceProvision: provision });
    const server = createMcpServer({
      workspaceExecutor: executor, sourceControlExecutor: executor,
      ...(owner ? { authenticatedUserId: "edge-owner-1" } : {}),
    });
    const client = new Client({ name: "qualification-provision-auth", version: "0.0.0" }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const name = "oracle_credential_service_provision";
    const args = { workspaceId: "mcp-access-stack", action: "inspect" };
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const read = await client.callTool({ name, arguments: args });
      if (owner) expect(read.structuredContent).toMatchObject({ status: "bootstrap_required" });
      else expect(read.isError).toBe(true);
      for (const invalid of [
        { ...args, authenticatedOwner: true },
        { ...args, action: "install" },
        { ...args, action: "start", operationId: "b6ed7ef2-f66a-47d2-832e-e5cd1d50ba48" },
        { ...args, action: "inspect", operationId: "b6ed7ef2-f66a-47d2-832e-e5cd1d50ba48" },
      ]) expect((await client.callTool({ name, arguments: invalid })).isError).toBe(true);
      expect(provision).toHaveBeenCalledTimes(owner ? 1 : 0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each([false, true])("Oracle administrative submission requires the trusted owner (owner=%s)", async owner => {
    const invoke = jest.fn(async (input: OracleAdminInput): Promise<OracleAdminResult> => {
      const { action: _action, ...binding } = input;
      return { ...binding, status: "permission_required" };
    });
    const executor = createTestExecutor({ oracleAdmin: invoke });
    const server = createMcpServer({ workspaceExecutor: executor, sourceControlExecutor: executor,
      ...(owner ? { authenticatedUserId: "edge-owner-1" } : {}) });
    const client = new Client({ name: "oracle-admin-auth", version: "0.0.0" }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const args = { workspaceId: "mcp-access-stack", target: "auxiliary", operation: "ensure_swap_4g",
      operationId: "b6ed7ef2-f66a-47d2-832e-e5cd1d50ba48", action: "submit" };
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const name = "oracle_admin";
      const response = await client.callTool({ name, arguments: args });
      if (owner) expect(response.structuredContent).toMatchObject({ status: "permission_required" });
      else expect(response.isError).toBe(true);
      for (const invalid of [{ ...args, target: "primary" }, { ...args, command: "id" },
        { ...args, authenticatedOwner: true }, { ...args, operationId: "not-a-uuid" }]) {
        expect((await client.callTool({ name, arguments: invalid })).isError).toBe(true);
      }
      expect(invoke).toHaveBeenCalledTimes(owner ? 1 : 0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each([false, true])("remote host administration requires the trusted owner (owner=%s)", async owner => {
    const invoke = jest.fn(async (input: RemoteHostAdminInput): Promise<RemoteHostAdminResult> => {
      const { action: _action, ...binding } = input;
      return { ...binding, status: "enrollment_required" };
    });
    const executor = createTestExecutor({ remoteHostAdmin: invoke });
    const server = createMcpServer({ workspaceExecutor: executor, sourceControlExecutor: executor,
      ...(owner ? { authenticatedUserId: "edge-owner-1" } : {}) });
    const client = new Client({ name: "remote-host-admin-auth", version: "0.0.0" }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const args = { workspaceId: "mcp-access-stack", target: "auxiliary", operation: "ensure_swap_4g",
      operationId: "b6ed7ef2-f66a-47d2-832e-e5cd1d50ba48", action: "submit" };
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const name = "remote_host_admin";
      const response = await client.callTool({ name, arguments: args });
      if (owner) expect(response.structuredContent).toMatchObject({ status: "enrollment_required" });
      else expect(response.isError).toBe(true);
      for (const invalid of [{ ...args, target: "primary" }, { ...args, command: "id" },
        { ...args, operation: "inventory" }, { ...args, authenticatedOwner: true },
        { ...args, operationId: "not-a-uuid" }]) {
        expect((await client.callTool({ name, arguments: invalid })).isError).toBe(true);
      }
      expect(invoke).toHaveBeenCalledTimes(owner ? 1 : 0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each([false, true])("remote host enrollment requires the trusted owner (owner=%s)", async owner => {
    const invoke = jest.fn(async (input: RemoteHostEnrollmentInput): Promise<RemoteHostEnrollmentResult> => {
      const { action: _action, ...binding } = input;
      return { ...binding, status: "consent_required" };
    });
    const executor = createTestExecutor({ remoteHostEnrollment: invoke });
    const server = createMcpServer({ workspaceExecutor: executor, sourceControlExecutor: executor,
      ...(owner ? { authenticatedUserId: "edge-owner-1" } : {}) });
    const client = new Client({ name: "remote-host-enrollment-auth", version: "0.0.0" }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const args = { workspaceId: "mcp-access-stack-local-e3b4a051", operationId: "b6ed7ef2-f66a-47d2-832e-e5cd1d50ba48", action: "inspect" };
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const name = "remote_host_enrollment";
      const response = await client.callTool({ name, arguments: args });
      if (owner) expect(response.structuredContent).toMatchObject({ status: "consent_required" });
      else expect(response.isError).toBe(true);
      for (const invalid of [{ ...args, command: "id" }, { ...args, peerKey: "fake" },
        { ...args, authenticatedOwner: true }, { ...args, workspaceId: "mcp-access-stack" }])
        expect((await client.callTool({ name, arguments: invalid })).isError).toBe(true);
      expect(invoke).toHaveBeenCalledTimes(owner ? 1 : 0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("binds privileged Oracle policy administration to a trusted server principal only", async () => {
    const executor = createTestExecutor();
    const inspect = jest.fn(async () => ({
      status: "not_granted" as const, workspaceId: "mcp-access-stack" as const,
      capability: "github.pull_request.ready" as const, policySha256: "a".repeat(64),
      effective: false, backupCreated: false,
    }));
    const grant = jest.fn(async (_input: { expectedPolicySha256: string; operationId: string; actor: string }) => ({
      status: "granted" as const, workspaceId: "mcp-access-stack" as const,
      capability: "github.pull_request.ready" as const, policySha256: "b".repeat(64),
      effective: true, backupCreated: true,
    }));
    const server = createMcpServer({
      workspaceExecutor: executor, sourceControlExecutor: executor,
      policyAdmin: { inspect, grant },
      authenticatedUserId: "edge-owner-1",
    });
    const client = new Client({ name: "policy-admin-test", version: "0.0.0" }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const read = await client.callTool({ name: "oracle_grant_github_ready_permission", arguments: { action: "inspect" } });
      expect(read.structuredContent).toMatchObject({ status: "not_granted", effective: false });
      const operationId = "b6ed7ef2-f66a-47d2-832e-e5cd1d50ba48";
      const granted = await client.callTool({
        name: "oracle_grant_github_ready_permission",
        arguments: { action: "grant", expectedPolicySha256: "a".repeat(64), operationId },
      });
      expect(granted.structuredContent).toMatchObject({ status: "granted", effective: true });
      expect(grant).toHaveBeenCalledWith({
        expectedPolicySha256: "a".repeat(64), operationId, actor: "edge-owner-1",
      });
      const invalid = await client.callTool({
        name: "oracle_grant_github_ready_permission",
        arguments: { action: "grant", expectedPolicySha256: "a".repeat(64),
          operationId, policyPath: "/etc/other-policy.json" },
      });
      expect(invalid.isError).toBe(true);
      expect(grant).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("refuses Oracle policy administration when no trusted principal was injected", async () => {
    const executor = createTestExecutor();
    const grant = jest.fn(async (_input: { expectedPolicySha256: string; operationId: string; actor: string }) => ({
      status: "granted" as const, workspaceId: "mcp-access-stack" as const,
      capability: "github.pull_request.ready" as const, policySha256: "b".repeat(64),
      effective: true, backupCreated: true,
    }));
    const server = createMcpServer({
      workspaceExecutor: executor, sourceControlExecutor: executor,
      policyAdmin: {
        inspect: async () => ({ status: "not_granted" as const,
          workspaceId: "mcp-access-stack" as const, capability: "github.pull_request.ready" as const,
          policySha256: "a".repeat(64), effective: false, backupCreated: false }),
        grant,
      },
    });
    const client = new Client({ name: "policy-unauthenticated", version: "0.0.0" }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const result = await client.callTool({
        name: "oracle_grant_github_ready_permission",
        arguments: { action: "grant", expectedPolicySha256: "a".repeat(64),
          operationId: "b6ed7ef2-f66a-47d2-832e-e5cd1d50ba48" },
      });
      expect(result.isError).toBe(true);
      expect(grant).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("exposes the fixed Oracle worktree grant only to the authenticated owner", async () => {
    const executor = createTestExecutor();
    const inspect = jest.fn(async () => ({
      status: "not_granted" as const, workspaceId: "mcp-access-stack" as const,
      capability: "git.worktree.write" as const, policySha256: "a".repeat(64),
      effective: false, backupCreated: false,
    }));
    const grant = jest.fn(async (_input: { expectedPolicySha256: string; operationId: string; actor: string }) => ({
      status: "granted" as const, workspaceId: "mcp-access-stack" as const,
      capability: "git.worktree.write" as const, policySha256: "b".repeat(64),
      effective: true, backupCreated: true,
    }));
    const server = createMcpServer({
      workspaceExecutor: executor, sourceControlExecutor: executor,
      worktreePolicyAdmin: { inspect, grant },
      authenticatedUserId: "edge-owner-1",
    });
    const client = new Client({ name: "worktree-policy-admin-test", version: "0.0.0" }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const read = await client.callTool({ name: "oracle_grant_worktree_permission", arguments: { action: "inspect" } });
      expect(read.structuredContent).toMatchObject({
        status: "not_granted", capability: "git.worktree.write", effective: false,
      });
      const operationId = "b6ed7ef2-f66a-47d2-832e-e5cd1d50ba48";
      const result = await client.callTool({
        name: "oracle_grant_worktree_permission",
        arguments: { action: "grant", expectedPolicySha256: "a".repeat(64), operationId },
      });
      expect(result.structuredContent).toMatchObject({
        status: "granted", capability: "git.worktree.write", effective: true,
      });
      expect(grant).toHaveBeenCalledWith({
        expectedPolicySha256: "a".repeat(64), operationId, actor: "edge-owner-1",
      });
      for (const forbidden of [
        { action: "grant", expectedPolicySha256: "a".repeat(64), operationId, capability: "git.remote.push" },
        { action: "grant", expectedPolicySha256: "a".repeat(64), operationId, policyPath: "/etc/other.json" },
      ]) {
        const denied = await client.callTool({ name: "oracle_grant_worktree_permission", arguments: forbidden });
        expect(denied.isError).toBe(true);
      }
      expect(grant).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("refuses the worktree grant without the trusted Oracle principal", async () => {
    const executor = createTestExecutor();
    const grant = jest.fn(async () => ({
      status: "granted" as const, workspaceId: "mcp-access-stack" as const,
      capability: "git.worktree.write" as const, policySha256: "b".repeat(64),
      effective: true, backupCreated: true,
    }));
    const server = createMcpServer({
      workspaceExecutor: executor, sourceControlExecutor: executor,
      worktreePolicyAdmin: {
        inspect: async () => ({
          status: "not_granted" as const, workspaceId: "mcp-access-stack" as const,
          capability: "git.worktree.write" as const, policySha256: "a".repeat(64),
          effective: false, backupCreated: false,
        }), grant,
      },
    });
    const client = new Client({ name: "unauthorized-worktree-grant", version: "0.0.0" }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const rejected = await client.callTool({
        name: "oracle_grant_worktree_permission",
        arguments: { action: "grant", expectedPolicySha256: "a".repeat(64),
          operationId: "b6ed7ef2-f66a-47d2-832e-e5cd1d50ba48" },
      });
      expect(rejected.isError).toBe(true);
      expect(grant).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each([true, false])("restricts the dependency grant to an authenticated owner (owner=%s)", async (owner) => {
    const executor = createTestExecutor();
    const inspect = jest.fn(async () => ({
      status: "not_granted" as const, workspaceId: "mcp-access-stack" as const,
      capability: "dependency.install.editor-fixtures" as const, policySha256: "a".repeat(64),
      effective: false, backupCreated: false,
    }));
    const grant = jest.fn(async (_input: { expectedPolicySha256: string; operationId: string; actor: string }) => ({
      status: "granted" as const, workspaceId: "mcp-access-stack" as const,
      capability: "dependency.install.editor-fixtures" as const, policySha256: "b".repeat(64),
      effective: true, backupCreated: true,
    }));
    const server = createMcpServer({workspaceExecutor: executor, sourceControlExecutor: executor,
      dependencyInstallPolicyAdmin: {inspect, grant}, ...(owner ? {authenticatedUserId: "edge-owner-1"} : {})});
    const client = new Client({name: "dependency-grant-test", version: "0.0.0"}, {capabilities: {}});
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(st), client.connect(ct)]);
      const name = "oracle_grant_dependency_install_permission";
      const args = {action: "grant", expectedPolicySha256: "a".repeat(64),
        operationId: "b6ed7ef2-f66a-47d2-832e-e5cd1d50ba48"};
      const read = await client.callTool({name, arguments: {action: "inspect"}});
      const result = await client.callTool({name, arguments: args});
      if (owner) {
        expect(read.structuredContent).toMatchObject({status: "not_granted", effective: false});
        expect(result.structuredContent).toMatchObject({status: "granted", effective: true});
        expect(grant).toHaveBeenCalledWith({expectedPolicySha256: args.expectedPolicySha256,
          operationId: args.operationId, actor: "edge-owner-1"});
      } else {
        expect(read.isError).toBe(true);
        expect(result.isError).toBe(true);
      }
      for (const extra of [{root: "."}, {workspaceId: "other"}, {policyPath: "/etc/policy.json"}, {actor: "forged"}]) {
        expect((await client.callTool({name, arguments: {...args, ...extra}})).isError).toBe(true);
      }
      expect(grant).toHaveBeenCalledTimes(owner ? 1 : 0);
      expect(inspect).toHaveBeenCalledTimes(owner ? 1 : 0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("keeps companion-internal tools executable but outside the published MCP catalog", async () => {
    const executor = createTestExecutor();
    const bindRepositories = jest.fn(async (bindings: Array<{
      repositoryId: string;
      workspaceId: string;
      path: string;
    }>) => bindings.map((binding) => ({
      repositoryId: binding.repositoryId,
      workspaceId: binding.workspaceId,
      path: binding.path,
      name: "fixture",
      remoteUrls: ["https://example.invalid/fixture.git"],
      managed: false,
    })));
    const materializeRepositoryFromCloud = jest.fn(async (input: {
      repositoryId: string;
      name: string;
      remoteUrls: string[];
      targetName?: string;
      workspaceId?: string;
    }) => ({
      repositoryId: input.repositoryId,
      workspaceId: input.workspaceId ?? "fixture",
      path: "C:/managed/fixture",
      name: input.name,
      remoteUrls: input.remoteUrls,
      managed: true,
    }));
    const server = createMcpServer({
      workspaceExecutor: executor,
      sourceControlExecutor: executor,
      companionRepositoryBinder: {
        bindRepositories,
        materializeRepositoryFromCloud,
      },
    });
    const client = new Client(
      { name: "companion-internal-catalog", version: "0.0.0" },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(PUBLIC_TOOL_COUNT);
      expect(listed.tools.some((tool) => tool.name === COMPANION_INTERNAL_BIND_REPOSITORIES_TOOL)).toBe(false);
      expect(listed.tools.some((tool) => tool.name === COMPANION_INTERNAL_MATERIALIZE_REPOSITORY_TOOL)).toBe(false);
      expect(listed.tools.some((tool) => tool.name === COMPANION_INTERNAL_RELOCATE_REPOSITORY_TOOL)).toBe(false);

      const repositoryId = "repo_11111111-1111-4111-8111-111111111111";
      const result = await client.callTool({
        name: COMPANION_INTERNAL_BIND_REPOSITORIES_TOOL,
        arguments: {
          bindings: [{
            repositoryId,
            name: "fixture",
            path: "C:/fixture",
            workspaceId: "fixture",
            remoteUrls: ["https://example.invalid/fixture.git"],
            managed: false,
          }],
        },
      });

      expect(bindRepositories).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toEqual({
        bound: [{
          repositoryId,
          workspaceId: "fixture",
          path: "C:/fixture",
        }],
      });

      const materialized = await client.callTool({
        name: COMPANION_INTERNAL_MATERIALIZE_REPOSITORY_TOOL,
        arguments: {
          repositoryId,
          name: "fixture",
          remoteUrls: ["https://example.invalid/fixture.git"],
          workspaceId: "fixture",
          dryRun: true,
        },
      });

      expect(materializeRepositoryFromCloud).toHaveBeenCalledTimes(1);
      expect(materialized.structuredContent).toEqual({
        materialization: {
          repositoryId,
          workspaceId: "fixture",
          path: "C:/managed/fixture",
        },
      });
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });

  it("reuses the internal materializer to make a remote-runtime clone immediately available as a workspace", async () => {
    const temporaryRoot = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "mcp-v3-remote-materialize-")),
    );
    const source = path.join(temporaryRoot, "source");
    const remotes = path.join(temporaryRoot, "remotes");
    const remote = path.join(remotes, "fixture.git");
    const gitConfigPath = path.join(temporaryRoot, "gitconfig");
    let client: Client | undefined;
    let server: ReturnType<typeof createMcpServer> | undefined;

    try {
      await mkdir(source, { recursive: true });
      await mkdir(remotes, { recursive: true });
      await execFileAsync("git", ["init", source]);
      await execFileAsync("git", ["-C", source, "config", "user.name", "MCP V3 Test"]);
      await execFileAsync("git", ["-C", source, "config", "user.email", "mcp-v3@example.invalid"]);
      await writeFile(path.join(source, "tracked.txt"), "tracked\n", "utf8");
      await execFileAsync("git", ["-C", source, "add", "tracked.txt"]);
      await execFileAsync("git", ["-C", source, "commit", "-m", "fixture"]);
      await execFileAsync("git", ["clone", "--bare", source, remote]);
      await writeFile(
        gitConfigPath,
        `[url "${pathToFileURL(remotes + path.sep).href}"]\n\tinsteadOf = https://fixture.invalid/\n`,
        "utf8",
      );

      const reloadable = new ReloadableLocalAgent();
      let repositories!: LocalRepositoryManager;
      const reload = async (): Promise<void> => {
        await reloadable.reload(await repositories.buildPolicy());
      };
      repositories = await LocalRepositoryManager.create({
        stateDirectory: path.join(temporaryRoot, "state"),
        managedRoot: path.join(temporaryRoot, "managed"),
        homeDirectory: temporaryRoot,
        gitEnvironment: {
          GIT_CONFIG_GLOBAL: gitConfigPath,
          GIT_CONFIG_NOSYSTEM: "1",
        },
        onChanged: reload,
      });
      await reload();

      server = createMcpServer({
        workspaceExecutor: reloadable.workspaceExecutor,
        sourceControlExecutor: reloadable.sourceControlExecutor,
        companionRepositoryBinder: repositories,
      });
      client = new Client(
        { name: "remote-runtime-materialization", version: "0.0.0" },
        { capabilities: {} },
      );
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);

      const before = await client.callTool({ name: "list_workspaces", arguments: {} });
      expect(before.structuredContent).toEqual({ workspaces: [] });

      const repositoryId = "repo_22222222-2222-4222-8222-222222222222";
      const materialized = await client.callTool({
        name: COMPANION_INTERNAL_MATERIALIZE_REPOSITORY_TOOL,
        arguments: {
          repositoryId,
          name: "fixture",
          remoteUrls: ["https://fixture.invalid/fixture.git"],
          workspaceId: "fixture-remote",
          dryRun: false,
        },
      });
      expect(materialized.structuredContent).toMatchObject({
        materialization: {
          repositoryId,
          workspaceId: "fixture-remote",
        },
      });

      const after = await client.callTool({ name: "list_workspaces", arguments: {} });
      expect(after.structuredContent).toMatchObject({
        workspaces: [expect.objectContaining({
          id: "fixture-remote",
          workspaceKind: "repository",
          writesEnabled: true,
          shellsEnabled: true,
        })],
      });
    } finally {
      await client?.close().catch(() => undefined);
      await server?.close().catch(() => undefined);
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
