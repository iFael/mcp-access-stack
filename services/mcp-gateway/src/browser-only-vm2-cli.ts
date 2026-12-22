import { createHash, createPrivateKey, createPublicKey, randomBytes, randomUUID } from "node:crypto";
import { constants, fstatSync, type Stats } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { matchBrowserOnlyDesktopBinding, sameBrowserOnlyMemberLease,
  type BrowserOnlyInheritedGrant, type BrowserOnlyOpenCommand } from "@vs-code-gpt/shared";
import { fileURLToPath, pathToFileURL } from "node:url";
import type WebSocket from "ws";
import {
  checkBrowserOnlyVm2InstalledSlotOff, launchBrowserOnlyInstalledWorker,
} from "./browser/browser-only-installed-worker.js";
import type { BrowserOnlyAttachmentReceipt } from "./edge/browser-only-bootstrap.js";
import { prepareVm2NativeBrowser, type ProtectedNativeBrowser } from "./browser/vm2-native-browser-bootstrap.js";
import { prepareVerifiedNativeVm2Egress, readProtectedNativeVm2Config } from "./browser/vm2-native-egress-witness.js";
import { serveNativeBrowserProviderPeer } from "./edge/native-browser-provider-peer.js";
import { createNativeBrowserProviderDispatch } from "./edge/native-browser-provider-dispatch.js";
import { createProtectedNativeBrowserControl } from "./browser/vm2-native-browser-control.js";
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
/** Privileged in-process deployment port. In the supervised branch the
 * isolated local task and renderer must already be qualified before dialing.
 * Synchronous binding never admits a site or reads site state. */
type PreparedWorker = Readonly<{
  localScope?: BrowserOnlyInheritedPeerContext["binding"];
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
type SupervisedComposition = Readonly<{
  enrollment: Enrollment;
  lifetime: AbortSignal;
  prepareOwnedWorker(ownerUserId: string, signal: AbortSignal): Promise<PreparedWorker | null>;
  verifyClosedSlot?(ownerUserId: string, signal: AbortSignal): Promise<boolean>;
  isCurrentScope(scope: BrowserOnlyInheritedPeerContext["binding"]): boolean;
  site: BrowserOnlyInheritedPeerContext["site"];
  passiveTabs?: Composition["passiveTabs"];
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
const NATIVE_BINDING_FIELDS = ["schemaVersion", ...BINDING_FIELDS] as const;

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
    // Versioned native enrollment is not a relaxation of the old sealed
    // descriptor. V1 accepts only the original fields; V2 is exact and
    // needs the independently authorized native connection path.
    const initial = strictRecord(descriptor, BINDING_FIELDS, 2_048);
    const native = !initial ? strictRecord(descriptor, NATIVE_BINDING_FIELDS, 2_048) : null;
    const draft = initial ?? (native?.schemaVersion === 2 ? native : null);
    if (!draft) return null;
    const { ownerUserId, registrationId, runtimeId, audience, purpose, slotRevision, keyVersion, keyFingerprint, grantExpiresAtMs } = draft;
    if (typeof ownerUserId !== "string" || typeof registrationId !== "string" || typeof runtimeId !== "string" ||
        typeof audience !== "string" || purpose !== "browser-only" || typeof slotRevision !== "number" ||
        keyVersion !== 1 || typeof keyFingerprint !== "string" || typeof grantExpiresAtMs !== "number") return null;
    const fields = Object.freeze({
      ownerUserId, registrationId, runtimeId, audience, purpose, slotRevision, keyVersion, keyFingerprint, grantExpiresAtMs,
    });
    const binding: BrowserOnlySignerBinding = native ? Object.freeze({ ...fields, schemaVersion: 2 as const }) : fields;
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
async function readVm2ServiceIdentity(lifetime: AbortSignal): Promise<Enrollment | null> {
  const uid = process.getuid?.();
  if (process.platform !== "linux" || !uid || lifetime.aborted ||
      process.env.CREDENTIALS_DIRECTORY !== CREDENTIALS) return null;
  let identity: Buffer | undefined;
  let key: Buffer | undefined;
  let ingress: Buffer | undefined;
  try {
    const cgroup = await readFile("/proc/self/cgroup", "utf8");
    if (!cgroup.split("\n").includes("0::/system.slice/" + SYSTEMD_UNIT)) return null;
    if (!await trustedDirectories(["/run", "/run/credentials", CREDENTIALS], uid)) return null;
    const mountInfo = await readFile("/proc/self/mountinfo", "utf8");
    const mounted = mountInfo.split("\n").filter(line => line.split(" ")[4] === CREDENTIALS);
    if (mounted.length !== 1 || !mounted[0]?.split(" ")[5]?.split(",").includes("ro") || lifetime.aborted) return null;
    identity = await readServiceCredential("vm2-enrollment", 2_048, uid);
    key = await readServiceCredential("vm2-ed25519-pkcs8", 256, uid);
    ingress = await readServiceCredential("vm2-ingress-token", 44, uid);
    const result = await prepareBrowserOnlyVm2Identity(identity, key, ingress, lifetime);
    return lifetime.aborted ? null : result;
  } catch { return null; }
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

type ProtectedNativeSetup = Omit<Parameters<typeof prepareVm2NativeBrowser>[0],
  "ownerUserId" | "boot" | "lifetime" | "authorizeOrigin" | "verifyMemberRenewal"> & Readonly<{
  sourceCommit: string;
  archiveSha256: string;
  catalogContractRevision: string;
  viewerPolicyRevision: number;
  isCurrent(): boolean;
}>;

/** The protected entrypoint must supply the local pinned native deployment
 * and real host egress authority. This composition is never borrowed by A,
 * the static-site path, the OFF probe, or any public runtime argument. */
export async function runProtectedNativeVm2Service(
  input: Readonly<{ enrollment: Enrollment; lifetime: AbortSignal; setup: ProtectedNativeSetup }>,
  connect: Connect = connectEnrolled,
): Promise<Result> {
  const { enrollment, setup } = input;
  const { binding } = enrollment;
  if (binding.schemaVersion !== 2 || input.lifetime.aborted || enrollment.protectedIngress.lifetime.aborted ||
      setup.releaseRoot !== "/opt/mcp-vm2-browser-only/releases/release-" + setup.sourceCommit + "-" + setup.archiveSha256 ||
      !/^[0-9a-f]{40}$/u.test(setup.sourceCommit) || !/^[0-9a-f]{64}$/u.test(setup.archiveSha256) ||
      !/^[0-9a-f]{64}$/u.test(setup.catalogContractRevision) ||
      !Number.isSafeInteger(setup.viewerPolicyRevision) || setup.viewerPolicyRevision < 1) return "blocked";
  const stop = new AbortController();
  const active = AbortSignal.any([input.lifetime, enrollment.protectedIngress.lifetime, stop.signal]);
  let socket: WebSocket | undefined;
  let provider: ProtectedNativeBrowser | null = null;
  let peer: ReturnType<typeof serveNativeBrowserProviderPeer> = null;
  let dispatch: ReturnType<typeof createNativeBrowserProviderDispatch> | undefined;
  let result: Result = "blocked";
  const retire = () => { provider?.revoke(); stop.abort(); };
  const localCurrent = () => {
    if (active.aborted) return false;
    try { return setup.isCurrent() === true && !active.aborted; } catch { return false; }
  };
  try {
    if (!localCurrent()) return "blocked";
    const connected = await connect(enrollment, active);
    if (!connected) return "blocked";
    socket = connected.socket;
    socket.once("close", retire);
    socket.once("error", retire);
    const receipt = connected.receipt;
    const delay = receipt.leaseCeilingAtMs - Date.now();
    if (!localCurrent() || socket.readyState !== 1 || !(delay > 0 && delay <= 60_000) ||
        receipt.ownerUserId !== binding.ownerUserId || receipt.registrationId !== binding.registrationId ||
        receipt.runtimeId !== binding.runtimeId || receipt.audience !== binding.audience ||
        receipt.slotRevision !== binding.slotRevision || receipt.keyVersion !== binding.keyVersion ||
        receipt.keyFingerprint !== binding.keyFingerprint) return "blocked";
    const browserControl = createProtectedNativeBrowserControl({receipt, viewerPolicyRevision:setup.viewerPolicyRevision,
      provider:()=>provider, current:()=>localCurrent()&&peer?.isCurrent()===true, lifetime:active});
    peer = serveNativeBrowserProviderPeer(socket, {
      receipt, expected: Object.freeze({
        ...receipt,
        ownerUserId: binding.ownerUserId, registrationId: binding.registrationId, runtimeId: binding.runtimeId,
        audience: binding.audience, slotRevision: binding.slotRevision, keyVersion: binding.keyVersion,
        keyFingerprint: binding.keyFingerprint, sourceCommit: setup.sourceCommit, archiveSha256: setup.archiveSha256,
        catalogContractRevision: setup.catalogContractRevision,
      }),
      lifetime: active, requiredScope: "workspaces:read", isCurrent: localCurrent,
      isNativeReady: () => provider?.isCurrent() === true,
      onAuthenticatedLease: (value, signal) => provider?.acceptLease(value, signal) ?? Promise.resolve(false),
      revoke: retire,
      openViewer:browserControl.openViewer,
      memberCommand:browserControl.command,
      async dispatch(body, principal, signal, trustedContext) {
        const mcpSessionId=trustedContext?.mcpSessionId;
        if (!dispatch || !provider?.currentLease() || !peer?.isCurrent() || signal.aborted || !mcpSessionId) {
          throw new Error("native_browser_session_forbidden");
        }
        const reply=await dispatch(body,principal,signal,trustedContext);
        if(signal.aborted||!provider?.currentLease()||!peer?.isCurrent()) throw new Error("native_browser_session_forbidden");
        const observed=reply.status===200?browserControl.observe(body,reply.body,mcpSessionId):null;
        return observed?{...reply,observed}:reply;
      },
    }, connected.drainEarly);
    if (!peer || !peer.isCurrent()) return "blocked";
    const native = peer;
    provider = await prepareVm2NativeBrowser({
      ...setup, ownerUserId: binding.ownerUserId, lifetime: active,
      verifyMemberRenewal:browserControl.verifyMemberRenewal,
      protectedOrigins: [...new Set([new URL(binding.audience).origin, ...setup.protectedOrigins])],
      boot: Object.freeze({ signal: active, expiresAtMs: receipt.leaseCeilingAtMs, isCurrent: () => native.isCurrent() }),
      async authorizeOrigin(request) {
        // The native bridge calls this only for the exact origin in the
        // outstanding owner-authenticated open/navigate request, never for
        // redirects, browser traffic, or a WebSocket keepalive.
        const physical = provider?.currentLease();
        if (!physical || request.signal.aborted || request.context.signal?.aborted ||
            request.context.ownerScope !== "user:" + binding.ownerUserId || !native.isCurrent() ||
            !localCurrent()) return null;
        const expiresAtMs = physical.leaseExpiresAtMs;
        if (Date.now() >= expiresAtMs) return null;
        // Pin this member's deadline once. Later transport ACKs cannot
        // extend it. Retirement of an individual member remains local to
        // its exact native tab and proxy release callback.
        return Object.freeze({ expiresAtMs, signal: active,
          isCurrent: () => localCurrent() && native.isCurrent() && Date.now() < expiresAtMs });
      },
    });
    if (!provider || !provider.isCurrent() || !native.isCurrent()) return "blocked";
    provider.ended.addEventListener("abort", retire, { once: true });
    dispatch = createNativeBrowserProviderDispatch({
      browser: provider.bridge, ownerUserId: binding.ownerUserId, requiredScope: "workspaces:read", lifetime: active,
      isCurrent: () => localCurrent() && !!provider?.currentLease() && native.isCurrent(),
    });
    if (!dispatch || !native.publishReady()) return "blocked";
    await new Promise<void>(resolve => {
      active.addEventListener("abort", () => resolve(), { once: true });
      if (active.aborted) resolve();
    });
    result = "closed";
  } catch { result = "blocked"; }
  finally {
    retire();
    try { peer?.retire(); } catch { result = "blocked"; }
    try { socket?.terminate(); } catch { result = "blocked"; }
    if (provider && await provider.close().catch(() => false) !== true) result = "blocked";
  }
  return result;
}

/** Single selected B deployment lifetime. Does not reconnect, reuse the A
 * connector, or promote an IPC-ready worker to an admitted site. */
export async function runBrowserOnlyVm2Service(input?: Composition | SupervisedComposition, connect: Connect = connectEnrolled): Promise<Result> {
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
    const installed = "prepareOwnedWorker" in input;
    let scope = "scope" in input ? Object.freeze({ ...input.scope }) : null;
    const validScope = (candidate: typeof scope) => candidate !== null &&
      binding.ownerUserId === candidate.ownerUserId && typeof candidate.sessionId === "string" && UUID_V4.test(candidate.sessionId) &&
      typeof candidate.taskId === "string" && candidate.taskId.startsWith("task-") && UUID_V4.test(candidate.taskId.slice(5));
    if (binding.schemaVersion === 2 || !(lifetime instanceof AbortSignal) || lifetime.aborted ||
        !(protectedIngress.lifetime instanceof AbortSignal) || protectedIngress.lifetime.aborted ||
        protectedIngress.audience !== binding.audience || typeof protectedIngress.token !== "string" ||
        (!installed && !validScope(scope)) ||
        !INGRESS_TOKEN.test(protectedIngress.token) || key.type !== "private" || key.extractable ||
        key.algorithm.name !== "Ed25519" || key.usages.length !== 1 || key.usages[0] !== "sign" ||
        !prepareBrowserOnlyChallengeRequest(binding, "bcr_" + randomUUID(), Date.now()) ||
        (installed ? typeof input.prepareOwnedWorker !== "function" : typeof input.prepareWorker !== "function") ||
        typeof input.isCurrentScope !== "function" ||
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
      try { return !!scope && !active.aborted && input.isCurrentScope(scope) === true && !active.aborted; } catch { return false; }
    };
    if (!installed && !scopeCurrent()) return "blocked";
    const preparing = installed ? input.prepareOwnedWorker(binding.ownerUserId, active) : input.prepareWorker(scope!, active);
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
    if (installed && prepared.localScope) scope = Object.freeze({ ...prepared.localScope });
    if (!scope || !validScope(scope) || !scopeCurrent() ||
        typeof prepared.bind !== "function" || typeof prepared.dispose !== "function") return "blocked";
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
    const local = worker;
    const peerLifetime = attachedLifetime;
    let closeOnly = false;
    const ended = () => { if (!closeOnly) retire(); };
    local.signal.addEventListener("abort", ended, { once: true });
    void local.closed.then(ended, retire);
    if (local.signal.aborted) ended();
    const current = () => !closeOnly && !peerLifetime.aborted && !local.signal.aborted &&
      scopeCurrent() && Date.now() < receipt.leaseCeilingAtMs;
    const memberV2 = installed && local.siteLifecycleVersion === 2 && !!local.retireMember &&
      !!input.verifyClosedSlot && !!site.fenceMember;
    if (installed && local.siteLifecycleVersion === 2 && !memberV2) return "blocked";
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
      ...(memberV2 ? { fenceMember: command => current() && site.fenceMember!(command) } : {}),
      authorizeFrame: (grant, opened) => current() && site.authorizeFrame(grant, opened) === true && current(),
      ...(installed && site.authorizeDesktop ? {
        authorizeDesktop: (request, opened) => current() && request.binding.ownerUserId === receipt.ownerUserId &&
          request.binding.registrationId === receipt.registrationId && request.binding.runtimeId === receipt.runtimeId &&
          request.binding.slotRevision === receipt.slotRevision && request.binding.attemptId === receipt.attemptId &&
          request.binding.browserEpoch === receipt.browserEpoch && request.binding.connectionGeneration === receipt.connectionGeneration &&
          request.binding.leaseExpiresAtMs <= receipt.leaseCeilingAtMs &&
          site.authorizeDesktop?.(request, opened) === true && current(),
      } : {}),
    };
    const peer = serveBrowserOnlyInheritedPeer(socket, {
      binding: scope, lifetime: peerLifetime, worker, site: scopedSite,
      ...(memberV2 ? {
        closeV2: {
          beginLast() {
            if (!current()) return false;
            closeOnly = true;
            return true;
          },
          page: (command, signal) => local.retireMember!(command, signal),
          async reaped(signal) {
            if (signal.aborted) return false;
            await local.close();
            return !signal.aborted;
          },
          off: signal => input.verifyClosedSlot!(receipt.ownerUserId, signal),
          failed: retire,
        },
      } : {}),
      ...(installed && !memberV2 && input.verifyClosedSlot && local.retirePage ? {
        close: {
          begin() {
            if (!current()) return false;
            closeOnly = true;
            return true;
          },
          page: (command, signal) => local.retirePage!(command, signal),
          async reaped(signal) {
            if (signal.aborted) return false;
            await local.close();
            return !signal.aborted;
          },
          off: signal => input.verifyClosedSlot!(receipt.ownerUserId, signal),
          failed: retire,
        },
      } : {}),
      ...(passiveTabs ? { authorizeTabs: opened => current() && passiveTabs.authorizeTabs(opened) === true && current() } : {}),
    }, connected.drainEarly);
    if (!peer) return "blocked";
    retirePeer = peer;
    if (installed) {
      if (!current() || socket.readyState !== 1) return "blocked";
      const { attemptId, browserEpoch, connectionGeneration, slotRevision } = receipt;
      socket.send(JSON.stringify({ type: "scope-ready", ownerUserId: scope.ownerUserId, sessionId: scope.sessionId,
        taskId: scope.taskId, attemptId, browserEpoch, connectionGeneration, slotRevision,
        ...(memberV2 ? { siteLifecycleVersion: 2 } : {}) }), error => { if (error) retire(); });
    }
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

const MAINTENANCE = "/opt/mcp-vm2-browser-only/maintenance.lock";
const MAINTENANCE_FD = 3;
const SITE_POLICY = "/etc/mcp-vm2/browser-site-policies.json";
const RUNTIME_BASE = "/run/mcp-vm2-browser-only";

/** Check the OFD inherited from the protected, outside-current launcher.
 * A path or env value without the kernel's shared flock is insufficient. */
async function currentMaintenance(): Promise<boolean> {
  try {
    const group = process.getegid?.();
    if (!group || !await trustedDirectories(["/", "/opt", "/opt/mcp-vm2-browser-only"])) return false;
    const file = await lstat(MAINTENANCE);
    const held = fstatSync(MAINTENANCE_FD);
    if (!file.isFile() || file.uid !== 0 || file.gid !== group || file.nlink !== 1 || (file.mode & 0o7777) !== 0o440 ||
        file.ino !== held.ino || file.dev !== held.dev ||
        await realpath("/proc/self/fd/" + MAINTENANCE_FD) !== MAINTENANCE) return false;
    const kernel = await readFile("/proc/self/fdinfo/" + MAINTENANCE_FD, "ascii");
    return kernel.split("\n").some(line => /^lock:\s+[0-9]+:\s+FLOCK\s+ADVISORY\s+READ\s/u.test(line) &&
      line.trim().split(/\s+/u).at(-3)?.endsWith(":" + held.ino) === true);
  } catch { return false; }
}

function protectedInstalledComposition(
  enrollment: Enrollment, lifetime: AbortSignal, releaseRoot: string,
): SupervisedComposition {
  const active = new AbortController();
  const ended = AbortSignal.any([active.signal, lifetime]);
  let selected: InstalledWorker | undefined;
  const requested = new Map<string, BrowserOnlyOpenCommand>();
  const opened = new Map<string, Readonly<{ command: BrowserOnlyOpenCommand; tabId: string; revision: number }>>();
  let pinned: BrowserOnlyOpenCommand | undefined;
  const current = () => !!selected && !selected.signal.aborted && !ended.aborted;
  const frame = (grant: BrowserOnlyInheritedGrant) => {
    const operation = [...opened.values()].find(member =>
      member.tabId === grant.tabId && member.revision === grant.selectionRevision);
    return current() && !!operation && grant.ownerUserId === operation.command.ownerUserId &&
      grant.runtimeId === operation.command.runtimeId && grant.registrationId === operation.command.registrationId &&
      grant.slotRevision === operation.command.slotRevision && grant.attemptId === operation.command.attemptId &&
      grant.browserEpoch === operation.command.browserEpoch && grant.connectionGeneration === operation.command.connectionGeneration &&
      grant.taskId === operation.command.taskId && grant.leaseExpiresAtMs === operation.command.leaseExpiresAtMs &&
      grant.tabId === operation.tabId && grant.selectionRevision === operation.revision && Date.now() < grant.expiresAtMs;
  };
  const site: SupervisedComposition["site"] = {
    authorizeOpen(command) {
      // A bare socket does not give a site to the Worker. This checks the live
      // installed local scope; the authenticated Edge lane separately checks
      // owner's approved operation and the Worker checks its own policy.
      const scope = selected?.localScope;
      return current() && !!scope && command.ownerUserId === scope.ownerScope && command.taskId === scope.taskId &&
        command.sessionId === scope.sessionId && !!command.originSha256 &&
        Date.now() < command.leaseExpiresAtMs &&
        (requested.get(command.operationId) === command ||
          (!requested.has(command.operationId) && requested.size < (selected?.siteLifecycleVersion === 2 ? 2 : 1) &&
            (!pinned || (selected?.siteLifecycleVersion === 2 && requested.size > 0 &&
              sameBrowserOnlyMemberLease(pinned, command)))));
    },
    async open(command, signal) {
      if (requested.has(command.operationId) || !site.authorizeOpen(command) || !selected?.openSite) return null;
      pinned ??= command;
      requested.set(command.operationId, command);
      const ack = await selected.openSite(command, signal);
      if (!ack || !site.authorizeOpen(command) || signal.aborted || requested.get(command.operationId) !== command) return null;
      opened.set(command.operationId, Object.freeze({ command, tabId: ack.tabId, revision: ack.selectionRevision }));
      return ack;
    },
    cancel(operationId) {
      if (!requested.has(operationId)) return;
      selected?.cancelSite?.(operationId);
      opened.clear();
      active.abort();
    },
    fenceMember(command) {
      if (!current() || selected?.siteLifecycleVersion !== 2) return false;
      const target = opened.get(command.binding.operationId);
      if (!target?.command.originSha256 || requested.get(command.binding.operationId) !== target.command) return false;
      const { expiresAtMs: _openDeadline, originSha256, ...binding } = target.command;
      if (!matchBrowserOnlyDesktopBinding(command.binding, {
        ...binding, originSha256, tabId: target.tabId, selectionRevision: target.revision,
      })) return false;
      opened.delete(command.binding.operationId);
      requested.delete(command.binding.operationId);
      return true;
    },
    authorizeFrame(grant) { return frame(grant); },
    ...(process.env.MCP_VM2_DESKTOP_INPUT_ENABLED === "true" ? {
      authorizeDesktop(request, peer) {
        // This opt-in is read only in the protected installed composition,
        // never from a request; versioned desktop PoP is separately fenced at Edge.
        const operation = opened.get(request.binding.operationId);
        return process.env.MCP_VM2_DESKTOP_INPUT_ENABLED === "true" && current() && !!operation &&
          peer.command === operation.command && request.binding.operationId === operation.command.operationId &&
          request.binding.tabId === operation.tabId && request.binding.selectionRevision === operation.revision &&
          Date.now() < request.expiresAtMs && !!selected?.desktopInput;
      },
    } : {}),
  };
  return Object.freeze({
    enrollment, lifetime: ended, site,
    passiveTabs: {
      authorizeTabs({ command, ack }) {
        const member = opened.get(command.operationId);
        return current() && member?.command === command && member.tabId === ack.tabId && member.revision === ack.selectionRevision;
      },
      // The same attached peer handles the read-only wire; no HTTP route.
      mount() { return () => {}; },
    },
    isCurrentScope(scope: BrowserOnlyInheritedPeerContext["binding"]) {
      const local = selected?.localScope;
      return current() && !!local && local.ownerScope === scope.ownerUserId && local.sessionId === scope.sessionId &&
        local.taskId === scope.taskId;
    },
    async verifyClosedSlot(ownerUserId: string, signal: AbortSignal) {
      return !signal.aborted && ownerUserId === enrollment.binding.ownerUserId && await currentMaintenance() &&
        await checkBrowserOnlyVm2InstalledSlotOff({ releaseRoot, ownerScope: ownerUserId, lifetime: signal }) &&
        await currentMaintenance() && !signal.aborted;
    },
    async prepareOwnedWorker(ownerUserId: string, signal: AbortSignal) {
      if (selected || signal.aborted || ownerUserId !== enrollment.binding.ownerUserId || !await currentMaintenance()) return null;
      const worker = await launchBrowserOnlyInstalledWorker({
        releaseRoot, workerPort: 3351, transportBearer: randomBytes(32).toString("base64url"),
        runtimeDirectory: join(RUNTIME_BASE, "runtime"), privateDirectory: join(RUNTIME_BASE, "private"),
        supervised: { ownerUserId, sitePoliciesPath: SITE_POLICY }, passiveTabsOwnerUserId: ownerUserId,
        lifetime: signal, isAdmittedClaim: frame,
      });
      if (!worker || !worker.localScope || worker.signal.aborted || signal.aborted || !await currentMaintenance()) {
        await worker?.close();
        return null;
      }
      const { ownerScope, sessionId, taskId } = worker.localScope;
      if (ownerScope !== ownerUserId || !worker.openSite || !worker.cancelSite) { await worker.close(); return null; }
      selected = worker;
      return Object.freeze({
        localScope: Object.freeze({ ownerUserId: ownerScope, sessionId, taskId }),
        bind(receipt: BrowserOnlyAttachmentReceipt, live: AbortSignal) {
          return current() && !live.aborted && receipt.ownerUserId === ownerUserId ? worker : null;
        },
        async dispose() { await worker.close(); },
      });
    },
  });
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
      const verified = await readVm2ServiceIdentity(AbortSignal.timeout(6_000));
      return verified ? "VM2_IDENTITY_VERIFIED_OFF" : "VM2_BROWSER_ONLY_BLOCKED";
    }
    if (action === "--run-protected-installed") {
      const controller = new AbortController();
      const retire = () => controller.abort();
      process.once("SIGTERM", retire);
      process.once("SIGINT", retire);
      try {
        if (!await currentMaintenance()) return "VM2_BROWSER_ONLY_BLOCKED";
        const enrollment = await readVm2ServiceIdentity(controller.signal);
        if (!enrollment || !await currentMaintenance()) return "VM2_BROWSER_ONLY_BLOCKED";
        const root = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
        let status: Result;
        if (enrollment.binding.schemaVersion === 2) {
          const uid = process.getuid?.();
          if (!uid) return "VM2_BROWSER_ONLY_BLOCKED";
          const descriptor = await readServiceCredential("vm2-native-runtime", 4096, uid);
          const config = readProtectedNativeVm2Config(descriptor);
          if (!config || !await currentMaintenance()) return "VM2_BROWSER_ONLY_BLOCKED";
          status = await runProtectedNativeVm2Service({
            enrollment, lifetime: controller.signal, setup: {
              ...config, releaseRoot: root,
              prepareEgressFence: (ports, controls) => prepareVerifiedNativeVm2Egress(config, ports, controls),
              isCurrent: () => !controller.signal.aborted,
            },
          });
        } else {
          status = await runBrowserOnlyVm2Service(protectedInstalledComposition(enrollment, controller.signal, root));
        }
        return status === "closed" ? "VM2_BROWSER_ONLY_CLOSED" : "VM2_BROWSER_ONLY_BLOCKED";
      } finally {
        process.off("SIGTERM", retire);
        process.off("SIGINT", retire);
      }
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
