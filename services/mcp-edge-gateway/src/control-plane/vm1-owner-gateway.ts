/**
 * Import-only composition for one disposable actor. The Worker entrypoint
 * has no import, route, configuration or registration for this observer.
 */
import { McpSession, type EdgeGatewayEnv } from "../mcp-session.js";
import { withFirstOwnerWriters } from "./gateway-owner-storage.js";
import { edgeOwnerSettings } from "./runtime.js";
import { firstOwnerSession } from "./vm1-owner-session.js";

export function firstOwnerGateway(ctx: DurableObjectState, env: EdgeGatewayEnv) {
  const raw = ctx.storage;
  const observer = firstOwnerSession(raw, edgeOwnerSettings(env));
  const gateway = withFirstOwnerWriters(raw, observer.storage, () => new McpSession(ctx, env));
  return Object.freeze({ gateway, open: observer.open });
}
