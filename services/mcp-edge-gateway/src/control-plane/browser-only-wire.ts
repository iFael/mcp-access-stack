import { EDGE_PROTOCOL_VERSION } from "../protocol.js";
import { isBoundedBrowserOnlyJws, MAX_BROWSER_ONLY_WIRE_PROOF_CHARS } from "./browser-only-challenge-request.js";
import { isBrowserOnlyInitialProofAttemptId, readCurrentObservedBrowserOnlyEnrollment } from "./browser-only-pending-enrollment.js";
import { readCurrentNativeBrowserProviderConsent } from "./native-browser-provider-authority.js";
import type { AccountStorage } from "./account-store.js";
import { isCurrentBrowserOnlyInitialEnrollmentPolicy, readBrowserOnlyInitialEnrollmentPolicy, readBrowserOnlyNativeEnrollmentPolicy,
  type BrowserOnlyInitialEnrollmentPolicy, type EdgeControlPlaneEnv } from "./runtime.js";

const roleHeader = "x-mcp-connector-role";
const attemptHeader = "x-mcp-browser-only-attempt";
const proofHeader = "x-mcp-browser-only-proof";
const ingressHeader = "x-mcp-browser-only-ingress";

export type BrowserOnlyWirePossession = Readonly<{ attemptId: string; proof: string }>;
type BrowserOnlyWireMode = "issue" | "attach";

export type BrowserOnlyWireIntent =
  | { kind: "unmarked" | "invalid" }
  | { kind: "issue" }
  | { kind: "attach"; possession: BrowserOnlyWirePossession };

/** Recognize reserved wire markers, never authorize a connection from them. */
export function classifyBrowserOnlyWire(request: Request, url: URL): BrowserOnlyWireIntent {
  const headers = request.headers;
  const media = (headers.get("content-type") ?? "").toLowerCase();
  const carriesProof = headers.has(attemptHeader) || headers.has(proofHeader);
  const ingress = headers.get(ingressHeader);
  const mediaHint = media.split(/[,;]/u).some(part => part.trim() === "application/jwt");
  if (!headers.has(roleHeader) && ingress === null && !carriesProof && !url.searchParams.has("role") && !mediaHint) {
    return { kind: "unmarked" };
  }
  if (url.pathname !== "/connector" || url.search !== `?protocol=${EDGE_PROTOCOL_VERSION}` ||
      url.hash || headers.get(roleHeader) !== "browser-only" ||
      (ingress !== null && !isCanonicalIngressToken(ingress)) ||
      ["authorization", "cookie", "sec-websocket-protocol", "content-encoding"].some(name => headers.has(name))) {
    return { kind: "invalid" };
  }
  if (request.method === "POST" && media === "application/jwt" && !headers.has("upgrade") && !carriesProof) {
    const declared = headers.get("content-length");
    return request.body && (declared === null ||
      (/^[1-9][0-9]{0,3}$/u.test(declared) && Number(declared) <= MAX_BROWSER_ONLY_WIRE_PROOF_CHARS))
      ? { kind: "issue" } : { kind: "invalid" };
  }
  if (request.method === "GET" && !media && headers.get("upgrade")?.toLowerCase() === "websocket") {
    const attemptId = headers.get(attemptHeader);
    const proof = headers.get(proofHeader);
    if (isBrowserOnlyInitialProofAttemptId(attemptId) && isBoundedBrowserOnlyJws(proof)) {
      return { kind: "attach", possession: { attemptId, proof } };
    }
  }
  return { kind: "invalid" };
}

/** Private in-process integration seam. A client request cannot construct
 * it. The production composition requires a protected deployment binding. */
export type BrowserOnlyProtectedWireGate = (
  request: Request, stage: "worker" | "durable-object", mode: BrowserOnlyWireMode,
  onVerifiedIngress?:()=>void,
) => boolean | Promise<boolean>;

/** Constructed only with an explicitly supplied digest of the canonical token
 * text. Missing protected configuration never constructs a deployment gate.
 * This is a request guard only; it does not authenticate a peer or its proof. */
export function createBrowserOnlyIngressGate(expectedDigest?: Uint8Array): BrowserOnlyProtectedWireGate {
  const expected = expectedDigest?.byteLength === 32 ? new Uint8Array(expectedDigest) : null;
  return async (request, _stage, mode) => {
    if (!expected || request.signal.aborted) return false;
    const token = request.headers.get(ingressHeader);
    if (token === null || !isCanonicalIngressToken(token) ||
        classifyBrowserOnlyWire(request, new URL(request.url)).kind !== mode) return false;
    try {
      const supplied = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
      let difference = 0;
      for (let i = 0; i < 32; i += 1) difference |= supplied[i]! ^ expected[i]!;
      return difference === 0 && !request.signal.aborted;
    } catch { return false; }
  };
}

type DeploymentWireEnv = EdgeControlPlaneEnv & Readonly<{
  MCP_EDGE_ENABLED?: string;
  MCP_CONNECTOR_TOKEN?: string;
  MCP_CONTRACT_PREPARE_TOKEN?: string;
}>;
type DeploymentWireEndpoint = { stage: "worker" } | { stage: "durable-object"; storage: {
  transaction<T>(work: (tx: Pick<AccountStorage, "get">) => Promise<T>): Promise<T>;
} };

function readWirePolicy(env:EdgeControlPlaneEnv):BrowserOnlyInitialEnrollmentPolicy|null{
  const raw=env.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY;
  if(raw!==undefined){
    try {
      const version=JSON.parse(raw)?.version;
      if(version===2)return readBrowserOnlyNativeEnrollmentPolicy(env);
      if(version!==1)return null;
    }catch{return null;}
  }
  return readBrowserOnlyInitialEnrollmentPolicy(env);
}
function currentWirePolicy(policy:BrowserOnlyInitialEnrollmentPolicy):boolean{
  return policy.nativeProvider?
    !!(policy.nativeProvider.stillConfigured()&&policy.deploymentIngress?.stillConfigured()):
    isCurrentBrowserOnlyInitialEnrollmentPolicy(policy);
}
function sameNativeConfig(a:BrowserOnlyInitialEnrollmentPolicy,b:BrowserOnlyInitialEnrollmentPolicy):boolean{
  const x=a.nativeProvider,y=b.nativeProvider;
  if(!x||!y)return !x&&!y;
  return x.version===y.version&&x.scope===y.scope&&x.revision===y.revision&&x.clientId===y.clientId&&
    x.redirectUri===y.redirectUri&&x.profileId===y.profileId&&x.sourceCommit===y.sourceCommit&&
    x.archiveSha256===y.archiveSha256&&x.catalogContractRevision===y.catalogContractRevision&&
    JSON.stringify(x.approvedArtifact??null)===JSON.stringify(y.approvedArtifact??null)&&x.installGrantSha256===y.installGrantSha256;
}
/** Pin this composition to the exact opt-in configuration. Worker ingress
 * precedes DO resolution; only the DO checks independently persisted consent. */
export function createDeploymentBrowserOnlyIngress(env: DeploymentWireEnv, endpoint: DeploymentWireEndpoint): Readonly<{
  gate: BrowserOnlyProtectedWireGate;
  readPolicy(): BrowserOnlyInitialEnrollmentPolicy | null;
}> | null {
  if (env.MCP_EDGE_ENABLED !== "true") return null;
  const policy = readWirePolicy(env);
  const expected = policy?.deploymentIngress;
  if (!policy || !expected || !currentWirePolicy(policy)) return null;
  const digest = new Uint8Array(32);
  for (let index = 0; index < digest.length; index++) {
    digest[index] = Number.parseInt(expected.ingressSha256.slice(index * 2, index * 2 + 2), 16);
  }
  const checkIngress = createBrowserOnlyIngressGate(digest);
  const readPolicy = () => env.MCP_EDGE_ENABLED === "true" && currentWirePolicy(policy) ? policy : null;
  const gate: BrowserOnlyProtectedWireGate = async (request, stage, mode, onVerifiedIngress) => {
    if (endpoint.stage !== stage || !readPolicy() || request.signal.aborted) return false;
    try {
      const token = request.headers.get(ingressHeader);
      if (token === null || token === env.MCP_CONNECTOR_TOKEN || token === env.MCP_OWNER_TOKEN ||
          token === env.MCP_CONTRACT_PREPARE_TOKEN || !await checkIngress(request, stage, mode) ||
          !readPolicy() || request.signal.aborted) return false;
      onVerifiedIngress?.();
      if (endpoint.stage === "durable-object") {
        const storage = endpoint.storage;
        const observed = await storage.transaction(async tx => {
          if(request.signal.aborted||!readPolicy())return null;
          const e=await readCurrentObservedBrowserOnlyEnrollment(tx,policy);
          return e&&(!policy.nativeProvider||await readCurrentNativeBrowserProviderConsent(tx,policy,e))?e:null;
        });
        if (!observed) return false;
      }
      return !!readPolicy() && !request.signal.aborted;
    } catch { return false; }
  };
  return Object.freeze({ gate, readPolicy });
}

function isCanonicalIngressToken(token: string): boolean {
  // 32 bytes have exactly 43 base64url characters. The final two unused bits
  // must be zero; the restricted final alphabet forbids alternative encodings.
  return token.length === 43 && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u.test(token);
}

export async function authorizeBrowserOnlyWire(
  gate: BrowserOnlyProtectedWireGate | undefined,
  request: Request, url: URL, env: EdgeControlPlaneEnv & { MCP_EDGE_ENABLED?: string },
  stage: "worker" | "durable-object", mode: BrowserOnlyWireMode,
  onVerifiedIngress?:()=>void,
): Promise<BrowserOnlyInitialEnrollmentPolicy | null> {
  if (!gate || env.MCP_EDGE_ENABLED !== "true" || request.signal.aborted) return null;
  try {
    const policy = readWirePolicy(env);
    if (!policy || policy.slot.origin !== url.origin || !await gate(request, stage, mode, onVerifiedIngress) || request.signal.aborted) return null;
    const current = readWirePolicy(env);
    return current && currentWirePolicy(policy) && sameNativeConfig(policy,current) &&
        current.deploymentIngress?.enrollmentOperationId === policy.deploymentIngress?.enrollmentOperationId &&
        current.deploymentIngress?.keyFingerprint === policy.deploymentIngress?.keyFingerprint &&
        current.deploymentIngress?.ingressSha256 === policy.deploymentIngress?.ingressSha256 &&
        current.expiresAt === policy.expiresAt && current.slot.origin === policy.slot.origin &&
        current.slot.revision === policy.slot.revision && current.slot.ownerUserId === policy.slot.ownerUserId &&
        current.slot.registrationId === policy.slot.registrationId && current.slot.runtimeId === policy.slot.runtimeId
      ? current : null;
  } catch { return null; }
}

/** Called only after the exact carrier and private gate pass. A dishonest or
 * missing Content-Length never bypasses the hard streaming byte limit. */
export async function readBrowserOnlyChallengeWireProof(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  let ended = false;
  try {
    const bytes = new Uint8Array(MAX_BROWSER_ONLY_WIRE_PROOF_CHARS);
    let used = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (request.signal.aborted) return null;
      if (done) { ended = true; break; }
      if (!value || used + value.byteLength > bytes.length) return null;
      bytes.set(value, used);
      used += value.byteLength;
    }
    const declared = request.headers.get("content-length");
    if (declared !== null && Number(declared) !== used) return null;
    const proof = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, used));
    return isBoundedBrowserOnlyJws(proof) ? proof : null;
  } catch { return null; }
  finally {
    if (!ended) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
