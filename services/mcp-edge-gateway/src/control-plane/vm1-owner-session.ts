/**
 * First-update observer. Only the fixed pilot has a registered handler.
 * The parent owns the connection and must mediate ALL account and OAuth
 * writes through one instance in the same transactional actor. An observation
 * alone cannot grant an approval, hold a host fence or authorize an effect.
 */
import { readBearerToken, readPinnedOwnerCredentialVersion } from "@mcp-access-stack/mcp-owner-auth";
import { decodeJwt } from "edge-browser-jose";
import { EdgeAccountStore, type AccountStorage } from "./account-store.js";
import { EdgeOwnerOAuth, type EdgeOwnerOAuthConfig } from "./owner-oauth.js";

type AtomicStorage = AccountStorage & {
  transaction<T>(fn: (tx: AccountStorage) => Promise<T>): Promise<T>;
};
const repository = "repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767";
const project = "mcp-access-stack";
const legacy = "1e9cf46ad49287450d03ca697655e141abc89aed";
export const pilotOperationId = "6c163088-33eb-4f0a-bc73-38c0bd6e2e53";
export const pilotClientName = "VM1 - observacao sem troca - 6c163088";
const prefix = "vm1:first-owner:v1:";
const liveMs = 10_000;
const unavailable = () => new Error("First VM1 owner session unavailable");
function ensure(value: unknown): asserts value {
  if (!value) throw unavailable();
}
function uuid(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
}
function hex(value: unknown, length = 64): value is string {
  return typeof value === "string" && value.length === length && /^[0-9a-f]+$/u.test(value) && value !== "0".repeat(length);
}
function positive(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function scopeFor(input: unknown) {
  ensure(input && typeof input === "object" && Object.getPrototypeOf(input) === Object.prototype);
  const names = ["kind", "repositoryId", "ownerId", "operationId", "action", "originSha", "mainSha",
    "intentSha256", "challengeSha256", "issuedAt", "expiresAt"];
  ensure(Reflect.ownKeys(input).length === names.length);
  const values = names.map(key => {
    const d = Object.getOwnPropertyDescriptor(input, key);
    ensure(d?.enumerable && Object.hasOwn(d, "value"));
    return d.value as unknown;
  });
  const [kind, repositoryId, ownerId, operation, action, origin, head, intent, challenge, issued, expires] = values;
  ensure(kind === "vm1-first-session-v2" && repositoryId === repository &&
    typeof ownerId === "string" && ownerId.startsWith("usr_") && uuid(ownerId.slice(4)) &&
    uuid(operation) && (action === "prepare" || action === "activate" || action === "revert") &&
    origin === legacy && hex(head, 40) && head !== legacy && hex(intent) && hex(challenge) &&
    positive(issued) && positive(expires) && issued < expires && expires - issued <= 1_800_000);
  // Fixed array order, independent of transport field order. Only ASCII primitives.
  return { marker: prefix + operation + ":" + action, operation, ownerId, issued, expires,
    bytes: new TextEncoder().encode(JSON.stringify(values)) };
}

// The external owner can echo only the variable fields. The repository and
// predecessor are local constants. Authentication supplies the actual owner.
export function firstOwnerProposal(value: string) {
  const [tag, operationId, action, mainSha, intentSha256, challengeSha256, issued, until, attempt, ...extra] = value.split(".");
  ensure(tag === "first-v2" && !extra.length && issued && until && uuid(attempt) &&
    /^[1-9][0-9]{12}$/u.test(issued) && /^[1-9][0-9]{12}$/u.test(until) && operationId !== pilotOperationId);
  const issuedAt = Number(issued), expiresAt = Number(until), now = Date.now();
  ensure(uuid(operationId) && (action === "prepare" || action === "activate" || action === "revert") &&
    hex(mainSha, 40) && mainSha !== legacy && hex(intentSha256) && hex(challengeSha256) &&
    issuedAt <= now && now < expiresAt && expiresAt - issuedAt <= 1_800_000);
  return { operationId, action, mainSha, intentSha256, challengeSha256, issuedAt, expiresAt, attempt };
}

async function hashScope(bytes: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, "0")).join("");
}

export async function firstOwnerPin(value: string, ownerId: string) {
  const { attempt, ...fields } = firstOwnerProposal(value);
  const input = Object.freeze({ kind: "vm1-first-session-v2", repositoryId: repository, ownerId,
    originSha: legacy, ...fields });
  const { bytes } = scopeFor(input);
  return { input, digest: await hashScope(bytes), attempt };
}

type Pin = { epoch: string; client: string; revocationSlot: string; expires: number };
type DeviceCheck = (view: AccountStorage, owner: string, grant: Readonly<Pin>) => Promise<void>;
async function current(view: AccountStorage, owner: string, pin: Pin) {
  const client = await view.get<{ client_id: string }>("owner:client:" + pin.client);
  ensure(client?.client_id === pin.client && await view.get(pin.revocationSlot) === undefined &&
    await readPinnedOwnerCredentialVersion(view, owner) === pin.epoch);
  const accounts = new EdgeAccountStore(view, true);
  const users = await accounts.listUsers();
  const access = await accounts.getRepositoryForUser(owner, repository);
  ensure(users.length === 1 && users[0]?.id === owner && access?.role === "owner" &&
    access.repository.ownerUserId === owner && access.repository.id === repository &&
    access.repository.name === project && access.repository.normalizedName === project);
}

async function authenticate(view: AccountStorage, config: EdgeOwnerOAuthConfig, request: Request, owner: string): Promise<Pin> {
  const epoch = await readPinnedOwnerCredentialVersion(view, owner);
  ensure(epoch);
  const token = readBearerToken(request.headers.get("authorization"));
  ensure(token);
  const principal = await new EdgeOwnerOAuth(view, config).authenticate(request);
  ensure(principal.ownerScope === "owner" && principal.userId === owner &&
    principal.subject === "user:" + owner && principal.scopes.includes("workspaces:read"));
  // Only inspect the very same token after the project's signature, issuer,
  // resource and owner checks. Do not retain it in the observation.
  const claims = decodeJwt(token);
  ensure(claims.sub === principal.subject && claims.user_id === owner && uuid(claims.jti) &&
    typeof claims.client_id === "string" && claims.client_id.startsWith("mcp-") && uuid(claims.client_id.slice(4)) &&
    positive(claims.iat) && positive(claims.exp) && positive(claims.exp * 1000) &&
    claims.iat * 1000 <= Date.now() && Date.now() < claims.exp * 1000);
  const pin = { epoch, client: claims.client_id, revocationSlot: "owner:revoked:" + claims.jti, expires: claims.exp * 1000 };
  await current(view, owner, pin);
  return pin;
}

function observation(signal: AbortSignal, marker: string, transport?: AbortSignal) {
  const controller = new AbortController();
  const watch = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stop() {
    signal.removeEventListener("abort", stop);
    transport?.removeEventListener("abort", stop);
    clearTimeout(timer);
    controller.abort();
  }
  function live() {
    ensure(!signal.aborted && !transport?.aborted && !controller.signal.aborted);
  }
  function arm(until: number) {
    live();
    const remaining = until - Date.now();
    ensure(remaining > 0);
    timer = setTimeout(stop, remaining);
  }
  signal.addEventListener("abort", stop, { once: true });
  transport?.addEventListener("abort", stop, { once: true });
  return { marker, watch, stop, live, arm, id: crypto.randomUUID(), signal: controller.signal };
}
type Observation = ReturnType<typeof observation>;

function reader(tx: AccountStorage, watch: Set<string>): AccountStorage {
  return {
    get<T>(key: string) { watch.add(key); return tx.get<T>(key); },
    async put() { throw unavailable(); },
    async delete() { throw unavailable(); },
  };
}

export { current as currentFirstOwner, reader as firstOwnerReader };

// Only the original authenticated upgrade may receive the client endpoint.
// A request signal alone can remain open after a client has disappeared.
function ownerConnection(active: Observation, scope: string) {
  const { 0: peer, 1: socket } = new WebSocketPair();
  let pending: { expected: string; finish: () => void } | undefined;
  const live = () => { active.live(); ensure(socket.readyState === 1); };
  active.signal.addEventListener("abort", () => {
    pending = undefined;
    try { socket.close(1000); } catch { /* Already disconnected. */ }
  }, { once: true });
  socket.addEventListener("close", active.stop);
  socket.addEventListener("error", active.stop);
  socket.addEventListener("message", event => {
    if (!pending || socket.readyState !== 1 || event.data !== pending.expected) return active.stop();
    const { finish } = pending;
    pending = undefined;
    finish();
  });
  socket.accept();
  live();

  async function confirm(sequence: number) {
    live();
    ensure(!pending);
    const random = crypto.getRandomValues(new Uint8Array(32));
    const nonce = [...random].map(n => n.toString(16).padStart(2, "0")).join("");
    const fields = [active.id, scope, sequence, nonce];
    await new Promise<void>(finish => {
      pending = { expected: JSON.stringify(["vm1-owner-ack-v1", ...fields]), finish };
      socket.send(JSON.stringify(["vm1-owner-probe-v1", ...fields]));
    });
    live();
  }
  function observed(sequence: number) {
    live();
    socket.send(JSON.stringify(["vm1-owner-observed-v1", active.id, scope, sequence, false]));
  }
  return { peer, live, confirm, observed };
}

// Cover storage as well as the client's reply. A delayed operation may
// finish later but cannot restore the observation or emit another frame.
async function bounded<T>(active: Observation, verify: () => Promise<T>, limit = liveMs) {
  active.live();
  const lost = Promise.withResolvers<never>();
  const onAbort = () => lost.reject(unavailable());
  active.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(active.stop, limit);
  try { return await Promise.race([lost.promise, verify()]); }
  finally {
    clearTimeout(timer);
    active.signal.removeEventListener("abort", onAbort);
  }
}

function session(raw: AtomicStorage, active: Observation, owner: string, pin: Pin, scopeSha256: string, started: number,
  reportAfter?: number, device?: DeviceCheck) {
  let last = started;
  let busy = false;
  const challenges = new Set<string>();
  active.arm(pin.expires);
  const client = ownerConnection(active, scopeSha256);
  const verify = () => raw.transaction(async tx => {
    ensure(await tx.get(active.marker) === active.id);
    const view = reader(tx, active.watch);
    await current(view, owner, pin);
    if (device) await device(view, owner, pin);
  });
  return Object.freeze({
    peer: client.peer,
    observationId: active.id,
    sessionExpiresAt: pin.expires,
    signal: active.signal,
    close: active.stop,
    async check(challenge: string, sequence: number) {
      try {
        active.live();
        const start = Date.now();
        ensure(!busy && last <= start && start < pin.expires && hex(challenge) && !challenges.has(challenge) &&
          sequence === challenges.size + 1 && sequence <= 65_536);
        busy = true;
        challenges.add(challenge);
        await bounded(active, async () => {
          await verify();
          await client.confirm(sequence);
          await verify();
        });
        client.live();
        const issuedAt = Date.now();
        ensure(start <= issuedAt && issuedAt < pin.expires && issuedAt - start < liveMs);
        if (sequence === reportAfter) client.observed(sequence);
        last = issuedAt;
        busy = false;
        return Object.freeze({ kind: "vm1-first-session-check-v2", observationId: active.id, scopeSha256,
          challenge, sequence, issuedAt, sessionExpiresAt: pin.expires, active: true, authorizes: false });
      } catch {
        active.stop();
        throw unavailable();
      }
    },
  });
}

async function verifyPilotClient(tx: AccountStorage, pin: Pin, name: string, issued: number) {
  const client = await tx.get<{ client_name?: unknown; client_id_issued_at?: unknown; redirect_uris?: unknown;
    token_endpoint_auth_method?: unknown }>("owner:client:" + pin.client);
  ensure(client?.client_name === name && client.token_endpoint_auth_method === "none" &&
    positive(client.client_id_issued_at) && client.client_id_issued_at * 1000 <= issued &&
    issued - client.client_id_issued_at * 1000 < 300_000 &&
    Array.isArray(client.redirect_uris) && client.redirect_uris.length === 1);
  const uri: unknown = client.redirect_uris[0];
  ensure(typeof uri === "string");
  const port = new URL(uri).port;
  ensure(Number(port) >= 1024 && uri === "http://127.0.0.1:" + port + "/callback");
}

/** Instantiate once per authority actor. Never expose storage or open to callers. */
export function firstOwnerSession(raw: AtomicStorage, trusted: EdgeOwnerOAuthConfig,
  pilot?: Readonly<{ clientName: string; checks: number }>, device?: DeviceCheck,
  waiting?: Pick<Observation, "watch" | "stop">) {
  const publicBaseUrl = new URL(trusted.publicBaseUrl.href);
  ensure(publicBaseUrl.protocol === "https:" && publicBaseUrl.href === publicBaseUrl.origin + "/" &&
    trusted.mcpPath === "/mcp" && trusted.scopes.includes("workspaces:read"));
  const config: EdgeOwnerOAuthConfig = { publicBaseUrl, mcpPath: trusted.mcpPath, scopes: ["workspaces:read"],
    resourceName: trusted.resourceName, accessTokenTtlSeconds: trusted.accessTokenTtlSeconds,
    refreshTokenTtlSeconds: trusted.refreshTokenTtlSeconds };
  let active: Observation | undefined;

  // Record invalidation in the transaction that changes a dependency. A
  // restored value cannot mask a committed withdrawal. Rollbacks have no effect.
  async function transaction<T>(fn: (tx: AccountStorage) => Promise<T>) {
    const { value, affected } = await raw.transaction(async tx => {
      const writes = new Set<string>();
      function touch(key: string) {
        ensure(!key.startsWith(prefix));
        writes.add(key);
      }
      const value = await fn({
        get: key => tx.get(key),
        put(key, v) { touch(key); return tx.put(key, v); },
        delete(key) { touch(key); return tx.delete(key); },
      });
      const affected = active && !active.signal.aborted && [...writes].some(key => active?.watch.has(key)) ? active : undefined;
      if (affected) await tx.put(affected.marker, false);
      // Before opening, withdraw the pending delivery on commit only. There
      // is no phase marker yet and a rollback cannot invalidate the wait.
      const pending = waiting && [...writes].some(key => waiting.watch.has(key)) ? waiting : undefined;
      return { value, affected: affected ?? pending };
    });
    affected?.stop();
    return value;
  }
  const storage: AtomicStorage = {
    get: key => raw.get(key),
    put: (key, value) => transaction(tx => tx.put(key, value)),
    delete: key => transaction(tx => tx.delete(key)),
    transaction,
  };

  async function open(request: Request, input: unknown,
    binding?: Readonly<{ scope: string; until: number; signal: AbortSignal }>) {
    let next: Observation | undefined;
    try {
      ensure(!active || active.signal.aborted);
      const scope = scopeFor(input);
      // Historical observation IDs cannot be repurposed for another action,
      // even if that action's durable marker has never existed.
      ensure((scope.operation === pilotOperationId) === (pilot !== undefined));
      const started = Date.now();
      ensure(typeof WebSocketPair === "function" && request.method === "GET" &&
        request.headers.get("upgrade")?.toLowerCase() === "websocket" &&
        scope.issued <= started && started < scope.expires && !request.signal.aborted &&
        request.url === new URL(config.mcpPath, publicBaseUrl).href);
      const snapshot = new Request(request.url, { headers: { authorization: request.headers.get("authorization") ?? "" } });
      ensure(!binding || (!pilot && binding.until === scope.expires && !binding.signal.aborted));
      const obs = observation(request.signal, scope.marker, binding?.signal);
      active = next = obs;
      const { scopeSha256, pin } = await bounded(obs, async () => {
        const scopeSha256 = await hashScope(scope.bytes);
        // A mismatched local pin must not consume a legitimate phase.
        ensure(!binding || scopeSha256 === binding.scope);
        const pin = await raw.transaction(async tx => {
          obs.live();
          ensure(await tx.get(scope.marker) === undefined);
          const view = reader(tx, obs.watch);
          const result = await authenticate(view, config, snapshot, scope.ownerId);
          if (pilot) await verifyPilotClient(view, result, pilot.clientName, scope.issued);
          if (binding) {
            const client = await view.get<{ client_name?: unknown }>("owner:client:" + result.client);
            ensure(client && client.client_name !== pilotClientName);
            if (device) await device(view, scope.ownerId, result);
          }
          obs.live();
          ensure(Date.now() < Math.min(scope.expires, result.expires));
          await tx.put(scope.marker, obs.id);
          return { ...result, expires: Math.min(result.expires, scope.expires) };
        });
        return { scopeSha256, pin };
      }, Math.min(liveMs, scope.expires - started));
      const end = Date.now();
      ensure(started <= end && end - started < liveMs && end < pin.expires);
      return session(raw, obs, scope.ownerId, pin, scopeSha256, end, pilot?.checks, binding ? device : undefined);
    } catch {
      next?.stop();
      throw unavailable();
    }
  }
  return Object.freeze({ storage, open });
}

export { prefix as firstOwnerMarkerPrefix };
