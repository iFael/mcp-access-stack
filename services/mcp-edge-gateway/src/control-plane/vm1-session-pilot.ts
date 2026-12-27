/** One observation only. No host transport, approval or maintenance entrypoint. */
import { readBearerToken } from "@mcp-access-stack/mcp-owner-auth";
import { decodeJwt } from "edge-browser-jose";
import { gatewayOwnerStorage, withFirstOwnerWriters } from "./gateway-owner-storage.js";
import { EdgeOwnerOAuth } from "./owner-oauth.js";
import { edgeOwnerSettings, type EdgeControlPlaneEnv } from "./runtime.js";
import { firstOwnerSession } from "./vm1-owner-session.js";

const issuer = "https://mcp-access-stack.rafaeldamasio77.workers.dev/";
const operationId = "6c163088-33eb-4f0a-bc73-38c0bd6e2e53";
const clientName = "VM1 - observacao sem troca - 6c163088";
const header = "x-mcp-vm1-observation";
const marker = operationId + ".";
const checks = 3;

// SHA-256 of ["vm1-observation-only-v1",repositoryId,operationId,"prepare",originSha,mainSha,3,90] in compact JSON.
// This is an observation plan. It is deliberately not a VM1 owner intent or an installable package.
const plan = {
  kind: "vm1-first-session-v2", repositoryId: "repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767",
  operationId, action: "prepare", originSha: "1e9cf46ad49287450d03ca697655e141abc89aed",
  mainSha: "419385503a9f9c47d8613d5ec183f94940d85564",
  intentSha256: "7ed081807a45d5a4b0be1c87538f40819d03c337df131cac533e91c1e05e9fe5",
};

function configured(env: EdgeControlPlaneEnv) {
  return env.MCP_EDGE_ENABLED === "true" && env.MCP_PUBLIC_BASE_URL === issuer && env.MCP_OWNER_OAUTH_SCOPES === "workspaces:read";
}

export const observationDenied = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
export const requestsObservation = (request: Request) => request.headers.has(header);

export function observationChallenge(request: Request, env: EdgeControlPlaneEnv) {
  const h = request.headers;
  const value = h.get(header) ?? "";
  if (!configured(env) || request.method !== "GET" || request.url !== issuer + "mcp" || request.body !== null ||
      h.get("upgrade")?.toLowerCase() !== "websocket" || !readBearerToken(h.get("authorization")) ||
      h.has("origin") || h.has("cookie") || h.has("sec-websocket-protocol") || request.signal.aborted ||
      !value.startsWith(marker) || value.length !== marker.length + 64) return;
  const nonce = value.slice(marker.length);
  if (/^[a-f0-9]+$/u.test(nonce) && nonce !== "0".repeat(64)) return nonce;
}

function nonce() {
  return [...crypto.getRandomValues(new Uint8Array(32))].map(n => n.toString(16).padStart(2, "0")).join("");
}

export function bindSessionPilot(ctx: DurableObjectState, env: EdgeControlPlaneEnv) {
  if (!configured(env)) return;
  let config;
  try { config = edgeOwnerSettings(env); } catch { return; }
  const raw = ctx.storage;
  const observer = firstOwnerSession(raw, config, { clientName, checks });
  const storage = withFirstOwnerWriters(raw, observer.storage, () => gatewayOwnerStorage(raw));
  // Resolve the subject and issue time from authenticated claims, never from request parameters.
  // Admission authenticates again together with the durable one-use marker.
  const identity = new EdgeOwnerOAuth({
    get: key => storage.get(key),
    async put() { throw new Error("Read only"); },
    async delete() { throw new Error("Read only"); },
  }, config);

  async function fetch(request: Request) {
    const challengeSha256 = observationChallenge(request, env);
    if (!challengeSha256) return observationDenied();
    let session: Awaited<ReturnType<typeof observer.open>> | undefined;
    try {
      const owner = await identity.authenticate(request);
      const token = readBearerToken(request.headers.get("authorization"));
      if (!token || owner.ownerScope !== "owner" || owner.scopes.length !== 1 ||
          owner.scopes[0] !== "workspaces:read") return observationDenied();
      const { iat } = decodeJwt(token);
      if (!iat || !Number.isSafeInteger(iat)) return observationDenied();
      const issuedAt = iat * 1000;
      const live = session = await observer.open(request, { ...plan, ownerId: owner.userId,
        challengeSha256, issuedAt, expiresAt: issuedAt + 90_000 });
      const response = new Response(null, { status: 101, webSocket: live.peer, headers: { "cache-control": "no-store" } });
      ctx.waitUntil((async () => {
        try {
          for (let sequence = 1; sequence <= checks; sequence++) {
            if (sequence > 1) await new Promise(resolve => setTimeout(resolve, 1000));
            if (!configured(env) || live.signal.aborted) return;
            await live.check(nonce(), sequence);
          }
        } catch { /* Loss, expiry or revocation: close without a completion frame. */ }
        finally { live.close(); }
      })());
      return response;
    } catch {
      session?.close();
      return observationDenied();
    }
  }
  return { storage, fetch };
}
