import { createServer, request as httpRequest, type Server } from "node:http";
import {
  connect as netConnect,
  createServer as createNetServer,
  type Server as NetServer,
  type Socket,
} from "node:net";
import { once } from "node:events";
import { Duplex, PassThrough } from "node:stream";
import { afterEach, describe, expect, it, jest } from "@jest/globals";
import type {
  BrowserNetworkGuardProxy as Guard,
  BrowserNetworkGuardCredentials,
} from "../../drivers/direct/browser-network-guard-proxy.js";

const realNet = jest.requireActual<typeof import("node:net")>("node:net");
const answer = jest.fn<(family: 4 | 6, host: string) => Promise<string[]>>();
const dnsCancelled = jest.fn<() => void>();
const protectedDial = jest.fn<(port: number, address: string) => Duplex>();
let interceptDial = false;
jest.unstable_mockModule("node:dns/promises", () => ({
  Resolver: class {
    resolve4(host: string) { return answer(4, host); }
    resolve6(host: string) { return answer(6, host); }
    cancel() { dnsCancelled(); }
  },
}));
jest.unstable_mockModule("node:net", () => ({
  ...realNet,
  connect: (port: number, host: string) => interceptDial ? protectedDial(port, host) : realNet.connect(port, host),
}));
const { BrowserNetworkGuardProxy, parseBrowserConnectAuthority } = await import(
  "../../drivers/direct/browser-network-guard-proxy.js");

function tlsPeer(address: string, port: number): Duplex {
  // Only the protected proxy's dial is intercepted. No network or real TLS
  // request leaves this suite; a peer emits the socket metadata Node provides.
  const peer = new Duplex({
    read() {},
    write(_chunk, _encoding, done) { done(); },
  });
  Object.defineProperties(peer, { remoteAddress: { value: address }, remotePort: { value: port } });
  queueMicrotask(() => peer.emit("connect"));
  return peer;
}

async function protectedGuard(origins: readonly string[]) {
  const guard = new BrowserNetworkGuardProxy({
    privateOrigins: origins, deniedOrigins: [], denyUnknownHosts: true,
  });
  guards.push(guard);
  const url = await guard.start();
  interceptDial = true;
  return { guard, url, credentials: guard.credentials() };
}

const publicOrigin = "https://www.example.com";
const later = () => new Date(Date.now() + 30_000).toISOString();

const servers: Server[] = [];
const guards: Guard[] = [];
const netServers: NetServer[] = [];

afterEach(async () => {
  await Promise.all(guards.splice(0).map((guard) => guard.stop()));
  await Promise.all(servers.splice(0).map((server) => closeServer(server)));
  await Promise.all(netServers.splice(0).map((server) => closeNetServer(server)));
  interceptDial = false;
  answer.mockReset();
  protectedDial.mockReset();
  dnsCancelled.mockReset();
});

describe("BrowserNetworkGuardProxy", () => {
  it("keeps separate approved origin tunnels and retires only the revoked origin", async () => {
    const guard = new BrowserNetworkGuardProxy({ privateOrigins: [], deniedOrigins: [],
      denyUnknownHosts: true, allowPublicSiteLeases: true });
    guards.push(guard);
    const url = await guard.start();
    interceptDial = true;
    const credentials = guard.credentials();
    const first = new AbortController();
    const second = new AbortController();
    const originA = "https://a.example.com";
    const originB = "https://b.example.com";
    const lease = (origin: string, signal: AbortSignal) =>
      guard.leasePublicOrigin({ origin, signal, expiresAtMs: Date.now() + 30_000, isCurrent: () => true });
    const peers: Duplex[] = [];
    answer.mockImplementation(async family => family === 4 ? ["1.1.1.1"] : []);
    protectedDial.mockImplementation((port, address) => {
      const socket = tlsPeer(address, port);
      peers.push(socket);
      return socket;
    });
    expect(lease(originA, first.signal)).toBeNull(); // closed until supervised qualification
    guard.endQuarantine();
    expect(lease(originA, first.signal)).not.toBeNull();
    expect(lease(originB, second.signal)).not.toBeNull();
    for (let member = 2; member < 20; member++) {
      expect(lease(`https://site-${member}.example.com`, new AbortController().signal)).not.toBeNull();
    }
    expect(lease("https://over-capacity.example.com", new AbortController().signal)).toBeNull();
    const a = openTestTunnel(url, "a.example.com", credentials);
    const b = openTestTunnel(url, "b.example.com", credentials);
    await expect(Promise.all([a.ready, b.ready])).resolves.toEqual([200, 200]);
    // B stays open while A's connections retire; a new B request can also dial.
    const before = peers.filter(peer => !peer.destroyed).length;
    first.abort();
    await a.closed;
    expect(peers.filter(peer => !peer.destroyed)).toHaveLength(before - 1);
    await expect(connectStatus(url, "a.example.com", credentials)).resolves.toBe(403);
    expect(guard.isOriginEnabled(originB)).toBe(true);
    await expect(connectStatus(url, "b.example.com", credentials)).resolves.toBe(200);
    guard.beginQuarantine();
    await b.closed;
    expect(guard.isOriginEnabled(originB)).toBe(false);
  });

  it("does not extend a same-origin member after the other member is retired", async () => {
    const guard = new BrowserNetworkGuardProxy({ privateOrigins: ["https://private.example.com"],
      deniedOrigins: ["https://denied.example.com"], denyUnknownHosts: true, allowPublicSiteLeases: true });
    guards.push(guard);
    guard.endQuarantine();
    const now = Date.now();
    const signal = new AbortController().signal;
    const lease = (origin: string, expiresAtMs: number) =>
      guard.leasePublicOrigin({ origin, expiresAtMs, signal, isCurrent: () => true });
    for (const origin of ["http://example.com", "https://example.com/path", "https://127.0.0.1",
      "https://private.example.com", "https://denied.example.com", "https://a.example.com:444"]) {
      expect(lease(origin, now + 20_000)).toBeNull();
    }
    const short = lease(publicOrigin, now + 10_000);
    const long = lease(publicOrigin, now + 20_000);
    expect(short).not.toBeNull();
    expect(long).not.toBeNull();
    long?.();
    long?.();
    expect(guard.isOriginEnabled(publicOrigin, now + 9_999)).toBe(true);
    expect(guard.isOriginEnabled(publicOrigin, now + 10_000)).toBe(false);
    short?.();
    expect(guard.isOriginEnabled(publicOrigin)).toBe(false);
  });

  it("renews only the exact live member, with a fresh bounded authority", () => {
    const guard = new BrowserNetworkGuardProxy({ privateOrigins: [], deniedOrigins: [],
      denyUnknownHosts: true, allowPublicSiteLeases: true });
    guards.push(guard);
    guard.endQuarantine();
    const now = Date.now();
    const first = new AbortController(), neighbor = new AbortController();
    const initial = guard.leasePublicOrigin({ origin: publicOrigin, expiresAtMs: now + 10_000,
      isCurrent: () => true, signal: first.signal });
    const siblingOrigin = "https://sibling.example.com";
    const sibling = guard.leasePublicOrigin({ origin: siblingOrigin, expiresAtMs: now + 10_000,
      isCurrent: () => true, signal: neighbor.signal });
    expect(initial).not.toBeNull();
    expect(sibling).not.toBeNull();
    expect(initial?.renew({ expiresAtMs: now + 20_000, isCurrent: () => false })).toBe(false);
    expect(initial?.renew({ expiresAtMs: now + 70_000, isCurrent: () => true })).toBe(false);
    expect(initial?.renew({ expiresAtMs: now + 20_000, isCurrent: () => true })).toBe(true);
    expect(guard.isOriginEnabled(publicOrigin, now + 15_000)).toBe(true);
    expect(guard.isOriginEnabled(siblingOrigin, now + 15_000)).toBe(false);
    first.abort();
    expect(initial?.renew({ expiresAtMs: now + 30_000, isCurrent: () => true })).toBe(false);
    expect(guard.isOriginEnabled(publicOrigin)).toBe(false);
    expect(guard.isOriginEnabled(siblingOrigin)).toBe(true);
  });

  it("fences collateral public subresources until the exact revoked DNR member is confirmed", async () => {
    const guard = new BrowserNetworkGuardProxy({ privateOrigins: ["https://admin.example.com"], deniedOrigins: [],
      denyUnknownHosts: true, allowPublicSiteLeases: true });
    guards.push(guard);
    const url = await guard.start();
    interceptDial = true;
    answer.mockImplementation(async (family, host) =>
      family === 4 ? [host === "unroutable.example.com." ? "169.254.0.1" : "1.1.1.1"] : []);
    protectedDial.mockImplementation((port, address) => tlsPeer(address, port));
    const credentials = guard.credentials();
    const kernel = new AbortController(), first = new AbortController(), second = new AbortController();
    const acquire = (origin: string, signal: AbortSignal) =>
      guard.leasePublicOrigin({ origin, signal, expiresAtMs: Date.now() + 30_000, isCurrent: () => true });
    guard.endQuarantine();
    await expect(connectStatus(url, "cdn.example.com", credentials)).resolves.toBe(403);
    expect(guard.enablePublicSubresources({ signal: kernel.signal, isCurrent: () => false })).toBeNull();
    const stop = guard.enablePublicSubresources({ signal: kernel.signal, isCurrent: () => true });
    expect(stop).not.toBeNull();
    await expect(connectStatus(url, "cdn.example.com", credentials)).resolves.toBe(403);
    const a = acquire("https://a.example.com", first.signal);
    const b = acquire("https://b.example.com", second.signal);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    const cdn = openTestTunnel(url, "cdn.example.com", credentials);
    const sibling = openTestTunnel(url, "b.example.com", credentials);
    await expect(Promise.all([cdn.ready, sibling.ready])).resolves.toEqual([200, 200]);
    await expect(connectStatus(url, "admin.example.com", credentials)).resolves.toBe(403);
    await expect(connectStatus(url, "unroutable.example.com", credentials)).resolves.toBe(403);
    first.abort(); // Proxy watcher wins before the Chrome DNR retirement ACK.
    await cdn.closed;
    b?.confirmRetired(); // No access to A's independent retirement latch.
    await expect(connectStatus(url, "cdn.example.com", credentials)).resolves.toBe(403);
    await expect(connectStatus(url, "b.example.com", credentials)).resolves.toBe(200);
    a?.confirmRetired();
    await expect(connectStatus(url, "cdn.example.com", credentials)).resolves.toBe(200);
    kernel.abort();
    await expect(connectStatus(url, "cdn.example.com", credentials)).resolves.toBe(403);
    expect(guard.enablePublicSubresources({ signal: new AbortController().signal, isCurrent: () => true })).toBeNull();
    guard.beginQuarantine();
    await sibling.closed;
  });

  it("preserves the exact CONNECT authority for explicit port 80 and IPv6", () => {
    expect(parseBrowserConnectAuthority("example.test:80")).toEqual({
      hostname: "example.test", port: 80, origin: "https://example.test:80",
    });
    expect(parseBrowserConnectAuthority("[::1]:8443")).toEqual({
      hostname: "::1", port: 8443, origin: "https://[::1]:8443",
    });
    expect(parseBrowserConnectAuthority("[::1]")).toEqual({
      hostname: "::1", port: 443, origin: "https://[::1]",
    });
    expect(parseBrowserConnectAuthority("example.test/path")).toBeUndefined();
    expect(parseBrowserConnectAuthority("example.test:65536")).toBeUndefined();
  });
  it("requires proxy authentication and keeps private hosts quarantined until released", async () => {
    let requests = 0;
    const target = createServer((_request, response) => {
      requests += 1;
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ok");
    });
    servers.push(target);
    const targetPort = await listen(target);
    const guard = new BrowserNetworkGuardProxy({
      privateOrigins: ["http://127.0.0.1"],
      deniedOrigins: ["http://localhost"],
    });
    guards.push(guard);
    const proxyUrl = await guard.start();
    const credentials = guard.credentials();
    const targetUrl = new URL(`http://127.0.0.1:${targetPort}/private`);

    await expect(proxyRequest(proxyUrl, targetUrl)).resolves.toMatchObject({
      status: 407,
    });
    expect(requests).toBe(0);

    guard.enableOrigin(targetUrl.origin);
    await expect(
      proxyRequest(proxyUrl, targetUrl, credentials),
    ).resolves.toMatchObject({ status: 403 });
    expect(requests).toBe(0);

    guard.endQuarantine();
    await expect(proxyRequest(proxyUrl, targetUrl, credentials)).resolves.toEqual({
      status: 200,
      body: "ok",
    });
    expect(requests).toBe(1);

    await expect(
      connectStatus(proxyUrl, `127.0.0.1:${targetPort}`, credentials),
    ).resolves.toBe(200);

    guard.beginQuarantine();
    await expect(
      proxyRequest(proxyUrl, targetUrl, credentials),
    ).resolves.toMatchObject({ status: 403 });
    expect(requests).toBe(1);
  });

  it("permits only the authorized HTTPS authority in protected mode; no HTTP forwarding or cross-origin dial", async () => {
    const { guard, url, credentials } = await protectedGuard([publicOrigin, "http://www.example.com", "https://www.example.com:8443"]);
    guard.enableOrigin(publicOrigin, later());
    await expect(connectStatus(url, "www.example.com", credentials)).resolves.toBe(403);
    guard.endQuarantine();
    await expect(connectStatus(url, "other.example.com", credentials)).resolves.toBe(403);
    await expect(connectStatus(url, "www.example.com:8443", credentials)).resolves.toBe(403);
    await expect(proxyRequest(url, new URL("http://www.example.com/"), credentials)).resolves.toMatchObject({ status: 403 });
    expect(answer).not.toHaveBeenCalled();
    expect(protectedDial).not.toHaveBeenCalled();
  });

  it("rejects an authorized hostname resolving to mixed public and non-public answers without dialing", async () => {
    const { guard, url, credentials } = await protectedGuard([publicOrigin]);
    guard.endQuarantine();
    guard.enableOrigin(publicOrigin, later());
    answer.mockImplementation(async family => family === 4 ? ["1.1.1.1"] : ["fd00::1"]);
    await expect(connectStatus(url, "www.example.com", credentials)).resolves.toBe(403);
    expect(answer.mock.calls).toEqual([[4, "www.example.com."], [6, "www.example.com."]]);
    expect(protectedDial).not.toHaveBeenCalled();
  });

  it("never dials non-public IP literals even if an administrator selected that exact origin", async () => {
    const authorities = ["0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.1.1", "192.168.0.1",
      "198.18.0.1", "203.0.113.1", "224.0.0.1", "255.255.255.255", "168.63.129.16", "[::1]",
      "[::ffff:127.0.0.1]", "[fc00::1]", "[fe80::1]", "[ff00::1]", "[2001:db8::1]", "[2002:c000:201::1]"];
    const { guard, url, credentials } = await protectedGuard(authorities.map(authority => new URL("https://" + authority).origin));
    guard.endQuarantine();
    for (const authority of authorities) {
      const origin = new URL("https://" + authority).origin;
      guard.enableOrigin(origin, later());
      await expect(connectStatus(url, authority, credentials)).resolves.toBe(403);
      guard.disableOrigin(origin);
    }
    expect(protectedDial).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
  });

  it("dials the pinned public IP rather than the hostname and closes the established tunnel on revocation", async () => {
    const { guard, url, credentials } = await protectedGuard([publicOrigin]);
    guard.endQuarantine();
    guard.enableOrigin(publicOrigin, later());
    let peer: Duplex | undefined;
    protectedDial.mockImplementation((port, address) => (peer = tlsPeer(address, port)));
    answer.mockImplementation(async family => family === 4 ? ["1.1.1.1"] : []);
    const socket = netConnect(Number(url.port), url.hostname);
    try {
      const closed = once(socket, "close");
      await once(socket, "connect");
      const reply = once(socket, "data");
      socket.write("CONNECT www.example.com HTTP/1.1\r\nHost: www.example.com\r\nProxy-Authorization: " +
        authorization(credentials) + "\r\n\r\n");
      expect(String((await reply)[0])).toMatch(/^HTTP\/1\.1 200 /u);
      expect(protectedDial.mock.calls).toEqual([[443, "1.1.1.1"]]);
      expect(answer).toHaveBeenCalledTimes(2);
      guard.disableOrigin(publicOrigin);
      await closed;
      expect(peer?.destroyed).toBe(true);
      await expect(connectStatus(url, "www.example.com", credentials)).resolves.toBe(403);
    } finally { socket.destroy(); }
  });

  it("never opens a tunnel if the connected peer is not the pinned address", async () => {
    const { guard, url, credentials } = await protectedGuard([publicOrigin]);
    guard.endQuarantine();
    guard.enableOrigin(publicOrigin, later());
    answer.mockImplementation(async family => family === 4 ? [] : ["2606:4700:4700::1111"]);
    let peer: Duplex | undefined;
    protectedDial.mockImplementation(port => (peer = tlsPeer("2606:4700:4700::1001", port)));
    await expect(connectStatus(url, "www.example.com", credentials)).resolves.toBe(0);
    expect(protectedDial.mock.calls).toEqual([[443, "2606:4700:4700::1111"]]);
    expect(peer?.destroyed).toBe(true);
  });

  it("cancels resolution and never dials after revocation even if a late public answer arrives", async () => {
    const { guard, url, credentials } = await protectedGuard([publicOrigin]);
    guard.endQuarantine();
    guard.enableOrigin(publicOrigin, later());
    let release!: (value: string[]) => void;
    let sawDns!: () => void;
    const started = new Promise<void>(resolve => { sawDns = resolve; });
    const held = new Promise<string[]>(resolve => { release = resolve; });
    answer.mockImplementation(family => {
      if (family === 6) return Promise.resolve([]);
      sawDns();
      return held;
    });
    const response = connectStatus(url, "www.example.com", credentials);
    await started;
    guard.disableOrigin(publicOrigin);
    release(["1.1.1.1"]);
    await expect(response).resolves.toBe(0);
    expect(dnsCancelled).toHaveBeenCalled();
    expect(protectedDial).not.toHaveBeenCalled();
  });

  it("closes its active CONNECT tunnels when the guard stops", async () => {
    const target = createNetServer(socket => socket.on("error", () => {}));
    netServers.push(target);
    const targetPort = await listenNet(target);
    const authority = "127.0.0.1:" + targetPort;
    const guard = new BrowserNetworkGuardProxy({ privateOrigins: [], deniedOrigins: [] });
    guards.push(guard);
    const url = await guard.start();
    const client = netConnect(Number(url.port), url.hostname);
    const upstreamClosed = once(target, "connection").then(([socket]) => once(socket as Socket, "close"));
    const clientClosed = once(client, "close");
    let stopping: Promise<void> | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      await once(client, "connect");
      const response = once(client, "data");
      client.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n` +
        `Proxy-Authorization: ${authorization(guard.credentials())}\r\n\r\n`);
      expect(String((await response)[0])).toMatch(/^HTTP\/1\.1 200 /u);
      stopping = guard.stop();
      const result = await Promise.race([
        Promise.all([stopping, clientClosed, upstreamClosed]).then(() => "closed"),
        new Promise(resolve => { timer = setTimeout(() => resolve("deadline"), 1_000); }),
      ]);
      expect(result).toBe("closed");
    } finally {
      clearTimeout(timer);
      client.destroy();
      await stopping;
    }
  });

  it("survives an abrupt CONNECT upstream reset and remains usable", async () => {
    const resetTarget = createNetServer((socket) => {
      socket.on("error", () => undefined);
      setTimeout(() => socket.destroy(new Error("forced reset")), 20);
    });
    netServers.push(resetTarget);
    const resetPort = await listenNet(resetTarget);

    const healthyTarget = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("healthy");
    });
    servers.push(healthyTarget);
    const healthyPort = await listen(healthyTarget);

    const guard = new BrowserNetworkGuardProxy({
      privateOrigins: ["http://127.0.0.1"],
      deniedOrigins: [],
    });
    guards.push(guard);
    const proxyUrl = await guard.start();
    const credentials = guard.credentials();
    guard.enableOrigin("http://127.0.0.1");
    guard.endQuarantine();

    await expect(
      connectUntilClosed(proxyUrl, `127.0.0.1:${resetPort}`, credentials),
    ).resolves.toBe(200);

    await expect(proxyRequest(
      proxyUrl,
      new URL(`http://127.0.0.1:${healthyPort}/after-reset`),
      credentials,
    )).resolves.toEqual({ status: 200, body: "healthy" });
  });

  it("contains a late accepted-socket reset during parser failure", async () => {
    const guard = new BrowserNetworkGuardProxy({
      privateOrigins: [],
      deniedOrigins: [],
    });
    guards.push(guard);
    await guard.start();

    const server = (guard as unknown as { listener?: { server: Server } }).listener?.server;
    if (!server) throw new Error("Expected proxy server.");
    const clientError = server.listeners("clientError")[0] as (
      error: Error,
      socket: Socket,
    ) => void;
    const socket = new PassThrough() as unknown as Socket;
    const destroy = socket.destroy.bind(socket);
    socket.destroy = ((error?: Error) => {
      const result = destroy(error);
      const reset = Object.assign(new Error("read ECONNRESET"), {
        code: "ECONNRESET",
      });
      socket.emit("error", reset);
      return result;
    }) as typeof socket.destroy;

    expect(() => clientError(new Error("parse failure"), socket)).not.toThrow();
  });
  it("enforces grant expiry and permanent denied-host precedence", async () => {
    let requests = 0;
    const target = createServer((_request, response) => {
      requests += 1;
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ok");
    });
    servers.push(target);
    const targetPort = await listen(target);
    const guard = new BrowserNetworkGuardProxy({
      privateOrigins: ["http://127.0.0.1", "http://localhost"],
      deniedOrigins: ["http://localhost"],
    });
    guards.push(guard);
    const proxyUrl = await guard.start();
    const credentials = guard.credentials();
    guard.endQuarantine();

    const privateUrl = new URL(`http://127.0.0.1:${targetPort}/private`);
    guard.enableOrigin(privateUrl.origin, "2000-01-01T00:00:00.000Z");
    await expect(
      proxyRequest(proxyUrl, privateUrl, credentials),
    ).resolves.toMatchObject({ status: 403 });
    expect(guard.isOriginEnabled(privateUrl.origin)).toBe(false);

    const deniedUrl = new URL(`http://localhost:${targetPort}/production`);
    guard.enableOrigin(deniedUrl.origin, "2099-01-01T00:00:00.000Z");
    await expect(
      proxyRequest(proxyUrl, deniedUrl, credentials),
    ).resolves.toMatchObject({ status: 403 });
    expect(requests).toBe(0);
  });
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address.");
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function listenNet(server: NetServer): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address.");
  return address.port;
}

async function closeNetServer(server: NetServer): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function proxyRequest(
  proxyUrl: URL,
  targetUrl: URL,
  credentials?: BrowserNetworkGuardCredentials,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: proxyUrl.hostname,
      port: Number(proxyUrl.port),
      method: "GET",
      path: targetUrl.href,
      headers: {
        host: targetUrl.host,
        ...(credentials
          ? { "proxy-authorization": authorization(credentials) }
          : {}),
      },
    });
    request.once("response", (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.once("end", () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.once("error", reject);
    request.end();
  });
}

function openTestTunnel(proxyUrl: URL, authority: string, credentials: BrowserNetworkGuardCredentials) {
  const socket = netConnect(Number(proxyUrl.port), proxyUrl.hostname);
  const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
  const ready = new Promise<number>((resolve, reject) => {
    let buffer = "";
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("Unexpected CONNECT close.")));
    socket.once("connect", () => socket.write(
      `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n` +
      `Proxy-Authorization: ${authorization(credentials)}\r\n\r\n`,
    ));
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("\r\n\r\n")) resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(buffer)?.[1] ?? 0));
    });
  });
  return { ready, closed };
}

async function connectStatus(
  proxyUrl: URL,
  authority: string,
  credentials: BrowserNetworkGuardCredentials,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(Number(proxyUrl.port), proxyUrl.hostname);
    let buffer = "";
    socket.once("error", reject);
    socket.once("close", () => resolve(0));
    socket.once("connect", () => {
      socket.write(
        `CONNECT ${authority} HTTP/1.1\r\n` +
          `Host: ${authority}\r\n` +
          `Proxy-Authorization: ${authorization(credentials)}\r\n\r\n`,
      );
    });
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (!buffer.includes("\r\n\r\n")) return;
      const status = Number(/^HTTP\/1\.1 (\d+)/.exec(buffer)?.[1] ?? 0);
      socket.destroy();
      resolve(status);
    });
  });
}

async function connectUntilClosed(
  proxyUrl: URL,
  authority: string,
  credentials: BrowserNetworkGuardCredentials,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(Number(proxyUrl.port), proxyUrl.hostname);
    let status = 0;
    let buffer = "";
    socket.once("connect", () => {
      socket.write(
        `CONNECT ${authority} HTTP/1.1\r\n` +
          `Host: ${authority}\r\n` +
          `Proxy-Authorization: ${authorization(credentials)}\r\n\r\n`,
      );
    });
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (status === 0 && buffer.includes("\r\n\r\n")) {
        status = Number(/^HTTP\/1\.1 (\d+)/.exec(buffer)?.[1] ?? 0);
        socket.write("probe");
      }
    });
    socket.once("error", () => {
      if (status > 0) resolve(status);
      else reject(new Error("CONNECT failed before the proxy response."));
    });
    socket.once("close", () => {
      if (status > 0) resolve(status);
      else reject(new Error("CONNECT closed before the proxy response."));
    });
  });
}

function authorization(credentials: BrowserNetworkGuardCredentials): string {
  return `Basic ${Buffer.from(
    `${credentials.username}:${credentials.password}`,
    "utf8",
  ).toString("base64")}`;
}
