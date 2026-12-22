// Run only on demand: node --import tsx --test services/mcp-edge-gateway/test/workerd/vm2-read.qualification.ts
// It exercises TCP disconnects through the pinned local Workerd, not dispatchFetch().
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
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
  let mf: Miniflare | undefined;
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
    const bundle = await build({
      entryPoints: [fileURLToPath(new URL("./vm2-read.fixture.ts", import.meta.url))],
      bundle: true, write: false, format: "esm", target: "es2024", platform: "browser",
      conditions: ["workerd", "worker", "browser"], external: ["cloudflare:*"], logLevel: "error",
    });
    assert.equal(bundle.outputFiles.length, 1);
    // The locked Miniflare v5 expects workers plus explicit module manifests.
    // Use its official adapter and pass the TLS PEMs to keep the pinned test CA.
    mf = new Miniflare(convertV4MiniflareOptions({
      host: "127.0.0.1", port, https: true, cf: false,
      httpsCert: ca.toString("utf8"), httpsKey: await readFile(keyFile, "utf8"),
      modules: true, script: bundle.outputFiles[0]!.text,
      compatibilityDate: wrangler.compatibility_date, compatibilityFlags,
      durableObjects: { MCP_SESSION: { className: "McpSession", useSQLite: true } },
      bindings: {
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
      },
    }));
    await mf.ready;
    const ns = await mf.getDurableObjectNamespace("MCP_SESSION");
    const localDo = ns.get(ns.idFromName(EDGE_SESSION_NAME));
    const control = (action: string, value: unknown = null) => localDo.fetch(origin + "/_fixture/" + action, {
      method: "POST", body: JSON.stringify(value), headers: { "x-fixture-token": testToken },
    });
    const seeded = await control("seed", { password, operationId: enrollmentOperationId, keyFingerprint, spkiHex: spki.toString("hex") });
    assert.equal(seeded.status, 204);
    const snapshot = async () => {
      const r = await control("snapshot");
      assert.equal(r.status, 200);
      return r.json() as Promise<{ scopes: number; arrivals: number; aborts: number; captures: number; completed: number; images: number; tabs: number; claims: number }>;
    };
    const requestState = async (id: string) => {
      const r = await control("request", id);
      assert.equal(r.status, 200);
      return r.json() as Promise<{ arrived: boolean; aborted: boolean; returned: boolean }>;
    };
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
      client.once("close", () => requests.delete(client));
      client.once("error", promise.reject);
      client.setTimeout(7_000, () => client.destroy(Error("Local HTTP response timed out")));
      client.end(body);
      void promise.promise.catch(() => {});
      return { reply: promise.promise, disconnect: () => { client.socket?.destroy(); client.destroy(); } };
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
      try {
        assert.equal((await deadline(control("arrived", requestId), 1_500, "early request did not enter DO")).status, 204);
        early.disconnect();
        await until(async () => (await requestState(requestId)).aborted, "EARLY_ABORT_DID_NOT_REACH_EXACT_DO_REQUEST");
      } finally {
        assert.equal((await control("release", requestId)).status, 204);
        await until(async () => (await requestState(requestId)).returned, "EARLY_DO_BARRIER_DID_NOT_SETTLE");
        await early.reply.catch(() => undefined);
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
      try {
        const expiresAtMs = await deadline(gate.arrived.promise, 2_000, "in-flight test did not reach B peer");
        assert.equal((await requestState(requestId)).arrived, true);
        const disconnectedAtMs = Date.now();
        assert.ok(disconnectedAtMs < expiresAtMs, "IN_FLIGHT_GRANT_EXPIRED_BEFORE_DISCONNECT");
        mid.disconnect();
        await until(() => gate.cancelledAtMs !== undefined, "IN_FLIGHT_CANCEL_DID_NOT_REACH_PEER");
        const cancelledAtMs = gate.cancelledAtMs;
        assert.ok(cancelledAtMs !== undefined && cancelledAtMs >= disconnectedAtMs && cancelledAtMs < expiresAtMs,
          "IN_FLIGHT_CANCEL_WAS_NOT_OBSERVED_BETWEEN_DISCONNECT_AND_GRANT_EXPIRY");
      } finally {
        gate.release.resolve(); pause = undefined;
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
    try { await mf?.dispose(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }
});
