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
import { appPrefix, ownerPair } from "./vm1-owner-pair.js";
import { selectedDevice } from "./vm1-owner-device.js";
import { preparePhase, type OwnerPhase } from "./vm1-owner-phase.js";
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

type Selection = ReturnType<typeof preparePhase> | ReturnType<typeof ownerPair>;
function binding(ctx: DurableObjectState, selection: Selection) {
  const pair = "seen" in selection ? selection : undefined;
  return { selection, pair, device: selectedDevice(ctx, selection, !!pair) };
}

// One writer and one primary link. Every phase uses a new recipient socket,
// independent abort signals and a fresh, one-use agreement.
class PhaseGateway extends Gateway {
  readonly #observed = new WeakSet<WebSocket>();
  readonly #state: { current: ReturnType<typeof binding> } | undefined;

  constructor(ctx: DurableObjectState, env: EdgeGatewayEnv, initial?: Selection) {
    const state = initial && { current: binding(ctx, initial) };
    const raw = ctx.storage;
    const config = edgeOwnerSettings(env);
    const observer = firstOwnerSession(raw, config, undefined,
      state && ((...args) => state.current.device.verify(...args)),
      state && {
        get watch() { return state.current.device.waiting.watch; },
        stop() { state.current.device.waiting.stop(); },
      });
    const transport = createOwnerTransport(raw, observer, state ? {
      get signal() { return state.current.device.signal; },
      ready: runtime => state.current.selection.ready(runtime),
      stop() { state.current.selection.stop(); },
      ...(state.current.pair ? {
        presented: (...args: Parameters<ReturnType<typeof ownerPair>["presented"]>) =>
          state.current.pair?.presented(...args),
        afterStop() {
          const previous = state.current.pair?.previousPhase();
          if (previous) return () => { state.current = binding(ctx, ownerPair(previous)); };
        },
      } : {}),
      async wait(key) {
        const { device, pair, selection } = state.current;
        return await device.pin(pair?.marker()) && selection.wait(key);
      },
    } : { signal: AbortSignal.abort(), ready: () => false, wait: () => false, stop() {} });
    const finish = claimFirstOwnerWriters(raw, observer.storage, transport);
    try {
      super(ctx, env);
    } finally {
      if (!finish()) throw new Error("VM1 observation unavailable");
    }
    this.#state = state;
    const identity = new EdgeOwnerOAuth({
      get: key => observer.storage.get(key),
      async put() { throw new Error("Read only"); },
      async delete() { throw new Error("Read only"); },
    }, config);
    upgrades.set(this, async request => {
      const fields = proposal(request, env);
      if (!fields || !state || state.current.device.signal.aborted) return observationDenied();
      const { device, selection } = state.current;
      let session: Awaited<ReturnType<typeof transport.match>> | undefined;
      try {
        const proof = new Request(request.url, { signal: AbortSignal.any([request.signal, device.signal]),
          headers: { authorization: fields.authorization, upgrade: "websocket" } });
        session = await transport.match(proof, async () => {
          const owner = await identity.authenticate(proof);
          if (owner.ownerScope !== "owner" || owner.scopes.length !== 1 ||
              owner.scopes[0] !== "workspaces:read" || !owner.userId) throw new Error("Unavailable");
          const pin = await firstOwnerPin(fields.value, owner.userId);
          if (owner.userId !== selection.ownerId || !selection.matches(pin.input)) throw new Error("Unavailable");
          return pin;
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
    if (this.#state && new URL(request.url).pathname === "/companion") {
      return this.#state.current.device.accept(
        request,
        () => super.fetch(request),
        issuer + "companion",
        this.#observed,
      );
    }
    return super.fetch(request);
  }

  override webSocketMessage(socket:WebSocket,message:string | ArrayBuffer) {
    const current = this.#state?.current;
    if (current?.pair && typeof message === "string" && message.startsWith(appPrefix)) {
      current.pair.seen(message, current.device.identify(socket));
      if (!current.device.capture(socket)) current.pair.stop();
      return;
    }
    super.webSocketMessage(socket,message);
  }

  override webSocketClose(socket: WebSocket, code: number, reason: string, clean: boolean) {
    this.#state?.current.device.closed(socket);
    super.webSocketClose(socket, code, reason, clean);
    if (this.#observed.delete(socket) && code === 1000 && socket.readyState === WebSocket.CLOSING) {
      try {
        socket.close(1000);
      } catch {
        /* The peer is already gone. */
      }
    }
  }

  override webSocketError(socket: WebSocket, error: unknown) {
    this.#state?.current.device.closed(socket);
    super.webSocketError(socket, error);
  }
}

// Cloudflare calls only (ctx, env). Without a prior in-process selection the
// alternate entry cannot negotiate a phase or fall back to the historical pilot.
export class McpSession extends PhaseGateway {
  constructor(ctx: DurableObjectState, env: EdgeGatewayEnv) { super(ctx, env); }
}

export class PairedSession extends PhaseGateway {
  constructor(ctx: DurableObjectState, env: EdgeGatewayEnv) {
    const pair = ownerPair();
    if (
      ctx.getWebSockets("connector").length ||
      ctx.getWebSockets("companion").length ||
      !ctx.id.equals(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME))
    )
      pair.stop();
    super(ctx, env, pair);
  }
}

export function forOwnerPhase(input: OwnerPhase): typeof McpSession {
  const phase = preparePhase(input);
  let claimed = false;
  return class extends PhaseGateway {
    constructor(ctx: DurableObjectState, env: EdgeGatewayEnv) {
      if (claimed || ctx.getWebSockets("connector").length || ctx.getWebSockets("companion").length ||
          !ctx.id.equals(env.MCP_SESSION.idFromName(EDGE_SESSION_NAME))) phase.stop();
      claimed = true;
      super(ctx, env, phase);
    }
  };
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
