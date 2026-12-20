import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { describe, expect, it } from "@jest/globals";
import WebSocket, { WebSocketServer, type ClientOptions } from "ws";
import {
  connectBrowserOnlyVm2Wss, withBrowserOnlyWssTransport,
} from "../../../src/edge/browser-only-wss-transport.js";
import type { BrowserOnlySignerBinding } from "../../../src/edge/browser-only-initial-proof-signer.js";

const start = 1_950_000_000_000;
const audience = "https://edge.example.test/connector";
const https = "https://edge.example.test/connector?protocol=3";
const wss = "wss://edge.example.test/connector?protocol=3";
const attemptId = "bca_10000000-2000-4000-8000-100000000006";
const proof = "cHVibGlj.Zml4dHVyZQ.bm90LWEtc2lnbmF0dXJl";
const presentation = { endpoint: wss, role: "browser-only" as const, attemptId, proof, expiresAtMs: start + 10_000 };
const request = (headers: Record<string, string> = {}, target = https, body = proof) => new Request(target, {
  method: "POST", body, headers: { "content-type": "application/jwt", "x-mcp-connector-role": "browser-only", ...headers },
});

class SocketFixture extends EventEmitter {
  readyState = 0;
  terminations = 0;
  open() { this.readyState = 1; this.emit("open"); }
  terminate() { this.terminations += 1; this.readyState = 3; this.emit("close"); }
}

type PostOptions = Readonly<{
  method: "POST"; headers: Readonly<Record<string, string>>;
  agent: false; rejectUnauthorized: true; signal: AbortSignal;
}>;

function rig(response: () => Response = () => Response.json({ kind: "issued", challenge: { attemptId } })) {
  const socket = new SocketFixture();
  const ingressLifetime = new AbortController();
  // Public synthetic fixture data, not a provisioned ingress credential.
  const protectedIngress = { audience, token: "A".repeat(43), lifetime: ingressLifetime.signal };
  const posts: Request[] = [];
  const securePosts: Array<{ target: string; options: PostOptions }> = [];
  const upgrades: Array<{ url: string; options: ClientOptions }> = [];
  let agentDestructions = 0;
  const io = {
    async post(target: string, options: PostOptions, body: string) {
      securePosts.push({ target, options });
      posts.push(new Request(target, { method: options.method, headers: options.headers, signal: options.signal, body }));
      const reply = response();
      return { status: reply.status, contentType: reply.headers.get("content-type") ?? "", body: reply.body };
    },
    dial(url: string, options: ClientOptions) {
      upgrades.push({ url, options });
      if (options.agent instanceof HttpsAgent) {
        const agent = options.agent;
        const destroy = agent.destroy.bind(agent);
        agent.destroy = () => { agentDestructions++; destroy(); };
      }
      queueMicrotask(() => socket.open());
      return socket;
    },
  };
  return { socket, posts, securePosts, upgrades, io, protectedIngress, ingressLifetime,
    now: () => start, agentDestructions: () => agentDestructions };
}

describe("VM2 bounded WSS transport", () => {
  it("sends protected ingress only on the exact TLS POST and upgrade and closes the handed-off socket when revoked", async () => {
    const f = rig();
    const outcome = await withBrowserOnlyWssTransport(audience, async transport => {
      expect(await transport.requestChallenge(request())).toEqual({ kind: "issued", challenge: { attemptId } });
      expect(await transport.attach(presentation)).toBe("attached");
      return { kind: "attached" };
    }, f);
    expect(outcome).toEqual({ kind: "attached", socket: f.socket });
    expect(f.posts).toHaveLength(1);
    const post = f.posts[0]!;
    expect(post.url).toBe(https);
    expect(post.method).toBe("POST");
    expect(Object.fromEntries(post.headers)).toEqual({ "content-type": "application/jwt", "x-mcp-connector-role": "browser-only",
      "x-mcp-browser-only-ingress": f.protectedIngress.token });
    expect(await post.text()).toBe(proof);
    expect(f.securePosts).toHaveLength(1);
    expect(f.securePosts[0]).toEqual({
      target: https, options: { agent: false, rejectUnauthorized: true, method: "POST", signal: expect.any(AbortSignal),
        headers: { "content-type": "application/jwt", "x-mcp-connector-role": "browser-only",
          "x-mcp-browser-only-ingress": f.protectedIngress.token } },
    });
    expect(f.upgrades).toHaveLength(1);
    const upgrade = f.upgrades[0]!;
    expect(upgrade.url).toBe(wss);
    expect(upgrade.options).toMatchObject({
      rejectUnauthorized: true, followRedirects: false, perMessageDeflate: false,
      headers: { "x-mcp-connector-role": "browser-only", "x-mcp-browser-only-attempt": attemptId,
        "x-mcp-browser-only-proof": proof, "x-mcp-browser-only-ingress": f.protectedIngress.token },
    });
    expect(upgrade.options.agent).toBeInstanceOf(HttpsAgent);
    expect(upgrade.options.agent).toMatchObject({ maxSockets: 1, options: { keepAlive: false, rejectUnauthorized: true } });
    expect(Object.keys(upgrade.options.headers ?? {}).sort()).toEqual([
      "x-mcp-browser-only-attempt", "x-mcp-browser-only-ingress", "x-mcp-browser-only-proof", "x-mcp-connector-role",
    ]);
    expect(upgrade.options.handshakeTimeout).toBeGreaterThan(0);
    expect(upgrade.options.handshakeTimeout).toBeLessThanOrEqual(5000);
    expect(upgrade.options.maxPayload).toBeGreaterThan(0);
    expect(upgrade.options.maxPayload).toBeLessThanOrEqual(65_536);
    expect(f.socket.terminations).toBe(0);
    expect(f.agentDestructions()).toBe(0);
    f.ingressLifetime.abort();
    expect(f.socket.terminations).toBe(1);
    expect(f.agentDestructions()).toBe(1);
  });

  it("does not run the bootstrap or touch I/O without a live protected ingress exact to the enrolled audience", async () => {
    const f = rig();
    const { io, now, protectedIngress } = f;
    const cases: Parameters<typeof withBrowserOnlyWssTransport<SocketFixture>>[2][] = [
      { io, now }, { io, now, protectedIngress: { ...protectedIngress, token: "G".repeat(43) } },
      { io, now, protectedIngress: { ...protectedIngress, audience: "https://other.example.test/connector" } },
      { io, now, protectedIngress: { ...protectedIngress, lifetime: AbortSignal.abort() } }];
    for (const options of cases) {
      let called = false;
      const result = await withBrowserOnlyWssTransport(audience, async transport => {
        called = true;
        await transport.requestChallenge(request());
        return { kind: "denied" };
      }, options);
      expect(result).toEqual({ kind: "denied" });
      expect(called).toBe(false);
    }
    expect(f.posts).toHaveLength(0);
    expect(f.upgrades).toHaveLength(0);
  });

  it("rejects alternate POST targets, cookies/bearers, and oversized bodies before I/O", async () => {
    for (const invalid of [request({}, https + "&role=primary"), request({}, "https://other.example.test/connector?protocol=3"),
      request({ cookie: "fixture-cookie" }), request({ authorization: "Bearer fixture-bearer" }),
      request({}, https, "a".repeat(4097)), request({}, https, "\uFEFF" + proof), request({}, https, proof + "\n")]) {
      const f = rig();
      expect(await withBrowserOnlyWssTransport(audience, async transport => {
        expect(await transport.requestChallenge(invalid)).toEqual({ kind: "denied" });
        expect(await transport.attach(presentation)).toBe("denied");
        return { kind: "denied" };
      }, f)).toEqual({ kind: "denied" });
      expect(f.posts).toHaveLength(0);
      expect(f.upgrades).toHaveLength(0);
    }
  });

  it("rejects untrusted upgrade target, attempt, syntax or deadline without dialing or reusing the POST", async () => {
    for (const candidate of [{ endpoint: wss + "&proof=fixture" }, { endpoint: wss.replace("edge.", "other.") },
      { attemptId: "bca_10000000-2000-4000-8000-100000000007" }, { proof: "a".repeat(4097) },
      { proof: "abc,def.ghi.jkl" }, { proof: proof + "\n" }, { expiresAtMs: start }]) {
      const f = rig();
      expect(await withBrowserOnlyWssTransport(audience, async transport => {
        await transport.requestChallenge(request());
        expect(await transport.attach({ ...presentation, ...candidate })).toBe("denied");
        expect(await transport.requestChallenge(request())).toEqual({ kind: "denied" });
        expect(await transport.attach(presentation)).toBe("denied");
        return { kind: "denied" };
      }, f)).toEqual({ kind: "denied" });
      expect(f.posts).toHaveLength(1);
      expect(f.upgrades).toHaveLength(0);
    }
  });

  it("does not use a redirect, an uncertain response, malformed JSON or an oversized challenge", async () => {
    const cases: Array<[Response, "denied" | "unconfirmed"]> = [
      [new Response(null, { status: 403 }), "denied"], [new Response(null, { status: 503 }), "unconfirmed"],
      [Response.redirect("https://other.example.test/connector", 302), "unconfirmed"],
      [new Response("{", { headers: { "content-type": "application/json" } }), "unconfirmed"],
      [Response.json({ kind: "issued", challenge: { attemptId, bogus: "a".repeat(8193) } }), "unconfirmed"],
    ];
    for (const [response, kind] of cases) {
      const f = rig(() => response);
      const observed: unknown[] = [];
      await withBrowserOnlyWssTransport(audience, async transport => {
        observed.push(await transport.requestChallenge(request()), await transport.attach(presentation));
        return { kind: "denied" };
      }, f);
      expect(observed).toEqual([{ kind }, "denied"]);
      expect(f.posts).toHaveLength(1);
      expect(f.upgrades).toHaveLength(0);
    }
  });

  it("abandons an issued POST response when the authoritative caller aborts", async () => {
    const f = rig();
    const controller = new AbortController();
    const io = {
      ...f.io,
      async post(...args: Parameters<typeof f.io.post>) {
        const response = await f.io.post(...args);
        controller.abort();
        return response;
      },
    };
    const observed: unknown[] = [];
    const outcome = await withBrowserOnlyWssTransport(audience, async transport => {
      observed.push(await transport.requestChallenge(request()), await transport.attach(presentation));
      return { kind: "unconfirmed", phase: "request" };
    }, { ...f, io, signal: controller.signal });
    expect(outcome).toEqual({ kind: "unconfirmed", phase: "request" });
    expect(observed).toEqual([{ kind: "unconfirmed" }, "denied"]);
    expect(f.securePosts).toHaveLength(1);
    expect(f.securePosts[0]?.options.signal.aborted).toBe(true);
    expect(f.upgrades).toHaveLength(0);
  });

  it("never publishes an opened socket if outer completion is denied, uncertain, expired, aborted or throws", async () => {
    for (const mode of ["denied", "unconfirmed", "expired", "handshake budget", "abort", "throws"] as const) {
      const f = rig();
      const controller = new AbortController();
      let clock = start;
      let provisional: unknown;
      const result = await withBrowserOnlyWssTransport(audience, async transport => {
        await transport.requestChallenge(request());
        provisional = await transport.attach(presentation);
        if (mode === "denied") return { kind: "denied" };
        if (mode === "unconfirmed") return { kind: "unconfirmed", phase: "attach" };
        if (mode === "expired") clock = presentation.expiresAtMs;
        if (mode === "handshake budget") clock = start + 5_000; // The proof is still live.
        if (mode === "abort") controller.abort();
        if (mode === "throws") throw new Error("fixture detail must not escape");
        return { kind: "attached" };
      }, { ...f, now: () => clock, signal: controller.signal });
      expect(provisional).toBe("attached");
      expect(result).toEqual(mode === "denied" ? { kind: "denied" } : { kind: "unconfirmed", phase: "attach" });
      expect(f.socket.terminations).toBe(1);
      expect(f.agentDestructions()).toBe(1);
      expect(f.upgrades).toHaveLength(1);
    }
  });

  it("drains the first frames sent with the native WebSocket upgrade once, then consumes the socket normally", async () => {
    const f = rig();
    const server = createServer();
    const ws = new WebSocketServer({ noServer: true, perMessageDeflate: false });
    const atPeer = Promise.withResolvers<WebSocket>();
    server.on("upgrade", (request, tcp, head) => {
      // One corked stream flush contains the HTTP 101 and the first frames.
      tcp.cork();
      try {
        ws.handleUpgrade(request, tcp, head, remote => {
          remote.send('{"type":"open-site"}');
          remote.send('{"type":"open-cancel"}');
          remote.send('{"type":"tabs"}');
          atPeer.resolve(remote);
        });
      } finally { tcp.uncork(); }
    });
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Fixture loopback port unavailable");
      const result = await withBrowserOnlyWssTransport(audience, async transport => {
        await transport.requestChallenge(request());
        expect(await transport.attach(presentation)).toBe("attached");
        // Delay completing bootstrap one turn; no caller receives frames yet.
        await new Promise<void>(resolve => setImmediate(resolve));
        return { kind: "attached" };
      }, {
        ...f, preserveFirstMessages: true,
        io: { ...f.io, dial: (_url, { maxPayload }) => new WebSocket("ws://127.0.0.1:" + address.port, {
          maxPayload: maxPayload ?? 4_096, followRedirects: false, perMessageDeflate: false,
        }) },
      });
      if (result.kind !== "attached" || !result.drainEarly) throw new Error("No selected inbox");
      const frames: string[] = [];
      const receive = (raw: Buffer | ArrayBuffer | Buffer[], binary: boolean) => {
        expect(binary).toBe(false);
        expect(Buffer.isBuffer(raw)).toBe(true);
        frames.push(raw.toString());
      };
      result.socket.on("message", receive);
      expect(result.drainEarly(receive)).toBe(true);
      expect(result.drainEarly(receive)).toBe(false);
      expect(frames).toEqual(['{"type":"open-site"}', '{"type":"open-cancel"}', '{"type":"tabs"}']);
      const normal = once(result.socket, "message", { signal: AbortSignal.timeout(2_000) });
      (await atPeer.promise).send('{"type":"frame"}');
      await normal;
      expect(frames).toEqual(['{"type":"open-site"}', '{"type":"open-cancel"}', '{"type":"tabs"}', '{"type":"frame"}']);
    } finally {
      f.ingressLifetime.abort();
      for (const remote of ws.clients) remote.terminate();
      ws.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("never publishes pre-upgrade messages or a provisional inbox after abort, binary, oversize or overflow", async () => {
    for (const mode of ["pre-open only", "abort before commit", "binary", "oversize", "count"] as const) {
      const f = rig();
      const result = await withBrowserOnlyWssTransport(audience, async transport => {
        await transport.requestChallenge(request());
        await transport.attach(presentation);
        if (mode === "abort before commit") f.ingressLifetime.abort();
        return { kind: "attached" };
      }, {
        ...f, preserveFirstMessages: true, io: {
          ...f.io,
          dial() {
            queueMicrotask(() => {
              f.socket.emit("message", Buffer.from("not admitted"), false);
              f.socket.open();
              if (mode === "pre-open only") return;
              f.socket.emit("message", Buffer.from("first"), false);
              if (mode === "binary") f.socket.emit("message", Buffer.of(1), true);
              if (mode === "oversize") f.socket.emit("message", Buffer.alloc(4_097), false);
              if (mode === "count") {
                f.socket.emit("message", Buffer.from("second"), false);
                f.socket.emit("message", Buffer.from("third"), false);
                f.socket.emit("message", Buffer.from("fourth"), false);
                f.socket.emit("message", Buffer.from("fifth"), false);
              }
            });
            return f.socket;
          },
        },
      });
      if (mode === "pre-open only") {
        if (result.kind !== "attached" || !result.drainEarly) throw new Error("Expected selected inbox");
        const delivered: Buffer[] = [];
        expect(result.drainEarly(bytes => delivered.push(bytes))).toBe(true);
        expect(delivered).toEqual([]);
        f.ingressLifetime.abort();
      } else {
        expect(result).toEqual({ kind: "unconfirmed", phase: "attach" });
      }
      expect(f.socket.terminations).toBe(1);
      expect(f.socket.listenerCount("message")).toBe(0);
    }
  });

  it("keeps a stalled or rejected upgrade private, destroys HTTP handles and does not retry", async () => {
    for (const mode of ["abort", "403", "503", "late", "handshake budget", "timeout"] as const) {
      const f = rig();
      const controller = new AbortController();
      let requestDestroyed = 0;
      let responseDestroyed = 0;
      let clock = start;
      let observed: unknown;
      let upgrades = 0;
      const result = await withBrowserOnlyWssTransport(audience, async transport => {
        await transport.requestChallenge(request());
        const attached = await transport.attach(mode === "timeout" ? { ...presentation, expiresAtMs: start + 1 } : presentation);
        observed = attached;
        return attached === "denied" ? { kind: "denied" } : { kind: "unconfirmed", phase: "attach" };
      }, { ...f, now: () => clock, signal: controller.signal, io: {
        ...f.io,
        dial() {
          upgrades++;
          if (mode === "timeout") return f.socket;
          queueMicrotask(() => {
            if (mode === "abort") controller.abort();
            else if (mode === "late") { clock = presentation.expiresAtMs; f.socket.open(); }
            else if (mode === "handshake budget") { clock = start + 5_000; f.socket.open(); }
            else f.socket.emit("unexpected-response", { destroy: () => { requestDestroyed++; } },
              { statusCode: Number(mode), destroy: () => { responseDestroyed++; } });
          });
          return f.socket;
        },
      } });
      expect(observed).toBe(mode === "403" ? "denied" : "unconfirmed");
      expect(result.kind).toBe(mode === "403" ? "denied" : "unconfirmed");
      expect(upgrades).toBe(1);
      expect(f.socket.terminations).toBe(1);
      expect(requestDestroyed).toBe(mode === "403" || mode === "503" ? 1 : 0);
      expect(responseDestroyed).toBe(requestDestroyed);
    }
  });

  it("does not hand off a socket from an unawaited upgrade or honor stale callbacks after the exchange", async () => {
    const f = rig();
    let after: (() => Promise<unknown>) | undefined;
    const result = await withBrowserOnlyWssTransport(audience, async transport => {
      await transport.requestChallenge(request());
      void transport.attach(presentation);
      after = () => transport.attach(presentation);
      return { kind: "attached" };
    }, f);
    expect(result).toEqual({ kind: "unconfirmed", phase: "attach" });
    expect(f.socket.terminations).toBe(1);
    expect(await after?.()).toBe("denied");
    expect(f.upgrades).toHaveLength(1);
  });
});

describe("VM2 WSS wrapper using real JOSE over fake I/O", () => {
  it("passes the genuine bootstrap signatures only via the expected carriers", async () => {
    const { jwtVerify } = await import("edge-browser-jose");
    const key = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
    if (!("privateKey" in key) || !("publicKey" in key)) throw new Error("Expected an Ed25519 fixture key pair");
    const der = await crypto.subtle.exportKey("spki", key.publicKey);
    const keyFingerprint = Buffer.from(await crypto.subtle.digest("SHA-256", der)).toString("hex");
    const binding = {
      audience, purpose: "browser-only", ownerUserId: "usr_10000000-2000-4000-8000-100000000001",
      registrationId: "brg_10000000-2000-4000-8000-100000000002", runtimeId: "rt_10000000-2000-7000-8000-100000000003",
      slotRevision: 5, keyVersion: 1, keyFingerprint, grantExpiresAtMs: start + 20_000,
    } as const satisfies BrowserOnlySignerBinding;
    const { grantExpiresAtMs, ...challengeBinding } = binding;
    const challenge = {
      ...challengeBinding, version: 2, state: "pending-proof",
      enrollmentOperationId: "10000000-2000-4000-8000-100000000004", attemptId,
      nonce: "bcn_10000000-2000-4000-8000-100000000007", browserEpoch: "10000000-2000-4000-8000-100000000008",
      connectionGeneration: 2, issuedAtMs: start, expiresAtMs: grantExpiresAtMs - 1000,
    };
    const f = rig(() => Response.json({ kind: "issued", challenge }));
    const connected = await connectBrowserOnlyVm2Wss(binding, key.privateKey, f);
    expect(connected).toEqual({ kind: "attached", socket: f.socket, receipt: {
      ownerUserId: binding.ownerUserId, registrationId: binding.registrationId, runtimeId: binding.runtimeId,
      audience: binding.audience, slotRevision: binding.slotRevision, keyVersion: binding.keyVersion,
      keyFingerprint: binding.keyFingerprint, attemptId, browserEpoch: challenge.browserEpoch, connectionGeneration: 2,
      leaseCeilingAtMs: Math.floor(challenge.expiresAtMs / 1000) * 1000,
    } });
    expect(f.posts).toHaveLength(1);
    expect(f.upgrades).toHaveLength(1);
    const headers = new Headers(f.upgrades[0]!.options.headers as Record<string, string>);
    const common = { algorithms: ["Ed25519"], audience, currentDate: new Date(start) };
    const signedRequest = await jwtVerify(await f.posts[0]!.text(), key.publicKey, {
      ...common, typ: "mcp-browser-only-challenge-request-v2+jwt",
    });
    const signedProof = await jwtVerify(headers.get("x-mcp-browser-only-proof")!, key.publicKey, {
      ...common, typ: "mcp-browser-only-initial-proof-v2+jwt",
    });
    expect(signedRequest.payload.jti).toMatch(/^bcr_/u);
    expect(signedProof.payload).toMatchObject({ jti: attemptId, nonce: challenge.nonce });
    expect(headers.get("x-mcp-browser-only-attempt")).toBe(attemptId);
  });
});
