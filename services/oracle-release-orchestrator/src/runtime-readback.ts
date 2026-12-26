import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SqliteReleaseLedger } from "./storage/sqlite-release-ledger.js";

const RELEASES = "/opt/mcp-access-stack/update-control/releases/";
const ENTRY = "services/oracle-release-orchestrator/dist/server.js";

export interface RuntimeIdentity {
  readonly sourceCommit: string;
  readonly manifestSha256: string;
  readonly invocationId: string;
}

function reject(): never {
  throw new Error("Reader identity unavailable");
}

function fingerprint(file: string, limit: number): string {
  const s = lstatSync(file, { bigint: true });
  if (!s.isFile() || s.uid !== 0n || s.gid !== 0n || s.nlink !== 1n ||
      (s.mode & 0o7777n) !== 0o644n || s.size < 1n || s.size > limit) reject();
  return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(":");
}

function inspect(file: string, limit: number) {
  const stamp = fingerprint(file, limit);
  const bytes = readFileSync(file);
  if (bytes.length > limit || stamp !== fingerprint(file, limit)) reject();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { stamp, sha256, bytes };
}

// The supervisor independently pins the manifest digest and verifies the entire
// release. Here bind that digest to the real module Node loaded, never to current.
function snapshot(entry: string, source: string) {
  for (let dir = dirname(entry); ; dir = dirname(dir)) {
    const s = lstatSync(dir, { bigint: true });
    if (!s.isDirectory() || s.uid !== 0n || s.gid !== 0n || (s.mode & 0o7022n) !== 0n) reject();
    if (dir === "/") break;
  }
  const manifest = inspect(RELEASES + source + "/manifest.json", 1024 * 1024);
  const server = inspect(entry, 16 * 1024 * 1024);
  const data = JSON.parse(manifest.bytes.toString("utf8"));
  if (data?.schemaVersion !== 1 || data.product !== "mcp-v3-update-control-oracle-runtime" ||
      data.minimumNodeMajor !== 26 || data.sourceCommit !== source || !Array.isArray(data.files)) reject();
  const rows = data.files.filter((row: { path?: unknown }) => row?.path === ENTRY);
  if (rows.length !== 1 || rows[0].sizeBytes !== server.bytes.length || rows[0].sha256 !== server.sha256) reject();
  return { stamp: manifest.stamp + "/" + server.stamp, manifestSha256: manifest.sha256 };
}

export function captureRuntimeReadback(
  entry: string,
  invocationId: string | undefined,
  ledger: SqliteReleaseLedger,
): (() => RuntimeIdentity) | undefined {
  const sourceCommit = entry.slice(RELEASES.length, RELEASES.length + 40);
  if (process.platform !== "linux" || !invocationId || !/^[0-9a-f]{32}$/u.test(invocationId) ||
      invocationId === "0".repeat(32) || !/^[0-9a-f]{40}$/u.test(sourceCommit) ||
      entry !== RELEASES + sourceCommit + "/" + ENTRY) return undefined;
  try {
    const initial = snapshot(entry, sourceCommit);
    return () => {
      ledger.assertReaderSettled();
      const now = snapshot(entry, sourceCommit);
      if (now.stamp !== initial.stamp || now.manifestSha256 !== initial.manifestSha256) reject();
      return { sourceCommit, manifestSha256: initial.manifestSha256, invocationId };
    };
  } catch {
    // A missing startup proof cannot be supplied later, or disable ordinary reads.
    return undefined;
  }
}
