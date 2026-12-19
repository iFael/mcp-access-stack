import type { ClientRequest, IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { EDGE_PROTOCOL_VERSION } from "@mcp-access-stack/edge-protocol";
import WebSocket, { type ClientOptions } from "ws";
import { connectBrowserOnlyVm2Once } from "./browser-only-bootstrap.js";
import type { BrowserOnlySignerBinding } from "./browser-only-initial-proof-signer.js";

const ROLE_HEADER = "x-mcp-connector-role";
const ATTEMPT_HEADER = "x-mcp-browser-only-attempt";
const PROOF_HEADER = "x-mcp-browser-only-proof";
const INGRESS_HEADER = "x-mcp-browser-only-ingress";
const CANONICAL_INGRESS = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;
const ROLE = "browser-only";
const MAX_PROOF_BYTES = 4096;
const MAX_ISSUER_BYTES = 8192;
const MAX_FRAME_BYTES = 65_536;
const NETWORK_TIMEOUT_MS = 5_000;
const ATTEMPT = /^bca_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const COMPACT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![\s\S])/u;
const JSON_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/iu;

type Bootstrap = typeof connectBrowserOnlyVm2Once;
type Outcome = Awaited<ReturnType<Bootstrap>>;
type Transport = Parameters<Bootstrap>[2];
type Attempt = (transport: Transport) => Promise<Outcome>;

type ProvisionalSocket = {
  readonly readyState: number;
  terminate(): void;
  on(event: "error", listener: () => void): unknown;
  once(event: "open" | "error" | "close", listener: () => void): unknown;
  once(event: "unexpected-response", listener: (request: ClientRequest, response: IncomingMessage) => void): unknown;
};
type SecurePostOptions = Readonly<{
  method: "POST";
  headers: Readonly<Record<string, string>>;
  agent: false;
  rejectUnauthorized: true;
  signal: AbortSignal;
}>;
type PostReply = Readonly<{
  status: number;
  contentType: string;
  body: ReadableStream<Uint8Array> | null;
}>;
type Io<S extends ProvisionalSocket> = Readonly<{
  post(endpoint: string, options: SecurePostOptions, proof: string): Promise<PostReply>;
  dial(endpoint: string, options: ClientOptions): S;
}>;
type ProtectedIngress = Readonly<{ audience: string; token: string; lifetime: AbortSignal }>;
type Controls = Readonly<{ now?: () => number; signal?: AbortSignal; protectedIngress?: ProtectedIngress }>;
type Options<S extends ProvisionalSocket> = Controls & { io: Io<S> };
type Connection<S extends ProvisionalSocket> = Exclude<Outcome, { kind: "attached" }> | { kind: "attached"; socket: S };

const nativeIo: Io<WebSocket> = {
  post: (endpoint, options, proof) => new Promise((resolve, reject) => {
    // A one-shot HTTPS agent and Node's default hostname verification. No
    // fetch dispatcher, ambient cookie jar, redirect handling or TLS override.
    const request = httpsRequest(endpoint, options, response => {
      const types = response.headersDistinct["content-type"];
      const stream = response[Symbol.asyncIterator]();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = await stream.next();
          if (chunk.done) { controller.close(); return; }
          if (!(chunk.value instanceof Uint8Array)) {
            response.destroy();
            controller.error(new Error("Invalid connector response"));
            return;
          }
          controller.enqueue(chunk.value);
        },
        cancel() { response.destroy(); },
      });
      resolve({ status: response.statusCode ?? 0, contentType: types?.length === 1 ? types[0] ?? "" : "", body });
    });
    request.once("error", reject);
    request.end(proof);
  }),
  dial: (endpoint, options) => new WebSocket(endpoint, options),
};

function isCompact(proof: string): boolean {
  return proof.length > 0 && proof.length <= MAX_PROOF_BYTES && COMPACT.test(proof);
}

async function readSmallText(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string | null> {
  if (!body) return null;
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let bytes = 0;
  let text = "";
  let done = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) { done = true; return text + decoder.decode(); }
      bytes += chunk.value.byteLength;
      if (bytes > limit) return null;
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    if (!done) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function issuerEnvelope(body: string): Record<string, unknown> | null {
  try { return record(JSON.parse(body) as unknown); } catch { return null; }
}

function terminate(socket: ProvisionalSocket): void {
  try { socket.terminate(); } catch { /* No caller can obtain this socket. */ }
}

/** Native ws validates the upgrade and TLS before emitting open, including
 * the WS acceptance hash. Never treat an HTTP header or pre-open frame as ACK. */
function observeUpgrade(socket: ProvisionalSocket, signal: AbortSignal | undefined, remaining: number,
  windowOpen: () => boolean): Promise<"attached" | "denied" | "unconfirmed"> {
  return new Promise(resolve => {
    let finished = false;
    const result = (kind: "attached" | "denied" | "unconfirmed") => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancelled);
      resolve(kind);
    };
    const cancelled = () => result("unconfirmed");
    const timeout = setTimeout(cancelled, remaining);
    socket.on("error", () => {}); // Ignore raw handshake errors and post-close error events.
    socket.once("error", cancelled);
    socket.once("close", cancelled);
    socket.once("open", () => result(windowOpen() && socket.readyState === WebSocket.OPEN ? "attached" : "unconfirmed"));
    socket.once("unexpected-response", (request, response) => {
      const kind = response.statusCode === 403 && windowOpen() ? "denied" : "unconfirmed";
      result(kind);
      try { response.destroy(); } catch { /* Never reuse an upgrade response. */ }
      try { request.destroy(); } catch { /* Never follow a redirect. */ }
    });
    signal?.addEventListener("abort", cancelled, { once: true });
    if (!windowOpen()) cancelled();
  });
}

/** One isolated exchange over the fixed enrolled address. The injected I/O
 * seam is local, not a wire caller or an alternative to verifying the proof. */
export async function withBrowserOnlyWssTransport<S extends ProvisionalSocket>(
  audience: string, run: Attempt, { io, now = Date.now, signal: upstream, protectedIngress }: Options<S>,
): Promise<Connection<S>> {
  // Only the trusted runtime can provide this immutable per-endpoint input.
  // Neither the legacy bearer nor a signed possession request substitutes it.
  const ingress = protectedIngress?.token;
  if (protectedIngress?.audience !== audience || typeof ingress !== "string" || ingress.length !== 43 ||
      !CANONICAL_INGRESS.test(ingress) || !(protectedIngress.lifetime instanceof AbortSignal)) return { kind: "denied" };
  const signal = AbortSignal.any([protectedIngress.lifetime, ...(upstream ? [upstream] : [])]);
  let pending: S | undefined;
  let upgradeAgent: HttpsAgent | undefined;
  let handoff = false;
  let observedOpen = false;
  let ended = false;
  let phase: "request" | "attach" | undefined;
  let offeredAttempt: string | undefined;
  let requested = false;
  let presented = false;
  let expiresAtMs = 0;
  let upgradeDeadlineAtMs = 0;
  let lastReading = 0;
  const clock = () => {
    try {
      const reading = now();
      if (!Number.isSafeInteger(reading) || reading <= 0 || reading < lastReading) return NaN;
      lastReading = reading;
      return reading;
    } catch { return NaN; }
  };
  const windowOpen = () => {
    const sampledAtMs = clock();
    return !signal?.aborted && sampledAtMs < expiresAtMs && sampledAtMs < upgradeDeadlineAtMs;
  };
  const releaseUpgradeAgent = () => {
    const agent = upgradeAgent;
    upgradeAgent = undefined;
    try { agent?.destroy(); } catch { /* The socket is closed or was never handed off. */ }
  };

  try {
    const https = new URL(audience);
    if (signal?.aborted || audience.length > 512 || https.protocol !== "https:" ||
        audience !== https.origin + "/connector") return { kind: "denied" };
    https.searchParams.set("protocol", String(EDGE_PROTOCOL_VERSION));
    const wss = new URL(https);
    wss.protocol = "wss:";
    const transport: Transport = {
      async requestChallenge(request) {
        if (ended || requested || signal?.aborted || request.signal.aborted) return { kind: "denied" };
        requested = true;
        if (request.url !== https.href || request.method !== "POST" ||
            request.headers.get(ROLE_HEADER) !== ROLE || request.headers.get("content-type") !== "application/jwt" ||
            [...request.headers.keys()].length !== 2) return { kind: "denied" };
        const proof = await readSmallText(request.body, MAX_PROOF_BYTES);
        if (ended || !proof || !isCompact(proof) || !Number.isFinite(clock()) || signal?.aborted || request.signal.aborted) {
          return { kind: "denied" };
        }
        const requestSignal = AbortSignal.any([
          request.signal, AbortSignal.timeout(NETWORK_TIMEOUT_MS), ...(signal ? [signal] : []),
        ]);
        phase = "request";
        const response = await io.post(https.href, {
          method: "POST", headers: { [ROLE_HEADER]: ROLE, "content-type": "application/jwt", [INGRESS_HEADER]: ingress },
          agent: false, rejectUnauthorized: true, signal: requestSignal,
        }, proof);
        if (requestSignal.aborted || response.status !== 200 || !JSON_TYPE.test(response.contentType)) {
          if (response.body) void response.body.cancel().catch(() => {});
          return { kind: response.status === 403 && !requestSignal.aborted ? "denied" : "unconfirmed" };
        }
        const body = await readSmallText(response.body, MAX_ISSUER_BYTES);
        if (!body || requestSignal.aborted || !Number.isFinite(clock())) return { kind: "unconfirmed" };
        const envelope = issuerEnvelope(body);
        const attemptId = record(envelope?.challenge)?.attemptId;
        if (!envelope || envelope.kind !== "issued" || Object.keys(envelope).length !== 2 ||
            typeof attemptId !== "string" || attemptId.length !== 40 || !ATTEMPT.test(attemptId)) return { kind: "unconfirmed" };
        offeredAttempt = attemptId;
        return envelope;
      },
      async attach(input) {
        if (ended || presented) return "denied";
        presented = true;
        expiresAtMs = input.expiresAtMs;
        const dialingAtMs = clock();
        const remaining = Math.min(NETWORK_TIMEOUT_MS, expiresAtMs - dialingAtMs);
        upgradeDeadlineAtMs = dialingAtMs + remaining;
        if (!offeredAttempt || input.attemptId !== offeredAttempt || input.role !== ROLE || input.endpoint !== wss.href ||
            !Number.isSafeInteger(expiresAtMs) || !(remaining > 0) || signal?.aborted || !isCompact(input.proof)) return "denied";
        phase = "attach";
        upgradeAgent = new HttpsAgent({ keepAlive: false, maxSockets: 1, rejectUnauthorized: true });
        const candidate = io.dial(wss.href, {
          headers: { [ROLE_HEADER]: ROLE, [ATTEMPT_HEADER]: offeredAttempt, [PROOF_HEADER]: input.proof, [INGRESS_HEADER]: ingress },
          agent: upgradeAgent, rejectUnauthorized: true, followRedirects: false, perMessageDeflate: false,
          handshakeTimeout: remaining, maxPayload: MAX_FRAME_BYTES,
        });
        pending = candidate;
        candidate.once("close", releaseUpgradeAgent);
        const result = await observeUpgrade(candidate, signal, remaining, windowOpen);
        if (result === "attached" && !ended && pending === candidate) {
          observedOpen = true;
          return "attached";
        }
        if (pending === candidate) { pending = undefined; terminate(candidate); }
        return result === "attached" ? "unconfirmed" : result;
      },
    };
    const outcome = await run(transport);
    if (outcome.kind !== "attached") return outcome;
    if (!observedOpen || !pending || pending.readyState !== WebSocket.OPEN || !windowOpen()) {
      return { kind: "unconfirmed", phase: "attach" };
    }
    const attached = pending;
    const retire = () => terminate(attached);
    attached.once("close", () => signal.removeEventListener("abort", retire));
    signal.addEventListener("abort", retire, { once: true });
    if (!windowOpen()) {
      signal.removeEventListener("abort", retire);
      return { kind: "unconfirmed", phase: "attach" };
    }
    handoff = true;
    return { kind: "attached", socket: attached };
  } catch {
    // No proof/header/body/URL or transport error text leaves the adapter.
    return phase ? { kind: "unconfirmed", phase } : { kind: "denied" };
  } finally {
    ended = true;
    if (pending && !handoff) {
      const closing = pending;
      pending = undefined;
      terminate(closing);
    }
    if (!handoff) releaseUpgradeAgent();
  }
}

export function connectBrowserOnlyVm2Wss<S extends ProvisionalSocket>(binding: BrowserOnlySignerBinding, key: CryptoKey,
  options: Options<S>): Promise<Connection<S>>;
export function connectBrowserOnlyVm2Wss(binding: BrowserOnlySignerBinding, key: CryptoKey,
  controls?: Controls): Promise<Connection<WebSocket>>;
export function connectBrowserOnlyVm2Wss(binding: BrowserOnlySignerBinding, key: CryptoKey,
  options?: Controls & { io?: Io<ProvisionalSocket> }): Promise<Connection<ProvisionalSocket>> {
  const enrolled = Object.freeze({ ...binding });
  return withBrowserOnlyWssTransport(enrolled.audience, transport =>
    connectBrowserOnlyVm2Once(enrolled, key, transport, options?.now), { ...options, io: options?.io ?? nativeIo });
}
