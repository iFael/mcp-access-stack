import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmdirSync } from "node:fs";
import { createServer, createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { receiveOwnerOffer } from "../../../src/edge/vm1-connector-peer.js";
import { createVm1OwnerPort } from "../../../src/edge/vm1-owner-port.js";
import { offerId } from "@mcp-access-stack/edge-protocol/vm1-owner-transport";

const scope = "c".repeat(64),
  nonce = "b".repeat(64);
function example(wait = true) {
  const frames: string[] = [];
  const port = createVm1OwnerPort();
  const identity = { hello: randomUUID(), instance: randomUUID(), generation: 1 };
  let live = true;
  const link = port.bind(
    identity,
    (message) => {
      frames.push(message);
    },
    () => live,
  );
  const until = Date.now() + 60_000;
  const slot = port.arm(scope, until);
  const [, tag, ...key] = JSON.parse(frames[0]!);
  expect(tag).toBe("wait");
  expect(key).toEqual([identity.hello, identity.instance, 1, expect.any(String), scope, until]);
  const packet = (kind: string, ...rest: unknown[]) =>
    JSON.stringify(["vm1-owner-link-v1", kind, ...key, ...rest]);
  const id = randomUUID();
  const opened = packet("open", id, until);
  if (wait) link.receive(packet("waiting"));
  const report = () => packet("reply", id, until, nonce, 1, Date.now(), false);
  return {
    port,
    link,
    slot,
    id,
    until,
    opened,
    packet,
    report,
    frames,
    key,
    lose: () => {
      live = false;
    },
  };
}
afterEach(() => {
  jest.useRealTimers();
});
describe("VM1 non-authorizing owner observation on a negotiated socket", () => {
  it("only confirms the exact pending attempt after one acknowledgement", async () => {
    const { slot, link, key, packet } = example(false);
    link.receive(packet("waiting"));
    await expect(slot.waiting).resolves.toBe(key[3]);
    expect(slot.signal.aborted).toBe(false);
    link.receive(packet("waiting"));
    await expect(slot.ready).rejects.toThrow("unavailable");
    expect(slot.signal.aborted).toBe(true);
  });
  it.each(["open", "wrong", "extra", "closed"])("refuses %s before the acknowledgement", async (reason) => {
    const { slot, link, packet, key, opened } = example(false);
    if (reason === "open") link.receive(opened);
    else if (reason === "wrong") link.receive(packet("waiting").replace(key[3], randomUUID()));
    else if (reason === "extra") link.receive(packet("waiting", false));
    else link.close();
    await expect(slot.ready).rejects.toThrow("unavailable");
    await expect(slot.waiting).resolves.toBeUndefined();
    expect(slot.signal.aborted).toBe(true);
  });
  it("rejects an unnegotiated or previously spent scope even on a new generation", async () => {
    const { slot, port, link, until } = example();
    link.close();
    await expect(slot.ready).rejects.toThrow("unavailable");
    expect(() => port.arm("d".repeat(64), until)).toThrow("unavailable");
    port.bind(
      { hello: randomUUID(), instance: randomUUID(), generation: 2 },
      () => {},
      () => true,
    );
    expect(() => port.arm(scope, until)).toThrow("unavailable");
    expect(() => port.arm("0".repeat(64), until)).toThrow("unavailable");
    expect(() => port.arm("d".repeat(64), Date.now())).toThrow("unavailable");
  });
  (process.platform === "linux" ? it : it.skip).each([
    "split",
    "bad",
    "duplicate",
    "excess",
    "partial",
    "lost",
  ])("bounds and validates an already connected Unix stream on %s", async (reason) => {
    const folder = mkdtempSync(join(tmpdir(), "vm1-port-"));
    const path = join(folder, "s");
    const server = createServer();
    let host: Socket | undefined, child: Socket | undefined;
    try {
      server.listen(path);
      await once(server, "listening");
      const accepted = once(server, "connection");
      child = createConnection(path);
      await once(child, "connect");
      host = (await accepted)[0] as Socket;
      const port = createVm1OwnerPort();
      const until = Date.now() + 60_000,
        id = randomUUID();
      const frames: string[] = [];
      const link = port.bind(
        { hello: randomUUID(), instance: randomUUID(), generation: 1 },
        (raw) => {
          frames.push(raw);
        },
        () => true,
      );
      const slot = port.serve(child, scope, until);
      const [, , ...key] = JSON.parse(frames[0]!);
      const incoming = (kind: string, ...rest: unknown[]) =>
        link.receive(JSON.stringify(["vm1-owner-link-v1", kind, ...key, ...rest]));
      const ack = once(host, "data");
      incoming("waiting");
      await expect(slot.waiting).resolves.toBe(key[3]);
      expect((await ack)[0].toString()).toBe(
        JSON.stringify({
          kind: "vm1-first-waiting-v1",
          scopeSha256: scope,
          expiresAt: until,
          attemptId: key[3],
          authorizes: false,
        }) + "\n",
      );
      incoming("open", id, until);
      await slot.ready;
      const closed = once(host, "close");
      const frame =
        JSON.stringify({ kind: "vm1-first-probe-v2", scopeSha256: scope, challenge: nonce, sequence: 1 }) +
        "\n";
      if (reason === "split") {
        host.write(frame.slice(0, 12));
        await new Promise((resolve) => setImmediate(resolve));
        const got = once(child, "data");
        host.write(frame.slice(12));
        await got;
        await new Promise((resolve) => setImmediate(resolve));
        expect(JSON.parse(frames[1]!)).toEqual(["vm1-owner-link-v1", "probe", ...key, nonce, 1]);
        const answer = once(host, "data");
        incoming("reply", id, until, nonce, 1, Date.now(), false);
        const raw = (await answer)[0].toString();
        expect(JSON.parse(raw)).toMatchObject({
          authorizes: false,
          challenge: nonce,
          scopeSha256: scope,
          sequence: 1,
        });
        expect(raw.endsWith("\n")).toBe(true);
        incoming("stop");
      } else if (reason === "bad") host.write(frame.replace(scope, nonce));
      else if (reason === "duplicate") host.write(frame + frame);
      else if (reason === "partial") host.end(frame.slice(0, -1));
      else if (reason === "excess") host.write("a".repeat(1025));
      else link.close();
      await closed;
      expect(slot.signal.aborted).toBe(true);
      if (reason !== "split") expect(frames.some((f) => f.includes('"probe"'))).toBe(false);
    } finally {
      host?.destroy();
      child?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmdirSync(folder);
    }
  });
  (process.platform === "linux" ? it : it.skip).each([
    "split",
    "early",
    "extra",
    "duplicate",
    "bad-pin",
    "expired",
    "oversized",
    "partial",
  ])("requires one canonical private offer and remote acknowledgement on %s", async (reason) => {
    const folder = mkdtempSync(join(tmpdir(), "vm1-offer-"));
    const path = join(folder, "s");
    const server = createServer();
    let host: Socket | undefined, child: Socket | undefined;
    try {
      server.listen(path);
      await once(server, "listening");
      const accepted = once(server, "connection");
      child = createConnection(path);
      await once(child, "connect");
      host = (await accepted)[0] as Socket;
      const frames: string[] = [];
      const seen = Promise.withResolvers<void>();
      const port = createVm1OwnerPort();
      const link = port.bind(
        { hello: randomUUID(), instance: randomUUID(), generation: 1 },
        (frame) => {
          frames.push(frame);
          seen.resolve();
        },
        () => true,
      );
      receiveOwnerOffer(child, port);
      const closed = once(host, "close");
      const until = Date.now() + 60_000;
      const fields = {
        kind: "vm1-first-arm-v1",
        scopeSha256: reason === "bad-pin" ? "x" : scope,
        expiresAt: reason === "expired" ? Date.now() - 100 : until,
        ...(reason === "extra" ? { command: "unexpected" } : {}),
      };
      const packet = JSON.stringify(fields) + "\n";
      if (reason === "partial") host.end(packet.slice(0, -1));
      else if (reason === "oversized") host.write("x".repeat(257));
      else if (reason === "duplicate") host.write(packet + packet);
      else if (reason === "split") {
        host.write(packet.slice(0, 10));
        await new Promise((resolve) => setImmediate(resolve));
        host.write(packet.slice(10));
      } else host.write(packet);
      if (reason === "split" || reason === "early") {
        await seen.promise;
        const [label, type, ...key] = JSON.parse(frames[0]!);
        expect(type).toBe("wait");
        expect(host.readableLength).toBe(0);
        if (reason === "early")
          host.write(
            JSON.stringify({
              kind: "vm1-first-probe-v2",
              scopeSha256: scope,
              challenge: nonce,
              sequence: 1,
            }) + "\n",
          );
        else {
          const data = once(host, "data");
          link.receive(JSON.stringify([label, "waiting", ...key]));
          expect(JSON.parse((await data)[0].toString())).toEqual({
            kind: "vm1-first-waiting-v1",
            scopeSha256: scope,
            expiresAt: until,
            attemptId: key[3],
            authorizes: false,
          });
          link.close();
        }
      }
      await closed;
      expect(frames.map((f) => JSON.parse(f)[1])).toEqual(
        reason === "early" || reason === "split" ? ["wait", "stop"] : [],
      );
    } finally {
      child?.destroy();
      host?.destroy();
      server.close();
      rmdirSync(folder);
    }
  });
  it("does not accept a missing or ambiguous offer", () => {
    const hello = randomUUID();
    const raw = JSON.stringify({ type: "edge-hello", protocolVersion: 3, vm1ObservationV1: hello });
    expect(offerId(raw)).toBe(hello);
    for (const text of [
      "null",
      "[]",
      "{}",
      raw + " ",
      raw.replace(hello, "x"),
      raw.replace("{", '{"vm1ObservationV1":"ignored",'),
      raw.replace("edge-hello", "connector-ready"),
    ]) {
      expect(offerId(text)).toBeUndefined();
    }
  });
  it("keeps the local report canonical and cancels the peer", async () => {
    const { slot, link, opened, report, id, until, frames, packet } = example();
    link.receive(opened);
    await slot.ready;
    const result = slot.check(nonce, 1);
    expect(frames[1]).toBe(packet("probe", nonce, 1));
    link.receive(report());
    expect(await result).toEqual({
      kind: "vm1-first-session-check-v2",
      observationId: id,
      scopeSha256: scope,
      challenge: nonce,
      sequence: 1,
      issuedAt: expect.any(Number),
      sessionExpiresAt: until,
      active: true,
      authorizes: false,
    });
    slot.close();
    expect(frames.at(-1)).toBe(packet("stop"));
    expect(slot.signal.aborted).toBe(true);
    await expect(slot.check("a".repeat(64), 2)).rejects.toThrow("unavailable");
  });
  it.each([
    "before",
    "duplicate",
    "wire",
    "id",
    "session",
    "sequence",
    "challenge",
    "grant",
    "shape",
    "time",
    "future",
    "unbound",
    "disconnect",
    "superseded",
    "abort",
    "lost",
    "idle",
    "late",
    "parallel",
  ])("rejects without resuming after %s", async (reason) => {
    jest.useFakeTimers();
    const { port, slot, link, opened, report, packet, lose, id, until } = example();
    if (reason === "before") {
      link.receive(report());
      await expect(slot.ready).rejects.toThrow("unavailable");
    } else {
      link.receive(opened);
      await slot.ready;
      const result = slot.check(nonce, 1);
      if (reason === "parallel") await expect(slot.check(nonce, 1)).rejects.toThrow();
      else if (reason === "disconnect") link.close();
      else if (reason === "superseded")
        port.bind(
          { hello: randomUUID(), instance: randomUUID(), generation: 2 },
          () => {},
          () => true,
        );
      else if (reason === "abort") link.receive(packet("stop"));
      else if (reason === "lost") {
        lose();
        link.receive(report());
      } else if (reason === "idle") jest.advanceTimersByTime(10_000);
      else if (reason === "late") {
        jest.setSystemTime(Date.now() + 10_000);
        link.receive(report());
      } else if (reason === "duplicate") link.receive(opened);
      else if (reason === "wire") link.receive(report() + " ");
      else if (reason === "unbound") link.receive(report().replace(scope, nonce));
      else if (reason === "id") link.receive(report().replace(id, randomUUID()));
      else if (reason === "session")
        link.receive(packet("reply", id, until - 1, nonce, 1, Date.now(), false));
      else if (reason === "sequence") link.receive(packet("reply", id, until, nonce, 2, Date.now(), false));
      else if (reason === "challenge") link.receive(report().replace(nonce, scope));
      else if (reason === "grant") link.receive(report().replace("false", "true"));
      else if (reason === "shape") link.receive(report().replace("false]", "false,null]"));
      else if (reason === "time") link.receive(packet("reply", id, until, nonce, 1, Date.now() - 1, false));
      else if (reason === "future") link.receive(packet("reply", id, until, nonce, 1, Date.now() + 1, false));
      await expect(result).rejects.toThrow("unavailable");
    }
    expect(slot.signal.aborted).toBe(true);
    link.receive(opened);
    await expect(slot.check(nonce, 1)).rejects.toThrow("unavailable");
  });
});
