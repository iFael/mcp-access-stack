// Isolated composition only. The ordinary companion never imports this module.
import { DesktopOAuthClient, type DesktopOAuthAccessToken, type DesktopOAuthClientOptions }
  from "@vs-code-gpt/remote-mcp-gateway/dist/companion/desktop-oauth.js";
import { CompanionConnector, type CompanionConnectorOptions }
  from "@vs-code-gpt/remote-mcp-gateway/dist/companion/connector.js";
import { Agent, request } from "node:https";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import WebSocket from "ws";

const issuer = "https://mcp-access-stack.rafaeldamasio77.workers.dev/";
const resource = issuer + "mcp";
const repositoryId = "repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767";
const scope = "workspaces:read";
const predecessor = "1e9cf46ad49287450d03ca697655e141abc89aed";
export type Selection = Readonly<{
  ownerId: string; clientId: string; deviceId: string;
  operationId: string; action: "prepare" | "activate" | "revert"; mainSha: string;
}>;
// Independent custody authenticates both endpoints before delivering anything.
// Its signal must fire even if a duplicated handle delays EOF.
type Presence = Readonly<{ pin: string; until: number; lost: AbortSignal }>;
export type PrivateDelivery = Readonly<{ input: Readable; lost: AbortSignal; presence?: Presence }>;

type Options = Omit<CompanionConnectorOptions, "edgeBaseUrl" | "webSocketFactory" | "oauth">;

export function qualificationDesktop(auth: DesktopOAuthClientOptions, options: Options) {
  if (auth.edgeBaseUrl.href !== issuer) throw unavailable();
  // This composition can witness only an already enrolled device. It never
  // accepts the first device identity assigned by a fresh registration.
  const device = options.repositories.getDeviceId();
  requireLive(typeof device === "string" && device.startsWith("dev_") && uuid(device.slice(4)));
  const enrolled = () => {
    try { return options.repositories.getDeviceId() === device; }
    catch { return false; }
  };
  const end = new AbortController();
  let requested = false, spent = false;
  let original: WebSocket | undefined, session: DesktopOAuthAccessToken | undefined;
  const withdraw = () => { session = undefined; end.abort(); };

  // Only the companion acquires its normal credential. Any later acquisition,
  // including a cached one, ends this one-shot qualification permanently.
  class OwnerOAuth extends DesktopOAuthClient {
    override async getAccessToken(signal?: AbortSignal) {
      if (requested) withdraw();
      requested = true;
      const current = await super.getAccessToken(signal);
      if (!end.signal.aborted) session = Object.freeze({ ...current });
      return current;
    }
    override invalidateAccessToken() { withdraw(); super.invalidateAccessToken(); }
    override clearAuthorization() { withdraw(); return super.clearAuthorization(); }
  }
  class OwnerCompanion extends CompanionConnector {
    override stop() { withdraw(); super.stop(); }
  }

  // A missing ID on companion-ready would ask the issuer to enroll a new
  // device. Guard the actual hello and its response as well as bind().
  function sameDevice(id: string) {
    if (id !== device || !enrolled()) { withdraw(); throw unavailable(); }
    return id;
  }
  const repositories = new Proxy(options.repositories, {
    get(target, key) {
      if (key === "getDeviceId") return () => sameDevice(device);
      if (key === "setDeviceId") return (id: string) => target.setDeviceId(sameDevice(id));
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const oauth = new OwnerOAuth({ ...auth, edgeBaseUrl: new URL(issuer) });
  const companion = new OwnerCompanion({
    ...options, oauth, repositories, edgeBaseUrl: new URL(issuer),
    webSocketFactory(url, config) {
      if (url.href !== new URL("/companion", issuer.replace("https:", "wss:")).href) throw unavailable();
      if (original || !session || config.headers?.authorization !== "Bearer " + session.accessToken) withdraw();
      const socket = new WebSocket(url, {
        ...config, agent: new Agent({ keepAlive: false }), followRedirects: false, rejectUnauthorized: true,
      });
      if (!end.signal.aborted) {
        original = socket;
        socket.once("close", withdraw).once("error", withdraw);
      }
      return socket;
    },
  });
  const live = () => !end.signal.aborted && enrolled() && original?.readyState === WebSocket.OPEN &&
    companion.diagnosticConnectionState === "registered";

  async function bind(selection: Selection, source: PrivateDelivery): Promise<never> {
    let input: Readable | undefined;
    try {
      input = source.input;
      const lost = source.lost;
      if (spent || !live() || !session || selection.deviceId !== device || !(lost instanceof AbortSignal) || lost.aborted || lost === end.signal ||
          !(input instanceof Readable) || Object.getPrototypeOf(input) !== Readable.prototype ||
          "write" in input || "fd" in input || "path" in input || input.readableObjectMode || input.readableEncoding ||
          input.readableFlowing !== null || !input.readable || input.readableLength || input.listenerCount("readable") ||
          input.listenerCount("data")) throw unavailable();
      spent = true;
      const current = session;
      session = undefined;
      const presence = source.presence;
      const lifetime = AbortSignal.any([lost, end.signal, ...(presence ? [presence.lost] : [])]);
      if (presence && (presence.lost === lost || lifetime.aborted)) throw unavailable();
      const announce = () => {
        if (!presence) return;
        const { pin, until } = presence;
        const { operationId, action, mainSha } = selection;
        requireLive(
          live() &&
            !lifetime.aborted &&
            !!original &&
            digest(pin) &&
            Number.isSafeInteger(until) &&
            until > Date.now() &&
            until - Date.now() <= 1_800_000,
        );
        original.send(JSON.stringify(["vm1-seen-v1", operationId, action, mainSha, pin, until]), (error) => {
          if (error) withdraw();
        });
      };
      await observe(current, selection, input, live, lifetime, announce, presence);
    } catch { throw unavailable(); }
    finally {
      withdraw();
      try { input?.destroy(); } catch {}
    }
    throw unavailable();
  }
  return Object.freeze({ companion, bind });
}

function unavailable() { return new Error("VM1 observation unavailable"); }

function requireLive(value: unknown): asserts value {
  if (!value) throw unavailable();
}
function uuid(s: unknown): s is string {
  return typeof s === "string" && s.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(s);
}

async function identity(authorization: string, name: "get_current_user" | "get_repository", signal: AbortSignal) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const id = randomUUID();
    const args = name === "get_repository" ? { repositoryId } : {};
    const failed = () => { signal.removeEventListener("abort", failed); reject(unavailable()); };
    if (signal.aborted) return failed();
    signal.addEventListener("abort", failed, { once: true });
    const req = request(resource, {
      method: "POST", agent: false, rejectUnauthorized: true, signal,
      headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
    }, res => {
      let size = 0;
      const parts: Buffer[] = [];
      res.on("error", failed);
      res.on("data", (part: Buffer) => {
        size += part.length;
        if (size > 8192) { res.destroy(); failed(); }
        else parts.push(part);
      });
      res.on("end", () => {
        try {
          requireLive(res.statusCode === 200 && res.complete && size <= 8192);
          const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
          requireLive(body.jsonrpc === "2.0" && body.id === id && !body.error &&
            !body.result.isError && body.result.structuredContent);
          signal.removeEventListener("abort", failed);
          resolve(body.result.structuredContent);
        } catch { failed(); }
      });
    });
    req.on("error", failed);
    req.end(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
  });
}

async function observe(current: DesktopOAuthAccessToken, selection: Selection, input: Readable,
                       live: () => boolean, sessionLoss: AbortSignal, announce:()=>void, presence?:Presence) {
  const { ownerId, clientId, operationId, action, mainSha } = selection;
  requireLive(uuid(operationId) && operationId !== "6c163088-33eb-4f0a-bc73-38c0bd6e2e53" &&
    (action === "prepare" || action === "activate" || action === "revert") &&
    typeof mainSha === "string" && mainSha.length === 40 && /^[a-f0-9]+$/u.test(mainSha) &&
    mainSha !== "0".repeat(40) && mainSha !== predecessor);
  const token = current.accessToken;
  requireLive(current.scope === scope && Number.isSafeInteger(current.expiresAtMs) &&
    token.length <= 8185 && /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/u.test(token));
  // Local claims can only narrow the window. The issuer authenticates both
  // reads and the upgrade. No identity comes from the delivery channel.
  const fields = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));
  requireLive(fields.iss === issuer && fields.aud === resource && fields.scope === scope &&
    fields.owner_scope === "owner" && Number.isSafeInteger(fields.exp) && Number.isSafeInteger(fields.iat) &&
    fields.iat * 1000 <= Date.now());
  const expiresAt = Math.min(current.expiresAtMs, fields.exp * 1000);
  const started = performance.now(), before = Date.now();
  const budget = expiresAt - before;
  requireLive(budget > 0 && budget <= 2147483647);
  const closed = new AbortController();
  const signal = AbortSignal.any([sessionLoss, closed.signal, AbortSignal.timeout(budget)]);
  const stop = () => closed.abort();
  const ready = () => live() && !signal.aborted && Date.now() < expiresAt && input.readable;
  const authorization = "Bearer " + token;
  input.once("error", stop).once("end", stop).once("close", stop).once("pause", stop);
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const checks = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    requireLive(ready());
    const user = await identity(authorization, "get_current_user", checks);
    const owner = user.id;
    requireLive(ready() && typeof owner === "string" && owner.startsWith("usr_") &&
      uuid(owner.slice(4)) && fields.user_id === owner && fields.sub === "user:" + owner);
    const repo = await identity(authorization, "get_repository", checks);
    requireLive(ready() && repo.id === repositoryId && repo.name === "mcp-access-stack" && repo.role === "owner");
    // No private input is read until the issuer has authenticated this exact
    // access and both the preselected subject and registered client match.
    requireLive(owner === ownerId && typeof clientId === "string" && clientId.startsWith("mcp-") &&
      uuid(clientId.slice(4)) && fields.client_id === clientId);
    announce();
    let last = before, deadline = expiresAt;
    let until = started + budget, silence = 0;
    function arm(begin = performance.now()) {
      clearTimeout(timer);
      silence = Math.min(until, begin + 10000);
      timer = setTimeout(stop, Math.max(1, Math.ceil(silence - performance.now())));
    }
    function currentWindow() {
      const now = Date.now();
      requireLive(ready() && now >= last && now < deadline && performance.now() < silence &&
        input.readableFlowing === true && input.listenerCount("readable") === 0 && input.listenerCount("data") === 1);
      last = now;
    }

    const ended = Promise.withResolvers<void>();
    signal.addEventListener("abort", () => ended.resolve(), { once: true });
    let partial = Buffer.alloc(0);
    function receive(chunk: Buffer) {
      try {
        currentWindow();
        requireLive(!socket && Buffer.isBuffer(chunk) && chunk.length > 0 && chunk.length + partial.length <= 392);
        partial = Buffer.concat([partial, chunk]);
        const end = partial.indexOf(10);
        if (end < 0) return;
        requireLive(end === partial.length - 1 && !partial.subarray(0, end).some(b => b < 32 || b > 126));
        const raw = partial.subarray(0, end).toString("ascii");
        partial = Buffer.alloc(0);
        const [proposal, pin] = JSON.parse(raw);
        requireLive(raw === JSON.stringify([proposal, pin]) && typeof proposal === "string" &&
          proposal.length <= 320 && digest(pin));
        const parts = proposal.split(".");
        const [tag, op, phase, main, intent, challenge, issued, expires, attempt] = parts;
        requireLive(parts.length === 9 && tag === "first-v2" && op === operationId && phase === action &&
          main === mainSha && digest(intent) && digest(challenge) && uuid(attempt) &&
          issued && expires && /^[1-9][0-9]{12}$/u.test(issued) && /^[1-9][0-9]{12}$/u.test(expires));
        const start = Number(issued), finish = Number(expires);
        currentWindow();
        requireLive(!presence || (presence.pin === pin && presence.until === finish));
        requireLive(start <= last && last < finish && finish - start <= 1800000);
        const ordered = ["vm1-first-session-v2", repositoryId, owner, operationId, action,
          predecessor, mainSha, intent, challenge, start, finish];
        requireLive(createHash("sha256").update(JSON.stringify(ordered)).digest("hex") === pin);
        deadline = Math.min(deadline, finish);
        until = Math.min(until, performance.now() + (deadline - last));
        currentWindow();
        arm();
        currentWindow();

        const seen = new Set([challenge]);
        let id: string | undefined, sequence = 1, pending = false, opened = false;
        const client = socket = new WebSocket(resource.replace("https:", "wss:"), {
          agent: false, followRedirects: false, rejectUnauthorized: true, perMessageDeflate: false, maxPayload: 256,
          handshakeTimeout: Math.max(1, Math.ceil(silence - performance.now())),
          headers: { authorization, "x-mcp-vm1-observation": proposal },
        });
        client.on("error", stop).once("close", stop);
        client.once("open", () => {
          try { currentWindow(); requireLive(!client.protocol && client.readyState === WebSocket.OPEN); opened = true; }
          catch { stop(); }
        });
        client.on("message", (data, binary) => {
          try {
            currentWindow();
            requireLive(opened && !pending && !binary && client.readyState === WebSocket.OPEN && Buffer.isBuffer(data) &&
              data.length > 0 && data.length <= 256 && !data.some(b => b < 32 || b > 126));
            const text = data.toString("ascii");
            const [, observation, , , nonce] = JSON.parse(text);
            requireLive(uuid(observation) && (sequence === 1 || observation === id) && digest(nonce) &&
              nonce !== pin && !seen.has(nonce) &&
              text === JSON.stringify(["vm1-owner-probe-v1", observation, pin, sequence, nonce]));
            seen.add(nonce);
            id = observation;
            pending = true;
            currentWindow();
            client.send(JSON.stringify(["vm1-owner-ack-v1", id, pin, sequence, nonce]), error => {
              try {
                currentWindow();
                requireLive(!error && client.readyState === WebSocket.OPEN && sequence < 65536);
                sequence++;
                pending = false;
                arm();
              } catch { stop(); }
            });
          } catch { stop(); }
        });
      } catch { stop(); }
    }
    requireLive(ready() && !input.readableLength && input.readableFlowing === null);
    arm(started);
    input.on("data", receive);
    try { await ended.promise; }
    finally { input.off("data", receive); }
  } finally {
    clearTimeout(timer);
    stop();
    try { socket?.terminate(); } catch {}
  }
}

function digest(s: unknown): s is string {
  return typeof s === "string" && s.length === 64 && /^[0-9a-f]+$/u.test(s) && s !== "0".repeat(64);
}
