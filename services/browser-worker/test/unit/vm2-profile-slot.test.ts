import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "@jest/globals";
import { inspectVm2ProfileSlot, vm2ProfileSlotKey } from "../../services/vm2-profile-slot.js";

const binding = { ownerScope: "user:fixture-owner", slotId: "vm2-fixture" };
const otherOwner = { ...binding, ownerScope: "user:fixture-other" };
const otherSlot = { ...binding, slotId: "vm2-other" };
const roots: string[] = [];

afterEach(async () => {
  // Only test-owned, freshly made directories are removed.
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("VM2 profile slot key and binding", () => {
  it("is stable across connections and separates owners and slots", () => {
    const first = vm2ProfileSlotKey(binding);
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
    expect(vm2ProfileSlotKey({ ...binding })).toBe(first);
    expect(vm2ProfileSlotKey(otherOwner)).not.toBe(first);
    expect(vm2ProfileSlotKey(otherSlot)).not.toBe(first);
    for (const slotId of ["", "../vm1", "/tmp", "identity\n", "a".repeat(161)]) {
      expect(vm2ProfileSlotKey({ ...binding, slotId })).toBeNull();
    }
  });

  it("rejects mismatched principals/slots before considering any filesystem path", async () => {
    const provisioned = { ...binding, stateRoot: "no-relative-access" };
    for (const identity of [otherOwner, otherSlot]) {
      await expect(inspectVm2ProfileSlot(provisioned, identity)).resolves.toEqual({
        status: "rejected", reason: "binding-mismatch",
      });
    }
  });

  it("rejects paths that are relative, noncanonical, root, or owned by the disposable pool", async () => {
    for (const stateRoot of ["relative", "/", "/var/lib/../run", "/var/lib/a//b", "/var/lib/a/", "/var/lib/browser-scopes/fake"]) {
      await expect(inspectVm2ProfileSlot({ ...binding, stateRoot }, binding)).resolves.toEqual({
        status: "rejected", reason: "unsafe-path",
      });
    }
  });
});

const testLinux = process.platform === "linux" && (process.geteuid?.() ?? 0) > 0 ? describe : describe.skip;
testLinux("VM2 provisioned POSIX profile directories", () => {
  async function fixture() {
    const ancestor = await mkdtemp(path.join(await realpath(os.tmpdir()), "mcp-vm2-profile-test-"));
    roots.push(ancestor);
    const stateRoot = path.join(ancestor, "profile-store");
    const privateDirectory = path.join(stateRoot, vm2ProfileSlotKey(binding)!);
    const userDataDirectory = path.join(privateDirectory, "chromium");
    for (const dir of [stateRoot, privateDirectory, userDataDirectory]) await mkdir(dir, { mode: 0o700 });
    return { ancestor, stateRoot, privateDirectory, userDataDirectory, provisioned: { ...binding, stateRoot } };
  }

  it("only describes an existing private layout; repeat checks do not claim a lease", async () => {
    const { provisioned, privateDirectory, userDataDirectory } = await fixture();
    const marker = path.join(userDataDirectory, "fixture-marker");
    await writeFile(marker, "synthetic");
    const input = { ...binding, stateRoot: "/var/lib/not-the-provisioned-path" };
    const expected = { status: "supervisor-required", privateDirectory, userDataDirectory };
    await expect(Promise.all([inspectVm2ProfileSlot(provisioned, binding), inspectVm2ProfileSlot(provisioned, input)]))
      .resolves.toEqual([expected, expected]);
    await expect(inspectVm2ProfileSlot(provisioned, otherOwner)).resolves.toEqual({
      status: "rejected", reason: "binding-mismatch",
    });
    await expect(readFile(marker, "utf8")).resolves.toBe("synthetic");
  });

  it("rejects unsafe permissions on the store, slot, profile, or parent; never changes their modes", async () => {
    const { ancestor, stateRoot, privateDirectory, userDataDirectory, provisioned } = await fixture();
    for (const [dir, mode] of [
      [ancestor, 0o770], [stateRoot, 0o750], [privateDirectory, 0o750], [userDataDirectory, 0o755],
    ] as const) {
      await chmod(dir, mode);
      try {
        await expect(inspectVm2ProfileSlot(provisioned, binding)).resolves.toEqual({
          status: "rejected", reason: "unsafe-directory",
        });
        expect((await stat(dir)).mode & 0o777).toBe(mode);
      } finally {
        await chmod(dir, 0o700);
      }
    }
  });

  it("rejects symlinked ancestors even when they resolve to an otherwise valid layout", async () => {
    const { ancestor, stateRoot } = await fixture();
    const alias = path.join(ancestor, "alias");
    await symlink(ancestor, alias, "dir");
    await expect(inspectVm2ProfileSlot({ ...binding, stateRoot: path.join(alias, path.basename(stateRoot)) }, binding))
      .resolves.toEqual({ status: "rejected", reason: "unsafe-directory" });
  });

  it("does not follow a linked profile or create an unprovisioned slot", async () => {
    const { ancestor, stateRoot, privateDirectory, provisioned } = await fixture();
    const linked = path.join(stateRoot, vm2ProfileSlotKey(otherSlot)!);
    await symlink(privateDirectory, linked, "dir");
    await expect(inspectVm2ProfileSlot({ ...provisioned, ...otherSlot }, otherSlot)).resolves.toEqual({
      status: "rejected", reason: "unsafe-directory",
    });
    const absent = path.join(ancestor, "missing-store");
    await expect(inspectVm2ProfileSlot({ ...binding, stateRoot: absent }, binding)).resolves.toEqual({
      status: "rejected", reason: "unsafe-directory",
    });
    await expect(stat(absent)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
