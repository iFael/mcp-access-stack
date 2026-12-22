import type { AuthenticatedEdgePrincipal } from "@mcp-access-stack/edge-protocol";
import {
  EdgeAuthenticationError,
  createBearerChallenge,
  parseScopes,
  readBearerToken,
} from "./auth.js";

const AUTHORIZATION_CODE_TTL_MS = 5 * 60 * 1000;
const MAX_CLIENTS = 256;
const MAX_SCOPES = 64;

export interface OwnerOAuthStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
}

export type OwnerOAuthAuthorityMutation = <T>(commit: () => Promise<T>) => Promise<T>;

export interface EdgeOwnerOAuthConfig {
  ownerSecret?: string;
  publicBaseUrl: URL;
  mcpPath: string;
  scopes: string[];
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  resourceName: string;
}

type OwnerClient = {
  client_id: string;
  client_id_issued_at: number;
  redirect_uris: string[];
  client_name?: string;
  token_endpoint_auth_method: "none";
  grant_types: string[];
  response_types: string[];
};

/** Private recheck for one independently authorized native browser member.
 * Carries no bearer/key/identifier that can authenticate a future request. */
export type NativeMemberStandingSession = Readonly<{ ownerUserId: string; clientId: string; expiresAtMs: number;
  current(tx: Pick<OwnerOAuthStorage, "get">): Promise<boolean> }>;

export type PinnedBrowserOnlyOAuthClient = Readonly<{ clientId: string; redirectUri: string }>;

export function isPinnedBrowserOnlyOAuthClient(value: PinnedBrowserOnlyOAuthClient): boolean {
  if (typeof value?.clientId !== "string" ||
      !/^mcp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u.test(value.clientId) ||
      typeof value.redirectUri !== "string" || value.redirectUri.length > 512) return false;
  try {
    const redirect = new URL(value.redirectUri);
    return redirect.href === value.redirectUri && redirect.origin === "https://chatgpt.com" &&
      !redirect.username && !redirect.password && !redirect.search && !redirect.hash &&
      /^\/connector\/oauth\/[A-Za-z0-9._~-]+(?![\s\S])/u.test(redirect.pathname);
  } catch { return false; }
}

/** The identifier comes from trusted policy, not a form field or the client name. */
export async function hasPinnedBrowserOnlyOAuthClient(storage: Pick<OwnerOAuthStorage, "get">,
  expected: PinnedBrowserOnlyOAuthClient): Promise<boolean> {
  if (!isPinnedBrowserOnlyOAuthClient(expected)) return false;
  const row = await storage.get<OwnerClient>(clientKey(expected.clientId));
  return row?.client_id === expected.clientId && row.token_endpoint_auth_method === "none" &&
    Array.isArray(row.redirect_uris) && row.redirect_uris.length === 1 && row.redirect_uris[0] === expected.redirectUri &&
    Array.isArray(row.grant_types) && row.grant_types.includes("authorization_code");
}

type AuthorizationCodeRecord = {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource: string;
  expiresAtMs: number;
  userId?: string;
  browserOnlyAuthorizationVersion?: string;
};

type RefreshTokenRecord = {
  clientId: string;
  scopes: string[];
  resource: string;
  expiresAt: number;
  credentialVersion?: string;
  userId?: string;
  browserOnlyAuthorizationVersion?: string;
};

type RevokedAccessRecord = { expiresAt: number };
type OwnerCredentialMaterial = {
  ownerVerifierHash: string;
  signingKey: string;
  credentialVersion?: string;
};

const OWNER_CREDENTIAL_MATERIAL_KEY = "owner:credential-material:v1";
const OWNER_USER_ID_KEY = "owner:user-id:v1";

function assertValidOwnerPassword(password: string): void {
  if (password.length === 0 || password.length > 2048 || /[\r\n\0]/u.test(password)) {
    throw new Error("Owner password is invalid.");
  }
}

// The browser-only approval transaction must not inherit locate-or-repin
// behavior, the environment-secret fallback, or the legacy "initial" epoch.
async function readPinnedVersionedOwnerCredential(
  storage: Pick<OwnerOAuthStorage, "get">, userId: string,
): Promise<VersionedOwnerCredential | null> {
  if (userId.length !== 40 ||
      !/^usr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(userId) ||
      await storage.get<unknown>(OWNER_USER_ID_KEY) !== userId) return null;
  const material = await storage.get<unknown>(OWNER_CREDENTIAL_MATERIAL_KEY);
  if (!isOwnerCredentialMaterial(material) || typeof material.credentialVersion !== "string" ||
      material.credentialVersion.length !== 36 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(material.credentialVersion)) return null;
  return { ...material, credentialVersion: material.credentialVersion };
}

type VersionedOwnerCredential = OwnerCredentialMaterial & { credentialVersion: string };

/** Internal, get-only lookup. Nothing beyond the public credential epoch is returned. */
export async function readPinnedOwnerCredentialVersion(
  storage: Pick<OwnerOAuthStorage, "get">, userId: string,
): Promise<string | null> {
  return (await readPinnedVersionedOwnerCredential(storage, userId))?.credentialVersion ?? null;
}

/** Verifies against exactly the versioned material already pinned in storage. */
export async function verifyPinnedOwnerPassword(
  storage: Pick<OwnerOAuthStorage, "get">, userId: string, version: string, password: string,
): Promise<boolean> {
  if (password.length === 0 || password.length > 2048) return false;
  const material = await readPinnedVersionedOwnerCredential(storage, userId);
  return material !== null && material.credentialVersion === version &&
    constantTimeBase64UrlEquals(await sha256Base64Url(password), material.ownerVerifierHash);
}

type OwnerAccessClaims = {
  iss: string;
  aud: string;
  sub: string;
  scope: string;
  client_id: string;
  owner_scope: "owner";
  user_id?: string;
  browser_only_credential_version?: string;
  iat: number;
  exp: number;
  jti: string;
};

export interface OwnerIdentity {
  readonly id: string;
  readonly displayName: string;
}

export interface OwnerIdentityStore {
  getUser(userId: string): Promise<OwnerIdentity | null>;
  listUsers(): Promise<readonly OwnerIdentity[]>;
}

export class EdgeOwnerOAuth {
  private readonly mcpUrl: URL;
  private readonly resourceMetadataUrl: URL;
  private readonly requiredScope: string;
  private readonly challenge: string;
  private readonly accounts: OwnerIdentityStore;
  private hmacKeyPromise: Promise<CryptoKey> | undefined;

  constructor(
    private readonly storage: OwnerOAuthStorage,
    private readonly config: EdgeOwnerOAuthConfig,
    accounts: OwnerIdentityStore,
    private readonly authorityMutation?: OwnerOAuthAuthorityMutation,
  ) {
    if (config.ownerSecret !== undefined && config.ownerSecret.length < 16) throw new Error("Owner secret must contain at least 16 characters.");
    if (config.scopes.length === 0 || config.scopes.length > MAX_SCOPES) throw new Error("Owner OAuth scopes are invalid.");
    this.mcpUrl = new URL(config.mcpPath, config.publicBaseUrl);
    this.resourceMetadataUrl = new URL(`/.well-known/oauth-protected-resource${config.mcpPath}`, config.publicBaseUrl);
    this.requiredScope = config.scopes[0] ?? "mcp:tools";
    this.challenge = createBearerChallenge(this.resourceMetadataUrl, this.requiredScope);
    this.accounts = accounts;
  }

  /** The host calls this with the same authority lane as final B delivery.
   * Transaction-local instances intentionally have no hook: their caller holds the lane. */
  protected runOwnerAuthorityMutation<T>(commit: () => Promise<T>): Promise<T> {
    return this.authorityMutation ? this.authorityMutation(commit) : commit();
  }

  async authenticate(request: Request): Promise<AuthenticatedEdgePrincipal> {
    const token = readBearerToken(request.headers.get("authorization"));
    if (!token) throw new EdgeAuthenticationError(401, "invalid_token", this.challenge);

    const claims = await this.verifyAccessToken(token).catch(() => null);
    if (claims && claims.exp > nowSeconds()) {
      const revoked = await this.storage.get<RevokedAccessRecord>(revokedAccessKey(claims.jti));
      if (revoked) {
        if (revoked.expiresAt > nowSeconds()) {
          throw new EdgeAuthenticationError(401, "invalid_token", this.challenge);
        }
        const key = revokedAccessKey(claims.jti);
        await this.runOwnerAuthorityMutation(async () => {
          const current = await this.storage.get<RevokedAccessRecord>(key);
          if (!current) return;
          if (!Number.isSafeInteger(current.expiresAt) || current.expiresAt > nowSeconds()) {
            throw new EdgeAuthenticationError(401, "invalid_token", this.challenge);
          }
          await this.storage.delete(key);
        });
      }
      const scopes = parseScopes(claims.scope);
      if (!scopes.includes(this.requiredScope)) {
        throw new EdgeAuthenticationError(403, "insufficient_scope", this.challenge);
      }
      const currentUser = await this.resolveOwnerUser().catch(() => null);
      if (!currentUser || claims.user_id !== currentUser.id) {
        throw new EdgeAuthenticationError(401, "invalid_token", this.challenge);
      }
      return {
        subject: claims.sub,
        scopes,
        ownerScope: "owner",
        userId: currentUser.id,
      };
    }

    throw new EdgeAuthenticationError(401, "invalid_token", this.challenge);
  }


  /** Narrow read-only consumer for a CURRENT browser-only policy. Never grants
   * provider/site consent. Private member capture returns a bounded revocation
   * reader only; the native caller must separately verify explicit owner action,
   * principal/client/policy, task/session/slot and an actual scoped member. */
  async authenticatePinnedBrowserOnlyClient(request: Request, tx: Pick<OwnerOAuthStorage, "get">,
    expected: PinnedBrowserOnlyOAuthClient & Readonly<{ ownerUserId: string; credentialVersion: string; notBeforeMs: number }>,
    captureStandingNativeMember = false)
    : Promise<Readonly<{ ownerUserId: string; clientId: string; subject: string; expiresAtMs: number;
      nativeMemberSession?: NativeMemberStandingSession }> | null> {
    try {
      const token = readBearerToken(request.headers.get("authorization"));
      if (request.signal.aborted || !token || !Number.isSafeInteger(expected.notBeforeMs) || expected.notBeforeMs <= 0) return null;
      const material = await readPinnedVersionedOwnerCredential(tx, expected.ownerUserId);
      if (material?.credentialVersion !== expected.credentialVersion) return null;
      // The caller may already hold a DO transaction. Read the signing
      // material from that snapshot, not from an outer storage request/cache.
      const pinnedKey = await crypto.subtle.importKey("raw", toArrayBuffer(decodeBase64UrlBytes(material.signingKey)),
        { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
      const claims = await this.verifyAccessToken(token, pinnedKey);
      const now = nowSeconds();
      if (claims.client_id !== expected.clientId || claims.user_id !== expected.ownerUserId ||
          claims.sub !== "user:" + expected.ownerUserId ||
          claims.browser_only_credential_version !== expected.credentialVersion ||
          !parseScopes(claims.scope).includes(this.requiredScope) ||
          !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
          claims.iat < Math.ceil(expected.notBeforeMs / 1000) || claims.iat > now || claims.exp <= now ||
          await tx.get<unknown>(revokedAccessKey(claims.jti)) !== undefined ||
          !await hasPinnedBrowserOnlyOAuthClient(tx, expected) || request.signal.aborted) return null;
      const { ownerUserId, clientId, redirectUri, credentialVersion } = expected;
      const expiresAtMs = claims.exp * 1000;
      const revocationSlot = revokedAccessKey(claims.jti);
      const nativeMemberSession: NativeMemberStandingSession | undefined = captureStandingNativeMember
        ? Object.freeze({ ownerUserId, clientId, expiresAtMs,
          async current(view: Pick<OwnerOAuthStorage, "get">): Promise<boolean> {
            try {
              return Date.now() < expiresAtMs &&
                await readPinnedOwnerCredentialVersion(view, ownerUserId) === credentialVersion &&
                await view.get<unknown>(revocationSlot) === undefined &&
                await hasPinnedBrowserOnlyOAuthClient(view, { clientId, redirectUri }) &&
                Date.now() < expiresAtMs;
            } catch { return false; }
          },
        }) : undefined;
      return { ownerUserId, clientId, subject: claims.sub, expiresAtMs,
        ...(nativeMemberSession ? { nativeMemberSession } : {}) };
    } catch { return null; }
  }

  async isConfigured(): Promise<boolean> {
    if (this.config.ownerSecret !== undefined && this.config.ownerSecret.length >= 16) return true;
    return isOwnerCredentialMaterial(await this.storage.get<OwnerCredentialMaterial>(OWNER_CREDENTIAL_MATERIAL_KEY));
  }

  async authenticateViewer(
    accountPassword: string,
  ): Promise<{ userId: string; credentialVersion: string } | null> {
    if (!accountPassword || accountPassword.length > 2048) return null;
    if (!(await this.ownerSecretMatches(accountPassword))) return null;
    const user = await this.resolveOwnerUser().catch(() => null);
    return user
      ? { userId: user.id, credentialVersion: await this.viewerCredentialVersion() }
      : null;
  }

  async viewerCredentialVersion(): Promise<string> {
    return (await this.currentCredentialVersion()) ?? "initial";
  }

  async rotateOwnerPassword(password: string): Promise<void> {
    assertValidOwnerPassword(password);
    return this.runOwnerAuthorityMutation(() => this.rotateOwnerPasswordDirect(password));
  }

  private async rotateOwnerPasswordDirect(password: string): Promise<void> {
    const material = await deriveOwnerCredentialMaterial(password);
    material.credentialVersion = crypto.randomUUID();
    await this.storage.put(OWNER_CREDENTIAL_MATERIAL_KEY, material);
    this.hmacKeyPromise = undefined;
  }

  async recoverAccess(password: string): Promise<{ userId: string; displayName: string }> {
    assertValidOwnerPassword(password);
    return this.runOwnerAuthorityMutation(async () => {
      const user = await this.resolveOwnerUserDirect();
      await this.rotateOwnerPasswordDirect(password);
      return { userId: user.id, displayName: user.displayName };
    });
  }

  async activateSingleUser(userId: string): Promise<{ userId: string; displayName: string }> {
    return this.runOwnerAuthorityMutation(async () => {
      const users = await this.accounts.listUsers();
      const user = users.length === 1 && users[0]?.id === userId ? users[0] : undefined;
      if (!user) throw new Error("Canonical single-user identity is not available.");
      const pinnedUserId = await this.storage.get<string>(OWNER_USER_ID_KEY);
      if (pinnedUserId !== user.id) {
        await this.bumpCredentialVersion();
        await this.storage.put(OWNER_USER_ID_KEY, user.id);
      }
      return { userId: user.id, displayName: user.displayName };
    });
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
      return jsonResponse({
        issuer: this.config.publicBaseUrl.href,
        authorization_endpoint: new URL("/authorize", this.config.publicBaseUrl).href,
        token_endpoint: new URL("/token", this.config.publicBaseUrl).href,
        registration_endpoint: new URL("/register", this.config.publicBaseUrl).href,
        revocation_endpoint: new URL("/revoke", this.config.publicBaseUrl).href,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: this.config.scopes,
      });
    }
    if (
      request.method === "GET" &&
      (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === this.resourceMetadataUrl.pathname)
    ) {
      return jsonResponse({
        resource: this.mcpUrl.href,
        authorization_servers: [this.config.publicBaseUrl.href],
        scopes_supported: this.config.scopes,
        resource_name: this.config.resourceName,
      });
    }
    if (url.pathname === "/register" && request.method === "POST") return this.register(request);
    if (url.pathname === "/authorize" && (request.method === "GET" || request.method === "POST")) return this.authorize(request);
    if (url.pathname === "/token" && request.method === "POST") return this.token(request);
    if (url.pathname === "/revoke" && request.method === "POST") return this.revoke(request);
    return null;
  }

  private async register(request: Request): Promise<Response> {
    let input: unknown;
    try { input = await request.json(); } catch { return oauthError("invalid_client_metadata", 400); }
    if (!isRecord(input) || !Array.isArray(input.redirect_uris)) return oauthError("invalid_client_metadata", 400);
    const redirects = input.redirect_uris;
    if (
      redirects.length === 0 || redirects.length > 16 ||
      !redirects.every((value) => typeof value === "string" && this.redirectAllowed(value)) ||
      (input.token_endpoint_auth_method !== undefined && input.token_endpoint_auth_method !== "none")
    ) return oauthError("invalid_client_metadata", 400);

    const existingCount = (await this.storage.get<number>("owner:client-count")) ?? 0;
    if (existingCount >= MAX_CLIENTS) return oauthError("invalid_client_metadata", 400);
    const now = nowSeconds();
    const client: OwnerClient = {
      client_id: `mcp-${crypto.randomUUID()}`,
      client_id_issued_at: now,
      redirect_uris: [...redirects] as string[],
      ...(typeof input.client_name === "string" && input.client_name.length > 0 ? { client_name: input.client_name.slice(0, 200) } : {}),
      token_endpoint_auth_method: "none",
      grant_types: readStringArray(input.grant_types, ["authorization_code", "refresh_token"]),
      response_types: readStringArray(input.response_types, ["code"]),
    };
    if (!client.grant_types.every((value) => value === "authorization_code" || value === "refresh_token") ||
        !client.response_types.every((value) => value === "code")) return oauthError("invalid_client_metadata", 400);

    await this.storage.put(clientKey(client.client_id), client);
    await this.storage.put("owner:client-count", existingCount + 1);
    return jsonResponse(client, 201);
  }

  private async authorize(request: Request): Promise<Response> {
    const fields = request.method === "GET"
      ? new URL(request.url).searchParams
      : new URLSearchParams(await request.text());
    const clientId = fields.get("client_id") ?? "";
    const client = await this.storage.get<OwnerClient>(clientKey(clientId));
    if (!client) return oauthError("invalid_request", 400);
    const redirectUri = fields.get("redirect_uri") ?? "";
    const codeChallenge = fields.get("code_challenge") ?? "";
    const resource = fields.get("resource") ?? "";
    const scopes = parseScopes(fields.get("scope") ?? this.config.scopes.join(" "));
    if (
      fields.get("response_type") !== "code" ||
      fields.get("code_challenge_method") !== "S256" ||
      codeChallenge.length < 32 ||
      !client.redirect_uris.includes(redirectUri) ||
      resource !== this.mcpUrl.href ||
      scopes.length === 0 || !scopes.every((scope) => this.config.scopes.includes(scope))
    ) return oauthError("invalid_request", 400);

    const authorizationVersion = await this.currentCredentialVersion();

    if (authorizationVersion === undefined) {
      return htmlResponse(
        this.authorizationPage(
          client,
          fields,
          false,
          "Access password is not configured. Run the administrative recovery flow.",
        ),
        503,
      );
    }

    if (request.method === "GET") {
      return htmlResponse(this.authorizationPage(client, fields, true));
    }

    const supplied = fields.get("owner_password") ?? "";
    if (!(await this.ownerSecretMatches(supplied))) {
      return htmlResponse(this.authorizationPage(client, fields, true, "Access password was not accepted."), 401);
    }

    let userId: string;
    try {
      userId = (await this.resolveOwnerUser()).id;
    } catch (error) {
      return htmlResponse(
        this.authorizationPage(
          client,
          fields,
          true,
          error instanceof Error ? error.message : "Owner identity could not be resolved.",
        ),
        409,
      );
    }

    const browserOnlyEpoch = isPinnedBrowserOnlyOAuthClient({ clientId, redirectUri }) &&
      await verifyPinnedOwnerPassword(this.storage, userId, authorizationVersion, supplied) ? authorizationVersion : undefined;
    const code = `code-${randomToken()}`;
    await this.storage.put(codeKey(await sha256Base64Url(code)), {
      clientId,
      redirectUri,
      codeChallenge,
      scopes,
      resource,
      expiresAtMs: Date.now() + AUTHORIZATION_CODE_TTL_MS,
      userId,
      ...(browserOnlyEpoch === undefined ? {} : { browserOnlyAuthorizationVersion: browserOnlyEpoch }),
    } satisfies AuthorizationCodeRecord);
    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    const state = fields.get("state");
    if (state) target.searchParams.set("state", state);
    return new Response(null, { status: 302, headers: { location: target.href, "cache-control": "no-store" } });
  }

  private async resolveOwnerUser(): Promise<OwnerIdentity> {
    const pinnedUserId = await this.storage.get<string>(OWNER_USER_ID_KEY);
    const pinned = pinnedUserId ? await this.accounts.getUser(pinnedUserId) : null;
    return pinned ?? this.runOwnerAuthorityMutation(() => this.resolveOwnerUserDirect());
  }

  private async resolveOwnerUserDirect(): Promise<OwnerIdentity> {
    const pinnedUserId = await this.storage.get<string>(OWNER_USER_ID_KEY);
    const pinned = pinnedUserId ? await this.accounts.getUser(pinnedUserId) : null;
    if (pinned) return pinned;

    const users = await this.accounts.listUsers();
    if (users.length !== 1 || !users[0]) {
      if (pinnedUserId) await this.storage.delete(OWNER_USER_ID_KEY);
      throw new Error("Single-user identity requires explicit administrative migration.");
    }

    // A missing/stale pin may not silently restore a previously issued B epoch.
    // The legacy no-material bootstrap still does not create signing material.
    if (await this.currentCredentialVersion() !== undefined) await this.bumpCredentialVersion();
    await this.storage.put(OWNER_USER_ID_KEY, users[0].id);
    return users[0];
  }

  private async token(request: Request): Promise<Response> {
    const fields = new URLSearchParams(await request.text());
    const grantType = fields.get("grant_type");
    const clientId = fields.get("client_id") ?? "";
    const client = await this.storage.get<OwnerClient>(clientKey(clientId));
    if (!client) return oauthError("invalid_client", 400);

    if (grantType === "authorization_code") {
      const rawCode = fields.get("code") ?? "";
      const key = codeKey(await sha256Base64Url(rawCode));
      const record = await this.storage.get<AuthorizationCodeRecord>(key);
      if (!record || record.clientId !== clientId || record.expiresAtMs < Date.now()) return oauthError("invalid_grant", 400);
      if (fields.get("redirect_uri") !== record.redirectUri || fields.get("resource") !== record.resource) return oauthError("invalid_grant", 400);
      const verifier = fields.get("code_verifier") ?? "";
      if ((await sha256Base64Url(verifier)) !== record.codeChallenge) return oauthError("invalid_grant", 400);
      await this.storage.delete(key);
      return jsonResponse(await this.issueTokens(clientId, record.scopes, record.resource, record.userId,
        record.browserOnlyAuthorizationVersion));
    }

    if (grantType === "refresh_token") {
      const refresh = fields.get("refresh_token") ?? "";
      const hash = await sha256Base64Url(refresh);
      const key = refreshKey(hash);
      const record = await this.storage.get<RefreshTokenRecord>(key);
      if (!record || record.clientId !== clientId || record.expiresAt <= nowSeconds()) return oauthError("invalid_grant", 400);
      if (record.credentialVersion !== await this.currentCredentialVersion()) return oauthError("invalid_grant", 400);
      const resource = fields.get("resource") ?? record.resource;
      if (resource !== record.resource) return oauthError("invalid_grant", 400);
      const requested = parseScopes(fields.get("scope") ?? record.scopes.join(" "));
      if (!requested.every((scope) => record.scopes.includes(scope))) return oauthError("invalid_scope", 400);
      await this.storage.delete(key);
      return jsonResponse(await this.issueTokens(clientId, requested, record.resource, record.userId,
        record.browserOnlyAuthorizationVersion));
    }

    return oauthError("unsupported_grant_type", 400);
  }

  private async revoke(request: Request): Promise<Response> {
    const fields = new URLSearchParams(await request.text());
    const token = fields.get("token") ?? "";
    if (!token) return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });

    const claims = await this.verifyAccessToken(token).catch(() => null);
    if (claims) {
      await this.runOwnerAuthorityMutation(() =>
        this.storage.put(revokedAccessKey(claims.jti), { expiresAt: claims.exp } satisfies RevokedAccessRecord));
    } else {
      const hash = await sha256Base64Url(token);
      await this.storage.delete(refreshKey(hash));
    }
    return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
  }

  private async issueTokens(clientId: string, scopes: string[], resource: string, userId?: string,
    authorizedBrowserOnlyVersion?: string): Promise<Record<string, unknown>> {
    const now = nowSeconds();
    // An old pending authorization code or refresh cannot acquire a newer
    // epoch merely by being redeemed after rotation. Legacy credentials
    // still work for their existing non-B operations.
    const browserOnlyVersion = userId !== undefined && authorizedBrowserOnlyVersion !== undefined &&
      await readPinnedOwnerCredentialVersion(this.storage, userId) === authorizedBrowserOnlyVersion
      ? authorizedBrowserOnlyVersion : undefined;
    const claims: OwnerAccessClaims = {
      iss: this.config.publicBaseUrl.href,
      aud: resource,
      sub: userId ? `user:${userId}` : `owner:${clientId}`,
      scope: scopes.join(" "),
      client_id: clientId,
      owner_scope: "owner",
      ...(userId === undefined ? {} : { user_id: userId }),
      ...(browserOnlyVersion === undefined ? {} : { browser_only_credential_version: browserOnlyVersion }),
      iat: now,
      exp: now + this.config.accessTokenTtlSeconds,
      jti: crypto.randomUUID(),
    };
    const accessToken = await this.signAccessToken(claims);
    const refreshToken = `refresh-${randomToken()}`;
    const credentialVersion = await this.currentCredentialVersion();
    await this.storage.put(refreshKey(await sha256Base64Url(refreshToken)), {
      clientId,
      scopes: [...scopes],
      resource,
      expiresAt: now + this.config.refreshTokenTtlSeconds,
      ...(credentialVersion === undefined ? {} : { credentialVersion }),
      ...(userId === undefined ? {} : { userId }),
      ...(browserOnlyVersion === undefined ? {} : { browserOnlyAuthorizationVersion: browserOnlyVersion }),
    } satisfies RefreshTokenRecord);
    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: this.config.accessTokenTtlSeconds,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }

  private async signAccessToken(claims: OwnerAccessClaims): Promise<string> {
    const header = base64UrlText(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const payload = base64UrlText(JSON.stringify(claims));
    const signingInput = `${header}.${payload}`;
    const signature = new Uint8Array(await crypto.subtle.sign("HMAC", await this.hmacKey(), new TextEncoder().encode(signingInput)));
    return `${signingInput}.${base64UrlBytes(signature)}`;
  }

  private async verifyAccessToken(token: string, pinnedKey?: CryptoKey): Promise<OwnerAccessClaims> {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("invalid token");
    const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];
    const header = JSON.parse(decodeBase64UrlText(encodedHeader)) as unknown;
    const payload = JSON.parse(decodeBase64UrlText(encodedPayload)) as unknown;
    if (!isRecord(header) || header.alg !== "HS256" || header.typ !== "JWT" || !isOwnerClaims(payload)) throw new Error("invalid token");
    const valid = await crypto.subtle.verify(
      "HMAC",
      pinnedKey ?? await this.hmacKey(),
      toArrayBuffer(decodeBase64UrlBytes(encodedSignature)),
      new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
    );
    if (!valid || payload.iss !== this.config.publicBaseUrl.href || payload.aud !== this.mcpUrl.href || payload.owner_scope !== "owner") {
      throw new Error("invalid token");
    }
    return payload;
  }

  private hmacKey(): Promise<CryptoKey> {
    this.hmacKeyPromise ??= this.loadSigningKey();
    return this.hmacKeyPromise;
  }

  private async currentCredentialVersion(): Promise<string | undefined> {
    const stored = await this.storage.get<OwnerCredentialMaterial>(OWNER_CREDENTIAL_MATERIAL_KEY);
    return isOwnerCredentialMaterial(stored) ? stored.credentialVersion : undefined;
  }

  private async bumpCredentialVersion(): Promise<void> {
    const stored = await this.storage.get<OwnerCredentialMaterial>(OWNER_CREDENTIAL_MATERIAL_KEY);
    const material = stored ??
      (this.config.ownerSecret ? await deriveOwnerCredentialMaterial(this.config.ownerSecret) : undefined);
    if (!material || !isOwnerCredentialMaterial(material)) {
      throw new Error("Owner credential material is not configured.");
    }
    await this.storage.put(OWNER_CREDENTIAL_MATERIAL_KEY, {
      ...material,
      credentialVersion: crypto.randomUUID(),
    } satisfies OwnerCredentialMaterial);
  }

  private async loadSigningKey(): Promise<CryptoKey> {
    const stored = await this.storage.get<OwnerCredentialMaterial>(OWNER_CREDENTIAL_MATERIAL_KEY);
    const material = stored ?? (this.config.ownerSecret ? await deriveOwnerCredentialMaterial(this.config.ownerSecret) : undefined);
    if (!material || !isOwnerCredentialMaterial(material)) throw new Error("Owner credential material is not configured.");
    return crypto.subtle.importKey(
      "raw",
      toArrayBuffer(decodeBase64UrlBytes(material.signingKey)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
  }

  private async ownerSecretMatches(supplied: string): Promise<boolean> {
    const stored = await this.storage.get<OwnerCredentialMaterial>(OWNER_CREDENTIAL_MATERIAL_KEY);
    if (stored) {
      if (!isOwnerCredentialMaterial(stored)) return false;
      return constantTimeBase64UrlEquals(await sha256Base64Url(supplied), stored.ownerVerifierHash);
    }
    return this.config.ownerSecret !== undefined && constantTimeEquals(supplied, this.config.ownerSecret);
  }

  private redirectAllowed(value: string): boolean {
    let url: URL;
    try { url = new URL(value); } catch { return false; }
    if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return true;
    if (url.protocol === "https:" && url.hostname === "chatgpt.com") {
      const segments = url.pathname.split("/").filter(Boolean);
      return !url.username && !url.password && !url.search && !url.hash && segments.length === 3 && segments[0] === "connector" && segments[1] === "oauth" && Boolean(segments[2]);
    }
    return url.protocol === "https:" && url.hostname === this.config.publicBaseUrl.hostname && !url.username && !url.password;
  }

  private authorizationPage(client: OwnerClient, fields: URLSearchParams, passwordConfigured: boolean, error?: string): string {
    const hidden = [...fields.entries()]
      .filter(([name]) => !["owner_password", "owner_password_confirm", "owner_token", "user_name", "user_password", "user_password_confirm"].includes(name))
      .map(([name, value]) => `<input type="hidden" name="${htmlEscape(name)}" value="${htmlEscape(value)}">`)
      .join("\n");
    const credentialFields = passwordConfigured
      ? `<label>Access password<input name="owner_password" type="password" autocomplete="current-password" required></label>`
      : `<p>Access password is not configured. Run the administrative recovery flow.</p>`;
    const action = passwordConfigured ? `<button type="submit">Authorize</button>` : "";
    return `<!doctype html><html><body><main><h1>${htmlEscape(this.config.resourceName)}</h1><p>${htmlEscape(client.client_name ?? client.client_id)}</p>${error ? `<p>${htmlEscape(error)}</p>` : ""}<form method="post">${hidden}${credentialFields}${action}</form></main></body></html>`;
  }
}

function clientKey(clientId: string): string { return `owner:client:${clientId}`; }
function codeKey(hash: string): string { return `owner:code:${hash}`; }
function refreshKey(hash: string): string { return `owner:refresh:${hash}`; }
function revokedAccessKey(jti: string): string { return `owner:revoked:${jti}`; }
function nowSeconds(): number { return Math.floor(Date.now() / 1000); }
function randomToken(): string { const bytes = new Uint8Array(32); crypto.getRandomValues(bytes); return base64UrlBytes(bytes); }

async function constantTimeEquals(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256Bytes(left), sha256Bytes(right)]);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a[index]! ^ b[index]!;
  return difference === 0;
}
async function sha256Bytes(value: string): Promise<Uint8Array> { return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))); }
async function sha256Base64Url(value: string): Promise<string> { return base64UrlBytes(await sha256Bytes(value)); }
async function deriveOwnerCredentialMaterial(ownerSecret: string): Promise<OwnerCredentialMaterial> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(ownerSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signingBytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("mcp-edge-owner-signing-v1")));
  return { ownerVerifierHash: await sha256Base64Url(ownerSecret), signingKey: base64UrlBytes(signingBytes) };
}
function isOwnerCredentialMaterial(value: unknown): value is OwnerCredentialMaterial {
  return isRecord(value) && typeof value.ownerVerifierHash === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value.ownerVerifierHash) &&
    typeof value.signingKey === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value.signingKey) &&
    (value.credentialVersion === undefined || (typeof value.credentialVersion === "string" && value.credentialVersion.length > 0 && value.credentialVersion.length <= 64));
}
function constantTimeBase64UrlEquals(left: string, right: string): boolean {
  const a = decodeBase64UrlBytes(left);
  const b = decodeBase64UrlBytes(right);
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a[index]! ^ b[index]!;
  return difference === 0;
}
function base64UrlText(value: string): string { return base64UrlBytes(new TextEncoder().encode(value)); }
function base64UrlBytes(bytes: Uint8Array): string { let binary = ""; for (const byte of bytes) binary += String.fromCharCode(byte); return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, ""); }
function decodeBase64UrlText(value: string): string { return new TextDecoder().decode(decodeBase64UrlBytes(value)); }
function decodeBase64UrlBytes(value: string): Uint8Array { const normalized = value.replaceAll("-", "+").replaceAll("_", "/"); const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4); const binary = atob(padded); return Uint8Array.from(binary, (char) => char.charCodeAt(0)); }
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}function readStringArray(value: unknown, fallback: string[]): string[] { return value === undefined ? fallback : Array.isArray(value) && value.every((entry) => typeof entry === "string") ? [...value] : []; }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function isOwnerClaims(value: unknown): value is OwnerAccessClaims { return isRecord(value) && typeof value.iss === "string" && typeof value.aud === "string" && typeof value.sub === "string" && typeof value.scope === "string" && typeof value.client_id === "string" && value.owner_scope === "owner" && (value.user_id === undefined || (typeof value.user_id === "string" && /^usr_[0-9a-f-]{36}$/iu.test(value.user_id))) && typeof value.iat === "number" && typeof value.exp === "number" && typeof value.jti === "string"; }
function htmlEscape(value: string): string { return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;"); }
function jsonResponse(body: unknown, status = 200): Response { return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }); }
function htmlResponse(body: string, status = 200): Response { return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } }); }
function oauthError(error: string, status: number): Response { return jsonResponse({ error }, status); }