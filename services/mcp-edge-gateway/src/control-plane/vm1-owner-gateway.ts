/**
 * Import-only fixture for a disposable actor and arbitrary test scopes.
 * The deployed pilot binds the writers directly and exposes only a fixed observation.
 */
import { McpSession, type EdgeGatewayEnv } from "../mcp-session.js";
import { withFirstOwnerWriters } from "./gateway-owner-storage.js";
import { edgeOwnerSettings } from "./runtime.js";
import { firstOwnerSession } from "./vm1-owner-session.js";
import { createOwnerTransport } from "./vm1-owner-transport.js";

export function firstOwnerGateway(ctx: DurableObjectState, env: EdgeGatewayEnv) {
  const raw = ctx.storage;
  const observer = firstOwnerSession(raw, edgeOwnerSettings(env));
  const transport = createOwnerTransport(observer);
  const gateway = withFirstOwnerWriters(raw, observer.storage, () =>
    new McpSession(ctx, env, undefined, undefined, undefined, transport));
  return Object.freeze({ gateway, open: observer.open, openTransport: transport.open });
}
