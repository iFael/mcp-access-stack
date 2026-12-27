import { isPinnedBrowserOnlyOAuthClient } from "@mcp-access-stack/mcp-owner-auth";
import type { EdgeAuthenticator } from "./auth.js";
import {
  createMcpControlPlane,
  type EdgeExecutionTransport,
  type EdgeLocalMcpToolHandler,
  type EdgeMcpCatalog,
  type EdgeMcpControlPlane,
  type EdgeMcpControlPlaneOptions,
  type EdgeToolCallFinisher,
} from "./mcp-control-plane.js";
import {
  createMcpSessionRouter,
  type EdgeOAuthRouteHandler,
  type McpSessionRouter,
} from "./mcp-session-router.js";
import {
  EdgeOwnerOAuth,
  type OwnerOAuthAuthorityMutation,
  type OwnerOAuthStorage,
} from "./owner-oauth.js";
import {
  EDGE_MCP_CATALOG_METADATA,
  EDGE_MCP_SERVER_IDENTITY,
  EDGE_MCP_SERVER_INSTRUCTIONS,
  EDGE_MCP_TOOL_MANIFEST,
} from "../generated/mcp-tool-manifest.js";

export interface EdgeControlPlaneEnv {
  MCP_PUBLIC_BASE_URL?: string;
  MCP_EDGE_ENABLED?: string;
  MCP_VM2_NATIVE_RECOVERY_ENABLED?: string;
  MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY?:string;
  MCP_BROWSER_ONLY_AUX_SLOT?: string;
  MCP_BROWSER_ONLY_SLOT_APPROVAL_ENABLED?: string;
  MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT?: string;
  /** Optional Cloudflare deployment secret binding. No owner/site authority is created here. */
  MCP_BROWSER_ONLY_PROTECTED_INGRESS?: string;
  MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY?: string;
  MCP_BROWSER_ONLY_SITE_OPEN_ENABLED?: string;
  MCP_BROWSER_ONLY_MCP_READ_ENABLED?: string;
  MCP_BROWSER_ONLY_DESKTOP_CONTROL_ENABLED?: string;
  MCP_OWNER_TOKEN?: string;
  MCP_OWNER_OAUTH_SCOPES?: string;
  MCP_OWNER_ACCESS_TOKEN_TTL_SECONDS?: string;
  MCP_OWNER_REFRESH_TOKEN_TTL_SECONDS?: string;
  MCP_OWNER_RESOURCE_NAME?: string;
}

const AUXILIARY_SLOT_POLICY = Symbol("auxiliary-slot-policy");
export const AUXILIARY_SLOT_AUTHORITY_KEY = "account:browser-only-slot-authority:v1:auxiliary";

type BrowserOnlySlotIdentity = {
  ownerUserId: string;
  registrationId: string;
  runtimeId: string;
};
type BrowserOnlySlotBinding = BrowserOnlySlotIdentity & { audience: string };

export type BrowserOnlyEnrollmentSlotPolicy = Readonly<BrowserOnlySlotBinding & {
  [AUXILIARY_SLOT_POLICY]: true;
  slotId: "auxiliary";
  purpose: "browser-only";
  revision: number;
  origin: string;
}>;

type BrowserOnlySlotAuthority = Readonly<BrowserOnlySlotBinding & {
  version: 1;
  state: "approved" | "revoked";
  slotId: "auxiliary";
  purpose: "browser-only";
  revision: number;
}>;

function exactSlotFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

function slotRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function readSlotIdentity({ ownerUserId, registrationId, runtimeId }: Record<string, unknown>): BrowserOnlySlotIdentity | null {
  const ownerId = /^usr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
  const grantId = /^brg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
  const browserRuntimeId = /^rt_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
  if (typeof ownerUserId !== "string" || ownerUserId.length !== 40 || !ownerId.test(ownerUserId) ||
      typeof registrationId !== "string" || registrationId.length !== 40 || !grantId.test(registrationId) ||
      typeof runtimeId !== "string" || runtimeId.length !== 39 || !browserRuntimeId.test(runtimeId)) return null;
  return { ownerUserId, registrationId, runtimeId };
}

function sameSlotBinding(a: BrowserOnlySlotBinding, b: BrowserOnlySlotBinding): boolean {
  return a.ownerUserId === b.ownerUserId && a.registrationId === b.registrationId &&
    a.runtimeId === b.runtimeId && a.audience === b.audience;
}

export function readBrowserOnlySlotAuthorityRecord(value: unknown): BrowserOnlySlotAuthority | null {
  if (!exactSlotFields(value, ["version", "state", "slotId", "purpose", "revision", "ownerUserId",
    "registrationId", "runtimeId", "audience"])) return null;
  const { version, state, slotId, purpose, revision, audience } = value;
  if (version !== 1 || (state !== "approved" && state !== "revoked") || slotId !== "auxiliary" ||
      purpose !== "browser-only" || !slotRevision(revision) ||
      (state === "approved" && revision === Number.MAX_SAFE_INTEGER) ||
      typeof audience !== "string" || audience.length > 512) return null;
  const url = new URL(audience);
  if (url.protocol !== "https:" || audience !== url.origin + "/connector") return null;
  const identity = readSlotIdentity(value);
  return identity === null ? null : Object.freeze({ version, state, slotId, purpose, revision, ...identity, audience });
}

/** Takes only deployment-owned configuration. An unset/malformed policy is off. */
export function readBrowserOnlyEnrollmentSlotPolicy(env: EdgeControlPlaneEnv): BrowserOnlyEnrollmentSlotPolicy | null {
  const raw = env.MCP_BROWSER_ONLY_AUX_SLOT;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024 || !env.MCP_PUBLIC_BASE_URL) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!exactSlotFields(value, ["version", "revision", "ownerUserId", "registrationId", "runtimeId"]) ||
        value.version !== 1 || !slotRevision(value.revision)) return null;
    const identity = readSlotIdentity(value);
    if (!identity) return null;
    const origin = parsePublicBaseUrl(env.MCP_PUBLIC_BASE_URL).origin;
    return Object.freeze({
      [AUXILIARY_SLOT_POLICY]: true as const,
      slotId: "auxiliary", purpose: "browser-only", revision: value.revision, ...identity,
      origin, audience: new URL("/connector", origin).href,
    });
  } catch {
    return null;
  }
}

const BROWSER_ONLY_INITIAL_ENROLLMENT_POLICY = Symbol("browser-only-initial-enrollment-policy");

type BrowserOnlyDeploymentIngress = Readonly<{
  enrollmentOperationId: string;
  keyVersion: 1;
  keyFingerprint: string;
  ingressSha256: string;
  stillConfigured(): boolean;
}>;

export type BrowserOnlyInitialEnrollmentPolicy = Readonly<{
  [BROWSER_ONLY_INITIAL_ENROLLMENT_POLICY]: true;
  slot: BrowserOnlyEnrollmentSlotPolicy;
  expiresAt: string;
  deploymentIngress?: BrowserOnlyDeploymentIngress;
  nativeProvider?: BrowserOnlyNativeProviderPolicy;
  nativeRecoveryEnabled?:()=>boolean;
  recoveryPlacementApproval?:string;
  recoveryPlacementStillConfigured?:()=>boolean;
}>;

const ENROLLMENT_OPERATION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?![\s\S])/u;
const HEX_DIGEST = /^[a-f0-9]{64}(?![\s\S])/u;

function readBrowserOnlyDeploymentIngress(env: EdgeControlPlaneEnv, raw: string, slot: BrowserOnlyEnrollmentSlotPolicy,
  expiresAt: string): BrowserOnlyDeploymentIngress | null {
  if (typeof raw !== "string" || raw.length > 1_024) return null;
  const value: unknown = JSON.parse(raw);
  // Accept one canonical JSON object from the designated deployment secret.
  // Duplicate or unexpected keys (including raw credentials) are not a policy.
  if (!exactSlotFields(value, ["version", "enabled", "slotId", "purpose", "slotRevision", "ownerUserId",
    "registrationId", "runtimeId", "audience", "enrollmentOperationId", "keyVersion", "keyFingerprint",
    "ingressSha256", "expiresAt"]) || JSON.stringify(value) !== raw ||
      value.version !== 1 || value.enabled !== true || value.slotId !== slot.slotId || value.purpose !== slot.purpose ||
      value.slotRevision !== slot.revision || value.ownerUserId !== slot.ownerUserId ||
      value.registrationId !== slot.registrationId || value.runtimeId !== slot.runtimeId || value.audience !== slot.audience ||
      value.expiresAt !== expiresAt || value.keyVersion !== 1 || typeof value.enrollmentOperationId !== "string" ||
      !ENROLLMENT_OPERATION_ID.test(value.enrollmentOperationId) || typeof value.keyFingerprint !== "string" ||
      !HEX_DIGEST.test(value.keyFingerprint) || typeof value.ingressSha256 !== "string" ||
      !HEX_DIGEST.test(value.ingressSha256) || value.keyFingerprint === value.ingressSha256) return null;
  const slotInput = env.MCP_BROWSER_ONLY_AUX_SLOT;
  const originInput = env.MCP_PUBLIC_BASE_URL;
  return Object.freeze({ enrollmentOperationId: value.enrollmentOperationId, keyVersion: 1,
    keyFingerprint: value.keyFingerprint, ingressSha256: value.ingressSha256,
    stillConfigured: () => env.MCP_EDGE_ENABLED === "true" && env.MCP_BROWSER_ONLY_PROTECTED_INGRESS === raw &&
      env.MCP_BROWSER_ONLY_AUX_SLOT === slotInput && env.MCP_PUBLIC_BASE_URL === originInput &&
      env.MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT === expiresAt });
}

/** The absolute enrollment deadline is explicit deployment-owned policy, never a request field. */
export function readBrowserOnlyInitialEnrollmentPolicy(env: EdgeControlPlaneEnv): BrowserOnlyInitialEnrollmentPolicy | null {
  const slot = readBrowserOnlyEnrollmentSlotPolicy(env);
  const expiresAt = env.MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT;
  if (!slot || typeof expiresAt !== "string" || expiresAt.length !== 24) return null;
  const expiry = Date.parse(expiresAt);
  if (!Number.isSafeInteger(expiry) || expiry <= Date.now() || new Date(expiry).toISOString() !== expiresAt) return null;
  try {
    const raw = env.MCP_BROWSER_ONLY_PROTECTED_INGRESS;
    const base = { [BROWSER_ONLY_INITIAL_ENROLLMENT_POLICY]: true as const, slot, expiresAt };
    // Older isolated fixtures and administrative readers have no wire gate.
    if (raw === undefined) return Object.freeze(base);
    const deploymentIngress = readBrowserOnlyDeploymentIngress(env, raw, slot, expiresAt);
    return deploymentIngress?.stillConfigured() ? Object.freeze({ ...base, deploymentIngress }) : null;
  } catch { return null; }
}

/** Stable consent identity and independently pinned current installed release.
 * The configured raw policy is rechecked on every authority read; no token or URL
 * target is persisted in the owner's consent. */
export type NativeApprovedArtifact = Readonly<{
  repositoryId:string;sourceCommit:string;archiveLength:number;archiveSha256:string;manifestSha256:string;bundleSha256:string;
  runId:string;runAttempt:1;artifactId:string;
}>;
export type BrowserOnlyNativeProviderPolicy = Readonly<{
  version:2; scope:"personal-public-https-v1"; revision:number;
  clientId:string; redirectUri:string; profileId:string;
  sourceCommit:string; archiveSha256:string; catalogContractRevision:string;
  approvedArtifact?: NativeApprovedArtifact;
  /** Exact already-published official one-shot installer grant digest. */
  installGrantSha256?: string;
  stillConfigured():boolean;
}>;

export function readNativeApprovedArtifact(raw:unknown,sourceCommit:string,archiveSha256:string):NativeApprovedArtifact|null {
  if(!exactSlotFields(raw,["repositoryId","sourceCommit","archiveLength","archiveSha256","manifestSha256","bundleSha256","runId","runAttempt","artifactId"])||
    raw.sourceCommit!==sourceCommit||raw.archiveSha256!==archiveSha256||raw.repositoryId!=="1379020190"||raw.runAttempt!==1||
    typeof raw.archiveLength!=="number"||!Number.isSafeInteger(raw.archiveLength)||raw.archiveLength<1||raw.archiveLength>128*1024*1024||
    typeof raw.manifestSha256!=="string"||!HEX_DIGEST.test(raw.manifestSha256)||typeof raw.bundleSha256!=="string"||!HEX_DIGEST.test(raw.bundleSha256)||
    typeof raw.runId!=="string"||!/^[1-9][0-9]{0,19}$/u.test(raw.runId)||typeof raw.artifactId!=="string"||!/^[1-9][0-9]{0,19}$/u.test(raw.artifactId))return null;
  return Object.freeze(raw) as NativeApprovedArtifact;
}

export function readBrowserOnlyNativeProviderPolicy(env: EdgeControlPlaneEnv): BrowserOnlyNativeProviderPolicy | null {
  const raw = env.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY;
  if (env.MCP_EDGE_ENABLED !== "true" || typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const v:unknown = JSON.parse(raw);
    const keys=["version","scope","revision","clientId","redirectUri","profileId","sourceCommit","archiveSha256","catalogContractRevision"];
    if(v&&typeof v==="object"&&Object.hasOwn(v,"approvedArtifact"))keys.push("approvedArtifact","installGrantSha256");
    if (!exactSlotFields(v,keys) ||
        JSON.stringify(v)!==raw || v.version!==2 || v.scope!=="personal-public-https-v1" || !slotRevision(v.revision) ||
        typeof v.clientId!=="string" || typeof v.redirectUri!=="string" ||
        !isPinnedBrowserOnlyOAuthClient({clientId:v.clientId,redirectUri:v.redirectUri}) ||
        typeof v.profileId!=="string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(v.profileId) ||
        typeof v.sourceCommit!=="string" || !/^[a-f0-9]{40}$/u.test(v.sourceCommit) ||
        typeof v.archiveSha256!=="string" || !HEX_DIGEST.test(v.archiveSha256) ||
        typeof v.catalogContractRevision!=="string" || !HEX_DIGEST.test(v.catalogContractRevision)) return null;
    const approvedArtifact=Object.hasOwn(v,"approvedArtifact")?readNativeApprovedArtifact(v.approvedArtifact,v.sourceCommit,v.archiveSha256):null;
    if(Object.hasOwn(v,"approvedArtifact")&&(!approvedArtifact||typeof v.installGrantSha256!=="string"||!HEX_DIGEST.test(v.installGrantSha256)))return null;
    return Object.freeze({version:2,scope:v.scope,revision:v.revision,clientId:v.clientId,redirectUri:v.redirectUri,
      profileId:v.profileId,sourceCommit:v.sourceCommit,archiveSha256:v.archiveSha256,catalogContractRevision:v.catalogContractRevision,...(approvedArtifact?{approvedArtifact,installGrantSha256:v.installGrantSha256 as string}:{}),
      stillConfigured:()=>env.MCP_EDGE_ENABLED==="true" && env.MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY===raw});
  } catch { return null; }
}

/** Explicit native route parser, not called by legacy site paths.
 * A historical E is accepted as data, NOT as proof of current authority. The
 * fresh challenge/proof reader must separately verify observed durable consent. */
export function readBrowserOnlyNativeEnrollmentPolicy(env: EdgeControlPlaneEnv): BrowserOnlyInitialEnrollmentPolicy | null {
  const slot = readBrowserOnlyEnrollmentSlotPolicy(env);
  const nativeProvider = readBrowserOnlyNativeProviderPolicy(env);
  const expiresAt = env.MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT;
  const raw = env.MCP_BROWSER_ONLY_PROTECTED_INGRESS;
  const recoveryPlacementApproval=env.MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY;
  if (!slot || !nativeProvider || typeof expiresAt !== "string" || expiresAt.length !== 24 ||
      typeof raw !== "string") return null;
  const expiry=Date.parse(expiresAt);
  if (!Number.isSafeInteger(expiry) || expiry<=0 || new Date(expiry).toISOString()!==expiresAt) return null;
  try {
    const deploymentIngress=readBrowserOnlyDeploymentIngress(env,raw,slot,expiresAt);
    return deploymentIngress?.stillConfigured() ? Object.freeze({
      [BROWSER_ONLY_INITIAL_ENROLLMENT_POLICY]:true as const,slot,expiresAt,deploymentIngress,nativeProvider,
      ...(env.MCP_VM2_NATIVE_RECOVERY_ENABLED==="true"?{nativeRecoveryEnabled:()=>env.MCP_EDGE_ENABLED==="true"&&env.MCP_VM2_NATIVE_RECOVERY_ENABLED==="true"}:{}),
      ...(env.MCP_VM2_NATIVE_RECOVERY_ENABLED==="true"&&typeof recoveryPlacementApproval==="string"?{recoveryPlacementApproval,recoveryPlacementStillConfigured:()=>env.MCP_EDGE_ENABLED==="true"&&env.MCP_VM2_NATIVE_RECOVERY_ENABLED==="true"&&env.MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY===recoveryPlacementApproval}:{}),
    }):null;
  } catch { return null; }
}

export function isCurrentBrowserOnlyInitialEnrollmentPolicy(
  policy: BrowserOnlyInitialEnrollmentPolicy | null,
): policy is BrowserOnlyInitialEnrollmentPolicy {
  return policy?.[BROWSER_ONLY_INITIAL_ENROLLMENT_POLICY] === true && Date.now() < Date.parse(policy.expiresAt) &&
    (policy.deploymentIngress?.stillConfigured() ?? true);
}

export type BrowserOnlySlotAdminSettings = Readonly<{
  origin: string;
  approvalPolicy: BrowserOnlyEnrollmentSlotPolicy | null;
}>;

/** New approvals are opt-in; turning them off must not stop an owner's revocation or readback. */
export function readBrowserOnlySlotAdminSettings(env: EdgeControlPlaneEnv): BrowserOnlySlotAdminSettings | null {
  if (!env.MCP_PUBLIC_BASE_URL) return null;
  try {
    return Object.freeze({
      origin: parsePublicBaseUrl(env.MCP_PUBLIC_BASE_URL).origin,
      approvalPolicy: env.MCP_BROWSER_ONLY_SLOT_APPROVAL_ENABLED === "true"
        ? readBrowserOnlyEnrollmentSlotPolicy(env) : null,
    });
  } catch { return null; }
}

/** Raw observation for an explicit CAS; a failed read is not an absent row. */
export function readBrowserOnlySlotAuthorityObservation(storage: Pick<OwnerOAuthStorage, "get">): Promise<unknown> {
  return storage.get<unknown>(AUXILIARY_SLOT_AUTHORITY_KEY);
}

/** Read-only veto for the configured target; never creates or trusts a missing
 * record and does not confer any enrollment, key, transport, or host rights.
 * Call again on the caller's transaction storage before effects.
 */
export async function matchesDurableBrowserOnlySlotAuthority(
  storage: Pick<OwnerOAuthStorage, "get">, policy: BrowserOnlyEnrollmentSlotPolicy | null,
): Promise<boolean> {
  try {
    if (policy?.[AUXILIARY_SLOT_POLICY] !== true) return false;
    const row = readBrowserOnlySlotAuthorityRecord(await readBrowserOnlySlotAuthorityObservation(storage));
    return row?.state === "approved" && row.revision === policy.revision && sameSlotBinding(row, policy);
  } catch {
    return false;
  }
}

type BrowserOnlySlotAuthorityTransition = Readonly<{
  expectedPrevious: Readonly<{ kind: "absent" } | { kind: "present"; record: unknown }>;
  confirmedOwnerUserId: string;
} & ({ action: "approve"; policy: BrowserOnlyEnrollmentSlotPolicy | null } | { action: "revoke" })>;
type BrowserOnlySlotAuthorityPlan = Readonly<{ effect: "change" | "unchanged"; next: BrowserOnlySlotAuthority }>;

/** Pure proposal only. A future caller must establish deliberate owner consent,
 * read the previous row in its transaction and apply the exact result by CAS.
 * Absence means a successful read of an uninitialized slot, never a read error.
 * This function neither authorizes a pin nor activates any connection.
 */
export function planBrowserOnlySlotAuthorityTransition(
  observed: unknown, input: BrowserOnlySlotAuthorityTransition,
): BrowserOnlySlotAuthorityPlan | null {
  try {
    const { expectedPrevious, confirmedOwnerUserId } = input;
    const prior = observed === undefined ? null : readBrowserOnlySlotAuthorityRecord(observed);
    if (expectedPrevious.kind === "absent") {
      if (observed !== undefined || !exactSlotFields(expectedPrevious, ["kind"])) return null;
    } else if (expectedPrevious.kind === "present" && exactSlotFields(expectedPrevious, ["kind", "record"])) {
      const expected = readBrowserOnlySlotAuthorityRecord(expectedPrevious.record);
      if (!prior || !expected || prior.state !== expected.state || prior.revision !== expected.revision ||
          !sameSlotBinding(prior, expected)) return null;
    } else return null;
    if (prior !== null && prior.ownerUserId !== confirmedOwnerUserId) return null;

    if (input.action === "revoke") {
      if (!prior) return null;
      if (prior.state === "revoked") return { effect: "unchanged", next: prior };
      return { effect: "change", next: Object.freeze({ ...prior, state: "revoked", revision: prior.revision + 1 }) };
    }
    if (input.action !== "approve" || input.policy?.[AUXILIARY_SLOT_POLICY] !== true ||
        input.policy.ownerUserId !== confirmedOwnerUserId) return null;
    const { slotId, purpose, revision, ownerUserId, registrationId, runtimeId, audience } = input.policy;
    const next = readBrowserOnlySlotAuthorityRecord({ version: 1, state: "approved", slotId, purpose, revision,
      ownerUserId, registrationId, runtimeId, audience });
    if (!next || (prior && (next.revision <= prior.revision || !sameSlotBinding(prior, next)))) return null;
    return { effect: "change", next };
  } catch {
    return null;
  }
}

export class EdgeControlPlaneConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EdgeControlPlaneConfigurationError";
  }
}

export const EDGE_BUILD_MCP_CATALOG: EdgeMcpCatalog = {
  manifest: EDGE_MCP_TOOL_MANIFEST,
  catalogMetadata: EDGE_MCP_CATALOG_METADATA,
  serverIdentity: EDGE_MCP_SERVER_IDENTITY,
};

export interface EdgeControlPlaneRuntime {
  authenticator: EdgeAuthenticator;
  oauth: EdgeOAuthRouteHandler;
  controlPlane: EdgeMcpControlPlane;
  router: McpSessionRouter;
}

export function edgeOwnerSettings(env: EdgeControlPlaneEnv) {
  return {
    publicBaseUrl: parsePublicBaseUrl(requireValue(env.MCP_PUBLIC_BASE_URL, "MCP_PUBLIC_BASE_URL")),
    mcpPath: "/mcp",
    scopes: parseCsv(requireValue(env.MCP_OWNER_OAUTH_SCOPES, "MCP_OWNER_OAUTH_SCOPES"), "MCP_OWNER_OAUTH_SCOPES"),
    accessTokenTtlSeconds: parsePositiveInteger(env.MCP_OWNER_ACCESS_TOKEN_TTL_SECONDS, "MCP_OWNER_ACCESS_TOKEN_TTL_SECONDS"),
    refreshTokenTtlSeconds: parsePositiveInteger(env.MCP_OWNER_REFRESH_TOKEN_TTL_SECONDS, "MCP_OWNER_REFRESH_TOKEN_TTL_SECONDS"),
    resourceName: requireValue(env.MCP_OWNER_RESOURCE_NAME, "MCP_OWNER_RESOURCE_NAME"),
  };
}

export function createEdgeControlPlaneRuntime(
  env: EdgeControlPlaneEnv,
  storage: OwnerOAuthStorage,
  execution: EdgeExecutionTransport,
  catalog: EdgeMcpCatalog = EDGE_BUILD_MCP_CATALOG,
  localTools?: EdgeLocalMcpToolHandler,
  finishToolCall?: EdgeToolCallFinisher,
  browserOnlyOpen?: (owner: EdgeOwnerOAuth, ...args: Parameters<NonNullable<EdgeMcpControlPlaneOptions["browserOnlyOpen"]>>) =>
    ReturnType<NonNullable<EdgeMcpControlPlaneOptions["browserOnlyOpen"]>>,
  browserOnlyRead?: (owner: EdgeOwnerOAuth, ...args: Parameters<NonNullable<EdgeMcpControlPlaneOptions["browserOnlyRead"]>>) =>
    ReturnType<NonNullable<EdgeMcpControlPlaneOptions["browserOnlyRead"]>>,
  blockLegacyBrowserTab?: EdgeMcpControlPlaneOptions["blockLegacyBrowserTab"],
  ownerAuthorityMutation?: OwnerOAuthAuthorityMutation,
  browserOnlyClose?: (owner: EdgeOwnerOAuth, ...args: Parameters<NonNullable<EdgeMcpControlPlaneOptions["browserOnlyClose"]>>) =>
    ReturnType<NonNullable<EdgeMcpControlPlaneOptions["browserOnlyClose"]>>,
  browserOnlyOpenSse?: true,
): EdgeControlPlaneRuntime {
  const settings = edgeOwnerSettings(env);
  const owner = new EdgeOwnerOAuth(storage, {
    ...(env.MCP_OWNER_TOKEN?.trim() ? { ownerSecret: env.MCP_OWNER_TOKEN.trim() } : {}),
    ...settings,
  }, ownerAuthorityMutation);
  const authenticator: EdgeAuthenticator = owner;
  const oauth: EdgeOAuthRouteHandler = owner;

  const controlPlane = createMcpControlPlane({
    authenticator,
    execution,
    manifest: catalog.manifest,
    catalogMetadata: catalog.catalogMetadata,
    serverIdentity: catalog.serverIdentity,
    ...(localTools === undefined ? {} : { localTools }),
    ...(finishToolCall === undefined ? {} : { finishToolCall }),
    ...(browserOnlyOpen === undefined ? {} : { browserOnlyOpen: (...args) => browserOnlyOpen(owner, ...args) }),
    ...(browserOnlyOpenSse === true ? { browserOnlyOpenSse: true } : {}),
    ...(browserOnlyRead === undefined ? {} : { browserOnlyRead: (...args) => browserOnlyRead(owner, ...args) }),
    ...(browserOnlyClose === undefined ? {} : { browserOnlyClose: (...args) => browserOnlyClose(owner, ...args) }),
    ...(blockLegacyBrowserTab === undefined ? {} : { blockLegacyBrowserTab }),
    // The instructions point agents at get_operation_guide, so only a catalog
    // that serves that tool may carry them.
    ...(catalog.manifest.some((tool) => tool.name === "get_operation_guide")
      ? { instructions: EDGE_MCP_SERVER_INSTRUCTIONS }
      : {}),
  });
  const router = createMcpSessionRouter({ oauth, controlPlane });
  return { authenticator, oauth, controlPlane, router };
}

function requireValue(value: string | undefined, name: string): string {
  const normalized = value?.trim();
  if (!normalized) throw new EdgeControlPlaneConfigurationError(`${name} is required.`);
  return normalized;
}

function parsePublicBaseUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new EdgeControlPlaneConfigurationError("MCP_PUBLIC_BASE_URL must be an absolute URL origin.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new EdgeControlPlaneConfigurationError("MCP_PUBLIC_BASE_URL must be an HTTPS origin without credentials, path, query, or fragment.");
  }
  return url;
}

function parseCsv(value: string, name: string): string[] {
  const entries = [...new Set(value.split(",").map((entry) => entry.trim()).filter(Boolean))];
  if (entries.length === 0) throw new EdgeControlPlaneConfigurationError(`${name} must contain at least one value.`);
  return entries;
}

function parsePositiveInteger(value: string | undefined, name: string): number {
  const normalized = requireValue(value, name);
  if (!/^\d+$/u.test(normalized)) throw new EdgeControlPlaneConfigurationError(`${name} must be a positive integer.`);
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new EdgeControlPlaneConfigurationError(`${name} must be a positive integer.`);
  return parsed;
}
