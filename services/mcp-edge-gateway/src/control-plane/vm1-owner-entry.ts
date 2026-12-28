/**
 * Alternate entry for isolated qualification only. Never registered by index.ts.
 * Use the existing singleton, header, bearer and connector. No activation route.
 */
import { readBearerToken } from "@mcp-access-stack/mcp-owner-auth";
import ordinary, { McpSession as Gateway } from "../index.js";
import type { EdgeGatewayEnv } from "../mcp-session.js";
import { EDGE_SESSION_NAME } from "../protocol.js";
import { claimFirstOwnerWriters } from "./gateway-owner-storage.js";
import { EdgeOwnerOAuth } from "./owner-oauth.js";
import { edgeOwnerSettings } from "./runtime.js";
import { firstOwnerPin, firstOwnerProposal, firstOwnerSession } from "./vm1-owner-session.js";
import { selectedDevice, type OwnerDevice } from "./vm1-owner-device.js";
import { createOwnerTransport } from "./vm1-owner-transport.js";
import { observationDenied, requestsObservation } from "./vm1-session-pilot.js";

export { Vm2LaunchAuthority } from "../index.js";

const issuer = "https://mcp-access-stack.rafaeldamasio77.workers.dev/";
const upgrades = new WeakMap<Gateway, (request: Request) => Promise<Response>>();

function proposal(request: Request, env: EdgeGatewayEnv) {
  const headers = request.headers;
  const authorization = headers.get("authorization");
  const value = headers.get("x-mcp-vm1-observation") ?? "";
  if (env.MCP_EDGE_ENABLED !== "true" || env.MCP_PUBLIC_BASE_URL !== issuer ||
      env.MCP_OWNER_OAUTH_SCOPES !== "workspaces:read" || request.method !== "GET" ||
      request.url !== issuer + "mcp" || request.body !== null || request.signal.aborted ||
      headers.get("upgrade")?.toLowerCase() !== "websocket" || headers.has("origin") ||
      headers.has("cookie") || headers.has("sec-websocket-protocol") ||
      !authorization || authorization.length > 8192 || !readBearerToken(authorization) ||
      /[,\r\n]/u.test(authorization) || value.length > 320) return;
  try {
    firstOwnerProposal(value);
    return { authorization, value };
  } catch { return; }
}

// Keep the inherited connector and RPC surface on the one writer-bound
// gateway. The actor never exports the storage, reader or opening capability.
export class McpSession extends Gateway {
  readonly #device: ReturnType<typeof selectedDevice> | undefined;

  constructor(ctx: DurableObjectState, env: EdgeGatewayEnv, selection?: OwnerDevice) {
    const raw = ctx.storage;
    const config = edgeOwnerSettings(env);
    const device = selection && selectedDevice(ctx, selection);
    const observer = firstOwnerSession(raw, config, undefined, device?.verify);
    const transport = createOwnerTransport(raw, observer);
    const finish = claimFirstOwnerWriters(raw, observer.storage, transport);
    try {
      super(ctx, env);
    } finally {
      if (!finish()) throw new Error("VM1 observation unavailable");
    }
    this.#device = device;
    const identity = new EdgeOwnerOAuth({
      get: key => observer.storage.get(key),
      async put() { throw new Error("Read only"); },
      async delete() { throw new Error("Read only"); },
    }, config);
    upgrades.set(this, async request => {
      const fields = proposal(request, env);
      if (!fields || !device || device.signal.aborted) return observationDenied();
      let session: Awaited<ReturnType<typeof transport.match>> | undefined;
      try {
        const proof = new Request(request.url, { signal: AbortSignal.any([request.signal, device.signal]),
          headers: { authorization: fields.authorization, upgrade: "websocket" } });
        session = await transport.match(proof, async () => {
          const owner = await identity.authenticate(proof);
          if (owner.ownerScope !== "owner" || owner.scopes.length !== 1 ||
              owner.scopes[0] !== "workspaces:read" || !owner.userId) throw new Error("Unavailable");
          return firstOwnerPin(fields.value, owner.userId);
        });
        if (request.signal.aborted || session.signal.aborted) throw new Error("Unavailable");
        return new Response(null, { status: 101, webSocket: session.peer, headers: { "cache-control": "no-store" } });
      } catch {
        session?.close();
        return observationDenied();
      }
    });
  }

  override async fetch(request: Request) {
    if (requestsObservation(request)) return upgrades.get(this)?.(request) ?? observationDenied();
    if (this.#device && new URL(request.url).pathname === "/companion") {
      return this.#device.accept(request, () => super.fetch(request), issuer + "companion");
    }
    return super.fetch(request);
  }

  override webSocketClose(socket: WebSocket, code: number, reason: string, clean: boolean) {
    this.#device?.closed(socket);
    super.webSocketClose(socket, code, reason, clean);
  }

  override webSocketError(socket: WebSocket, error: unknown) {
    this.#device?.closed(socket);
    super.webSocketError(socket, error);
  }
}

export default {
  async fetch(request: Request, env: EdgeGatewayEnv): Promise<Response> {
    if (!requestsObservation(request)) return ordinary.fetch(request, env);
    if (!proposal(request, env)) return observationDenied();
    try {
      return await env.MCP_SESSION.get(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME)).fetch(request);
    } catch { return observationDenied(); }
  },
} satisfies ExportedHandler<EdgeGatewayEnv>;
