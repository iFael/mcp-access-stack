import type { EdgeAuthenticator } from "./auth.js";
import {
  createMcpControlPlane,
  type EdgeExecutionTransport,
  type EdgeLocalMcpToolHandler,
  type EdgeMcpCatalog,
  type EdgeMcpControlPlane,
  type EdgeToolCallFinisher,
} from "./mcp-control-plane.js";
import {
  createMcpSessionRouter,
  type EdgeOAuthRouteHandler,
  type McpSessionRouter,
} from "./mcp-session-router.js";
import {
  EdgeOwnerOAuth,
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
  MCP_BROWSER_ONLY_AUX_SLOT?: string;
  MCP_OWNER_TOKEN?: string;
  MCP_OWNER_OAUTH_SCOPES?: string;
  MCP_OWNER_ACCESS_TOKEN_TTL_SECONDS?: string;
  MCP_OWNER_REFRESH_TOKEN_TTL_SECONDS?: string;
  MCP_OWNER_RESOURCE_NAME?: string;
}

const AUXILIARY_SLOT_POLICY = Symbol("auxiliary-slot-policy");

export type BrowserOnlyEnrollmentSlotPolicy = Readonly<{
  [AUXILIARY_SLOT_POLICY]: true;
  slotId: "auxiliary";
  purpose: "browser-only";
  revision: number;
  ownerUserId: string;
  registrationId: string;
  runtimeId: string;
  origin: string;
  audience: string;
}>;

/** Takes only deployment-owned configuration. An unset/malformed policy is off. */
export function readBrowserOnlyEnrollmentSlotPolicy(env: EdgeControlPlaneEnv): BrowserOnlyEnrollmentSlotPolicy | null {
  const raw = env.MCP_BROWSER_ONLY_AUX_SLOT;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024 || !env.MCP_PUBLIC_BASE_URL) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).length !== 5) return null;
    const { version, revision, ownerUserId, registrationId, runtimeId } = value as Record<string, unknown>;
    const ownerId = /^usr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
    const grantId = /^brg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
    const browserRuntimeId = /^rt_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
    if (version !== 1 || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1 ||
        typeof ownerUserId !== "string" || ownerUserId.length !== 40 || !ownerId.test(ownerUserId) ||
        typeof registrationId !== "string" || registrationId.length !== 40 || !grantId.test(registrationId) ||
        typeof runtimeId !== "string" || runtimeId.length !== 39 || !browserRuntimeId.test(runtimeId)) return null;
    const origin = parsePublicBaseUrl(env.MCP_PUBLIC_BASE_URL).origin;
    return Object.freeze({
      [AUXILIARY_SLOT_POLICY]: true as const,
      slotId: "auxiliary", purpose: "browser-only", revision, ownerUserId, registrationId, runtimeId,
      origin, audience: new URL("/connector", origin).href,
    });
  } catch {
    return null;
  }
}

const AUXILIARY_SLOT_AUTHORITY_KEY = "account:browser-only-slot-authority:v1:auxiliary";

/** Read-only veto for the configured target; never creates or trusts a missing
 * record and does not confer any enrollment, key, transport, or host rights.
 * Call again on the caller's transaction storage before effects.
 */
export async function matchesDurableBrowserOnlySlotAuthority(
  storage: Pick<OwnerOAuthStorage, "get">, policy: BrowserOnlyEnrollmentSlotPolicy | null,
): Promise<boolean> {
  if (policy === null) return false;
  try {
    const value = await storage.get<unknown>(AUXILIARY_SLOT_AUTHORITY_KEY);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const row = value as Record<string, unknown>;
    const expected = {
      version: 1, state: "approved", slotId: "auxiliary", revision: policy.revision,
      ownerUserId: policy.ownerUserId, registrationId: policy.registrationId, runtimeId: policy.runtimeId,
      purpose: "browser-only", audience: policy.audience,
    };
    const fields = Object.entries(expected);
    return Object.keys(row).length === fields.length &&
      fields.every(([key, expectedValue]) => Object.hasOwn(row, key) && row[key] === expectedValue);
  } catch {
    return false;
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

export function createEdgeControlPlaneRuntime(
  env: EdgeControlPlaneEnv,
  storage: OwnerOAuthStorage,
  execution: EdgeExecutionTransport,
  catalog: EdgeMcpCatalog = EDGE_BUILD_MCP_CATALOG,
  localTools?: EdgeLocalMcpToolHandler,
  finishToolCall?: EdgeToolCallFinisher,
): EdgeControlPlaneRuntime {
  const publicBaseUrl = parsePublicBaseUrl(requireValue(env.MCP_PUBLIC_BASE_URL, "MCP_PUBLIC_BASE_URL"));

  const scopes = parseCsv(requireValue(env.MCP_OWNER_OAUTH_SCOPES, "MCP_OWNER_OAUTH_SCOPES"), "MCP_OWNER_OAUTH_SCOPES");
  const owner = new EdgeOwnerOAuth(storage, {
    ...(env.MCP_OWNER_TOKEN?.trim() ? { ownerSecret: env.MCP_OWNER_TOKEN.trim() } : {}),
    publicBaseUrl,
    mcpPath: "/mcp",
    scopes,
    accessTokenTtlSeconds: parsePositiveInteger(env.MCP_OWNER_ACCESS_TOKEN_TTL_SECONDS, "MCP_OWNER_ACCESS_TOKEN_TTL_SECONDS"),
    refreshTokenTtlSeconds: parsePositiveInteger(env.MCP_OWNER_REFRESH_TOKEN_TTL_SECONDS, "MCP_OWNER_REFRESH_TOKEN_TTL_SECONDS"),
    resourceName: requireValue(env.MCP_OWNER_RESOURCE_NAME, "MCP_OWNER_RESOURCE_NAME"),
  });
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
