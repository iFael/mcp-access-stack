/** Import-only port. No listener, launcher, CLI switch, OAuth material or maintenance capability. */
import { randomUUID } from "node:crypto";
import { Socket } from "node:net";
import {
  ownerDigest,
  ownerFrame,
  ownerSilenceMs,
  readOwnerFrame,
  type OwnerSocket,
  type OwnerBinding,
} from "@mcp-access-stack/edge-protocol/vm1-owner-transport";

const unavailable = () => new Error("VM1 observation unavailable");
function requireLive(value: unknown): asserts value {
  if (!value) throw unavailable();
}

type Report = Readonly<{
  kind: "vm1-first-session-check-v2";
  observationId: string;
  scopeSha256: string;
  challenge: string;
  sequence: number;
  issuedAt: number;
  sessionExpiresAt: number;
  active: true;
  authorizes: false;
}>;
type Link = {
  identity: OwnerSocket;
  send: (message: string) => void;
  live: () => boolean;
  active?: ReturnType<typeof observe>;
};

function observe(link: Link, key: OwnerBinding) {
  const controller = new AbortController();
  const waiting = Promise.withResolvers<string | undefined>();
  let acknowledged = false;
  const ready = Promise.withResolvers<void>();
  const challenges = new Set<string>();
  let session: { id: string; expires: number } | undefined;
  let pending:
    | { challenge: string; sequence: number; start: number; result: PromiseWithResolvers<Report> }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wall = Date.now();
  let tick = performance.now();

  function stop(notify = true) {
    if (controller.signal.aborted) return;
    clearTimeout(timer);
    delete link.active;
    waiting.resolve(undefined);
    ready.reject(unavailable());
    pending?.result.reject(unavailable());
    pending = undefined;
    controller.abort();
    if (notify) {
      try {
        link.send(ownerFrame(key, ["stop"]));
      } catch {
        /* Terminal even if the notice is lost. */
      }
    }
  }
  function live() {
    const now = Date.now();
    const elapsed = performance.now() - tick;
    requireLive(
      !controller.signal.aborted &&
        link.live() &&
        now >= wall &&
        now - wall < ownerSilenceMs &&
        elapsed >= 0 &&
        elapsed < ownerSilenceMs &&
        now < (session?.expires ?? key.until),
    );
    return now;
  }
  // A local probe must never extend the deadline without a fresh reply.
  function confirmed() {
    wall = live();
    tick = performance.now();
    clearTimeout(timer);
    timer = setTimeout(stop, Math.min(ownerSilenceMs, (session?.expires ?? key.until) - wall));
  }
  function receive(raw: string) {
    try {
      const now = live();
      const payload = readOwnerFrame(raw, key)?.payload;
      requireLive(payload);
      if (payload[0] === "stop") return stop(false);
      if (!acknowledged) {
        requireLive(payload[0] === "waiting");
        acknowledged = true;
        // Do not extend the deadline until an owner actually opens.
        return waiting.resolve(key.attempt);
      }
      if (payload[0] === "open") {
        requireLive(!session && payload[2] > now);
        session = { id: payload[1], expires: payload[2] };
        confirmed();
        return ready.resolve();
      }
      requireLive(session && pending && payload[0] === "reply");
      const [, observationId, sessionExpiresAt, challenge, sequence, issuedAt, authorizes] = payload;
      requireLive(
        observationId === session.id &&
          sessionExpiresAt === session.expires &&
          pending.challenge === challenge &&
          pending.sequence === sequence &&
          pending.start <= issuedAt &&
          issuedAt <= now,
      );
      confirmed();
      const { result } = pending;
      pending = undefined;
      result.resolve(
        Object.freeze({
          kind: "vm1-first-session-check-v2",
          observationId,
          scopeSha256: key.scope,
          challenge,
          sequence,
          issuedAt,
          sessionExpiresAt,
          active: true,
          authorizes,
        }),
      );
    } catch {
      stop();
    }
  }
  async function check(challenge: string, sequence: number) {
    try {
      const start = live();
      requireLive(
        session &&
          !pending &&
          sequence === challenges.size + 1 &&
          sequence <= 65_536 &&
          ownerDigest(challenge) &&
          !challenges.has(challenge),
      );
      challenges.add(challenge);
      const result = Promise.withResolvers<Report>();
      pending = { start, challenge, sequence, result };
      try {
        link.send(ownerFrame(key, ["probe", challenge, sequence]));
      } catch {
        stop();
      }
      const report = await result.promise;
      live();
      return report;
    } catch {
      stop();
      throw unavailable();
    }
  }
  function start(): Readonly<{
    waiting: Promise<string | undefined>;
    ready: Promise<void>;
    signal: AbortSignal;
    close: () => void;
    check: typeof check;
  }> {
    try {
      confirmed();
      link.send(ownerFrame(key, ["wait"]));
    } catch {
      stop();
    }
    return Object.freeze({
      waiting: waiting.promise,
      ready: ready.promise,
      signal: controller.signal,
      close: () => stop(),
      check,
    });
  }
  return { start, receive, stop };
}

export function createVm1OwnerPort() {
  let link: Link | undefined;
  // The gateway also consumes operation + phase durably. This smaller local
  // guard prevents retrying even a lost opening after a connector reconnect.
  const spent = new Map<string, number>();
  function bind(identity: OwnerSocket, send: Link["send"], live: Link["live"]) {
    const previous = link;
    link = undefined;
    previous?.active?.stop();
    const current: Link = { identity: { ...identity }, send, live };
    link = current;
    return Object.freeze({
      receive(raw: string) {
        if (link === current) current.active?.receive(raw);
      },
      close() {
        if (link === current) link = undefined;
        current.active?.stop();
      },
    });
  }
  // A trusted local parent supplies the scope independently, never from an
  // incoming frame. Arming does not open an owner session.
  function arm(scope: string, until: number) {
    const now = Date.now();
    for (const [pin, end] of spent) if (end <= now) spent.delete(pin);
    requireLive(
      link &&
        !link.active &&
        link.live() &&
        ownerDigest(scope) &&
        Number.isSafeInteger(until) &&
        now < until &&
        until - now <= 1_800_000 &&
        !spent.has(scope) &&
        spent.size < 64,
    );
    spent.set(scope, until);
    link.active = observe(link, { ...link.identity, attempt: randomUUID(), scope, until });
    return link.active.start();
  }
  // The parent supplies a private, already connected Unix stream and the
  // independently computed pin. No public path, address or FD is accepted.
  function serve(peer: Socket, scope: string, until: number) {
    requireLive(
      process.platform === "linux" &&
        peer instanceof Socket &&
        !peer.connecting &&
        peer.readyState === "open" &&
        !peer.remoteAddress &&
        !peer.remotePort &&
        !peer.localPort &&
        !peer.readableEncoding &&
        !peer.readableLength &&
        !peer.writableLength,
    );
    const slot = arm(scope, until);
    let announced = false;
    let busy = false;
    let partial = Buffer.alloc(0);
    function close() {
      slot.close();
      peer.destroy();
    }
    async function local(chunk: Buffer) {
      try {
        requireLive(
          announced &&
            !busy &&
            !slot.signal.aborted &&
            Buffer.isBuffer(chunk) &&
            chunk.length &&
            partial.length + chunk.length <= 1024,
        );
        partial = Buffer.concat([partial, chunk]);
        const end = partial.indexOf(10);
        if (end < 0) return;
        requireLive(end === partial.length - 1);
        const { challenge, sequence } = JSON.parse(partial.toString("utf8"));
        const expected = { kind: "vm1-first-probe-v2", scopeSha256: scope, challenge, sequence };
        requireLive(
          ownerDigest(challenge) &&
            Number.isSafeInteger(sequence) &&
            partial.equals(Buffer.from(JSON.stringify(expected) + "\n")),
        );
        partial = Buffer.alloc(0);
        busy = true;
        await slot.ready;
        const answer = await slot.check(challenge, sequence);
        requireLive(!slot.signal.aborted && peer.readyState === "open");
        requireLive(peer.write(JSON.stringify(answer) + "\n"));
        busy = false;
      } catch {
        close();
      }
    }
    peer.once("error", close).once("end", close).once("close", close);
    slot.signal.addEventListener("abort", close, { once: true });
    peer.on("data", local);
    void slot.waiting
      .then((attemptId) => {
        requireLive(attemptId && !slot.signal.aborted && peer.readyState === "open");
        const reply = {
          kind: "vm1-first-waiting-v1",
          scopeSha256: scope,
          expiresAt: until,
          attemptId,
          authorizes: false,
        };
        requireLive(peer.write(JSON.stringify(reply) + "\n"));
        announced = true;
      })
      .catch(close);
    void slot.ready.catch(close);
    if (slot.signal.aborted) close();
    return Object.freeze({ waiting: slot.waiting, ready: slot.ready, signal: slot.signal, close });
  }
  return Object.freeze({ bind, arm, serve });
}
export type Vm1OwnerPort = Pick<ReturnType<typeof createVm1OwnerPort>, "bind">;
