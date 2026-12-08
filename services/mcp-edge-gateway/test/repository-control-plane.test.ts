import { describe, expect, it, jest } from "@jest/globals";
import {
  EdgeAccountStore,
  type AccountStorage,
} from "../src/control-plane/account-store.js";
import { EdgeRepositoryControlPlane } from "../src/control-plane/repository-control-plane.js";

class MemoryStorage implements AccountStorage {
  readonly data = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> { return this.data.get(key) as T | undefined; }
  async put<T>(key: string, value: T): Promise<void> { this.data.set(key, structuredClone(value)); }
  async delete(key: string): Promise<boolean> { return this.data.delete(key); }
}

describe("Repository identity and ACL control plane", () => {
  it("adopts the authenticated owner’s canonical primary checkout exactly once", async () => {
    const store = new EdgeAccountStore(new MemoryStorage());
    const user = await store.createSingleUserIdentity("Fixture");
    const repository = await store.createRepository(user.id, "mcp-access-stack", [
      "https://github.com/iFael/mcp-access-stack.git",
    ]);
    const runtime = "rt_508a65ec-10e1-4fe3-b038-0990e88b031c";
    const checkout = "/srv/mcp-access-stack";
    const first = await store.adoptPrimaryMaterialization(user.id, runtime, repository.id, checkout);
    expect(first).toMatchObject({ userId: user.id, repositoryId: repository.id, runtimeId: runtime,
      workspaceId: "mcp-access-stack", path: checkout, platform: "linux" });
    expect(await store.adoptPrimaryMaterialization(user.id, runtime, repository.id, checkout)).toEqual(first);
    await expect(store.adoptPrimaryMaterialization(user.id, runtime, repository.id, "/srv/duplicate")).rejects.toThrow();
    await expect(store.adoptPrimaryMaterialization(
      "usr_03213eaa-17e2-4d5c-83ee-fc441f784514", runtime, repository.id, checkout,
    )).rejects.toThrow();
    expect(await store.listMaterializations(user.id, repository.id)).toEqual([first]);
  });

  it("rejects an ambiguous registered GitHub origin for primary adoption", async () => {
    const store = new EdgeAccountStore(new MemoryStorage());
    const user = await store.createSingleUserIdentity("Fixture");
    const repository = await store.createRepository(user.id, "mcp-access-stack", [
      "https://github.com/iFael/mcp-access-stack.git", "https://github.com/other/mcp-access-stack",
    ]);
    await expect(store.adoptPrimaryMaterialization(
      user.id, "rt_508a65ec-10e1-4fe3-b038-0990e88b031c", repository.id, "/srv/mcp-access-stack",
    )).rejects.toThrow();
    expect(await store.listMaterializations(user.id, repository.id)).toEqual([]);
  });

  it("stores exactly one identity without a personal password", async () => {
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const rafael = await accounts.createSingleUserIdentity("Rafael");

    expect(await accounts.getUser(rafael.id)).toEqual(rafael);
    expect(JSON.stringify([...storage.data.values()])).not.toContain("passwordSalt");
    expect(JSON.stringify([...storage.data.values()])).not.toContain("passwordVerifier");
    await expect(accounts.createSingleUserIdentity("Felipe")).rejects.toThrow(
      "Single-user identity already exists.",
    );
  });

  it("keeps private repositories isolated by individual user identity", async () => {
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const rafael = await accounts.createSingleUserIdentity("Rafael");
    const felipe = { id: "usr_22222222-2222-4222-8222-222222222222" };
    const repo = await accounts.createRepository(rafael.id, "privado");

    expect(await accounts.getRepositoryForUser(rafael.id, repo.id)).not.toBeNull();
    expect(await accounts.getRepositoryForUser(felipe.id, repo.id)).toBeNull();

    const control = new EdgeRepositoryControlPlane(accounts, {
      isDeviceOnline: () => false,
      isRemoteRuntimeOnline: () => true,
    });
    const response = await control.handle(toolCall(1, "get_repository", { repositoryId: repo.id }), {
      subject: `user:${felipe.id}`,
      scopes: ["workspaces:read"],
      ownerScope: "owner",
      userId: felipe.id,
    });
    expect(response).not.toBeNull();
    expect(await response!.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        isError: true,
        content: [{ text: expect.stringContaining("REPOSITORY_NOT_FOUND") }],
      },
    });
  });

  it("tracks device lifecycle without exposing another user's device", async () => {
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const rafael = await accounts.createSingleUserIdentity("Rafael");
    const felipe = { id: "usr_22222222-2222-4222-8222-222222222222" };
    const device = await accounts.registerDevice(rafael.id, {
      displayName: "PC Trabalho",
      platform: "windows",
    });

    expect((await accounts.listDevices(rafael.id)).map((value) => value.id)).toEqual([device.id]);
    expect(await accounts.listDevices(felipe.id)).toEqual([]);
    expect(await accounts.revokeDevice(felipe.id, device.id)).toBeNull();
    expect((await accounts.revokeDevice(rafael.id, device.id))?.revokedAt).toBeDefined();
  });


  it("enrolls an authorized computer once and reuses its cloud identity", async () => {
    const accounts = new EdgeAccountStore(new MemoryStorage());
    const owner = await accounts.createSingleUserIdentity("Owner");
    const initial = await accounts.registerDevice(owner.id, {
      displayName: "New Windows computer", platform: "windows",
    });
    expect(initial.id).toMatch(/^dev_[0-9a-f-]{36}$/u);
    expect((await accounts.listDevices(owner.id))).toHaveLength(1);
    const reconnect = await accounts.registerDevice(owner.id, {
      deviceId: initial.id, displayName: "New Windows computer", platform: "windows",
    });
    expect(reconnect.id).toBe(initial.id);
    expect((await accounts.listDevices(owner.id))).toHaveLength(1);
    await accounts.revokeDevice(owner.id, initial.id);
    await expect(accounts.registerDevice(owner.id, {
      deviceId: initial.id, displayName: "New Windows computer", platform: "windows",
    })).rejects.toThrow("Device is not authorized.");
  });

  it("reports only announced repository workspaces online while the computer stays online", async () => {
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const user = await accounts.createSingleUserIdentity("Owner");
    const device = await accounts.registerDevice(user.id, {
      displayName: "Local computer", platform: "windows",
    });
    const validRepo = await accounts.createRepository(user.id, "valid");
    const missingRepo = await accounts.createRepository(user.id, "missing");
    await accounts.upsertMaterialization(user.id, device.id, {
      repositoryId: validRepo.id, workspaceId: "valid", path: "C:/Users/user/valid", platform: "windows",
    });
    await accounts.upsertMaterialization(user.id, device.id, {
      repositoryId: missingRepo.id, workspaceId: "missing", path: "C:/Users/user/missing", platform: "windows",
    });
    const control = new EdgeRepositoryControlPlane(accounts, {
      isDeviceOnline: () => true,
      isDeviceWorkspaceOnline: (_userId, _deviceId, workspaceId) => workspaceId === "valid",
      isRemoteRuntimeOnline: () => false,
    });
    expect((await control.readRepositoryDetails(user.id, validRepo.id))?.materializations[0]?.status).toBe("online");
    expect((await control.readRepositoryDetails(user.id, missingRepo.id))?.materializations[0]?.status).toBe("offline");
    await expect(accounts.registerDevice(user.id, {
      deviceId: device.id, displayName: "Local computer", platform: "windows",
    })).resolves.toMatchObject({ id: device.id });
    await accounts.revokeDevice(user.id, device.id);
    await expect(accounts.registerDevice(user.id, {
      deviceId: device.id, displayName: "Local computer", platform: "windows",
    })).rejects.toThrow("Device is not authorized.");
    await expect(accounts.registerDevice(user.id, {
      deviceId: "dev_88888888-8888-4888-8888-888888888888",
      displayName: "Unknown device", platform: "windows",
    })).rejects.toThrow("Device is not authorized.");
  });

  it("revokes only the caller device and disconnects its active presence", async () => {
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const rafael = await accounts.createSingleUserIdentity("Rafael");
    const felipe = { id: "usr_22222222-2222-4222-8222-222222222222" };
    const device = await accounts.registerDevice(rafael.id, {
      displayName: "PC Trabalho",
      platform: "windows",
    });
    const online = new Set([device.id]);
    const disconnectDevice = jest.fn((deviceId: string) => {
      online.delete(deviceId);
    });
    const control = new EdgeRepositoryControlPlane(accounts, {
      isDeviceOnline: (deviceId) => online.has(deviceId),
      isRemoteRuntimeOnline: () => true,
      disconnectDevice,
    });

    const rafaelPrincipal = {
      subject: `user:${rafael.id}`,
      scopes: ["workspaces:read"],
      ownerScope: "owner" as const,
      userId: rafael.id,
    };
    const felipePrincipal = {
      subject: `user:${felipe.id}`,
      scopes: ["workspaces:read"],
      ownerScope: "owner" as const,
      userId: felipe.id,
    };

    const before = await control.handle(
      toolCall(10, "list_devices", {}),
      rafaelPrincipal,
    );
    expect(await before!.json()).toMatchObject({
      result: {
        structuredContent: {
          devices: [expect.objectContaining({ id: device.id, status: "online" })],
        },
      },
    });

    const denied = await control.handle(
      toolCall(11, "revoke_device", { deviceId: device.id }),
      felipePrincipal,
    );
    expect(await denied!.json()).toMatchObject({
      result: {
        isError: true,
        content: [{ text: expect.stringContaining("DEVICE_NOT_FOUND") }],
      },
    });
    expect(disconnectDevice).not.toHaveBeenCalled();

    const revoked = await control.handle(
      toolCall(12, "revoke_device", { deviceId: device.id }),
      rafaelPrincipal,
    );
    expect(await revoked!.json()).toMatchObject({
      result: {
        structuredContent: {
          device: expect.objectContaining({ id: device.id, status: "revoked" }),
        },
      },
    });
    expect(disconnectDevice).toHaveBeenCalledTimes(1);
    expect(disconnectDevice).toHaveBeenCalledWith(device.id);
    expect(online.has(device.id)).toBe(false);

    const after = await control.handle(
      toolCall(13, "list_devices", {}),
      rafaelPrincipal,
    );
    expect(await after!.json()).toMatchObject({
      result: {
        structuredContent: {
          devices: [expect.objectContaining({ id: device.id, status: "revoked" })],
        },
      },
    });
  });

  it("treats the remote runtime as sufficient onboarding and reports remote materializations without a device", async () => {
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const user = await accounts.createSingleUserIdentity("Rafael");
    const repository = await accounts.createRepository(
      user.id,
      "cpx-open-finance",
      ["git@github.com:Compex-Tecnologia/cpx-open-finance.git"],
    );
    const runtimeId = "rt_11111111-1111-4111-8111-111111111111";
    await accounts.upsertRuntimeMaterialization(user.id, runtimeId, {
      repositoryId: repository.id,
      workspaceId: "cpx-open-finance",
      path: "/var/lib/mcp-access-stack/edge-connector/repositories/cpx-open-finance",
      platform: "linux",
    });
    const control = new EdgeRepositoryControlPlane(accounts, {
      isDeviceOnline: () => false,
      isRemoteRuntimeOnline: () => true,
    });
    const principal = {
      subject: `user:${user.id}`,
      scopes: ["workspaces:read"],
      ownerScope: "owner" as const,
      userId: user.id,
    };

    const onboarding = await control.handle(toolCall(20, "get_onboarding_state", {}), principal);
    expect(await onboarding!.json()).toMatchObject({
      result: { structuredContent: { status: "ready", devices: [] } },
    });

    const details = await control.handle(
      toolCall(21, "get_repository", { repositoryId: repository.id }),
      principal,
    );
    expect(await details!.json()).toMatchObject({
      result: {
        structuredContent: {
          materializations: [expect.objectContaining({
            runtime: "remote",
            runtimeId,
            workspaceId: "cpx-open-finance",
            platform: "linux",
            status: "online",
          })],
        },
      },
    });
  });

  it("rejects an explicit materialization id from another repository or execution surface", async () => {
    const storage = new MemoryStorage();
    const store = new EdgeAccountStore(storage);
    const owner = await store.createSingleUserIdentity("Owner");
    const device = await store.registerDevice(owner.id, { displayName: "PC", platform: "windows" });
    const secondDevice = await store.registerDevice(owner.id, { displayName: "PC 2", platform: "windows" });
    const one = await store.createRepository(owner.id, "one");
    const two = await store.createRepository(owner.id, "two");
    const local = await store.upsertMaterialization(owner.id, device.id, {
      repositoryId: one.id, workspaceId: "one", path: "C:/Repos/one", platform: "windows",
    });
    const runtime = "rt_11111111-1111-4111-8111-111111111111";
    const remote = await store.upsertRuntimeMaterialization(owner.id, runtime, {
      repositoryId: one.id, workspaceId: "one-remote", path: "/srv/one", platform: "linux",
    });
    const before = structuredClone([...storage.data.entries()]);
    await expect(store.upsertMaterialization(owner.id, device.id, {
      id: local.id, repositoryId: two.id, workspaceId: "two", path: "C:/Repos/two", platform: "windows",
    })).rejects.toThrow();
    await expect(store.upsertMaterialization(owner.id, secondDevice.id, {
      id: local.id, repositoryId: one.id, workspaceId: "one", path: local.path, platform: "windows",
    })).rejects.toThrow();
    await expect(store.upsertMaterialization(owner.id, device.id, {
      id: remote.id, repositoryId: one.id, workspaceId: "one", path: local.path, platform: "windows",
    })).rejects.toThrow();
    await expect(store.upsertRuntimeMaterialization(owner.id, runtime, {
      id: local.id, repositoryId: one.id, workspaceId: "one-remote", path: remote.path, platform: "linux",
    })).rejects.toThrow();
    await expect(store.upsertRuntimeMaterialization(owner.id, runtime, {
      id: remote.id, repositoryId: two.id, workspaceId: "two-remote", path: "/srv/two", platform: "linux",
    })).rejects.toThrow();
    expect([...storage.data.entries()]).toEqual(before);
  });

  it("matches Windows device paths independent of case and separators", async () => {
    const store = new EdgeAccountStore(new MemoryStorage());
    const owner = await store.createSingleUserIdentity("Owner");
    const device = await store.registerDevice(owner.id, { displayName: "PC", platform: "windows" });
    const repo = await store.createRepository(owner.id, "nested");
    const original = await store.upsertMaterialization(owner.id, device.id, {
      repositoryId: repo.id, workspaceId: "nested", path: "C:/Repos/Project/Nested", platform: "windows",
    });
    expect((await store.findMaterializationByDevicePath(owner.id, device.id, "c:\\repos\\project\\nested\\"))
      ?.materialization.id).toBe(original.id);
  });

  it("migrates a materialization workspace id without leaving a duplicate and can restore it", async () => {
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const user = await accounts.createSingleUserIdentity("Owner");
    const device = await accounts.registerDevice(user.id, {
      displayName: "COMPEXNOTE-10",
      platform: "windows",
    });
    const repository = await accounts.createRepository(
      user.id,
      "mcp-access-stack",
      ["https://example.invalid/mcp-access-stack.git"],
    );

    const previous = await accounts.upsertMaterialization(user.id, device.id, {
      repositoryId: repository.id,
      workspaceId: "mcp-access-stack",
      path: "C:/Users/rafael/Desktop/Project/mcp-access-stack",
      platform: "windows",
    });
    const migrated = await accounts.upsertMaterialization(user.id, device.id, {
      id: previous.id,
      repositoryId: repository.id,
      workspaceId: "mcp-access-stack-local-deadbeef",
      path: previous.path,
      platform: "windows",
    });
    expect(migrated.id).toBe(previous.id);
    expect(await accounts.listMaterializations(user.id, repository.id)).toEqual([
      expect.objectContaining({
        id: previous.id,
        workspaceId: "mcp-access-stack-local-deadbeef",
        path: previous.path,
      }),
    ]);

    const restored = await accounts.upsertMaterialization(user.id, device.id, {
      id: previous.id,
      repositoryId: previous.repositoryId,
      workspaceId: previous.workspaceId,
      path: previous.path,
      platform: previous.platform,
    });
    expect(restored.id).toBe(previous.id);
    expect(await accounts.listMaterializations(user.id, repository.id)).toEqual([
      expect.objectContaining({
        id: previous.id,
        workspaceId: "mcp-access-stack",
      }),
    ]);
  });

  it("repairs legacy Windows/Linux workspace id collisions without replacing either materialization", async () => {
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const user = await accounts.createSingleUserIdentity("Owner");
    const device = await accounts.registerDevice(user.id, { displayName: "Windows", platform: "windows" });
    const repository = await accounts.createRepository(user.id, "ciclo");
    const remoteRuntime = "rt_11111111-1111-4111-8111-111111111111";
    const local = await accounts.upsertMaterialization(user.id, device.id, {
      repositoryId: repository.id, workspaceId: "ciclo", path: "C:/Project/ciclo", platform: "windows",
    });
    const remote = await accounts.upsertRuntimeMaterialization(user.id, remoteRuntime, {
      repositoryId: repository.id, workspaceId: "ciclo", path: "/var/lib/repositories/ciclo", platform: "linux",
    });
    expect(await accounts.listMaterializations(user.id, repository.id)).toHaveLength(2);

    const corrected = await accounts.upsertRuntimeMaterialization(user.id, remoteRuntime, {
      id: remote.id, repositoryId: repository.id, workspaceId: "ciclo-remote-deadbeef",
      path: remote.path, platform: "linux",
    });
    expect(corrected.id).toBe(remote.id);
    expect(await accounts.listMaterializations(user.id, repository.id)).toEqual([
      expect.objectContaining({ id: local.id, deviceId: device.id, workspaceId: "ciclo", path: local.path }),
      expect.objectContaining({ id: remote.id, runtimeId: remoteRuntime, workspaceId: "ciclo-remote-deadbeef", path: remote.path }),
    ]);
  });

  it("preserves companion materialization and repository IDs after renaming a Windows directory", async () => {
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const owner = await accounts.createSingleUserIdentity("Owner");
    const device = await accounts.registerDevice(owner.id, { displayName: "PC", platform: "windows" });
    const repository = await accounts.createRepository(owner.id, "ciclo");
    const original = await accounts.upsertMaterialization(owner.id, device.id, {
      repositoryId: repository.id, workspaceId: "ciclo",
      path: "C:/Project/ciclo", platform: "windows",
    });
    const remote = await accounts.upsertRuntimeMaterialization(
      owner.id, "rt_11111111-1111-4111-8111-111111111111", {
        repositoryId: repository.id, workspaceId: "ciclo-remote-dc724897",
        path: "/var/lib/repositories/ciclo", platform: "linux",
      },
    );

    const renamed = await accounts.upsertMaterialization(owner.id, device.id, {
      id: original.id,
      repositoryId: repository.id,
      workspaceId: "recontei-app",
      path: "C:/Project/Recontei App",
      platform: "windows",
    });
    expect(renamed.id).toBe(original.id);
    const all = await accounts.listMaterializations(owner.id, repository.id);
    expect(all).toHaveLength(2);
    expect(all).toEqual([
      expect.objectContaining({
        id: original.id, repositoryId: repository.id,
        workspaceId: "recontei-app", path: "C:/Project/Recontei App",
      }),
      expect.objectContaining({
        id: remote.id, workspaceId: "ciclo-remote-dc724897",
        path: "/var/lib/repositories/ciclo",
      }),
    ]);
    // Re-announcement uses the already reserved workspace and reuses its ID.
    const replay = await accounts.upsertMaterialization(owner.id, device.id, {
      repositoryId: repository.id, workspaceId: "recontei-app",
      path: "C:/Project/Recontei App", platform: "windows",
    });
    expect(replay.id).toBe(original.id);
    expect(await accounts.listMaterializations(owner.id, repository.id)).toHaveLength(2);
  });

  it("keeps one materialization per device/workspace and supports exact rollback removal", async () => {
    const storage = new MemoryStorage();
    const accounts = new EdgeAccountStore(storage);
    const rafael = await accounts.createSingleUserIdentity("Rafael");
    const felipe = { id: "usr_22222222-2222-4222-8222-222222222222" };
    const device = await accounts.registerDevice(rafael.id, {
      displayName: "PC Trabalho",
      platform: "windows",
    });
    const repository = await accounts.createRepository(
      rafael.id,
      "repo-local",
      ["https://example.invalid/repo-local.git"],
    );

    const first = await accounts.upsertMaterialization(rafael.id, device.id, {
      repositoryId: repository.id,
      workspaceId: "repo-local",
      path: "C:/Repos/repo-local",
      platform: "windows",
    });
    const updated = await accounts.upsertMaterialization(rafael.id, device.id, {
      repositoryId: repository.id,
      workspaceId: "repo-local",
      path: "C:/Repos/Repo-Local",
      platform: "windows",
    });

    expect(updated.id).toBe(first.id);
    expect(await accounts.listMaterializations(rafael.id, repository.id)).toEqual([
      expect.objectContaining({
        id: first.id,
        workspaceId: "repo-local",
        path: "C:/Repos/Repo-Local",
      }),
    ]);
    await expect(
      accounts.deleteMaterialization(felipe.id, repository.id, first.id),
    ).resolves.toBe(false);
    await expect(
      accounts.deleteMaterialization(rafael.id, repository.id, first.id),
    ).resolves.toBe(true);
    expect(await accounts.listMaterializations(rafael.id, repository.id)).toEqual([]);
    await expect(
      accounts.deleteOwnedRepositoryIfUnmaterialized(rafael.id, repository.id),
    ).resolves.toBe(true);
    expect(await accounts.getRepositoryForUser(rafael.id, repository.id)).toBeNull();
  });

  it("migrates the synthetic Owner to the historical Rafael identity without changing resource ids", async () => {
    const storage = new MemoryStorage();
    const ownerId = "usr_54135447-1418-4a47-a300-3720970e4731";
    const rafaelId = "usr_bd5ee3a9-b231-4062-beb5-b441467cea5b";
    storage.data.set("account:user-ids:v1", [ownerId]);
    storage.data.set(`account:user:${ownerId}`, {
      version: 1,
      id: ownerId,
      displayName: "Owner",
      normalizedName: "owner",
      passwordSalt: "legacy-salt",
      passwordVerifier: "legacy-verifier",
      createdAt: "2026-09-28T00:00:00.000Z",
    });
    storage.data.set("account:user-name:owner", ownerId);

    const accounts = new EdgeAccountStore(storage);
    const device = await accounts.registerDevice(ownerId, {
      displayName: "COMPEXNOTE-10",
      platform: "windows",
    });
    const localRepository = await accounts.createRepository(ownerId, "mcp-access-stack");
    const remoteRepository = await accounts.createRepository(ownerId, "cpx-open-finance");
    const localMaterialization = await accounts.upsertMaterialization(ownerId, device.id, {
      repositoryId: localRepository.id,
      workspaceId: "mcp-access-stack-local-e3b4a051",
      path: "C:/Users/rafael.damasio/Desktop/Project/mcp-access-stack",
      platform: "windows",
    });
    const remoteMaterialization = await accounts.upsertRuntimeMaterialization(
      ownerId,
      "rt_11111111-1111-4111-8111-111111111111",
      {
        repositoryId: remoteRepository.id,
        workspaceId: "cpx-open-finance-remote-27344d5c",
        path: "/var/lib/mcp-access-stack/edge-connector/repositories/cpx-open-finance",
        platform: "linux",
      },
    );

    const input = {
      fromUserId: ownerId,
      toUser: {
        id: rafaelId,
        displayName: "Rafael",
        createdAt: "2026-09-26T20:05:35.707Z",
      },
    };
    const migrated = await accounts.migrateSingleUserIdentity(input);
    expect(migrated).toMatchObject({
      user: { id: rafaelId, displayName: "Rafael", version: 2 },
      repositoryCount: 2,
      deviceCount: 1,
      materializationCount: 2,
      alreadyMigrated: false,
    });
    expect(await accounts.getUser(ownerId)).toBeNull();
    expect(await accounts.listUsers()).toEqual([
      expect.objectContaining({ id: rafaelId, displayName: "Rafael" }),
    ]);
    expect((await accounts.listRepositories(rafaelId)).map(({ repository }) => repository.id).sort()).toEqual(
      [localRepository.id, remoteRepository.id].sort(),
    );
    expect((await accounts.listDevices(rafaelId)).map((value) => value.id)).toEqual([device.id]);
    expect((await accounts.listMaterializations(rafaelId, localRepository.id)).map((value) => value.id))
      .toEqual([localMaterialization.id]);
    expect((await accounts.listMaterializations(rafaelId, remoteRepository.id)).map((value) => value.id))
      .toEqual([remoteMaterialization.id]);

    const replay = await accounts.migrateSingleUserIdentity(input);
    expect(replay).toMatchObject({
      user: { id: rafaelId, displayName: "Rafael" },
      repositoryCount: 2,
      deviceCount: 1,
      materializationCount: 2,
      alreadyMigrated: true,
    });

    const control = new EdgeRepositoryControlPlane(accounts, {
      isDeviceOnline: () => true,
      isRemoteRuntimeOnline: () => true,
    });
    const currentUser = await control.handle(toolCall(99, "get_current_user", {}), {
      subject: `user:${rafaelId}`,
      scopes: ["workspaces:read"],
      ownerScope: "owner",
      userId: rafaelId,
    });
    expect(await currentUser!.json()).toMatchObject({
      result: { structuredContent: { id: rafaelId, displayName: "Rafael" } },
    });
  });
});

function toolCall(id: number, name: string, args: Record<string, unknown>) {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } };
}
