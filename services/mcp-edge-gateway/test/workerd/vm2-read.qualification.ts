// Run only on demand: node --import tsx --test services/mcp-edge-gateway/test/workerd/vm2-read.qualification.ts
// It exercises TCP disconnects through the pinned local Workerd, not dispatchFetch().
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import WebSocket from "ws";
import { EDGE_SESSION_NAME } from "../../src/protocol.js";
import { serveBrowserOnlyInheritedPeer } from "../../../mcp-gateway/src/edge/browser-only-inherited-peer.js";
import { connectBrowserOnlyVm2Wss } from "../../../mcp-gateway/src/edge/browser-only-wss-transport.js";

const deadline = async <T>(p: Promise<T>, ms: number, where: string) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(Error(where)), ms);
    })]);
  } finally { clearTimeout(timer); }
};
async function until(check: () => boolean | Promise<boolean>, where: string, ms = 1_000) {
  const stop = performance.now() + ms;
  do {
    if (await check()) return;
    await delay(10);
  } while (performance.now() < stop);
  throw Error(where);
}
const secret = () => randomBytes(32).toString("base64url");
const formType = "application/x-www-form-urlencoded";
const jsonType = "application/json";
const redirect = "https://chatgpt.com/connector/oauth/test-client";
const uuid = () => crypto.randomUUID();

type RuntimeConfig = Readonly<{ compatibility_date: string; compatibility_flags: string[] }>;
async function serveDirectTls(dir: string, port: number, source: string, config: RuntimeConfig,
  bindings: Record<string, string>): Promise<{ ready: Promise<void>; stop(): Promise<void> }> {
  const disk = join(dir, "sqlite");
  await mkdir(disk, { mode: 0o700 });
  await writeFile(join(dir, "fixture.mjs"), source, { flag: "wx", mode: 0o600 });
  const textBindings = Object.entries(bindings).map(([name, value]) => {
    assert.match(name, /^[A-Z0-9_]+$/u);
    return "(name=" + JSON.stringify(name) + ",text=" + JSON.stringify(value) + ")";
  });
  await writeFile(join(dir, "fixture.capnp"), `
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "fixture", worker = (
      modules = [(name = "fixture.mjs", esModule = embed "fixture.mjs")],
      compatibilityDate = ${JSON.stringify(config.compatibility_date)},
      compatibilityFlags = ${JSON.stringify(config.compatibility_flags)},
      bindings = [(name = "MCP_SESSION", durableObjectNamespace = (className = "McpSession")), ${textBindings.join(", ")}],
      durableObjectNamespaces = [(className = "McpSession", uniqueKey = "vm2-read-fixture-v1", enableSql = true)],
      durableObjectStorage = (localDisk = "fixture-disk")
    )),
    (name = "fixture-disk", disk = (path = ${JSON.stringify(disk)}, writable = true)),
    (name = "internet", network = (allow = []))
  ],
  sockets = [(name = "fixture-tls", address = "127.0.0.1:${port}",
    service = "fixture",
    https = (options = (), tlsOptions = (keypair = (
      privateKey = embed "key.pem", certificateChain = embed "cert.pem"
    )))
  )]
);
`, { flag: "wx", mode: 0o600 });
  assert.ok(process.platform === "linux" && process.arch === "x64", "Use the pinned Linux x64 qualification runner");
  // Resolve the locked platform package exactly as Workerd's npm shim does,
  // without relying on TSX default-import interoperability or a PATH wrapper.
  const workerdPath = createRequire(import.meta.url).resolve("@cloudflare/workerd-linux-64/bin/workerd");
  assert.ok(isAbsolute(workerdPath), "Expected the absolute locked Workerd executable");
  const proc = spawn(workerdPath, ["serve", "fixture.capnp", "--control-fd=3"], {
    cwd: dir, env: { TZ: "UTC" }, stdio: ["ignore", "pipe", "pipe", "pipe"], windowsHide: true,
  });
  // The config contains throwaway secrets. Never print the config, child
  // stdio or an abort reason, even after a failed startup or cancellation.
  proc.stdout?.resume();
  proc.stderr?.resume();
  const finished = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  proc.once("close", () => {
    finished.resolve();
    ready.reject(Error("Native Workerd fixture exited before it was ready"));
  });
  proc.once("error", () => ready.reject(Error("Unable to start the pinned Workerd binary")));
  void ready.promise.catch(() => {});
  const stop = async () => {
    proc.kill("SIGTERM");
    try { await deadline(finished.promise, 2_000, "Workerd graceful stop timed out"); }
    catch {
      proc.kill("SIGKILL");
      await deadline(finished.promise, 2_000, "Workerd forced stop timed out");
    }
  };
  const listening = (async () => {
    const controlFd = proc.stdio[3];
    if (!(controlFd instanceof Readable)) throw Error("Workerd control pipe unavailable");
    const control = createInterface({ input: controlFd });
    control.on("line", line => {
      if (line.length > 1024) return;
      try {
        const event = JSON.parse(line);
        if (event.event === "listen" && event.socket === "fixture-tls" && event.port === port) ready.resolve();
      } catch { /* Ignore malformed readiness; timeout is fail-closed. */ }
    });
    await deadline(ready.promise, 5_000, "Native Workerd TLS socket did not become ready");
  })();
  return { ready: listening, stop };
}

test("real HTTPS Worker → McpSession: abort before/after claim and revoke before emission", { timeout: 50_000 }, async () => {
  const wrangler = JSON.parse(await readFile(new URL("../../wrangler.jsonc", import.meta.url), "utf8"));
  assert.equal(wrangler.compatibility_date, "2026-08-17");
  const compatibilityFlags = wrangler.compatibility_flags;
  assert.deepEqual(compatibilityFlags, ["enable_request_signal"]);
  assert.ok(wrangler.migrations.some((row: { new_sqlite_classes?: string[] }) =>
    row.new_sqlite_classes?.includes("McpSession")));
  const port = Number(process.env.MCP_VM2_WORKERD_TEST_PORT ?? 18797);
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
  const origin = "https://127.0.0.1:" + port;
  const dir = await mkdtemp(join(tmpdir(), "mcp-vm2-workerd-"));
  const lifetime = new AbortController();
  const pressure: Error[] = [];
  let stopWorkerd: (() => Promise<void>) | undefined;
  let stopPeer: (() => void) | undefined;
  let socket: WebSocket | undefined;
  let pause: ReturnType<typeof makePause> | undefined;
  let frames = 0;
  const requests = new Set<ReturnType<typeof httpsRequest>>();
  function makePause() {
    return { arrived: Promise.withResolvers<number>(), release: Promise.withResolvers<void>(), cancelledAtMs: undefined as number | undefined };
  }
  async function attempt(run: () => Promise<void>) {
    try { await run(); } catch (e) {
      pressure.push(e instanceof Error ? e : Error("Fixture gate failed"));
    }
  }
  try {
    const certFile = join(dir, "cert.pem"), keyFile = join(dir, "key.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-noenc", "-days", "1",
      "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
      "-keyout", keyFile, "-out", certFile], { stdio: "ignore" });
    const ca = await readFile(certFile);
    const keyPair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
    const spki = Buffer.from(await crypto.subtle.exportKey("spki", keyPair.publicKey));
    const keyFingerprint = createHash("sha256").update(spki).digest("hex");
    const ownerUserId = "usr_" + uuid(), registrationId = "brg_" + uuid(), runtimeId = "rt_" + uuid();
    const enrollmentOperationId = uuid(), ingress = secret(), testToken = secret(), password = secret();
    const grantExpiresAtMs = Date.now() + 120_000;
    const expiresAt = new Date(grantExpiresAtMs).toISOString(), audience = origin + "/connector";
    const slotRevision = 4, keyVersion = 1, purpose = "browser-only";
    const latencyFile = fileURLToPath(new URL("../../src/browser-latency.ts", import.meta.url));
    let observedForward = false;
    const bundle = await build({
      entryPoints: [fileURLToPath(new URL("./vm2-read.fixture.ts", import.meta.url))],
      bundle: true, write: false, format: "esm", target: "es2024", platform: "browser",
      conditions: ["workerd", "worker", "browser"], external: ["cloudflare:*"], logLevel: "error",
      plugins: [{ name: "qualification-observe-forwarded-signal", setup(builder) {
        builder.onLoad({ filter: /browser-latency\.ts$/ }, async args => {
          if (args.path !== latencyFile) return;
          const source = await readFile(latencyFile, "utf8");
          const anchor = "    const dispatched = dispatch(forwarded);";
          assert.equal(source.split(anchor).length, 2, "Expected the reviewed Worker→DO forwarding seam");
          observedForward = true;
          return { loader: "ts", resolveDir: fileURLToPath(new URL("../../src/", import.meta.url)),
            contents: 'import { observeVm2QualificationSignal } from "../test/workerd/vm2-read-signal.fixture.js";\n' +
              source.replace(anchor, '    observeVm2QualificationSignal(forwarded, "forwarded");\n' + anchor),
          };
        });
      } }],
    });
    assert.equal(bundle.outputFiles.length, 1);
    assert.equal(observedForward, true);
    // The Miniflare entry worker has its own compatibility config and drops
    // the client disconnect before it reaches the product Worker. Terminate
    // TLS directly on this same Worker service using the pinned native runtime.
    const runtime = await serveDirectTls(dir, port, bundle.outputFiles[0]!.text, wrangler, {
      MCP_VM2_LOCAL_FIXTURE: "loopback-only", MCP_VM2_FIXTURE_TOKEN: testToken,
      MCP_PUBLIC_BASE_URL: origin + "/", MCP_EDGE_ENABLED: "true",
      MCP_OWNER_OAUTH_SCOPES: "workspaces:read", MCP_OWNER_RESOURCE_NAME: "Workerd test",
      MCP_OWNER_ACCESS_TOKEN_TTL_SECONDS: "60", MCP_OWNER_REFRESH_TOKEN_TTL_SECONDS: "600",
      MCP_BROWSER_ONLY_ENROLLMENT_ROUTE_ENABLED: "true",
      MCP_BROWSER_ONLY_SITE_OPEN_ENABLED: "true", MCP_BROWSER_ONLY_MCP_READ_ENABLED: "true",
      MCP_BROWSER_ONLY_WATCH_PROFILE_ID: "fixture-workerd",
      MCP_BROWSER_ONLY_AUX_SLOT: JSON.stringify({ version: 1, revision: slotRevision, ownerUserId, registrationId, runtimeId }),
      MCP_BROWSER_ONLY_INITIAL_ENROLLMENT_EXPIRES_AT: expiresAt,
      MCP_BROWSER_ONLY_ENROLLMENT_PUBLIC_SPKI: spki.toString("hex"),
      MCP_BROWSER_ONLY_PROTECTED_INGRESS: JSON.stringify({
        version: 1, enabled: true, slotId: "auxiliary", purpose, slotRevision, ownerUserId, registrationId,
        runtimeId, audience, enrollmentOperationId, keyVersion, keyFingerprint,
        ingressSha256: createHash("sha256").update(ingress).digest("hex"), expiresAt,
      }),
    });
    stopWorkerd = runtime.stop;
    await runtime.ready;

    type Reply = { status: number; headers: import("node:http").IncomingHttpHeaders; text: string };
    function http(path: string, body: string, headers: RequestOptions["headers"] = {}, method = "POST") {
      const promise = Promise.withResolvers<Reply>();
      const client = httpsRequest(origin + path, {
        method, ca, rejectUnauthorized: true, agent: false,
        headers: { "content-length": Buffer.byteLength(body), ...headers },
      }, response => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 600_000) response.destroy(Error("Fixture response exceeded its limit"));
          else chunks.push(chunk);
        });
        response.once("error", promise.reject);
        response.once("end", () => promise.resolve({
          status: response.statusCode ?? 0, headers: response.headers, text: Buffer.concat(chunks).toString("utf8"),
        }));
      });
      requests.add(client);
      const closed = Promise.withResolvers<number>();
      client.once("close", () => { requests.delete(client); closed.resolve(Date.now()); });
      client.once("error", promise.reject);
      client.setTimeout(7_000, () => client.destroy(Error("Local HTTP response timed out")));
      client.end(body);
      void promise.promise.catch(() => {});
      return { reply: promise.promise, disconnect() {
        const socket = client.socket;
        assert.ok(socket && !socket.destroyed, "Expected the live TLS client socket");
        const requestedAtMs = Date.now();
        socket.destroy();
        client.destroy();
        return { requestedAtMs, closed: closed.promise };
      } };
    }
    const control = (action: string, value: unknown = null) => http("/_fixture/" + action, JSON.stringify(value), {
      "content-type": jsonType, "x-fixture-token": testToken,
    }).reply;
    assert.equal((await control("seed", { password, operationId: enrollmentOperationId, keyFingerprint,
      spkiHex: spki.toString("hex") })).status, 204);
    const state = async (action: string, id?: string): Promise<unknown> => {
      const response = await control(action, id);
      assert.equal(response.status, 200);
      return JSON.parse(response.text);
    };
    const snapshot = () => state("snapshot") as Promise<{
      scopes: number; arrivals: number; aborts: number; captures: number; completed: number; images: number; tabs: number; claims: number;
    }>;
    const requestState = (id: string) => state("request", id) as Promise<{
      arrived: boolean; aborted: boolean; returned: boolean; arrivedAtMs: number | null; abortedAtMs: number | null;
    }>;
    type Hop = { enteredAtMs: number; abortedAtMs: number | null };
    const workerSignals = (id: string) => state("worker-signals", id) as Promise<{ worker?: Hop; forwarded?: Hop } | null>;
    type Disconnect = { requestedAtMs: number; closed: Promise<number> };
    async function traceAbort(stage: "early" | "in-flight", id: string, disconnect?: Disconnect,
      peer?: { cancelledAtMs: number | undefined; expiresAtMs: number | undefined }) {
      const [worker, session, socketClosedAtMs] = await Promise.all([
        workerSignals(id).catch(() => null), requestState(id).catch(() => null),
        disconnect ? deadline(disconnect.closed, 500, "Missing local socket close").catch(() => null) : null,
      ]);
      const at = disconnect?.requestedAtMs ?? null;
      const seen = (sample: unknown) => typeof sample === "number" && (at === null || sample >= at) ? sample : null;
      const evidence = {
        event: "vm2-qualification-abort-hops", stage, requestUuid: id, disconnectRequestedAtMs: at, socketClosedAtMs,
        workerEnteredAtMs: worker?.worker?.enteredAtMs ?? null, workerAbortAtMs: seen(worker?.worker?.abortedAtMs),
        forwardedEnteredAtMs: worker?.forwarded?.enteredAtMs ?? null, dependentAbortAtMs: seen(worker?.forwarded?.abortedAtMs),
        doEnteredAtMs: session?.arrivedAtMs ?? null, doAbortAtMs: seen(session?.abortedAtMs),
        peerCancelAtMs: seen(peer?.cancelledAtMs), grantExpiresAtMs: peer?.expiresAtMs ?? null,
      };
      console.log(JSON.stringify(evidence));
      return evidence;
    }
    const json = (path: string, data: unknown, bearer?: string, fixtureRequestId?: string) => http(path, JSON.stringify(data), {
      "content-type": jsonType, ...(bearer ? { authorization: "Bearer " + bearer } : {}),
      ...(fixtureRequestId ? { "x-vm2-fixture-request": fixtureRequestId } : {}),
    });
    const post = (path: string, data: Record<string, string>, headers: Record<string, string> = {}) =>
      http(path, new URLSearchParams(data).toString(), { "content-type": formType, ...headers }).reply;
    const registration = await json("/register", {
      client_name: "Workerd loopback fixture", redirect_uris: [redirect],
      token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }).reply;
    assert.equal(registration.status, 201);
    const clientId = JSON.parse(registration.text).client_id;
    assert.ok(typeof clientId === "string" && clientId.length <= 128);
    assert.equal((await control("client", clientId)).status, 204);
    const signerBinding = { ownerUserId, registrationId, runtimeId, audience, purpose, slotRevision, keyVersion,
      keyFingerprint, grantExpiresAtMs } as const;
    const connection = await connectBrowserOnlyVm2Wss(signerBinding, keyPair.privateKey, {
      signal: lifetime.signal, preserveFirstMessages: true,
      protectedIngress: { audience, token: ingress, lifetime: lifetime.signal },
      io: {
        post: (endpoint, options, proof) => new Promise((resolve, reject) => {
          const client = httpsRequest(endpoint, { ...options, ca }, response => resolve({
            status: response.statusCode ?? 0, contentType: String(response.headers["content-type"] ?? ""),
            body: Readable.toWeb(response) as ReadableStream<Uint8Array>,
          }));
          client.once("error", reject);
          client.end(proof);
        }),
        dial: (endpoint, options) => new WebSocket(endpoint, { ...options, ca, rejectUnauthorized: true }),
      },
    });
    assert.equal(connection.kind, "attached");
    if (connection.kind !== "attached") throw Error("Local B socket admission failed");
    socket = connection.socket;
    const tabId = uuid(), taskId = "task-" + uuid(), sessionId = uuid(), openedId = uuid();
    let opened = false;
    stopPeer = serveBrowserOnlyInheritedPeer(socket, {
      lifetime: lifetime.signal, binding: { ownerUserId, sessionId, taskId },
      authorizeTabs: () => opened,
      site: {
        authorizeOpen: command => command.operationId === openedId && command.siteId === "fixture-read",
        async open(command) {
          opened = true;
          const stamp = new Date().toISOString();
          return { operationId: command.operationId, tabId, selectionRevision: 1, tab: {
            tabId, taskId, purpose: command.siteId, ownership: "mcp", lifecycle: "task-scoped",
            reusable: false, protected: true, sticky: true, createdAt: stamp, lastUsedAt: stamp, url: origin,
          } };
        },
        cancel() { opened = false; },
        authorizeFrame: grant => opened && grant.tabId === tabId,
      },
      worker: {
        signal: lifetime.signal,
        listTabs: async () => [tabId],
        observePhase: async (asked, signal, current) => {
          const end = new AbortController();
          signal.addEventListener("abort", () => end.abort(), { once: true });
          const expiresAtMs = Math.min(asked.binding.leaseExpiresAtMs, Date.now() + 2_000);
          return { ended: end.signal, close: () => end.abort(), current: () =>
            !end.signal.aborted && current() && Date.now() < expiresAtMs
              ? { phase: "view-only-safe", tabId, selectionRevision: 1, expiresAtMs, profileId: "fixture-workerd" }
              : null };
        },
        async read({ grant, lifetime: captureLifetime }) {
          frames++;
          const gate = pause;
          if (gate) {
            captureLifetime.addEventListener("abort", () => { gate.cancelledAtMs = Date.now(); }, { once: true });
            gate.arrived.resolve(grant.expiresAtMs);
            await gate.release.promise;
          }
          return Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
        },
      },
    }, connection.drainEarly) ?? undefined;
    assert.ok(stopPeer);
    const { attemptId, browserEpoch, connectionGeneration } = connection.receipt;
    socket.send(JSON.stringify({ type: "scope-ready", ownerUserId, sessionId, taskId,
      attemptId, browserEpoch, connectionGeneration, slotRevision }));
    await until(async () => (await snapshot()).scopes === 1, "scope-ready did not settle");
    const setup = (data: Record<string, string>, cookie = "") =>
      post("/setup/vm2", data, { origin, "sec-fetch-site": "same-origin", cookie });
    const login = await setup({ action: "login", owner_password: password });
    assert.equal(login.status, 303);
    const cookie = login.headers["set-cookie"]?.[0]?.split(";")[0];
    assert.ok(cookie);
    const begin = await setup({ action: "begin_sites" }, cookie);
    assert.equal(begin.status, 200);
    const field = (name: string) => {
      const value = new RegExp('name="' + name + '" value="([^"]+)"', "u").exec(begin.text)?.[1];
      if (!value) throw Error("Missing fixture consent field: " + name);
      return value;
    };
    const confirmed = await setup({
      action: "confirm_sites", operation_id: field("operation_id"),
      confirmation_digest: field("confirmation_digest"), owner_password: password,
    }, cookie);
    assert.equal(confirmed.status, 303);
    const location = confirmed.headers.location;
    const expectedReadback = "/setup/vm2?" + new URLSearchParams({ action: "sites", operation_id: field("operation_id") });
    assert.equal(location, expectedReadback);
    const observed = await http(expectedReadback, "", { "sec-fetch-site": "same-origin", cookie }, "GET").reply;
    assert.equal(observed.status, 200);
    assert.ok(observed.text.includes("Autorização de navegação registrada"));
    const sameSecond = Math.floor(Date.now() / 1000);
    await until(() => Math.floor(Date.now() / 1000) > sameSecond, "fixture consent timestamp", 1_250);
    const resource = origin + "/mcp";
    const codeVerifier = secret() + secret();
    const authorize = await post("/authorize", {
      response_type: "code", client_id: clientId, redirect_uri: redirect, scope: "workspaces:read",
      code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"), code_challenge_method: "S256",
      state: uuid(), resource, owner_password: password,
    });
    assert.equal(authorize.status, 302);
    const code = new URL(String(authorize.headers.location)).searchParams.get("code");
    assert.ok(code);
    const token = await post("/token", {
      grant_type: "authorization_code", client_id: clientId, code, redirect_uri: redirect,
      code_verifier: codeVerifier, resource,
    });
    assert.equal(token.status, 200);
    const bearer = JSON.parse(token.text).access_token;
    assert.ok(typeof bearer === "string" && bearer.length > 0);

    const call = (name: string, args: unknown, id = uuid()) => json("/mcp", {
      jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args },
    }, bearer, id);
    const shot = (captureId = uuid(), requestId = uuid()) =>
      call("browser_vm2_read", { operation: "screenshot", openOperationId: openedId, captureId }, requestId);
    const tabs = () => call("browser_vm2_read", { operation: "tabs", openOperationId: openedId });
    const result = (reply: Reply) => JSON.parse(reply.text);
    const imagePresent = (reply: Reply) => result(reply).result?.content?.some((item: { type: string }) => item.type === "image") === true;
    const start = await call("browser_open", { browserMode: "browser-only", siteId: "fixture-read", operationId: openedId }).reply;
    assert.equal(result(start).result?.structuredContent?.tab?.tabId, "vm2-tab:" + openedId);
    assert.equal(result(await tabs().reply).result?.structuredContent?.tabRefs?.[0], "vm2-tab:" + openedId);
    const positive = await shot().reply;
    assert.equal(positive.headers["cache-control"], "no-store");
    assert.ok(imagePresent(positive));

    await attempt(async () => {
      const before = await snapshot();
      const oldFrames = frames;
      const requestId = uuid();
      assert.equal((await control("arm", requestId)).status, 204);
      const early = shot(uuid(), requestId);
      let disconnected: Disconnect | undefined;
      let observedAbort = false;
      try {
        assert.equal((await deadline(control("arrived", requestId), 1_500, "early request did not enter DO")).status, 204);
        disconnected = early.disconnect();
        await until(async () => (await requestState(requestId)).aborted, "EARLY_ABORT_DID_NOT_REACH_EXACT_DO_REQUEST");
        observedAbort = true;
      } finally {
        try {
          const evidence = await traceAbort("early", requestId, disconnected);
          if (observedAbort) assert.ok(evidence.socketClosedAtMs && evidence.workerAbortAtMs &&
            evidence.dependentAbortAtMs && evidence.doAbortAtMs, "EARLY_ABORT_HOP_UNOBSERVED");
        } finally {
          assert.equal((await control("release", requestId)).status, 204);
          await until(async () => (await requestState(requestId)).returned, "EARLY_DO_BARRIER_DID_NOT_SETTLE");
          await early.reply.catch(() => undefined);
        }
      }
      const after = await snapshot();
      assert.equal(after.captures, before.captures);
      assert.equal(after.claims, before.claims);
      assert.equal(after.images, before.images);
      assert.equal(frames, oldFrames);
    });

    await attempt(async () => {
      const before = await snapshot();
      const oldFrames = frames;
      const gate = pause = makePause();
      const captureId = uuid(), requestId = uuid(), mid = shot(captureId, requestId);
      let disconnected: Disconnect | undefined;
      let expiresAtMs: number | undefined;
      let observedAbort = false;
      try {
        expiresAtMs = await deadline(gate.arrived.promise, 2_000, "in-flight test did not reach B peer");
        assert.equal((await requestState(requestId)).arrived, true);
        assert.ok(Date.now() < expiresAtMs, "IN_FLIGHT_GRANT_EXPIRED_BEFORE_DISCONNECT");
        disconnected = mid.disconnect();
        assert.ok(disconnected.requestedAtMs < expiresAtMs, "IN_FLIGHT_GRANT_EXPIRED_BEFORE_DISCONNECT");
        await until(() => gate.cancelledAtMs !== undefined, "IN_FLIGHT_CANCEL_DID_NOT_REACH_PEER");
        const cancelledAtMs = gate.cancelledAtMs;
        assert.ok(cancelledAtMs !== undefined && cancelledAtMs >= disconnected.requestedAtMs && cancelledAtMs < expiresAtMs,
          "IN_FLIGHT_CANCEL_WAS_NOT_OBSERVED_BETWEEN_DISCONNECT_AND_GRANT_EXPIRY");
        observedAbort = true;
      } finally {
        try {
          const evidence = await traceAbort("in-flight", requestId, disconnected, { expiresAtMs, cancelledAtMs: gate.cancelledAtMs });
          if (observedAbort) assert.ok(evidence.socketClosedAtMs && evidence.workerAbortAtMs &&
            evidence.dependentAbortAtMs && evidence.doAbortAtMs && evidence.peerCancelAtMs, "IN_FLIGHT_ABORT_HOP_UNOBSERVED");
        } finally {
          gate.release.resolve(); pause = undefined;
        }
      }
      await until(async () => (await snapshot()).completed > before.completed, "capture did not settle");
      const after = await snapshot();
      assert.equal(after.claims, before.claims + 1);
      assert.equal(after.images, before.images);
      assert.equal(frames, oldFrames + 1);
      assert.ok(!imagePresent(await shot(captureId).reply));
      assert.equal(frames, oldFrames + 1);
    });

    await attempt(async () => {
      const before = await snapshot();
      const gate = pause = makePause();
      const pending = shot();
      try {
        await deadline(gate.arrived.promise, 2_000, "revocation test did not reach B peer");
        const revoked = await post("/revoke", { client_id: clientId, token: bearer });
        assert.equal(revoked.status, 200);
      } finally {
        gate.release.resolve(); pause = undefined;
      }
      const denied = await pending.reply;
      assert.equal(result(denied).error?.data?.code, "BROWSER_ONLY_OPERATION_UNAVAILABLE");
      assert.equal((await tabs().reply).status, 401);
      const after = await snapshot();
      assert.equal(after.images, before.images);
      assert.equal(after.tabs, before.tabs);
    });
    if (pressure.length) throw new AggregateError(pressure, pressure.map(error => error.message).join("; "));
  } finally {
    pause?.release.resolve();
    for (const req of requests) req.destroy();
    lifetime.abort();
    stopPeer?.();
    socket?.terminate();
    // Do not remove an active SQLite store even if shutting down fails.
    await stopWorkerd?.();
    await rm(dir, { recursive: true, force: true });
  }
});
