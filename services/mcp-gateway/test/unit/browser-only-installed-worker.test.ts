import { expect, it, jest } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { projectBrowserOnlyPassiveTabsBinding } from "@vs-code-gpt/shared";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { launchBrowserOnlyInstalledWorker } from "../../src/browser/browser-only-installed-worker.js";

it("an explicitly selected Snap preflight never falls back to the ordinary Worker", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-vm2-snap-off-"));
  try {
    const release = join(root, "release");
    const oldWorker = join(release, "services/browser-worker/dist/server.js");
    const legacyStarted = join(root, "legacy-started");
    await mkdir(dirname(oldWorker), { recursive: true });
    await writeFile(oldWorker,
      `require("node:fs").writeFileSync(${JSON.stringify(legacyStarted)}, "wrong worker");`);
    const complete = jest.fn();
    const lifetime = new AbortController();
    const input = {
      releaseRoot: release, workerPort: 32560, transportBearer: "x".repeat(32),
      runtimeDirectory: join(root, "runtime"), privateDirectory: join(root, "private"),
      binding: {
        ownerScope: "fixture-owner",
        sessionId: "10000000-0000-4000-8000-000000000001",
        taskId: "task-10000000-0000-4000-8000-000000000002",
      },
      lifetime: lifetime.signal, isAdmittedClaim: () => false,
      vm2SnapPreflight: { complete },
    };
    // The release deliberately lacks an admin-provisioned Snap helper.
    await expect(launchBrowserOnlyInstalledWorker(input)).resolves.toBeNull();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith("blocked_off");
    await expect(readFile(legacyStarted)).rejects.toMatchObject({ code: "ENOENT" });
    complete.mockClear();
    lifetime.abort();
    await expect(launchBrowserOnlyInstalledWorker(input)).resolves.toBeNull();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith("blocked_off");
    await expect(readFile(legacyStarted)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reads passive tabs only on the selected Worker IPC and ignores an unrelated reply", async () => {
  if (process.platform !== "linux") return; // This is the dedicated Linux Worker launcher.
  const root = await mkdtemp(join(tmpdir(), "mcp-vm2-passive-tabs-"));
  const releaseRoot = join(root, "release");
  const entry = join(releaseRoot, "services/browser-worker/dist/server.js");
  const lifetime = new AbortController();
  const now = Date.now();
  const tabRef = "fixture_tab_01";
  const binding = { ownerScope: "fixture-owner", sessionId: randomUUID(), taskId: "task-" + randomUUID() };
  const selected = projectBrowserOnlyPassiveTabsBinding({
    ownerUserId: "usr_" + randomUUID(), sessionId: binding.sessionId, taskId: binding.taskId,
    policyRevision: 1, operationId: randomUUID(), siteId: "example-test", registrationId: "brg_" + randomUUID(),
    runtimeId: "rt_" + randomUUID(), browserEpoch: randomUUID(), slotRevision: 1, connectionGeneration: 1,
    attemptId: "bca_" + randomUUID(), expiresAtMs: now + 5_000, leaseExpiresAtMs: now + 80_000,
  });
  try {
    await mkdir(dirname(entry), { recursive: true });
    await writeFile(entry, [
      'const { randomUUID } = require("node:crypto");',
      'process.on("message", m => {',
      '  if (m.type === "mcp:browser-only-worker:bind") process.send({type: "mcp:browser-only-worker:ready"});',
      '  if (m.type !== "mcp:browser-only-tabs:request") return;',
      '  const expected = '+JSON.stringify(selected)+';',
      '  if (JSON.stringify(m.binding) !== JSON.stringify(expected)) throw new Error("Wrong IPC binding");',
      '  process.send({type: "mcp:browser-only-tabs:reply", requestId: randomUUID(), tabRefs: ["wrong"]});',
      '  setImmediate(() => { if (process.connected) process.send({',
      '    type: "mcp:browser-only-tabs:reply", requestId: m.requestId, tabRefs: ["fixture_tab_01"]',
      '  }); });',
      '});',
      'process.send({type: "mcp:browser-only-worker:awaiting-binding"});',
    ].join("\n"));
    const worker = await launchBrowserOnlyInstalledWorker({
      releaseRoot, workerPort: 32561, transportBearer: "x".repeat(32),
      runtimeDirectory: join(root, "runtime"), privateDirectory: join(root, "private"),
      binding, passiveTabsOwnerUserId: selected.ownerUserId, lifetime: lifetime.signal, isAdmittedClaim: () => false,
    });
    if (!worker) throw new Error("Dedicated Worker did not initialize");
    try {
      await expect(worker.listTabs(selected, new AbortController().signal, () => false)).resolves.toBeNull();
      await expect(worker.listTabs({ ...selected, ownerUserId: "usr_" + randomUUID() },
        new AbortController().signal, () => true)).resolves.toBeNull();
      await expect(worker.listTabs({ ...selected, taskId: "task-" + randomUUID() },
        new AbortController().signal, () => true)).resolves.toBeNull();
      const good = worker.listTabs(selected, new AbortController().signal, () => true);
      const overlapping = worker.listTabs(selected, new AbortController().signal, () => true);
      await expect(overlapping).resolves.toBeNull();
      await expect(good).resolves.toEqual([tabRef]);
      const abort = new AbortController();
      const revoked = worker.listTabs(selected, abort.signal, () => true);
      abort.abort();
      await expect(revoked).resolves.toBeNull();
    } finally { await worker.close(); }
  } finally {
    lifetime.abort();
    await rm(root, { recursive: true, force: true });
  }
});
