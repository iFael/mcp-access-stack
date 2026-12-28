/** Volatile, non-authorizing bridge for the import-only owner composition.
 * No persisted socket can resume a phase. Only a trusted caller can open one.
 */
import {
  offerId,
  ownerFrame,
  ownerFramePrefix,
  ownerSilenceMs,
  readOwnerFrame,
  type OwnerBinding,
  type OwnerSocket,
} from "@mcp-access-stack/edge-protocol/vm1-owner-transport";
import { EDGE_PROTOCOL_VERSION, type ConnectorRuntimeIdentity } from "@mcp-access-stack/edge-protocol";
import { connectorPrefix } from "./vm1-owner-pair.js";
import { connectorTokenMatches } from "../protocol.js";
import type { firstOwnerSession } from "./vm1-owner-session.js";

type Observer = ReturnType<typeof firstOwnerSession>;
type Session = Awaited<ReturnType<Observer["open"]>>;
type Snapshot = { receipt: string; runtime: ConnectorRuntimeIdentity };
type Link = {
  socket: WebSocket;
  hello: string;
  read: () => Snapshot | undefined;
  identity?: OwnerSocket;
  snapshot?: string;
  spent: Set<string>;
};
type Attempt = {
  link: Link;
  key: OwnerBinding;
  stop: AbortController;
  expires: number;
  timer?: ReturnType<typeof setTimeout>;
  session?: Session;
  busy: boolean;
  replied?: boolean;
  last: number;
};
const unavailable = () => new Error("VM1 observation unavailable");
function ensure(value: unknown): asserts value {
  if (!value) throw unavailable();
}

type Phase = {
  signal: AbortSignal;
  ready(runtime: ConnectorRuntimeIdentity): boolean;
  presented?(raw: string, link: OwnerSocket): void;
  wait(key: OwnerBinding): boolean | Promise<boolean>;
  stop(): void;
  afterStop?(): (() => void) | undefined;
};

export function createOwnerTransport(rawStore: DurableObjectStorage, observer: Observer, phase?: Phase) {
  let link: Link | undefined;
  let active: Attempt | undefined;

  async function admits(request: Request, expected: string | undefined, origin: string | undefined) {
    if (
      !expected ||
      expected.length < 32 ||
      !origin ||
      request.method !== "GET" ||
      request.signal.aborted ||
      request.headers.has("cookie") ||
      request.headers.has("origin") ||
      request.headers.has("sec-websocket-protocol") ||
      new URL(request.url).protocol !== "https:" ||
      request.url !== new URL("/connector?protocol=" + EDGE_PROTOCOL_VERSION, origin).href
    )
      return false;
    return (
      (await connectorTokenMatches(request.headers.get("authorization"), expected)) && !request.signal.aborted
    );
  }
  function end(slot: Attempt | undefined, notify = true) {
    if (!slot || slot !== active) return;
    active = undefined;
    clearTimeout(slot.timer);
    slot.stop.abort();
    slot.session?.close();
    phase?.stop();
    if (notify && slot.link.socket.readyState === WebSocket.OPEN) {
      try {
        slot.link.socket.send(ownerFrame(slot.key, ["stop"]));
      } catch {
        /* Host also has its own deadline. */
      }
    }
  }
  function disconnect(socket?: WebSocket, closeCode?: number) {
    if (socket && link?.socket !== socket) return;
    const negotiated = link?.identity !== undefined;
    const offered = link !== undefined;
    link = undefined;
    end(active);
    if (offered) phase?.stop();
    // The hibernation API may deliver the peer's Close while still CLOSING.
    // Revoke first. Only answer an actual normal close of the negotiated link.
    if (negotiated && closeCode === 1000 && socket?.readyState === WebSocket.CLOSING) {
      try {
        socket.close(1000);
      } catch {
        /* The peer may already be gone. The link stays terminal. */
      }
    }
  }
  function offer(socket: WebSocket, read: Link["read"]) {
    disconnect();
    if (phase?.signal.aborted) return {};
    const hello = crypto.randomUUID();
    link = { socket, hello, read, spent: new Set() };
    return { vm1ObservationV1: hello };
  }
  function ready(socket: WebSocket, raw: string, duplicate: boolean) {
    if (link?.socket !== socket) return;
    const snapshot = link.read();
    if (duplicate || link.identity || !snapshot || offerId(raw, "connector-ready") !== link.hello) {
      return disconnect(socket);
    }
    if (phase && !phase.ready(snapshot.runtime)) phase.stop();
    link.snapshot = JSON.stringify(snapshot);
    link.identity = {
      hello: link.hello,
      instance: snapshot.runtime.connectorInstanceId,
      generation: snapshot.runtime.connectionGeneration,
    };
  }
  function live(slot: Attempt) {
    const now = Date.now();
    ensure(
      active === slot &&
        slot.link === link &&
        link.identity &&
        !slot.stop.signal.aborted &&
        !slot.session?.signal.aborted &&
        now >= slot.last &&
        now - slot.last < ownerSilenceMs &&
        now < slot.expires &&
        link.socket.readyState === WebSocket.OPEN &&
        JSON.stringify(link.read()) === link.snapshot,
    );
    return now;
  }
  function confirmed(slot: Attempt) {
    slot.last = live(slot);
    clearTimeout(slot.timer);
    slot.timer = setTimeout(() => end(slot), Math.min(ownerSilenceMs, slot.expires - slot.last));
  }
  async function open(request: Request, scope: unknown) {
    const slot = active;
    ensure(slot && !slot.busy && !slot.session);
    try {
      live(slot);
      ensure(
        !request.headers.has("origin") &&
          !request.headers.has("cookie") &&
          !request.headers.has("sec-websocket-protocol") &&
          !request.headers.has("x-mcp-vm1-observation"),
      );
      slot.busy = true;
      const session = await observer.open(request, scope, {
        scope: slot.key.scope,
        until: slot.key.until,
        signal: slot.stop.signal,
      });
      if (slot !== active) {
        session.close();
        throw unavailable();
      }
      slot.session = session;
      slot.expires = session.sessionExpiresAt;
      session.signal.addEventListener("abort", () => end(slot), { once: true });
      confirmed(slot);
      slot.busy = false;
      slot.link.socket.send(ownerFrame(slot.key, ["open", session.observationId, slot.expires]));
      live(slot);
      return Object.freeze({ peer: session.peer, signal: session.signal, close: session.close });
    } catch {
      end(slot);
      throw unavailable();
    }
  }
  // Capture the actual pending attempt before any authentication awaits.
  // Unknown bearers and unrelated proposals cannot take or abort the slot.
  async function match(request: Request, authenticate: () => Promise<{ input: unknown; digest: string; attempt: string }>) {
    const slot = active;
    ensure(slot && !slot.busy && !slot.session);
    live(slot);
    const { input, digest, attempt } = await authenticate();
    ensure(slot === active && digest === slot.key.scope && attempt === slot.key.attempt && !request.signal.aborted);
    return open(request, input);
  }
  async function processFrame(current: Link, raw: string) {
    let slot = active;
    try {
      ensure(current.identity && JSON.stringify(current.read()) === current.snapshot);
      const frame = readOwnerFrame(raw, slot?.key ?? current.identity);
      ensure(frame);
      const { key, payload } = frame;
      if (!slot) {
        const now = Date.now();
        ensure(
          payload[0] === "wait" &&
            now < key.until &&
            key.until - now <= 1_800_000 &&
            !current.spent.has(key.attempt) &&
            current.spent.size < 64,
        );
        current.spent.add(key.attempt);
        active = slot = {
          link: current,
          key,
          stop: new AbortController(),
          last: now,
          expires: key.until,
          busy: !!phase,
        };
        const pending = slot;
        phase?.signal.addEventListener("abort", () => end(pending), { once: true, signal: slot.stop.signal });
        confirmed(slot);
        if (phase && (phase.signal.aborted || !await phase.wait(key))) return end(slot);
        live(slot);
        slot.busy = false;
        // Let the private caller release the proposal only once this actor
        // actually has the matching wait. This conveys no owner observation.
        current.socket.send(ownerFrame(key, ["waiting"]));
        return;
      }
      if (payload[0] === "stop") {
        // Only a clean end on the original live link can prepare a distinct
        // phase. No disconnect, timeout or partial exchange can advance it.
        live(slot);
        const advance =
          !slot.busy && slot.replied && slot.session && !phase?.signal.aborted ? phase?.afterStop?.() : undefined;
        end(slot, false);
        return advance?.();
      }
      live(slot);
      ensure(!slot.busy && slot.session && payload[0] === "probe");
      slot.busy = true;
      const report = await slot.session.check(payload[1], payload[2]);
      confirmed(slot);
      ensure(report.scopeSha256 === slot.key.scope && report.authorizes === false && report.active === true);
      slot.busy = false;
      slot.replied = true;
      current.socket.send(
        ownerFrame(slot.key, [
          "reply",
          report.observationId,
          report.sessionExpiresAt,
          report.challenge,
          report.sequence,
          report.issuedAt,
          report.authorizes,
        ]),
      );
    } catch {
      end(slot);
    }
  }
  function receive(socket: WebSocket, raw: string) {
    if (link?.socket === socket && raw.startsWith(connectorPrefix) && phase?.presented) {
      if (!link.identity || active || JSON.stringify(link.read()) !== link.snapshot) phase.stop();
      else phase.presented(raw, link.identity);
      return Promise.resolve();
    }
    if (link?.socket === socket && raw.startsWith(ownerFramePrefix)) return processFrame(link, raw);
  }
  const ownsWriters = (raw: DurableObjectStorage, storage: unknown) =>
    raw === rawStore && storage === observer.storage;
  return Object.freeze({ admits, offer, ready, open, match, receive, disconnect, ownsWriters });
}
export type Vm1OwnerTransport = ReturnType<typeof createOwnerTransport>;
