import {
  createBrowserOnlyDesktopInputSequence, MAX_BROWSER_ONLY_DESKTOP_INPUT_MS, parseBrowserOnlyDesktopBinding,
  parseBrowserOnlyDesktopClient, type BrowserOnlyDesktopWireRequest,
} from "@vs-code-gpt/shared/browser-only-desktop-input";
import type { BrowserOnlyDesktopControl, DesktopControlSnapshot } from "./browser-only-desktop-control.js";
import { browserOnlyViewerPath } from "./browser-only-viewer-sessions.js";
import { browserVm2TabRef, isBrowserVm2TabRef } from "../../../../packages/mcp-core/src/browser-only-mcp-read-contract.js";
import { isBrowserOnlyViewerTaskId } from "../../../../packages/mcp-core/src/browser-only-inherited-authority.js";

const ticketBrand: unique symbol = Symbol();
export type BrowserOnlyDesktopDispatchTicket = Readonly<{ [ticketBrand]: true }>;
const outstandingDispatches = new WeakMap<BrowserOnlyDesktopDispatchTicket, BrowserOnlyDesktopWireRequest>();

/** A receipt or Viewer grant cannot manufacture a dispatch. The private,
 * synchronous invitation is bound to this exact event, then invalidated. */
export function consumeBrowserOnlyDesktopDispatchTicket(ticket: BrowserOnlyDesktopDispatchTicket,
  request: BrowserOnlyDesktopWireRequest): boolean {
  if (outstandingDispatches.get(ticket) !== request) return false;
  return outstandingDispatches.delete(ticket);
}

export const BROWSER_ONLY_DESKTOP_SETUP_PATH = "/setup/vm2/desktop";
const MAX_BODY = 4_096;
const MAX_SOCKET_MS = 120_000;
const PUBLIC_KEY = /^04[a-f0-9]{128}(?![\s\S])/u;
const SIGNATURE = /^[a-f0-9]{128}(?![\s\S])/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?![\s\S])/u;
const headers = Object.freeze({
  "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
});
const deny = () => new Response(null, { status: 404, headers });
const json = (value: unknown) => new Response(JSON.stringify(value), {
  status: 200, headers: { ...headers, "content-type": "application/json" },
});

export type BrowserOnlyDesktopScope = Readonly<{ runtimeId: string; browserEpoch: string; taskId: string; tabId: string }>;
/** Resolve only the B-only desktop subroute, never legacy control. Paths
 * are normalized exactly the same way as the canonical Viewer link. */
export function readBrowserOnlyDesktopSocketScope(request: Request, origin: string): BrowserOnlyDesktopScope | null {
  const url = originOf(request, origin);
  // Chromium's native WebSocket handshake may omit Fetch Metadata (crbug.com/40922285).
  // Only WSS accepts absence; a supplied token must be exactly same-origin.
  // This is a routing check, not authority: exact Origin, watch/session and
  // receipt-bound device proof are independently required below.
  const fetchSite = request.headers.get("sec-fetch-site");
  if (!url || url.hash || request.method !== "GET" || request.headers.has("authorization") ||
      request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
      (fetchSite !== null && fetchSite !== "same-origin")) return null;
  const parts = url.pathname.split("/");
  if (parts.length !== 8 || parts[0] !== "" || parts[1] !== "viewer" ||
      parts[2] !== "runtime" || parts[7] !== "desktop") return null;
  try {
    const [runtimeId, browserEpoch, taskId, tabId] = parts.slice(3, 7).map(decodeURIComponent);
    if (!runtimeId || !browserEpoch || !taskId || !tabId ||
        !runtimeId.startsWith("rt_") ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(runtimeId.slice(3)) ||
        !UUID.test(browserEpoch) || !isBrowserOnlyViewerTaskId(taskId) ||
        (!UUID.test(tabId) && !isBrowserVm2TabRef(tabId))) return null;
    const scope = Object.freeze({ runtimeId, browserEpoch, taskId, tabId });
    return url.pathname === browserOnlyViewerPath(scope) + "/desktop" ? scope : null;
  } catch { return null; }
}
type Socket = {
  accept(): void;
  close(code?: number, reason?: string): void;
  send(message: string): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  addEventListener(type: "close" | "error", listener: () => void): void;
};

export type BrowserOnlyDesktopRoutePorts = Readonly<{
  origin: string; enabled(): boolean;
  // This is only eligibility to challenge. It must authenticate the actual
  // current B watch session on the same route, without honoring any A cookie.
  canWatch(request: Request, scope: BrowserOnlyDesktopScope): Promise<boolean>;
  // The trusted server puts this accepted local socket in its exact B
  // receipt resolver. Nothing here makes a user-supplied scope authoritative.
  register(socket: object, scope: BrowserOnlyDesktopScope, request: Request, control: Readonly<{
    desktopId: string; lifetime: AbortSignal; retire(reason: "expired" | "retired"): void;
  }>): (() => void) | null;
  authority: Pick<BrowserOnlyDesktopControl, "beginPairing" | "confirmPairing" | "revoke" |
    "beginControl" | "confirmControl" | "controlFrameDigestRequired" | "dispatchControl" | "closeConnection">;
  // Must send synchronously on the exact current admitted B wire before it
  // returns the ACK promise. This forbids an await between the parent's
  // authorization fence and transmission; no A/legacy fallback or retries.
  forward(command: BrowserOnlyDesktopWireRequest, signal: AbortSignal,
    ticket: BrowserOnlyDesktopDispatchTicket): Promise<"applied" | "refused" | null> | null;
}>;

function originOf(request: Request, origin: string): URL | null {
  try {
    const url = new URL(request.url);
    return !request.signal.aborted && url.protocol === "https:" && url.origin === origin &&
      request.headers.get("origin") === origin && !url.search ? url : null;
  } catch { return null; }
}
function exact(v: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(v).length === fields.length && fields.every(field => Object.hasOwn(v, field));
}
async function readBoundedBody(request: Request): Promise<Record<string, unknown> | null> {
  if (!request.body || request.headers.get("content-type") !== "application/json") return null;
  const len = request.headers.get("content-length");
  if (len !== null && (!/^\d{1,5}$/u.test(len) || +len > MAX_BODY)) return null;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_BODY);
  let used = 0;
  try {
    for (;;) {
      if (request.signal.aborted) { void reader.cancel().catch(() => {}); return null; }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || used + value.byteLength > MAX_BODY) { void reader.cancel().catch(() => {}); return null; }
      bytes.set(value, used);
      used += value.byteLength;
    }
    if (len !== null && +len !== used) return null;
    const serialized = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
    const value: unknown = JSON.parse(serialized);
    return value !== null && typeof value === "object" && !Array.isArray(value) &&
      JSON.stringify(value) === serialized ? value as Record<string, unknown> : null;
  } catch { return null; }
  finally { bytes.fill(0); reader.releaseLock(); }
}

/** Exact optional subroute from the established authenticated setup. Mutating
 * desktop approval still requires the controller's owner/password recheck. */
export async function handleBrowserOnlyDesktopSetup(
  request: Request, ports: Pick<BrowserOnlyDesktopRoutePorts, "origin" | "enabled" | "authority">,
): Promise<Response> {
  const url = originOf(request, ports.origin);
  if (!url || url.pathname !== BROWSER_ONLY_DESKTOP_SETUP_PATH || request.method !== "POST" ||
      request.headers.get("sec-fetch-site") !== "same-origin") return deny();
  const b = await readBoundedBody(request);
  if (!b) return deny();
  try {
    if (b.action === "begin" && ports.enabled() && exact(b, ["action", "publicKey"]) &&
        typeof b.publicKey === "string" && PUBLIC_KEY.test(b.publicKey)) {
      const value = await ports.authority.beginPairing(request, b.publicKey);
      return value ? json(value) : deny();
    }
    if (typeof b.password !== "string" || !b.password || b.password.length > 2_048) return deny();
    if (b.action === "confirm" && ports.enabled() && exact(b, ["action", "id", "signature", "choice", "password"]) &&
        typeof b.id === "string" && UUID.test(b.id) && typeof b.signature === "string" && SIGNATURE.test(b.signature) &&
        b.choice === "approve-this-desktop" &&
        await ports.authority.confirmPairing(request, b.id, b.signature, b.choice, b.password)) return json({ approved: true });
    if (b.action === "revoke" && exact(b, ["action", "expectedRevision", "choice", "password"]) &&
        typeof b.expectedRevision === "number" && Number.isSafeInteger(b.expectedRevision) && b.expectedRevision > 0 &&
        b.choice === "revoke-this-desktop" &&
        await ports.authority.revoke(request, b.expectedRevision, b.choice, b.password)) return json({ revoked: true });
    return deny();
  } catch { return deny(); }
}

function selected(s: DesktopControlSnapshot, scope: BrowserOnlyDesktopScope) {
  return s.runtimeId === scope.runtimeId && s.browserEpoch === scope.browserEpoch && s.taskId === scope.taskId &&
    (s.tabId === scope.tabId || browserVm2TabRef(s.operationId) === scope.tabId);
}
function project(s: DesktopControlSnapshot) {
  const { ownerUserId, registrationId, runtimeId, browserEpoch, operationId, attemptId, sessionId, taskId,
    slotRevision, connectionGeneration, sitePolicyRevision, originSha256, siteId, tabId, selectionRevision, leaseExpiresAtMs } = s;
  return parseBrowserOnlyDesktopBinding({ ownerUserId, registrationId, runtimeId, browserEpoch, operationId,
    attemptId, sessionId, taskId, slotRevision, connectionGeneration, policyRevision: sitePolicyRevision,
    originSha256, siteId, tabId, selectionRevision, leaseExpiresAtMs });
}

function isCanonicalDesktopUpgrader(request: Request, pagePath: string, scope: BrowserOnlyDesktopScope,
  ports: BrowserOnlyDesktopRoutePorts): boolean {
  if (!ports.enabled() || pagePath !== browserOnlyViewerPath(scope)) return false;
  const canonical = readBrowserOnlyDesktopSocketScope(request, ports.origin);
  return canonical !== null && browserOnlyViewerPath(canonical) === pagePath;
}

export async function serveBrowserOnlyDesktopSocket(
  request: Request, pagePath: string, scope: BrowserOnlyDesktopScope, socket: Socket, ports: BrowserOnlyDesktopRoutePorts,
): Promise<boolean> {
  if (!isCanonicalDesktopUpgrader(request, pagePath, scope, ports)) return false;
  let release: (() => void) | null = null;
  let closed = false;
  let processing = false;
  let authenticated = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const life = new AbortController();
  const id = crypto.randomUUID();
  const order = createBrowserOnlyDesktopInputSequence();
  const stop = (refresh = false) => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    life.abort();
    order.close();
    ports.authority.closeConnection(socket);
    try { release?.(); } catch { /* Map cleanup cannot grant access. */ }
    try { socket.close(refresh ? 4001 : 1008, refresh ? "refresh control" : "control unavailable"); }
    catch { /* Closed or not accepted. */ }
  };
  try {
    if (!await ports.canWatch(request, scope) || request.signal.aborted || !ports.enabled()) return false;
    release = ports.register(socket, scope, request, Object.freeze({ desktopId: id, lifetime: life.signal,
      // A clean, planned native expiry permits a new PoP challenge only. An
      // uncertain or in-flight input and all revocation stay terminal.
      retire: reason => stop(reason === "expired" && authenticated && !processing),
    }));
    if (!release) return false;
    const challenge = await ports.authority.beginControl(request, socket);
    if (!challenge || Date.now() >= challenge.expiresAtMs || request.signal.aborted) { stop(); return false; }
    socket.accept();
    timer = setTimeout(stop, Math.max(0, challenge.expiresAtMs - Date.now()));
    socket.addEventListener("close", () => stop());
    socket.addEventListener("error", () => stop());
    socket.addEventListener("message", async message => {
      if (closed || processing || !ports.enabled()) { stop(); return; }
      processing = true;
      try {
        const parsed = parseBrowserOnlyDesktopClient(message.data);
        if (!parsed) { stop(); return; }
        if (!authenticated) {
          if (parsed.type !== "proof" || parsed.id !== challenge.id ||
              !await ports.authority.confirmControl(socket, parsed.id, parsed.signature) || closed) { stop(); return; }
          const frameDigestRequired = ports.authority.controlFrameDigestRequired(socket);
          if (frameDigestRequired === null) { stop(); return; }
          authenticated = true;
          clearTimeout(timer);
          timer = setTimeout(stop, MAX_SOCKET_MS);
          socket.send(JSON.stringify({ type: "ready", frameDigestRequired }));
          return;
        }
        if (parsed.type !== "input" || !order.begin(parsed.sequence)) { stop(); return; }
        const outbound: { pending: Promise<"applied" | "refused" | null> | null; expiresAtMs: number } = { pending: null, expiresAtMs: 0 };
        const admitted = await ports.authority.dispatchControl(socket, s => {
          if (closed || life.signal.aborted || !selected(s, scope) || !ports.enabled()) return false;
          if (s.nativeProvider === true && !parsed.event.frameDigest) return false;
          const binding = project(s);
          if (!binding) return false;
          const expiresAtMs = Math.min(Date.now() + MAX_BROWSER_ONLY_DESKTOP_INPUT_MS, s.leaseExpiresAtMs, s.expiresAtMs);
          if (expiresAtMs <= Date.now()) return false;
          outbound.expiresAtMs = expiresAtMs;
          const command: BrowserOnlyDesktopWireRequest = Object.freeze({ type: "desktop-input", version: 1,
            requestId: crypto.randomUUID(), desktopId: id, sequence: parsed.sequence, expiresAtMs, binding, event: parsed.event });
          const ticket: BrowserOnlyDesktopDispatchTicket = Object.freeze({ [ticketBrand]: true as const });
          outstandingDispatches.set(ticket, command);
          try { outbound.pending = ports.forward(command, life.signal, ticket); }
          finally { outstandingDispatches.delete(ticket); }
          return outbound.pending !== null;
        });
        let inputTimer: ReturnType<typeof setTimeout> | undefined;
        let result: "applied" | "refused" | null = null;
        try {
          if (admitted && outbound.pending) result = await Promise.race([
            outbound.pending,
            new Promise<null>(resolve => {
              inputTimer = setTimeout(() => resolve(null), Math.max(0, outbound.expiresAtMs - Date.now()));
            }),
          ]);
        } finally { clearTimeout(inputTimer); }
        if (closed || !order.finish(parsed.sequence, result ?? "uncertain")) { stop(); return; }
        socket.send(JSON.stringify({ type: "applied", sequence: parsed.sequence }));
      } catch { stop(); }
      finally { processing = false; }
    });
    socket.send(JSON.stringify({ type: "challenge", ...challenge }));
    return true;
  } catch { stop(); return false; }
}

export async function handleBrowserOnlyDesktopSocket(
  request: Request, pagePath: string, scope: BrowserOnlyDesktopScope, ports: BrowserOnlyDesktopRoutePorts,
): Promise<Response> {
  if (!isCanonicalDesktopUpgrader(request, pagePath, scope, ports)) return deny();
  try {
    const host = globalThis as typeof globalThis & {
      WebSocketPair?: new () => Readonly<{ 0: WebSocket; 1: Socket }>;
    };
    if (typeof host.WebSocketPair !== "function") return deny();
    const pair = new host.WebSocketPair();
    if (!await serveBrowserOnlyDesktopSocket(request, pagePath, scope, pair[1], ports)) return deny();
    // Preserve the Worker-specific upgrade capability, without making shared
    // Node/Jammy builds depend on ambient Cloudflare WebSocket types.
    const upgrade: ResponseInit & { webSocket: WebSocket } = { status: 101, webSocket: pair[0] };
    return new Response(null, upgrade);
  } catch { return deny(); }
}
