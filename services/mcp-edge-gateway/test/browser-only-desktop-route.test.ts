import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { handleBrowserOnlyDesktopSetup, readBrowserOnlyDesktopSocketScope, serveBrowserOnlyDesktopSocket,
  type BrowserOnlyDesktopRoutePorts } from "../src/control-plane/browser-only-desktop-route.js";
import type { DesktopControlSnapshot } from "../src/control-plane/browser-only-desktop-control.js";

const origin = "https://edge.example";
const id = "c7ec3885-e60c-4077-aaed-b23bf79b8c7c";
const baseScope = { tabId: id, runtimeId: "rt_" + id, browserEpoch: id, taskId: "task-" + id };
const pagePath = "/viewer/runtime/" + [baseScope.runtimeId, baseScope.browserEpoch, baseScope.taskId, baseScope.tabId].join("/");
const endpoint = pagePath + "/desktop";
const snapshot = {
  ...baseScope, origin, expiresAtMs: Date.now() + 60_000, ownerUserId: "usr_owner", clientId: "client-owner",
  credentialVersion: "v1", registrationId: "brg_registration", slotRevision: 1, serverKeyFingerprint: "a".repeat(64),
  sitePolicyRevision: 2, operationId: id, attemptId: "bca_" + id, sessionId: id, siteId: "permitted",
  originSha256: "b".repeat(64), connectionGeneration: 3, selectionRevision: 4, leaseExpiresAtMs: Date.now() + 15_000,
} satisfies DesktopControlSnapshot;

class Socket {
  accepted = false;
  closed = false;
  private readonly listeners = new Map<string, (event: MessageEvent) => void | Promise<void>>();
  readonly sent: string[] = [];
  accept() { this.accepted = true; }
  close() { this.closed = true; }
  send(payload: string) { this.sent.push(payload); }
  addEventListener(event: string, listener: (event: MessageEvent) => void | Promise<void>) {
    this.listeners.set(event, listener);
  }
  end() { void this.listeners.get("close")?.({} as MessageEvent); }
  async input(value: unknown) { await this.listeners.get("message")?.({ data: JSON.stringify(value) } as MessageEvent); }
}
// Accepted sockets arm an expiry timer; close them so no test leaves it running.
const sockets: Socket[] = [];
afterEach(() => { for (const socket of sockets.splice(0)) socket.end(); });

function fixture(authorized = true, enabled = true, nativeProvider = false) {
  const socket = new Socket();
  sockets.push(socket);
  const forward = jest.fn<BrowserOnlyDesktopRoutePorts["forward"]>(async () => "applied");
  const beginControl = jest.fn(async () => ({ id, statement: "fixture proof", expiresAtMs: Date.now() + 60_000 }));
  const confirmControl = jest.fn(async () => authorized);
  const closeConnection = jest.fn();
  const release = jest.fn();
  const beginPairing = jest.fn(async () => ({ id, statement: "fixture pair", expiresAtMs: Date.now() + 60_000, nextRevision: 1 }));
  const confirmPairing = jest.fn(async () => authorized);
  const revoke = jest.fn(async () => authorized);
  const ports: BrowserOnlyDesktopRoutePorts = {
    origin, enabled: () => enabled,
    canWatch: async () => authorized,
    register: () => release,
    authority: {
      beginControl, confirmControl, closeConnection, beginPairing, confirmPairing, revoke,
      controlFrameDigestRequired: () => authorized ? nativeProvider : null,
      dispatchControl: async (_socket, send) => authorized && send(nativeProvider ? {...snapshot, nativeProvider: true} : snapshot),
    },
    forward,
  };
  const request = (path = endpoint, requestOrigin = origin) => new Request(origin + path, {
    headers: { origin: requestOrigin, upgrade: "websocket" },
  });
  const setup = (body: unknown, requestOrigin = origin) => new Request(origin + "/setup/vm2/desktop", {
    method: "POST", headers: { origin: requestOrigin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { socket, ports, forward, beginControl, confirmControl, closeConnection, release,
    request, setup, beginPairing, confirmPairing, revoke };
}

describe("protected VM2 desktop HTTP/socket entry seam", () => {
  it("requires a frame digest only on the independently confirmed native provider", async () => {
    const f = fixture(true, true, true);
    await serveBrowserOnlyDesktopSocket(f.request(), pagePath, baseScope, f.socket, f.ports);
    await f.socket.input({ type: "proof", id, signature: "a".repeat(128) });
    expect(JSON.parse(f.socket.sent[1]!)).toEqual({ type: "ready", frameDigestRequired: true });
    await f.socket.input({ type: "input", sequence: 1, event: { kind: "key", key: "ArrowDown" } });
    expect(f.forward).not.toHaveBeenCalled();
    expect(f.socket.closed).toBe(true);
    const allowed = fixture(true, true, true);
    await serveBrowserOnlyDesktopSocket(allowed.request(), pagePath, baseScope, allowed.socket, allowed.ports);
    await allowed.socket.input({ type: "proof", id, signature: "a".repeat(128) });
    await allowed.socket.input({ type: "input", sequence: 1, event: { kind: "key", key: "ArrowDown", frameDigest: "c".repeat(64) } });
    expect(allowed.forward).toHaveBeenCalledTimes(1);
    expect(allowed.forward.mock.calls[0]?.[0].event.frameDigest).toBe("c".repeat(64));
  });
  it("accepts absent or sole same-origin WSS metadata, never contradictory or malformed metadata", async () => {
    for (const values of [[], ["same-origin"], [""], ["same-origin", "same-origin"],
      ["same-site"], ["cross-site"], ["none"], ["unknown"], ["same-origin, cross-site"]]) {
      const f = fixture();
      const request = f.request();
      for (const value of values) request.headers.append("sec-fetch-site", value);
      const allowed = values.length === 0 || values.length === 1 && values[0] === "same-origin";
      expect(readBrowserOnlyDesktopSocketScope(request, origin)).toEqual(allowed ? baseScope : null);
      expect(await serveBrowserOnlyDesktopSocket(request, pagePath, baseScope, f.socket, f.ports)).toBe(allowed);
      expect(f.socket.accepted).toBe(allowed);
      expect(f.beginControl).toHaveBeenCalledTimes(allowed ? 1 : 0);
      if (allowed) {
        expect(f.forward).not.toHaveBeenCalled();
        await f.socket.input({ type: "input", sequence: 1, event: { kind: "key", key: "ArrowDown" } });
      }
    }
  });

  it("requires exact allowed Origin and canonical scope even without WS Fetch Metadata", async () => {
    const f = fixture();
    const noOrigin = f.request();
    noOrigin.headers.delete("origin");
    const unexpectedOrigin = f.request(endpoint, "https://another.edge.example");
    const opaqueOrigin = f.request(endpoint, "null");
    const bearer = f.request();
    bearer.headers.set("authorization", "Bearer fixture");
    const query = f.request(endpoint + "?extra=fixture");
    const alternateTab = { ...baseScope, tabId: "12000000-2000-4000-8000-000000000021" };
    for (const request of [noOrigin, unexpectedOrigin, opaqueOrigin, bearer, query]) {
      expect(readBrowserOnlyDesktopSocketScope(request, origin)).toBeNull();
      expect(await serveBrowserOnlyDesktopSocket(request, pagePath, baseScope, f.socket, f.ports)).toBe(false);
    }
    expect(await serveBrowserOnlyDesktopSocket(f.request(), pagePath, alternateTab, f.socket, f.ports)).toBe(false);
    const unauthenticated = fixture(false);
    expect(await serveBrowserOnlyDesktopSocket(unauthenticated.request(), pagePath, baseScope,
      unauthenticated.socket, unauthenticated.ports)).toBe(false);
    expect(f.beginControl).not.toHaveBeenCalled();
    expect(unauthenticated.beginControl).not.toHaveBeenCalled();
  });
  it("keeps the view cookie insufficient; accepted socket needs its independent proof before input", async () => {
    const f = fixture();
    expect(await serveBrowserOnlyDesktopSocket(f.request(), pagePath, baseScope, f.socket, f.ports)).toBe(true);
    expect(f.socket.accepted).toBe(true);
    expect(JSON.parse(f.socket.sent[0]!).type).toBe("challenge");
    await f.socket.input({ type: "input", sequence: 1, event: { kind: "key", key: "ArrowDown" } });
    expect(f.socket.closed).toBe(true);
    expect(f.forward).not.toHaveBeenCalled();
    expect(f.closeConnection).toHaveBeenCalledTimes(1);
  });

  it("delivers only finite same-receipt input and retires the exact socket on a duplicate sequence", async () => {
    const f = fixture();
    const event = { type: "input", sequence: 1, event: { kind: "key", key: "ArrowDown" } };
    await serveBrowserOnlyDesktopSocket(f.request(), pagePath, baseScope, f.socket, f.ports);
    await f.socket.input({ type: "proof", id, signature: "a".repeat(128) });
    expect(JSON.parse(f.socket.sent[1]!)).toEqual({ type: "ready", frameDigestRequired: false });
    await f.socket.input(event);
    expect(f.forward).toHaveBeenCalledTimes(1);
    expect(f.forward.mock.calls[0]?.[0].binding.tabId).toBe(baseScope.tabId);
    expect(JSON.parse(f.socket.sent[2]!)).toEqual({ type: "applied", sequence: 1 });
    await f.socket.input(event);
    expect(f.forward).toHaveBeenCalledTimes(1);
    expect(f.socket.closed).toBe(true);
    expect(f.release).toHaveBeenCalledTimes(1);
  });

  it("rejects cross-origin, disabled, or extra setup fields before any authority call", async () => {
    const f = fixture();
    expect(await serveBrowserOnlyDesktopSocket(f.request(endpoint, "https://other.example"), pagePath, baseScope,
      f.socket, f.ports)).toBe(false);
    expect(f.beginControl).not.toHaveBeenCalled();
    const d = fixture(true, false);
    expect(await serveBrowserOnlyDesktopSocket(d.request(), pagePath, baseScope, d.socket, d.ports)).toBe(false);
    expect(d.socket.accepted).toBe(false);
    const publicKey = "04" + "a".repeat(128);
    expect((await handleBrowserOnlyDesktopSetup(f.setup({ action: "begin", publicKey, ownerUserId: "other" }), f.ports)).status)
      .toBe(404);
    expect((await handleBrowserOnlyDesktopSetup(f.setup({ action: "begin", publicKey }, "https://other.example"), f.ports)).status)
      .toBe(404);
    const missing = f.setup({ action: "begin", publicKey });
    missing.headers.delete("sec-fetch-site");
    expect((await handleBrowserOnlyDesktopSetup(missing, f.ports)).status).toBe(404);
    expect(f.beginPairing).not.toHaveBeenCalled();
    expect((await handleBrowserOnlyDesktopSetup(f.setup({ action: "begin", publicKey }), f.ports)).status).toBe(200);
    expect(f.beginPairing).toHaveBeenCalledTimes(1);
  });
});
