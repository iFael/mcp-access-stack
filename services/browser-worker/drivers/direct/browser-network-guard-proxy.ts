import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { Resolver } from "node:dns/promises";
import { BlockList, connect as netConnect, isIP, SocketAddress } from "node:net";
import { pipeline, type Duplex } from "node:stream";
import { AppError } from "@vs-code-gpt/shared";

export interface BrowserNetworkGuardProxyOptions {
  privateOrigins: readonly string[];
  deniedOrigins: readonly string[];
  /** Dedicated VM2 only: one or more exact, finite HTTPS site scopes. */
  denyUnknownHosts?: boolean;
  /** Trusted cloud-native composition only. No legacy or ambient admission. */
  allowPublicSiteLeases?: boolean;
  /** Fixed port in the approved native host egress policy, never caller data. */
  nativeLoopbackPort?: typeof VM2_NATIVE_NETWORK_PROXY_PORT;
}

export interface BrowserNetworkGuardCredentials {
  username: string;
  password: string;
}

type ConnectTarget = { hostname: string; port: number; origin: string };
type PublicAddress = Readonly<{ address: string; family: "ipv4" | "ipv6" }>;

// The existing native personal-browser task supports up to 20 owned tabs.
const MAX_PROTECTED_PUBLIC_MEMBERS = 20;
export const VM2_NATIVE_NETWORK_PROXY_PORT = 3362;
const MAX_PROTECTED_DNS_ANSWERS = 32;
const MAX_PROTECTED_PUBLIC_RESOURCE_CONNECTIONS = 64;
const MAX_PROTECTED_DNS_PENDING = 16;
const PROTECTED_DNS_TIMEOUT_MS = 4_000;
const CONNECT_DENIED = "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n";

/** Conservative public-unicast floor for the dedicated VM2 ingress. IANA
 * special-purpose blocks are intentionally denied even where a narrow
 * anycast exception exists. Translation/transition aliases are not public
 * peers for this purpose. Never use this to authorize an origin. */
const blockedV4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
  ["168.63.129.16", 32], // Host/platform virtual address despite its public-looking form.
] as const) blockedV4.addSubnet(address, prefix, "ipv4");

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) blockedV6.addSubnet(address, prefix, "ipv6");

function publicAddress(address: string): PublicAddress | undefined {
  if (address.includes("%")) return;
  const version = isIP(address);
  const family = version === 4 && !blockedV4.check(address, "ipv4") ? "ipv4"
    : version === 6 && globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6") ? "ipv6"
    : undefined;
  return family ? { address: new SocketAddress({ address, family }).address, family } : undefined;
}

function absolutePublicDnsName(host: string): string | undefined {
  const name = host.replace(/\.$/u, "");
  const labels = name.split(".");
  if (name.length > 253 || labels.length < 2 || labels.some(label =>
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) ||
      /(?:^|\.)(?:localhost|local|internal|home\.arpa|onion)$/u.test(name)) return;
  return name + "."; // Do not use resolver search domains.
}

async function approvedAddress(resolver: Resolver, absoluteName: string): Promise<PublicAddress | undefined> {
  const noDataOnly = (error: NodeJS.ErrnoException): string[] => {
    if (error.code === "ENODATA") return [];
    throw error;
  };
  const [v4, v6] = await Promise.all([
    resolver.resolve4(absoluteName).catch(noDataOnly), resolver.resolve6(absoluteName).catch(noDataOnly),
  ]);
  if ((!v4.length && !v6.length) || v4.length + v6.length > MAX_PROTECTED_DNS_ANSWERS) return;
  const answers = [...v4.map(address => ({ address, expected: "ipv4" })),
    ...v6.map(address => ({ address, expected: "ipv6" }))];
  const checked = answers.map(({ address, expected }) => {
    const pinned = publicAddress(address);
    return pinned?.family === expected ? pinned : undefined;
  });
  // Never silently pick a public member of a mixed or malformed answer.
  if (!checked.every(address => address !== undefined)) return;
  return checked[0];
}

type ProtectedPublicMember = {
  signal: AbortSignal;
  isCurrent: () => boolean;
  expiresAt: number;
  release: () => void;
};

/** Private bridge-owned handle. The renewed proof cannot select a new
 * origin or replace the original member revocation signal. */
export type NativeProtectedOriginLease = (() => void) & Readonly<{
  renew(input: Readonly<{ expiresAtMs: number; isCurrent(): boolean }>): boolean;
  /** Called only after exact native DNR removal readback for this member. */
  confirmRetired(): void;
}>;
type PublicResourceAuthority = Readonly<{ signal: AbortSignal; current(): boolean; stop(): void }>;

type ProtectedProxyScope = {
  origin: string;
  members?: Set<ProtectedPublicMember>;
  publicResources?: PublicResourceAuthority;
  expiresAt: number;
  connections: Set<() => void>;
  timer?: NodeJS.Timeout;
};

export class BrowserNetworkGuardProxy {
  private readonly privateHosts: Set<string>;
  private readonly deniedHosts: Set<string>;
  private readonly enabledPrivateHosts = new Map<string, number>();
  private readonly username = "mcp";
  private readonly password = randomBytes(32).toString("base64url");
  private readonly authorizationHeader: string;
  private listener: { server: Server; sockets: Set<Duplex> } | undefined;
  private proxyUrl: URL | undefined;
  private quarantined = true;
  private readonly protectedOrigins: ReadonlySet<string> | undefined;
  private readonly protectedScopes = new Map<string, ProtectedProxyScope>();
  private readonly allowPublicSiteLeases: boolean;
  private readonly listenPort: number;
  private protectedPublicMemberCount = 0;
  private publicResourceAuthority: PublicResourceAuthority | undefined;
  private publicResourceAuthoritySelected = false;
  private publicResourceScope: ProtectedProxyScope | undefined;
  private readonly pendingNativeRetirement = new Set<ProtectedPublicMember>();
  private pendingProtectedDns = 0;

  constructor(options: BrowserNetworkGuardProxyOptions) {
    this.privateHosts = new Set(options.privateOrigins.map(originHost));
    this.deniedHosts = new Set(options.deniedOrigins.map(originHost));
    if (options.denyUnknownHosts) this.protectedOrigins = new Set(options.privateOrigins.map(value => new URL(value).origin));
    this.allowPublicSiteLeases = options.allowPublicSiteLeases === true;
    if (options.nativeLoopbackPort !== undefined &&
        (!this.allowPublicSiteLeases || options.nativeLoopbackPort !== VM2_NATIVE_NETWORK_PROXY_PORT)) {
      throw new Error("Invalid native loopback proxy port");
    }
    this.listenPort = options.nativeLoopbackPort ?? 0;
    if (this.allowPublicSiteLeases && !this.protectedOrigins) {
      throw new Error("Public site leases require the dedicated network guard");
    }
    this.authorizationHeader = `Basic ${Buffer.from(
      `${this.username}:${this.password}`,
      "utf8",
    ).toString("base64")}`;
  }

  credentials(): BrowserNetworkGuardCredentials {
    return { username: this.username, password: this.password };
  }

  beginQuarantine(): void {
    this.quarantined = true;
    this.publicResourceAuthority?.stop();
    this.pendingNativeRetirement.clear();
    for (const scope of this.protectedScopes.values()) this.retireProtectedScope(scope);
  }

  endQuarantine(): void {
    this.quarantined = false;
  }

  async start(): Promise<URL> {
    if (this.proxyUrl) return new URL(this.proxyUrl.href);
    const guardedSockets = new WeakSet<Duplex>();
    const sockets = new Set<Duplex>();
    const guardSocket = (socket: Duplex): void => {
      if (guardedSockets.has(socket)) return;
      guardedSockets.add(socket);
      sockets.add(socket);
      socket.once("close", () => { sockets.delete(socket); });
      socket.on("error", () => {
        if (!socket.destroyed) socket.destroy();
      });
    };
    const server = createServer((request, response) => {
      void this.handleHttp(request, response);
    });
    server.on("connection", guardSocket);
    server.on("connect", (request, client, head) => {
      guardSocket(client);
      this.handleConnect(request, client, head);
    });
    server.on("clientError", (_error, socket) => {
      guardSocket(socket);
      if (!socket.destroyed) socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      server.once("error", onError);
      server.listen(this.listenPort, "127.0.0.1", () => {
        server.off("error", onError);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string" || address.address !== "127.0.0.1" ||
        (this.listenPort !== 0 && address.port !== this.listenPort)) {
      server.close();
      throw new AppError(
        "BROWSER_WORKER_UNAVAILABLE",
        "The browser network guard could not acquire a loopback port.",
      );
    }
    this.listener = { server, sockets };
    this.proxyUrl = new URL(`http://127.0.0.1:${address.port}`);
    return new URL(this.proxyUrl.href);
  }

  async stop(): Promise<void> {
    const listener = this.listener;
    this.listener = undefined;
    this.proxyUrl = undefined;
    this.enabledPrivateHosts.clear();
    this.beginQuarantine();
    if (!listener) return;
    const { server, sockets } = listener;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // HTTP server.close() waits for CONNECT tunnels without closing them.
      for (const socket of sockets) socket.destroy();
    });
  }

  enableOrigin(origin: string, expiresAt?: string): void {
    const host = originHost(origin);
    if (this.protectedOrigins) {
      if (this.allowPublicSiteLeases || !this.protectedOrigins.has(origin) || !origin.startsWith("https://") || new URL(origin).port ||
          this.deniedHosts.has(host) || this.protectedScopes.size > 0 || !expiresAt) return;
      const expires = Date.parse(expiresAt);
      const delay = expires - Date.now();
      if (!Number.isFinite(expires) || delay <= 0 || delay > 2_147_483_647) return;
      const scope: ProtectedProxyScope = {
        origin, expiresAt: expires, connections: new Set(),
        timer: setTimeout(() => this.retireProtectedScope(scope), delay),
      };
      scope.timer?.unref();
      this.protectedScopes.set(origin, scope);
      return;
    }
    if (!this.privateHosts.has(host) || this.deniedHosts.has(host)) return;
    const expiry = expiresAt === undefined
      ? Number.POSITIVE_INFINITY
      : Date.parse(expiresAt);
    if (!Number.isFinite(expiry) && expiry !== Number.POSITIVE_INFINITY) return;
    this.enabledPrivateHosts.set(host, expiry);
  }

  disableOrigin(origin: string): void {
    if (!this.allowPublicSiteLeases) this.retireProtectedScope(this.protectedScopes.get(origin));
    this.enabledPrivateHosts.delete(originHost(origin));
  }

  /** In-process capability for one already authorized native group member.
   * The caller owns the exact tab DNR gate and its lifecycle. CONNECT itself
   * cannot attest a tab ID and never expands the origin from a request. */
  leasePublicOrigin(input: Readonly<{
    origin: string; expiresAtMs: number; signal: AbortSignal; isCurrent(): boolean;
  }>): NativeProtectedOriginLease | null {
    if (!this.allowPublicSiteLeases || this.quarantined || this.protectedPublicMemberCount >= MAX_PROTECTED_PUBLIC_MEMBERS ||
        !(input.signal instanceof AbortSignal) || input.signal.aborted || typeof input.isCurrent !== "function" ||
        !Number.isSafeInteger(input.expiresAtMs)) return null;
    const delay = input.expiresAtMs - Date.now();
    if (delay <= 0 || delay > 60_000) return null;
    let parsed: URL;
    try { parsed = new URL(input.origin); } catch { return null; }
    const origin = parsed.origin;
    if (parsed.protocol !== "https:" || parsed.port || origin !== input.origin) return null;
    const host = originHost(origin);
    if (this.deniedHosts.has(host) || this.privateHosts.has(host) ||
        (isIP(host) ? !publicAddress(host) : !absolutePublicDnsName(host))) return null;

    const memberCurrent = () => input.isCurrent();
    const witness = { signal: input.signal, isCurrent: memberCurrent, expiresAt: input.expiresAtMs };
    if (!this.memberLive(witness, Date.now()) || this.quarantined || this.protectedPublicMemberCount >= MAX_PROTECTED_PUBLIC_MEMBERS) return null;
    const previous = this.protectedScopes.get(origin);
    // Dynamic groups own per-member timers, not an origin-wide extension.
    const scope = previous ?? { origin, expiresAt: 0, members: new Set<ProtectedPublicMember>(), connections: new Set<() => void>() };
    const members = scope.members;
    if (!members) return null;
    if (!previous) this.protectedScopes.set(origin, scope);
    let timer: NodeJS.Timeout | undefined;
    const release = (): void => {
      if (!members.delete(member)) return;
      this.protectedPublicMemberCount--;
      clearTimeout(timer);
      if (this.publicResourceAuthority !== undefined) {
        // The browser-wide proxy cannot attribute collaterally shared TLS
        // tunnels to a tab. Fence this lane synchronously until native DNR
        // positively retires the exact member, even when this timer won.
        this.pendingNativeRetirement.add(member);
        this.retirePublicResourceTunnels();
      }
      member.signal.removeEventListener("abort", release);
      // A TLS connection might be shared across same-origin tabs. Tear down
      // only this origin's connections; a distinct live member keeps its
      // original expiry and can reconnect without re-admission.
      this.drainProtectedConnections(scope);
      if (members.size === 0 && this.protectedScopes.get(origin) === scope) this.protectedScopes.delete(origin);
    };
    const member: ProtectedPublicMember = { ...witness, release };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(release, Math.max(0, member.expiresAt - Date.now()));
      timer.unref();
    };
    members.add(member);
    this.protectedPublicMemberCount++;
    arm();
    member.signal.addEventListener("abort", release, { once: true });
    if (member.signal.aborted || Date.now() >= member.expiresAt) { release(); return null; }
    const renew: NativeProtectedOriginLease["renew"] = next => {
      const now = Date.now();
      const prior = member.expiresAt;
      const nextExpiry = next.expiresAtMs;
      if (!members.has(member) || this.protectedScopes.get(origin) !== scope || this.quarantined ||
          !this.memberLive(member, now) || !Number.isSafeInteger(nextExpiry) || nextExpiry <= prior ||
          !(nextExpiry - now <= 60_000) || typeof next.isCurrent !== "function") return false;
      const check = () => next.isCurrent();
      if (!this.memberLive({ signal: member.signal, expiresAt: nextExpiry, isCurrent: check }, Date.now()) ||
          Date.now() >= prior || this.quarantined || !members.has(member) || this.protectedScopes.get(origin) !== scope ||
          member.expiresAt !== prior || member.signal.aborted) return false;
      member.expiresAt = nextExpiry;
      member.isCurrent = check;
      arm();
      return true;
    };
    const confirmRetired = () => {
      if (!members.has(member)) this.pendingNativeRetirement.delete(member);
    };
    return Object.freeze(Object.assign(() => release(), { renew, confirmRetired }));
  }

  isOriginEnabled(origin: string, now = Date.now()): boolean {
    return this.protectedOrigins ? this.protectedScopeLive(this.protectedScopes.get(origin), origin, now)
      : this.isPrivateHostEnabled(originHost(origin), now);
  }

  private memberLive(member: Omit<ProtectedPublicMember, "release">, now: number): boolean {
    if (member.signal.aborted || now >= member.expiresAt) return false;
    try { return member.isCurrent() === true && !member.signal.aborted; } catch { return false; }
  }

  /** This is mounted by the protected bootstrap only after positive
   * kernel egress and native per-tab DNR readback on the same peer. It
   * does not authorize top-level navigation: only native exact DNR does. */
  enablePublicSubresources(input: Readonly<{ signal: AbortSignal; isCurrent(): boolean }>): (() => void) | null {
    if (!this.allowPublicSiteLeases || this.quarantined || this.publicResourceAuthoritySelected ||
        !(input.signal instanceof AbortSignal) || input.signal.aborted || typeof input.isCurrent !== "function") return null;
    const current = () => {
      try { return !input.signal.aborted && input.isCurrent() === true && !input.signal.aborted; }
      catch { return false; }
    };
    if (!current()) return null;
    const stop = () => {
      if (authority !== this.publicResourceAuthority) return;
      this.publicResourceAuthority = undefined;
      authority.signal.removeEventListener("abort", stop);
      this.retirePublicResourceTunnels();
    };
    const authority = Object.freeze({ signal: input.signal, current, stop });
    this.publicResourceAuthoritySelected = true;
    this.publicResourceAuthority = authority;
    input.signal.addEventListener("abort", stop, { once: true });
    if (!current()) { stop(); return null; }
    return stop;
  }

  private retirePublicResourceTunnels(): void {
    const pending = this.publicResourceScope;
    this.publicResourceScope = undefined;
    if (pending) this.drainProtectedConnections(pending);
  }

  private publicResourcesLive(authority: PublicResourceAuthority | undefined, now: number): authority is PublicResourceAuthority {
    if (!authority || authority !== this.publicResourceAuthority || this.quarantined || this.pendingNativeRetirement.size !== 0) return false;
    if (!authority.current()) { authority.stop(); return false; }
    let admitted = false;
    for (const scope of this.protectedScopes.values()) {
      for (const member of scope.members ?? []) {
        // Drop the collateral lane before any new work if a stale member
        // raced its timer/abort callback and still has native rules.
        if (!this.memberLive(member, now)) { member.release(); return false; }
        admitted = true;
      }
    }
    return admitted && authority === this.publicResourceAuthority && !this.quarantined && this.pendingNativeRetirement.size === 0;
  }

  private protectedScopeLive(scope: ProtectedProxyScope | undefined, origin: string, now = Date.now()): boolean {
    if (scope?.publicResources) {
      const host = originHost(origin);
      return scope === this.publicResourceScope && !this.deniedHosts.has(host) && !this.privateHosts.has(host) &&
        this.publicResourcesLive(scope.publicResources, now) && scope === this.publicResourceScope;
    }
    return scope !== undefined && scope === this.protectedScopes.get(origin) && !this.quarantined &&
      (scope.members ? [...scope.members].some(member => this.memberLive(member, now)) : now < scope.expiresAt) &&
      scope === this.protectedScopes.get(origin) && !this.quarantined;
  }

  private drainProtectedConnections(scope: ProtectedProxyScope): void {
    for (const close of scope.connections) close();
    scope.connections.clear();
  }

  private retireProtectedScope(scope: ProtectedProxyScope | undefined): void {
    if (!scope || scope !== this.protectedScopes.get(scope.origin)) return;
    this.protectedScopes.delete(scope.origin);
    clearTimeout(scope.timer);
    for (const member of scope.members ?? []) member.release();
    this.drainProtectedConnections(scope);
  }

  private handleConnect(
    request: IncomingMessage,
    client: Duplex,
    head: Buffer,
  ): void {
    if (!this.isAuthenticated(request)) {
      client.end(
        "HTTP/1.1 407 Proxy Authentication Required\r\n" +
          'Proxy-Authenticate: Basic realm="mcp-browser"\r\n' +
          "Connection: close\r\n\r\n",
      );
      return;
    }
    const target = parseBrowserConnectAuthority(request.url);
    if (!target) { client.end(CONNECT_DENIED); return; }
    if (this.protectedOrigins) {
      let scope = this.protectedScopes.get(target.origin);
      const authority = this.publicResourceAuthority;
      if (!scope && target.port === 443 && !this.privateHosts.has(normalizeHost(target.hostname)) &&
          !this.deniedHosts.has(normalizeHost(target.hostname)) && this.publicResourcesLive(authority, Date.now())) {
        scope = this.publicResourceScope ??= {
          origin: "", expiresAt: 0, connections: new Set(), publicResources: authority,
        };
      }
      if (!scope || target.port !== 443 ||
          (scope.publicResources && scope.connections.size >= MAX_PROTECTED_PUBLIC_RESOURCE_CONNECTIONS) ||
          !this.protectedScopeLive(scope, target.origin)) {
        client.end(CONNECT_DENIED);
        return;
      }
      void this.openProtectedTunnel(target, scope, client, head);
      return;
    }
    if (!this.isHostAllowed(target.hostname)) { client.end(CONNECT_DENIED); return; }
    this.pipeTunnel(target.port, normalizeHost(target.hostname), client, head);
  }

  private async openProtectedTunnel(
    target: ConnectTarget, scope: ProtectedProxyScope, client: Duplex, head: Buffer,
  ): Promise<void> {
    // Pause peer-provided bytes until a validated peer and live scope are known.
    client.pause();
    let resolver: Resolver | undefined;
    let deadline: NodeJS.Timeout | undefined;
    let retired = false;
    const current = () => !retired && !client.destroyed && this.protectedScopeLive(scope, target.origin);
    const cancel = () => {
      retired = true;
      resolver?.cancel();
      if (!client.destroyed) client.destroy();
    };
    scope.connections.add(cancel);
    client.once("close", cancel);
    try {
      let pinned: PublicAddress | undefined;
      if (isIP(target.hostname)) {
        pinned = publicAddress(target.hostname);
      } else {
        const name = absolutePublicDnsName(target.hostname);
        if (name && this.pendingProtectedDns < MAX_PROTECTED_DNS_PENDING) {
          this.pendingProtectedDns++;
          try {
            resolver = new Resolver({ timeout: PROTECTED_DNS_TIMEOUT_MS, tries: 1 });
            const resolveUntil = Date.now() + PROTECTED_DNS_TIMEOUT_MS;
            let timedOut = false;
            deadline = setTimeout(() => { timedOut = true; resolver?.cancel(); }, PROTECTED_DNS_TIMEOUT_MS);
            deadline.unref();
            const resolved = await approvedAddress(resolver, name);
            if (!timedOut && Date.now() < resolveUntil) pinned = resolved;
          } finally {
            clearTimeout(deadline);
            resolver?.cancel();
            this.pendingProtectedDns--;
          }
        }
      }
      if (!current()) { cancel(); return; }
      if (!pinned) { client.end(CONNECT_DENIED); return; }
      // Pass only a canonical IP literal. Neither Node's dial nor a fallback
      // may resolve the hostname a second time. Chrome still negotiates TLS
      // to its original authority, with its real SNI/certificate validation.
      this.pipeTunnel(target.port, pinned.address, client, head, { scope, origin: target.origin, pinned });
    } catch {
      if (current()) client.end(CONNECT_DENIED);
      else cancel();
    } finally {
      client.off("close", cancel);
      scope.connections.delete(cancel);
    }
  }

  private pipeTunnel(
    port: number, host: string, client: Duplex, head: Buffer,
    protectedPeer?: Readonly<{ scope: ProtectedProxyScope; origin: string; pinned: PublicAddress }>,
  ): void {
    const scope = protectedPeer?.scope;
    if (protectedPeer && !this.protectedScopeLive(scope, protectedPeer.origin)) { client.destroy(); return; }
    const upstream = netConnect(port, host);
    let closing = false;
    const closePair = (): void => {
      if (closing) return;
      closing = true;
      scope?.connections.delete(closePair);
      if (!upstream.destroyed) upstream.destroy();
      if (!client.destroyed) client.destroy();
    };
    scope?.connections.add(closePair);
    upstream.on("error", closePair);
    client.on("error", closePair);
    upstream.once("close", () => {
      scope?.connections.delete(closePair);
      if (!client.destroyed) client.destroy();
    });
    client.once("close", () => {
      scope?.connections.delete(closePair);
      if (!upstream.destroyed) upstream.destroy();
    });
    upstream.once("connect", () => {
      if (client.destroyed || upstream.destroyed) { closePair(); return; }
      if (protectedPeer) {
        const actual = upstream.remoteAddress ? publicAddress(upstream.remoteAddress) : undefined;
        if (!this.protectedScopeLive(scope, protectedPeer.origin) || upstream.remotePort !== port ||
            actual?.family !== protectedPeer.pinned.family || actual.address !== protectedPeer.pinned.address) {
          closePair();
          return;
        }
      }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
  }

  private async handleHttp(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.isAuthenticated(request)) {
      response.writeHead(407, {
        connection: "close",
        "proxy-authenticate": 'Basic realm="mcp-browser"',
      });
      response.end();
      return;
    }
    let target: URL;
    try {
      target = new URL(request.url ?? "");
    } catch {
      response.writeHead(400, { connection: "close" });
      response.end();
      return;
    }
    // The dedicated VM2 exposes only guarded HTTPS CONNECT. Never send an
    // absolute-form HTTP request or HTTP redirect through its legacy path.
    if (this.protectedOrigins || target.protocol !== "http:" || !this.isHostAllowed(target.hostname)) {
      response.writeHead(403, { connection: "close" });
      response.end();
      return;
    }
    const headers = { ...request.headers };
    delete headers["proxy-authorization"];
    delete headers["proxy-connection"];
    const upstream = httpRequest({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || 80,
      method: request.method,
      path: `${target.pathname}${target.search}`,
      headers,
    });
    const failHttp = (): void => {
      if (!upstream.destroyed) upstream.destroy();
      if (!response.headersSent) response.writeHead(502, { connection: "close" });
      if (!response.writableEnded) response.end();
    };
    upstream.on("error", failHttp);
    request.on("error", failHttp);
    response.on("error", () => {
      if (!upstream.destroyed) upstream.destroy();
      if (!request.destroyed) request.destroy();
    });
    upstream.once("response", (upstreamResponse) => {
      response.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.headers,
      );
      pipeline(upstreamResponse, response, () => undefined);
    });
    pipeline(request, upstream, (error) => {
      if (error) failHttp();
    });
  }

  private isAuthenticated(request: IncomingMessage): boolean {
    const raw = request.headers["proxy-authorization"];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value) return false;
    const actual = Buffer.from(value, "utf8");
    const expected = Buffer.from(this.authorizationHeader, "utf8");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  private isHostAllowed(value: string): boolean {
    const host = normalizeHost(value);
    if (this.deniedHosts.has(host)) return false;
    if (!this.privateHosts.has(host)) return true;
    return this.isPrivateHostEnabled(host, Date.now());
  }

  private isPrivateHostEnabled(host: string, now: number): boolean {
    if (this.quarantined) return false;
    const expiresAt = this.enabledPrivateHosts.get(host);
    if (expiresAt === undefined) return false;
    if (expiresAt <= now) {
      this.enabledPrivateHosts.delete(host);
      return false;
    }
    return true;
  }
}

function originHost(origin: string): string {
  return normalizeHost(new URL(origin).hostname);
}

function normalizeHost(value: string): string {
  return value
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLocaleLowerCase("en-US");
}

/** Parse one HTTP CONNECT authority without reconstructing TLS identity from
 * a transport hostname. HTTPS defaults to 443, including explicit :443. */
export function parseBrowserConnectAuthority(
  value: string | undefined,
): { hostname: string; port: number; origin: string } | undefined {
  if (!value) return undefined;
  const parts = /^(\[[a-f0-9:.]+\]|[a-z0-9._-]+)(?::([0-9]{1,5}))?$/iu.exec(value);
  if (!parts) return undefined;
  const port = parts[2] === undefined ? 443 : Number(parts[2]);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return undefined;
  try {
    const url = new URL("https://" + parts[1] + ":" + port);
    return { hostname: url.hostname.replace(/^\[|\]$/gu, ""), port, origin: url.origin };
  } catch { return undefined; }
}
