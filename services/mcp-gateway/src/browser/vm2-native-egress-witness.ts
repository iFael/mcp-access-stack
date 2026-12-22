import { createHash } from "node:crypto";
import { constants, lstatSync, readlinkSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname } from "node:path";

const WITNESS = "/run/mcp-vm2-native-egress/witness.v1.json";
const BOOT = "/proc/sys/kernel/random/boot_id";
const RELEASES = "/opt/mcp-vm2-browser-only/releases";
const CURRENT = "/opt/mcp-vm2-browser-only/current";
const CGROUP = "/sys/fs/cgroup";
const SAFE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const FRESH_MS = 120_000;
const HEX64 = /^[0-9a-f]{64}(?![\s\S])/u;
const HEX40 = /^[0-9a-f]{40}(?![\s\S])/u;
const BOOT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/u;
const keys = ["schemaVersion", "kind", "uid", "bootId", "cgroupPath", "cgroupDevice", "cgroupInode",
  "sourceCommit", "archiveSha256", "runtimeConfigSha256", "bridgePort", "proxyPort",
  "policyCommitment", "observedAtMs"] as const;
const configKeys = ["schemaVersion", "sourceCommit", "archiveSha256", "catalogContractRevision",
  "extensionPublicKey", "protectedOrigins", "qualifierUnitSha256", "nftBinarySha256", "viewerPolicyRevision"] as const;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type KernelWitness = Readonly<{
  schemaVersion: 1; kind: "kernel-nft-output-v1"; uid: number; bootId: string; cgroupPath: string;
  cgroupDevice: string; cgroupInode: string; sourceCommit: string; archiveSha256: string; runtimeConfigSha256: string;
  bridgePort: 3361; proxyPort: 3362; policyCommitment: string; observedAtMs: number;
}>;
export type ProtectedNativeVm2Config = Readonly<{
  sourceCommit: string; archiveSha256: string; catalogContractRevision: string;
  extensionPublicKey: string; protectedOrigins: readonly string[]; runtimeConfigSha256: string; viewerPolicyRevision: number;
}>;
type Fence = Readonly<{ signal: AbortSignal; isCurrent(): boolean; close(): Promise<void> }>;

function exact(raw: unknown, want: readonly string[]): raw is Record<string, unknown> {
  return !!raw && typeof raw === "object" && !Array.isArray(raw) &&
    Object.keys(raw).length === want.length && want.every(key => Object.hasOwn(raw, key));
}
const sha = (raw: string | Uint8Array) => createHash("sha256").update(raw).digest("hex");
const matches = (s: unknown, re: RegExp): s is string => typeof s === "string" && re.test(s);
const canonicalOrigin = (s: unknown): s is string => {
  if (typeof s !== "string" || s.length > 269) return false;
  try { const url = new URL(s); return url.protocol === "https:" && url.origin === s; } catch { return false; }
};

export function readProtectedNativeVm2Config(bytes: Uint8Array): ProtectedNativeVm2Config | null {
  if (bytes.byteLength <= 0 || bytes.byteLength > 4096) return null;
  try {
    const line = utf8.decode(bytes);
    if (!line.endsWith("\n")) return null;
    const raw: unknown = JSON.parse(line);
    if (!exact(raw, configKeys) || JSON.stringify(raw) + "\n" !== line || raw.schemaVersion !== 1 ||
        !matches(raw.sourceCommit, HEX40) || !matches(raw.archiveSha256, HEX64) || !matches(raw.catalogContractRevision, HEX64) ||
        !matches(raw.qualifierUnitSha256, HEX64) || !matches(raw.nftBinarySha256, HEX64) ||
        typeof raw.viewerPolicyRevision !== "number" || !Number.isSafeInteger(raw.viewerPolicyRevision) || raw.viewerPolicyRevision < 1 ||
        !matches(raw.extensionPublicKey, /^[A-Za-z0-9+/=]{44,1024}(?![\s\S])/u) ||
        !Array.isArray(raw.protectedOrigins) || raw.protectedOrigins.length > 30 ||
        !raw.protectedOrigins.every(canonicalOrigin) || new Set(raw.protectedOrigins).size !== raw.protectedOrigins.length) return null;
    return Object.freeze({ sourceCommit: raw.sourceCommit, archiveSha256: raw.archiveSha256,
      catalogContractRevision: raw.catalogContractRevision, extensionPublicKey: raw.extensionPublicKey,
      protectedOrigins: Object.freeze([...raw.protectedOrigins]), runtimeConfigSha256: sha(bytes),
      viewerPolicyRevision: raw.viewerPolicyRevision });
  } catch { return null; }
}

/** Parse the exact nonsecret receipt issued after a privileged kernel readback.
 * Structural validity alone can never authorize the launch. */
export function parseNativeVm2KernelWitness(bytes: Uint8Array): KernelWitness | null {
  if (bytes.length < 1 || bytes.length > 4096) return null;
  try {
    const line = utf8.decode(bytes);
    const value: unknown = JSON.parse(line);
    if (!exact(value, keys) || JSON.stringify(value) + "\n" !== line || value.schemaVersion !== 1 ||
        value.kind !== "kernel-nft-output-v1" || typeof value.uid !== "number" || !Number.isSafeInteger(value.uid) || value.uid < 1 ||
        value.cgroupPath !== "user.slice/user-" + value.uid + ".slice" || !matches(value.bootId, BOOT_ID) ||
        !matches(value.cgroupDevice, /^(?:0|[1-9][0-9]{0,19})(?![\s\S])/u) ||
        !matches(value.cgroupInode, /^[1-9][0-9]{0,19}(?![\s\S])/u) ||
        !matches(value.sourceCommit, HEX40) || !matches(value.archiveSha256, HEX64) ||
        !matches(value.runtimeConfigSha256, HEX64) || !matches(value.policyCommitment, HEX64) ||
        value.bridgePort !== 3361 || value.proxyPort !== 3362 ||
        typeof value.observedAtMs !== "number" || !Number.isSafeInteger(value.observedAtMs) || value.observedAtMs < 1 ||
        value.policyCommitment !== sha(JSON.stringify(["mcp-vm2-native-verified-nft-v1",
          value.cgroupPath, value.cgroupInode, value.bridgePort, value.proxyPort]))) return null;
    return Object.freeze(value) as KernelWitness;
  } catch { return null; }
}

function trustedDirectory(path: string): boolean {
  for (let at = path; ; at = dirname(at)) {
    const named = lstatSync(at, { bigint: true });
    if (!named.isDirectory() || named.uid !== 0n || (named.mode & 0o022n) !== 0n) return false;
    if (at === "/") return true;
  }
}

async function readTrusted(path: string, limit: number, proc = false) {
  if (!trustedDirectory(dirname(path))) return null;
  const fd = await open(path, SAFE_FLAGS);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.uid !== 0n || before.nlink !== 1n ||
        (before.mode & 0o7777n) !== 0o444n || (!proc && (before.size <= 0n || before.size > BigInt(limit)))) return null;
    const bytes = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const named = await lstat(path, { bigint: true });
    if (offset > limit || (!proc && BigInt(offset) !== before.size) ||
        named.dev !== before.dev || named.ino !== before.ino || named.ctimeNs !== before.ctimeNs ||
        named.mtimeNs !== before.mtimeNs || named.mode !== before.mode || named.nlink !== before.nlink ||
        named.size !== before.size || named.uid !== before.uid || !trustedDirectory(dirname(path))) return null;
    return { bytes: bytes.subarray(0, offset), named };
  } finally { await fd.close(); }
}

/** Existing root admin lane performs the real NFT kernel readback. Gateway
 * has no Netlink or SETUID capability. Keep the witness, release pointer and
 * kernel ancestor identity stable for the owned provider lifetime. */
export async function prepareVerifiedNativeVm2Egress(
  config: ProtectedNativeVm2Config,
  ports: Readonly<{ proxyPort: number; bridgePort: number }>,
  control: Readonly<{ startup: AbortSignal; lifetime: AbortSignal }>,
): Promise<Fence | null> {
  const uid = process.geteuid?.();
  if (process.platform !== "linux" || !uid || ports.bridgePort !== 3361 || ports.proxyPort !== 3362 ||
      control.startup.aborted || control.lifetime.aborted) return null;
  try {
    const file = await readTrusted(WITNESS, 4096);
    const boot = await readTrusted(BOOT, 64, true);
    if (!file || !boot || control.startup.aborted || control.lifetime.aborted) return null;
    const row = parseNativeVm2KernelWitness(file.bytes);
    const age = row ? Date.now() - row.observedAtMs : -1;
    if (!row || age < 0 || age >= FRESH_MS || row.uid !== uid || utf8.decode(boot.bytes) !== row.bootId + "\n" ||
        row.sourceCommit !== config.sourceCommit || row.archiveSha256 !== config.archiveSha256 ||
        row.runtimeConfigSha256 !== config.runtimeConfigSha256) return null;
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, control.lifetime]);
    let timer: NodeJS.Timeout | undefined;
    const stopPolling = () => {
      clearInterval(timer);
      stop.abort();
    };
    const current = () => {
      if (signal.aborted) return false;
      try {
        const state = lstatSync(WITNESS, { bigint: true });
        const link = lstatSync(CURRENT, { bigint: true });
        const releaseName = "release-" + config.sourceCommit + "-" + config.archiveSha256;
        const cgroupPath = CGROUP + "/" + row.cgroupPath;
        const group = lstatSync(cgroupPath, { bigint: true });
        if (trustedDirectory(dirname(WITNESS)) && trustedDirectory(RELEASES + "/" + releaseName) &&
            trustedDirectory(cgroupPath) && state.isFile() && state.uid === 0n && state.nlink === 1n &&
            (state.mode & 0o7777n) === 0o444n && state.dev === file.named.dev && state.ino === file.named.ino &&
            state.ctimeNs === file.named.ctimeNs && state.mtimeNs === file.named.mtimeNs && state.size === file.named.size &&
            link.isSymbolicLink() && link.uid === 0n && link.nlink === 1n &&
            readlinkSync(CURRENT) === "releases/" + releaseName &&
            String(group.dev) === row.cgroupDevice && String(group.ino) === row.cgroupInode) return true;
      } catch { /* Never treat an inaccessible witness as a positive one. */ }
      stopPolling();
      return false;
    };
    if (!current()) return null;
    timer = setInterval(current, 1_000);
    timer.unref();
    signal.addEventListener("abort", () => clearInterval(timer), { once: true });
    return Object.freeze({ signal, isCurrent: current, async close() { stopPolling(); } });
  } catch { return null; }
}
