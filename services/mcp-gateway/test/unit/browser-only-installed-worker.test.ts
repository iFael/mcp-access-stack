import { jest } from "@jest/globals";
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
