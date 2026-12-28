import { COMPANION_PROTOCOL_VERSION } from "@mcp-access-stack/edge-protocol";
import { readBearerToken, readPinnedOwnerCredentialVersion } from "@mcp-access-stack/mcp-owner-auth";
import { decodeJwt } from "edge-browser-jose";
import { currentFirstOwner, firstOwnerReader, pilotClientName } from "./vm1-owner-session.js";
import { EdgeAccountStore, type AccountStorage } from "./account-store.js";

// Supplied only by trusted in-process composition. Neither the connector nor
// the request selects a device. The registered worker has no such composition.
export type OwnerDevice = Readonly<{
  ownerId: string;
  clientId: string;
  deviceId: string;
  signal: AbortSignal;
}>;

export function selectedDevice(ctx: DurableObjectState, selection: OwnerDevice) {
  const { ownerId, clientId, deviceId, signal } = selection;
  const lost = new AbortController();
  const lifetime = AbortSignal.any([signal, lost.signal]);
  const waiting = { watch: new Set<string>(), stop: () => lost.abort() };
  const accepted = new WeakMap<WebSocket, { client: string; epoch: string; revocationSlot: string; expires: number }>();
  let source: WebSocket | undefined, receipt: string | undefined;
  let generation = 0, pending = 0;
  lifetime.addEventListener("abort", () => {
    waiting.watch.clear();
    if (source) accepted.delete(source);
    source = receipt = undefined;
  }, { once: true });

  // Associate only an unambiguous, newly accepted socket with the *same*
  // bearer authenticated by the inherited gateway. Never resume an attachment.
  async function accept(request: Request, upgrade: () => Promise<Response>, url: string) {
    if (lifetime.aborted) return upgrade();
    const started = ++generation;
    const before = new Set(ctx.getWebSockets("companion"));
    const exclusive = ++pending === 1;
    try {
      const response = await upgrade();
      if (response.status === 101 && exclusive && started === generation && !lifetime.aborted &&
          request.url === url && request.method === "GET" && !request.signal.aborted &&
          !request.headers.has("origin") && !request.headers.has("cookie") &&
          !request.headers.has("sec-websocket-protocol")) {
        try {
          const fresh = ctx.getWebSockets("companion").filter(socket => !before.has(socket));
          const token = readBearerToken(request.headers.get("authorization"));
          if (fresh.length === 1 && fresh[0] && token && token.length <= 8185) {
            const c = decodeJwt(token);
            if (c.client_id === clientId && c.user_id === ownerId && c.sub === "user:" + ownerId &&
                c.owner_scope === "owner" && c.scope === "workspaces:read" &&
                typeof c.exp === "number" && Number.isSafeInteger(c.exp * 1000) &&
                typeof c.jti === "string" && c.jti.length === 36) {
              const epoch = await readPinnedOwnerCredentialVersion(ctx.storage, ownerId);
              if (epoch && !lifetime.aborted && started === generation && fresh[0].readyState === WebSocket.OPEN) {
                accepted.set(fresh[0], { client: clientId, epoch, revocationSlot: "owner:revoked:" + c.jti, expires: c.exp * 1000 });
              }
            }
          }
        } catch { /* An ineligible observer cannot change the ordinary upgrade. */ }
      }
      return response;
    } finally { pending--; }
  }

  function capture() {
    const active = ctx.getWebSockets("companion").filter(socket => {
      const a = socket.deserializeAttachment();
      return socket.readyState === WebSocket.OPEN && a?.role === "companion" && a.ready === true &&
        a.protocolVersion === COMPANION_PROTOCOL_VERSION && a.userId === ownerId && a.deviceId === deviceId;
    });
    const socket = active[0], captured = socket && accepted.get(socket);
    const current = socket?.deserializeAttachment()?.receiptConnectionId;
    if (lifetime.aborted || active.length !== 1 || !socket || !captured || typeof current !== "string" ||
        Date.now() >= captured.expires || current.length !== 36 || (source && (source !== socket || current !== receipt))) return;
    source = socket;
    receipt = current;
    return captured;
  }

  async function verify(view: AccountStorage, owner: string,
    grant: Readonly<{ client: string; epoch: string; revocationSlot: string }>) {
    const device = await new EdgeAccountStore(view, true).getActiveDeviceForUser(ownerId, deviceId);
    const captured = capture();
    if (owner !== ownerId || grant.client !== clientId || device?.id !== deviceId || !captured ||
        captured.revocationSlot !== grant.revocationSlot || captured.epoch !== grant.epoch)
      throw new Error("VM1 observation unavailable");
  }

  async function pin() {
    const grant = capture();
    if (!grant) return false;
    await ctx.storage.transaction(async tx => {
      const view = firstOwnerReader(tx, waiting.watch);
      await currentFirstOwner(view, ownerId, grant);
      const client = await view.get<{ client_name?: string }>("owner:client:" + clientId);
      if (!client || client.client_name === pilotClientName) throw new Error("VM1 observation unavailable");
      await verify(view, ownerId, grant);
    });
    return capture() === grant;
  }

  function closed(socket: WebSocket) {
    accepted.delete(socket);
    if (source === socket) lost.abort();
  }
  return Object.freeze({ accept, verify, closed, pin, waiting, signal: lifetime });
}
