import {
  EDGE_PROTOCOL_VERSION,
  EDGE_RELAY_TIMEOUT_MS,
  EDGE_SESSION_NAME,
  MAX_EDGE_REQUEST_BODY_BYTES,
  MAX_EDGE_RESPONSE_BODY_BYTES,
  isAllowedEdgeRequest,
  parseConnectorToEdgeMessage as parseBaseConnectorMessage,
  type ProgressUpdate,
  utf8ByteLength,
  type ConnectorReadyMessage,
  type EdgeHelloMessage,
  type EdgeHttpCancelMessage,
  type EdgeHttpRequestMessage,
  type EdgeHttpResponseMessage,
} from "@mcp-access-stack/edge-protocol";

export {
  EDGE_PROTOCOL_VERSION,
  EDGE_RELAY_TIMEOUT_MS,
  EDGE_SESSION_NAME,
  MAX_EDGE_REQUEST_BODY_BYTES,
  MAX_EDGE_RESPONSE_BODY_BYTES,
  isAllowedEdgeRequest,
  utf8ByteLength,
  type ConnectorReadyMessage,
  type EdgeHelloMessage,
  type EdgeHttpCancelMessage,
  type EdgeHttpRequestMessage,
  type EdgeHttpResponseMessage,
};

export type RuntimeProgressUpdate = ProgressUpdate & {
  activity?: { status: "running" | "waiting" | "idle"; observedAt: string };
};

// Activity is an optional connector-envelope extension. Keep the strict legacy
// progress payload (and its isolated credential-runtime dependency) unchanged.
export function parseConnectorToEdgeMessage(message: string) {
  const parsed = parseBaseConnectorMessage(message);
  if (parsed?.type !== "connector-progress") return parsed;
  const { activity } = JSON.parse(message) as { activity?: unknown };
  if (activity === undefined) return parsed;
  if (!activity || typeof activity !== "object" || Array.isArray(activity)) return null;
  const a = activity as Record<string, unknown>;
  if (Object.keys(a).sort().join(",") !== "observedAt,status" ||
      (a.status !== "running" && a.status !== "waiting" && a.status !== "idle") ||
      typeof a.observedAt !== "string" || !Number.isFinite(Date.parse(a.observedAt)) ||
      new Date(a.observedAt).toISOString() !== a.observedAt) return null;
  const update: RuntimeProgressUpdate = { ...parsed.update,
    activity: { status: a.status, observedAt: a.observedAt } };
  return { ...parsed, update };
}

const REQUEST_HEADER_ALLOWLIST = new Set([
  "accept",
  "content-type",
  "mcp-protocol-version",
  "mcp-session-id",
  "origin",
  "x-openai-session",
  "x-openai-subject",
]);

const RESPONSE_HEADER_ALLOWLIST = new Set([
  "allow",
  "cache-control",
  "content-type",
  "location",
  "mcp-protocol-version",
  "mcp-session-id",
  "origin",
  "retry-after",
  "www-authenticate",
]);

export function collectAllowedRequestHeaders(headers: Headers): Record<string, string> {
  return collectAllowedHeaders(headers, REQUEST_HEADER_ALLOWLIST);
}

export function resolveConnectorProtocol(url: URL): typeof EDGE_PROTOCOL_VERSION | null {
  if (url.pathname !== "/connector" || url.hash) return null;
  const requested = url.searchParams.get("protocol");
  return requested === String(EDGE_PROTOCOL_VERSION) && [...url.searchParams.keys()].length === 1
    ? EDGE_PROTOCOL_VERSION
    : null;
}

/** Classifies only the requested ingress, never an authenticated peer role.
 * The auxiliary shape deliberately has no path into legacy bearer auth. */
export function classifyConnectorIngress(request: Request, url: URL): "legacy-primary" | "browser-only" | "invalid" {
  const requestedRole = request.headers.get("x-mcp-connector-role");
  if (url.searchParams.has("role")) return "invalid"; // The role is never a query parameter.
  if (requestedRole === null) return "legacy-primary";
  return requestedRole === "browser-only" && request.method === "GET" &&
    request.headers.get("upgrade")?.toLowerCase() === "websocket" &&
    !request.headers.has("authorization") && resolveConnectorProtocol(url) !== null
    ? "browser-only" : "invalid";
}

/** Until auxiliary admission exists, both valid and invalid auxiliary ingress
 * fail closed without verification, credential reads or socket creation. */
export function browserOnlyConnectorUnavailable(): Response {
  return jsonResponse({ error: "connector_unavailable" }, 403);
}

export function collectAllowedResponseHeaders(
  headers: Record<string, string> | undefined,
): Headers {
  const result = new Headers();
  if (!headers) return result;

  for (const [name, value] of Object.entries(headers)) {
    const normalized = name.toLowerCase();
    if (RESPONSE_HEADER_ALLOWLIST.has(normalized)) {
      result.set(normalized, value);
    }
  }
  return result;
}

type AuxiliaryConnectorBinding = Readonly<{
  registrationId: string;
  ownerId: string;
  runtimeId: string;
}>;

type ManagedAuxiliaryProof = Readonly<
  | { state: "unknown" | "revoked" }
  | (AuxiliaryConnectorBinding & { state: "verified"; scope: string; expiresAtMs: number })
>;

type ConnectorAdmissionInput =
  | { readonly role: "primary"; readonly authorization: string | null; readonly expectedToken: string | undefined }
  | { readonly role: "browser-only"; readonly binding: AuxiliaryConnectorBinding; readonly proof?: ManagedAuxiliaryProof };

type ConnectorAdmissionDecision =
  | { kind: "primary" }
  | {
    kind: "denied";
    reason: "primary-not-configured" | "primary-unauthorized" | "browser-only-proof-unavailable" | "browser-only-disabled";
    response: Response;
  };

/**
 * "role", auxiliary binding and proof are server decisions, not claims in a
 * request, URL or connector announcement. No non-primary outcome can bind a
 * socket. The auxiliary branch is intentionally disabled even with a match.
 */
export async function decideConnectorAdmission(input: ConnectorAdmissionInput): Promise<ConnectorAdmissionDecision> {
  if (input.role === "primary") {
    if (!input.expectedToken) {
      return {
        kind: "denied", reason: "primary-not-configured",
        response: jsonResponse({ error: "connector_auth_not_configured" }, 503),
      };
    }
    if (!await connectorTokenMatches(input.authorization, input.expectedToken)) {
      return {
        kind: "denied", reason: "primary-unauthorized",
        response: new Response(null, {
          status: 401,
          headers: { "www-authenticate": "Bearer", "cache-control": "no-store" },
        }),
      };
    }
    return { kind: "primary" };
  }

  const { binding, proof } = input;
  const verifiedScope = input.role === "browser-only" && proof?.state === "verified" && proof.scope === "browser-only" &&
    !!binding?.registrationId && proof.registrationId === binding.registrationId &&
    !!binding.ownerId && proof.ownerId === binding.ownerId &&
    !!binding.runtimeId && proof.runtimeId === binding.runtimeId &&
    Number.isSafeInteger(proof.expiresAtMs) && proof.expiresAtMs > Date.now();
  return {
    kind: "denied",
    reason: verifiedScope ? "browser-only-disabled" : "browser-only-proof-unavailable",
    response: browserOnlyConnectorUnavailable(),
  };
}

export async function connectorTokenMatches(
  authorizationHeader: string | null,
  expectedToken: string,
): Promise<boolean> {
  const prefix = "Bearer ";
  if (!authorizationHeader?.startsWith(prefix)) return false;

  const suppliedToken = authorizationHeader.slice(prefix.length);
  if (suppliedToken.length === 0) return false;

  const [suppliedHash, expectedHash] = await Promise.all([
    sha256(suppliedToken),
    sha256(expectedToken),
  ]);

  let difference = 0;
  for (let index = 0; index < suppliedHash.length; index += 1) {
    difference |= suppliedHash[index]! ^ expectedHash[index]!;
  }
  return difference === 0;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function collectAllowedHeaders(headers: Headers, allowlist: Set<string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of headers.entries()) {
    const normalized = name.toLowerCase();
    if (allowlist.has(normalized)) {
      result[normalized] = value;
    }
  }
  return result;
}

async function sha256(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return new Uint8Array(digest);
}
