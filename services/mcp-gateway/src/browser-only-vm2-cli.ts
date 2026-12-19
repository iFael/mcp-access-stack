import { createHash, createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type WebSocket from "ws";
import {
  checkBrowserOnlyVm2InstalledSlotOff, type launchBrowserOnlyInstalledWorker,
} from "./browser/browser-only-installed-worker.js";
import type { BrowserOnlyAttachmentReceipt } from "./edge/browser-only-bootstrap.js";
import { prepareBrowserOnlyChallengeRequest, type BrowserOnlySignerBinding } from "./edge/browser-only-initial-proof-signer.js";
import { connectBrowserOnlyVm2Wss, type BrowserOnlyEarlyMessageDrain } from "./edge/browser-only-wss-transport.js";
import {
  serveBrowserOnlyInheritedPeer, type BrowserOnlyInheritedPeerContext, type BrowserOnlyPassiveTabsRead,
} from "./edge/browser-only-inherited-peer.js";

type InstalledWorker = NonNullable<Awaited<ReturnType<typeof launchBrowserOnlyInstalledWorker>>>;
type Enrollment = Readonly<{
  binding: BrowserOnlySignerBinding;
  key: CryptoKey;
  protectedIngress: Readonly<{ audience: string; token: string; lifetime: AbortSignal }>;
}>;
/** Privileged in-process deployment port: preparation only verifies/arms inert
 * IPC. It may not launch Chromium, admit a task, expose a route, or read site
 * state. Binding must be synchronous and only consumes an already qualified
 * endpoint. There is no production provider for this capability here. */
type PreparedWorker = Readonly<{
  bind(receipt: BrowserOnlyAttachmentReceipt, active: AbortSignal): InstalledWorker | null;
  dispose(): Promise<void>;
}>;
type Composition = Readonly<{
  enrollment: Enrollment;
  lifetime: AbortSignal;
  scope: BrowserOnlyInheritedPeerContext["binding"];
  // A protected live task/session admission, not a property provided by a
  // socket command or inferred from the machine key.
  isCurrentScope(scope: BrowserOnlyInheritedPeerContext["binding"]): boolean;
  // Only the local, protected B deployment may supply these capabilities.
  // A transport handshake can neither construct them nor admit a site.
  prepareWorker(scope: BrowserOnlyInheritedPeerContext["binding"], signal: AbortSignal): Promise<PreparedWorker | null>;
  site: BrowserOnlyInheritedPeerContext["site"];
  passiveTabs?: Readonly<{
    authorizeTabs: NonNullable<BrowserOnlyInheritedPeerContext["authorizeTabs"]>;
    mount(read: BrowserOnlyPassiveTabsRead): () => void;
  }>;
}>;
type Connect = (enrollment: Enrollment, signal: AbortSignal) => Promise<Readonly<{
  socket: WebSocket; drainEarly: BrowserOnlyEarlyMessageDrain; receipt: BrowserOnlyAttachmentReceipt;
}> | null>;
type Result = "off" | "blocked" | "closed";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
const INGRESS_TOKEN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048](?![\s\S])/u;

const SYSTEMD_UNIT = "mcp-vm2-browser-only.service";
const CREDENTIALS = "/run/credentials/" + SYSTEMD_UNIT;
const CANDIDATE_DIR = "/etc/mcp-vm2/identity-candidate";
const CANDIDATE_FILE = CANDIDATE_DIR + "/public.json";
const MAX_PUBLIC_CANDIDATE_BYTES = 512;
const CANDIDATE_FIELDS = ["schemaVersion", "state", "slotId", "purpose", "keyVersion", "candidateId", "publicKeySpkiDer"] as const;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const BINDING_FIELDS = [
  "ownerUserId", "registrationId", "runtimeId", "audience", "purpose", "slotRevision",
  "keyVersion", "keyFingerprint", "grantExpiresAtMs",
] as const;

function singleLine(bytes: Uint8Array): string {
  const text = utf8.decode(bytes);
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

function strictRecord(bytes: Uint8Array, fields: readonly string[], max: number): Record<string, unknown> | null {
  if (bytes.byteLength < 1 || bytes.byteLength > max) return null;
  const source = singleLine(bytes);
  const value: unknown = JSON.parse(source);
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== fields.length ||
      !fields.every(field => Object.hasOwn(value, field)) || JSON.stringify(value) !== source) return null;
  return value as Record<string, unknown>;
}

/** Reads a new, public-only candidate envelope. This is not proof of possession,
 * enrollment, an active key, or approval to bind any runtime or slot. */
export function fingerprintBrowserOnlyVm2Candidate(candidate: Uint8Array): string | null {
  try {
    const value = strictRecord(candidate, CANDIDATE_FIELDS, MAX_PUBLIC_CANDIDATE_BYTES);
    if (!value || value.schemaVersion !== 1 || value.state !== "candidate-off" ||
        value.slotId !== "auxiliary" || value.purpose !== "browser-only" || value.keyVersion !== 1 ||
        typeof value.candidateId !== "string" || !UUID_V4.test(value.candidateId) ||
        typeof value.publicKeySpkiDer !== "string" || value.publicKeySpkiDer.length !== 59) return null;
    const der = Buffer.from(value.publicKeySpkiDer, "base64url");
    if (der.length !== 44 || der.toString("base64url") !== value.publicKeySpkiDer) return null;
    const key = createPublicKey({ key: der, type: "spki", format: "der" });
    if (key.type !== "public" || key.asymmetricKeyType !== "ed25519" ||
        !key.export({ type: "spki", format: "der" }).equals(der)) return null;
    return createHash("sha256").update(der).digest("hex");
  } catch { return null; }
}

async function readVm2CandidateFingerprintOff(lifetime: AbortSignal): Promise<string | null> {
  if (process.platform !== "linux" || lifetime.aborted) return null;
  try {
    if (!await trustedDirectories(["/", "/etc", "/etc/mcp-vm2", CANDIDATE_DIR])) return null;
    if (lifetime.aborted) return null;
    const candidate = await readFixedFile(CANDIDATE_FILE, MAX_PUBLIC_CANDIDATE_BYTES,
      file => file.uid === 0 && (file.mode & 0o022) === 0);
    return lifetime.aborted ? null : fingerprintBrowserOnlyVm2Candidate(candidate);
  } catch { return null; }
}

/** Parse dedicated, already-protected credential bytes. This has no I/O,
 * allocates no task/scope and never returns the plaintext private-key buffer. */
export async function prepareBrowserOnlyVm2Identity(
  descriptor: Uint8Array, pkcs8: Buffer, ingress: Uint8Array, lifetime: AbortSignal, now = Date.now(),
): Promise<Enrollment | null> {
  try {
    if (lifetime.aborted || descriptor.byteLength > 2_048 || pkcs8.byteLength < 32 ||
        pkcs8.byteLength > 256 || ingress.byteLength < 43 || ingress.byteLength > 44) return null;
    const draft = strictRecord(descriptor, BINDING_FIELDS, 2_048);
    if (!draft) return null;
    const { ownerUserId, registrationId, runtimeId, audience, purpose, slotRevision, keyVersion, keyFingerprint, grantExpiresAtMs } = draft;
    if (typeof ownerUserId !== "string" || typeof registrationId !== "string" || typeof runtimeId !== "string" ||
        typeof audience !== "string" || purpose !== "browser-only" || typeof slotRevision !== "number" ||
        keyVersion !== 1 || typeof keyFingerprint !== "string" || typeof grantExpiresAtMs !== "number") return null;
    const binding: BrowserOnlySignerBinding = Object.freeze({
      ownerUserId, registrationId, runtimeId, audience, purpose, slotRevision, keyVersion, keyFingerprint, grantExpiresAtMs,
    });
    if (!prepareBrowserOnlyChallengeRequest(binding, "bcr_" + randomUUID(), now)) return null;
    const token = singleLine(ingress);
    if (!INGRESS_TOKEN.test(token)) return null;
    const keyObject = createPrivateKey({ key: pkcs8, type: "pkcs8", format: "der" });
    if (keyObject.asymmetricKeyType !== "ed25519") return null;
    const publicDer = createPublicKey(keyObject).export({ type: "spki", format: "der" });
    if (createHash("sha256").update(publicDer).digest("hex") !== binding.keyFingerprint) return null;
    const importBytes = Uint8Array.from(pkcs8);
    let key: CryptoKey;
    try { key = await crypto.subtle.importKey("pkcs8", importBytes, "Ed25519", false, ["sign"]); }
    finally { importBytes.fill(0); }
    if (lifetime.aborted) return null;
    return Object.freeze({ binding, key, protectedIngress: Object.freeze({ audience, token, lifetime }) });
  } catch { return null; }
}

async function trustedDirectories(directories: readonly string[], credentialsOwner?: number): Promise<boolean> {
  for (const directory of directories) {
    const entry = await lstat(directory);
    if (!entry.isDirectory() || await realpath(directory) !== directory ||
        (entry.uid !== 0 && !(directory === CREDENTIALS && entry.uid === credentialsOwner)) ||
        (entry.mode & 0o022) !== 0) return false;
  }
  return true;
}

function readServiceCredential(identifier: string, limit: number, uid: number): Promise<Buffer> {
  return readFixedFile(join(CREDENTIALS, identifier), limit, file => {
    // Only inside the previously verified systemd read-only mount: v255
    // uses 0400 on UID-owned files, or 0440 with a named ACL on root:root.
    const mode = file.mode & 0o777;
    return (mode === 0o400 && (file.uid === 0 || file.uid === uid)) ||
      (mode === 0o440 && file.uid === 0 && file.gid === 0);
  });
}

async function readFixedFile(file: string, limit: number, permitted: (file: Stats) => boolean): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || !permitted(before) ||
        before.size < 1 || before.size > limit) throw new Error("Unavailable fixed file");
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    try {
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await handle.stat();
      const named = await lstat(file);
      if (!named.isFile() || named.dev !== after.dev || named.ino !== after.ino ||
          offset !== before.size || after.dev !== before.dev || after.ino !== before.ino ||
          after.size !== before.size || after.mode !== before.mode || after.uid !== before.uid ||
          after.gid !== before.gid || after.nlink !== 1 ||
          after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error("Fixed file changed");
      return Buffer.from(bytes.subarray(0, offset));
    } finally { bytes.fill(0); }
  } finally { await handle.close(); }
}

/** The only service credential input. An environment variable alone is not
 * authority: require the dedicated systemd cgroup and read-only mount. */
async function readVm2ServiceIdentityOff(lifetime: AbortSignal): Promise<boolean> {
  const uid = process.getuid?.();
  if (process.platform !== "linux" || !uid || lifetime.aborted ||
      process.env.CREDENTIALS_DIRECTORY !== CREDENTIALS) return false;
  let identity: Buffer | undefined;
  let key: Buffer | undefined;
  let ingress: Buffer | undefined;
  try {
    const cgroup = await readFile("/proc/self/cgroup", "utf8");
    if (!cgroup.split("\n").includes("0::/system.slice/" + SYSTEMD_UNIT)) return false;
    if (!await trustedDirectories(["/run", "/run/credentials", CREDENTIALS], uid)) return false;
    const mountInfo = await readFile("/proc/self/mountinfo", "utf8");
    const mounted = mountInfo.split("\n").filter(line => line.split(" ")[4] === CREDENTIALS);
    if (mounted.length !== 1 || !mounted[0]?.split(" ")[5]?.split(",").includes("ro") || lifetime.aborted) return false;
    identity = await readServiceCredential("vm2-enrollment", 2_048, uid);
    key = await readServiceCredential("vm2-ed25519-pkcs8", 256, uid);
    ingress = await readServiceCredential("vm2-ingress-token", 44, uid);
    return (await prepareBrowserOnlyVm2Identity(identity, key, ingress, lifetime)) !== null && !lifetime.aborted;
  } catch { return false; }
  finally { identity?.fill(0); key?.fill(0); ingress?.fill(0); }
}

const connectEnrolled: Connect = async (enrollment, signal) => {
  const result = await connectBrowserOnlyVm2Wss(enrollment.binding, enrollment.key, {
    protectedIngress: enrollment.protectedIngress, signal, preserveFirstMessages: true,
  });
  if (result.kind !== "attached") return null;
  if (!result.drainEarly) { result.socket.terminate(); return null; }
  return { socket: result.socket, drainEarly: result.drainEarly, receipt: result.receipt };
};

/** Single selected B deployment lifetime. Does not reconnect, reuse the A
 * connector, or promote an IPC-ready worker to an admitted site. */
export async function runBrowserOnlyVm2Service(input?: Composition, connect: Connect = connectEnrolled): Promise<Result> {
  if (!input) return "off";
  const stop = new AbortController();
  let worker: InstalledWorker | null = null;
  let prepared: PreparedWorker | null = null;
  let socket: WebSocket | null = null;
  let retirePeer: (() => void) | null = null;
  let unmountPassiveTabs: (() => void) | undefined;
  let result: Result = "blocked";
  const retire = () => stop.abort();
  try {
    const { enrollment: provisioned, lifetime, site, passiveTabs } = input;
    const binding = Object.freeze({ ...provisioned.binding });
    const protectedIngress = Object.freeze({ ...provisioned.protectedIngress });
    const { key } = provisioned;
    const scope = Object.freeze({ ...input.scope });
    if (!(lifetime instanceof AbortSignal) || lifetime.aborted ||
        !(protectedIngress.lifetime instanceof AbortSignal) || protectedIngress.lifetime.aborted ||
        protectedIngress.audience !== binding.audience || typeof protectedIngress.token !== "string" ||
        binding.ownerUserId !== scope.ownerUserId || typeof scope.sessionId !== "string" || !UUID_V4.test(scope.sessionId) ||
        typeof scope.taskId !== "string" || !scope.taskId.startsWith("task-") || !UUID_V4.test(scope.taskId.slice(5)) ||
        !INGRESS_TOKEN.test(protectedIngress.token) || key.type !== "private" || key.extractable ||
        key.algorithm.name !== "Ed25519" || key.usages.length !== 1 || key.usages[0] !== "sign" ||
        !prepareBrowserOnlyChallengeRequest(binding, "bcr_" + randomUUID(), Date.now()) ||
        typeof input.prepareWorker !== "function" || typeof input.isCurrentScope !== "function" ||
        typeof site.authorizeOpen !== "function" || typeof site.open !== "function" ||
        typeof site.cancel !== "function" || typeof site.authorizeFrame !== "function" ||
        (passiveTabs && (typeof passiveTabs.authorizeTabs !== "function" || typeof passiveTabs.mount !== "function"))) return "blocked";
    // Static enrollment pins never replace the site's live admission or the
    // exact operation/connection checks performed by the B peer.
    const enrollmentDelay = binding.grantExpiresAtMs - Date.now();
    if (enrollmentDelay <= 0) return "blocked";
    const enrollmentEnds = AbortSignal.timeout(Math.min(enrollmentDelay, 2_147_483_647));
    const active = AbortSignal.any([lifetime, protectedIngress.lifetime, enrollmentEnds, stop.signal]);
    const scopeCurrent = () => {
      try { return !active.aborted && input.isCurrentScope(scope) === true && !active.aborted; } catch { return false; }
    };
    if (!scopeCurrent()) return "blocked";
    const preparing = input.prepareWorker(scope, active);
    const canceled = Promise.withResolvers<null>();
    const cancelPreparation = () => canceled.resolve(null);
    active.addEventListener("abort", cancelPreparation, { once: true });
    if (active.aborted) cancelPreparation();
    try {
      prepared = await Promise.race([preparing, canceled.promise]);
    } finally { active.removeEventListener("abort", cancelPreparation); }
    if (!prepared) {
      // An aborted prepare can return a reservation late. Do not reattach or
      // retry; hand it back for teardown even after this service has returned.
      if (active.aborted) void preparing.then(late => late?.dispose()).catch(() => {});
      return "blocked";
    }
    if (!scopeCurrent() || typeof prepared.bind !== "function" || typeof prepared.dispose !== "function") return "blocked";
    const enrollment = Object.freeze({ binding, key, protectedIngress });
    const connected = await connect(enrollment, active);
    socket = connected?.socket ?? null;
    if (!connected || !socket || socket.readyState !== 1 || !scopeCurrent()) return "blocked";
    socket.once("close", retire);
    socket.once("error", retire);
    const receipt = Object.freeze({ ...connected.receipt });
    const delay = receipt.leaseCeilingAtMs - Date.now();
    if (receipt.ownerUserId !== scope.ownerUserId || receipt.registrationId !== binding.registrationId ||
        receipt.runtimeId !== binding.runtimeId || receipt.audience !== binding.audience ||
        receipt.slotRevision !== binding.slotRevision || receipt.keyVersion !== binding.keyVersion ||
        receipt.keyFingerprint !== binding.keyFingerprint || typeof receipt.attemptId !== "string" ||
        !receipt.attemptId.startsWith("bca_") || !UUID_V4.test(receipt.attemptId.slice(4)) ||
        typeof receipt.browserEpoch !== "string" || !UUID_V4.test(receipt.browserEpoch) ||
        !Number.isSafeInteger(receipt.connectionGeneration) || receipt.connectionGeneration <= 0 ||
        !Number.isSafeInteger(receipt.leaseCeilingAtMs) || !(delay > 0 && delay <= 60_000) ||
        receipt.leaseCeilingAtMs > binding.grantExpiresAtMs) return "blocked";
    const attachedLifetime = AbortSignal.any([active, AbortSignal.timeout(delay)]);
    if (socket.readyState !== 1 || attachedLifetime.aborted || !scopeCurrent()) return "blocked";
    // Do not await worker startup inside the authenticated early inbox budget.
    worker = prepared.bind(receipt, attachedLifetime);
    if (!worker || !scopeCurrent() || attachedLifetime.aborted || worker.signal.aborted) return "blocked";
    const peerLifetime = AbortSignal.any([attachedLifetime, worker.signal]);
    void worker.closed.then(retire, retire);
    const current = () => !peerLifetime.aborted && scopeCurrent() && Date.now() < receipt.leaseCeilingAtMs;
    const scopedSite: BrowserOnlyInheritedPeerContext["site"] = {
      authorizeOpen(command) {
        return current() && command.ownerUserId === receipt.ownerUserId && command.registrationId === receipt.registrationId &&
          command.runtimeId === receipt.runtimeId && command.slotRevision === receipt.slotRevision &&
          command.attemptId === receipt.attemptId && command.browserEpoch === receipt.browserEpoch &&
          command.connectionGeneration === receipt.connectionGeneration && command.leaseExpiresAtMs <= receipt.leaseCeilingAtMs &&
          site.authorizeOpen(command) === true && current();
      },
      open: (command, signal) => site.open(command, signal),
      cancel: operationId => site.cancel(operationId),
      authorizeFrame: (grant, opened) => current() && site.authorizeFrame(grant, opened) === true && current(),
    };
    const peer = serveBrowserOnlyInheritedPeer(socket, {
      binding: scope, lifetime: peerLifetime, worker, site: scopedSite,
      ...(passiveTabs ? { authorizeTabs: opened => current() && passiveTabs.authorizeTabs(opened) === true && current() } : {}),
    }, connected.drainEarly);
    if (!peer) return "blocked";
    retirePeer = peer;
    if (passiveTabs) unmountPassiveTabs = passiveTabs.mount(peer.listTabs);
    await new Promise<void>(resolve => {
      peerLifetime.addEventListener("abort", () => resolve(), { once: true });
      if (peerLifetime.aborted) resolve();
    });
    result = "closed";
  } catch {
    // Never leak enrollment, credential, request or raw transport details.
    result = "blocked";
  } finally {
    retire();
    try { retirePeer?.(); } catch { result = "blocked"; }
    try { unmountPassiveTabs?.(); } catch { result = "blocked"; }
    if (socket) {
      try { socket.terminate(); } catch { result = "blocked"; }
      socket.off("close", retire);
      // Leave our sanitized error listener attached until the socket dies.
    }
    if (worker) {
      try { await worker.close(); } catch { result = "blocked"; }
    }
    if (prepared) {
      try { await prepared.dispose(); } catch { result = "blocked"; }
    }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const marker = async () => {
    const [action, ...extra] = process.argv.slice(2);
    if (action === undefined) {
      return await runBrowserOnlyVm2Service() === "off" ? "VM2_BROWSER_ONLY_OFF" : "VM2_BROWSER_ONLY_BLOCKED";
    }
    if (extra.length) return "VM2_BROWSER_ONLY_BLOCKED";
    if (action === "--check-candidate-fingerprint-off") {
      return await readVm2CandidateFingerprintOff(AbortSignal.timeout(6_000)) ?? "VM2_BROWSER_ONLY_BLOCKED";
    }
    if (action === "--check-identity-off") {
      const verified = await readVm2ServiceIdentityOff(AbortSignal.timeout(6_000));
      return verified ? "VM2_IDENTITY_VERIFIED_OFF" : "VM2_BROWSER_ONLY_BLOCKED";
    }
    if (action !== "--check-installed-slot-off") return "VM2_BROWSER_ONLY_BLOCKED";
    // This explicit administrative preflight cannot connect to Edge or start a Worker.
    const ok = await checkBrowserOnlyVm2InstalledSlotOff({
      releaseRoot: fileURLToPath(new URL("../../../", import.meta.url)),
      ownerScope: process.env.MCP_VM2_OWNER_SCOPE ?? "",
      lifetime: AbortSignal.timeout(6_000),
    });
    return ok ? "VM2_BROWSER_ONLY_VERIFIED_OFF" : "VM2_BROWSER_ONLY_BLOCKED";
  };
  void marker().catch(() => "VM2_BROWSER_ONLY_BLOCKED").then(status => {
    process.stdout.write(status + "\n");
    if (status === "VM2_BROWSER_ONLY_BLOCKED") process.exitCode = 1;
  });
}
