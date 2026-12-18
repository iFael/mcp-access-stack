import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { posix as path } from "node:path";

export interface Vm2ProfileSlotBinding {
  readonly ownerScope: string;
  readonly slotId: string;
}

export interface Vm2ProfileSlotProvisioning extends Vm2ProfileSlotBinding {
  readonly stateRoot: string;
}

export type Vm2ProfileSlotInspection =
  | { status: "supervisor-required"; privateDirectory: string; userDataDirectory: string }
  | { status: "rejected"; reason: "binding-mismatch" | "unsafe-path" | "unsupported-environment" | "unsafe-directory" };

export function vm2ProfileSlotKey(binding: Vm2ProfileSlotBinding): string | null {
  if (!validId(binding.ownerScope) || !validId(binding.slotId)) return null;
  // A connection epoch is not a slot. Reassigning either principal or slot
  // must not expose the old principal's state.
  return createHash("sha256")
    .update(JSON.stringify(["mcp-vm2-profile-slot-v1", binding.ownerScope, binding.slotId]))
    .digest("hex");
}

/**
 * Read-only preflight. The caller supplies the server-provisioned binding and
 * the already verified principal/slot, never a profile path from a request.
 * This neither takes a lease nor proves the volume is durable. A trusted
 * supervisor must hold an OS lock for the slot until its Chromium processes
 * stop, and repeat preflight under that lock before launching the worker.
 */
export async function inspectVm2ProfileSlot(
  provisioned: Vm2ProfileSlotProvisioning,
  verified: Vm2ProfileSlotBinding,
): Promise<Vm2ProfileSlotInspection> {
  const { ownerScope, slotId, stateRoot } = provisioned;
  const key = vm2ProfileSlotKey({ ownerScope, slotId });
  if (!key || ownerScope !== verified.ownerScope || slotId !== verified.slotId) {
    return { status: "rejected", reason: "binding-mismatch" };
  }

  if (typeof stateRoot !== "string" || stateRoot === "/" || /[\u0000-\u001f\u007f]/u.test(stateRoot) ||
      path.resolve("/", stateRoot) !== stateRoot || stateRoot.split("/").includes("browser-scopes")) {
    return { status: "rejected", reason: "unsafe-path" };
  }

  const uid = process.geteuid?.();
  if (process.platform !== "linux" || uid === undefined || uid <= 0) {
    return { status: "rejected", reason: "unsupported-environment" };
  }

  const privateDirectory = path.join(stateRoot, key);
  const userDataDirectory = path.join(privateDirectory, "chromium");
  try {
    // Inspect parents top-down before touching children. A sticky root-owned
    // ancestor (e.g. /tmp in tests) protects the checked entries from other UIDs.
    let parent = "/";
    for (const part of ["", ...stateRoot.split("/").slice(1, -1)]) {
      parent = path.join(parent, part);
      const entry = await lstat(parent);
      if (!entry.isDirectory() || (entry.uid !== 0 && entry.uid !== uid) ||
          ((entry.mode & 0o022) !== 0 && !(entry.uid === 0 && (entry.mode & 0o1000) !== 0))) {
        return { status: "rejected", reason: "unsafe-directory" };
      }
    }
    for (const directory of [stateRoot, privateDirectory, userDataDirectory]) {
      const entry = await lstat(directory);
      if (!entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o7777) !== 0o700) {
        return { status: "rejected", reason: "unsafe-directory" };
      }
    }
    if (await realpath(userDataDirectory) !== userDataDirectory) {
      return { status: "rejected", reason: "unsafe-directory" };
    }
  } catch {
    // Don't surface storage paths in filesystem errors or repair anything here.
    return { status: "rejected", reason: "unsafe-directory" };
  }
  return { status: "supervisor-required", privateDirectory, userDataDirectory };
}

function validId(value: string): boolean {
  return typeof value === "string" && value.length <= 160 &&
    /^[A-Za-z0-9]/u.test(value) && !/[^A-Za-z0-9._:-]/u.test(value);
}
